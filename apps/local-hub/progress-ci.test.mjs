import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from './server.mjs';
import { localProjectId, writeData } from './storage/store.mjs';
import { projectCurrentHeadCI } from '../../project-overview/server.mjs';

const headSha = 'a'.repeat(40);
const sample = {status:'observed', pull:{number:44,state:'open',headSha}, observedAt:1, expiresAt:5,
  requiredChecks:{kind:'verified-none',count:0,satisfied:0}, commitStatuses:[],
  checkRuns:[{state:'completed',conclusion:'success'}]};

test('current-head status distinguishes incomplete/skip/unavailable and never passes without verified policy', () => {
  const run=(values, clock=2)=>projectCurrentHeadCI({...sample,...values},44,clock).state;
  assert.equal(run({}),'passed');
  assert.equal(run({requiredChecks:'unknown'}),'unavailable');
  assert.equal(run({requiredChecks:{kind:'verified-required',count:2,satisfied:1}}),'required-pending');
  assert.equal(run({checkRuns:[{state:'completed',conclusion:'skipped'}]}),'skipped');
  assert.equal(run({checkRuns:[{state:'completed',conclusion:'cancelled'}]}),'cancelled');
  const progress = rules => projectCurrentHeadCI({...sample,requiredChecks:rules},44,2).progress;
  const rule={kind:'verified-required',count:3,satisfied:1};
  assert.deepEqual(progress({...rule,progress:{completed:1,total:3}}),{completed:1,total:3});
  assert.equal(progress({...rule,progress:{completed:3,total:3}}),undefined);
  assert.equal(progress({kind:'verified-none',count:0,satisfied:0,progress:{completed:0,total:0}}),undefined);
  assert.equal(progress('unknown'),undefined);
  assert.equal(run({checkRuns:[{state:'queued',conclusion:null}]}),'pending');
  assert.equal(run({checkRuns:[{state:'completed',conclusion:'failure'}]}),'failed');
  assert.equal(run({status:'no-checks',checkRuns:[]}),'not-required');
  assert.equal(run({status:'no-checks',checkRuns:[],requiredChecks:'unknown'}),'unavailable');
  assert.equal(run({},5),'unavailable');
  assert.equal(run({pull:{...sample.pull,number:45}}),'unavailable');
});

test('ordinary Hub progress only reads the visible configured task/PR and never writes', async t => {
  const dir=await mkdtemp(join(tmpdir(),'hub-read-progress-ci-'));
  const dataPath=join(dir,'ledger.json');
  const stamp=new Date().toISOString();
  const task={id:'fixture-first',project:'Fixture',title:'fixture',status:'未確認',nextAction:'fixture',
    owner:'fixture',deadline:null,updatedAt:stamp,verifiedAt:null,sourceUrl:'https://github.com/fixture/hub/pull/44',
    progressThread:null,progressRef:null,notes:'',completionNote:''};
  await writeData(dataPath,{schemaVersion:1,revision:1,seededAt:stamp,updatedAt:stamp,sourceNote:'fixture',
    sourceThread:null,tasks:[task],history:[]});
  const bytes=await readFile(dataPath);
  let calls=0, now=2, expireOnReturn=false, futureOnReturn=false;
  t.mock.method(Date,'now',()=>now);
  const hub=createServer(dataPath,{reviewHandler(){},reviewRepo:'fixture/hub',reviewIntake:{taskId:task.id},
    visibleProjectIds:[localProjectId(task.project)],mountedReadOnly:true,readProgressCI(pr) {
      calls++;assert.equal(pr,44);
      if (expireOnReturn) {
        const valid=projectCurrentHeadCI(sample,pr,now);
        now=sample.expiresAt;
        return valid;
      }
      if (futureOnReturn) return {...projectCurrentHeadCI(sample,pr,now),observedAt:now+1};
      return projectCurrentHeadCI({...sample,requiredChecks:{kind:'verified-required',count:2,satisfied:1}},pr,now);
    }});
  t.after(async()=>{ await new Promise(resolve=>hub.close(resolve)); await rm(dir,{recursive:true,force:true}); });
  hub.listen(0,'127.0.0.1'); await once(hub,'listening');
  const root='http://127.0.0.1:'+hub.address().port;
  const catalog=await fetch(root+'/project/ui-source.json');
  assert.equal(catalog.headers.get('x-hub-progress-ci-task'),task.id);
  assert.equal(catalog.headers.get('x-hub-task-edit'),null);
  assert.equal((await fetch(root+'/api/local/progress-ci?id=fixture-other')).status,404);
  assert.equal((await fetch(root+'/api/local/progress-ci?id=fixture-first&pr=45')).status,404);
  assert.equal((await fetch(root+'/api/local/progress-ci?id=fixture-first',{headers:{Origin:'https://outside.invalid'}})).status,403);
  assert.equal((await fetch(root+'/api/local/progress-ci?id=fixture-first',{method:'POST'})).status,405);
  assert.equal(calls,0);
  const response=await fetch(root+'/api/local/progress-ci?id=fixture-first');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(await response.json(),{pr:44,state:'required-pending',headSha,observedAt:1,expiresAt:5});
  assert.equal(calls,1);
  expireOnReturn=true;
  const stale=await fetch(root+'/api/local/progress-ci?id=fixture-first',{headers:{'If-None-Match':'"old-probe"'}});
  assert.equal(stale.status,200);
  assert.equal(stale.headers.get('cache-control'),'no-store');
  assert.equal(stale.headers.get('etag'),null);
  assert.deepEqual(await stale.json(),{pr:44,state:'unavailable'});
  assert.equal(calls,2);
  now=2;expireOnReturn=false;futureOnReturn=true;
  const future=await fetch(root+'/api/local/progress-ci?id=fixture-first');
  assert.deepEqual(await future.json(),{pr:44,state:'unavailable'});
  assert.equal(calls,3);
  assert.deepEqual(await readFile(dataPath),bytes);

  const noBinding=createServer(dataPath,{reviewHandler(){},reviewRepo:'fixture/hub',reviewIntake:{taskId:task.id},
    visibleProjectIds:[localProjectId(task.project)],mountedReadOnly:true});
  t.after(async()=>await new Promise(resolve=>noBinding.close(resolve)));
  noBinding.listen(0,'127.0.0.1'); await once(noBinding,'listening');
  const offline='http://127.0.0.1:'+noBinding.address().port;
  const catalogNoBinding=await fetch(offline+'/project/ui-source.json');
  assert.equal(catalogNoBinding.headers.get('x-hub-progress-ci-task'),null);
  for (const [path,options,status] of [
    ['?id=fixture-other',undefined,404],
    ['?id=fixture-first',{headers:{Origin:'https://outside.invalid'}},403],
    ['?id=fixture-first',{method:'POST'},405],
  ]) {
    const denied=await fetch(offline+'/api/local/progress-ci'+path,options);
    assert.equal(denied.status,status);
    assert.doesNotMatch(await denied.text(),/ci-setup-required/u);
  }
  const disabled=await fetch(offline+'/api/local/progress-ci?id=fixture-first');
  assert.equal(disabled.status,503);
  assert.deepEqual(await disabled.json(),{state:'unavailable',code:'ci-setup-required'});
  assert.deepEqual(await readFile(dataPath),bytes);
});
