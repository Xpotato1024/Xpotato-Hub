import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {readAssignmentReadiness} from './assignment-readiness.mjs';
import {createHeadlessMcp} from './headless-launcher.mjs';
import {protocolVersion} from './server.mjs';
import {createServer} from '../server.mjs';
import {execute,localProjectId,writeData} from '../storage/store.mjs';
import {GIT_PROFILE} from '../../local-runner/git-contract.mjs';

test('mounted orchestrator gets bounded scoped readiness without assigning work', async t => {
  const root=await mkdtemp(join(tmpdir(),'hub-assignment-readiness-'));
  const dataPath=join(root,'ledger.json'), at=new Date().toISOString();
  const project='Fixture', projectId=localProjectId(project);
  const allowed=['a-ready','b-capacity','c-dependent','z-dependency','foreign'];
  const make=(id,group=project)=>({id,project:group,title:id,status:'未確認',owner:'Fixture',nextAction:'Verify',
    deadline:null,updatedAt:at,verifiedAt:null,sourceUrl:null,progressThread:null,progressRef:null,notes:'',completionNote:''});
  await writeData(dataPath,{schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'',sourceThread:null,
    tasks:[...allowed.slice(0,-1).map(id=>make(id)),make('foreign','Outside'),make('same-project-hidden')],history:[]});
  const scope='repo-readonly', approvalRef='fixture-approval', role='research',repoId='private-fixture-repo';
  for (const [index,taskId] of allowed.slice(0,3).entries()) {
    await execute(dataPath,{taskId,revision:1+index,operation:'register',commandId:'fixture-register-'+index,
      reason:'fixture',environment:'LLM-01',scope,executionApproved:true,approvalRef,authorizedKinds:['agent'],nextAction:'Verify'});
  }
  const canonical=await readFile(dataPath);
  const actor={id:'orch',kind:'agent',role:'orchestrator',projectId,taskIds:allowed.toReversed()};
  const denied=()=>assert.fail('readiness cannot call dispatch, queue or provider login');
  const queue=Object.fromEntries(['dispatchRegisteredGit','readRegisteredGit','start','result','status'].map(key=>[key,denied]));
  const host={projectId,action:GIT_PROFILE,queue,readStandingTicket:denied,readVerifiedRunner:denied,
    authenticate:req=>req.headers.authorization==='Bearer fixture-scope' ? actor : null};
  const servers=[];
  t.after(async()=>{for(const server of servers)await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});
  const start=async(options,visibleProjectIds)=>{
    const service=createHeadlessMcp({dataPath,host:{...host,...options},visibleProjectIds});
    const server=createServer(dataPath,{mountedReadOnly:true,handleHostedMcp:service.handleRequest});
    servers.push(server);server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;
  };
  const name='hub_assignment_readiness';
  const call=async(base,{method='tools/call',authorization='Bearer fixture-scope',args={}}={})=>{
    const selection=method==='tools/call'?{name,arguments:args}:{};
    const res=await fetch(base+'/mcp',{method:'POST',headers:{'content-type':'application/json',authorization,
      'mcp-method':method,'mcp-protocol-version':protocolVersion,...(method==='tools/call'?{'mcp-name':name}:{})},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{...selection,
      _meta:{'io.modelcontextprotocol/protocolVersion':protocolVersion,'io.modelcontextprotocol/clientCapabilities':{}}}})});
    return {status:res.status,body:await res.json()};
  };
  const bare=await start({});
  assert.equal((await call(bare)).body.error.code,-32602);
  let coverage='complete', age=0,sourceReads=0, trusted=true, expired=false, staleDependency=false;
  const policy=id=>{const base={projectId,repoId,revision:'source-v1',scope,intent:'fixture',role};
    return {id,...base,status:'planned',dependencyIds:id==='c-dependent'?['z-dependency']:[],
      plan:{...base,taskId:id,executionApproved:true,approvalRef,intentRef:'fixture'}};};
  const readAssignmentSnapshot=async selector=>{
    sourceReads++;assert.equal(selector.projectId,projectId);
    assert.deepEqual(selector.taskIds,['a-ready','b-capacity','c-dependent','z-dependency']);
    return {revision:selector.revision,validUntilMs:Date.now()+(expired ? -1 : 15_000),coverage, revalidate:async()=>trusted,
      project:{projectId,actors:[{id:'private-actor',runnerId:'private-endpoint',roles:[role],capacity:1,estimatedMinutes:{[role]:5},
        scopes:[{repoId,scope,role}]}]},
      observations:[{id:'private-actor',projectId,runnerId:'private-endpoint',status:'active',heartbeatMs:Date.now()-age,inUse:0}],
      tasks:[...allowed,'same-project-hidden'].map(id=>{ const row=policy(id); return staleDependency && id==='z-dependency' ? {...row,status:'completed',evaluation:{status:'completed',revision:row.revision,evidenceRef:'fixture'}} : row; })};
  };
  for (const nowMs of [NaN, Infinity, -1, 1.5]) {
    const result=await readAssignmentReadiness({dataPath,projectId,principal:actor,readSnapshot:readAssignmentSnapshot,clock:()=>nowMs});
    assert.equal(result.status,'unavailable');
  }
  const hidden=await start({readAssignmentSnapshot},[]);
  assert.equal((await call(hidden)).body.error.code,-32602);
  const mounted=await start({readAssignmentSnapshot},[projectId]);
  assert.equal((await call(mounted,{authorization:'wrong'})).status,401);
  assert.equal((await call(mounted,{args:{taskId:'same-project-hidden'}})).body.error.code,-32602);
  const listed=await call(mounted,{method:'tools/list'});
  assert.equal(listed.body.result.tools.find(tool=>tool.name===name).annotations.readOnlyHint,true);
  assert.equal(sourceReads,4);
  const answer=(await call(mounted)).body.result.structuredContent;
  assert.deepEqual(answer,{status:'observed',revision:4,dispatchAuthorized:false,tasks:[
    {taskId:'a-ready',state:'candidate'},
    {taskId:'b-capacity',state:'unknown',reason:'readiness-unconfirmed'},
    {taskId:'c-dependent',state:'blocked',reason:'dependency'},
    {taskId:'z-dependency',state:'unknown',reason:'readiness-unconfirmed'},
  ]});
  assert.doesNotMatch(JSON.stringify(answer),/private-|foreign|same-project-hidden/);
  staleDependency=true;
  assert.equal((await call(mounted)).body.result.structuredContent.tasks[2].reason,'dependency');
  staleDependency=false;trusted=false;
  assert.equal((await call(mounted)).body.result.structuredContent.status,'unavailable');
  trusted=true;expired=true;
  assert.equal((await call(mounted)).body.result.structuredContent.status,'unavailable');
  expired=false;coverage='partial';age=120_000;
  const partial=(await call(mounted)).body.result.structuredContent;
  assert.equal(partial.tasks[0].reason,'readiness-unconfirmed');
  assert.equal(partial.tasks[1].reason,'readiness-unconfirmed');
  assert.equal(partial.tasks[2].reason,'dependency');
  assert.equal(await (await fetch(mounted+'/api/tasks',{method:'PATCH'})).status,405);
  assert.deepEqual(await readFile(dataPath),canonical);
  coverage='complete';age=0;
  const ledger=JSON.parse(canonical);
  ledger.workflow.items.find(item=>item.taskId==='a-ready').authorizedKinds=['human'];
  await writeData(dataPath,ledger);
  const nonagent=await readAssignmentReadiness({dataPath,projectId,principal:actor,readSnapshot:readAssignmentSnapshot,clock:Date.now});
  assert.equal(nonagent.tasks[0].state,'unknown');
  ledger.workflow.items.find(item=>item.taskId==='a-ready').authorizedKinds='agent';
  await writeFile(dataPath,JSON.stringify(ledger));
  const malformed=await readAssignmentReadiness({dataPath,projectId,principal:actor,readSnapshot:readAssignmentSnapshot,clock:Date.now});
  assert.equal(malformed.status,'unavailable');
});
