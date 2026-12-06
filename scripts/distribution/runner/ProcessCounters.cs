using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Xpotato.RunnerProfiling
{
    public static class ProcessCounters
    {
        private const uint QueryLimitedInformation = 0x1000;
        private const uint Synchronize = 0x100000;
        private const int InvalidParameter = 87;
        private const uint WaitTimeout = 258;

        public sealed class Sample
        {
            public string Status { get; set; }
            public long StartFileTime { get; set; }
            public long Timestamp { get; set; }
            public long CpuTicks { get; set; }
            public ulong WorkingSetBytes { get; set; }
            public ulong? PrivateBytes { get; set; }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MemoryCounters
        {
            public uint Size;
            public uint PageFaults;
            public UIntPtr PeakWorkingSet;
            public UIntPtr WorkingSet;
            public UIntPtr QuotaPeakPagedPool;
            public UIntPtr QuotaPagedPool;
            public UIntPtr QuotaPeakNonPagedPool;
            public UIntPtr QuotaNonPagedPool;
            public UIntPtr Pagefile;
            public UIntPtr PeakPagefile;
            public UIntPtr PrivateUsage;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern SafeProcessHandle OpenProcess(uint access, bool inheritHandle, int processId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(SafeProcessHandle process, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageNameW(
            SafeProcessHandle process, uint flags, StringBuilder path, ref int size);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessTimes(
            SafeProcessHandle process, out long creation, out long exit, out long kernel, out long user);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool K32GetProcessMemoryInfo(
            SafeProcessHandle process, ref MemoryCounters counters, uint size);

        public static Sample Read(int processId, string expectedPath, long expectedStart)
        {
            using (var process = OpenProcess(QueryLimitedInformation | Synchronize, false, processId))
            {
                if (process.IsInvalid)
                {
                    int error = Marshal.GetLastWin32Error();
                    if (error == InvalidParameter)
                        return new Sample { Status = "process-missing" };
                    throw new Win32Exception(error);
                }

                var sample = new Sample();
                try
                {
                    if (!GetProcessTimes(process, out long creation, out _, out _, out _))
                        throw new Win32Exception();
                    sample.StartFileTime = creation;
                    if (creation != expectedStart)
                    {
                        sample.Status = "process-restarted";
                        return sample;
                    }
                    if (HasExited(process))
                    {
                        sample.Status = "process-exited";
                        return sample;
                    }

                    var path = new StringBuilder(32768);
                    int length = path.Capacity;
                    if (!QueryFullProcessImageNameW(process, 0, path, ref length))
                        throw new Win32Exception();
                    if (!String.Equals(path.ToString(), expectedPath, StringComparison.OrdinalIgnoreCase))
                    {
                        sample.Status = "executable-mismatch";
                        return sample;
                    }

                    var memory = new MemoryCounters();
                    uint fullSize = (uint) Marshal.SizeOf<MemoryCounters>();
                    memory.Size = fullSize;
                    if (K32GetProcessMemoryInfo(process, ref memory, fullSize))
                    {
                        sample.PrivateBytes = memory.PrivateUsage.ToUInt64();
                    }
                    else
                    {
                        // The base structure omits only the trailing PrivateUsage field.
                        memory.Size = fullSize - (uint) UIntPtr.Size;
                        if (!K32GetProcessMemoryInfo(process, ref memory, memory.Size))
                            throw new Win32Exception();
                    }
                    sample.WorkingSetBytes = memory.WorkingSet.ToUInt64();

                    if (!GetProcessTimes(process, out _, out _, out long kernel, out long user))
                        throw new Win32Exception();
                    sample.Timestamp = Stopwatch.GetTimestamp();
                    sample.CpuTicks = kernel + user;
                }
                catch (Win32Exception) when (HasExited(process))
                {
                    sample.Status = "process-exited";
                    return sample;
                }
                sample.Status = HasExited(process) ? "process-exited" : "ok";
                return sample;
            }
        }

        private static bool HasExited(SafeProcessHandle process)
        {
            switch (WaitForSingleObject(process, 0))
            {
                case 0: return true;
                case WaitTimeout: return false;
                default: throw new Win32Exception();
            }
        }
    }
}
