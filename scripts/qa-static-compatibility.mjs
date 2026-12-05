// 無停止の静的資産更新を架空データと旧版の隔離コピーで検証する。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from '../apps/local-hub/server.mjs';
import { writeData } from '../apps/local-hub/storage/store.mjs';
import { readabilityFixture } from './readability-fixture.mjs';
import { launchBrowser } from './readability-browser.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const baseline=process.argv[2], browser=process.argv[3];
assert.ok(baseline && isAbsolute(baseline) && browser && isAbsolute(browser),'旧版の隔離コピーとbrowserの絶対pathを指定');
assert.notEqual(resolve(root),resolve(baseline),'旧版は別の架空環境で指定');
const parent=join(tmpdir(),'codex/xpotato-hub');await mkdir(parent,{recursive:true});
const temp=await mkdtemp(join(parent,'static-compat-'));
const output=join(root,'runtime/qa/readability');await mkdir(output,{recursive:true});
const dataPath=join(temp,'synthetic.json');await writeData(dataPath,readabilityFixture());
const dataBefore=await readFile(dataPath,'utf8');
const files=['index.html','app.mjs','style.css'];
const contents=await Promise.all([baseline,root].map(async dir=>Object.fromEntries(await Promise.all(files.map(async f=>[f,await readFile(join(dir,'public',f),'utf8')])))));
const sourceHashes=contents.map(c=>Object.fromEntries(files.map(f=>[f,createHash('sha256').update(c[f]).digest('hex')])));
let combination=0;
const app=createServer(dataPath);
const server=http.createServer((req,res)=>{
  const path=new URL(req.url,'http://127.0.0.1').pathname;
  const index=path==='/'?0:path==='/app.mjs'?1:path==='/style.css'?2:-1;
  if(index>=0){res.writeHead(200,{'Content-Type':['text/html','text/javascript','text/css'][index]+'; charset=utf-8','Cache-Control':'no-store'});res.end(contents[(combination>>index)&1][files[index]]);}
  else app.emit('request',req,res);
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin=`http://127.0.0.1:${server.address().port}`,errors=[],cases=[];
let page, failure;
try {
  page=await launchBrowser(browser,temp,errors);await page.setViewportSize({width:390,height:844});
  for(combination=0;combination<8;combination++){
    await page.goto(origin+'/#focus');
    assert.ok(await page.evaluate(()=>document.querySelectorAll('.task').length>0));
    await page.evaluate(()=>{document.querySelector('#global-search').value='架空';document.querySelector('#quick-search').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
    await page.waitFor(()=>location.hash==='#all'&&document.querySelector('#search')?.value==='架空');
    await page.goto(origin+'/#board');await page.goto(origin+'/#task/owner-0');
    await page.evaluate(()=>document.querySelector('#edit-task').focus());await page.key('Enter');assert.equal(await page.evaluate(()=>document.querySelector('#editor').open),true);
    await page.key('Escape');assert.equal(await page.evaluate(()=>document.querySelector('#editor').open),false);
    assert.deepEqual(errors,[]);
    cases.push({html:(combination&1)?'new':'old',js:(combination&2)?'new':'old',css:(combination&4)?'new':'old',startup:true,legacySearch:true,board:true,task:true,editor:true});
  }
  assert.equal(await readFile(dataPath,'utf8'),dataBefore,'架空原本も閲覧操作では不変');
} catch(e){failure=e.stack;process.exitCode=1;}
finally {
  try{await page?.close();}catch(e){failure=[failure,e.stack].filter(Boolean).join('\n');process.exitCode=1;}
  server.closeAllConnections();await new Promise(r=>server.close(r));
  await writeFile(join(output,'static-compatibility.json'),JSON.stringify({checkedAt:new Date().toISOString(),sourceHashes,cases,errors,failure:failure||null,productionTouched:false},null,2)+'\n');
  if(!failure)await rm(temp,{recursive:true});
}
console.log(JSON.stringify({combinations:cases.length,errors:errors.length,failure:failure||null}));
