import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = fileURLToPath(new URL('./HubService.cs', import.meta.url));
const launcher = new URL('../launcher.cjs', import.meta.url);
const compilerDir = process.env.SystemRoot &&
  join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const compiler = compilerDir && join(compilerDir, 'csc.exe');
const skip = process.platform !== 'win32' ? 'Windows required' :
  !compiler || !existsSync(compiler) ? '64-bit .NET Framework compiler required' : false;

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
using Xpotato.Hub;

internal static class Harness
{
    private sealed class Child : IHubChild
    {
        internal bool Ready = true;
        internal bool Exited;
        internal bool Hang;
        internal bool BrokenPipe;
        internal bool KillHangs;
        internal int Closed;
        internal int Killed;
        internal int Disposed;
        public int ExitCode { get; set; }
        public bool WaitUntilReady(int milliseconds)
        {
            Check(milliseconds == 30000);
            return Ready;
        }
        public bool WaitForExit(int milliseconds)
        {
            Check(milliseconds == 0 || milliseconds == 10000 || milliseconds == 5000);
            return Exited;
        }
        public void CloseInput()
        {
            Closed++;
            if (BrokenPipe) throw new IOException();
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
        switch (args[0])
        {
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
            case "graceful":
                lifetime.Start(() => child);
                Check(lifetime.Stop() && lifetime.Stop());
                Fails<InvalidOperationException>(() => lifetime.Start(() => {
                    throw new Exception("Attempted relaunch.");
                }));
                Check(child.Closed == 1 && child.Killed == 0);
                break;
            case "startup-timeout":
                child.Ready = false;
                child.Hang = true;
                Fails<InvalidOperationException>(() => lifetime.Start(() => child));
                Check(child.Closed == 1 && child.Killed == 1);
                break;
            case "startup-exit":
                child.Exited = true;
                Fails<InvalidOperationException>(() => lifetime.Start(() => child));
                Check(child.Closed == 0 && child.Killed == 0);
                break;
            case "unexpected-exit":
                lifetime.Start(() => child);
                child.Exited = true;
                Check(!lifetime.Stop() && child.Closed == 0 && child.Killed == 0);
                break;
            case "failed-shutdown":
                lifetime.Start(() => child);
                child.ExitCode = 1;
                Check(!lifetime.Stop() && child.Closed == 1 && child.Killed == 0);
                break;
            case "stop-timeout":
                child.Hang = true;
                lifetime.Start(() => child);
                Check(!lifetime.Stop() && child.Closed == 1 && child.Killed == 1);
                break;
            case "broken-pipe":
                child.BrokenPipe = true;
                lifetime.Start(() => child);
                Check(!lifetime.Stop() && child.Closed == 1 && child.Killed == 1);
                break;
            case "kill-timeout":
                child.Hang = true;
                child.KillHangs = true;
                lifetime.Start(() => child);
                Fails<TimeoutException>(() => lifetime.Stop());
                Check(child.Closed == 1 && child.Killed == 1);
                break;
            default:
                throw new ArgumentException();
        }
        Check(child.Disposed == 1);
    }
}
`;

test('compile the x64 service and exercise its lifecycle in isolation', { skip }, async t => {
  const work = mkdtempSync(join(tmpdir(), 'hub-service-'));
  try {
    const stub = join(work, 'Harness.cs');
    const serviceExe = join(work, 'HubService.exe');
    const harnessExe = join(work, 'Harness.exe');
    const options = { cwd: work, env: { SystemRoot: process.env.SystemRoot, TMP: work, TEMP: work },
      encoding: 'utf8', timeout: 15000, windowsHide: true };
    const run = (exe, args) => {
      const result = spawnSync(exe, args, options);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    };
    const flags = ['/nologo', '/noconfig', '/target:exe', '/platform:x64', '/warnaserror',
      '/reference:' + join(compilerDir, 'System.dll'),
      '/reference:' + join(compilerDir, 'System.ServiceProcess.dll')];
    await t.test('service entry point compiles', () => {
      run(compiler, [...flags, '/out:' + serviceExe, source]);
    });
    writeFileSync(stub, harness, { flag: 'wx' });
    await t.test('fake child harness compiles', () => {
      run(compiler, [...flags, '/main:Harness', '/out:' + harnessExe, source, stub]);
    });
    if (!existsSync(harnessExe)) return;
    for (const scenario of ['ready-lines', 'graceful', 'startup-timeout', 'startup-exit', 'unexpected-exit',
      'failed-shutdown', 'stop-timeout', 'broken-pipe', 'kill-timeout']) {
      await t.test(scenario, () => run(harnessExe, [scenario]));
    }
  } finally {
    rmSync(work, { recursive: true });
  }
});
