import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { startLocalHubRuntime } from './local-runtime.mjs';
import { writeData } from './storage/store.mjs';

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
  const defaultHub=await startLocalHubRuntime(args);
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
  } finally { await defaultHub.close(); }
  await defaultHub.closed;
  await assert.rejects(startLocalHubRuntime({...args,viewerOptions:{readWorkerObservation(){}}}),/current local Hub/u);
  // A correct launch object is deliberately not supplied: the resolver must
  // reject the alias before any host callback or listener gets invoked.
  await assert.rejects(startLocalHubRuntime({...args,viewerOptions:{handleHostedMcp(){}}}),/current local Hub/u);
  const host={port:0,tls:{},host:{workerObservation:{}}};
  const nested=dir+sep+'child'+sep+'..'+sep+'ledger.json';
  await assert.rejects(startLocalHubRuntime({...args,dataPath:nested},host),/canonical local Hub ledger/u);
  const alias=join(dir,'second-ledger.json');
  await link(dataPath,alias);
  await assert.rejects(startLocalHubRuntime({...args,dataPath:alias},host),/canonical local Hub ledger/u);
  assert.deepEqual(await readFile(dataPath),before);
});
