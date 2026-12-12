using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading.Tasks;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

namespace Xpotato.Hub
{
    internal interface IHubChild : IDisposable
    {
        bool WaitUntilReady(int milliseconds);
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

        internal void Start(Func<IHubChild> launch)
        {
            if (started) throw new InvalidOperationException();
            started = true;
            child = launch();
            try
            {
                if (!child.WaitUntilReady(StartupTimeout) || child.WaitForExit(0))
                    throw new InvalidOperationException();
            }
            catch
            {
                Stop();
                throw;
            }
        }

        internal bool Stop()
        {
            if (child == null) return true;
            using (IHubChild owned = child)
            {
                child = null;
                try
                {
                    if (!owned.WaitForExit(0))
                    {
                        owned.CloseInput();
                        if (owned.WaitForExit(StopTimeout)) return owned.ExitCode == 0;
                    }
                    else return false;
                }
                catch (IOException)
                {
                    // パイプが壊れていても、このプロセスだけを回収する。
                }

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
        private static readonly byte[] ReadyLine =
            Encoding.ASCII.GetBytes("Xpotato Hub service: verified\n" +
                "Xpotato Hub: http://127.0.0.1:4317/project/\n");
        private readonly Process process;
        private readonly TaskCompletionSource<bool> ready = new TaskCompletionSource<bool>();

        internal HubProcess(ProcessStartInfo settings, Action exited)
        {
            process = new Process { StartInfo = settings, EnableRaisingEvents = true };
            process.Exited += delegate
            {
                ready.TrySetResult(false);
                exited();
            };
            try
            {
                if (!process.Start()) throw new InvalidOperationException();
                DrainOutput(process.StandardOutput.BaseStream);
                DrainErrors(process.StandardError.BaseStream);
            }
            catch
            {
                process.Dispose();
                throw;
            }
        }

        private async void DrainOutput(Stream output)
        {
            try
            {
                var buffer = new byte[4096];
                int matched = 0;
                while (matched != ReadyLine.Length)
                {
                    int count = await output.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false);
                    if (count == 0) return;
                    for (int i = 0; i < count && matched != ReadyLine.Length; i++)
                    {
                        matched = MatchReadyByte(matched, buffer[i]);
                        if (matched < 0) return;
                    }
                }
                ready.TrySetResult(true);
                await output.CopyToAsync(Stream.Null).ConfigureAwait(false);
            }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
            finally { ready.TrySetResult(false); }
        }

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

        private static async void DrainErrors(Stream errors)
        {
            try { await errors.CopyToAsync(Stream.Null).ConfigureAwait(false); }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        }

        public bool WaitUntilReady(int milliseconds)
        {
            return ready.Task.Wait(milliseconds) && ready.Task.Result;
        }

        public bool WaitForExit(int milliseconds) { return process.WaitForExit(milliseconds); }
        public int ExitCode { get { return process.ExitCode; } }
        public void CloseInput() { process.StandardInput.Close(); }
        public void Kill() { process.Kill(); }

        public void Dispose()
        {
            process.StandardOutput.Dispose();
            process.StandardError.Dispose();
            try { process.StandardInput.Dispose(); }
            catch (IOException) { }
            finally { process.Dispose(); }
        }
    }

    internal sealed class HubService : ServiceBase
    {
        private const string Name = "XpotatoHub";
        private const string Account = @"NT SERVICE\XpotatoHub";
        private static readonly Guid ProgramFilesX64 = new Guid("6D809377-6AF0-444B-8957-A3773F02200E");
        private static readonly Guid ProgramData = new Guid("62AB5D82-FDC1-4DC3-A9DD-070D1D495D97");
        private readonly object gate = new object();
        private readonly HubLifetime lifetime = new HubLifetime();
        private bool running;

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
            lock (gate)
            {
                try
                {
                    if (args.Length != 0) throw new InvalidOperationException();
                    RequestAdditionalTime(50000);
                    lifetime.Start(() => new HubProcess(ChildSettings(), ChildExited));
                    running = true;
                }
                catch
                {
                    ExitCode = 1;
                    throw new InvalidOperationException("Hub service startup failed.");
                }
            }
        }

        protected override void OnStop()
        {
            lock (gate)
            {
                running = false;
                try { RequestAdditionalTime(20000); }
                finally { StopChild(); }
            }
        }

        protected override void OnShutdown()
        {
            lock (gate)
            {
                running = false;
                StopChild();
            }
        }

        private void StopChild()
        {
            try
            {
                if (!lifetime.Stop()) ExitCode = 1;
            }
            catch { ExitCode = 1; }
        }

        private void ChildExited()
        {
            // SCM の停止処理で同じロックを取得する前に解放する。
            lock (gate)
            {
                if (!running) return;
                running = false;
                ExitCode = 1;
            }
            Stop();
        }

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
