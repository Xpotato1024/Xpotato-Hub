import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadData, localProjectId, mutate, execute, patchTask, createTaskHistoryReader } from './storage/store.mjs';
import { isLocalReviewRepo, localReviewHref, localReviewPullNumber } from '../../public/model.mjs';
import { executionState } from './domain/workflow.mjs';
import { readRunnerSnapshot, runnerProjects, projectEndpointObservationCounts } from './runner-management.mjs';
import { manageSchedules } from './schedule-management.mjs';
import { projectAsset } from '../../project-overview/browser-assets.mjs';
import { projectIds } from '../../project-overview/application/project-selection.mjs';
import { historyRequest } from "../../project-overview/domain/history.mjs";

import { isRegisteredResultKind } from '../../project-overview/domain/registered-result.mjs';

const repositoryRoot = new URL('../../', import.meta.url);
const publicPath = fileURLToPath(new URL('public/', repositoryRoot));
const defaultDataPath = fileURLToPath(new URL('runtime/data/tasks.json', repositoryRoot));

const reviewMount = '/local-review';

// Do not expose the raw run, receipt, proposal, actor, or repository here.
function latestRunProjection(workflow, task) {
  const item = workflow?.items.find(row => row.taskId === task.id);
  const run = item?.runs.at(-1);
  if (!run || run.reconciledAt) return undefined;
  const state = executionState(item);
  const result = run.result?.outcome;
  const settled = workflow.registeredGitHandoffs?.findLast(row => {
    const binding = row.packet.binding;
    const command = row.resultReceipt?.command;
    return row.state === 'accepted' && binding.projectId === localProjectId(task.project) &&
      binding.taskId === task.id && binding.runId === run.id && binding.fence === run.fence &&
      command?.operation === 'result' && command.taskId === task.id && command.runId === run.id &&
      command.fence === run.fence && command.actorId === run.actor.id &&
      command.commandId === 'runner-result-' + row.packet.workId && command.at === run.result?.at;
  });
  if (!settled || !['success','failed'].includes(result)) return { state };
  const kind = settled.resultReceipt.resultKind;
  return { state, registeredResult:result,
    ...(isRegisteredResultKind(kind,result) ? { registeredResultKind:kind } : {}) };
}

// Only a host dependency can supply this receipt; the owner GET accepts no
// worker or observation data from its URL, headers, or body.
async function readFixedGitObservation(reader, readTasks, revision, workflow, task) {
  const run = workflow?.items.find(item => item.taskId === task.id)?.runs.at(-1);
  if (typeof reader !== 'function' || !run || run.reconciledAt || run.result) return undefined;
  try {
    const evidence = await reader(task.id, run.id, run.fence);
    const fields = ['registeredMachine', 'requestedModel', 'providerConfirmedModel', 'serverObservedAtMs', 'status'];
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
        Object.keys(evidence).length !== fields.length || !fields.every(key => Object.hasOwn(evidence, key)) ||
        evidence.requestedModel !== null || evidence.providerConfirmedModel !== null ||
        !['fresh','stale'].includes(evidence.status) ||
        typeof evidence.registeredMachine !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(evidence.registeredMachine) ||
        !Number.isSafeInteger(evidence.serverObservedAtMs) || evidence.serverObservedAtMs < Date.UTC(2000, 0, 1) ||
        evidence.serverObservedAtMs > Date.now()) return undefined;
    // An intervening ledger change makes the original owner projection stale.
    if ((await readTasks()).revision !== revision) return undefined;
    return { registeredMachine:evidence.registeredMachine, serverObservedAtMs:evidence.serverObservedAtMs, status:evidence.status };
  } catch { return undefined; }
}

const projectIdPattern = /^hub-project-[a-f0-9]{64}$/;
function projectVisibility(visibleProjectIds) {
  if (visibleProjectIds === undefined) return () => true;
  if (!Array.isArray(visibleProjectIds) || visibleProjectIds.some(id => typeof id !== 'string' || !projectIdPattern.test(id)) ||
      new Set(visibleProjectIds).size !== visibleProjectIds.length) {
    throw new Error('HUB_VISIBLE_PROJECT_IDS must contain unique canonical project IDs');
  }
  const visible = new Set(visibleProjectIds);
  return task => visible.has(localProjectId(task.project));
}

export function loadProjectVisibilityOptions(env = process.env) {
  const raw = env.HUB_VISIBLE_PROJECT_IDS;
  return raw === undefined ? {} : { visibleProjectIds: raw === '' ? [] : raw.split(',') };
}

function localSourceCatalog(tasks) {
  const ids = new Map();
  const projects = [];
  for (const task of tasks) {
    if (ids.has(task.project)) continue;
    const id = localProjectId(task.project);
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

export function createServer(dataPath = defaultDataPath, options) {
  return createServerWithHistory(dataPath, createTaskHistoryReader(dataPath), options);
}

function createServerWithHistory(dataPath, readHistory, {
  reviewHandler, reviewRepo, runnerSnapshotPath, deviceProfilesPath, runnerScheduleDbPath,
  readOnlyData, reviewIntake, visibleProjectIds, readWorkerObservation, readEndpointObservationCounts,
  handleHostedMcp, readProgressCI, mountedReadOnly = false,
} = {}) {
  const reviewEnabled = typeof reviewHandler === 'function' && isLocalReviewRepo(reviewRepo);
  const readTasks = readOnlyData === undefined ? () => loadData(dataPath) : () => readOnlyData;
  const visibleTask = projectVisibility(visibleProjectIds);
  const readVisibleTasks = visibleProjectIds === undefined ? readTasks : async () => {
    const data = await readTasks();
    return { ...data, tasks: data.tasks.filter(visibleTask) };
  };
  let writing = false;
  return http.createServer(async (req, res) => {
    const expected = new Set([`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`]);
    const host = req.headers.host || '';
    const remote = req.socket.remoteAddress;
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
    const reply = (code, content, type = 'application/json; charset=utf-8') => { res.writeHead(code, { ...headers, 'Content-Type': type }); res.end(content); };
    if (!expected.has(host) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return reply(403, '{"error":"localhostからアクセスしてください"}');
    if (readOnlyData !== undefined && !((req.method === 'GET' && req.url === '/api/tasks') ||
      (['GET', 'HEAD'].includes(req.method) && req.url.startsWith(`${reviewMount}/`)))) {
      return reply(404, '{"error":"見つかりません"}');
    }
    if (req.url === '/mcp' && typeof handleHostedMcp === 'function') return handleHostedMcp(req, res);
    // A loopback connection and a matching Origin do not identify the owner.
    // Embedded MCP has its own authenticated authority; viewer routes do not.
    if (mountedReadOnly && !['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD');
      return reply(405, '{"error":"閲覧専用です"}');
    }
    try {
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
          const { tasks: canonicalTasks } = await loadData(dataPath);
          const tasks = canonicalTasks.filter(visibleTask);
          source = { version: 1, source: 'local', catalog: localSourceCatalog(tasks) };
          res.setHeader('X-Hub-Local-Task-History', 'available');
          res.setHeader('X-Hub-Task-Detail', 'available');
          if (!mountedReadOnly) res.setHeader('X-Hub-Task-Edit', 'available');
          const reviewTask = reviewEnabled && reviewIntake && tasks.find(task => task.id === reviewIntake.taskId);
          const reviewLink = reviewTask && localReviewHref(reviewTask, reviewRepo);
          if (reviewLink) res.setHeader('X-Hub-Local-Review-Link', reviewLink);
          if (reviewLink && typeof readProgressCI === 'function') res.setHeader('X-Hub-Progress-CI-Task', reviewTask.id);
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
          const elevated = req.url.endsWith('-operator');
          return await reviewIntake.handle(req, { readTasks: elevated ? readTasks : readVisibleTasks, reply, host, elevated });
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
            const task = tasks.find(task => task.id === id && visibleTask(task));
            const number = localReviewPullNumber(task?.sourceUrl, reviewRepo);
            if (number === null || params.get('pr') !== String(number)) {
              return reply(404, '{"error":"タスクと一致するレビューが見つかりません"}');
            }
          }
        }
        return await reviewHandler(req, res, target);
      }
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname === '/api/local/progress-ci') {
        if (!reviewEnabled || !reviewIntake) return reply(404, '{"error":"見つかりません"}');
        if (req.method !== 'GET') return reply(405, '{"error":"不正なmethod"}');
        if ((req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) ||
            (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
          return reply(403, '{"error":"別originからのアクセスはできません"}');
        }
        const id = url.searchParams.get('id');
        if (url.searchParams.size !== 1 || id !== reviewIntake.taskId) return reply(404, '{"error":"見つかりません"}');
        const readTarget = async () => (await readVisibleTasks()).tasks.find(task => task.id === id);
        const task = await readTarget();
        const pr = localReviewPullNumber(task?.sourceUrl, reviewRepo);
        if (pr === null) return reply(404, '{"error":"見つかりません"}');
        if (typeof readProgressCI !== 'function') return reply(503, '{"state":"unavailable","code":"ci-setup-required"}');
        const evidence = await readProgressCI(pr);
        const current = await readTarget();
        if (current?.sourceUrl !== task.sourceUrl || current.project !== task.project) {
          return reply(409, '{"state":"unavailable"}');
        }
        // The provider observation may expire while re-reading the canonical task.
        // A conditional request carries no proof of current head or policy; keep
        // this manual read uncacheable and withhold any expired result.
        const now = Date.now();
        if (evidence?.pr !== pr || !Number.isSafeInteger(evidence.observedAt) ||
            !Number.isSafeInteger(evidence.expiresAt) || evidence.observedAt < 0 ||
            evidence.observedAt > now || evidence.expiresAt <= now) {
          return reply(200, JSON.stringify({pr, state:'unavailable'}));
        }
        return reply(200, JSON.stringify(evidence));
      }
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
          if (req.method === 'HEAD') return reply(200, '');
          const snapshot = await readRunnerSnapshot(runnerSnapshotPath, selected, deviceProfilesPath);
          return reply(200, JSON.stringify(await projectEndpointObservationCounts(snapshot,readEndpointObservationCounts)));
        }
        const [filename, type] = url.pathname === '/management'
          ? ['management.html', 'text/html'] : ['management.mjs', 'text/javascript'];
        if (url.pathname === '/management') res.setHeader('X-Hub-Local-Management', 'available');
        return reply(200, req.method === 'HEAD' ? '' : await readFile(resolve(publicPath, filename)), `${type}; charset=utf-8`);
      }
      if (req.method === 'GET' && req.url.startsWith('/api/tasks?')) {
        if ((req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)
          || (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
          return reply(403, '{"error":"別originからのアクセスはできません"}');
        }
        const historyMatch = /^\/api\/tasks\?id=([a-z0-9][a-z0-9-]{1,79})&historyProject=(hub-project-[a-f0-9]{64})(?:&before=([^&#]{1,512}))?$/.exec(req.url);
        if (historyMatch) {
          const [, taskId, projectId, encodedBefore] = historyMatch;
          if (visibleProjectIds !== undefined && !(await readTasks()).tasks.some(task =>
            task.id === taskId && localProjectId(task.project) === projectId && visibleTask(task))) {
            return reply(404, '{"error":"見つかりません"}');
          }
          let request;
          try {
            const before = encodedBefore === undefined ? null : JSON.parse(url.searchParams.get('before'));
            request = historyRequest({ projectId, taskId, before });
          } catch { return reply(400, '{"error":"履歴のカーソルが不正です"}'); }
          let pageForSnapshot;
          try { pageForSnapshot = await readHistory(); }
          catch { return reply(503, '{"error":"履歴を読み込めませんでした"}'); }
          const page = pageForSnapshot(request);
          return page ? reply(200, JSON.stringify(page))
            : reply(404, '{"error":"見つかりません"}');
        }
        const id = /^\/api\/tasks\?id=([a-z0-9][a-z0-9-]{1,79})$/.exec(req.url)?.[1];
        if (!id) {
          return reply(400, '{"error":"タスクIDが不正です"}');
        }
        const { revision, tasks, workflow } = await readTasks();
        const task = tasks.find(task => task.id === id && visibleTask(task));
        if (!task) return reply(404, '{"error":"見つかりません"}');
        res.setHeader('X-Hub-Local-Management', 'available');
        const latestRun = latestRunProjection(workflow, task);
        if (!latestRun) {
          const plan = workflow?.items.find(item => item.taskId === task.id);
          if (task.status !== '完了' && plan?.executionApproved === true && executionState(plan) === 'ready') {
            res.setHeader('X-Hub-Task-Planning', 'planned');
          }
        }
        const fixedGitObservation = latestRun
          ? await readFixedGitObservation(readWorkerObservation, readTasks, revision, workflow, task) : undefined;
        return reply(200, JSON.stringify({ revision, task, ...(latestRun ? { latestRun } : {}),
          ...(fixedGitObservation ? { fixedGitObservation } : {}) }));
      }
      if (req.url === '/api/tasks' && req.method === 'GET') {
        res.setHeader('X-Hub-Local-Management', 'available');
        const data = await readTasks();
        if (reviewEnabled) res.setHeader('X-Hub-Local-Review-Repo', reviewRepo);
        return reply(200, JSON.stringify(mountedReadOnly && visibleProjectIds !== undefined
          ? { revision: data.revision, tasks: data.tasks.filter(visibleTask) } : data));
      }
      if (req.method === 'PATCH' && (req.url === '/api/tasks' || req.url.startsWith('/api/tasks?'))) {
        if (req.headers.origin !== `http://${host}`
          || (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
          || req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return reply(403, '{"error":"同一originのJSON更新のみ許可"}');
        }
        const id = /^\/api\/tasks\?id=([a-z0-9][a-z0-9-]{1,79})$/.exec(req.url)?.[1];
        if (!id) return reply(400, '{"error":"タスクIDが不正です"}');
        if (writing) return reply(409, '{"error":"更新中です。再読込して再試行してください"}');
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 100000) return reply(413, '{"error":"入力が大きすぎます"}');
          chunks.push(chunk);
        }
        if (writing) return reply(409, '{"error":"更新中です。再読込して再試行してください"}');
        writing = true;
        try {
          let request;
          try { request = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch { return reply(400, '{"error":"更新内容のJSONが不正です"}'); }
          return reply(200, JSON.stringify(await patchTask(dataPath, id, request)));
        } finally {
          writing = false;
        }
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

export async function loadLocalReviewOptions() {
  const reviewRepo = process.env.HUB_LOCAL_REVIEW_REPOSITORY;
  if (reviewRepo === undefined) return {};
  if (!isLocalReviewRepo(reviewRepo)) throw new Error('HUB_LOCAL_REVIEW_REPOSITORY は owner/repo 形式で指定してください');
  const { createOverviewRequestHandler, createGitHubReviewReader, createGitHubProgressReader } =
    await import(new URL('project-overview/server.mjs', repositoryRoot).href);
  const path = process.env.HUB_REVIEW_INTAKE_DB;
  const operatorKey = process.env.HUB_REVIEW_INTAKE_OPERATOR_KEY;
  const taskId = process.env.HUB_REVIEW_INTAKE_TASK_ID;
  const intakeEnabled = path !== undefined || operatorKey !== undefined || taskId !== undefined;
  const checkout = process.env.HUB_REVIEW_CORRECTION_CHECKOUT;
  const executable = process.env.HUB_REVIEW_CORRECTION_GIT;
  const file = process.env.HUB_REVIEW_CORRECTION_FILE;
  const expectedSha256 = process.env.HUB_REVIEW_CORRECTION_EXPECTED_SHA256;
  const correctionEnabled = [checkout, executable, file, expectedSha256].some(value => value !== undefined);
  if (correctionEnabled && !intakeEnabled) {
    throw new Error('修正確認にはローカルレビュー受付の設定が必要です');
  }
  const readReview = createGitHubReviewReader(process.env, undefined, Date.now, reviewRepo, undefined, intakeEnabled);
  const reviewHandler = createOverviewRequestHandler({ reviewRepo, readReview });
  if (!intakeEnabled) return { reviewHandler, reviewRepo };
  const { createReviewIntake } = await import('./review-intake.mjs');
  let correction;
  if (correctionEnabled) {
    const { createSupervisedCorrection } = await import('./supervised-correction.mjs');
    correction = createSupervisedCorrection({ checkout, executable, file, expectedSha256,
      repositoryId: process.env.HUB_GITHUB_REPOSITORY_ID });
  }
  return { reviewHandler, reviewRepo,
    readProgressCI: createGitHubProgressReader(process.env, undefined, Date.now, reviewRepo),
    reviewIntake: createReviewIntake({ path, operatorKey, taskId, readReview, reviewRepo, correction }) };
}

export async function startServer(deviceProfilesPath) {
  const port = Number(process.env.PORT || 4317);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORTは1024〜65535');
  const readHistory = createTaskHistoryReader(defaultDataPath);
  await readHistory();
  const server = createServerWithHistory(defaultDataPath, readHistory, {
    ...await loadLocalReviewOptions(), ...loadProjectVisibilityOptions(), runnerSnapshotPath: process.env.HUB_RUNNER_PILOT_SNAPSHOT, deviceProfilesPath,
    runnerScheduleDbPath: process.env.HUB_RUNNER_SCHEDULE_DB, mountedReadOnly: true,
  });
  server.listen(port, '127.0.0.1', () => console.log(`Xpotato Hub: http://localhost:${port}/project/ (loopback only)`));
  server.on('error', e => { console.error(e.message); process.exitCode = 1; });
}
