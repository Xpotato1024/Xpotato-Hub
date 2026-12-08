import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { composePayload, createManifest, payloadPaths, readSnapshot, verifyNodeExecutable, verifyStaticImports, verifyWorktreeFile } from './build.mjs';

const repo = realpathSync.native(fileURLToPath(new URL('../../../../', import.meta.url)));
const hub = ['apps/local-hub/server.mjs', 'apps/local-hub/storage/store.mjs', 'public/style.css'];
const runner = ['local-runner/cli.mjs', 'local-hub/server.mjs'];
const installScript = new URL('./install-ci.ps1', import.meta.url);

test('runtime installer requires enabled built-in Administrator membership before signing or trust edits', () => {
  const script = readFileSync(installScript, 'utf8');
  assert.match(script, /\$identity = \[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)/u);
  assert.match(script, /\$principal = \[Security\.Principal\.WindowsPrincipal\]::new\(\$identity\)\s+\$role = \[Security\.Principal\.WindowsBuiltInRole\]::Administrator\s+\$isAdministrator = \$principal\.IsInRole\(\$role\)/u);
  assert.match(script, /if \(!\$isAdministrator\) \{\s+throw 'Expected an elevated CI caller\.'/u);
  const gate = script.indexOf("throw 'Expected an elevated CI caller.'");
  for (const operation of ['New-SelfSignedCertificate', '$store.Add($publicCert)']) {
    assert.ok(script.indexOf(operation) > gate, operation);
  }
  assert.match(script, /MSIX_RUNTIME_CALLER_ROLE principal_type=.*role_type=.*role=\$role role_value=\$\(\[int\]\$role\) enabled=\$isAdministrator/u);
  assert.doesNotMatch(script, /Write-(?:Host|Warning)[^\r\n]*\$sid\b/iu);
});

test('PowerShell parses the runtime installer without executing it', { skip: process.platform !== 'win32' }, () => {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $tokens = $errors = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile($env:HUB_MSIX_INSTALL_SCRIPT, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
  `], { env: { ...process.env, HUB_MSIX_INSTALL_SCRIPT: fileURLToPath(installScript) } });
});

function testWithVmModules(name, run) {
  test(name, () => {
    if (vm.SourceTextModule) return run();
    assert.ok(!process.execArgv.includes('--experimental-vm-modules'), 'Flagged child must support VM modules');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, [
      '--experimental-vm-modules', '--test', '--test-isolation=none', '--test-reporter=tap',
      `--test-name-pattern=^${RegExp.escape(name)}$`, fileURLToPath(import.meta.url),
    ], { cwd: repo, env, encoding: 'utf8' });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
    assert.match(child.stdout, /^# tests 1$/mu);
    assert.match(child.stdout, /^# pass 1$/mu);
  });
}

test('layout uses exact asset paths, coalesces shared files, and rejects private roots and aliases', () => {
  assert.equal(payloadPaths(hub, runner).filter(path => path === hub[0]).length, 1);
  assert.throws(() => payloadPaths([...hub, 'runtime/data/tasks.json'], runner), /UNEXPECTED_PAYLOAD_PATH/u);
  assert.throws(() => payloadPaths([...hub, 'public/STYLE.css'], runner), /UNEXPECTED_PAYLOAD_PATH/u);
  assert.throws(() => payloadPaths([...hub, 'public/../runtime/settings.json'], runner), /INVALID_PAYLOAD_PATH/u);
  assert.throws(() => payloadPaths(hub, []), /MISSING_RUNTIME_ENTRY/u);
});

testWithVmModules('module fixture requires exact import targets under the layout', () => {
  const files = new Map([
    ['hub-entry.mjs', Buffer.from("import './apps/local-hub/server.mjs';")],
    [hub[0], Buffer.from("import 'node:http';")],
    ['public/management.mjs', Buffer.from("import '/project/ui/example.mjs';")],
    ['project-overview/ui/example.mjs', Buffer.from('export const example = 1;')],
  ]);
  verifyStaticImports(files);
  files.delete('project-overview/ui/example.mjs');
  assert.throws(() => verifyStaticImports(files), /MISSING_STATIC_IMPORT: public\/management.mjs/u);
  files.delete('public/management.mjs');
  files.delete(hub[0]);
  assert.throws(() => verifyStaticImports(files), /MISSING_STATIC_IMPORT: hub-entry.mjs/u);
});

test('changed and missing source paths fail validation without writing fixtures', () => {
  const committedPath = 'public/style.css';
  verifyWorktreeFile(repo, committedPath, readFileSync(join(repo, committedPath)));
  assert.throws(() => verifyWorktreeFile(repo, committedPath, Buffer.from('fixture bytes')), /WORKTREE_PAYLOAD_MISMATCH/u);
  assert.throws(() => verifyWorktreeFile(repo, 'public/absent-msix-fixture.mjs', Buffer.alloc(0)), /WORKTREE_PAYLOAD_MISMATCH/u);
});

test('manifest records only package-relative launch paths and deterministic hashes', () => {
  const files = new Map([['public/style.css', Buffer.from('fixture')], ['hub-entry.mjs', Buffer.alloc(0)]]);
  const manifest = createManifest('fixture-revision', files);
  assert.deepEqual(manifest.entrypoints, { hub: 'hub-entry.mjs', runner: 'apps/local-runner/cli.mjs' });
  assert.equal(manifest.executable, 'bin/node.exe');
  assert.deepEqual(Object.keys(manifest.files), ['hub-entry.mjs', 'public/style.css']);
  assert.equal(manifest.files['public/style.css'], createHash('sha256').update('fixture').digest('hex'));
});

test('runtime input requires its SHA-256 pin and Windows x64 executable headers', () => {
  const exe = Buffer.alloc(128);
  exe.write('MZ');
  exe.writeUInt32LE(64, 60);
  exe.writeUInt32LE(0x4550, 64);
  exe.writeUInt16LE(0x8664, 68);
  exe.writeUInt16LE(2, 86);
  exe.writeUInt16LE(0x20b, 88);
  const hash = () => createHash('sha256').update(exe).digest('hex');
  const pin = hash();
  verifyNodeExecutable(exe, pin);
  assert.throws(() => verifyNodeExecutable(exe, ''), /SHA256_PIN_REQUIRED/u);
  exe.writeUInt16LE(0x14c, 68);
  assert.throws(() => verifyNodeExecutable(exe, pin), /SHA256_MISMATCH/u);
  assert.throws(() => verifyNodeExecutable(exe, hash()), /X64_PE_REQUIRED/u);
});

testWithVmModules('composes real Hub static files and the existing Runner CLI from a committed revision', async () => {
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.throws(() => readSnapshot(repo, revision, ['public/absent-msix-fixture.mjs'], false), /MISSING_OR_UNTRACKED/u);
  const files = await composePayload(repo, revision, false);
  for (const path of [...hub, 'project-overview/index.html', 'project-overview/styles.css', 'apps/local-runner/cli.mjs']) {
    const original = execFileSync('git', ['show', `${revision}:${path}`], { cwd: repo });
    assert.deepEqual(files.get(path), original, path);
  }
  assert.match(files.get('hub-entry.mjs').toString(), /import \{ createServer \} from '\.\/apps\/local-hub\/server\.mjs'/u);
  assert.ok([...files.keys()].every(path => !path.startsWith('runtime/') && !path.endsWith('.cjs')));
});
