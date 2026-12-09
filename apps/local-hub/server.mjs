import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve, win32 } from 'node:path';
import { loadData, mutate, execute } from './storage/store.mjs';
import { isLocalReviewRepo, localReviewHref, localReviewPullNumber } from '../../public/model.mjs';
import { readRunnerSnapshot, runnerProjects } from './runner-management.mjs';
import { manageSchedules } from './schedule-management.mjs';
import { projectAsset } from '../../project-overview/browser-assets.mjs';
import { projectIds } from '../../project-overview/application/project-selection.mjs';
import { providerIds, renderProviderOnboarding } from '../../project-overview/ui/provider-onboarding-status.mjs';
import { validId } from '../local-runner/protocol.mjs';
import { readInstalledProviderSelector, readWindowsProviderOwnerBinding } from '../local-runner/provider-owner-binding-windows.mjs';
import { readProviderEnrollmentSettings, readProviderLaunchRecord } from './provider-launch-record.mjs';
import { codexLoginPath, createCodexOwnerVerifier, handleCodexLogin } from './provider-codex-login.mjs';
import { readProtectedCodexLoginDeadline, readProtectedProviderApprovalOverview, readProtectedProviderGrantDeadlines } from '../local-runner/provider-setup-grants.mjs';
import { isOwnerSetupPath } from './owner-setup.mjs';

const repositoryRoot = new URL('../../', import.meta.url);
const publicPath = fileURLToPath(new URL('public/', repositoryRoot));
const defaultDataPath = fileURLToPath(new URL('runtime/data/tasks.json', repositoryRoot));

const reviewMount = '/local-review';
const providerStartupCheck = (runnerReview, selectorValidated) =>
  `v1; runner-review=${runnerReview}; owner-binding=${selectorValidated ? 'selector-validated' : 'unverified'}; provider-grants=unverified; observations=unavailable`;
const providerTargetId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;

function enrolledProviderTargets(targets) {
  const enrolled = new Map();
  for (const target of targets) {
    const { runnerId, endpointId, profileId } = target ?? {};
    if (!validId(runnerId) || typeof endpointId !== 'string' || !providerTargetId.test(endpointId) ||
        typeof profileId !== 'string' || !providerTargetId.test(profileId)) continue;
    enrolled.set(JSON.stringify([runnerId, endpointId, profileId]), { runnerId, endpointId, profileId });
  }
  return [...enrolled.values()];
}

async function readProviderResults(target, read) {
  if (typeof read !== 'function') return [];
  try {
    return projectProviderResults(target, await read(Object.freeze({ ...target })));
  } catch {
    return [];
  }
}

function projectProviderResults(target, results) {
  if (!Array.isArray(results)) return [];
  return results.filter(result => result && Object.hasOwn(result, 'provider') && providerIds.includes(result.provider) &&
    Object.keys(target).every(key => Object.hasOwn(result, key) && result[key] === target[key]),
  ).map(({ provider, installation, account }) => ({ provider, installation, account }));
}

async function readRegisteredProviderGroups(read) {
  if (!read) return [];
  try {
    const enrollment = await read();
    if (!['active', 'revoked', 'expired'].includes(enrollment?.registration)) return [];
    const targets = enrolledProviderTargets([enrollment.target]);
    return targets.map(target => ({ target, registration: enrollment.registration,
      results: enrollment.registration === 'active' ? projectProviderResults(target, enrollment.observations) : [],
      approvals: enrollment.approvals }));
  } catch {
    return [];
  }
}

function localSourceCatalog(tasks) {
  const ids = new Map();
  const projects = [];
  for (const task of tasks) {
    if (ids.has(task.project)) continue;
    const id = 'hub-project-' + createHash('sha256').update(task.project).digest('hex');
    ids.set(task.project, id);
    projects.push({ id, name: task.project, origin: { kind: 'hub' } });
  }
  return {
    projects,
    tasks: tasks.map(task => ({
      id: task.id, title: task.title, projectId: ids.get(task.project), hubTaskId: task.id,
      ledgerStatus: task.status,
    })),
  };
}

export function createServer(dataPath = defaultDataPath, {
  reviewHandler, reviewRepo, runnerSnapshotPath, deviceProfilesPath, runnerScheduleDbPath,
  providerStartupDiagnostic, isEnrollmentListening,
  readOnly = false, readOnlyData, reviewIntake, providerStateTargets = [], readProviderObservations, readRegisteredProviderTarget,
  codexLogin, verifyCodexOwner, providerOnly = false,
  privateOwnerSetup,
} = {}) {
  if (privateOwnerSetup !== undefined) {
    if (typeof privateOwnerSetup !== 'function' || readOnly || readOnlyData !== undefined || providerOnly) {
      throw new TypeError('Expected a dedicated private owner setup listener');
    }
    return http.createServer(privateOwnerSetup);
  }
  // 起動側だけが対象を指定する。reader は対象ごとに現行の登録と各プロバイダーの承認を照合する。
  const providerTargets = enrolledProviderTargets(providerStateTargets);
  const reviewEnabled = typeof reviewHandler === 'function' && isLocalReviewRepo(reviewRepo);
  const readTasks = readOnlyData === undefined ? () => loadData(dataPath) : () => readOnlyData;
  let writing = false;
  return http.createServer(async (req, res) => {
    const expected = new Set([`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`]);
    const host = req.headers.host || '';
    const remote = req.socket.remoteAddress;
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
    const reply = (code, content, type = 'application/json; charset=utf-8') => { res.writeHead(code, { ...headers, 'Content-Type': type }); res.end(content); };
    if (!expected.has(host) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return reply(403, '{"error":"localhostからアクセスしてください"}');
    if (isOwnerSetupPath(req.url?.split('?', 1)[0])) return reply(404, '{"error":"見つかりません"}');
    if (readOnly && !['GET', 'HEAD'].includes(req.method)) return reply(404, '{"error":"見つかりません"}');
    if (readOnlyData !== undefined && !((req.method === 'GET' && req.url === '/api/tasks') ||
      (['GET', 'HEAD'].includes(req.method) && req.url.startsWith(`${reviewMount}/`)))) {
      return reply(404, '{"error":"見つかりません"}');
    }
    try {
      if (req.url.startsWith(codexLoginPath)) {
        try {
          const action = req.url.slice(codexLoginPath.length);
          return reply(200, JSON.stringify(await handleCodexLogin(req, action, codexLogin, `http://${host}`, verifyCodexOwner)));
        } catch (error) {
          return reply(error.status || 503, '{"error":"Codex ログインを利用できません"}');
        }
      }
      if (providerOnly && !['GET', 'HEAD'].includes(req.method)) return reply(404, '{"error":"見つかりません"}');
      if (req.url === '/management/codex-login.mjs' && ['GET', 'HEAD'].includes(req.method)) {
        const body = req.method === 'HEAD' ? '' : await readFile(new URL('project-overview/ui/codex-login.mjs', repositoryRoot));
        return reply(200, body, 'text/javascript; charset=utf-8');
      }
      if (req.url === '/project/ui-source.json') {
        if (!['GET', 'HEAD'].includes(req.method)) {
          res.setHeader('Allow', 'GET, HEAD');
          return reply(405, '{"error":"不正なmethod"}');
        }
        if ((req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)
          || (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
          return reply(403, '{"error":"別originからのアクセスはできません"}');
        }
        let source;
        try {
          const { tasks } = await loadData(dataPath);
          source = { version: 1, source: 'local', catalog: localSourceCatalog(tasks) };
          const reviewTask = reviewEnabled && reviewIntake && tasks.find(task => task.id === reviewIntake.taskId);
          const reviewLink = reviewTask && localReviewHref(reviewTask, reviewRepo);
          if (reviewLink) res.setHeader('X-Hub-Local-Review-Link', reviewLink);
        } catch (error) {
          if (error.code !== 'ENOENT') return reply(503, '{"version":1,"source":"unavailable"}');
          source = { version: 1, source: 'unavailable' };
        }
        return reply(200, req.method === 'HEAD' ? '' : JSON.stringify(source));
      }
      if (req.url.startsWith('/project/')) {
        const asset = projectAsset(req.url);
        if (!asset) return reply(404, '{"error":"見つかりません"}');
        if (!['GET', 'HEAD'].includes(req.method)) {
          res.setHeader('Allow', 'GET, HEAD');
          return reply(405, '{"error":"不正なmethod"}');
        }
        const [filename, type] = asset;
        return reply(200, req.method === 'HEAD' ? '' : await readFile(new URL('project-overview/' + filename, repositoryRoot)), type);
      }
      if (req.url.startsWith(`${reviewMount}/`)) {
        if (reviewEnabled && reviewIntake &&
            ['/local-review/api/intake', '/local-review/api/intake-operator'].includes(req.url)) {
          return await reviewIntake.handle(req, { readTasks, reply, host, elevated: req.url.endsWith('-operator') });
        }
        if (!['GET', 'HEAD'].includes(req.method)) {
          res.setHeader('Allow', 'GET, HEAD');
          return reply(405, '{"error":"不正なmethod"}');
        }
        if (!reviewEnabled) return reply(404, '{"error":"見つかりません"}');
        const target = req.url.slice(reviewMount.length);
        if (['/ui-source.json', '/adapters/ui-fixture.mjs'].includes(target.split('?', 1)[0])) {
          return reply(404, '{"error":"見つかりません"}');
        }
        const queryAt = target.indexOf('?');
        if (queryAt >= 0 && target.slice(0, queryAt) === '/review.html') {
          const params = new URLSearchParams(target.slice(queryAt + 1));
          if (params.has('task')) {
            const id = params.get('task');
            if (params.size !== 3 || params.get('source') !== 'github' || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(id)) {
              return reply(400, '{"error":"レビューURLが不正です"}');
            }
            const { tasks } = await readTasks();
            const task = tasks.find(task => task.id === id);
            const number = localReviewPullNumber(task?.sourceUrl, reviewRepo);
            if (number === null || params.get('pr') !== String(number)) {
              return reply(404, '{"error":"タスクと一致するレビューが見つかりません"}');
            }
          }
        }
        return await reviewHandler(req, res, target);
      }
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname === '/api/local/schedules') {
        const scheduleId = req.method === 'GET' ? url.searchParams.get('scheduleId') : null;
        if (req.url !== url.pathname && (!scheduleId
          || req.url !== `${url.pathname}?${new URLSearchParams({ scheduleId })}`)) {
          return reply(404, '{"error":"見つかりません"}');
        }
        if (!['GET', 'POST', 'PATCH'].includes(req.method)) {
          res.setHeader('Allow', 'GET, POST, PATCH');
          return reply(405, '{"error":"不正なmethod"}');
        }
        return reply(200, JSON.stringify(await manageSchedules(req, runnerScheduleDbPath, runnerSnapshotPath, scheduleId)));
      }
      if (req.url === '/management/schedules' || req.url === '/management/schedules.mjs') {
        if (!['GET', 'HEAD'].includes(req.method)) {
          res.setHeader('Allow', 'GET, HEAD');
          return reply(405, '{"error":"不正なmethod"}');
        }
        const [filename, type] = req.url.endsWith('.mjs') ? ['schedules.mjs', 'text/javascript'] : ['schedules.html', 'text/html'];
        return reply(200, req.method === 'HEAD' ? '' : await readFile(resolve(publicPath, filename)), `${type}; charset=utf-8`);
      }
      if (['/management', '/management.mjs', '/api/local/runner-management'].includes(url.pathname)) {
        const snapshotRequest = url.pathname === '/api/local/runner-management';
        const scope = url.searchParams.get('project');
        const selected = projectIds(scope ?? '*', runnerProjects);
        const validFilter = snapshotRequest && !req.url.includes('#') && url.searchParams.size === 1 && scope !== null
          && (scope === '*' || scope === '' || selected.length === scope.split(',').length);
        if (req.url !== url.pathname && !(validFilter && req.url.startsWith(url.pathname + '?'))) {
          return reply(404, '{"error":"見つかりません"}');
        }
        if (!['GET', 'HEAD'].includes(req.method)) {
          res.setHeader('Allow', 'GET, HEAD');
          return reply(405, '{"error":"不正なmethod"}');
        }
        if ((req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)
          || (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
          return reply(403, '{"error":"別originからのアクセスはできません"}');
        }
        if (snapshotRequest) {
          return reply(200, req.method === 'HEAD' ? '' :
            JSON.stringify(await readRunnerSnapshot(runnerSnapshotPath, selected, deviceProfilesPath)));
        }
        const [filename, type] = url.pathname === '/management'
          ? ['management.html', 'text/html'] : ['management.mjs', 'text/javascript'];
        if (url.pathname === '/management') {
          res.setHeader('X-Hub-Local-Management', 'available');
          if (providerStartupDiagnostic) res.setHeader('X-Hub-Provider-Startup', providerStartupDiagnostic);
          if (isEnrollmentListening) {
            res.setHeader('X-Hub-Runner-Enrollment', isEnrollmentListening() ? 'listening' : 'unavailable');
          }
        }
        if (req.method === 'HEAD') return reply(200, '', `${type}; charset=utf-8`);
        const asset = await readFile(resolve(publicPath, filename), 'utf8');
        let body = asset;
        if (url.pathname === '/management') {
          const groups = providerTargets.length ? await Promise.all(providerTargets.map(async target => ({
            target, results: await readProviderResults(target, readProviderObservations),
          }))) : await readRegisteredProviderGroups(readRegisteredProviderTarget);
          const loginTarget = verifyCodexOwner && await codexLogin?.available().catch(() => false) ? codexLogin.target : undefined;
          body = asset.replace('<!-- provider-onboarding-status -->', () => renderProviderOnboarding(groups, loginTarget));
        }
        return reply(200, body, `${type}; charset=utf-8`);
      }
      if (url.pathname === '/api/tasks' && req.method === 'GET') {
        res.setHeader('X-Hub-Local-Management', 'available');
        const data = await readTasks();
        if (reviewEnabled) res.setHeader('X-Hub-Local-Review-Repo', reviewRepo);
        return reply(200, JSON.stringify(data));
      }
      if (url.pathname === '/api/tasks' && req.method === 'PUT' || url.pathname === '/api/execution' && req.method === 'POST') {
        if (req.headers.origin !== `http://${host}` || !req.headers['content-type']?.startsWith('application/json')) return reply(403, '{"error":"同一originのJSON更新のみ許可"}');
        if (writing) return reply(409, '{"error":"更新中です。再読込して再試行してください"}');
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 100000) return reply(413, '{"error":"入力が大きすぎます"}'); chunks.push(chunk); }
        if (writing) return reply(409, '{"error":"更新中です。再読込して再試行してください"}');
        writing = true;
        try { return reply(200, JSON.stringify(await (url.pathname === '/api/execution' ? execute : mutate)(dataPath, JSON.parse(Buffer.concat(chunks).toString('utf8'))))); } finally { writing = false; }
      }
      if (!['GET', 'HEAD'].includes(req.method)) return reply(405, '{"error":"不正なmethod"}');
      if (req.url === '/') {
        res.writeHead(302, { ...headers, Location: '/project/' });
        return res.end();
      }
      if (url.pathname === '/style.css') {
        return reply(200, req.method === 'HEAD' ? '' : await readFile(resolve(publicPath, 'style.css')), 'text/css; charset=utf-8');
      }
      return reply(404, '{"error":"見つかりません"}');
    } catch (e) { reply(e.status || 400, JSON.stringify({ error: e.message })); }
  });
}

function installedProviderRegistration(installed, { runner, fingerprint, queuePath }, windowsOptions) {
  if (!installed || installed.binding.runnerId !== runner) return;
  const protectedDirectory = win32.join(installed.applicationRoot, 'provider-authority');
  return {
    runner, fingerprint, protectedDirectory,
    readLoginDeadline: record => readProtectedCodexLoginDeadline(record, protectedDirectory, windowsOptions),
    readApprovalOverview: record => readProtectedProviderApprovalOverview(record, protectedDirectory, windowsOptions),
    readObservationGrants: (provider, record) => readProtectedProviderGrantDeadlines(provider, record, protectedDirectory, windowsOptions),
    readLaunchRecord: () => readProviderLaunchRecord({ ...installed, fingerprint, queuePath }, windowsOptions),
    readSelector: () => readWindowsProviderOwnerBinding({
      applicationRoot: installed.applicationRoot, expectedOwnerSid: installed.expectedOwnerSid,
      enrolledTargets: [installed.binding],
    }, windowsOptions),
  };
}

export async function loadInstalledProviderOptions(installedLaunch, env, windowsOptions) {
  const enrollment = readProviderEnrollmentSettings(env);
  const verifyCodexOwner = createCodexOwnerVerifier(env.HUB_CODEX_LOGIN_OWNER_KEY);
  const installed = await readInstalledProviderSelector(installedLaunch, windowsOptions);
  const providerRegistration = installedProviderRegistration(installed, enrollment, windowsOptions);
  const record = verifyCodexOwner && await providerRegistration?.readLaunchRecord();
  if (!record) throw new Error('Expected protected provider provisioning and the existing owner key');
  const readCurrentLaunch = providerRegistration.readLaunchRecord;
  providerRegistration.readLaunchRecord = async () => {
    const current = await readCurrentLaunch();
    return current && Object.keys(record).every(field => current[field] === record[field]) ? current : null;
  };
  const { openExistingCorrectionQueue } = await import('../local-runner/storage.mjs');
  return {
    dataPath: installed.dataPath,
    webOptions: {
      providerOnly: true, providerRegistration, verifyCodexOwner,
      openRegisteredQueue: () => openExistingCorrectionQueue(enrollment.queuePath, { initialize: false }),
      providerStartupDiagnostic: providerStartupCheck('not-configured', true),
    },
  };
}

export async function validateInstalledProviderData(dataPath) {
  if (await realpath(dataPath) !== dataPath || !(await stat(dataPath)).isFile()) {
    throw new Error('Expected the installed Hub tasks file');
  }
  await loadData(dataPath);
}

export async function loadLocalReviewOptions({ requireRegistered = false, installedLaunch } = {}, windowsOptions) {
  const installed = installedLaunch && await readInstalledProviderSelector(installedLaunch, windowsOptions);
  const selectorValidated = Boolean(installed);
  const reviewRepo = process.env.HUB_LOCAL_REVIEW_REPOSITORY;
  const providerStartupDiagnostic = providerStartupCheck('not-configured', selectorValidated);
  if (requireRegistered && reviewRepo === undefined) throw new Error('Expected a local review repository');
  if (reviewRepo === undefined) return { providerStartupDiagnostic };
  if (!isLocalReviewRepo(reviewRepo)) throw new Error('HUB_LOCAL_REVIEW_REPOSITORY は owner/repo 形式で指定してください');
  const { createOverviewRequestHandler, createGitHubReviewReader } =
    await import(new URL('project-overview/server.mjs', repositoryRoot).href);
  const path = process.env.HUB_REVIEW_INTAKE_DB;
  const operatorKey = process.env.HUB_REVIEW_INTAKE_OPERATOR_KEY;
  const taskId = process.env.HUB_REVIEW_INTAKE_TASK_ID;
  const intakeEnabled = path !== undefined || operatorKey !== undefined || taskId !== undefined;
  const checkout = process.env.HUB_REVIEW_CORRECTION_CHECKOUT;
  const executable = process.env.HUB_REVIEW_CORRECTION_GIT;
  const file = process.env.HUB_REVIEW_CORRECTION_FILE;
  const expectedSha256 = process.env.HUB_REVIEW_CORRECTION_EXPECTED_SHA256;
  const queuePath = process.env.HUB_REVIEW_REGISTERED_QUEUE_DB;
  const runner = process.env.HUB_REVIEW_REGISTERED_RUNNER;
  const fingerprint = process.env.HUB_REVIEW_REGISTERED_FINGERPRINT;
  const repoId = process.env.HUB_REVIEW_REGISTERED_REPO_ID;
  const approvedBytes = process.env.HUB_REVIEW_REGISTERED_EXPECTED_BYTES;
  const correctionEnabled = [checkout, executable, file, expectedSha256].some(value => value !== undefined);
  const registeredEnabled = [queuePath, runner, fingerprint, repoId, approvedBytes].some(value => value !== undefined);
  if ((registeredEnabled || requireRegistered) && (!intakeEnabled || !correctionEnabled || typeof queuePath !== 'string' ||
      !isAbsolute(queuePath) || !/^(?:0|[1-9][0-9]{0,4})$/.test(approvedBytes ?? ''))) {
    throw new Error('登録 Runner 連携にはローカルレビュー受付、修正検証、既存キューの設定が必要です');
  }
  if (correctionEnabled && !intakeEnabled) {
    throw new Error('修正確認にはローカルレビュー受付の設定が必要です');
  }
  const readReview = createGitHubReviewReader(process.env, undefined, Date.now, reviewRepo, undefined, intakeEnabled);
  const reviewHandler = createOverviewRequestHandler({ reviewRepo, readReview });
  if (!intakeEnabled) return { reviewHandler, reviewRepo, providerStartupDiagnostic };
  const { createReviewIntake } = await import('./review-intake.mjs');
  let correction;
  let registered;
  if (correctionEnabled) {
    const { createSupervisedCorrection } = await import('./supervised-correction.mjs');
    correction = createSupervisedCorrection({ checkout, executable, file, expectedSha256,
      repositoryId: process.env.HUB_GITHUB_REPOSITORY_ID });
  }
  if (registeredEnabled) {
    const { openExistingCorrectionQueue } = await import('../local-runner/storage.mjs');
    registered = { runner, fingerprint, repoId, expectedSha256, expectedBytes: Number(approvedBytes),
      openQueue: () => openExistingCorrectionQueue(queuePath) };
  }
  const providerRegistration = registered && installedProviderRegistration(installed, { runner, fingerprint, queuePath }, windowsOptions);
  return { reviewHandler, reviewRepo, providerRegistration,
    verifyCodexOwner: providerRegistration && createCodexOwnerVerifier(process.env.HUB_CODEX_LOGIN_OWNER_KEY),
    providerStartupDiagnostic: registered ? providerStartupCheck('settings-validated', selectorValidated) : providerStartupDiagnostic,
    openRegisteredQueue: registered?.openQueue,
    reviewIntake: createReviewIntake({ path, operatorKey, taskId, readReview, reviewRepo, correction, registered }) };
}

export async function startServer(deviceProfilesPath) {
  const port = Number(process.env.PORT || 4317);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORTは1024〜65535');
  await loadData(defaultDataPath);
  const server = createServer(defaultDataPath, {
    ...await loadLocalReviewOptions(), runnerSnapshotPath: process.env.HUB_RUNNER_PILOT_SNAPSHOT, deviceProfilesPath,
    runnerScheduleDbPath: process.env.HUB_RUNNER_SCHEDULE_DB,
  });
  server.listen(port, '127.0.0.1', () => console.log(`Xpotato Hub: http://localhost:${port}/project/ (loopback only)`));
  server.on('error', e => { console.error(e.message); process.exitCode = 1; });
}
