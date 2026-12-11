import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {dirname, isAbsolute, join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {createServer} from '../apps/local-hub/server.mjs';
import {loadData,patchTask,writeData} from '../apps/local-hub/storage/store.mjs';
const {HUB_QA_EDGE, HUB_QA_PLAYWRIGHT}=process.env;
test('local task editor recovers from server and connection failures without leaving the task', {
  skip: !(HUB_QA_EDGE && HUB_QA_PLAYWRIGHT),
  timeout: 30_000,
}, async () => {
assert.ok(isAbsolute(HUB_QA_EDGE) && isAbsolute(HUB_QA_PLAYWRIGHT));
const {chromium}=await import(pathToFileURL(HUB_QA_PLAYWRIGHT));
const parent=await realpath(tmpdir());
const dir=await mkdtemp(join(parent,'hub-editor-e2e-'));
const at=new Date().toISOString(), path=join(dir,'tasks.json');
const task={id:'fixture-work',project:'Quality lab',title:'研究の作業を確認する',status:'未確認',nextAction:'Review the original',owner:'Unassigned',deadline:null,updatedAt:at,verifiedAt:null,sourceUrl:null,progressThread:null,progressRef:null,notes:'',completionNote:''};
await writeData(path,{schemaVersion:1,revision:1,seededAt:at,updatedAt:at,sourceNote:'Isolated browser review',sourceThread:null,tasks:[task],history:[]});
const hub=createServer(path); hub.listen(0,'127.0.0.1'); await once(hub,'listening');
const origin='http://127.0.0.1:'+hub.address().port;
let browser;
try {
 browser=await chromium.launch({executablePath:process.env.HUB_QA_EDGE,headless:true,args:['--disable-background-networking','--disable-component-update','--disable-sync']});
 const context=await browser.newContext({serviceWorkers:'block',viewport:{width:390,height:844}});
 await context.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
 // Explicit synthetic editor fixture; the stock viewer must not advertise an editor.
 await context.route('**/project/ui-source.json',async route=>{
   const response=await route.fetch();
   await route.fulfill({response,headers:{...response.headers(),'x-hub-task-edit':'available'}});
 });
 let readAttempts=0;
 await context.route('**/api/tasks?id=fixture-work',async route=>{
   if(route.request().method()==='PATCH'){
     const data=await patchTask(path,task.id,route.request().postDataJSON());
     return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
   }
   if(route.request().method()!=='GET') return route.continue();
   if (!route.request().frame().url().includes('maintenance=1')) return route.continue();
   readAttempts++;
   if(readAttempts===1) return route.fulfill({status:503,contentType:'application/json',body:'{}'});
   if(readAttempts===2) return route.abort('failed');
   return route.continue();
 });
 const page=await context.newPage();page.setDefaultTimeout(6500);
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const detail=origin+'/project/index.html?f=1&view=overview&mode=task&task=fixture-work';
 await page.goto(detail);
 assert.equal(await page.locator('#task-code').textContent(),'fixture-work');
 assert.match(await page.locator('#page-name').textContent(),/研究の作業を確認する/);
 await page.locator('#full-path').waitFor();
 assert.equal(await page.locator('#task-ledger-editor').isVisible(),false);
 assert.doesNotMatch(await page.locator('#task-context').textContent(),/fixture-work/);
 await page.waitForFunction(()=>document.querySelector('#task-recorded-next-value').textContent==='Review the original');
 await page.goto(detail+'&maintenance=1');
 await page.locator('#task-events-toggle').click();
 await page.getByText('この範囲に履歴はありません。').waitFor();
 await page.locator('#task-ledger-editor > summary').click();
 const retry=page.getByRole('button',{name:'再試行',exact:true});
 await retry.waitFor();
 assert.equal(await page.locator('#task-ledger-fields').evaluate(fieldset=>fieldset.disabled),true);
 await retry.focus();
 const failedRead=page.waitForEvent('requestfailed',req=>req.url()===origin+'/api/tasks?id=fixture-work');
 await page.keyboard.press('Enter');
 await failedRead;
 await page.waitForFunction(()=>document.getElementById('task-ledger-retry').getAttribute('aria-disabled')!=='true');
 assert.equal(await retry.evaluate(button=>document.activeElement===button),true);
 assert.equal(await page.locator('#task-ledger-fields').evaluate(fieldset=>fieldset.disabled),true);
 await page.keyboard.press('Enter');
 await page.waitForFunction(()=>document.activeElement?.id==='task-ledger-status');
 await page.locator('#task-ledger-status').selectOption('作業中');
 assert.equal(readAttempts,3); assert.equal(await retry.isVisible(),false);
 await page.locator('#task-ledger-owner').fill('Research operator');
 await page.locator('#task-ledger-next').fill('Record outcomes');
 await page.locator('#task-ledger-reason').fill('Assign the next action');
 const response=page.waitForResponse(r=>r.url()===origin+'/api/tasks?id=fixture-work'&&r.request().method()==='PATCH');
 await page.getByRole('button',{name:'保存',exact:true}).click();
 assert.equal((await response).status(),200);
 await page.getByText('保存しました。',{exact:false}).first().waitFor();
 await page.locator('#task-events-reload').click();
 await page.locator('#task-events-rows').getByText('Assign the next action').waitFor();
 const data=await loadData(path);
 assert.equal(data.tasks[0].owner,'Research operator');assert.equal(data.tasks[0].status,'作業中');assert.equal(data.tasks[0].nextAction,'Record outcomes');assert.equal(data.history.length,1);
 await page.reload();await page.locator('#task-ledger-editor > summary').click();assert.equal(await page.locator('#task-ledger-next').inputValue(),'Record outcomes');
 assert.deepEqual(errors,[]);
} finally {
 if(browser) await browser.close();
 await new Promise(r=>hub.close(r));
 const resolved=await realpath(dir);
 assert.equal(dirname(resolved),parent);
 assert.equal(resolved,dir);
 await rm(resolved,{recursive:true,force:true});
}
});
