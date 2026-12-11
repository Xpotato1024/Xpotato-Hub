import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, readdir, writeFile, unlink } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { seed } from './fixture.mjs';
import { loadData, writeData, execute, mutate } from '../apps/local-hub/storage/store.mjs';
import { applyCommand, executionState, localHuman } from '../apps/local-hub/domain/workflow.mjs';
import { createDispatcher, createMCPServer, protocolVersion } from '../apps/local-hub/mcp/server.mjs';
import { MockEvents, signedRequest } from '../apps/local-hub/mcp/events.mjs';
import { createServer } from '../apps/local-hub/server.mjs';
const dot={id:'test-dot',kind:'dot',taskIds:['demo-unknown']}, agent={id:'test-agent',kind:'agent',taskIds:['demo-unknown']};
const now=Date.now(), clock=new Date(now).toISOString();
async function fixture(){const dir=await mkdtemp(join(tmpdir(),'hub-execution-test-')),path=join(dir,'tasks.json');await writeData(path,structuredClone(seed));return{dir,path};}
const command=(revision,operation,extra={})=>({taskId:'demo-unknown',operation,revision,commandId:randomUUID(),reason:'隔離fixtureでの検証',...extra});
const registration=()=>command(1,'register',{environment:'cloud-existing',authorizedKinds:['human','dot','agent'],scope:'隔離fixtureのみ。外部接続と任意コード実行を許可しない',approvalRef:'synthetic-only',executionApproved:true,nextAction:'仮想処理の確認'});
const options={now:clock};
async function claimed(){const f=await fixture();await execute(f.path,registration(),localHuman,options);const c=command(2,'claim');const r=await execute(f.path,c,dot,options);return{...f,c,r};}
const owned=r=>({runId:r.receipt.runId,fence:r.receipt.fence});

test('task detail shows the post-reconciliation state after reopening a completed execution', async t => {
  const data = structuredClone(seed);
  const advance = (snapshot, request, actor, time = now) => {
    const { receipt } = applyCommand(snapshot, request, actor, new Date(time));
    snapshot.revision = receipt.revision;
    return receipt;
  };
  advance(data, registration(), localHuman);
  const { runId, fence } = advance(data, command(2, 'claim'), dot);
  advance(data, command(3, 'result', { runId, fence, outcome: 'success', summary: 'Fixture result',
    evidenceUrls: [], nextAction: 'Review fixture result' }), dot);

  // Reopen the serialized ledger through the ordinary reader, with no file or listener.
  let serialized;
  const dataPath = new URL('./reconciled-execution-fixture.json', import.meta.url);
  const reader = t.mock.method(fs, 'readFile', async (path, encoding) => {
    assert.equal(path, dataPath);
    assert.equal(encoding, 'utf8');
    return serialized;
  });
  syncBuiltinESMExports();
  t.after(() => {
    reader.mock.restore();
    syncBuiltinESMExports();
  });

  for (const [retry, state] of [[true, 'ready'], [false, 'waiting']]) {
    await t.test(state, async () => {
      const snapshot = structuredClone(data);
      advance(snapshot, command(4, 'reconcile', { proof: 'Fixture run ended', retry,
        nextAction: 'Follow the recorded recovery decision' }), localHuman, now + 300_001);
      serialized = JSON.stringify(snapshot);
      const [read] = createServer(dataPath).listeners('request');
      const headers = new Headers();
      let status, body;
      await read({ method: 'GET', url: '/api/tasks?id=demo-unknown', headers: { host: 'localhost:4317' },
        socket: { localPort: 4317, remoteAddress: '127.0.0.1' } }, {
        setHeader: (name, value) => headers.set(name, value),
        writeHead: code => { status = code; },
        end: content => { body = JSON.parse(content); },
      });
      assert.equal(status, 200);
      assert.deepEqual(body, { revision: snapshot.revision, task: seed.tasks[0], latestRun: { state } });
      assert.equal(headers.has('X-Hub-Task-Planning'), false);
    });
  }
});

test('既存原本を読むだけでは44件などの実行状態・履歴を新設しない',async()=>{const f=await fixture(),before=await readFile(f.path,'utf8'),data=await loadData(f.path);assert.equal(data.workflow,undefined);assert.equal(executionState(null),'unregistered');assert.equal(await readFile(f.path,'utf8'),before);});
test('登録は実行許可なしなら承認待ち。未知項目・dotによる登録を拒否',async()=>{const f=await fixture();await assert.rejects(execute(f.path,registration(),dot,options),{status:403});await assert.rejects(execute(f.path,{...registration(),shell:'bad'},localHuman,options));const req={...registration(),executionApproved:false,approvalRef:null};const r=await execute(f.path,req,localHuman,options);assert.equal(r.data.workflow.items[0].state,'waiting');await assert.rejects(execute(f.path,command(2,'claim'),dot,options),{status:409});});
test('並行claimは一つだけ。業務状態は変わらず履歴・event・backupは同じrevision',async()=>{const f=await fixture();await execute(f.path,registration(),localHuman,options);const results=await Promise.allSettled([execute(f.path,command(2,'claim'),dot,options),execute(f.path,command(2,'claim'),agent,options)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);const d=await loadData(f.path);assert.equal(d.revision,3);assert.equal(d.workflow.items[0].runs.length,1);assert.equal(d.tasks[0].status,'未確認');assert.equal(d.history.length,2);assert.deepEqual(d.workflow.events.map(e=>e.data.revision),[2,3]);assert.equal((await readdir(join(f.dir,'backups'))).length,2);});
test('別Node processの並行claimにも排他とrevisionを適用',async()=>{const f=await fixture();await execute(f.path,registration(),localHuman,options);const moduleUrl=new URL('../apps/local-hub/storage/store.mjs',import.meta.url).href;const script=`import {execute} from ${JSON.stringify(moduleUrl)};try{const r=await execute(process.argv[1],JSON.parse(process.argv[2]),JSON.parse(process.argv[3]));console.log(JSON.stringify({ok:true,revision:r.data.revision}));}catch(e){console.log(JSON.stringify({ok:false,status:e.status}));}`;const run=async(actor)=>JSON.parse((await promisify(execFile)(process.execPath,['--input-type=module','-e',script,f.path,JSON.stringify(command(2,'claim')),JSON.stringify(actor)])).stdout);const results=await Promise.all([run(dot),run(agent)]);assert.equal(results.filter(r=>r.ok).length,1);assert.equal((await loadData(f.path)).workflow.items[0].runs.length,1);});
test('同じcommandIdの再送は古いrevisionでも同一結果。異なる入力再利用は拒否',async()=>{const f=await claimed(),replay=await execute(f.path,f.c,dot,options);assert.equal(replay.replay,true);assert.equal(replay.receipt.runId,f.r.receipt.runId);assert.equal(replay.data.revision,3);await assert.rejects(execute(f.path,{...f.c,reason:'変更'},dot,options),{status:409});assert.equal((await loadData(f.path)).workflow.events.length,2);});
test('進捗・結果は所有principalとfence一致必須。本文によるprincipal偽装を拒否',async()=>{const f=await claimed(),p=command(3,'progress',{...owned(f.r),summary:'仮想進捗',sessionRef:{id:'fixture-session'},waiting:null});await assert.rejects(execute(f.path,p,agent,options),{status:403});await assert.rejects(execute(f.path,{...p,fence:99},dot,options),{status:403});await assert.rejects(execute(f.path,{...p,actorId:'test-agent'},dot,options));const r=await execute(f.path,p,dot,options);assert.equal(r.data.workflow.items[0].state,'running');});
test('期限切れは回復確認。自動claim/結果/進捗不可、本人の停止確認でのみretry',async()=>{const f=await claimed(),late={now:new Date(now+300001).toISOString()};const d=await loadData(f.path);assert.equal(executionState(d.workflow.items[0],now+300001),'recovery');await assert.rejects(execute(f.path,command(3,'claim'),agent,late),{status:409});await assert.rejects(execute(f.path,command(3,'progress',{...owned(f.r),summary:'遅い進捗'}),dot,late),{status:409});const r=await execute(f.path,command(3,'reconcile',{proof:'仮想旧session停止を確認',retry:true,nextAction:'明示再試行'}),localHuman,late);assert.equal(r.data.workflow.items[0].state,'ready');const c=await execute(f.path,command(4,'claim'),agent,late);assert.equal(c.receipt.fence,2);await assert.rejects(execute(f.path,command(5,'progress',{...owned(f.r),summary:'旧run'}),dot,late),{status:403});});
test('切断は接続待ち。session終了・成功結果・本人結果確認でも業務完了にはしない',async()=>{const f=await claimed();const p=await execute(f.path,command(3,'progress',{...owned(f.r),summary:'observer切断。実行停止は未確認',waiting:{kind:'connection',reason:'仮想接続待ち'}}),dot,options);assert.equal(p.data.workflow.items[0].state,'waiting');const result=await execute(f.path,command(4,'result',{...owned(f.r),outcome:'success',summary:'仮想session終了。受入は本人確認待ち',evidenceUrls:['https://example.invalid/evidence'],nextAction:'本人検証'}),dot,options);assert.equal(result.data.workflow.items[0].state,'verification');await assert.rejects(execute(f.path,command(5,'accept',{proof:'agent自己承認'}),dot,options),{status:403});const accepted=await execute(f.path,command(5,'accept',{proof:'本人による仮想検証'}),localHuman,options);assert.equal(accepted.data.workflow.items[0].state,'accepted');assert.equal(accepted.data.tasks[0].status,'未確認');});
test('失敗結果は自動再試行しない。結果URL/lease/待ち理由を検証',async()=>{const f=await claimed();await assert.rejects(execute(f.path,command(3,'progress',{...owned(f.r),summary:'仮想',waiting:{kind:'connection',reason:''}}),dot,options));await assert.rejects(execute(f.path,command(3,'result',{...owned(f.r),outcome:'success',summary:'仮想',evidenceUrls:['javascript:bad'],nextAction:'確認'}),dot,options));await execute(f.path,command(3,'result',{...owned(f.r),outcome:'failed',summary:'仮想失敗',evidenceUrls:[],nextAction:'原因確認'}),dot,options);await assert.rejects(execute(f.path,command(4,'claim'),dot,options),{status:409});});
test('残留lockは時刻で奪取しない。invalid mutationは原本・backupを変えない',async()=>{const f=await fixture(),before=await readFile(f.path,'utf8');await writeFile(`${f.path}.lock`,JSON.stringify({pid:-1,at:'2000-01-01'}));await assert.rejects(execute(f.path,registration(),localHuman,options),{status:409});assert.equal(await readFile(f.path,'utf8'),before);await unlink(`${f.path}.lock`);await assert.rejects(execute(f.path,{...registration(),environment:'unapproved'},localHuman,options));assert.equal(await readFile(f.path,'utf8'),before);await assert.rejects(readdir(join(f.dir,'backups')),{code:'ENOENT'});});
test('業務更新も同じ原本lock・event・commandId。agentの業務完了変更を拒否',async()=>{const f=await fixture(),request={revision:1,commandId:randomUUID(),reason:'仮想明示更新',task:{...seed.tasks[0],title:'仮想変更'}};await assert.rejects(mutate(f.path,request,dot),{status:403});const r=await mutate(f.path,request);assert.equal((await mutate(f.path,request)).revision,r.revision);assert.equal(r.workflow.events[0].name,'hub.task.changed');assert.equal(r.history[0].actorId,'local-owner');});
const meta={'io.modelcontextprotocol/protocolVersion':protocolVersion,'io.modelcontextprotocol/clientInfo':{name:'fixture-client',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}};
const rpc=(method,params={})=>({jsonrpc:'2.0',id:randomUUID(),method,params:{...params,_meta:meta}});
test('MCP2 discovery/tools/events共通endpoint・per-request version、認証不足、スコープ越えを拒否',async()=>{const f=await fixture(),dispatch=createDispatcher({dataPath:f.path});const discovery=await dispatch(rpc('server/discover'),dot);assert.equal(discovery.result.resultType,'complete');assert.deepEqual(discovery.result.supportedVersions,[protocolVersion]);assert.ok(discovery.result.capabilities.events);assert.equal((await dispatch({...rpc('tools/list'),params:{}},dot)).error.code,-32602);assert.equal((await dispatch(rpc('tools/list'),null)).error.code,1003);const old=rpc('tools/list');old.params._meta={...meta,'io.modelcontextprotocol/protocolVersion':'2025-11-25'};assert.equal((await dispatch(old,dot)).error.code,-32022);const list=await dispatch(rpc('tools/call',{name:'hub_tasks_list',arguments:{}}),dot);assert.equal(list.result.structuredContent.tasks.length,1);assert.equal((await dispatch(rpc('tools/call',{name:'hub_task_get',arguments:{taskId:'demo-formal'}}),dot)).error.code,1003);assert.equal((await dispatch(rpc('events/subscribe'),dot)).error.data.gate,'external-connection-unapproved');assert.equal((await dispatch(rpc('tools/list'),dot)).result.tools.some(t=>t.name==='hub_execution_register'),false);});
test('HTTP writes stay disabled; local registration and MCP claim retain canonical idempotence',async()=>{const f=await fixture(),ui=createServer(f.path),mcp=createDispatcher({dataPath:f.path});await new Promise(r=>ui.listen(0,'127.0.0.1',r));try{const base=`http://127.0.0.1:${ui.address().port}`,response=await fetch(`${base}/api/execution`,{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify(registration())});assert.equal(response.status,405);await execute(f.path,registration(),localHuman,options);const c=command(2,'claim');delete c.operation;const request=rpc('tools/call',{name:'hub_execution_claim',arguments:c});const a=await mcp(request,dot),b=await mcp({...request,id:randomUUID()},dot);assert.equal(a.result.structuredContent.receipt.runId,b.result.structuredContent.receipt.runId);assert.equal(b.result.structuredContent.replay,true);assert.equal((await (await fetch(`${base}/api/tasks`)).json()).workflow.items[0].runs.length,1);}finally{await new Promise(r=>ui.close(r));}});
test('MCP HTTP factoryはauth必須、localhost fixture限定・protocol header一致・JSON body上限',async()=>{const f=await fixture();assert.throws(()=>createMCPServer({dataPath:f.path}));const s=createMCPServer({dataPath:f.path,authenticate:req=>req.headers['x-fixture-auth']==='synthetic-only'?dot:null});await new Promise(r=>s.listen(0,'127.0.0.1',r));try{const u=`http://127.0.0.1:${s.address().port}/mcp`,body=JSON.stringify(rpc('events/list')),headers={'Content-Type':'application/json','MCP-Protocol-Version':protocolVersion,'Mcp-Method':'events/list','x-fixture-auth':'synthetic-only'};assert.equal((await fetch(u,{method:'POST',body,headers:{'Content-Type':'application/json'}})).status,401);assert.equal((await fetch(u,{method:'POST',body,headers:{...headers,Origin:'http://evil.invalid'}})).status,403);assert.equal((await fetch(u,{method:'POST',body,headers:{...headers,'MCP-Protocol-Version':'old'}})).status,400);const r=await fetch(u,{method:'POST',body,headers});assert.equal(r.status,200);assert.equal((await r.json()).result.events.length,2);}finally{await new Promise(r=>s.close(r));}});
const secret='whsec_'+Buffer.alloc(32,7).toString('base64'); // Fixed dummy fixture, never a runtime credential.
const subscription={name:'hub.execution.changed',arguments:{taskId:'demo-unknown'},delivery:{mode:'webhook',url:'https://callback.invalid/fixture',secret},cursor:null};
function harness(custom=null,state){let saved=null,calls=[];const mock=new MockEvents({state,save:async s=>{saved=structuredClone(s)},receiver:{kind:'isolated-mock',receive:async(url,request)=>{calls.push(request);const body=JSON.parse(request.body);const expected='v1,'+createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(`${request.headers['webhook-id']}.${request.headers['webhook-timestamp']}.${request.body}`).digest('base64');assert.ok(request.headers['webhook-signature'].split(' ').includes(expected));if(body.type==='verification')return{status:200,body:{challenge:body.challenge}};return custom?custom(request):{status:202};}}});return{mock,calls,saved:()=>saved};}
test('Mock subscriptionは決定的ID・idempotent refresh・challenge署名・永続snapshot・unsubscribe',async()=>{const h=harness(),a=await h.mock.subscribe(dot,subscription,now),b=await h.mock.subscribe(dot,{...subscription,ttlMs:10000},now+1);assert.equal(a.id,b.id);assert.equal(h.calls.length,1);assert.equal(JSON.parse(h.calls[0].body).eventId,undefined);const restart=harness(null,h.saved());assert.equal(restart.mock.snapshot().subscriptions.length,1);await restart.mock.unsubscribe(dot,subscription);await restart.mock.unsubscribe(dot,subscription);assert.equal(restart.mock.snapshot().subscriptions[0].active,false);assert.equal(await restart.mock.subscribe(dot,{...subscription,ttlMs:null},now).then(r=>typeof r.refreshBefore),'string');});
test('Mock callbackのHTTPS・予約fixture先・filter権限・秘密形式・challenge不一致を拒否',async()=>{const h=harness();for(const url of ['http://callback.invalid/a','https://127.0.0.1/a','https://real.example.com/a','https://user:pass@callback.invalid/a'])await assert.rejects(h.mock.subscribe(dot,{...subscription,delivery:{...subscription.delivery,url}},now));await assert.rejects(h.mock.subscribe(agent,{...subscription,arguments:{taskId:'demo-formal'}},now),{status:403});await assert.rejects(h.mock.subscribe(dot,{...subscription,delivery:{...subscription.delivery,secret:'bad'}},now));const bad=new MockEvents({save:async()=>{},receiver:{kind:'isolated-mock',receive:async()=>({status:200,body:{challenge:'wrong'}})}});await assert.rejects(bad.subscribe(dot,subscription,now),{rpcCode:-32015});});
test('署名は固定eventIdとbodyでfresh timestamp。256KiB超過・terminal410/413を再送しない',async()=>{const event={eventId:'evt_fixture',name:'hub.execution.changed',timestamp:clock,data:{taskId:'demo-unknown',project:'仮想',revision:2,operation:'claim',actorId:dot.id},cursor:null};const a=signedRequest({id:'sub_fixture',secret},event,now),b=signedRequest({id:'sub_fixture',secret},event,now+1000);assert.equal(a.body,b.body);assert.notEqual(a.headers['webhook-signature'],b.headers['webhook-signature']);assert.throws(()=>signedRequest({id:'sub_fixture',secret},{...event,large:'x'.repeat(262144)},now));for(const status of[410,413]){const h=harness(()=>({status}));await h.mock.subscribe(dot,subscription,now);await h.mock.drain([event],async()=>dot,now);await h.mock.drain([event],async()=>dot,now+10000);assert.equal(h.calls.length,2);assert.equal(h.mock.snapshot().deliveries[0].status,'stopped');}});
test('Mock delivery: 切断後はbounded backoff、安定event ID、順不同・再通知のdedup、revoked/expired停止',async()=>{const f=await claimed(),events=(await loadData(f.path)).workflow.events,h=harness(()=>({status:503}));await h.mock.subscribe(dot,subscription,now);await h.mock.drain([...events].reverse(),async()=>dot,now);const first=h.mock.snapshot().deliveries;await h.mock.drain(events,async()=>dot,now+500);assert.deepEqual(h.mock.snapshot().deliveries.map(d=>d.attempts),[1,1]);await h.mock.drain(events,async()=>dot,now+1000);assert.deepEqual(h.mock.snapshot().deliveries.map(d=>d.attempts),[2,2]);assert.equal(h.calls[1].body,h.calls[4].body);await h.mock.drain(events,async()=>dot,now+3000);await h.mock.drain(events,async()=>dot,now+7000);assert.ok(h.mock.snapshot().deliveries.every(d=>d.status==='stopped'&&d.attempts===4));const ok=harness();await ok.mock.subscribe(dot,subscription,now);await ok.mock.drain(events,async()=>dot,now);await ok.mock.drain([...events,...events],async()=>dot,now);assert.equal(ok.calls.length,3);await ok.mock.drain(events,async()=>null,now);assert.equal(ok.mock.snapshot().subscriptions[0].active,false);const expired=harness();await expired.mock.subscribe(dot,{...subscription,ttlMs:1000},now);await expired.mock.drain(events,async()=>dot,now+1001);assert.equal(expired.calls.length,1);});
