using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;
using XpotatoHub.Distribution.Windows;

internal static class VerifyHubService
{
    private const string ServiceName = "XpotatoHub";
    private const string ServiceAccount = @"NT SERVICE\XpotatoHub";
    private const uint ServiceOwnProcess = 0x10;
    private const uint Running = 4;
    private const uint QueryConfig = 1;
    private const uint QueryStatus = 4;
    private const uint ProcessAccess = 0x00100000 | 0x0400;
    private const uint WaitTimeout = 258;

    private static int Main(string[] args)
    {
        bool verified = false;
        try
        {
            verified = args.Length == 0 && IntPtr.Size == 8 && Verify();
        }
        catch (Exception)
        {
            // OS のエラーや入力の詳細は出力しない。
        }

        try
        {
            byte[] output = Encoding.ASCII.GetBytes(verified ? "verified" : "denied");
            Stream stdout = Console.OpenStandardOutput();
            stdout.Write(output, 0, output.Length);
            stdout.Flush();
            return verified ? 0 : 1;
        }
        catch (Exception)
        {
            return 1;
        }
    }

    private static bool Verify()
    {
        using (ServiceHandle scm = OpenSCManagerW(null, null, 1))
        {
            if (scm.IsInvalid)
                return false;
            using (ServiceHandle service = OpenServiceW(scm, ServiceName, QueryConfig | QueryStatus))
            {
                ServiceStatus before;
                if (service.IsInvalid || !ReadStatus(service, out before) || !HasServiceIdentity(service))
                    return false;

                uint selfId = GetCurrentProcessId();
                using (SafeProcessHandle self = OpenProcess(ProcessAccess, false, selfId))
                {
                    ProcessInformation child;
                    if (!ReadProcess(self, selfId, out child) ||
                        child.ParentProcessId == 0 || child.ParentProcessId == selfId ||
                        before.ProcessId == selfId || before.ProcessId == child.ParentProcessId)
                        return false;

                    using (SafeProcessHandle hub = OpenProcess(ProcessAccess, false, child.ParentProcessId))
                    {
                        ProcessInformation parent;
                        if (!ReadProcess(hub, child.ParentProcessId, out parent) ||
                            parent.ParentProcessId != before.ProcessId || parent.CreateTime >= child.CreateTime)
                            return false;

                        using (SafeProcessHandle host = OpenProcess(ProcessAccess, false, before.ProcessId))
                        {
                            ProcessInformation ancestor;
                            ServiceStatus after;
                            var files = new Dictionary<string, SafeFileHandle>(StringComparer.Ordinal);
                            try
                            {
                                // ファイルとプロセスを保持したまま、稼働中の同じ SCM PID を再確認する。
                                return ReadProcess(host, before.ProcessId, out ancestor) &&
                                    ancestor.CreateTime < parent.CreateTime &&
                                    HasProtectedDeployment(host, hub, self, files) &&
                                    HasServiceIdentity(service) &&
                                    ReadStatus(service, out after) && after.ProcessId == before.ProcessId &&
                                    IsAlive(host) && IsAlive(hub) && IsAlive(self);
                            }
                            finally
                            {
                                foreach (SafeFileHandle file in files.Values)
                                    file.Dispose();
                            }
                        }
                    }
                }
            }
        }
    }

    private static bool ReadStatus(ServiceHandle service, out ServiceStatus status)
    {
        uint size = (uint)Marshal.SizeOf(typeof(ServiceStatus));
        uint needed;
        return QueryServiceStatusEx(service, 0, out status, size, out needed) &&
            IsRunningOwnProcess(status.ServiceType, status.CurrentState, status.ProcessId);
    }

    internal static bool IsRunningOwnProcess(uint type, uint state, uint pid)
    {
        return type == ServiceOwnProcess && state == Running && pid != 0;
    }

    private static bool HasServiceIdentity(ServiceHandle service)
    {
        // QueryServiceConfigW のバッファ上限は 8 KiB。
        byte[] buffer = new byte[8192];
        GCHandle pin = GCHandle.Alloc(buffer, GCHandleType.Pinned);
        try
        {
            IntPtr start = pin.AddrOfPinnedObject();
            uint needed;
            if (!QueryServiceConfigW(service, start, (uint)buffer.Length, out needed))
                return false;
            var config = (ServiceConfig)Marshal.PtrToStructure(start, typeof(ServiceConfig));
            long address = config.StartName.ToInt64();
            long lower = start.ToInt64() + Marshal.SizeOf(typeof(ServiceConfig));
            long upper = start.ToInt64() + buffer.Length;
            if (config.ServiceType != ServiceOwnProcess || address < lower ||
                address > upper - (ServiceAccount.Length + 1) * sizeof(char) || (address & 1) != 0 ||
                Marshal.ReadInt16(config.StartName, ServiceAccount.Length * sizeof(char)) != 0 ||
                !String.Equals(Marshal.PtrToStringUni(config.StartName, ServiceAccount.Length),
                    ServiceAccount, StringComparison.OrdinalIgnoreCase))
                return false;
        }
        finally
        {
            pin.Free();
        }

        var expected = (SecurityIdentifier)new NTAccount(ServiceAccount).Translate(typeof(SecurityIdentifier));
        SafeAccessTokenHandle token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out token))
        {
            if (token != null)
                token.Dispose();
            return false;
        }
        using (token)
        using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
        {
            return expected.Equals(identity.User);
        }
    }

    private static bool HasProtectedDeployment(SafeProcessHandle host, SafeProcessHandle hub, SafeProcessHandle self,
        Dictionary<string, SafeFileHandle> handles)
    {
        string programFiles = KnownFolder("905e63b6-c1bf-494e-b29c-65b732d3d21a");
        string programData = KnownFolder("62ab5d82-fdc1-4dc3-a9dd-070d1d495d97");
        string release = Path.Combine(programFiles, @"Xpotato\hub");
        string hostImage = Path.Combine(release, "HubService.exe");
        string hubImage = Path.Combine(release, "xpotato-hub.exe");
        string verifierImage = Path.Combine(release, "VerifyHubService.exe");
        if (!HasImage(host, hostImage) || !HasImage(hub, hubImage) || !HasImage(self, verifierImage))
            return false;

        return CheckTree(handles, programFiles, ServiceLayout.DirectoryRole.Release) &&
            CheckTree(handles, programData, ServiceLayout.DirectoryRole.State) &&
            CheckPath(handles, hostImage, false, null) &&
            CheckPath(handles, hubImage, false, null) &&
            CheckPath(handles, verifierImage, false, null);
    }

    private static string KnownFolder(string id)
    {
        Guid folder = new Guid(id);
        IntPtr path;
        int result = SHGetKnownFolderPath(ref folder, 0, IntPtr.Zero, out path);
        try
        {
            if (result != 0 || path == IntPtr.Zero)
                throw new InvalidOperationException();
            string directory = Marshal.PtrToStringUni(path);
            if (String.IsNullOrEmpty(directory) || directory.Length < 3 || directory[1] != ':' ||
                directory[2] != '\\' || Path.GetFullPath(directory) != directory)
                throw new InvalidOperationException();
            return directory;
        }
        finally
        {
            Marshal.FreeCoTaskMem(path);
        }

    }

    private static bool HasImage(SafeProcessHandle process, string expected)
    {
        var image = new StringBuilder(32768);
        uint length = (uint)image.Capacity;
        // 大文字小文字を区別するディレクトリでも別のファイルを受け入れない。
        return QueryFullProcessImageNameW(process, 0, image, ref length) &&
            String.Equals(image.ToString(), expected, StringComparison.Ordinal);
    }

    private static bool CheckTree(Dictionary<string, SafeFileHandle> handles, string anchor,
        ServiceLayout.DirectoryRole role)
    {
        var ancestors = new Stack<string>();
        for (string path = anchor; path != null; path = Path.GetDirectoryName(path))
            ancestors.Push(path);
        foreach (string path in ancestors)
            if (!CheckPath(handles, path, true, null))
                return false;

        string parent = Path.Combine(anchor, "Xpotato");
        return CheckPath(handles, parent, true, ServiceLayout.DirectoryRole.ProtectedParent) &&
            CheckPath(handles, Path.Combine(parent, "hub"), true, role);
    }

    private static bool CheckPath(Dictionary<string, SafeFileHandle> handles, string path, bool directory,
        ServiceLayout.DirectoryRole? role)
    {
        if (handles.ContainsKey(path))
            return true; // 共通の OS 祖先は検証済みのハンドルを再利用する。

        // READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_DATA (ディレクトリでは FILE_LIST_DIRECTORY)。
        // 置換を抑止するため FILE_SHARE_DELETE は指定しない。
        // BACKUP_SEMANTICS | OPEN_REPARSE_POINT。最終要素のリンク自体を検査する。
        SafeFileHandle handle = CreateFileW(path, 0x00020081, directory ? 3u : 1u,
            IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        handles.Add(path, handle);
        FileInformation info;
        var finalPath = new StringBuilder(32768);
        uint length;
        if (handle.IsInvalid || GetFileType(handle) != 1 || !GetFileInformationByHandle(handle, out info) ||
            (info.Attributes & 0x400) != 0 || ((info.Attributes & 0x10) != 0) != directory ||
            (!directory && info.Links != 1) ||
            (length = GetFinalPathNameByHandleW(handle, finalPath, (uint)finalPath.Capacity, 0)) == 0 ||
            length >= finalPath.Capacity ||
            !String.Equals(finalPath.ToString(), @"\\?\" + path, StringComparison.Ordinal))
            return false;

        RawSecurityDescriptor descriptor = ReadDescriptor(handle);
        if (role.HasValue)
        {
            return ServiceLayout.Matches(role.Value, descriptor.GetSddlForm(
                AccessControlSections.Owner | AccessControlSections.Group | AccessControlSections.Access));
        }
        return HasProtectedAcl(descriptor, directory);
    }

    private static RawSecurityDescriptor ReadDescriptor(SafeFileHandle handle)
    {
        IntPtr owner, group, dacl, sacl, descriptor;
        if (GetSecurityInfo(handle, 1, 7, out owner, out group, out dacl, out sacl, out descriptor) != 0)
            throw new InvalidOperationException();
        try
        {
            int length = GetSecurityDescriptorLength(descriptor);
            if (length <= 0 || dacl == IntPtr.Zero)
                throw new InvalidOperationException();
            var bytes = new byte[length];
            Marshal.Copy(descriptor, bytes, 0, length);
            return new RawSecurityDescriptor(bytes, 0);
        }
        finally { LocalFree(descriptor); }
    }

    private const string SystemSid = "S-1-5-18";
    private const string AdministratorsSid = "S-1-5-32-544";
    private const string TrustedInstallerSid = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

    private static bool IsTrustedPrincipal(SecurityIdentifier sid, bool anchor)
    {
        return sid != null && (sid.Value == SystemSid || sid.Value == AdministratorsSid ||
            (anchor && sid.Value == TrustedInstallerSid));
    }

    internal static bool HasProtectedAcl(RawSecurityDescriptor descriptor, bool anchor)
    {
        if (!IsTrustedPrincipal(descriptor.Owner, anchor) || descriptor.DiscretionaryAcl == null)
            return false;

        // OS の祖先には作成権があり得る。既存の子を削除できる権限と ACL の変更権は許可しない。
        // 配置済みイメージでは、継承 ACE も含め書き換えに使える権限を拒否する。
        const int deleteOrChange = 0x000D0000 | 0x40;
        const int genericWriteOrAll = 0x50000000;
        const int writeFile = 0x116;
        int forbidden = deleteOrChange | genericWriteOrAll | (anchor ? 0 : writeFile);
        foreach (GenericAce entry in descriptor.DiscretionaryAcl)
        {
            if ((entry.AceFlags & AceFlags.InheritOnly) != 0)
                continue;
            var ace = entry as QualifiedAce;
            if (ace == null)
                return false;
            if (ace.AceQualifier == AceQualifier.AccessAllowed &&
                !IsTrustedPrincipal(ace.SecurityIdentifier, anchor) && (ace.AccessMask & forbidden) != 0)
                return false;
        }
        return true;
    }

    private static bool ReadProcess(SafeProcessHandle process, uint id, out ProcessInformation info)
    {
        info = new ProcessInformation();
        if (process.IsInvalid || !IsAlive(process) || GetProcessId(process) != id)
            return false;

        SnapshotHandle snapshot;
        uint result = PssCaptureSnapshot(process, 0, 0, out snapshot);
        using (snapshot)
        {
            long creation, exit, kernel, user;
            return result == 0 && snapshot != null && !snapshot.IsInvalid &&
                PssQuerySnapshot(snapshot, 0, out info, (uint)Marshal.SizeOf(typeof(ProcessInformation))) == 0 &&
                GetProcessTimes(process, out creation, out exit, out kernel, out user) &&
                info.ProcessId == id && info.CreateTime == creation && creation > 0 &&
                info.ExitTime == 0 && exit == 0 && IsAlive(process);
        }
    }

    private static bool IsAlive(SafeProcessHandle process)
    {
        return WaitForSingleObject(process, 0) == WaitTimeout;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus
    {
        public uint ServiceType, CurrentState, ControlsAccepted, Win32ExitCode, ServiceSpecificExitCode;
        public uint CheckPoint, WaitHint, ProcessId, ServiceFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceConfig
    {
        public uint ServiceType, StartType, ErrorControl;
        public IntPtr BinaryPath, LoadOrderGroup;
        public uint TagId;
        public IntPtr Dependencies, StartName, DisplayName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        public uint Attributes;
        public uint CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessInformation
    {
        public uint ExitStatus;
        public IntPtr PebBaseAddress;
        public UIntPtr AffinityMask;
        public int BasePriority;
        public uint ProcessId, ParentProcessId, Flags;
        public long CreateTime, ExitTime, KernelTime, UserTime;
        public uint PriorityClass;
        public UIntPtr PeakVirtualSize, VirtualSize;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage;
        public UIntPtr PrivateUsage;
        public uint ExecuteFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string ImageFileName;
    }

    private sealed class ServiceHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public ServiceHandle() : base(true) { }
        protected override bool ReleaseHandle() { return CloseServiceHandle(handle); }
    }

    private sealed class SnapshotHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public SnapshotHandle() : base(true) { }
        // PssCaptureSnapshot が作るローカルのスナップショットを解放する。
        protected override bool ReleaseHandle() { return PssFreeSnapshot(GetCurrentProcess(), handle) == 0; }
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern ServiceHandle OpenSCManagerW(string machine, string database, uint access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern ServiceHandle OpenServiceW(ServiceHandle scm, string name, uint access);
    [DllImport("advapi32.dll")]
    private static extern bool CloseServiceHandle(IntPtr service);
    [DllImport("advapi32.dll")]
    private static extern bool QueryServiceStatusEx(ServiceHandle service, int level, out ServiceStatus status,
        uint size, out uint needed);
    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern bool QueryServiceConfigW(ServiceHandle service, IntPtr config, uint size, out uint needed);
    [DllImport("advapi32.dll")]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out SafeAccessTokenHandle token);
    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);
    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern uint GetSecurityInfo(SafeFileHandle handle, uint type, uint information,
        out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern int GetSecurityDescriptorLength(IntPtr descriptor);
    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    private static extern uint GetFileType(SafeFileHandle handle);
    [DllImport("kernel32.dll")]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path,
        uint length, uint flags);
    [DllImport("kernel32.dll")]
    private static extern SafeProcessHandle OpenProcess(uint access, bool inherit, uint id);
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentProcessId();
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    private static extern uint GetProcessId(SafeProcessHandle process);
    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(SafeProcessHandle process, uint milliseconds);
    [DllImport("kernel32.dll")]
    private static extern bool GetProcessTimes(SafeProcessHandle process, out long creation, out long exit,
        out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool QueryFullProcessImageNameW(SafeProcessHandle process, uint flags,
        StringBuilder image, ref uint length);
    [DllImport("kernel32.dll")]
    private static extern uint PssCaptureSnapshot(SafeProcessHandle process, uint flags, uint contextFlags,
        out SnapshotHandle snapshot);
    [DllImport("kernel32.dll")]
    private static extern uint PssQuerySnapshot(SnapshotHandle snapshot, int informationClass,
        out ProcessInformation info, uint size);
    [DllImport("kernel32.dll")]
    private static extern uint PssFreeSnapshot(IntPtr process, IntPtr snapshot);
}
