import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { MAX_BYTES } from './index.mjs';
import { runBackupPreview } from './preview-cli.mjs';

const args = ['preview', 'synthetic-workspace'];

async function run(stdin, command = args) {
  let out = '';
  let err = '';
  const code = await runBackupPreview(command, {
    stdin,
    stdout: { write: value => { out += value; } },
    stderr: { write: value => { err += value; } },
  });
  return { code, out, err };
}

test('requires exactly preview and one workspace ID before reading stdin', async () => {
  const stdin = {
    get isTTY() {
      assert.fail('Invalid arguments accessed stdin');
    },
  };
  for (const command of [
    [], ['preview'], ['preview', ''], ['preview', '--from'],
    ['preview', 'synthetic-workspace', 'synthetic-path'], ['restore', 'synthetic-workspace'],
  ]) {
    assert.deepEqual(await run(stdin, command), {
      code: 1, out: '', err: 'Usage: xpotato-hub.exe backup preview WORKSPACE_ID\n',
    });
  }
});

test('rejects interactive input and empty stdin', async () => {
  assert.deepEqual(await run({ isTTY: true }), {
    code: 1, out: '', err: 'Pipe backup bytes to stdin.\n',
  });
  assert.deepEqual(await run(Readable.from([])), {
    code: 1, out: '', err: 'No backup bytes were received on stdin.\n',
  });
});

test('passes the exact byte limit through to contract validation', async () => {
  assert.deepEqual(await run(Readable.from([Buffer.alloc(MAX_BYTES, 0x20)])), {
    code: 1, out: '', err: 'Backup failed contract validation.\n',
  });
});

test('rejects input above the cumulative byte limit without draining stdin', async () => {
  async function* chunks() {
    yield Buffer.alloc(MAX_BYTES);
    yield Buffer.from([0x20]);
    assert.fail('Oversized input was drained');
  }
  assert.deepEqual(await run(chunks()), {
    code: 1, out: '', err: 'Backup input exceeds the byte limit.\n',
  });
});

test('rejects malformed UTF-8 and keeps parser excerpts out of diagnostics', async () => {
  assert.deepEqual(await run(Readable.from([Buffer.from([0xc3]), Buffer.from([0x28])])), {
    code: 1, out: '', err: 'Backup preview requires valid UTF-8.\n',
  });
  assert.deepEqual(await run(Readable.from([Buffer.from('synthetic private row')])), {
    code: 1, out: '', err: 'Backup failed contract validation.\n',
  });
});

test('rejects decoded text streams and suppresses raw stdin errors', async () => {
  assert.deepEqual(await run(Readable.from(['synthetic private row'])), {
    code: 1, out: '', err: 'Backup preview requires raw bytes on stdin.\n',
  });
  async function* brokenInput() {
    throw new Error('synthetic private stream error');
  }
  assert.deepEqual(await run(brokenInput()), {
    code: 1, out: '', err: 'Could not read backup bytes from stdin.\n',
  });
});
