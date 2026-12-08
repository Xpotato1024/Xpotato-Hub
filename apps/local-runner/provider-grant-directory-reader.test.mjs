import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { verifyProviderGrantDirectoryPolicy } from './provider-grant-directory-policy.mjs';
import { probeProviderOwnerBindingFixture, readCurrentProtectedProviderGrants, readProviderGrantDirectorySnapshot as read,
  readProtectedRunnerReferences, readProviderOwnerBindingSnapshot } from './provider-grant-directory-reader.mjs';
import { ownerBindingFilename } from './provider-owner-binding.mjs';
import { normalizeWindowsFileAccessMask } from './windows-file-access-mask.mjs';

const system = 'S-1-5-18';
const everyone = 'S-1-1-0';
const directory = "C:\\Approved\\[fixture]'日本";
const paths = ['C:\\', 'C:\\Approved', directory, directory + '\\provider-setup-grants.json'];

function fixture() {
  return {
    fixedLocalVolume: true,
    entries: paths.map((path, index) => ({
      path,
      kind: index === 3 ? 'file' : 'directory',
      reparsePoint: false,
      ownerSid: system,
      daclProtected: index >= 2,
      daclCanonical: true,
      aces: [{ type: 'allow', sid: system, mask: 0x001f01ff, flags: 0 }],
    })),
  };
}

function output(snapshot) {
  return Buffer.from(JSON.stringify(snapshot), 'utf8');
}

test('reads only the approved chain and fixed filename, with paths as stdin data', async () => {
  const observed = fixture();
  observed.entries[1].aces.unshift({ type: 'deny', sid: everyone, mask: 2, flags: 3 });
  observed.entries[1].aces.push({ type: 'allow', sid: everyone, mask: 0x001200a9, flags: 0x13 });
  observed.entries[1].aces.push({ ...observed.entries[1].aces.at(-1) });
  const snapshot = await read(directory, {
    run: async (executable, args, input) => {
      assert.equal(executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
      assert.equal(args.length, 5);
      assert.ok(executable.length + args.join(' ').length + 4 < 32_767);
      const script = Buffer.from(args[4], 'base64').toString('utf16le');
      assert.ok(!script.includes(directory));
      assert.deepEqual(Buffer.from(input.trimEnd(), 'base64').toString('utf8').split('\n'), paths);
      return output(observed);
    },
  });
  assert.deepEqual(snapshot, observed);
  const policy = { protectedDirectory: directory, expectedOwnerSid: system, trustedSids: [] };
  assert.equal(verifyProviderGrantDirectoryPolicy(policy, snapshot), true);
  snapshot.entries[1].aces.at(-1).mask |= 2;
  assert.equal(verifyProviderGrantDirectoryPolicy(policy, snapshot), false);
});

test('Runner references and current approvals use fixed same-handle payload readers', async () => {
  const bytes = Buffer.from('{"schemaVersion":1}');
  const sample = fixture();
  const leaf = sample.entries.at(-1);
  leaf.payload = bytes.toString('base64');
  const verifyCall = (exe, args, input) => {
    assert.equal(exe, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.ok(exe.length + args.join(' ').length + 4 < 32_767);
    assert.deepEqual(Buffer.from(input.trim(), 'base64').toString('utf8').split('\n'),
      [system, ...paths.slice(0, -1), leaf.path]);
  };
  const run = (exe, args, { input, shell }) => {
    verifyCall(exe, args, input);
    assert.equal(shell, false);
    return { status: 0, signal: null, stdout: output(sample), stderr: Buffer.alloc(0) };
  };
  assert.deepEqual(readCurrentProtectedProviderGrants(directory, system, { run })?.bytes, bytes);
  assert.equal(readCurrentProtectedProviderGrants(directory, system, {
    run: (...args) => ({ ...run(...args), stderr: Buffer.from('failed') }),
  }), null);

  leaf.path = directory + '\\provider-runner.json';
  const record = await readProtectedRunnerReferences(directory, system, {
    run: async (...args) => { verifyCall(...args); return output(sample); },
  });
  assert.deepEqual(record?.bytes, bytes);
  assert.equal(record.snapshot.entries.at(-1).path, leaf.path);
});

test('rejects ambiguous, remote, device, and out-of-bounds paths before launch', async () => {
  let launches = 0;
  for (const path of [
    undefined, 'relative', 'C:relative', 'C:\\', '\\\\server\\share\\dir', '\\\\?\\C:\\dir', 'C:/dir',
    'C:\\dir\\..\\elsewhere', 'C:\\dir\\.\\child', 'C:\\dir\\\\other', 'C:\\dir\\', 'C:\\dir:stream',
    'C:\\dir\\nul.txt', 'C:\\COM¹.txt', 'C:\\dir.\\child', 'C:\\dir ', 'C:\\dir*', "C:\\dir\n",
    'C:\\dir\u0000tail', 'C:\\dir\ud800', 'C:\\' + 'a'.repeat(256), 'C:\\' + 'a\\'.repeat(31) + 'a',
  ]) {
    assert.equal(await read(path, { run: async () => { launches++; } }), null);
  }
  assert.equal(launches, 0);
});

test('rejects missing, mismatched and unsupported evidence atomically', async () => {
  for (const mutate of [
    s => { delete s.fixedLocalVolume; },
    s => { s.fixedLocalVolume = false; },
    s => { s.entries.pop(); },
    s => { s.entries.reverse(); },
    s => { s.entries[1].path += '\\unexpected'; },
    s => { s.entries[1].kind = 'file'; },
    s => { s.entries[1].reparsePoint = true; },
    s => { s.entries[1].ownerSid = 'S-1-5-4294967296'; },
    s => { s.entries[1].daclCanonical = false; },
    s => { s.entries[1].daclProtected = 0; },
    s => { s.entries[1].aces = null; },
    s => { s.entries[1].aces = []; },
    s => { s.entries[1].aces = Array(257).fill(s.entries[1].aces[0]); },
    s => { s.entries[1].aces[0].type = 'object-allow'; },
    s => { s.entries[1].aces[0].opaque = '00'; },
    s => { s.entries[1].aces[0].flags = 0x40; },
    s => { s.entries[1].aces[0].flags = 8; },
    s => { s.entries[2].aces[0].flags = 0x10; },
    s => { s.entries[3].aces[0].flags = 1; },
    s => { s.entries[1].aces[0].mask = 0x80000000; },
    s => { s.entries[1].aces.push({ ...s.entries[1].aces[0], type: 'deny' }); },
  ]) {
    const snapshot = fixture();
    mutate(snapshot);
    assert.equal(await read(directory, { run: async () => output(snapshot) }), null, mutate.toString());
  }
});

test('rejects failed, over-limit, partial or non-UTF-8 process output', async () => {
  for (const run of [
    async () => { throw new Error('failed/timeout'); },
    async () => Buffer.alloc(512 * 1024 + 1),
    async () => Buffer.from('{"entries":'),
    async () => Buffer.concat([output(fixture()), Buffer.from([0xff])]),
    async () => output(fixture()).toString('utf8'),
  ]) {
    assert.equal(await read(directory, { run }), null);
  }
});

test('the hosted fixture reports only allowlisted native failure stages', async () => {
  const probe = (status, overrides) => probeProviderOwnerBindingFixture(directory, system, {
    run: () => ({ status, signal: null, stderr: Buffer.alloc(0), stdout: Buffer.from('raw fixture output'), ...overrides }),
  });
  assert.deepEqual(await probe(14), { stage: 'handle-open' });
  assert.deepEqual(await probe(25), { stage: 'descriptor-access-mask' });
  assert.deepEqual(await probe(99), { stage: 'process-unavailable' });
  assert.deepEqual(await probe(14, { stderr: Buffer.from('raw fixture error') }), { stage: 'process-unavailable' });
  assert.deepEqual(await probe(14, { signal: 'SIGKILL' }), { stage: 'process-unavailable' });
  assert.deepEqual(await probe(14, { error: new Error('raw fixture error') }), { stage: 'process-unavailable' });
  assert.deepEqual(await probeProviderOwnerBindingFixture(directory, system, {
    run: () => { throw new Error('raw fixture error'); },
  }), { stage: 'process-unavailable' });
  assert.deepEqual(await probe(0), { stage: 'snapshot-validation' });
});

test('the hosted fixture reuses the stock binding input and snapshot validation', async () => {
  const sample = fixture();
  const leaf = sample.entries.at(-1);
  leaf.path = directory + '\\' + ownerBindingFilename;
  const bytes = Buffer.from('synthetic binding');
  leaf.payload = bytes.toString('base64');
  let stockArgs;
  let stockInput;
  const stock = await readProviderOwnerBindingSnapshot(directory, system, {
    run: async (_exe, args, input) => {
      stockArgs = args;
      stockInput = input;
      return output(sample);
    },
  });
  assert.deepEqual(stock?.bytes, bytes);

  let command;
  const probe = await probeProviderOwnerBindingFixture(directory, system, {
    run: (executable, args, { input }) => {
      command = { executable, args, input };
      return { status: 0, signal: null, stderr: Buffer.alloc(0), stdout: output(sample) };
    },
  });
  assert.deepEqual(probe, { result: stock });
  assert.deepEqual(command.args.slice(0, -1), stockArgs.slice(0, -1));
  assert.equal(Buffer.from(command.args.at(-1), 'base64').toString('utf16le'),
    '$fixtureSnapshotStages = $true\n' + Buffer.from(stockArgs.at(-1), 'base64').toString('utf16le'));
  assert.deepEqual(command.input, Buffer.from(stockInput, 'ascii'));
  assert.ok(command.executable.length + command.args.join(' ').length + 4 < 32_767);

  leaf.payload = 'invalid base64';
  assert.equal(await readProviderOwnerBindingSnapshot(directory, system, { run: async () => output(sample) }), null);
  assert.deepEqual(await probeProviderOwnerBindingFixture(directory, system, {
    run: () => ({ status: 0, signal: null, stderr: Buffer.alloc(0), stdout: output(sample) }),
  }), { stage: 'snapshot-validation' });
});

test('Windows PowerShell reports a probe stage for malformed input and keeps the stock exit code', {
  skip: process.platform !== 'win32',
}, async () => {
  const input = Buffer.from('!\n');
  let probeExit;
  const probe = await probeProviderOwnerBindingFixture(directory, system, {
    run: (executable, args, options) => {
      const child = spawnSync(executable, args, { ...options, input });
      probeExit = [child.status, child.stdout?.length, child.stderr?.length];
      return child;
    },
  });
  assert.deepEqual(probe, { stage: 'input' });
  assert.deepEqual(probeExit, [11, 0, 0]);

  let stockExit;
  const stock = await readProviderOwnerBindingSnapshot(directory, system, {
    run: async (executable, args) => {
      const child = spawnSync(executable, args, { input, timeout: 5_000, windowsHide: true });
      stockExit = [child.status, child.stdout?.length, child.stderr?.length];
      if (child.status !== 0) throw new Error('Synthetic input rejected');
      return child.stdout;
    },
  });
  assert.equal(stock, null);
  assert.deepEqual(stockExit, [1, 0, 0]);
});

test('Windows PowerShell validates binary ACLs and reads binding bytes through the same handle in memory', {
  skip: process.platform !== 'win32',
}, async () => {
  let command;
  await readProviderOwnerBindingSnapshot(directory, system, {
    run: async (executable, args) => { command = { executable, args }; },
  });
  const source = Buffer.from(command.args.at(-1), 'base64').toString('utf16le');
  const fixtureStart = source.indexOf('    $inputBytes =');
  assert.ok(fixtureStart > 0);
  // Run the fixed parser and native binding declarations with synthetic
  // descriptors. The test replaces the path probes and touches no ACLs.
  const probe = source.slice(0, fixtureStart) + String.raw`
    function Bytes-FromSddl([string]$sddl) {
        $sd = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
        $bytes = [byte[]]::new($sd.BinaryLength)
        $sd.GetBinaryForm($bytes, 0)
        return ,$bytes
    }
    $valid = Bytes-FromSddl 'O:SYD:(D;OICI;0x2;;;WD)(A;OICI;0x1f01ff;;;SY)(A;ID;0x1;;;WD)(A;ID;0x1;;;WD)'
    $result = Read-Descriptor $valid $true
    if ($result.ownerSid -cne 'S-1-5-18' -or -not $result.daclCanonical -or $result.daclProtected -or
        $result.aces.Count -ne 4 -or $result.aces[0].type -ne 'deny' -or $result.aces[0].mask -ne 2 -or
        $result.aces[0].flags -ne 3 -or $result.aces[1].sid -cne 'S-1-5-18' -or
        $result.aces[1].mask -ne 0x1f01ff -or $result.aces[2].flags -ne 16 -or $result.aces[3].mask -ne 1) {
        throw 'Unexpected binary ACE projection'
    }
    $protected = Read-Descriptor (Bytes-FromSddl 'O:SYD:P(A;;0x1f01ff;;;SY)') $false
    if (-not $protected.daclProtected -or $protected.aces.Count -ne 1) { throw 'Invalid protected DACL' }
    $fixtures = @(
        (Bytes-FromSddl 'O:SY'),
        (Bytes-FromSddl 'O:SYD:NO_ACCESS_CONTROL'),
        (Bytes-FromSddl 'O:SYD:'),
        (Bytes-FromSddl 'O:SYD:(A;;0x1;;;SY)(D;;0x2;;;WD)'),
        (Bytes-FromSddl 'O:SYD:(OA;;0x1;11111111-1111-1111-1111-111111111111;;SY)')
    )
    $offset = [BitConverter]::ToInt32($valid, 16) + 8
    $callback = $valid.Clone()
    $callback[$offset] = 10 # ACCESS_DENIED_CALLBACK_ACE_TYPE
    $unknown = $valid.Clone()
    $unknown[$offset] = 127
    $reserved = $valid.Clone()
    $reserved[$offset - 7] = 1 # Reserved byte in the binary ACL header.
    $fixtures += ,$callback
    $fixtures += ,$unknown
    $fixtures += ,$reserved
    foreach ($bytes in $fixtures) {
        $rejected = $false
        try { $null = Read-Descriptor $bytes $true } catch { $rejected = $true }
        if (-not $rejected) { throw 'Unexpected descriptor accepted' }
    }
    class FixtureNative {
        static [int]$Attributes = 0
        static [int]$Links = 1
        static [uint32]$VolumeFlags = 8
        static [string]$Path
        static [string]$RequestedPath = 'C:\Approved\provider-setup-grants.json'
        static [byte[]]$Descriptor
        static [int]$Reads = 0
        static [int]$Closes = 0
        static [int]$PayloadReads = 0
        static [bool]$Binding = $false
        static [IntPtr] CreateFileW([string]$path, [uint32]$access, [uint32]$share, [IntPtr]$sa,
                                   [uint32]$disposition, [uint32]$flags, [IntPtr]$template) {
            $expectedAccess = if ([FixtureNative]::Binding) { 0x20081 } else { 0x20080 }
            $expectedShare = if ([FixtureNative]::Binding) { 1 } else { 7 }
            if ($path -cne [FixtureNative]::RequestedPath -or $access -ne $expectedAccess -or
                $share -ne $expectedShare -or
                $disposition -ne 3 -or $flags -ne 0x02200000) { throw 'Unexpected open' }
            return [IntPtr]42
        }
        static [uint32] GetFileType([IntPtr]$handle) { return 1 }
        static [int] GetFileInformationByHandle([IntPtr]$handle, [IntPtr]$buffer) {
            if ($handle -ne [IntPtr]42) { throw 'Unexpected metadata handle' }
            [Runtime.InteropServices.Marshal]::WriteInt32($buffer, [FixtureNative]::Attributes)
            [Runtime.InteropServices.Marshal]::WriteInt32($buffer, 40, [FixtureNative]::Links)
            return 1
        }
        static [uint32] GetFinalPathNameByHandleW([IntPtr]$handle, [IntPtr]$buffer, [uint32]$capacity, [uint32]$flags) {
            if ($handle -ne [IntPtr]42 -or $flags -ne 2) { throw 'Unexpected path query' }
            $bytes = [Text.Encoding]::Unicode.GetBytes([FixtureNative]::Path)
            [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $buffer, $bytes.Length)
            return [FixtureNative]::Path.Length
        }
        static [int] GetKernelObjectSecurity([IntPtr]$handle, [uint32]$information, [IntPtr]$buffer,
                                             [uint32]$capacity, [ref]$used) {
            if ($handle -ne [IntPtr]42 -or $information -ne 5) { throw 'Unexpected DACL query' }
            [FixtureNative]::Reads++
            $bytes = [FixtureNative]::Descriptor
            [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $buffer, $bytes.Length)
            $used.Value = [uint32]$bytes.Length
            return 1
        }
        static [int] GetVolumeInformationByHandleW([IntPtr]$handle, [IntPtr]$name, [uint32]$nameSize,
            [IntPtr]$serial, [IntPtr]$maxName, [ref]$flags, [IntPtr]$fsName, [uint32]$fsNameSize) {
            if ($handle -ne [IntPtr]42) { throw 'Unexpected volume handle' }
            $flags.Value = [FixtureNative]::VolumeFlags
            return 1
        }
        static [int] CloseHandle([IntPtr]$handle) { [FixtureNative]::Closes++; return 1 }
        static [int] ReadFile([IntPtr]$handle, [IntPtr]$buffer, [uint32]$size, [ref]$read, [IntPtr]$overlapped) {
            if ($handle -ne [IntPtr]42 -or [FixtureNative]::Closes -ne 5 -or
                [FixtureNative]::Reads -ne 2) { throw 'Payload was read without the metadata handle' }
            if ([FixtureNative]::PayloadReads++ -lt 2) {
                [Runtime.InteropServices.Marshal]::WriteByte($buffer, 65)
                $read.Value = [uint32]1
            } else {
                $read.Value = [uint32]0
            }
            return 1
        }
    }
    $native = [FixtureNative]
    $path = 'C:\Approved\provider-setup-grants.json'
    $mapping = '\Device\HarddiskVolume1'
    $resolved = $mapping + $path.Substring(2)
    [FixtureNative]::Descriptor = Bytes-FromSddl 'O:SYD:P(A;;0x1f01ff;;;SY)'
    $buffer = [Runtime.InteropServices.Marshal]::AllocHGlobal(131072)
    try {
        [FixtureNative]::Path = $resolved
        $entry = Read-Entry $path $false $mapping $buffer 131072
        if ($entry.kind -ne 'file' -or $entry.path -cne $path -or $entry.reparsePoint -or
            $entry.aces.Count -ne 1 -or [FixtureNative]::Reads -ne 1) { throw 'Invalid file evidence' }
        foreach ($case in @(
            @{ path = $resolved; links = 1; attributes = 0x400; volume = 8; stage = 17 },
            @{ path = $resolved; links = 2; attributes = 0; volume = 8; stage = 17 },
            @{ path = $mapping + '\Different\provider-setup-grants.json'; links = 1; attributes = 0; volume = 8; stage = 16 },
            @{ path = $resolved; links = 1; attributes = 0; volume = 0; stage = 18 }
        )) {
            [FixtureNative]::Path = $case.path
            [FixtureNative]::Links = $case.links
            [FixtureNative]::Attributes = $case.attributes
            [FixtureNative]::VolumeFlags = $case.volume
            $rejected = $false
            try { $null = Read-Entry $path $false $mapping $buffer 131072 } catch { $rejected = $true }
            if (-not $rejected -or $script:snapshotStage -ne $case.stage -or [FixtureNative]::Reads -ne 1) {
                throw 'Unexpected native rejection stage'
            }
        }
        if ([FixtureNative]::Closes -ne 5) { throw 'Handle left open' }
        [FixtureNative]::Binding = $true
        [FixtureNative]::VolumeFlags = 8
        $handles = [Collections.Generic.List[IntPtr]]::new()
        $binding = Read-Entry $path $false $mapping $buffer 131072 $handles 'S-1-5-18'
        if ($binding.payload -cne 'QUE=' -or $handles.Count -ne 1 -or [FixtureNative]::PayloadReads -ne 3) {
            throw 'Unexpected binding bytes'
        }
        $rejected = $false
        try { $null = Read-Entry $path $false $mapping $buffer 131072 $handles 'S-1-5-19' } catch { $rejected = $true }
        if (-not $rejected -or [FixtureNative]::PayloadReads -ne 3) { throw 'Read for wrong owner' }
        [FixtureNative]::Attributes = 0x400
        $rejected = $false
        try { $null = Read-Entry $path $false $mapping $buffer 131072 $handles 'S-1-5-18' } catch { $rejected = $true }
        if (-not $rejected -or [FixtureNative]::PayloadReads -ne 3) { throw 'Read a reparse point' }
        [FixtureNative]::RequestedPath = 'C:\Approved'
        [FixtureNative]::Path = $mapping + '\Approved'
        [FixtureNative]::Attributes = 0x10
        $directory = Read-Entry 'C:\Approved' $true $mapping $buffer 131072 $handles 'S-1-5-18'
        if ($directory.kind -ne 'directory' -or $directory.ContainsKey('payload') -or $handles.Count -ne 4 -or
            [FixtureNative]::Closes -ne 5 -or [FixtureNative]::PayloadReads -ne 3) {
            throw 'Directory handle was not retained without a payload read'
        }
    } finally {
        [Runtime.InteropServices.Marshal]::FreeHGlobal($buffer)
    }
    [Console]::WriteLine('ok')
} catch {
    [Console]::Error.WriteLine($_.ToString())
    exit 1
}
`;
  const harness = '[scriptblock]::Create([Console]::In.ReadToEnd()).Invoke()';
  const args = [...command.args.slice(0, -1), Buffer.from(harness, 'utf16le').toString('base64')];
  assert.equal(execFileSync(command.executable, args, {
    input: probe, encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 8192, windowsHide: true,
  }).trim(), 'ok');
});

test('Windows binary ACL masks match the JS normalizer and preserve policy rejection', {
  skip: process.platform !== 'win32',
}, async () => {
  let command;
  await read(directory, { run: async (executable, args) => { command = { executable, args }; } });
  const source = Buffer.from(command.args.at(-1), 'base64').toString('utf16le');
  const entryPoint = source.indexOf('\ntry {');
  assert.ok(entryPoint > 0);

  const masks = [
    [0x001200a9, true], [0x80000000, true], [0x20000000, true], [0xa0000000, true],
    [0x40000000, false], [0x10000000, false], [0xf0000000, false],
    ...[2, 4, 0x10, 0x40, 0x100, 0x10000, 0x40000, 0x80000].map(right => [0x80000000 + right, false]),
    ...[0, 0x200, 0x01000000, 0x02000000, 0x81000000, 0x10000200, 0xffffffff].map(raw => [raw, null]),
  ];
  // Write the exact DWORD into a synthetic descriptor so SDDL parsing cannot
  // remap or reject the mask before the collector sees it.
  const probe = source.slice(0, entryPoint) + String.raw`
$sd = [Security.AccessControl.RawSecurityDescriptor]::new('O:SYD:(A;;0x1;;;WD)')
$bytes = [byte[]]::new($sd.BinaryLength)
$sd.GetBinaryForm($bytes, 0)
$maskOffset = [BitConverter]::ToInt32($bytes, 16) + 12
foreach ($mask in @(${masks.map(([raw]) => `${raw}L`).join(', ')})) {
    [BitConverter]::GetBytes([uint32]$mask).CopyTo($bytes, $maskOffset)
    foreach ($directory in $true, $false) {
        $script:snapshotStage = 20
        try {
            $entry = Read-Descriptor $bytes $directory
            [Console]::WriteLine($entry.aces[0].mask)
        } catch {
            if ($script:snapshotStage -ne 25) { throw }
            [Console]::WriteLine('unsupported')
        }
    }
}
`;
  const harness = '[scriptblock]::Create([Console]::In.ReadToEnd()).Invoke()';
  const args = [...command.args.slice(0, -1), Buffer.from(harness, 'utf16le').toString('base64')];
  const lines = execFileSync(command.executable, args, {
    input: probe, encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 8192, windowsHide: true,
  }).trim().split(/\r?\n/u);
  assert.equal(lines.length, masks.length * 2);

  const policy = { protectedDirectory: directory, expectedOwnerSid: system, trustedSids: [] };
  for (const [index, [raw, allowed]] of masks.entries()) {
    const normalized = normalizeWindowsFileAccessMask(raw);
    for (const [offset, entryIndex] of [[0, 1], [1, 3]]) {
      const nativeMask = lines[index * 2 + offset];
      const label = `0x${raw.toString(16)} at ${paths[entryIndex]}`;
      if (allowed === null) {
        assert.equal(normalized, null, label);
        assert.equal(nativeMask, 'unsupported', label);
        continue;
      }
      assert.equal(nativeMask, String(normalized), label);
      const observed = fixture();
      observed.entries[entryIndex].aces.push({ type: 'allow', sid: everyone, mask: Number(nativeMask), flags: 0 });
      const decoded = await read(directory, { run: async () => output(observed) });
      assert.deepEqual(decoded, observed, label);
      assert.equal(verifyProviderGrantDirectoryPolicy(policy, decoded), allowed, label);
    }
  }
});
