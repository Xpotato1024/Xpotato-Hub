import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../apps/local-hub/server.mjs';
import { writeData } from '../apps/local-hub/storage/store.mjs';
import { seed } from '../test/fixture.mjs';
import { launchBrowser } from '../scripts/readability-browser.mjs';

const edge=process.env.HUB_QA_EDGE;
test('390px filter collapses a long group without losing its checked draft or moving the header', {
  skip:!edge, timeout:20000,
},async t=>{
  const root=await mkdtemp(join(tmpdir(),'hub-mobile-filter-'));
  const profiles=join(root,'devices.json');
  await writeFile(profiles,JSON.stringify({version:1,devices:Array.from({length:13},
    (_,i)=>({id:'fixture-endpoint-'+String(i).padStart(2,'0'),kind:'desktop'}))}));
  const server=createServer(join(root,'unused.json'),{deviceProfilesPath:profiles});
  let page;
  t.after(async()=>{
    await page?.close();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  await once(server.listen(0,'127.0.0.1'),'listening');
  const errors=[];
  page=await launchBrowser(edge,root,errors);
  await page.send('Emulation.setDeviceMetricsOverride',{width:390,height:780,deviceScaleFactor:1,mobile:true});
  await page.send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/management'});
  await page.waitFor(()=>document.querySelectorAll('.management-card').length===13);
  await page.click('#filter-toggle');
  const summary='#hub-filter-label-endpoint';
  const first='input[data-filter-field=endpoint][value=fixture-endpoint-00]';
  const all='input[data-filter-field=endpoint][value=""]';
  assert.ok(await page.evaluate(summary=>!document.querySelector(summary).parentElement.open,summary));
  await page.evaluate(first=>document.querySelector(first).focus(),first);
  assert.notEqual(await page.evaluate(first=>document.activeElement.matches(first),first),true);
  assert.equal(await page.evaluate(()=>[...document.querySelectorAll('#filter-fields p')]
    .some(row=>row.textContent.trim()==='すべて'||row.textContent.startsWith('適用中の条件'))),false);
  await page.click(summary);
  assert.ok(await page.evaluate(all=>document.querySelector(all).checked,all));
  await page.click(first);
  await page.click(summary);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'hub-filter-label-endpoint');
  await page.click(summary);
  assert.ok(await page.evaluate(first=>document.querySelector(first).checked,first));
  assert.equal(await page.evaluate(all=>document.querySelector(all).checked,all),false);
  const frame=await page.evaluate(()=>{
    const dialog=document.querySelector('#project-filter'),fields=document.querySelector('#filter-fields');
    const header=dialog.querySelector('.hub-dialog-heading'),actions=dialog.querySelector('.hub-filter-actions');
    const offsets=()=>[header.getBoundingClientRect().top,actions.getBoundingClientRect().bottom];
    const before=offsets();fields.scrollTop=fields.scrollHeight;
    return {before,after:offsets(),scroll:fields.scrollTop,overflow:dialog.scrollWidth-dialog.clientWidth,width:innerWidth};
  });
  assert.deepEqual(frame.after,frame.before);
  assert.ok(frame.scroll>0);
  assert.equal(frame.overflow,0);
  assert.equal(frame.width,390);
  await page.key('Escape');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'filter-toggle');
  assert.equal(await page.evaluate(()=>location.hash),'');
  await page.click('#filter-toggle');
  assert.equal(await page.evaluate(first=>document.querySelector(first).checked,first),false);
  assert.deepEqual(errors,[]);
});

test('a selected removed endpoint remains visible and survives other changes until explicitly removed', {
  skip:!edge, timeout:20000,
},async t=>{
  const root=await mkdtemp(join(tmpdir(),'hub-retired-filter-'));
  const profiles=join(root,'devices.json');
  await writeFile(profiles,JSON.stringify({version:1,devices:[{id:'fixture-current',kind:'desktop'}]}));
  const server=createServer(join(root,'unused.json'),{deviceProfilesPath:profiles});
  let page;
  t.after(async()=>{
    await page?.close();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  await once(server.listen(0,'127.0.0.1'),'listening');
  const errors=[];
  page=await launchBrowser(edge,root,errors);
  await page.send('Emulation.setDeviceMetricsOverride',{width:390,height:780,deviceScaleFactor:1,mobile:true});
  await page.send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/management#f=1&endpoint=fixture-retired'});
  await page.waitFor(()=>document.querySelector('#management-status').textContent.includes('0') && !document.querySelector('#filter-toggle').disabled);
  await page.click('#filter-toggle');
  const retired='input[data-filter-field=endpoint][value=fixture-retired]';
  const current='input[data-filter-field=endpoint][value=fixture-current]';
  assert.equal(await page.evaluate(s=>document.querySelector(s)?.checked,retired),true);
  assert.equal(await page.evaluate(s=>document.querySelector(s)?.closest('details')?.open,retired),true);
  await page.click(current);
  await page.click('#filter-apply');
  assert.deepEqual(await page.evaluate(()=>new URLSearchParams(location.hash.slice(1)).getAll('endpoint')),
    ['fixture-current','fixture-retired']);
  await page.click('#filter-toggle');
  assert.equal(await page.evaluate(s=>document.querySelector(s)?.checked,retired),true);
  await page.click(retired);
  await page.click('#filter-apply');
  assert.deepEqual(await page.evaluate(()=>new URLSearchParams(location.hash.slice(1)).getAll('endpoint')),
    ['fixture-current']);
  assert.deepEqual(errors,[]);
});
test('project bookmark preserves unavailable selection through an unrelated choice', {
  skip:!edge, timeout:20000,
},async t=>{
  const root=await mkdtemp(join(tmpdir(),'hub-retired-project-'));
  const ledger=join(root,'tasks.json');
  await writeData(ledger,structuredClone(seed));
  const server=createServer(ledger);
  let page;
  t.after(async()=>{
    await page?.close();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  await once(server.listen(0,'127.0.0.1'),'listening');
  const errors=[];
  page=await launchBrowser(edge,root,errors);
  await page.send('Emulation.setDeviceMetricsOverride',{width:390,height:780,deviceScaleFactor:1,mobile:true});
  await page.send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/project/?f=1&project=fixture-retired'});
  await page.waitFor(()=>document.querySelector('#filter-toggle')?.getAttribute('aria-label')?.includes('1'));
  await page.click('#filter-toggle');
  const retired='input[data-filter-field=project][value=fixture-retired]';
  assert.equal(await page.evaluate(s=>document.querySelector(s)?.checked,retired),true);
  const current=await page.evaluate(()=>[...document.querySelectorAll('input[data-filter-field=project]')]
    .find(e=>e.value && e.value!=='fixture-retired')?.value);
  assert.ok(current);
  await page.evaluate(value=>document.querySelector(`input[data-filter-field=project][value="${CSS.escape(value)}"]`).click(),current);
  await page.click('#filter-apply');
  assert.deepEqual(await page.evaluate(()=>new URLSearchParams(location.search).getAll('project')),[current,'fixture-retired']);
  assert.deepEqual(errors,[]);
});
