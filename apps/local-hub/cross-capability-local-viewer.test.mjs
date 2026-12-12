import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createServer } from './server.mjs';
import { localProjectId, writeData } from './storage/store.mjs';

const ciPath = '/api/local/progress-ci?id=fixture-visible';
const runnerPath = '/api/local/runner-management';
const observedAt = Date.now() - 100;
const ciPayload = Object.freeze({ pr:44,state:'required-pending',headSha:'a'.repeat(40),
  observedAt,expiresAt:observedAt+60_000 });
const fixtureStatus = '\u672a\u78ba\u8a8d';

test('normal viewer keeps optional CI and verified endpoint count scopes independent', async t => {
  const dir = await mkdtemp(join(tmpdir(),'hub-cross-capability-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const dataPath = join(dir,'ledger.json');
  const runnerSnapshotPath = join(dir,'runner.sqlite');
  const stamp = new Date().toISOString();
  const task = (id,project,n)=>({id,project,title:'Synthetic',status:fixtureStatus,nextAction:'Inspect',
    owner:'fixture',deadline:null,updatedAt:stamp,verifiedAt:null,
    sourceUrl:'https://github.com/fixture/hub/pull/'+n,progressThread:null,progressRef:null,notes:'',completionNote:''});
  const visible = task('fixture-visible','Visible',44);
  const hidden = task('fixture-hidden','Hidden',45);
  await writeData(dataPath,{schemaVersion:1,revision:1,seededAt:stamp,updatedAt:stamp,sourceNote:'fixture',
    sourceThread:null,tasks:[visible,hidden],history:[]});
  const snapshot = new DatabaseSync(runnerSnapshotPath);
  snapshot.exec('CREATE TABLE runners (runner TEXT PRIMARY KEY, state TEXT, cert_until INTEGER); '+
    'CREATE TABLE tasks (work_id TEXT PRIMARY KEY, runner TEXT, started_at INTEGER,completed_at INTEGER,brief TEXT);');
  const put = snapshot.prepare('INSERT INTO runners VALUES (?,?,?)');
  put.run('fixture-current','active',Date.now()+86_400_000);
  put.run('fixture-expired','active',1);
  put.run('fixture-pending','pending',Date.now()+86_400_000);
  put.run('fixture-revoked','revoked',Date.now()+86_400_000);
  snapshot.close();
  const [beforeLedger,beforeSnapshot,beforeFiles] = await Promise.all([
    readFile(dataPath),readFile(runnerSnapshotPath),readdir(dir),
  ]);

  for (const [ci,counts] of [[false,false],[true,false],[false,true],[true,true]]) {
    await t.test('CI='+ci+'; counts='+counts, async () => {
      const ciReads = [], endpointReads = [];
      const hub = createServer(dataPath,{
        mountedReadOnly:true,reviewHandler(){},reviewRepo:'fixture/hub',reviewIntake:{taskId:visible.id},
        runnerSnapshotPath, visibleProjectIds:[localProjectId(visible.project)],
        ...(ci ? { readProgressCI(pr){ciReads.push(pr);return ciPayload;} } : {}),
        ...(counts ? { readEndpointObservationCounts(names){
          endpointReads.push([...names]);return new Map(
            ['fixture-current','fixture-expired','fixture-revoked','fixture-pending'].map((name, i) =>
              [name, { activeObservedGitJobs: 7 + i, lastGitObservationAtMs: observedAt }]),
          );
        }} : {}),
      });
      await once(hub.listen(0,'127.0.0.1'),'listening');
      try {
        const base = 'http://127.0.0.1:'+hub.address().port;
        const call = (path,options)=>fetch(base+path,{...options,signal:AbortSignal.timeout(4000)});
        const catalog = await call('/project/ui-source.json');
        assert.equal(catalog.status,200);
        assert.equal(catalog.headers.get('x-hub-task-edit'),null);
        assert.equal(catalog.headers.get('x-hub-progress-ci-task'),ci?visible.id:null);
        assert.deepEqual((await catalog.json()).catalog.tasks.map(row=>row.id),[visible.id]);
        for (const path of ['/api/local/progress-ci?id=fixture-hidden',ciPath+'&pr=45',
          runnerPath+'?project=unregistered']) assert.equal((await call(path)).status,404,path);
        assert.equal((await call(runnerPath,{headers:{Origin:'https://wrong.invalid'}})).status,403);
        assert.equal((await call(ciPath,{headers:{Origin:'https://wrong.invalid'}})).status,403);
        for (const [method,path] of [['PATCH','/api/tasks?id=fixture-visible'],['PUT','/api/tasks'],
          ['POST','/api/execution'],['POST','/api/local/schedules'],['POST',ciPath],['POST',runnerPath]]) {
          assert.equal((await call(path,{method,headers:{Origin:base,'Content-Type':'application/json'},body:'{}'})).status,405);
        }
        assert.deepEqual(ciReads,[]);
        assert.deepEqual(endpointReads,[]);

        const ciReply = await call(ciPath);
        assert.equal(ciReply.status,ci?200:503);
        if(ci) assert.deepEqual(await ciReply.json(),ciPayload);
        else assert.deepEqual(await ciReply.json(),{state:'unavailable',code:'ci-setup-required'});
        assert.deepEqual(ciReads,ci?[44]:[]);
        assert.deepEqual(endpointReads,[]);

        const endpointReply = await call(runnerPath);
        assert.equal(endpointReply.status,200);
        const body = await endpointReply.json();
        assert.equal(body.status,'snapshot');
        assert.deepEqual(ciReads,ci?[44]:[]);
        assert.deepEqual(endpointReads,counts?[['fixture-current']]:[]);
        const projected = new Map(body.endpoints.map(row=>[row.name,[row.activeObservedGitJobs,row.lastGitObservationAtMs]]));
        assert.deepEqual(projected.get('fixture-current'),counts?[7,observedAt]:[null,null]);
        for (const name of ['fixture-pending','fixture-revoked','fixture-expired']) {
          assert.deepEqual(projected.get(name),[null,null]);
        }
        assert(!JSON.stringify(body).includes(ciPayload.headSha));
      } finally {
        await new Promise((resolve,reject)=>hub.close(error=>error?reject(error):resolve()));
      }
    });
  }
  assert.deepEqual(await readFile(dataPath),beforeLedger);
  assert.deepEqual(await readFile(runnerSnapshotPath),beforeSnapshot);
  assert.deepEqual(await readdir(dir),beforeFiles);
});
