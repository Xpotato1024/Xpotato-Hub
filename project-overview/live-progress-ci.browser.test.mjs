import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, isAbsolute, join} from 'node:path';
import test from 'node:test';

import {createServer} from '../apps/local-hub/server.mjs';
import {localProjectId} from '../apps/local-hub/storage/store.mjs';

const {HUB_QA_EDGE:edge,HUB_QA_EXACT_HUB_EXE:hubExe}=process.env;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('packaged CI is default-off; the mounted production UI uses exact isolated fixture CI states at 390px', {
  skip:!(edge&&hubExe), timeout:30_000,
}, async t=>{
  assert.ok(isAbsolute(edge) && isAbsolute(hubExe));
  const parent=await realpath(tmpdir());
  const root=await mkdtemp(join(parent,'hub-owner-detail-freshness-'));
  const profile=join(root,'edge'), ledger=join(root,'fixture.json');
  const at=new Date().toISOString();
  const task=(id,project='Fixture')=>({id,project,title:'Owner task '+id,status:'未確認',owner:'Fixture',
    nextAction:'Read the plan',updatedAt:at,deadline:null,verifiedAt:null,sourceUrl:'https://github.com/fixture/hub/pull/44',
    progressThread:null,progressRef:null,notes:'',completionNote:''});
  const seed=JSON.stringify({schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'',
    sourceThread:null,tasks:[task('fixture-a'),task('fixture-b','Other fixture')],history:[]});
  await writeFile(ledger,seed);
  let hub,browser,ws,mounted;
  let mode='pending', reads=0, releaseOld;
  const oldResponse=new Promise(resolve=>{releaseOld=resolve});
  t.after(releaseOld);
  t.after(async()=>{
    try{if(ws?.readyState===WebSocket.OPEN){
      ws.send(JSON.stringify({id:9999,method:'Browser.close'}));await sleep(240);
    }}catch{}
    ws?.close();browser?.kill();
    if(hub && hub.exitCode===null && hub.signalCode===null){const done=once(hub,'exit');hub.kill();await done;}
    if(mounted?.listening)await new Promise(resolve=>mounted.close(resolve));
    const checked=await realpath(root);
    assert.equal(checked,root);assert.equal(dirname(checked),parent);
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  });
  hub=spawn(hubExe,['--data',ledger,'--port','0'],{windowsHide:true,stdio:['ignore','pipe','ignore'],
    env:{SystemRoot:process.env.SystemRoot,PATH:'',TEMP:root,TMP:root,USERPROFILE:root,HOME:root}});
  const origin=await new Promise((resolve,reject)=>{
    let out='';const deadline=setTimeout(()=>reject(Error('Fixture Hub did not start')),9000);
    hub.once('exit',()=>{clearTimeout(deadline);reject(Error('Fixture Hub exited'));});
    hub.stdout.on('data',chunk=>{out+=chunk;const url=out.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];if(url){clearTimeout(deadline);resolve(url);}});
  });
  const denied=await fetch(origin+'/api/local/progress-ci?id=fixture-a');
  assert.equal(denied.status,404);
  assert.equal((await fetch(origin+'/project/ui-source.json')).headers.get('x-hub-progress-ci-task'),null);
  assert.match(await (await fetch(origin+'/project/ui/live-progress-ci.mjs')).text(),/liveProgressCIHTML/u);
  mounted=createServer(ledger,{reviewHandler(){}, reviewRepo:'fixture/hub',
    reviewIntake:{taskId:'fixture-a'},visibleProjectIds:[localProjectId('Fixture'),localProjectId('Other fixture')],mountedReadOnly:true,
    async readProgressCI(pr){
      assert.ok([44,45].includes(pr));const serial=++reads;
      const state=mode, head=pr===45?'c':serial===5?'b':'a';
      if(serial===5)await oldResponse;
      const observedAt=Date.now()-50;
      return {pr,state,headSha:head.repeat(40),observedAt,expiresAt:observedAt+2000,
        ...(state==='required-pending'&&{progress:{completed:1,total:4}}),
        ...(state==='not-required'&&{progress:{completed:0,total:0}})};
    }});
  mounted.listen(0,'127.0.0.1'); await once(mounted,'listening');
  const trusted='http://127.0.0.1:'+mounted.address().port;
  assert.equal((await fetch(trusted+'/project/ui-source.json')).headers.get('x-hub-progress-ci-task'),'fixture-a');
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
  await rpc('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await rpc('Page.enable');
  await rpc('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{
    const realFetch=window.fetch.bind(window);
    window.ciCompleted=0;window.bufferCI=false;
    window.fetch=async (...args)=>{
      const response=await realFetch(...args);
      if(!String(args[0]).startsWith('/api/local/progress-ci?'))return response;
      const readJSON=response.json.bind(response);
      const buffer=window.bufferCI;
      response.json=async()=>{
        const body=await readJSON();
        if(buffer)await new Promise(resolve=>{window.releaseBufferedCI=resolve;});
        window.ciCompleted++;return body;
      };
      return response;
    };
  })()`});
  await rpc('Page.navigate',{url:trusted+'/project/index.html?f=1&view=history'});
  const visibleState=code=>wait('document.querySelector("[data-ci-state]")?.dataset.ciState==='+JSON.stringify(code), 'CI display: '+code);
  await visibleState('idle');
  assert.equal(reads,0);
  const click=()=>value(`(()=>{
    const button=document.querySelector('button[data-progress-ci]');
    button.focus();button.click();return true;
  })()`);
  const refreshFocused=()=>value('document.activeElement===document.querySelector("button[data-progress-ci]")');
  for (const state of ['pending','required-pending','skipped','unavailable']){
    mode=state;
    await click();await visibleState(state);
    assert.equal(await refreshFocused(),true);
    assert.equal(await value('document.documentElement.scrollWidth<=390 && !!document.querySelector(".live-ci-state svg") && !!document.querySelector(".live-ci-time").dateTime'),true);
    assert.equal(await value('document.querySelector("button[data-progress-ci]").getBoundingClientRect().width>=44'),true);
    assert.equal(await value('document.querySelector(".live-ci-count")?.textContent'),state==='required-pending'?'1/4':undefined);
  }
  assert.equal(reads,4);
  const checked=await value('document.querySelector(".live-ci-time").dateTime');
  await visibleState('stale');
  assert.equal(await refreshFocused(),true);
  assert.equal(await value('document.querySelector(".live-ci-time").dateTime'),checked);
  assert.equal(reads,4);

  const switchProject=project=>value(`(()=>{
    const select=document.querySelector('#project');
    select.value=${JSON.stringify(project)};
    select.dispatchEvent(new Event('change'));
    return select.value;
  })()`);
  mode='passed';
  await click();await visibleState('refreshing');
  assert.equal(await refreshFocused(),true);
  assert.equal(await value('document.activeElement.getAttribute("aria-disabled")'),"true");
  await click(); // An aria-disabled button retains focus but must not issue a duplicate read.
  for(let i=0;i<40 && reads<5;i++)await sleep(30);
  assert.equal(reads,5);
  const other=localProjectId('Other fixture');
  assert.equal(await switchProject(other),other);
  await wait("!document.querySelector('button[data-progress-ci]') && !document.querySelector('.live-ci-time')",'Previous project still displays CI');
  assert.equal(await switchProject('*'),'*');
  await visibleState('idle');
  mode='skipped';
  await click();await visibleState('skipped');
  assert.equal(reads,6);
  releaseOld();
  await wait('window.ciCompleted===6','Old server response did not reach browser');
  await visibleState('skipped');
  assert.equal(reads,6);
  for(const state of ['not-required','cancelled']){
    mode=state;
    await click();await visibleState(state);
    assert.equal(await value('document.querySelector(".live-ci-count")===null'),true);
  }
  assert.equal(reads,8);

  // Same selected task/project, but the authoritative PR URL changes.
  const rebind=async pr=>{
    const changed=JSON.parse(seed);
    changed.tasks[0].sourceUrl='https://github.com/fixture/hub/pull/'+pr;
    await writeFile(ledger,JSON.stringify(changed));
    await value('document.dispatchEvent(new Event("visibilitychange"));true');
    await visibleState('idle');
    assert.equal(await value('document.querySelector(".live-ci-time")===null && !document.querySelector(".live-ci-row small")'),true);
  };
  assert.match(await value('document.querySelector(".live-ci-row small").textContent'),/44/u);
  await rebind(45); // Clears the previous displayed PR and timestamp immediately on the catalog update.
  mode='pending';
  await click();await visibleState('pending');
  assert.equal(await value('document.querySelector(".live-ci-row small").textContent'), 'PR #45');
  assert.equal(reads,9);
  await rebind(44);
  mode='passed';
  await value('window.bufferCI=true; true');
  await click();await visibleState('refreshing');
  await wait('typeof window.releaseBufferedCI==="function"','Old PR response was not buffered after delivering it from real route');
  assert.equal(reads,10);
  await rebind(45);
  await value('window.bufferCI=false; true');
  mode='required-pending';
  await click();await visibleState('required-pending');
  assert.equal(await value('document.querySelector(".live-ci-row small").textContent'), 'PR #45');
  assert.equal(reads,11);
  await value('window.releaseBufferedCI();true');
  await wait('window.ciCompleted===11','Buffered old PR was not delivered to the browser');
  await visibleState('required-pending');
  assert.equal(await value('document.querySelector(".live-ci-row small").textContent'), 'PR #45');
  assert.equal(await value('document.documentElement.scrollWidth'),390);
  assert.equal(reads,11);
  await writeFile(ledger,seed);

  // Keep live CI configured while opening the existing owner task detail.
  // Only the task detail response is synthetic; retain the actual CI adapter.
  await rpc('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{
    const native=window.fetch.bind(window);
    window.fixtureTerminalKind='matched';
    window.fetch=(input,options)=>{
      const url=new URL(typeof input==='string'?input:input.url??String(input),location.href);
      if(url.pathname==='/api/tasks' && url.searchParams.get('id')==='fixture-a' && (!options?.method || options.method==='GET')){
        return Promise.resolve(new Response(JSON.stringify({revision:1,task:${JSON.stringify(task('fixture-a'))},
          latestRun:{state:'verification',registeredResult:'success',registeredResultKind:window.fixtureTerminalKind}}),
          {status:200,headers:{'X-Hub-Local-Management':'available','Content-Type':'application/json'}}));
      }
      return native(input,options);
    };
  })()`});
  await rpc('Page.navigate',{url:trusted+'/project/index.html?f=1&view=overview&mode=task&task=fixture-a'});
  await wait('document.querySelector("#task-latest-run-result")?.textContent==="対象の版と一致"', 'Terminal result stays independent of CI');
  assert.equal(reads,11);
  await value('window.fixtureTerminalKind="foreign"; document.dispatchEvent(new Event("visibilitychange"));true');
  await wait('document.querySelector("#task-latest-run")?.hidden===true','Unknown terminal evidence is not accepted');
  assert.equal(reads,11);
  assert.equal(await readFile(ledger,'utf8'),seed);
});
