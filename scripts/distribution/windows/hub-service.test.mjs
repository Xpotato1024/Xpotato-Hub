import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = fileURLToPath(new URL('./HubService.cs', import.meta.url));
const launcher = new URL('../launcher.cjs', import.meta.url);
const compilerDir = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319';
const compiler = join(compilerDir, 'csc.exe');
const skip = process.platform !== 'win32';

test('readiness protocol matches the packaged normal launcher', () => {
  assert.match(readFileSync(launcher, 'utf8'),
    /console\.log\(`Xpotato Hub: http:\/\/127\.0\.0\.1:\$\{runtime\.viewer\.address\(\)\.port\}\/project\/`\)/);
  assert.ok(readFileSync(source, 'utf8').includes(
    String.raw`Encoding.ASCII.GetBytes("Xpotato Hub service: verified\n" +`));
});

test('service uses fixed authority and requests launcher EOF shutdown', () => {
  const service = readFileSync(source, 'utf8');
  assert.ok(service.includes('private const string Account = @"NT SERVICE\\XpotatoHub";'));
  assert.ok(service.includes('expected.Equals(identity.User)'));
  assert.ok(service.includes('settings.EnvironmentVariables.Clear();'));
  assert.ok(!service.includes('HUB_SERVICE_STDIN_EOF'));
  assert.ok(service.includes('Arguments = "--data \\"" + tasks + "\\" --port 4317 --stop-on-stdin-close"'));
});

const harness = String.raw`
using System;
using System.IO;
using System.IO.Pipes;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using Xpotato.Hub;

internal static class Harness
{
    private sealed class Child : IHubChild
    {
        internal bool Ready = true;
        internal bool Exited;
        internal bool ExitAfterReady;
        internal bool Hang;
        internal bool BrokenPipe;
        internal bool CloseFails;
        internal bool KillHangs;
        internal Action DuringReadiness = delegate { };
        internal int Closed;
        internal int Killed;
        internal int Disposed;
        public int ExitCode { get; set; }
        public bool WaitUntilReady(int milliseconds, WaitHandle stop)
        {
            Check(milliseconds == 30000);
            DuringReadiness();
            return Ready && !stop.WaitOne(0);
        }
        public bool WaitForExit(int milliseconds)
        {
            Check(milliseconds == 0 || milliseconds == 100 || milliseconds == 10000 || milliseconds == 5000);
            if (milliseconds == 100 && ExitAfterReady) Exited = true;
            return Exited;
        }
        public void CloseInput()
        {
            Closed++;
            if (BrokenPipe) throw new IOException();
            if (CloseFails) throw new InvalidOperationException();
            Exited = !Hang;
        }
        public void Kill()
        {
            Killed++;
            Exited = !KillHangs;
        }
        public void Dispose() { Disposed++; }
    }

    private static void Check(bool condition)
    {
        if (!condition) throw new Exception("Lifecycle assertion failed.");
    }

    private static void Fails<T>(Action action) where T : Exception
    {
        try { action(); }
        catch (Exception error)
        {
            if (error is T) return;
            throw;
        }
        throw new Exception("Operation unexpectedly succeeded.");
    }

    private static void Main(string[] args)
    {
        var lifetime = new HubLifetime();
        var child = new Child();
        using (var stop = new ManualResetEvent(false))
        switch (args[0])
        {
            case "retained-pipe-writers":
                CheckRetainedPipeWriters();
                return;
            case "ready-lines":
                string first = "Xpotato Hub service: verified";
                string second = "Xpotato Hub: http://127.0.0.1:4317/project/";
                int complete = (first + "\n" + second + "\n").Length;
                foreach (string end1 in new[] { "\n", "\r\n" })
                foreach (string end2 in new[] { "\n", "\r\n" })
                {
                    int matched = 0;
                    foreach (char value in first + end1 + second + end2)
                        matched = HubProcess.MatchReadyByte(matched, (byte)value);
                    Check(matched == complete);
                }
                foreach (string invalid in new[] { second + "\n", first + "\n", first + "\rX",
                    first + "\n" + second + "\rX", first + "\n\n" + second + "\n",
                    first + "\n" + first + "\n" })
                {
                    int matched = 0;
                    foreach (char value in invalid)
                    {
                        matched = HubProcess.MatchReadyByte(matched, (byte)value);
                        if (matched < 0) break;
                    }
                    Check(matched != complete);
                }
                return;
            case "running-before-launch":
                int polls = 0;
                child.DuringReadiness = () => stop.Set();
                Check(lifetime.Supervise(
                    () => ++polls == 1 ? ServiceControllerStatus.StartPending : ServiceControllerStatus.Running,
                    () => { Check(polls == 2); return child; }, stop));
                Check(child.Closed == 1 && child.Killed == 0);
                break;
            case "invalid-status":
                Check(!lifetime.Supervise(() => ServiceControllerStatus.Stopped,
                    () => { throw new Exception("Unexpected launch."); }, stop));
                return;
            case "pending-timeout":
                Check(!HubLifetime.WaitForRunning(() => ServiceControllerStatus.StartPending, stop, 100));
                return;
            case "stop-before-running":
                Check(lifetime.Supervise(() => { stop.Set(); return ServiceControllerStatus.StartPending; },
                    () => { throw new Exception("Unexpected launch."); }, stop));
                return;
            case "launch-failure":
                Fails<IOException>(() => lifetime.Supervise(() => ServiceControllerStatus.Running,
                    () => { throw new IOException(); }, stop));
                return;
            case "graceful":
                lifetime.Start(() => child, stop);
                Check(lifetime.Stop() && lifetime.Stop());
                Fails<InvalidOperationException>(() => lifetime.Start(() => {
                    throw new Exception("Attempted relaunch.");
                }, stop));
                Check(child.Closed == 1 && child.Killed == 0);
                break;
            case "startup-timeout":
                child.Ready = false;
                child.Hang = true;
                Fails<InvalidOperationException>(() => lifetime.Start(() => child, stop));
                Check(child.Closed == 1 && child.Killed == 1);
                break;
            case "startup-exit":
                child.Exited = true;
                Fails<InvalidOperationException>(() => lifetime.Start(() => child, stop));
                Check(child.Closed == 0 && child.Killed == 0);
                break;
            case "unexpected-exit":
                child.ExitAfterReady = true;
                Check(!lifetime.Supervise(() => ServiceControllerStatus.Running, () => child, stop));
                Check(!lifetime.Stop() && child.Closed == 0 && child.Killed == 0);
                break;
            case "failed-shutdown":
                lifetime.Start(() => child, stop);
                child.ExitCode = 1;
                Check(!lifetime.Stop() && child.Closed == 1 && child.Killed == 0);
                break;
            case "stop-timeout":
                child.Hang = true;
                lifetime.Start(() => child, stop);
                Check(!lifetime.Stop() && child.Closed == 1 && child.Killed == 1);
                break;
            case "broken-pipe":
                child.BrokenPipe = true;
                lifetime.Start(() => child, stop);
                Check(!lifetime.Stop() && child.Closed == 1 && child.Killed == 1);
                break;
            case "close-input-failure":
                child.CloseFails = true;
                lifetime.Start(() => child, stop);
                Check(!lifetime.Stop() && child.Closed == 1 && child.Killed == 1);
                break;
            case "kill-timeout":
                child.Hang = true;
                child.KillHangs = true;
                lifetime.Start(() => child, stop);
                Fails<System.TimeoutException>(() => lifetime.Stop());
                Check(child.Closed == 1 && child.Killed == 1);
                break;
            default:
                throw new ArgumentException();
        }
        Check(child.Disposed == 1);
    }

    private static void CheckRetainedPipeWriters()
    {
        using (var output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
        using (var errors = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
        using (var borrowedWriter = new SafeFileHandle(output.ClientSafePipeHandle.DangerousGetHandle(), false))
        using (var writer = new FileStream(borrowedWriter, FileAccess.Write))
        using (var cancel = new CancellationTokenSource())
        {
            var ready = new TaskCompletionSource<bool>();
            var outputDrain = Task.Run(() => HubProcess.DrainPipe(output.SafePipeHandle, ready, cancel.Token));
            var errorDrain = Task.Run(() => HubProcess.DrainPipe(errors.SafePipeHandle, null, cancel.Token));
            var drains = new[] { outputDrain, errorDrain };
            try
            {
                byte[] lines = Encoding.ASCII.GetBytes("Xpotato Hub service: verified\r\n" +
                    "Xpotato Hub: http://127.0.0.1:4317/project/\r\n");
                writer.Write(lines, 0, lines.Length);
                writer.Flush();
                Check(ready.Task.Wait(5000) && ready.Task.Result);
                Check(!outputDrain.IsCompleted && !errorDrain.IsCompleted);
            }
            finally
            {
                // 両方の書き込みハンドルを保持し、EOF が届かない状態で止める。
                cancel.Cancel();
                Check(Task.WaitAll(drains, 5000));
            }
        }
    }
}
`;

test('compile the x64 service and exercise its lifecycle in isolation', { skip }, async t => {
  const work = mkdtempSync(join(tmpdir(), 'hub-service-'));
  try {
    const stub = join(work, 'Harness.cs');
    const serviceExe = join(work, 'HubService.exe');
    const harnessExe = join(work, 'Harness.exe');
    const options = { cwd: work, encoding: 'utf8', timeout: 15000, windowsHide: true };
    const run = (exe, args) => {
      const result = spawnSync(exe, args, options);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    };
    const flags = ['/nologo', '/noconfig', '/codepage:65001', '/target:exe', '/platform:x64', '/warnaserror',
      '/reference:' + join(compilerDir, 'System.dll'),
      '/reference:' + join(compilerDir, 'System.ServiceProcess.dll')];
    await t.test('service entry point compiles', () => {
      run(compiler, [...flags, '/out:' + serviceExe, source]);
    });
    writeFileSync(stub, harness, { flag: 'wx' });
    await t.test('fake child harness compiles', () => {
      run(compiler, [...flags, '/reference:' + join(compilerDir, 'System.Core.dll'),
        '/main:Harness', '/out:' + harnessExe, source, stub]);
    });
    if (!existsSync(harnessExe)) return;
    for (const scenario of ['ready-lines', 'running-before-launch', 'invalid-status', 'pending-timeout',
      'stop-before-running', 'launch-failure', 'graceful', 'startup-timeout', 'startup-exit', 'unexpected-exit',
      'failed-shutdown', 'stop-timeout', 'broken-pipe', 'close-input-failure', 'kill-timeout',
      'retained-pipe-writers']) {
      await t.test(scenario, () => run(harnessExe, [scenario]));
    }
  } finally {
    rmSync(work, { recursive: true });
  }
});
