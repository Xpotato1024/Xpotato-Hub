import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = fileURLToPath(new URL('./VerifyHubService.cs', import.meta.url));
const layout = fileURLToPath(new URL('./ServiceLayout.cs', import.meta.url));
const compiler = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';

function withScratch(run) {
  const parent = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(parent, 'verify-hub-service-'));
  try {
    run(scratch);
  } finally {
    assert.equal(dirname(realpathSync(scratch)), parent);
    rmSync(scratch, { recursive: true });
  }
}

function compile(scratch, executable, ...extra) {
  const build = spawnSync(compiler, [
    '/nologo', '/noconfig', '/target:exe', '/platform:x64',
    '/codepage:65001', '/reference:System.dll', `/out:${executable}`, source, layout, ...extra,
  ], { cwd: scratch, timeout: 30000, windowsHide: true });
  assert.ifError(build.error);
  assert.equal(build.status, 0, Buffer.concat([build.stdout, build.stderr]).toString());
}

test('x64 verifier compiles and rejects every tested argument without probing SCM', { skip: process.platform !== 'win32' }, () => {
  withScratch(scratch => {
    const executable = join(scratch, 'VerifyHubService.exe');
    compile(scratch, executable);
    for (const args of [['unexpected'], [''], ['--', 'extra']]) {
      const run = spawnSync(executable, args, { cwd: scratch, timeout: 5000, windowsHide: true });
      assert.ifError(run.error);
      assert.equal(run.signal, null);
      assert.equal(run.status, 1);
      assert.deepEqual(run.stdout, Buffer.from('denied', 'ascii'));
      assert.deepEqual(run.stderr, Buffer.alloc(0));
    }
  });
});

test('verifier requires a running own-process PID and rejects unsafe synthetic ACLs', { skip: process.platform !== 'win32' }, () => {
  withScratch(scratch => {
    const executable = join(scratch, 'DescriptorTest.exe');
    const fixture = join(scratch, 'DescriptorTest.cs');
    writeFileSync(fixture, `
using System;
using System.Security.AccessControl;
using XpotatoHub.Distribution.Windows;

internal static class DescriptorTest
{
    private static void Check(bool expected, string sddl, bool anchor)
    {
        if (VerifyHubService.HasProtectedAcl(new RawSecurityDescriptor(sddl), anchor) != expected)
            throw new InvalidOperationException(sddl);
    }

    private static void Main()
    {
        if (!VerifyHubService.IsRunningOwnProcess(0x10, 4, 123) ||
            VerifyHubService.IsRunningOwnProcess(0x10, 4, 0) ||
            VerifyHubService.IsRunningOwnProcess(0x20, 4, 123))
            throw new InvalidOperationException("Unexpected service identity result.");
        foreach (uint state in new uint[] { 0, 1, 2, 3, 5, 6, 7, 8 })
            if (VerifyHubService.IsRunningOwnProcess(0x10, state, 123))
                throw new InvalidOperationException("Accepted a service outside RUNNING.");

        const string image = "O:BAG:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)";
        const string anchor = "O:SYG:SYD:(A;;FA;;;SY)(A;;0x1200ad;;;BU)(A;OICIIO;FA;;;CO)";
        Check(true, anchor, true);
        Check(false, anchor + "(A;;0x40;;;BU)", true);
        Check(false, anchor + "(A;;WD;;;BU)", true);
        Check(false, anchor + "(A;;SD;;;BU)", true);
        Check(false, anchor.Replace("O:SY", "O:BU"), true);
        Check(false, "O:SYG:SY", true);
        Check(true, image + "(A;ID;0x1200a9;;;" + ServiceLayout.ServiceSid + ")", false);
        Check(false, image + "(A;ID;0x1301bf;;;" + ServiceLayout.ServiceSid + ")", false);
        Check(false, image + "(A;;0x2;;;BU)", false);
        Check(false, image + "(A;;GW;;;BU)", false);
        Check(false, image + "(A;;WO;;;BU)", false);
    }
}`);
    compile(scratch, executable, '/main:DescriptorTest', fixture);
    const run = spawnSync(executable, [], { cwd: scratch, timeout: 5000, windowsHide: true });
    assert.ifError(run.error);
    assert.equal(run.status, 0, Buffer.concat([run.stdout, run.stderr]).toString());
  });
});
