// QA専用の最小CDP client。自分で起動する独立headless Chromium以外には接続しない。
import { spawn, execFile } from 'node:child_process';
import { readFile, mkdir, open, appendFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

export async function launchBrowser(executablePath, directory, errors) {
  await mkdir(directory, { recursive: true });
  const profile = join(directory, 'browser-profile-' + randomUUID());
  const log = await open(join(directory, 'browser.log'), 'w');
  const child = spawn(executablePath, ['--headless=new', '--disable-gpu', '--in-process-gpu', '--disable-breakpad', '--disable-extensions', '--disable-component-update', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], {
    windowsHide: true, stdio: ['ignore', log.fd, log.fd], env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory }
  });
  let spawnError; child.on('error', e => { spawnError = e; });
  let logClosed=false;
  let port, browserSocketPath;
  const stop = async () => {
    try {
    if(child.exitCode===null && child.pid){
      if(process.platform==='win32')await promisify(execFile)('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true}).catch(e=>{if(child.exitCode===null)throw e;});
      else child.kill();
      if(child.exitCode===null)await Promise.race([new Promise(r=>child.once('exit',r)),delay(5000)]);
    }
    if(child.pid && child.exitCode===null && child.signalCode===null)throw Error('QA browserの終了を確認できません');
    } finally { if(!logClosed){await log.close();logClosed=true;} }
  };
  async function closeBrowser() {
    const endpoint = `http://127.0.0.1:${port}/json/version`;
    const isClosed = async () => {
      try { await fetch(endpoint, { signal: AbortSignal.timeout(250) }); }
      catch (error) { return error.cause?.code === 'ECONNREFUSED'; }
      return false;
    };
    if (await isClosed()) return;
    const browser = new WebSocket(`ws://127.0.0.1:${port}${browserSocketPath}`);
    await new Promise(resolve => {
      const timer = setTimeout(() => { browser.close(); resolve(); }, 2000);
      const done = () => { clearTimeout(timer); resolve(); };
      browser.addEventListener('open', () => browser.send(JSON.stringify({id:1, method:'Browser.close'})), {once:true});
      browser.addEventListener('close', done, {once:true});
      browser.addEventListener('error', done, {once:true});
    });
    for (let i = 0; i < 40; i++) {
      if (await isClosed()) return;
      await delay(100);
    }
    throw Error(`QA browserの終了を確認できません: ${profile}`);
  }
  try {
  await appendFile(join(directory,'owned-browser-processes.jsonl'),JSON.stringify({pid:child.pid,profile})+'\n');
  for (let i=0; i<200; i++) {
    if (spawnError) throw spawnError;
    // Edge on Windows can hand the isolated profile to a replacement process.
    if (child.exitCode !== null && !(process.platform === 'win32' && child.exitCode === 0)) {
      throw Error(`headless browser終了: ${child.exitCode}`);
    }
    try {
      const [number, path] = (await readFile(join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);
      if (/^[1-9]\d{0,4}$/.test(number) && /^\/devtools\/browser\/[\da-f-]+$/i.test(path)) {
        port = Number(number);
        browserSocketPath = path;
        break;
      }
    } catch { /* The browser creates this file after starting DevTools. */ }
    await delay(50);
  }
  assert.ok(port, '自分のprofileのDevToolsActivePort');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
  const target = targets.find(t => t.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r,j) => { ws.addEventListener('open',r,{once:true}); ws.addEventListener('error',j,{once:true}); });
  let next = 0; const pending = new Map();
  let navigation = 0;
  ws.addEventListener('message', e => {
    const message = JSON.parse(e.data);
    if (message.id) {
      const promise=pending.get(message.id); pending.delete(message.id);
      if (message.error) promise?.reject(Error(message.error.message)); else promise?.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
  });
  ws.addEventListener('close',()=>{for(const p of pending.values())p.reject(Error('QA browser socket closed'));pending.clear();});
  const send = (method,params={}) => new Promise((resolve,reject) => { const id=++next; const timeout=setTimeout(()=>{pending.delete(id);reject(Error(`CDP timeout: ${method}`));},10000);pending.set(id,{resolve:r=>{clearTimeout(timeout);resolve(r);},reject:e=>{clearTimeout(timeout);reject(e);}}); ws.send(JSON.stringify({id,method,params})); });
  await send('Page.enable'); await send('Runtime.enable');
  const evaluate = async (fn,arg) => {
    const result=await send('Runtime.evaluate',{expression:`(${fn.toString()})(${JSON.stringify(arg) || ''})`,awaitPromise:true,returnByValue:true,userGesture:true});
    if(result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const waitFor = async (fn,arg) => { for(let i=0;i<100;i++){if(await evaluate(fn,arg))return;await delay(50);}throw Error(`timeout: ${fn} ${arg}`); };
  return {
    version: (await send('Browser.getVersion')).product,
    evaluate, send, waitFor,
    async addInitScript(fn,arg) { await send('Page.addScriptToEvaluateOnNewDocument',{source:`(${fn.toString()})(${JSON.stringify(arg)})`}); },
    async setViewportSize({width,height}) { await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false}); },
    async goto(url) { const targetUrl=new URL(url);targetUrl.searchParams.set('qa-navigation',String(++navigation));await send('Page.navigate',{url:targetUrl.href});await waitFor(expected=>location.href===expected && document.readyState==='complete' && !!document.querySelector('#main-content h1'),targetUrl.href); },
    async waitForSelector(selector) { await waitFor(s => !!document.querySelector(s),selector); },
    waitForTimeout: delay,
    async screenshot({path}) {
      const {cssContentSize} = await send('Page.getLayoutMetrics');
      const {data} = await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width:cssContentSize.width,height:cssContentSize.height,scale:1}});
      const {writeFile}=await import('node:fs/promises'); await writeFile(path,Buffer.from(data,'base64'));
    },
    async click(selector) {
      const point=await evaluate(s => {const e=document.querySelector(s);if(!e)throw Error(s);e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};},selector);
      await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});
      await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point}); await delay(60);
    },
    async fill(selector,value) { await evaluate(({selector,value}) => { const e=document.querySelector(selector);e.focus();e.value=value;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true})); },{selector,value}); },
    async key(key,shift=false) { const codes={Tab:9,Escape:27,Enter:13,ArrowLeft:37};const params={key,code:key,windowsVirtualKeyCode:codes[key],nativeVirtualKeyCode:codes[key],modifiers:shift?8:0};await send('Input.dispatchKeyEvent',{type:'keyDown',...params,...(key==='Enter'?{text:'\r',unmodifiedText:'\r'}:{})});await send('Input.dispatchKeyEvent',{type:'keyUp',...params});await delay(30); },
    async close() {
      try { await closeBrowser(); }
      finally {
        ws.close();
        if(child.exitCode===null)await Promise.race([new Promise(r=>child.once('exit',r)),delay(1000)]);
        await stop();
      }
    }
  };
  } catch(error) {
    try {
      if (port) await closeBrowser();
      else if (process.platform === 'win32' && child.exitCode === 0) {
        throw new Error(`QA browserの起動先と終了を確認できません: ${profile}`, {cause:error});
      }
    } finally { await stop(); }
    throw error;
  }
}
