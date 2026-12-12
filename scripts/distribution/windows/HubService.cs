using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

namespace Xpotato.Hub
{
    internal interface IHubChild : IDisposable
    {
        bool WaitUntilReady(int milliseconds, WaitHandle stop);
        bool WaitForExit(int milliseconds);
        int ExitCode { get; }
        void CloseInput();
        void Kill();
    }

    internal sealed class HubLifetime
    {
        internal const int StartupTimeout = 30000;
        internal const int StopTimeout = 10000;
        internal const int KillTimeout = 5000;
        private IHubChild child;
        private bool started;

        internal bool Start(Func<IHubChild> launch, WaitHandle stop)
        {
            if (started) throw new InvalidOperationException();
            started = true;
            if (stop.WaitOne(0)) return false;
            child = launch();
            try
            {
                bool ready = child.WaitUntilReady(StartupTimeout, stop);
                if (stop.WaitOne(0)) return false;
                if (!ready || child.WaitForExit(0))
                    throw new InvalidOperationException();
                return true;
            }
            catch
            {
                Stop();
                throw;
            }
        }

        internal static bool WaitForRunning(Func<ServiceControllerStatus> readStatus, WaitHandle stop, int timeout)
        {
            var elapsed = Stopwatch.StartNew();
            while (!stop.WaitOne(0))
            {
                int remaining = timeout - (int)elapsed.ElapsedMilliseconds;
                if (remaining <= 0) return false;
                ServiceControllerStatus status = readStatus();
                if (status == ServiceControllerStatus.Running)
                    return elapsed.ElapsedMilliseconds < timeout && !stop.WaitOne(0);
                if (status != ServiceControllerStatus.StartPending) return false;
                if (stop.WaitOne(Math.Min(remaining, 50))) return false;
            }
            return false;
        }

        internal bool Supervise(Func<ServiceControllerStatus> readStatus, Func<IHubChild> launch, WaitHandle stop)
        {
            if (!WaitForRunning(readStatus, stop, StartupTimeout)) return stop.WaitOne(0);
            if (!Start(launch, stop)) return Stop();

            while (!stop.WaitOne(0))
                if (child.WaitForExit(100)) return false;

            return Stop();
        }

        internal bool Stop()
        {
            if (child == null) return true;
            using (IHubChild owned = child)
            {
                child = null;
                if (owned.WaitForExit(0)) return false;
                bool inputClosed = false;
                try
                {
                    owned.CloseInput();
                    inputClosed = true;
                }
                catch (Exception)
                {
                    // EOF を送れない場合も、終了を確認するまで停止成功にしない。
                }
                if (inputClosed && owned.WaitForExit(StopTimeout)) return owned.ExitCode == 0;

                try
                {
                    if (!owned.WaitForExit(0)) owned.Kill();
                }
                catch (Win32Exception)
                {
                    if (!owned.WaitForExit(0)) throw;
                }
                if (!owned.WaitForExit(KillTimeout)) throw new System.TimeoutException();
                return false;
            }
        }
    }

    internal sealed class HubProcess : IHubChild
    {
        private const int DrainStopTimeout = 1000;
        private static readonly byte[] ReadyLine =
            Encoding.ASCII.GetBytes("Xpotato Hub service: verified\n" +
                "Xpotato Hub: http://127.0.0.1:4317/project/\n");
        private readonly Process process;
        private readonly TaskCompletionSource<bool> ready = new TaskCompletionSource<bool>();
        private readonly CancellationTokenSource stopDrains = new CancellationTokenSource();
        private SafeFileHandle input;
        private SafeFileHandle output;
        private SafeFileHandle errors;
        private Task outputDrain;
        private Task errorDrain;

        internal HubProcess(ProcessStartInfo settings)
        {
            process = new Process { StartInfo = settings };
            bool launched = false;
            try
            {
                launched = process.Start();
                if (!launched) throw new InvalidOperationException();
                input = ((FileStream)process.StandardInput.BaseStream).SafeFileHandle;
                output = ((FileStream)process.StandardOutput.BaseStream).SafeFileHandle;
                errors = ((FileStream)process.StandardError.BaseStream).SafeFileHandle;
                CancellationToken stop = stopDrains.Token;
                outputDrain = Task.Run(() => DrainPipe(output, ready, stop));
                errorDrain = Task.Run(() => DrainPipe(errors, null, stop));
            }
            catch
            {
                try
                {
                    if (launched && !process.HasExited)
                    {
                        process.Kill();
                        if (!process.WaitForExit(HubLifetime.KillTimeout)) throw new System.TimeoutException();
                    }
                }
                finally { Dispose(); }
                throw;
            }
        }

        // 匿名パイプの書き込み側を子孫が継承しても EOF を待たずに停止できる。
        // 読み取り側はこの処理だけが所有し、読み取り可能なバイトだけを取得する。
        internal static void DrainPipe(SafeHandle pipe, TaskCompletionSource<bool> readiness, CancellationToken stop)
        {
            try
            {
                var buffer = new byte[4096];
                int matched = 0;
                while (!stop.IsCancellationRequested)
                {
                    uint available;
                    if (!PeekNamedPipe(pipe, IntPtr.Zero, 0, IntPtr.Zero, out available, IntPtr.Zero))
                    {
                        int error = Marshal.GetLastWin32Error();
                        if (error == 109) return; // ERROR_BROKEN_PIPE
                        throw new Win32Exception(error);
                    }
                    if (available == 0)
                    {
                        if (stop.WaitHandle.WaitOne(20)) return;
                        continue;
                    }
                    uint count;
                    if (!ReadFile(pipe, buffer, Math.Min(available, (uint)buffer.Length), out count, IntPtr.Zero))
                    {
                        int error = Marshal.GetLastWin32Error();
                        if (error == 109) return;
                        throw new Win32Exception(error);
                    }
                    if (readiness == null || matched < 0 || matched == ReadyLine.Length) continue;
                    for (int i = 0; i < count && matched >= 0 && matched != ReadyLine.Length; i++)
                        matched = MatchReadyByte(matched, buffer[i]);
                    if (matched < 0 || matched == ReadyLine.Length)
                        readiness.TrySetResult(matched == ReadyLine.Length);
                }
            }
            finally { if (readiness != null) readiness.TrySetResult(false); }
        }

        [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern bool PeekNamedPipe(SafeHandle pipe, IntPtr buffer, uint size,
            IntPtr read, out uint available, IntPtr remaining);

        [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern bool ReadFile(SafeHandle pipe, [Out] byte[] buffer, uint size,
            out uint read, IntPtr overlapped);

        // 各行の終端だけ CRLF を許容し、それ以外の出力は準備完了と見なさない。
        internal static int MatchReadyByte(int matched, byte value)
        {
            if (matched > ReadyLine.Length)
            {
                int newline = matched - ReadyLine.Length - 1;
                return value == (byte)'\n' ? newline + 1 : -1;
            }
            if (matched >= 0 && matched < ReadyLine.Length &&
                ReadyLine[matched] == (byte)'\n' && value == (byte)'\r')
                return ReadyLine.Length + 1 + matched;
            return matched >= 0 && matched < ReadyLine.Length && value == ReadyLine[matched]
                ? matched + 1 : -1;
        }

        public bool WaitUntilReady(int milliseconds, WaitHandle stop)
        {
            var completed = ((IAsyncResult)ready.Task).AsyncWaitHandle;
            var signals = new[] { stop, completed };
            var elapsed = Stopwatch.StartNew();
            while (!process.HasExited)
            {
                int remaining = milliseconds - (int)elapsed.ElapsedMilliseconds;
                if (remaining <= 0) break;
                int signaled = WaitHandle.WaitAny(signals, Math.Min(remaining, 100));
                if (signaled != WaitHandle.WaitTimeout) return signaled == 1 && ready.Task.Result;
            }
            return false;
        }

        public bool WaitForExit(int milliseconds) { return process.WaitForExit(milliseconds); }
        public int ExitCode { get { return process.ExitCode; } }
        // 標準入力には書き込まない。StreamWriter のフラッシュを経由せずに EOF を送る。
        public void CloseInput() { input.Dispose(); }
        public void Kill() { process.Kill(); }

        public void Dispose()
        {
            stopDrains.Cancel();
            try
            {
                // 初期化途中の失敗では、標準出力だけが開始済みの場合がある。
                if (outputDrain != null && !Task.WaitAll(
                    errorDrain == null ? new[] { outputDrain } : new[] { outputDrain, errorDrain },
                    DrainStopTimeout))
                    throw new System.TimeoutException();
            }
            finally
            {
                if (input != null) input.Dispose();
                if (output != null) output.Dispose();
                if (errors != null) errors.Dispose();
                process.Dispose();
                if ((outputDrain == null || outputDrain.IsCompleted) &&
                    (errorDrain == null || errorDrain.IsCompleted))
                {
                    stopDrains.Dispose();
                    if (ready.Task.IsCompleted) ready.Task.Dispose();
                }
            }
        }
    }

    internal sealed class HubService : ServiceBase
    {
        private const string Name = "XpotatoHub";
        private const string Account = @"NT SERVICE\XpotatoHub";
        private static readonly Guid ProgramFilesX64 = new Guid("6D809377-6AF0-444B-8957-A3773F02200E");
        private static readonly Guid ProgramData = new Guid("62AB5D82-FDC1-4DC3-A9DD-070D1D495D97");
        private readonly object gate = new object();
        private readonly ManualResetEvent stopping = new ManualResetEvent(false);
        private Thread supervisor;

        private HubService()
        {
            ServiceName = Name;
            AutoLog = false;
            CanStop = true;
            CanShutdown = true;
        }

        private static int Main(string[] args)
        {
            if (args.Length != 0 || !Environment.Is64BitProcess) return 1;
            using (var service = new HubService())
            {
                Run(service);
                return service.ExitCode == 0 ? 0 : 1;
            }
        }

        protected override void OnStart(string[] args)
        {
            try
            {
                if (args.Length != 0) throw new InvalidOperationException();
                ProcessStartInfo settings = ChildSettings();
                ContainChildProcesses();
                supervisor = new Thread(() => Supervise(settings)) { IsBackground = true };
                supervisor.Start();
            }
            catch
            {
                ExitCode = 1;
                throw new InvalidOperationException("Hub service startup failed.");
            }
        }

        private void Supervise(ProcessStartInfo settings)
        {
            var lifetime = new HubLifetime();
            bool success = false;
            try
            {
                using (var service = new ServiceController(Name))
                {
                    // OnStart が戻った後に SCM が RUNNING を報告するまで子を起動しない。
                    success = lifetime.Supervise(() =>
                    {
                        service.Refresh();
                        return service.Status;
                    }, () => new HubProcess(settings), stopping);
                }
            }
            catch { success = false; }
            finally
            {
                try { if (!lifetime.Stop()) success = false; }
                catch { success = false; }
            }

            if (!success)
            {
                lock (gate)
                {
                    ExitCode = 1;
                    // 状態照会自体が失敗した場合も、子の回収後に SCM へ異常終了を伝える。
                    if (!stopping.WaitOne(0)) Environment.Exit(1);
                }
            }
        }

        protected override void OnStop()
        {
            SignalStop();
            try { RequestAdditionalTime(20000); }
            finally { JoinSupervisor(); }
        }

        protected override void OnShutdown()
        {
            SignalStop();
            JoinSupervisor();
        }

        private void SignalStop()
        {
            lock (gate) stopping.Set();
        }

        private void JoinSupervisor()
        {
            if (!supervisor.Join(20000))
            {
                ExitCode = 1;
                Environment.Exit(1);
            }
        }

        // 監督が異常終了しても子とその子孫を残さない。成功時の非継承ハンドルは
        // SCM 専用ホストの終了まで保持し、OS が最後のハンドルを閉じる。
        private static void ContainChildProcesses()
        {
            IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
            if (job == IntPtr.Zero) throw new Win32Exception();
            bool assigned = false;
            try
            {
                var limits = new ExtendedJobLimits();
                limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedJobLimits))) ||
                    !AssignProcessToJobObject(job, GetCurrentProcess()))
                    throw new Win32Exception();
                assigned = true;
            }
            finally
            {
                if (!assigned) CloseHandle(job);
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicJobLimits
        {
            internal long ProcessTime, JobTime;
            internal uint Flags;
            internal UIntPtr MinWorkingSet, MaxWorkingSet;
            internal uint ActiveProcesses;
            internal UIntPtr Affinity;
            internal uint Priority, Scheduling;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedJobLimits
        {
            internal BasicJobLimits Basic;
            internal ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
            internal UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }

        [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);

        [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int informationClass,
            ref ExtendedJobLimits information, uint length);

        [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool CloseHandle(IntPtr handle);

        private static ProcessStartInfo ChildSettings()
        {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                var expected = (SecurityIdentifier)new NTAccount(Account).Translate(typeof(SecurityIdentifier));
                if (!expected.Equals(identity.User)) throw new InvalidOperationException();
            }

            // 固定配置の検査。リリースと ACL の検証はインストーラーの責務。
            string install = HubDirectory(KnownFolder(ProgramFilesX64));
            string data = HubDirectory(KnownFolder(ProgramData));
            string exe = CheckedPath(install, "xpotato-hub.exe", false);
            string tasks = CheckedPath(data, "tasks.json", false);
            string temp = CheckedPath(data, "temp", true);
            var settings = new ProcessStartInfo
            {
                FileName = exe,
                Arguments = "--data \"" + tasks + "\" --port 4317 --stop-on-stdin-close",
                WorkingDirectory = install,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            settings.EnvironmentVariables.Clear();
            string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if (String.IsNullOrEmpty(windows)) throw new InvalidOperationException();
            settings.EnvironmentVariables["SystemRoot"] = windows;
            settings.EnvironmentVariables["TEMP"] = temp;
            settings.EnvironmentVariables["TMP"] = temp;
            return settings;
        }

        [DllImport("shell32.dll", ExactSpelling = true)]
        private static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);

        private static string KnownFolder(Guid id)
        {
            IntPtr path;
            int result = SHGetKnownFolderPath(ref id, 0, IntPtr.Zero, out path);
            try
            {
                Marshal.ThrowExceptionForHR(result);
                string folder = Marshal.PtrToStringUni(path);
                if (String.IsNullOrEmpty(folder) || folder.Length < 3 || folder[1] != ':' ||
                    folder[2] != '\\' || folder.IndexOf('"') >= 0 || Path.GetFullPath(folder) != folder)
                    throw new InvalidOperationException();
                return folder;
            }
            finally { Marshal.FreeCoTaskMem(path); }
        }

        private static string HubDirectory(string root)
        {
            for (var ancestor = new DirectoryInfo(root); ancestor != null; ancestor = ancestor.Parent)
                RequireKind(ancestor.FullName, true);
            return CheckedPath(CheckedPath(root, "Xpotato", true), "hub", true);
        }

        private static string CheckedPath(string parent, string name, bool directory)
        {
            string path = Path.Combine(parent, name);
            RequireKind(path, directory);
            return path;
        }

        private static void RequireKind(string path, bool directory)
        {
            FileAttributes attributes = File.GetAttributes(path);
            if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 ||
                ((attributes & FileAttributes.Directory) != 0) != directory)
                throw new InvalidOperationException();
        }
    }
}
