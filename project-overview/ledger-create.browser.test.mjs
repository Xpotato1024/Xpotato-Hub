import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createServer } from '../apps/local-hub/server.mjs';
import { loadData, writeData } from '../apps/local-hub/storage/store.mjs';

const { HUB_QA_EDGE, HUB_QA_PLAYWRIGHT } = process.env;
test('通常画面の起票は応答消失と再読込の後も元の一件を開く', {
  skip: !(HUB_QA_EDGE && HUB_QA_PLAYWRIGHT), timeout: 30000,
}, async () => {
  assert.ok(isAbsolute(HUB_QA_EDGE) && isAbsolute(HUB_QA_PLAYWRIGHT));
  const { chromium } = await import(pathToFileURL(HUB_QA_PLAYWRIGHT));
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'hub-create-e2e-'));
  const path = join(dir, 'tasks.json'), at = new Date().toISOString();
  await writeData(path, {schemaVersion:1, revision:1, seededAt:at, updatedAt:at,
    sourceNote:'合成データ', sourceThread:null, tasks:[], history:[]});
  const hub = createServer(path); hub.listen(0, '127.0.0.1'); await once(hub, 'listening');
  const origin = 'http://127.0.0.1:' + hub.address().port;
  let browser;
  try {
    browser = await chromium.launch({executablePath:HUB_QA_EDGE, headless:true,
      args:['--disable-background-networking','--disable-component-update','--disable-sync']});
    const context = await browser.newContext({serviceWorkers:'block', viewport:{width:390,height:844}});
    await context.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
    const sent = [];
    let dropBeforeWrite = false;
    let delayAfterCommit;
    await context.route('**/api/tasks', async route => {
      if (route.request().method() !== 'PUT') return route.continue();
      sent.push(route.request().postDataJSON());
      if (dropBeforeWrite) {
        dropBeforeWrite = false;
        return route.abort('failed');
      }
      if (delayAfterCommit) {
        const delay = delayAfterCommit;
        delayAfterCommit = undefined;
        const reply = await route.fetch();
        assert.equal(reply.status(), 200);
        delay.committed();
        await delay.wait;
        return route.abort('failed');
      }
      if (sent.length !== 1) return route.continue();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      return route.abort('failed');
    });
    const page = await context.newPage(); page.setDefaultTimeout(7000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin + '/project/');
    await page.locator('#task-create-panel > summary').click();
    await page.locator('#task-create-project').fill('架空の研究');
    await page.locator('#task-create-title').fill('実験結果を比べる');
    await page.locator('#task-create-owner').fill('研究担当');
    await page.locator('#task-create-next').fill('集計方法を確認する');
    const failure = page.waitForEvent('requestfailed', req => req.method() === 'PUT');
    await page.locator('#task-create-submit').click(); await failure;
    const committed = await loadData(path);
    assert.equal(committed.tasks.length, 1);
    const response = await fetch(origin + '/api/tasks', {method:'PUT',
      headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({revision:committed.revision, task:{...committed.tasks[0], nextAction:'試行の記録を読む'},
        reason:'別の画面で編集', commandId:'fixture-intervening-edit'})});
    assert.equal(response.status, 200); await response.arrayBuffer();
    await page.reload();
    const recover = page.locator('#task-create-recover');
    await recover.waitFor({state:'visible'});
    const other = await context.newPage();
    other.setDefaultTimeout(7000);
    other.on('pageerror', e => errors.push(e.message));
    await other.goto(origin + '/project/');
    const otherRecover = other.locator('#task-create-recover');
    await otherRecover.waitFor({state:'visible'});
    assert.equal(sent.length, 1);
    await Promise.all([recover.click(), otherRecover.click()]);
    const exactTask = url => url.searchParams.get('task') === committed.tasks[0].id;
    await Promise.all([page.waitForURL(exactTask), other.waitForURL(exactTask)]);
    await page.getByRole('heading',{name:'実験結果を比べる'}).first().waitFor();
    await page.locator('#task-ledger-editor > summary').click();
    await page.waitForFunction(() => document.querySelector('#task-ledger-next').value === '試行の記録を読む');
    assert.equal(sent.length, 1);
    const last = await loadData(path);
    assert.equal(last.tasks.length, 1);
    assert.equal(last.history.filter(h => h.operation === 'task.create').length, 1);
    // 台帳が先に更新されたときも、別タブの復旧を止めず入力を残す。
    await page.goto(origin + '/project/');
    await page.locator('#task-create-panel > summary').click();
    await page.locator('#task-create-project').fill('架空の研究');
    await page.locator('#task-create-title').fill('測定をもう一度確認する');
    await page.locator('#task-create-owner').fill('研究担当');
    await page.locator('#task-create-next').fill('試行を整理する');
    dropBeforeWrite = true;
    const unsent = page.waitForEvent('requestfailed', req => req.method() === 'PUT');
    await page.locator('#task-create-submit').click();
    await unsent;
    const intervening = await fetch(origin + '/api/tasks', {method:'PUT',
      headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({revision:last.revision, task:{...last.tasks[0], nextAction:'計測表を整える'},
        reason:'別の画面で更新', commandId:'fixture-second-intervening-edit'})});
    assert.equal(intervening.status, 200); await intervening.arrayBuffer();

    await other.goto(origin + '/project/');
    await otherRecover.waitFor({state:'visible'});
    await page.locator('#task-create-recover').click();
    await page.locator('#task-create-recover').waitFor({state:'hidden'});
    await otherRecover.click();
    await otherRecover.waitFor({state:'hidden'});
    const otherNext = other.locator('#task-create-next');
    await otherNext.fill('後で追加した入力を残す');
    await page.locator('#task-create-submit').click();
    await page.waitForURL(url => url.searchParams.has('task'));
    await other.locator('#task-create-submit').click();
    await other.getByText('保存済みの起票データが別の画面で更新されました。').waitFor();
    assert.equal(await otherNext.inputValue(), '後で追加した入力を残す');
    const resolved = await loadData(path);
    assert.equal(resolved.tasks.length, 2);
    assert.equal(resolved.history.filter(h => h.operation === 'task.create').length, 2);
    // 別タブの確認が、元タブの通信エラー通知より先でも、新規登録に戻さない。
    await page.goto(origin + '/project/');
    await page.locator('#task-create-panel > summary').click();
    await page.locator('#task-create-project').fill('架空の研究');
    await page.locator('#task-create-title').fill('別タブで確認する測定');
    await page.locator('#task-create-owner').fill('研究担当');
    await page.locator('#task-create-next').fill('測定値を照合する');
    const committedSignal = Promise.withResolvers();
    const allowFailure = Promise.withResolvers();
    delayAfterCommit = {committed:committedSignal.resolve, wait:allowFailure.promise};
    try {
      await page.locator('#task-create-submit').click();
      await committedSignal.promise;
      await other.goto(origin + '/project/');
      await otherRecover.click();
      await other.waitForURL(url => url.searchParams.has('task'));
    } finally {
      allowFailure.resolve();
    }
    await page.getByText('起票の結果を確認できません。同じ内容で登録を再試行できます。').waitFor();
    assert.equal(await page.locator('#task-create-submit').isDisabled(), true);
    await page.locator('#task-create-recover').click();
    await page.waitForURL(url => url.searchParams.get('task') === new URL(other.url()).searchParams.get('task'));
    const final = await loadData(path);
    assert.equal(final.tasks.length, 3);
    assert.equal(final.history.filter(h => h.operation === 'task.create').length, 3);
    // 別タブで版競合を解決し、新しい操作IDで同じタスクを登録した場合。
    await page.goto(origin + '/project/');
    await page.locator('#task-create-panel > summary').click();
    await page.locator('#task-create-project').fill('架空の研究');
    await page.locator('#task-create-title').fill('版競合後の起票');
    await page.locator('#task-create-owner').fill('研究担当');
    await page.locator('#task-create-next').fill('試験条件を確認する');
    dropBeforeWrite = true;
    const staleUnsent = page.waitForEvent('requestfailed', req => req.method() === 'PUT');
    await page.locator('#task-create-submit').click();
    await staleUnsent;
    const advance = await fetch(origin + '/api/tasks', {method:'PUT',
      headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify({revision:final.revision, task:{...final.tasks[0], nextAction:'測定表を更新する'},
        reason:'版の競合を再現', commandId:'fixture-last-intervening-edit'})});
    assert.equal(advance.status, 200); await advance.arrayBuffer();
    await other.goto(origin + '/project/');
    await otherRecover.click(); await otherRecover.waitFor({state:'hidden'});
    await other.locator('#task-create-submit').click();
    await other.waitForURL(url => url.searchParams.has('task'));
    const beforeLastRecovery = sent.length;
    await page.locator('#task-create-recover').click();
    await page.waitForURL(url => url.searchParams.get('task') === new URL(other.url()).searchParams.get('task'));
    assert.equal(sent.length, beforeLastRecovery);
    const lastState = await loadData(path);
    assert.equal(lastState.tasks.length, 4);
    assert.equal(lastState.history.filter(h => h.operation === 'task.create').length, 4);
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => hub.close(resolve));
    const target = await realpath(dir);
    assert.equal(target, dir); assert.equal(dirname(target), parent);
    await rm(target, {recursive:true, force:true});
  }
});
