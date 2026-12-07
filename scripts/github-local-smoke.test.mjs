import assert from 'node:assert/strict';
import test from 'node:test';
import { smokeLocalGitHub } from './github-local-smoke.mjs';

const now = Date.UTC(2026, 11, 7);
const token = 'ghs_smoke_fixture';
const slug = 'example-owner/smoke-repo';
const base = 'b'.repeat(40);
const head = 'a'.repeat(40);
const old = 'c'.repeat(40);
const filename = 'smoke.txt';
const args = [slug, '7', base, head, filename];
const env = {
  HUB_GITHUB_CANARY_ENABLED: '1',
  HUB_GITHUB_LIVE_REVIEW_ENABLED: '1',
  HUB_GITHUB_INSTALLATION_ID: '10',
  HUB_GITHUB_REPOSITORY_ID: '20',
  HUB_GITHUB_OWNER_ID: '30',
  HUB_GITHUB_TOKEN_INSTALLATION_ID: '10',
  HUB_GITHUB_INSTALLATION_TOKEN: token,
  HUB_GITHUB_TOKEN_EXPIRES_AT: new Date(now + 600_000).toISOString(),
};
const repo = { id: 20, name: 'smoke-repo', private: true, visibility: 'private',
  owner: { id: 30, login: 'example-owner' } };
const repoPath = '/repositories/20';
const pullPath = repoPath + '/pulls/7';
const branchPath = '/repos/' + slug + '/branches/main';
const classicPath = branchPath + '/protection/required_status_checks';
const rulesPath = '/repos/' + slug + '/rules/branches/main';
const commitPath = repoPath + '/commits/' + head;
const check = { id: 42, name: 'build', app: { id: 50 }, status: 'completed', conclusion: 'success', head_sha: head };
const pull = { id: 40, number: 7, title: token, changed_files: 1, state: 'open',
  base: { repo, sha: base, ref: 'main' }, head: { repo, sha: head, ref: 'smoke' } };

function githubFixture({ checks = [check], protectedBranch = true, visibility = 'private', override } = {}) {
  const repository = { ...repo, private: visibility !== 'public', visibility };
  const paths = [];
  const fetchImpl = async (url, options) => {
    paths.push(url.pathname);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization === 'Bearer ' + token, true);
    const response = override?.(url.pathname, paths);
    if (response) return response;
    const data = {
      '/installation/repositories': { total_count: 1, repositories: [repository] },
      [repoPath]: repository,
      [pullPath]: { ...pull, base: { ...pull.base, repo: repository }, head: { ...pull.head, repo: repository } },
      [branchPath]: { name: 'main', commit: { sha: base }, protected: protectedBranch },
      [classicPath]: { contexts: ['build'], checks: [{ context: 'build', app_id: 50 }] },
      [rulesPath]: [],
      [commitPath + '/check-suites']: { total_count: 1, check_suites: [{ id: 41 }] },
      [commitPath + '/check-runs']: { total_count: checks.length, check_runs: checks },
      [commitPath + '/statuses']: [],
      [pullPath + '/files']: [{ filename, patch: token }],
    };
    assert.ok(Object.hasOwn(data, url.pathname), 'unexpected GitHub request');
    return Response.json(data[url.pathname]);
  };
  return { fetchImpl, paths };
}

async function run(fixture, invocation = args, options = {}) {
  const result = await smokeLocalGitHub(invocation, { env, fetchImpl: fixture.fetchImpl, clock: () => now, ...options });
  assert.equal(result.mergeAuthorized, false);
  assert.ok(!JSON.stringify(result).includes(token));
  return result;
}

test('reads the task-linked review page, real checks and changed files with matching base and head', async () => {
  const fixture = githubFixture();
  assert.deepEqual(await run(fixture), {
    status: 'pass', repositoryId: 20, number: 7, baseSha: base, headSha: head, expectedVisibility: 'private',
    ci: 'observed', ciTarget: 'pr-head', ciSha: head, testMerge: 'not-collected', checks: 1, changedFiles: 1,
    requiredChecks: { kind: 'verified-required', count: 1, satisfied: 1 }, mergeAuthorized: false,
  });
  assert.equal(fixture.paths.filter(path => path === classicPath).length, 2);
  assert.equal(fixture.paths.filter(path => path === rulesPath).length, 2);
  assert.ok(fixture.paths.indexOf(commitPath + '/check-runs') < fixture.paths.indexOf(pullPath + '/files'));
});

const publicArgs = [...args, '--expected-visibility', 'public'];

test('public fixtures require explicit matching visibility and still use the authenticated head and file reads', async () => {
  const fixture = githubFixture({ visibility: 'public' });
  assert.equal((await run(fixture, publicArgs)).status, 'pass');
  assert.ok(fixture.paths.includes(commitPath + '/check-runs'));
  assert.ok(fixture.paths.includes(pullPath + '/files'));
  for (const [visibility, invocation] of [['public', args], ['private', publicArgs], ['internal', args]]) {
    const wrong = githubFixture({ visibility });
    assert.equal((await run(wrong, invocation)).reason, 'repository-visibility-mismatch');
    assert.deepEqual(wrong.paths, ['/installation/repositories', repoPath]);
  }
  const moved = githubFixture({
    visibility: 'public',
    override: (path, paths) => path === repoPath && paths.includes(pullPath + '/files') ? Response.json(repo) : null,
  });
  assert.equal((await run(moved, publicArgs)).reason, 'stale-revision');
});

test('public visibility composes with the no-required-checks option and refuses invalid or conflicting options', async () => {
  const fixture = githubFixture({ visibility: 'public', protectedBranch: false, checks: [] });
  assert.equal((await run(fixture, publicArgs)).reason, 'no-required-checks-not-allowed');
  assert.equal((await run(fixture, [...args, '--allow-no-required-checks', '--expected-visibility=public'])).status, 'pass');
  for (const flags of [['--expected-visibility', 'internal'], ['--expected-visibility'],
    ['--expected-visibility=private', '--expected-visibility=public']]) {
    const invalid = githubFixture({ visibility: 'public' });
    assert.equal((await run(invalid, [...args, ...flags])).reason, 'configuration');
    assert.deepEqual(invalid.paths, []);
  }
});

test('public visibility still requires a single-repository installation token', async () => {
  const installation = '/installation/repositories';
  const broad = githubFixture({
    visibility: 'public',
    override: path => path === installation ? Response.json({ total_count: 2, repositories: [repo, {}] }) : null,
  });
  assert.equal((await run(broad, publicArgs)).reason, 'installation-scope-mismatch');
  assert.deepEqual(broad.paths, [installation]);
  const noToken = githubFixture({ visibility: 'public' });
  assert.equal((await run(noToken, publicArgs, { env: { ...env, HUB_GITHUB_INSTALLATION_TOKEN: undefined } })).reason,
    'credential-unavailable');
  assert.deepEqual(noToken.paths, []);
});

test('explicit absence of required checks needs opt-in and still reads files with zero results', async () => {
  const fixture = githubFixture({ protectedBranch: false, checks: [] });
  assert.equal((await run(fixture)).reason, 'no-required-checks-not-allowed');
  const result = await run(fixture, [...args, '--allow-no-required-checks']);
  assert.equal(result.status, 'pass');
  assert.equal(result.ci, 'no-checks');
  assert.equal(result.changedFiles, 1);
  assert.deepEqual(result.requiredChecks, { kind: 'verified-none', count: 0, satisfied: 0 });
  assert.ok(!fixture.paths.includes(classicPath));
});

for (const status of [403, 404]) {
  test(`policy HTTP ${status} stays unknown despite opt-in and successful current CI`, async () => {
    const fixture = githubFixture({
      visibility: 'public',
      override: path => path === classicPath ? Response.json({ message: token }, { status }) : null,
    });
    const result = await run(fixture, [...publicArgs, '--allow-no-required-checks']);
    assert.equal(result.reason, 'unknown-policy');
    assert.deepEqual(result.requiredChecks,
      { kind: 'unknown', reason: 'provider-error', httpStatus: status, operation: 'classic-checks' });
    assert.equal(result.changedFiles, 1);
    assert.equal(fixture.paths.filter(path => path === classicPath).length, 2);
  });
}

test('unknown rule types and changed policy cannot produce a pass', async () => {
  const unsupported = githubFixture({
    override: path => path === rulesPath ? Response.json([{ type: 'workflows' }]) : null,
  });
  assert.equal((await run(unsupported)).requiredChecks.reason, 'unsupported-policy');
  const changed = githubFixture({
    override(path, paths) {
      if (path === classicPath && paths.filter(item => item === classicPath).length === 2) {
        return Response.json({ contexts: ['build'], checks: [{ context: 'build', app_id: 99 }] });
      }
    },
  });
  assert.equal((await run(changed)).requiredChecks.reason, 'policy-changed');
});

test('classic context names without App provenance stay unknown even when the named check succeeds', async () => {
  const fixture = githubFixture({
    visibility: 'public',
    override: path => path === classicPath ? Response.json({ contexts: ['build'] }) : null,
  });
  const result = await run(fixture, publicArgs);
  assert.equal(result.reason, 'unknown-policy');
  assert.deepEqual(result.requiredChecks, { kind: 'unknown', reason: 'incomplete-check-provenance' });
});

test('active rules add required contexts to the classic policy', async () => {
  const fixture = githubFixture({
    override: path => path === rulesPath ? Response.json([{ type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'lint', integration_id: 50 }] } }]) : null,
  });
  const result = await run(fixture);
  assert.equal(result.reason, 'required-checks-unproven');
  assert.deepEqual(result.requiredChecks, { kind: 'verified-required', count: 2, satisfied: 1 });
});

test('a previous head, stale check row, and head changes during file retrieval all fail', async () => {
  assert.equal((await run(githubFixture(), [slug, '7', base, old, filename])).reason, 'stale-revision');
  assert.equal((await run(githubFixture({ checks: [{ ...check, head_sha: old }] }))).reason, 'stale-ci');
  const moved = githubFixture({
    override: (path, paths) => path === pullPath && paths.includes(pullPath + '/files') ?
      Response.json({ ...pull, head: { ...pull.head, sha: old } }) : null,
  });
  assert.equal((await run(moved)).reason, 'stale-revision');
});

test('missing, non-successful, ambiguous or wrong-App checks cannot satisfy current policy', async () => {
  for (const checks of [[], [{ ...check, conclusion: 'failure' }], [{ ...check, app: { id: 99 } }],
    [check, { ...check, id: 43 }]]) {
    assert.equal((await run(githubFixture({ checks }))).reason, 'required-checks-unproven');
  }
});

test('smoke rejects missing files, wrong repository and non-installation credentials', async () => {
  assert.equal((await run(githubFixture(), [...args.slice(0, 4), 'absent.txt'])).reason, 'unexpected-files');
  assert.equal((await run(githubFixture(), ['example-owner/other', ...args.slice(1)])).reason, 'repository-slug-mismatch');
  const untrusted = githubFixture();
  assert.equal((await run(untrusted, args, { env: { ...env, HUB_GITHUB_INSTALLATION_TOKEN: 'gho_fixture' } })).reason,
    'credential-unavailable');
  assert.deepEqual(untrusted.paths, []);
});
