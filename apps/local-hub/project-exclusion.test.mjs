import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from './server.mjs';
import { localProjectId, writeData } from './storage/store.mjs';
import { readMapRoute } from '../../project-overview/application/map-route.mjs';
import { overviewSnapshot } from '../../project-overview/application/progress.mjs';
import { createUiSource } from '../../project-overview/application/ui-source.mjs';
import { branchLayout } from '../../project-overview/ui/branch-layout.mjs';

async function request(server, url, method = 'GET') {
  const headers = new Map();
  let status, body;
  await server.listeners('request')[0]({
    method, url, headers: {host:'localhost:4317'},
    socket: {localPort:4317, remoteAddress:'127.0.0.1'},
  }, {
    setHeader(name, value) { headers.set(name.toLowerCase(), value); },
    writeHead(code) { status = code; },
    end(content) { body = content; },
  });
  return {status, headers, json: () => JSON.parse(body)};
}

test('explicit task scope applies across task projections and snapshots its input', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-task-visibility-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const path = join(dir, 'tasks.json');
  const at = '2026-01-01T00:00:00.000Z';
  const make = (id, project, pr) => ({ id, project, title:id, status:'未確認', nextAction:'check', owner:'fixture',
    deadline:null, updatedAt:at, verifiedAt:null, sourceUrl:`https://github.com/fixture/repo/pull/${pr}`,
    progressThread:null, progressRef:null, notes:'', completionNote:'' });
  const current = make('new-task','Scoped',1);
  const retired = {...make('old-task','Scoped',2), status:'完了', verifiedAt:at, completionNote:'fixture'};
  const other = make('other-task','Other',3);
  const tasks = [current, retired, other];
  const previousProject = {...current, project:other.project};
  const history = [previousProject, current, retired].map((task, index) => ({
    revision:index + 1, at, reason:task === previousProject ? 'excluded-project-history' : task.title,
    before:null, after:task,
  }));
  const workflow = {version:1, commands:[], events:[], items:[current, retired].map(task => ({
    taskId:task.id, state:'running', environment:'local-future', authorizedKinds:['agent'],
    scope:'fixture scope', executionApproved:true, approvalRef:'fixture approval', nextAction:'check',
    waiting:null, updatedAt:at, runs:[{id:'fixture-run', actor:{id:'fixture-agent', kind:'agent'}, fence:1,
      startedAt:at, leaseUntil:'2099-01-01T00:00:00.000Z', progress:[]}],
  }))};
  const ledger = {schemaVersion:1, revision:3, sourceNote:'fixture', sourceThread:null,
    seededAt:at, updatedAt:at, tasks, history, workflow};
  await writeData(path, ledger);
  const before = await readFile(path);
  const projectId = localProjectId('Scoped');
  const otherProject = localProjectId('Other');
  const pick = {projectId, taskId:current.id};
  const visibleTaskIds = [pick, {projectId, taskId:other.id}, {projectId:otherProject, taskId:other.id}];
  const visibleProjectIds = [projectId];
  let progressCalls = 0, reviewCalls = 0;
  const server = createServer(path, {visibleTaskIds, visibleProjectIds,
    reviewRepo:'fixture/repo', reviewIntake:{taskId:retired.id},
    reviewHandler(req,res) { reviewCalls++; res.writeHead(200); res.end('{}'); }, readProgressCI() { progressCalls++; }});
  pick.taskId = retired.id;
  visibleTaskIds.length = 0;
  visibleProjectIds.push(otherProject);
  const catalog = await request(server, '/project/ui-source.json');
  const origin = 'http://localhost:4317';
  const uiSource = backingServer => createUiSource({
    location:{protocol:'http:', origin, href:origin + '/project/'}, Date, setTimeout, clearTimeout,
    async fetch(href) {
      const url = new URL(href);
      const response = await request(backingServer, url.pathname + url.search);
      return {...response, ok:response.status === 200};
    },
  });
  const source = await uiSource(server).read();
  assert.equal(source.status, 'ready');
  assert.deepEqual(source.tasks.map(task => task.id), [current.id]);
  assert.deepEqual(source.projects.map(project => project.id), [projectId]);
  const graph = branchLayout(source.catalog, source.tasks);
  assert.equal(graph.ok, true);
  assert.deepEqual(graph.nodes.map(node => node.task.id), [current.id]);
  assert.deepEqual(graph.edges, []);
  const summary = overviewSnapshot(source.frame,
    {...source, repositories:[], edges:[]});
  assert.deepEqual(summary.tasks.map(task => task.id), [current.id]);
  const route = readMapRoute(new URLSearchParams({project:projectId, view:'overview', mode:'task', task:retired.id}),
    source.tasks, source.projects);
  assert.equal(route.task, current.id);
  assert.equal(route.mode, 'branch');
  assert.equal(catalog.headers.has('x-hub-local-review-link'), false);
  assert.equal(catalog.headers.has('x-hub-progress-ci-task'), false);
  const collection = (await request(server, '/api/tasks')).json();
  assert.deepEqual(Object.keys(collection).sort(), ['revision','tasks']);
  assert.deepEqual(collection.tasks, [current]);
  for (const suffix of ['/api/tasks?id=old-task', `/api/tasks?id=old-task&historyProject=${projectId}`,
    '/api/tasks?id=other-task', `/api/tasks?id=new-task&historyProject=${otherProject}`,
    '/api/local/progress-ci?id=old-task', '/local-review/api/github-review?pr=2',
    '/local-review/review.html?source=github&task=old-task&pr=2',
    '/local-review/review.html?source=github&pr=2']) {
    assert.equal((await request(server, suffix)).status, 404, suffix);
  }
  assert.deepEqual((await request(server, '/api/tasks?id=new-task')).json(),
    {revision:3, task:current, latestRun:{state:'running'}});
  const page = (await request(server, `/api/tasks?id=new-task&historyProject=${projectId}`)).json();
  assert.deepEqual(Object.keys(page).sort(), ['events','hasMore','next']);
  assert.deepEqual(page.events.map(event => event.taskIds), [[current.id]]);
  assert.deepEqual(page.events.map(event => event.title), [current.title]);
  const projectOnly = createServer(path, {visibleProjectIds:[projectId]});
  assert.deepEqual((await request(projectOnly, '/api/tasks')).json(), {revision:3, tasks:[current, retired]});
  assert.deepEqual((await request(projectOnly, '/api/tasks?id=old-task')).json().latestRun, {state:'running'});
  assert.equal((await request(projectOnly, `/api/tasks?id=old-task&historyProject=${projectId}`)).status, 200);
  assert.equal(progressCalls,0); assert.equal(reviewCalls,0);
  assert.deepEqual(await readFile(path),before);

  const reviewServer = createServer(path, {visibleProjectIds:[projectId],
    visibleTaskIds:[{projectId, taskId:current.id}], reviewRepo:'fixture/repo',
    reviewIntake:{taskId:current.id}, reviewHandler(req, res) { res.writeHead(200); res.end('{}'); }});
  for (const [suffix, status] of [
    ['/local-review/review.html?task=new-task&source=github&pr=1', 200],
    ['/local-review/review.html?task=old-task&source=github&pr=2', 404],
    ['/local-review/review.html?task=new-task&source=github&pr=3', 404],
    ['/local-review/review.html?task=new-task&source=github&pr=01', 404],
    ['/local-review/review.html?task=new-task&source=github&pr=', 404],
    ['/local-review/review.html?task=new-task&source=github', 400],
    ['/local-review/api/github-review?pr=3', 404],
    ['/local-review/api/github-review?pr=01', 400],
    ['/local-review/api/github-review', 400],
  ]) assert.equal((await request(reviewServer, suffix)).status, status, suffix);
  const intakeBound = createServer(path, {visibleProjectIds:[projectId], reviewRepo:'fixture/repo',
    reviewIntake:{taskId:current.id}, reviewHandler(req, res) { res.writeHead(200); res.end('{}'); }});
  assert.equal((await request(intakeBound, '/local-review/review.html?task=old-task&source=github&pr=2')).status, 404);
  assert.equal((await request(intakeBound, '/local-review/api/github-review?pr=2')).status, 404);
  const operator = createServer(path, {reviewRepo:'fixture/repo', reviewHandler(req, res) { res.writeHead(200); res.end('{}'); }});
  assert.equal((await request(operator, '/local-review/review.html?source=github&pr=3')).status, 200);
  assert.equal((await request(operator, '/local-review/api/github-review?pr=3')).status, 200);

  const moving = createServer(path, {visibleTaskIds:[{projectId, taskId:current.id}],
    async readWorkerObservation() {
      await writeData(path, {...ledger, revision:4, tasks:[previousProject, retired, other]});
    }});
  const refreshed = uiSource(moving);
  assert.deepEqual((await refreshed.read()).tasks.map(task => task.id), [current.id]);
  assert.equal((await request(moving, '/api/tasks?id=new-task')).status, 404);
  assert.equal((await request(moving, `/api/tasks?id=new-task&historyProject=${projectId}`)).status, 404);
  const empty = await refreshed.read();
  assert.equal(empty.status, 'ready');
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.projects, []);
  const staleRoute = readMapRoute(new URLSearchParams({project:projectId, view:'overview', mode:'task', task:current.id}),
    empty.tasks, empty.projects);
  assert.equal(staleRoute.task, undefined);
  assert.equal(staleRoute.mode, 'branch');
});

test('invalid task scope is rejected at construction', () => {
  const pair = {projectId:localProjectId('Scoped'), taskId:'new-task'};
  for (const visibleTaskIds of [null, 'bad', Array(1), ['bad'], [{...pair, projectId:'bad'}],
    [{...pair, taskId:'BAD'}], [{...pair, owner:'fixture'}], [pair,{...pair}]]) {
    assert.throws(() => createServer(undefined,{visibleTaskIds}), /visibleTaskIds/);
  }
});

test('task-only scope narrows mounted data and an explicit empty scope exposes no tasks', async () => {
  const tasks = [{id:'new-task', project:'Scoped'}, {id:'old-task', project:'Scoped'}];
  for (const [visibleTaskIds, expected] of [
    [[], []],
    [[{projectId:localProjectId('Other'), taskId:'new-task'}], []],
    [[{projectId:localProjectId('Scoped'), taskId:'new-task'}], [tasks[0]]],
  ]) {
    const server = createServer(undefined, {visibleTaskIds, readOnlyData:{revision:1, tasks, history:[]}});
    assert.deepEqual((await request(server, '/api/tasks')).json(), {revision:1, tasks:expected});
    assert.equal((await request(server, '/api/tasks?id=old-task')).status, 404);
  }
});
