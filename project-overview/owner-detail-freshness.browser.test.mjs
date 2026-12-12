import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, isAbsolute, join} from 'node:path';
import test from 'node:test';

const {HUB_QA_EDGE:edge,HUB_QA_EXACT_HUB_EXE:hubExe}=process.env;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('packaged owner detail clears stale execution without abandoning its catalog', {
  skip:!(edge&&hubExe), timeout:30_000,
}, async t=>{
  assert.ok(isAbsolute(edge) && isAbsolute(hubExe));
  const parent=await realpath(tmpdir());
  const root=await mkdtemp(join(parent,'hub-owner-detail-freshness-'));
  const profile=join(root,'edge'), ledger=join(root,'fixture.json');
  const at=new Date().toISOString();
  const task=id=>({id,project:'Fixture',title:'Owner task '+id,status:'未確認',owner:'Fixture',
    nextAction:'Read the plan',updatedAt:at,deadline:null,verifiedAt:null,sourceUrl:null,
    progressThread:null,progressRef:null,notes:'',completionNote:''});
  const seed=JSON.stringify({schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'',
    sourceThread:null,tasks:[task('fixture-a'),task('fixture-b')],history:[]});
  await writeFile(ledger,seed);
  let hub,browser,ws;
  t.after(async()=>{
    try{if(ws?.readyState===WebSocket.OPEN){
      ws.send(JSON.stringify({id:9999,method:'Browser.close'}));await sleep(240);
    }}catch{}
    ws?.close();browser?.kill();
    if(hub && hub.exitCode===null && hub.signalCode===null){const done=once(hub,'exit');hub.kill();await done;}
    const checked=await realpath(root);
    assert.equal(checked,root);assert.equal(dirname(checked),parent);
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  });
  hub=spawn(hubExe,['--data',ledger,'--port','0'],{windowsHide:true,stdio:['ignore','pipe','ignore']});
  const origin=await new Promise((resolve,reject)=>{
    let out='';const deadline=setTimeout(()=>reject(Error('Fixture Hub did not start')),5000);
    hub.once('exit',()=>{clearTimeout(deadline);reject(Error('Fixture Hub exited'));});
    hub.stdout.on('data',chunk=>{out+=chunk;const url=out.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];if(url){clearTimeout(deadline);resolve(url);}});
  });
  browser=spawn(edge,['--headless=new','--remote-debugging-port=0','--disable-background-networking',
    '--disable-sync','--disable-component-update','--no-first-run','--user-data-dir='+profile,'about:blank'],
    {windowsHide:true,stdio:'ignore'});
  let debug;
  for(let i=0;i<75&&!debug;i++){await sleep(80);try{debug=(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0];}catch{}}
  assert.ok(debug);
  const tab=(await(await fetch('http://127.0.0.1:'+debug+'/json/list')).json()).find(item=>item.type==='page');
  assert.ok(tab);ws=new WebSocket(tab.webSocketDebuggerUrl);await once(ws,'open');let serial=0;
  const rpc=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++serial;
    const handler=event=>{const msg=JSON.parse(event.data);if(msg.id!==id)return;clearTimeout(timer);
      ws.removeEventListener('message',handler);if(msg.error||msg.result?.exceptionDetails)
        reject(Error(method+': '+JSON.stringify(msg.error??msg.result.exceptionDetails)));
      else resolve(msg.result);};
    const timer=setTimeout(()=>{ws.removeEventListener('message',handler);reject(Error('CDP timeout: '+method));},3500);
    ws.addEventListener('message',handler);ws.send(JSON.stringify({id,method,params}));
  });
  const value=async expression=>(await rpc('Runtime.evaluate',{expression,returnByValue:true})).result.value;
  const wait=async(expression,label)=>{for(let i=0;i<60;i++){if(await value(expression).catch(()=>false))return;await sleep(45);}
    throw Error(label+' '+JSON.stringify(await value('({url:location.pathname,fixture:window.fixture?.seq,title:document.querySelector("#page-name")?.textContent, text:document.querySelector("#source-status")?.textContent,scripts:document.querySelectorAll("script").length})').catch(()=>null)));};
  const detail=id=>origin+'/project/index.html?f=1&view=overview&mode=task&task='+id;
  await rpc('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await rpc('Page.enable');
  await rpc('Page.addScriptToEvaluateOnNewDocument',{runImmediately:true,source:`(()=>{
    const native=window.fetch.bind(window);
    window.fixture={seq:0,reads:{},catalogDown:false};
    window.fetch=(input, options)=>{
      const url=new URL(typeof input==='string'?input:input.url??String(input),location.href);
      if(url.pathname==='/project/ui-source.json' && window.fixture.catalogDown)
        return Promise.resolve(new Response('{}',{status:503}));
      if(url.pathname==='/api/tasks' && url.searchParams.has('id') && (!options?.method || options.method==='GET')){
        const id=url.searchParams.get('id');const key=++window.fixture.seq;
        // Deliberately emulate a response already buffered when the client aborts.
        return new Promise((resolve,reject)=>{window.fixture.reads[key]={id,resolve,reject,signal:options?.signal};});
      }
      return native(input,options);
    };
  })()`});
  await rpc('Page.navigate',{url:detail('fixture-a')});
  const nextRead=async after=>{
    await wait('window.fixture?.seq>'+after,'A fresh exact-detail request was not issued');
    return value('window.fixture.seq');
  };
  const tick=()=>value('document.dispatchEvent(new Event("visibilitychange")); true');
  const pending=(key,id)=>value('window.fixture.reads['+key+']?.id==='+JSON.stringify(id));
  const respond=(key,id,machine,run={state:'running'},status='fresh')=>value(`(()=>{
    const headers={"X-Hub-Local-Management":"available","Content-Type":"application/json"};
    const task={id:${JSON.stringify(id)},status:"未確認",owner:"Fixture",nextAction:"Read the plan"};
    window.fixture.reads[${key}].resolve(new Response(JSON.stringify({revision:1,task,
      latestRun:${JSON.stringify(run)},...(${JSON.stringify(machine)} ? {
      fixedGitObservation:{registeredMachine:${JSON.stringify(machine)},serverObservedAtMs:Date.now()-25,status:${JSON.stringify(status)}}} : {})}),{status:200,headers}));return true;
  })()`);
  const failure=(key,mode)=>value(`(()=>{const r=window.fixture.reads[${key}];
    if(${JSON.stringify(mode)}==="network")r.reject(new Error("fixture offline"));
    else r.resolve(new Response(${JSON.stringify(mode)}==="invalid"?"not-json":"{}",
      {status:${JSON.stringify(mode)}==="invalid"?200:503,headers:{"X-Hub-Local-Management":"available"}}));return true;
  })()`);
  const shown=machine=>wait('document.querySelector("#task-fixed-git-receipt")?.hidden===false && document.querySelector("#task-fixed-git-machine").textContent==='+JSON.stringify(machine+' · AIワーカー未観測'),'Verified fixture receipt not shown');
  const hidden=()=>wait('document.querySelector("#task-fixed-git-receipt")?.hidden===true && document.querySelector("#task-latest-run")?.hidden===true','Stale detail remains visible');
  let key=await nextRead(0);
  assert.equal(await pending(key,'fixture-a'),true);
  await value(`(()=>{
    const headers={"X-Hub-Local-Management":"available","X-Hub-Task-Planning":"planned","Content-Type":"application/json"};
    const task={id:"fixture-a",status:"未確認",owner:"Fixture",nextAction:"Read the plan"};
    window.fixture.reads[${key}].resolve(new Response(JSON.stringify({revision:1,task}),{status:200,headers}));
    document.body.style.minHeight="1600px";window.scrollTo(0,300);return true;
  })()`);
  const stage=label=>wait('document.querySelector("#task-latest-run-state")?.textContent==='+JSON.stringify(label),
    'Owner planning or assignment state not shown');
  await stage('実行計画あり');const scroll=await value('window.scrollY');assert.ok(scroll>0);
  await tick();key=await nextRead(key);
  await respond(key,'fixture-a',null,{state:'claimed'});await stage('割り当て済み');
  await tick();key=await nextRead(key);
  await respond(key,'fixture-a',null,{state:'running'});await stage('進捗報告あり');
  assert.equal(await value('document.querySelector("#task-fixed-git-receipt")?.hidden'),true);
  assert.equal(await value('window.scrollY'),scroll);
  assert.match(await value('document.querySelector("#page-name").textContent'),/fixture-a/);
  await tick();key=await nextRead(key);
  await respond(key,'fixture-a','Initial');await shown('Initial');
  await tick();key=await nextRead(key);
  await respond(key,'fixture-a','Initial',{state:'running'},'stale');await shown('Initial');
  await wait('document.querySelector("#task-fixed-git-receipt")?.dataset.observationStatus==="stale" && document.querySelector("#task-fixed-git-received").textContent.includes("更新なし")','Stale observation was rendered as current');
  await tick();key=await nextRead(key);
  await respond(key,'fixture-a','Unknown',{state:'running'},'active');
  await wait('document.querySelector("#task-fixed-git-receipt")?.hidden===true','Unknown observation status was accepted');
  for(const [status,kind,text] of [
    ['success','matched','対象の版と一致'],
    ['failed','mismatch','対象の版と不一致'],
    ['failed','dirty','未確定の変更あり'],
    ['failed','error','事前確認を実行できず'],
    ['failed',null,'Runnerの事前確認に失敗'],
  ]) {
    await tick();key=await nextRead(key);
    const run={state:status==='success'?'verification':'failed',registeredResult:status,
      ...(kind ? {registeredResultKind:kind} : {})};
    await respond(key,'fixture-a','Fixture',run);
    await wait('document.querySelector("#task-latest-run-result")?.textContent==='+JSON.stringify(text),
      'Typed terminal outcome was not rendered');
  }
  for (const mode of ['unavailable','invalid','network']){
    await tick();key=await nextRead(key);
    await failure(key,mode);await hidden();
    assert.match(await value('document.querySelector("#page-name").textContent'),/fixture-a/);
    assert.equal(await value('document.querySelector("#full-path")!==null && document.documentElement.scrollWidth<=390'),true);
    await tick();key=await nextRead(key);
    await respond(key,'fixture-a','Restored');await shown('Restored');
  }
  for (const run of [{state:'not-a-known-state'}, {state:['running']},
    {state:'verification',registeredResult:['success']}, {state:'failed',registeredResult:'failed',registeredResultKind:'matched'}, {state:'failed',registeredResult:'failed',registeredResultKind:['error']}]) {
    await tick();key=await nextRead(key);
    await respond(key,'fixture-a','Invalid-Run',run);await hidden();
    assert.match(await value('document.querySelector("#page-name").textContent'),/fixture-a/);
    assert.equal(await value('document.querySelector("#task-recorded-next")?.hidden===false'),true);
    await tick();key=await nextRead(key);
    await respond(key,'fixture-a','Restored');await shown('Restored');
  }
  await tick();const sameOld=await nextRead(key);
  await value('window.fixture.catalogDown=true;document.dispatchEvent(new Event("visibilitychange"));true');
  await wait('document.querySelector("#source-stale")?.textContent.length>0','Catalog did not enter transient state');
  assert.equal(await value('window.fixture.reads['+sameOld+'].signal.aborted'),true);
  await hidden();
  await value('window.fixture.catalogDown=false;document.dispatchEvent(new Event("visibilitychange"));true');
  const sameFresh=await nextRead(sameOld);await respond(sameFresh,'fixture-a','New-Same-Task');await shown('New-Same-Task');
  await respond(sameOld,'fixture-a','Old-Same-Task');
  await sleep(110);await shown('New-Same-Task');
  await tick();const otherOld=await nextRead(sameFresh);
  await value('history.pushState({},"",'+JSON.stringify(detail('fixture-b'))+');window.dispatchEvent(new PopStateEvent("popstate"));true');
  const otherFresh=await nextRead(otherOld);assert.equal(await pending(otherFresh,'fixture-b'),true);
  await respond(otherFresh,'fixture-b','New-Task');await shown('New-Task');
  await respond(otherOld,'fixture-a','Old-Task');
  await sleep(110);await shown('New-Task');
  assert.match(await value('document.querySelector("#page-name").textContent'),/fixture-b/);
  assert.equal(await readFile(ledger,'utf8'),seed);
});
