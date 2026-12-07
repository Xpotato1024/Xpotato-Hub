import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const windowsEnvironment = [
  'SystemRoot', 'WINDIR', 'SystemDrive', 'USERPROFILE', 'LOCALAPPDATA',
  'APPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'PATH',
];

export function codexChild(executable, profile) {
  const env = Object.fromEntries(windowsEnvironment
    .filter(name => process.env[name] !== undefined)
    .map(name => [name, process.env[name]]));
  return spawn(executable, [
    'app-server', '--listen', 'stdio://',
    '-c', 'cli_auth_credentials_store="file"',
    '-c', 'analytics.enabled=false',
    '-c', 'feedback.enabled=false',
    '-c', 'otel.exporter="none"',
    '-c', 'otel.trace_exporter="none"',
    '-c', 'otel.metrics_exporter="none"',
  ], {
    cwd: profile,
    env: { ...env, CODEX_HOME: profile, RUST_LOG: 'off', CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
}

export function appServer(child, onCompletion, onDisconnect, timeoutMs) {
  const decoder = new StringDecoder('utf8');
  const closed = new Promise(resolve => child.once('close', resolve));
  let stopping = false;
  let nextId = 0;
  let pending;
  let line = '';

  function stop(unexpected = false) {
    if (stopping) return closed;
    stopping = true;
    line = '';
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('App Server disconnected'));
      pending = undefined;
    }
    child.stdin.destroy();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    if (unexpected) onDisconnect();
    return closed;
  }

  function receive(message) {
    if (!message || typeof message !== 'object') throw new Error('Invalid App Server response');
    if (Object.hasOwn(message, 'method')) {
      if (Object.hasOwn(message, 'id')) throw new Error('Unexpected App Server request');
      if (message.method === 'account/login/completed') onCompletion(message.params);
      return;
    }
    if (!pending || message.id !== pending.id) return;
    const request = pending;
    pending = undefined;
    clearTimeout(request.timer);
    if (message.error || !Object.hasOwn(message, 'result')) request.reject(new Error('App Server request failed'));
    else request.resolve(message.result);
  }

  child.once('error', () => { void stop(true); });
  child.once('exit', () => { void stop(true); });
  child.stdin.on('error', () => { void stop(true); });
  child.stdout.on('error', () => { void stop(true); });
  child.stdout.on('data', chunk => {
    if (stopping) return;
    const lines = decoder.write(chunk).split('\n');
    try {
      for (const [index, part] of lines.entries()) {
        line += part;
        if (line.length > 256 * 1024) throw new Error('Oversized App Server response');
        if (index === lines.length - 1) break;
        if (line.trim()) receive(JSON.parse(line));
        line = '';
        if (stopping) break;
      }
    } catch {
      void stop(true);
    }
  });

  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  function request(method, params) {
    if (stopping || pending) return Promise.reject(new Error('App Server unavailable'));
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { void stop(true); }, timeoutMs);
      pending = { id, timer, resolve, reject };
      send({ id, method, params });
    });
  }

  return {
    async initialize() {
      const result = await request('initialize', {
        clientInfo: { name: 'xpotato_hub_codex_auth', title: 'Xpotato-Hub', version: '0.1.0' },
      });
      if (stopping || typeof result?.userAgent !== 'string') throw new Error('Incompatible App Server');
      send({ method: 'initialized' });
    },
    read: () => request('account/read', { refreshToken: false }),
    start: () => request('account/login/start', { type: 'chatgptDeviceCode' }),
    cancel: loginId => request('account/login/cancel', { loginId }),
    stop,
  };
}
