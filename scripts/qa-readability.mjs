import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from '../apps/local-hub/server.mjs';
import { writeData, loadData } from '../apps/local-hub/storage/store.mjs';
import { readabilityFixture, fixtureClock } from './readability-fixture.mjs';
import { launchBrowser } from './readability-browser.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map(a => { const i = a.indexOf('='); return [a.slice(2, i), a.slice(i + 1)]; }));
const phase = args.phase || 'after';
assert.ok(['before', 'after'].includes(phase));
const temp = resolve(tmpdir(), 'codex/xpotato-hub/readability-20261008');
const output = resolve(root, 'runtime/qa/readability');
const executablePath = args.browser || process.env.HUB_QA_BROWSER;
assert.ok(executablePath && isAbsolute(executablePath), '独立headless browserの絶対pathを --browser= で指定');
await mkdir(join(temp, phase), { recursive: true });
await mkdir(join(output, phase), { recursive: true });
process.env.TEMP = process.env.TMP = process.env.TMPDIR = join(temp, phase);
const dataPath = join(temp, phase, 'synthetic-tasks.json');
const fixture = readabilityFixture();
await writeData(dataPath, fixture);
const fixtureSha256 = createHash('sha256').update(JSON.stringify(fixture)).digest('hex');
const app = createServer(dataPath);
let readOnly = false, failRead = false;
const server = http.createServer((req, res) => {
  // QAだけの入口。実Tailnetや既存serverには接続しない。
  if (readOnly) {
    res.setHeader('X-Task-Desk-Access', 'read-only');
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"error":"架空の閲覧専用入口"}'); return; }
  }
  if(failRead && req.url === '/api/tasks' && req.method === 'GET') { res.writeHead(503, { 'Content-Type':'application/json' }); res.end('{"error":"架空の通信失敗"}'); return; }
  app.emit('request', req, res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const errors = [];
let page;
try { page = await launchBrowser(executablePath, join(temp, phase), errors); }
catch (e) { server.closeAllConnections(); await new Promise(r=>server.close(r)); throw e; }
// 全測定で同じ日時を使い、鮮度・期限・leaseの表示を固定する。
const widths = [[1280,900],[1440,900],[390,844],[360,800],[320,780],[768,900]];
const screens = { focus: '#focus', projects: '#projects', project: '#project/' + encodeURIComponent('架空の計画'), all: '#all', board: '#board', task: '#task/owner-0', long: '#task/long-text' };
const staticSelectors = '.page-description, #action-heading, .date-rail > p, .preview-label, .sync-line > span:first-child, footer, .detail-facts > p, .waiting-note, .static-note';
async function measure() {
  return page.evaluate(({ staticSelectors }) => {
    const visible = e => e.checkVisibility() && !e.classList.contains('sr-only') && e.getBoundingClientRect().width > 0;
    const rows = [...document.querySelectorAll('.task, .project-row, .execution-card')].filter(visible);
    const controls = [...document.querySelectorAll('button, input:not([type=checkbox]), select, textarea, summary, .main-nav a, .brand, .execution-action, .confirm-check, .filter-toggles label, .execution-form-fields label:has(input[type=checkbox])')].filter(visible);
    const unlabeled = [...document.querySelectorAll('input,select,textarea')].filter(visible).filter(e => !e.labels?.length && !e.getAttribute('aria-label') && !e.getAttribute('aria-labelledby'));
    const notes = [...document.querySelectorAll(staticSelectors)].filter(visible).filter(e => !e.closest('.read-only-help') && (!e.matches('.waiting-note') || ['待ち理由なし','実行履歴は未登録。業務状態から推測しません。'].includes(e.textContent)));
    const rects = controls.map(e => ({ selector: e.id ? '#' + e.id : e.tagName.toLowerCase() + '.' + e.className.toString().replaceAll(' ', '.'), width: e.getBoundingClientRect().width, height: e.getBoundingClientRect().height }));
    const font = e => parseFloat(getComputedStyle(e).fontSize);
    const inlineLinks=[...document.querySelectorAll('a[href]:not(.brand):not(.main-nav a):not(.execution-action)')].filter(visible).filter(e=>e.getBoundingClientRect().top>=0);
    return { firstTaskTop: rows.length ? Math.round(rows[0].getBoundingClientRect().top + scrollY) : null,
      fullyVisibleRows: rows.filter(e => { const r=e.getBoundingClientRect(); return r.top >= document.querySelector('.app-header').getBoundingClientRect().bottom && r.bottom <= innerHeight; }).length,
      staticVisibleCharacters: notes.reduce((n,e) => n + Array.from(e.innerText.replace(/\s/g,'')).length, 0),
      staticNotes: notes.map(e => ({ selector: e.id ? '#' + e.id : e.tagName.toLowerCase() + '.' + e.className, characters: Array.from(e.innerText.replace(/\s/g,'')).length })),
      horizontalOverflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      unlabeled: unlabeled.map(e => e.id || e.name),
      primaryTargetMin: rects.length ? Math.min(...rects.map(r => Math.min(r.width,r.height))) : null,
      smallTargets: rects.filter(r => r.width < 44 || r.height < 44),
      inlineLinks: inlineLinks.map(e=>({text:e.textContent,width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height})),
      bodyFont: font(document.body), actionFont: document.querySelector('.next-action') ? font(document.querySelector('.next-action')) : null };
  }, { staticSelectors });
}
const report = { phase, fixtureSha256, clock: fixtureClock, browser: page.version,
  measurement: { staticSelectors, definition: '閉じたdetailsを除くrender済み説明文字を画面全体で数える。空白・タスク本文・データ値・状態label・必須警告・実際の待ち理由は除外。スクロール下の説明も含む。',
    rows: '.task, .project-row, .execution-card の完全表示。先頭位置はdocument座標。inline linkとcheckbox本体は主要target測定から除外し、checkbox labelの領域を測る。' }, screens: [], checks: [], errors };
try {
  await page.send('Emulation.setTimezoneOverride',{timezoneId:'Asia/Tokyo'});
  await page.addInitScript(({ clock }) => { const Original = Date; const at = Original.parse(clock); window.Date = class extends Original { constructor(...values) { super(...(values.length ? values : [at])); } static now() { return at; } }; }, { clock: fixtureClock });
  report.sourceSnapshot = Object.fromEntries(await Promise.all(['public/index.html','public/app.mjs','public/style.css','public/model.mjs','scripts/qa-readability.mjs','scripts/readability-browser.mjs','scripts/readability-fixture.mjs'].map(async path=>[path,createHash('sha256').update(await readFile(join(root,path))).digest('hex')])));
  assert.notEqual(args['checks-only'],'true','過去screen再利用は禁止。毎回同じsnapshotで全画面を測定してください');
  for (const [width,height] of widths) {
    await page.setViewportSize({width,height});
    for (const [name,hash] of Object.entries(screens)) {
      await page.goto(origin + '/' + hash); await page.waitForSelector('#main-content h1'); await page.waitForTimeout(80);
      const metrics = await measure(); const screenshot = `${phase}/${name}-${width}.png`;
      await page.screenshot({ path: join(output, screenshot), fullPage: true });
      report.screens.push({ name,width,height,...metrics,screenshot });
    }
  }
  if (phase === 'after') await interactions();
  assert.deepEqual(errors, [], 'browser JavaScript errors');
} catch (e) { report.failure = e.stack; process.exitCode = 1; }
finally {
  try { await page.close();report.browserClosed=true; } catch(e) { report.cleanupFailure=e.message;process.exitCode=1; }
  server.closeAllConnections(); await new Promise(r => server.close(r));report.serverClosed=true;
  await writeFile(join(output, `${phase}.json`), JSON.stringify(report,null,2)+'\n');
}
console.log(JSON.stringify({ phase, screens: report.screens.length, checks: report.checks.length, failure: report.failure || null }));

async function interactions() {
  const check = async (name, fn) => { await fn(); report.checks.push({name,pass:true}); };
  const validate = m => { assert.equal(m.horizontalOverflow,0,'横overflow');assert.deepEqual(m.unlabeled,[],'未ラベル');assert.deepEqual(m.smallTargets,[],'44px主要target'); };
  const fill = async (form,values) => { for(const [name,value] of Object.entries(values)) await page.fill(`${form} [name=${name}]`,value); };
  const current = async hash => page.waitFor(h => location.hash===h,hash);
  await check('42画面・6幅: overflow/label/44px/本文16px', async()=>{
    for(const m of report.screens) { validate(m);assert.equal(m.bodyFont,16);if(m.actionFont)assert.equal(m.actionFont,16); }
  });
  report.textScale = [];
  for(const width of [1280,320]) {
    await page.setViewportSize({width,height:900});
    for(const [name,hash] of Object.entries(screens)) {
      await page.goto(origin+'/'+hash);
      await page.evaluate(()=>{const values=[...document.querySelectorAll('body, body *')].map(e=>[e,parseFloat(getComputedStyle(e).fontSize)]);for(const [e,size]of values)e.style.fontSize=`${size*2}px`;});
      const m = await measure();const screenshot=`after/text200-${name}-${width}.png`;await page.screenshot({path:join(output,screenshot)});
      report.textScale.push({name,width,scale:2,...m,screenshot});
      if(m.horizontalOverflow)report.overflowElements=await page.evaluate(()=>[...document.querySelectorAll('body *')].filter(e=>e.checkVisibility()&&(e.getBoundingClientRect().right>innerWidth || e.scrollWidth>e.clientWidth+1)).map(e=>({tag:e.tagName,class:e.className,width:e.getBoundingClientRect().width,scrollWidth:e.scrollWidth,clientWidth:e.clientWidth,text:e.textContent.slice(0,80)})));
      validate(m);
    }
  }
  report.checks.push({name:'200%テキスト拡大: 7画面×1280/320幅',pass:true});
  await page.setViewportSize({width:390,height:844});
  await page.goto(origin+'/#all');
  await check('検索・絞込・空結果・reset',async()=>{
    await page.fill('#search','存在しない架空の検索語');await page.waitForSelector('.empty');
    assert.match(await page.evaluate(()=>document.querySelector('#result-count').textContent),/表示 0/);
    await page.click('#reset');await page.fill('#status','本人待ち');
    assert.equal(await page.evaluate(()=>document.querySelectorAll('.task').length),9);
    await page.click('#reset');
  });
  await check('hash戻る・条件・scroll・focus復帰',async()=>{
    await page.fill('#search','架空');await page.fill('#status','本人待ち');
    await page.evaluate(()=>{scrollTo(0,380);document.querySelector('#open-owner-3').focus({preventScroll:true});});
    const beforeY=await page.evaluate(()=>scrollY);await page.key('Enter');await current('#task/owner-3');
    await page.click('#back');await current('#all');await page.waitForTimeout(100);
    assert.equal(await page.evaluate(()=>document.querySelector('#search').value),'架空');
    assert.equal(await page.evaluate(()=>document.querySelector('#status').value),'本人待ち');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'open-owner-3');
    assert.ok(Math.abs(await page.evaluate(()=>scrollY)-beforeY)<=1,'scroll復帰');
    await page.key('Enter');await current('#task/owner-3');
    await page.evaluate(()=>history.back());await current('#all');await page.waitForTimeout(100);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'open-owner-3');
  });
  await page.goto(origin+'/#focus');
  await check('skip link・native dialog初期focus・Tab循環・Esc復帰',async()=>{
    await page.evaluate(()=>document.querySelector('.skip-link').focus());await page.key('Enter');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'main-content');
    await page.click('#add');assert.equal(await page.evaluate(()=>document.activeElement.name),'project');
    await page.evaluate(()=>document.querySelector('#save').focus());await page.key('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'close');
    await page.key('Tab',true);assert.equal(await page.evaluate(()=>document.activeElement.id),'save');
    await page.key('Escape');assert.equal(await page.evaluate(()=>document.querySelector('#editor').open),false);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'add');
  });
  await check('dialog未入力保存拒否・320幅・44px・label',async()=>{
    await page.setViewportSize({width:320,height:780});await page.click('#add');await page.click('#save');
    assert.equal(await page.evaluate(()=>document.querySelector('#editor').open),true);
    validate(await measure());assert.equal(await page.evaluate(()=>{const d=document.querySelector('#editor');return Math.max(0,d.scrollWidth-d.clientWidth);}),0);
    await page.screenshot({path:join(output,'after/editor-320.png')});await page.key('Escape');
  });
  await check('両dialogの200%文字拡大・320幅',async()=>{
    for(const [hash,opener,dialog]of [['#focus','#add','#editor'],['#task/owner-0','#execution-register','#execution-editor']]){
      await page.goto(origin+'/'+hash);await page.click(opener);
      await page.evaluate(s=>{const values=[...document.querySelector(s).querySelectorAll('*')].map(e=>[e,parseFloat(getComputedStyle(e).fontSize)]);for(const [e,size]of values)e.style.fontSize=`${size*2}px`;},dialog);
      validate(await measure());assert.equal(await page.evaluate(s=>{const d=document.querySelector(s);return Math.max(0,d.scrollWidth-d.clientWidth);},dialog),0);
      await page.screenshot({path:join(output,`after/text200-${dialog.slice(1)}-320.png`)});await page.key('Escape');
    }
    await page.goto(origin+'/#focus');
  });
  await check('追加・明示更新・根拠確認の契約を架空DBで保持',async()=>{
    await page.click('#add');await fill('#edit-form',{id:'qa-created',project:'架空QA',title:'架空の追加項目',owner:'架空担当',nextAction:'架空の確認だけを行う',reason:'架空QAでの追加'});await page.click('#save');await current('#task/qa-created');
    let data=await loadData(dataPath);assert.equal(data.tasks.find(t=>t.id==='qa-created').verifiedAt,null);
    await page.click('#edit-task');await fill('#edit-form',{nextAction:'架空の確認条件を更新',reason:'架空QAでの更新'});await page.click('#save');await page.waitFor(()=>!document.querySelector('#editor').open);
    data=await loadData(dataPath);assert.equal(data.tasks.find(t=>t.id==='qa-created').nextAction,'架空の確認条件を更新');assert.equal(data.tasks.find(t=>t.id==='qa-created').verifiedAt,null);
    await page.click('#edit-task');await page.click('#edit-form [name=confirm]');await fill('#edit-form',{reason:'架空の根拠を明示確認'});await page.click('#save');await page.waitFor(()=>!document.querySelector('#editor').open);
    const verified=(await loadData(dataPath)).tasks.find(t=>t.id==='qa-created').verifiedAt;
    assert.ok(verified && Math.abs(Date.now()-Date.parse(verified))<30000,'確認日時は既存server契約どおりserverの現在時刻');
  });
  await check('実行dialog Tab/Shift+Tab/Esc・戻る・focus復帰',async()=>{
    await page.click('#execution-register');validate(await measure());
    await page.evaluate(()=>document.querySelector('#execution-save').focus());await page.key('Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'execution-close');
    await page.key('Tab',true);assert.equal(await page.evaluate(()=>document.activeElement.id),'execution-save');
    await page.key('Escape');assert.equal(await page.evaluate(()=>document.activeElement.id),'execution-register');
    await page.click('#execution-register');await page.evaluate(()=>history.back());await current('#focus');
    assert.equal(await page.evaluate(()=>document.querySelector('#execution-editor').open),false);
    await page.goto(origin+'/#task/qa-created');
  });
  await check('register→claim→progress→result→accept（業務完了にしない）',async()=>{
    const step=async(op,fields)=>{await page.click('#execution-'+op);await fill('#execution-form',fields);if(op==='register')await page.click('#execution-form [name=executionApproved]');await page.click('#execution-save');await page.waitFor(()=>!document.querySelector('#execution-editor').open);};
    await step('register',{environment:'local-future',scope:'架空DBのみ。実行と外部接続なし',approvalRef:'synthetic-only',reason:'架空の登録'});
    assert.equal((await loadData(dataPath)).workflow.items.find(i=>i.taskId==='qa-created').state,'ready');
    await step('claim',{reason:'架空claim'});
    await step('progress',{summary:'架空の進捗を確認',sessionId:'fixture-ui-session',reason:'架空進捗'});
    assert.equal((await loadData(dataPath)).workflow.items.find(i=>i.taskId==='qa-created').state,'running');
    await step('result',{summary:'架空の結果と残る条件',evidenceUrls:'https://example.invalid/qa',nextAction:'架空の本人確認',reason:'架空結果'});
    assert.equal((await loadData(dataPath)).workflow.items.find(i=>i.taskId==='qa-created').state,'verification');
    await step('accept',{proof:'架空の根拠を確認',reason:'架空本人確認'});
    const data=await loadData(dataPath);assert.equal(data.workflow.items.find(i=>i.taskId==='qa-created').state,'accepted');assert.equal(data.tasks.find(t=>t.id==='qa-created').status,'未確認');
  });
  await check('通信失敗・前回表示保持・復旧再読込',async()=>{
    const old=await page.evaluate(()=>document.querySelector('#main-content').textContent);failRead=true;await page.click('#reload');await page.waitFor(()=>!document.querySelector('#notice').hidden);
    assert.match(await page.evaluate(()=>document.querySelector('#notice').textContent),/読込失敗.*前回の表示/);assert.equal(await page.evaluate(()=>document.querySelector('#main-content').textContent),old);
    await page.screenshot({path:join(output,'after/error-320.png')});failRead=false;await page.click('#reload');await page.waitFor(()=>document.querySelector('#notice').hidden);
  });
  await check('実行状態・承認/接続待ち・回復警告・未登録compact一覧',async()=>{
    await page.goto(origin+'/#board');await page.fill('#board-state','waiting');assert.match(await page.evaluate(()=>document.querySelector('#board-results').textContent),/承認待ち/);assert.match(await page.evaluate(()=>document.querySelector('#board-results').textContent),/接続待ち/);
    await page.fill('#board-state','recovery');assert.match(await page.evaluate(()=>document.querySelector('#board-results').textContent),/再claim禁止/);
    await page.fill('#board-state','unregistered');await page.click('.unregistered-lane summary');validate(await measure());
    assert.equal(await page.evaluate(()=>document.querySelectorAll('.unregistered-lane .execution-card').length),0);assert.ok(await page.evaluate(()=>document.querySelectorAll('.unregistered-lane .task').length)>0);
  });
  await check('カンバンとproject入口の戻るfocus・現在ナビ',async()=>{
    await page.goto(origin+'/#board');await page.evaluate(()=>document.querySelector('#execution-open-run-ready').focus());await page.key('Enter');await current('#task/run-ready');
    assert.equal(await page.evaluate(()=>document.querySelector('.main-nav [aria-current]').hash),'#board');
    await page.click('#back');await current('#board');await page.waitForTimeout(100);assert.equal(await page.evaluate(()=>document.activeElement.id),'execution-open-run-ready');
    await page.goto(origin+'/#projects');const opener=await page.evaluate(()=>{const e=document.querySelector('.project-name');e.focus();return e.id;});await page.key('Enter');
    await page.waitFor(()=>location.hash.startsWith('#project/'));await page.evaluate(()=>history.back());await current('#projects');await page.waitForTimeout(100);assert.equal(await page.evaluate(()=>document.activeElement.id),opener);
  });
  await check('readonly表示・追加更新なし・HTTP書込拒否・DB不変',async()=>{
    const before=await readFile(dataPath,'utf8');readOnly=true;await page.goto(origin+'/#focus');
    assert.equal(await page.evaluate(()=>document.querySelector('#access').textContent),'閲覧専用');assert.equal(await page.evaluate(()=>!!document.querySelector('#add')),false);
    await page.goto(origin+'/#task/owner-0');assert.equal(await page.evaluate(()=>document.querySelector('#edit-task').disabled),true);assert.equal(await page.evaluate(()=>document.querySelectorAll('.execution-actions button').length),0);
    for(const [path,method] of [['/api/tasks','PUT'],['/api/execution','POST']])assert.equal((await fetch(origin+path,{method,headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'})).status,403);
    assert.equal(await readFile(dataPath,'utf8'),before);await page.screenshot({path:join(output,'after/readonly-320.png')});readOnly=false;
  });
  await check('全体空状態と初回読込error',async()=>{
    await writeData(dataPath,{...fixture,tasks:[],workflow:{version:1,items:[],commands:[],events:[]}});await page.goto(origin+'/#all');await page.waitForSelector('.empty');validate(await measure());await page.screenshot({path:join(output,'after/empty-320.png')});
    failRead=true;await page.send('Page.navigate',{url:origin+'/#focus'});await page.waitFor(()=>!document.querySelector('#notice')?.hidden);assert.match(await page.evaluate(()=>document.querySelector('#notice').textContent),/読込失敗/);failRead=false;
  });
  await writeData(dataPath,fixture);
  await check('320幅: details展開後も必須事実/URL/参照ID/履歴はreflow',async()=>{
    for(const [name,hash]of Object.entries(screens)){await page.goto(origin+'/'+hash);await page.evaluate(()=>document.querySelectorAll('details').forEach(d=>d.open=true));validate(await measure());await page.screenshot({path:join(output,`after/expanded-${name}-320.png`)});}
  });
  await check('色以外の状態label・実測contrast・focusリング',async()=>{
    await page.goto(origin+'/#board');
    report.contrast=await page.evaluate(()=>{
      const rgba=c=>c.match(/[\d.]+/g).map(Number);
      const luminance=c=>{const [r,g,b]=rgba(c).slice(0,3).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;});return .2126*r+.7152*g+.0722*b;};
      const background=e=>{for(let n=e;n;n=n.parentElement){const color=getComputedStyle(n).backgroundColor,parts=rgba(color);if(parts.length===3||parts[3]===1)return color;}return 'rgb(255,255,255)';};
      return [...document.querySelectorAll('.access,.status,.execution-badge,.waiting-note,.project-label,.execution-action')].filter(e=>e.checkVisibility()).map(e=>{const s=getComputedStyle(e),bg=background(e),a=luminance(s.color),b=luminance(bg);return{selector:e.className,text:e.textContent,color:s.color,background:bg,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};});
    });
    assert.ok(report.contrast.every(c=>c.ratio>=4.5),'測定した文字contrast4.5:1');
    assert.match(await page.evaluate(()=>document.querySelector('#board-results').textContent),/実行準備/);
    await page.evaluate(()=>document.querySelector('#reload').focus());await page.key('Tab');
    report.focus=await page.evaluate(()=>{const s=getComputedStyle(document.activeElement);return{outlineWidth:s.outlineWidth,outlineColor:s.outlineColor,boxShadow:s.boxShadow};});
    assert.equal(report.focus.outlineWidth,'4px');assert.equal(report.focus.outlineColor,'rgb(0, 0, 0)');assert.match(report.focus.boxShadow,/255, 212, 61/);
  });
}
