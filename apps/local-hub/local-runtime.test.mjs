import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { startLocalHubRuntime } from './local-runtime.mjs';
import { localProjectId, writeData } from './storage/store.mjs';

test('user-local default is no Runner listener and opt-in rejects even a readable path alias', async t => {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'hub-local-runtime-test-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const dataPath=join(dir,'ledger.json');
  await mkdir(join(dir,'child'));
  const stamp=new Date().toISOString();
  await writeData(dataPath,{schemaVersion:1,revision:1,seededAt:stamp,updatedAt:stamp,
    sourceNote:'synthetic',sourceThread:null,history:[],tasks:[]});
  const before=await readFile(dataPath);
  const args={dataPath,port:0};
  await assert.rejects(startLocalHubRuntime(args,{port:0,tls:{}}),/Invalid observation host adapter/u);
  let ownerReads=0;
  const suppliedViewerSettings = {
    readVerifiedSetupConfiguration() { ownerReads++; return 'configured'; },
    consumeVerifiedHostConsent() { ownerReads++; return true; },
  };
  const defaultHub=await startLocalHubRuntime({...args,viewerOptions:suppliedViewerSettings});
  try {
    assert.equal(defaultHub.viewer.address().address,'127.0.0.1');
    assert.equal(defaultHub.runner,null);
    assert.equal(defaultHub.controller,null);
    assert.equal(defaultHub.recordResidentBrief,null);
    const mcp=await fetch(`http://127.0.0.1:${defaultHub.viewer.address().port}/mcp`,{
      method:'POST',headers:{Authorization:'Bearer fixture-only'}
    });
    assert.equal(mcp.status,405);
    assert.equal(defaultHub.readWorkerObservation,null);
    // Generic viewer options cannot mount the protected owner/session API.
    assert.equal(Object.hasOwn(defaultHub,'ownerSession'),false);
    assert.equal(Object.hasOwn(defaultHub,'ownerBootstrap'),false);
    assert.equal(ownerReads,0);
  } finally { await defaultHub.close(); }
  await defaultHub.closed;
  await assert.rejects(startLocalHubRuntime({...args,viewerOptions:{readWorkerObservation(){}}}),/current local Hub/u);
  // A correct launch object is deliberately not supplied: the resolver must
  // reject the alias before any host callback or listener gets invoked.
  await assert.rejects(startLocalHubRuntime({...args,viewerOptions:{handleHostedMcp(){}}}),/current local Hub/u);
  await assert.rejects(startLocalHubRuntime({...args,viewerOptions:{readEndpointObservationCounts(){}}}),/current local Hub/u);
  const host={port:0,tls:{},host:{workerObservation:{}}};
  const nested=dir+sep+'child'+sep+'..'+sep+'ledger.json';
  await assert.rejects(startLocalHubRuntime({...args,dataPath:nested},host),/canonical local Hub ledger/u);
  const alias=join(dir,'second-ledger.json');
  await link(dataPath,alias);
  await assert.rejects(startLocalHubRuntime({...args,dataPath:alias},host),/canonical local Hub ledger/u);
  assert.deepEqual(await readFile(dataPath),before);
});

test('mounted viewer reads the scoped catalog and refuses HTTP writes before mutation', async t => {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'hub-mounted-viewer-test-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const dataPath=join(dir,'ledger.json');
  const stamp=new Date().toISOString();
  const fixture=(id,project)=>({id,project,title:'fixture',status:'未確認',nextAction:'fixture',
    owner:'fixture',deadline:null,updatedAt:stamp,verifiedAt:null,sourceUrl:null,
    progressThread:null,progressRef:null,notes:'',completionNote:''});
  const task=fixture('visible-task','Visible');
  await writeData(dataPath,{schemaVersion:1,revision:1,seededAt:stamp,updatedAt:stamp,
    sourceNote:'synthetic',sourceThread:null,history:[],tasks:[task,fixture('other-task','Other')]});
  const before=await readFile(dataPath);
  const hub=await startLocalHubRuntime({dataPath,port:0,viewerOptions:{
    visibleProjectIds:[localProjectId(task.project)],mountedReadOnly:false,
  }});
  t.after(()=>hub.close());
  const base='http://127.0.0.1:'+hub.viewer.address().port;
  const catalog=await fetch(base+'/project/ui-source.json');
  assert.equal(catalog.status,200);
  assert.equal(catalog.headers.get('x-hub-task-detail'),'available');
  assert.equal(catalog.headers.get('x-hub-task-edit'),null);
  assert.deepEqual((await catalog.json()).catalog.tasks.map(task=>task.id),['visible-task']);
  assert.equal((await fetch(base+'/api/tasks?id=visible-task')).status,200);
  assert.equal((await fetch(base+'/api/tasks?id=other-task')).status,404);
  assert.deepEqual(await (await fetch(base+'/api/tasks')).json(),{revision:1,tasks:[task]});
  for (const [method,path] of [['PATCH','/api/tasks?id=visible-task'],['PUT','/api/tasks'],
    ['POST','/api/execution'],['POST','/api/local/schedules'],['PATCH','/api/local/schedules'],
    ['POST','/local-review/api/intake-operator']]) {
    const response=await fetch(base+path,{method,headers:{origin:base,'content-type':'application/json'},body:'{}'});
    assert.equal(response.status,405,path);
    assert.equal(response.headers.get('allow'),'GET, HEAD');
    assert.deepEqual(Object.keys(await response.json()),['error']);
  }
  await hub.close();
  assert.deepEqual(await readFile(dataPath),before);
});
