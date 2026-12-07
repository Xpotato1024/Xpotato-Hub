import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export const SOURCE_CORRECTION_PROFILE = 'fixture-source-v1';
export const SOURCE_CORRECTION_REPO = 'Xpotato1024/hub-github-fixture';
export const SOURCE_CORRECTION_INSTRUCTION = 'README.md の Integration marker を pending から verified に変更する';
const README = 'README.md';
const BEFORE = '# Hub correction fixture\n\nIntegration marker: pending\n';
const AFTER = BEFORE.replace('pending', 'verified');
const BASE = '630a58cb7ff28b05c1a6eabd20ac0aa110ebca4f';
const hash = value => createHash('sha256').update(value).digest('hex');

export function createSourceCorrection({ scratch, gitExecutable }) {
  if (![scratch, gitExecutable].every(path => typeof path === 'string' && isAbsolute(path)) ||
      (process.platform === 'win32' && !gitExecutable.toLowerCase().endsWith('.exe'))) {
    throw new Error('ソース試験には専用の一時保存先と Git 実行ファイルの絶対パスが必要です');
  }
  gitExecutable = realpathSync.native(gitExecutable);
  if (realpathSync.native(scratch) !== scratch || !lstatSync(scratch).isDirectory() ||
      !lstatSync(gitExecutable).isFile()) throw new Error('ソース試験用のパスを確認してください');

  return () => {
    if (realpathSync.native(scratch) !== scratch) throw new Error('一時保存先が変わりました');
    const checkout = mkdtempSync(join(scratch, 'hub-source-'));
    const deadline = performance.now() + 5000;
    const file = join(checkout, README);
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:systemroot|windir)$/iu.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Hub Fixture', GIT_AUTHOR_EMAIL: 'hub-fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Hub Fixture', GIT_COMMITTER_EMAIL: 'hub-fixture@example.invalid',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      TMPDIR: checkout, TMP: checkout, TEMP: checkout,
    };
    const git = (args, input) => {
      const timeout = Math.ceil(deadline - performance.now());
      if (timeout <= 0) throw new Error('ソース試験が制限時間を超えました');
      return execFileSync(gitExecutable, [
        '--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false',
        '-c', 'core.fileMode=false', '-c', 'commit.gpgSign=false', ...args,
      ], { cwd: checkout, env, input, encoding: 'utf8', timeout, maxBuffer: 64 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    };
    const status = () => git(['status', '--porcelain=v1', '--ignored', '--untracked-files=all', '-z']);
    const head = () => git(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    try {
      git(['init', '--quiet', '--template=', '--initial-branch=fixture', '--object-format=sha1']);
      writeFileSync(file, BEFORE, { flag: 'wx' });
      git(['add', '--', README]);
      git(['commit', '--quiet', '-m', 'Seed source correction fixture']);
      const headSha = head();
      if (headSha !== BASE || status() !== '' || readFileSync(file, 'utf8') !== BEFORE) {
        throw new Error('ソース試験の作業ツリーが基準版と一致しません');
      }

      writeFileSync(file, AFTER);
      const artifactText = readFileSync(file, 'utf8');
      if (artifactText !== AFTER || status() !== ` M ${README}\0` || head() !== BASE) {
        throw new Error('許可された編集と実際の変更が一致しません');
      }
      const diff = git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--full-index', '--', README]);
      git(['diff', '--check']);
      git(['apply', '--reverse', '--check', '-'], diff);
      return {
        profile: SOURCE_CORRECTION_PROFILE,
        checkout: { expectedSha: BASE, headSha },
        artifact: { path: README, text: artifactText, sha256: hash(artifactText), diff, diffSha256: hash(diff) },
        validation: { status: 'passed', changedPaths: [README], checks: ['exact-content', 'git-diff-check', 'reverse-apply-check'] },
      };
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  };
}
