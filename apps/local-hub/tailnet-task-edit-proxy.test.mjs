import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createServer, loadProjectVisibilityOptions } from './server.mjs';
import { execute, localProjectId, writeData } from './storage/store.mjs';
import { createTailnetTaskProxy } from './tailnet-task-edit-proxy.mjs';

const publicOrigin = 'https://hub.tailfixture.ts.net:48443';
const host = new URL(publicOrigin).host;
const ownerLogin = 'owner@example.invalid';
const id = 'fixture-task';
const target = '/api/tasks?id=' + id;
const owner = { Host:host, 'Tailscale-User-Login':ownerLogin };
const patch = { revision:1, changes:{status:'作業中',owner:'担当',nextAction:'確認する'}, reason:'検証' };

function request(server, {url=target, method='GET', headers=owner, body, chunked=false}={}) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname:'127.0.0.1', port:server.address().port, method, path:url,
      headers: Array.isArray(headers) || data === null ? headers : { ...headers, ...(chunked ? {'Transfer-Encoding':'chunked'} : {'Content-Length':Buffer.byteLength(data)}) },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status:res.statusCode, headers:res.headers, body:Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (chunked) { req.write(data); req.end(); } else req.end(data);
  });
}

async function listen(server, closeAfter) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closeAfter(() => new Promise(resolve => server.close(resolve)));
}

test('private Serve can only read the exact task projection for the authenticated owner', async t => {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'hub-tailnet-edit-'));
  const stop = [];
  t.after(async () => {
    for (const close of stop.reverse()) await close();
    const path = await realpath(dir);
    assert.equal(dirname(path), parent);
    assert.equal(path, dir);
    await rm(path, { recursive:true, force:true });
  });
  const path = join(dir,'tasks.json');
  const at = '2026-01-01T00:00:00.000Z';
  const task = { id, title:'Research', project:'Fixture', status:'未確認', owner:'Initially unassigned', nextAction:'Begin',
    deadline:null, updatedAt:at, verifiedAt:null, sourceUrl:'https://example.invalid/private', progressThread:null,
    progressRef:null, notes:'Private fixture notes', completionNote:'' };
  await writeData(path, { schemaVersion:1, revision:1, sourceNote:'Synthetic', sourceThread:null, seededAt:at,
    updatedAt:at, tasks:[task], history:[] });
  const hits = [];
  const hub = createServer(path);
  hub.prependListener('request', req => hits.push({ url:req.url, method:req.method, headers:req.headers }));
  await listen(hub, fn => stop.push(fn));
  const proxy = createTailnetTaskProxy({publicOrigin, ownerLogin, backendPort:hub.address().port});
  await listen(proxy, fn => stop.push(fn));

  const publicRead = await request(proxy,{url:'/project/ui-source.json',headers:{ Host:host }});
  assert.equal(publicRead.status,200);
  assert.equal(publicRead.headers['x-hub-task-detail'],undefined);
  assert.equal((await request(proxy,{url:'/project/ui-source.json'})).headers['x-hub-task-detail'],'available');
  const initial = await request(proxy);
  assert.equal(initial.status,200);
  assert.equal(initial.headers['x-hub-local-management'],'available');
  assert.deepEqual(JSON.parse(initial.body), {revision:1, task:{id,status:'未確認',owner:'Initially unassigned',nextAction:'Begin'}});
  assert.equal(initial.headers['cache-control'],'no-store');
  assert.equal((await request(proxy,{url:'/api/tasks?id=nonexistent'})).status,404);

  const headers = {...owner, Origin:publicOrigin, 'Sec-Fetch-Site':'same-origin', 'Content-Type':'application/json'};
  const noBackendHit = hits.length;
  const invalid = [
    [{headers:{Host:host}},403],
    [{headers:{Host:host,'Tailscale-User-Login':'another@example.invalid'}},403],
    [{headers:['Host',host,'Tailscale-User-Login',ownerLogin,'Tailscale-User-Login','other@example.invalid']},403],
    [{headers:{...owner,Host:'other.tailfixture.ts.net:48443'}},403],
    [{headers:{...owner,Origin:'https://other.invalid'}},403],
    [{headers:{...owner,'Sec-Fetch-Site':'cross-site'}},403],
    [{method:'GET',headers,body:patch},400],
    [{method:'GET',headers,body:patch,chunked:true},400],
    [{method:'PATCH',headers,body:patch},405],
    [{method:'PATCH',headers,url:'/api/execution',body:patch},405],
    [{method:'POST',headers,url:target,body:patch},405],
    [{url:'/api/tasks'},404],
    [{url:target+'&historyProject=fixture'},404],
    [{url:'/management'},404],
    [{url:'/api/tasks?id=%66ixture-task'},404],
  ];
  for (const [input,status] of invalid) {
    assert.equal((await request(proxy,input)).status,status,JSON.stringify(input));
    assert.equal(hits.length,noBackendHit,'rejected route must avoid the canonical backend: '+JSON.stringify(input));
  }
  assert.equal(hits[2].headers['tailscale-user-login'],undefined);
  const final = JSON.parse(await readFile(path,'utf8'));
  assert.equal(final.revision,1);
  assert.deepEqual(final.tasks,[task]);
  assert.deepEqual(final.history,[]);
});


test('operational project scope excludes retired tasks from normal catalog, detail and history only', async t => {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'hub-visible-catalog-'));
  const stop = [];
  t.after(async () => {
    for (const close of stop.reverse()) await close();
    await rm(dir, { recursive:true, force:true });
  });
  const path = join(dir,'tasks.json');
  const at = '2026-01-01T00:00:00.000Z';
  const inactive = Array.from({length:56}, (_, i) => ['legacy-' + i, 'Archive ' + (i % 15)]);
  const scoped = Array.from({length:6}, (_, i) => ['active-' + i, i < 4 ? 'Active development' : 'Active research']);
  const tasks = [...inactive,...scoped].map(([id,project]) => ({
    id,project,title:'Stored title: ' + id,status:'未確認',nextAction:'Check existing work',owner:'Owner',
    deadline:null,updatedAt:at,verifiedAt:null,sourceUrl:null,progressThread:null,progressRef:null,
    notes:'',completionNote:'',
  }));
  await writeData(path, { schemaVersion:1, revision:1, sourceNote:'Synthetic', sourceThread:null, seededAt:at,
    updatedAt:at, tasks, history:[] });
  const before = await readFile(path);
  const ids = [...new Set(scoped.map(([,project]) => localProjectId(project)))];
  const options = loadProjectVisibilityOptions({HUB_VISIBLE_PROJECT_IDS:ids.join(',')});
  const hub = createServer(path,{
    ...options, reviewRepo:'fixture/repo', reviewHandler() {},
    reviewIntake:{async handle(req,{readTasks,reply}) {
      const {tasks} = await readTasks();
      return reply(tasks.some(task => task.id === 'legacy-0') ? 200 : 404,'{}');
    }},
  });
  assert.throws(() => createServer(path,loadProjectVisibilityOptions({HUB_VISIBLE_PROJECT_IDS:'not-an-id'})));
  assert.throws(() => createServer(path,{visibleProjectIds:[ids[0],ids[0]]}));
  await listen(hub, fn => stop.push(fn));
  const browserHeaders = {Host:'127.0.0.1:' + hub.address().port};
  const proxy = createTailnetTaskProxy({publicOrigin,ownerLogin,backendPort:hub.address().port});
  await listen(proxy, fn => stop.push(fn));
  const api = await request(proxy,{url:'/project/ui-source.json'});
  const {catalog} = JSON.parse(api.body);
  assert.equal(catalog.projects.length,2);
  assert.deepEqual(catalog.tasks.map(task => task.id),scoped.map(([id]) => id));
  assert.equal((await request(proxy,{url:'/api/tasks?id=legacy-0'})).status,404);
  assert.equal((await request(proxy,{url:'/api/tasks?id=active-0'})).status,200);
  const legacyHistory = '/api/tasks?id=legacy-0&historyProject=' + localProjectId(inactive[0][1]);
  assert.equal((await request(hub,{url:legacyHistory,headers:browserHeaders})).status,404);
  const activeHistory = '/api/tasks?id=active-0&historyProject=' + ids[0];
  assert.equal((await request(hub,{url:activeHistory,headers:browserHeaders})).status,200);
  const collection=JSON.parse((await request(hub,{url:'/api/tasks',headers:browserHeaders})).body);
  assert.deepEqual(Object.keys(collection).sort(),['revision','tasks']);
  assert.deepEqual(collection.tasks.map(task=>task.id),scoped.map(([id])=>id));
  assert.equal((await request(hub,{url:'/local-review/api/intake',method:'POST',headers:browserHeaders})).status,405);
  assert.equal((await request(hub,{url:'/local-review/api/intake-operator',method:'POST',headers:browserHeaders})).status,405);
  assert.equal((await request(proxy,{url:'/local-review/api/intake'})).status,404);
  assert.deepEqual(await readFile(path),before);
});

test('owner planning is separate from an assigned run and an observed process', async t => {
  const parent=await realpath(tmpdir());
  const dir=await mkdtemp(join(parent,'hub-owner-planning-'));
  const stop=[];
  t.after(async()=>{
    for(const close of stop.reverse()) await close();
    assert.equal(dirname(await realpath(dir)),parent);
    await rm(dir,{recursive:true,force:true});
  });
  const path=join(dir,'tasks.json'), at=new Date().toISOString();
  await writeData(path,{schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'synthetic',sourceThread:null,
    tasks:[{id,project:'Fixture',title:'Task with plan',status:'未確認',owner:'Fixture',nextAction:'Verify',
      deadline:null,updatedAt:at,verifiedAt:null,sourceUrl:null,progressThread:null,progressRef:null,notes:'',completionNote:''}],
    history:[]});
  const hub=createServer(path);await listen(hub,fn=>stop.push(fn));
  const proxy=createTailnetTaskProxy({publicOrigin,ownerLogin,backendPort:hub.address().port});await listen(proxy,fn=>stop.push(fn));
  const apply=(revision,operation,args,actor)=>execute(path,{taskId:id,revision,operation,commandId:'fixture-'+revision,
    reason:'fixture',...args},actor);
  assert.equal((await request(proxy)).headers['x-hub-task-planning'],undefined);
  await apply(1,'register',{environment:'LLM-01',authorizedKinds:['agent'],scope:'fixture',
    executionApproved:true,approvalRef:'fixture',nextAction:'Verify'});
  const planned=await request(proxy);
  assert.equal(planned.headers['x-hub-task-planning'],'planned');
  assert.equal(JSON.parse(planned.body).latestRun,undefined);
  assert.equal((await request(proxy,{url:'/project/ui-source.json',headers:{Host:host}})).headers['x-hub-task-planning'],undefined);
  assert.equal((await request(proxy,{headers:{Host:host}})).headers['x-hub-task-planning'],undefined);
  const actor={kind:'agent',role:'orchestrator',id:'fixture-actor',taskIds:[id],allowedEnvironments:['LLM-01']};
  const {receipt:{runId,fence}}=await apply(2,'claim',{leaseMs:60_000},actor);
  const assigned=await request(proxy);
  assert.equal(assigned.headers['x-hub-task-planning'],undefined);
  assert.deepEqual(JSON.parse(assigned.body).latestRun,{state:'claimed'});
  await apply(3,'progress',{runId,fence,summary:'A workflow report, not a process attestation'},actor);
  const old=await readFile(path);
  const reported=await request(proxy);
  assert.deepEqual(JSON.parse(reported.body).latestRun,{state:'running'});
  assert.equal(JSON.parse(reported.body).fixedGitObservation,undefined);
  assert.equal((await request(proxy,{method:'PATCH'})).status,405);
  assert.deepEqual(await readFile(path),old);
});
