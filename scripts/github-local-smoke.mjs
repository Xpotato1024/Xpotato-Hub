import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from '../apps/local-hub/server.mjs';
import { githubReviewFilesQuery, parseGitHubPullNumber } from '../project-overview/domain/github-review.mjs';
import { githubCanaryOptions } from '../project-overview/github-canary.mjs';
import { createOverviewRequestHandler } from '../project-overview/server.mjs';
import { isLocalReviewRepo, localReviewHref } from '../public/model.mjs';

const marker = { 'X-Hub-Review': '1' };
const noAuthorization = { mergeAuthorized: false };
const failure = (reason, details) => ({ status: 'fail', reason, ...details, ...noAuthorization });

function parseSmokeOptions(args) {
  try {
    const { values, tokens } = parseArgs({
      args, tokens: true,
      options: {
        'expected-visibility': { type: 'string', default: 'private' },
        'allow-no-required-checks': { type: 'boolean', default: false },
      },
    });
    const expectedVisibility = values['expected-visibility'];
    if (!['private', 'public'].includes(expectedVisibility) ||
      tokens.some(token => token.kind !== 'option') ||
      tokens.length !== new Set(tokens.map(token => token.name)).size) return null;
    return { expectedVisibility, allowNoRequiredChecks: values['allow-no-required-checks'] };
  } catch {
    return null;
  }
}

function validPatch(patch) {
  if (typeof patch !== 'string') return false;
  let oldLines = 0;
  let newLines = 0;
  let hunk = false;
  let previousLine = false;
  let changed = false;
  for (const line of patch.replace(/\n$/, '').split('\n')) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?\r?$/.exec(line);
    if (header) {
      if (oldLines !== 0 || newLines !== 0) return false;
      oldLines = Number(header[1] ?? 1);
      newLines = Number(header[2] ?? 1);
      hunk = true;
      previousLine = false;
    } else if (line === '\\ No newline at end of file' && previousLine) {
      previousLine = false;
    } else {
      const prefix = line[0];
      if (!hunk || ![' ', '+', '-'].includes(prefix)) return false;
      if (prefix !== '+') oldLines--;
      if (prefix !== '-') newLines--;
      if (oldLines < 0 || newLines < 0) return false;
      changed ||= prefix !== ' ';
      previousLine = true;
    }
  }
  return changed && oldLines === 0 && newLines === 0;
}

export async function smokeLocalGitHub(args, {
  env = process.env, fetchImpl, clock = Date.now, taskId = 'github-smoke', expectedOpenPullId, requireSinglePatch = false,
} = {}) {
  const [reviewRepo, pr, baseSha, headSha, expectedFile, ...flags] = args;
  const options = parseSmokeOptions(flags);
  const number = parseGitHubPullNumber(pr);
  const { binding } = githubCanaryOptions(env);
  const expected = { number, baseSha, headSha, installationId: binding.installationId,
    repositoryId: binding.repositoryId, ownerId: binding.ownerId };
  if (!options ||
    !isLocalReviewRepo(reviewRepo) || !expectedFile || baseSha === headSha ||
    !githubReviewFilesQuery({ ...expected, pullId: 1 }) || !binding.enabled ||
    env.HUB_GITHUB_LIVE_REVIEW_ENABLED !== '1' ||
    (env.HUB_LOCAL_REVIEW_REPOSITORY !== undefined && env.HUB_LOCAL_REVIEW_REPOSITORY !== reviewRepo)) {
    return failure('configuration');
  }

  const { expectedVisibility, allowNoRequiredChecks } = options;
  const task = { id: taskId, sourceUrl: `https://github.com/${reviewRepo}/pull/${number}` };
  const server = createServer(undefined, {
    reviewRepo,
    readOnlyData: { tasks: [task] },
    reviewHandler: createOverviewRequestHandler({ env, reviewRepo, fetchImpl, clock, expectedVisibility }),
  });

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const get = path => fetch(origin + path, {
      headers: marker, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(35_000),
    });
    const response = await get('/api/tasks');
    const repoHeader = response.headers.get('X-Hub-Local-Review-Repo');
    const tasks = await response.json();
    const href = localReviewHref(tasks?.tasks?.[0], repoHeader);
    if (response.status !== 200 || repoHeader !== reviewRepo || !href) return failure('task-bridge');
    const page = await get(href);
    await page.body?.cancel();
    if (page.status !== 200 || !page.headers.get('content-type')?.startsWith('text/html')) {
      return failure('review-page');
    }

    const ciResponse = await get(`/local-review/api/github-review?pr=${number}`);
    const ci = await ciResponse.json();
    if (ciResponse.status !== 200) {
      return failure(ci.reason ?? 'ci-unavailable',
        { httpStatus: ci.httpStatus ?? ciResponse.status, operation: ci.operation });
    }
    if (ci.repository !== reviewRepo || ci.ciTarget !== 'pr-head' || ci.testMerge !== 'not-collected' ||
      !['observed', 'no-checks'].includes(ci.status) ||
      !Array.isArray(ci.checks)) return failure('invalid-ci');
    if (ci.baseSha !== baseSha || ci.headSha !== headSha) return failure('stale-revision');
    if (!Object.keys(expected).every(key => ci[key] === expected[key])) return failure('ci-outside-binding');
    if (expectedOpenPullId !== undefined && (ci.pullId !== expectedOpenPullId || ci.pullState !== 'open')) {
      return failure('unexpected-pull');
    }

    const filesQuery = githubReviewFilesQuery({ ...expected, pullId: ci.pullId });
    if (!filesQuery) return failure('invalid-ci');
    const filesResponse = await get('/local-review/api/github-review-files?' + filesQuery);
    const files = await filesResponse.json();
    if (filesResponse.status !== 200) {
      return failure(filesResponse.status === 409 ? 'stale-revision' : 'files-unavailable',
        { httpStatus: filesResponse.status });
    }
    if (expectedOpenPullId !== undefined && files.pullState !== 'open') return failure('unexpected-pull');
    if (files.status !== 'observed' || githubReviewFilesQuery(files) !== filesQuery ||
      files.partial !== false || !Array.isArray(files.files) || files.files.length !== files.changedFiles ||
      !files.files.some(file => file.filename === expectedFile)) {
      return failure('unexpected-files');
    }
    if (requireSinglePatch && (files.files.length !== 1 || files.files[0].patchStatus !== 'preview' ||
      !validPatch(files.files[0].patch))) {
      return failure('unexpected-patch');
    }
    const finishedAt = clock();
    if (!Number.isSafeInteger(ci.observedAt) || !Number.isSafeInteger(ci.expiresAt) ||
      finishedAt < ci.observedAt || finishedAt >= ci.expiresAt) return failure('stale-ci');

    const requiredChecks = ci.requiredChecks;
    const summary = { ci: ci.status, ciTarget: ci.ciTarget, ciSha: ci.headSha, testMerge: ci.testMerge,
      checks: ci.checks.length, changedFiles: files.changedFiles, requiredChecks,
      ...(expectedOpenPullId === undefined ? {} : {
        pull: { id: ci.pullId, number, state: ci.pullState, baseSha, headSha }, expiresAt: ci.expiresAt,
      }),
      ...(requireSinglePatch ? {
        patch: 'observed',
        patchSha256: createHash('sha256').update(files.files[0].patch).digest('hex'),
        installationId: expected.installationId,
        repositoryId: expected.repositoryId,
        ownerId: expected.ownerId,
        observedAt: ci.observedAt,
        checkStatuses: ci.checks.map(check => check.status),
      } : {}) };
    if (requiredChecks?.kind === 'verified-none') {
      if (!allowNoRequiredChecks) return failure('no-required-checks-not-allowed', summary);
    } else if (requiredChecks?.kind === 'verified-required') {
      if (requiredChecks.satisfied !== requiredChecks.count) return failure('required-checks-unproven', summary);
    } else {
      return failure('unknown-policy', summary);
    }
    return { status: 'pass', repositoryId: expected.repositoryId, number, baseSha, headSha, expectedVisibility,
      ...summary, ...noAuthorization };
  } catch {
    return failure('local-smoke-unavailable');
  } finally {
    if (server.listening) {
      await new Promise(done => {
        server.close(done);
        server.closeAllConnections();
      });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await smokeLocalGitHub(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.status === 'pass' ? 0 : result.reason === 'configuration' ? 2 : 1;
}
