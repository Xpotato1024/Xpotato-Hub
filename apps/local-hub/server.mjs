import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadData, localProjectId, createTaskHistoryReader, taskHistoryPage } from './storage/store.mjs';
import { isLocalReviewRepo, localReviewHref, localReviewPullNumber } from '../../public/model.mjs';
import { executionState } from './domain/workflow.mjs';
import { readRunnerSnapshot, runnerProjects, projectEndpointObservationCounts } from './runner-management.mjs';
import { manageSchedules } from './schedule-management.mjs';
import { projectAsset } from '../../project-overview/browser-assets.mjs';
import { projectIds } from '../../project-overview/application/project-selection.mjs';
import { parseGitHubPullNumber, parseGitHubReviewFilesQuery } from '../../project-overview/domain/github-review.mjs';
import { taskHistoryRequest } from './task-history-request.mjs';
import { isTrustedReviewIngress } from './trusted-review-ingress.mjs';

import { isRegisteredResultKind } from '../../project-overview/domain/registered-result.mjs';

const repositoryRoot = new URL('../../', import.meta.url);
const publicPath = fileURLToPath(new URL('public/', repositoryRoot));
const defaultDataPath = fileURLToPath(new URL('runtime/data/tasks.json', repositoryRoot));

const reviewMount = '/local-review';

// Do not expose the raw run, receipt, proposal, actor, or repository here.
function latestRunProjection(workflow, task) {
  const item = workflow?.items.find(row => row.taskId === task.id);
  const run = item?.runs.at(-1);
  if (!run) return undefined;
  const state = executionState(item);
  if (run.reconciledAt) return run.result ? { state } : undefined;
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
async function readFixedGitObservation(reader, workflow, task) {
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
    return { registeredMachine:evidence.registeredMachine, serverObservedAtMs:evidence.serverObservedAtMs, status:evidence.status };
  } catch { return undefined; }
}

const projectIdPattern = /^hub-project-[a-f0-9]{64}$/;
const taskIdPattern = /^[a-z0-9][a-z0-9-]{1,79}$/;
function projectVisibility(visibleProjectIds) {
  if (visibleProjectIds === undefined) return () => true;
  if (!Array.isArray(visibleProjectIds) || visibleProjectIds.some(id => typeof id !== 'string' || !projectIdPattern.test(id)) ||
      new Set(visibleProjectIds).size !== visibleProjectIds.length) {
    throw new Error('HUB_VISIBLE_PROJECT_IDS must contain unique canonical project IDs');
  }
  const visible = new Set(visibleProjectIds);
  return projectId => visible.has(projectId);
}

function taskVisibility(visibleProjectIds, visibleTaskIds) {
  const visibleProject = projectVisibility(visibleProjectIds);
  if (visibleProjectIds === undefined && visibleTaskIds === undefined) return () => true;
  const visiblePairs = new Set();
  if (visibleTaskIds !== undefined) {
    const message = 'visibleTaskIds must contain unique canonical project and task ID pairs';
    if (!Array.isArray(visibleTaskIds)) throw new Error(message);
    for (const pair of visibleTaskIds) {
      if (!pair || typeof pair !== 'object' || Array.isArray(pair) || Object.keys(pair).length !== 2 ||
          !Object.hasOwn(pair, 'projectId') || !Object.hasOwn(pair, 'taskId')) throw new Error(message);
      const { projectId, taskId } = pair;
      if (typeof projectId !== 'string' || !projectIdPattern.test(projectId) ||
          typeof taskId !== 'string' || !taskIdPattern.test(taskId)) throw new Error(message);
      const key = `${projectId}:${taskId}`;
      if (visiblePairs.has(key)) throw new Error(message);
      visiblePairs.add(key);
    }
  }
  // 許可範囲は生成時のIDの組で固定し、タスクの状態では広げない。
  return task => {
    const projectId = localProjectId(task.project);
    return visibleProject(projectId) &&
      (visibleTaskIds === undefined || visiblePairs.has(`${projectId}:${task.id}`));
  };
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

export function createServer(dataPath = defaultDataPath, options, reviewIngress) {
  return createServerWithHistory(dataPath, createTaskHistoryReader(dataPath), options, reviewIngress);
}

function createServerWithHistory(dataPath, readHistory, {
  reviewHandler, reviewRepo, runnerSnapshotPath, deviceProfilesPath, runnerScheduleDbPath,
  readOnlyData, reviewIntake, visibleProjectIds, visibleTaskIds, readWorkerObservation, readEndpointObservationCounts,
  handleHostedMcp, readProgressCI,
} = {}, reviewIngress) {
  const reviewEnabled = typeof reviewHandler === 'function' && isLocalReviewRepo(reviewRepo);
  const readTasks = readOnlyData === undefined ? () => loadData(dataPath) : () => readOnlyData;
  const visibleTask = taskVisibility(visibleProjectIds, visibleTaskIds);
  const scoped = visibleProjectIds !== undefined || visibleTaskIds !== undefined;
  const readVisibleTasks = !scoped ? readTasks : async () => {
    const data = await readTasks();
    return { revision: data.revision, tasks: data.tasks.filter(visibleTask) };
  };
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
    if (readOnlyData === undefined && isTrustedReviewIngress(reviewIngress) && req.method === 'POST' &&
        req.url === '/local-review/api/intake-operator') {
      return reviewIngress(req, { readTasks: readVisibleTasks, reply });
    }
    // A loopback connection and a matching Origin do not identify the owner.
    // Embedded MCP has its own authenticated authority; viewer routes do not.
    if (!['GET', 'HEAD'].includes(req.method)) {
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
        if (!['GET', 'HEAD'].includes(req.method)) {
          res.setHeader('Allow', 'GET, HEAD');
          return reply(405, '{"error":"不正なmethod"}');
        }
        if (!reviewEnabled) return reply(404, '{"error":"見つかりません"}');
        const target = req.url.slice(reviewMount.length);
        const [pathname] = target.split('?', 1);
        if (['/ui-source.json', '/adapters/ui-fixture.mjs'].includes(pathname)) {
          return reply(404, '{"error":"見つかりません"}');
        }
        if (pathname === '/api/github-review' || pathname === '/api/github-review-files') {
          const prefix = pathname === '/api/github-review' ? `${pathname}?pr=` : `${pathname}?`;
          const query = target.startsWith(prefix) ? target.slice(prefix.length) : '';
          const pr = pathname === '/api/github-review' ? parseGitHubPullNumber(query)
            : parseGitHubReviewFilesQuery(query)?.number ?? null;
          if (pr === null) return reply(400, '{"status":"unavailable"}');
          if (reviewIntake || scoped || readOnlyData !== undefined) {
            const { tasks } = await readVisibleTasks();
            if (!tasks.some(task => (!reviewIntake || task.id === reviewIntake.taskId) &&
                localReviewPullNumber(task.sourceUrl, reviewRepo) === pr)) {
              return reply(404, '{"status":"unavailable"}');
            }
          }
        }
        const queryAt = target.indexOf('?');
        if (queryAt >= 0 && pathname === '/review.html') {
          const params = new URLSearchParams(target.slice(queryAt + 1));
          if (params.has('task')) {
            const id = params.get('task');
            if (params.size !== 3 || params.get('source') !== 'github' || !taskIdPattern.test(id)) {
              return reply(400, '{"error":"レビューURLが不正です"}');
            }
            const { tasks } = await readVisibleTasks();
            const task = tasks.find(task => task.id === id && (!reviewIntake || task.id === reviewIntake.taskId));
            const number = localReviewPullNumber(task?.sourceUrl, reviewRepo);
            if (number === null || parseGitHubPullNumber(params.get('pr')) !== number) {
              return reply(404, '{"error":"タスクと一致するレビューが見つかりません"}');
            }
          } else if (visibleTaskIds !== undefined) {
            const pr = parseGitHubPullNumber(params.get('pr'));
            const { tasks } = await readVisibleTasks();
            if (pr === null || !tasks.some(task => (!reviewIntake || task.id === reviewIntake.taskId) &&
                localReviewPullNumber(task.sourceUrl, reviewRepo) === pr)) {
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
          // タスクの公開判定と履歴の抽出には同じ台帳を使う。
          const taskScopedData = visibleTaskIds === undefined ? undefined : await readTasks();
          if (scoped && !(taskScopedData ?? await readTasks()).tasks.some(task =>
            task.id === taskId && localProjectId(task.project) === projectId && visibleTask(task))) {
            return reply(404, '{"error":"見つかりません"}');
          }
          const request = taskHistoryRequest(projectId, taskId,
            encodedBefore === undefined ? undefined : url.searchParams.get('before'));
          if (!request) return reply(400, '{"error":"履歴のカーソルが不正です"}');
          let page;
          try {
            page = taskScopedData ? taskHistoryPage(taskScopedData, request) : (await readHistory())(request);
          }
          catch { return reply(503, '{"error":"履歴を読み込めませんでした"}'); }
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
        const latestRun = latestRunProjection(workflow, task);
        if (!latestRun) {
          const plan = workflow?.items.find(item => item.taskId === task.id);
          if (task.status !== '完了' && plan?.executionApproved === true && executionState(plan) === 'ready') {
            res.setHeader('X-Hub-Task-Planning', 'planned');
          }
        }
        let fixedGitObservation;
        if (latestRun && typeof readWorkerObservation === 'function') {
          fixedGitObservation = await readFixedGitObservation(readWorkerObservation, workflow, task);
          if (visibleTaskIds !== undefined || fixedGitObservation) {
            try {
              const current = await readTasks();
              if (visibleTaskIds !== undefined && !current.tasks.some(candidate =>
                candidate.id === id && candidate.project === task.project && visibleTask(candidate))) {
                return reply(404, '{"error":"見つかりません"}');
              }
              if (current.revision !== revision) fixedGitObservation = undefined;
            } catch (error) {
              if (visibleTaskIds !== undefined) throw error;
              fixedGitObservation = undefined;
            }
          }
        }
        res.setHeader('X-Hub-Local-Management', 'available');
        return reply(200, JSON.stringify({ revision, task, ...(latestRun ? { latestRun } : {}),
          ...(fixedGitObservation ? { fixedGitObservation } : {}) }));
      }
      if (req.url === '/api/tasks' && req.method === 'GET') {
        if (readOnlyData === undefined) res.setHeader('X-Hub-Local-Management', 'available');
        const data = await readVisibleTasks();
        if (reviewEnabled) res.setHeader('X-Hub-Local-Review-Repo', reviewRepo);
        return reply(200, JSON.stringify(data));
      }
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

export async function createLocalReviewIntake(options, dependencies = {}) {
  const { createReviewIntake } = await import('./review-intake.mjs');
  let registered;
  if ('getRegisteredReviewAdapter' in dependencies) {
    const { getRegisteredReviewAdapter } = dependencies;
    if (typeof getRegisteredReviewAdapter !== 'function') {
      throw new Error('Expected a registered review adapter getter');
    }
    registered = await getRegisteredReviewAdapter();
    if (!registered || ['preflightCorrection', 'readCorrectionOutcome', 'releaseCorrection']
      .some(method => typeof registered[method] !== 'function')) {
      throw new Error('Expected a complete registered review adapter');
    }
  }
  return createReviewIntake({ ...options, registered });
}

export async function loadLocalReviewOptions(dependencies) {
  const reviewRepo = process.env.HUB_LOCAL_REVIEW_REPOSITORY;
  if (reviewRepo === undefined) return {};
  if (!isLocalReviewRepo(reviewRepo)) throw new Error('HUB_LOCAL_REVIEW_REPOSITORY は owner/repo 形式で指定してください');
  const { createGitHubReviewRequestHandler } =
    await import(new URL('project-overview/github-review-http.mjs', repositoryRoot).href);
  const { createGitHubReviewReader, createGitHubProgressReader } =
    await import(new URL('project-overview/github-readers.mjs', repositoryRoot).href);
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
  const reviewHandler = createGitHubReviewRequestHandler(readReview);
  if (!intakeEnabled) return { reviewHandler, reviewRepo };
  let correction;
  if (correctionEnabled) {
    const { createSupervisedCorrection } = await import('./supervised-correction.mjs');
    correction = createSupervisedCorrection({ checkout, executable, file, expectedSha256,
      repositoryId: process.env.HUB_GITHUB_REPOSITORY_ID });
  }
  return { reviewHandler, reviewRepo,
    readProgressCI: createGitHubProgressReader(process.env, undefined, Date.now, reviewRepo),
    reviewIntake: await createLocalReviewIntake({ path, operatorKey, taskId, readReview, reviewRepo, correction }, dependencies) };
}

export async function startServer(deviceProfilesPath, dependencies) {
  const port = Number(process.env.PORT || 4317);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORTは1024〜65535');
  const readHistory = createTaskHistoryReader(defaultDataPath);
  await readHistory();
  const server = createServerWithHistory(defaultDataPath, readHistory, {
    ...await loadLocalReviewOptions(dependencies), ...loadProjectVisibilityOptions(), runnerSnapshotPath: process.env.HUB_RUNNER_PILOT_SNAPSHOT, deviceProfilesPath,
    runnerScheduleDbPath: process.env.HUB_RUNNER_SCHEDULE_DB,
  });
  server.listen(port, '127.0.0.1', () => console.log(`Xpotato Hub: http://localhost:${port}/project/ (loopback only)`));
  server.on('error', e => { console.error(e.message); process.exitCode = 1; });
}
