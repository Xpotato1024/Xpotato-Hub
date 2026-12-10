import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../apps/local-hub/server.mjs';
import { encodeResult, sumBrief } from '../apps/local-runner/protocol.mjs';
import { launchBrowser } from './readability-browser.mjs';

const [browser, tempRoot] = process.argv.slice(2);
assert.ok(browser && tempRoot && isAbsolute(browser) && isAbsolute(tempRoot),
  'ブラウザーと登録済み一時ルートの絶対パスを指定してください');
const directory = await mkdtemp(join(tempRoot, 'device-cards-'));
const ledger = join(directory, 'ledger.sqlite');
const profiles = join(directory, 'devices.json');
const fixture = JSON.parse(await readFile(new URL('../test/fixtures/device-profiles.json', import.meta.url), 'utf8'));
await writeFile(profiles, JSON.stringify(fixture));
const db = new DatabaseSync(ledger);
try {
  db.exec(`
    CREATE TABLE runners (runner TEXT PRIMARY KEY, state TEXT);
    CREATE TABLE tasks (work_id TEXT PRIMARY KEY, runner TEXT, started_at INTEGER, completed_at INTEGER, brief TEXT, result TEXT);
    INSERT INTO runners VALUES ('fixture-desktop', 'active'), ('fixture-unknown', 'pending');
  `);
  const brief = sumBrief("19, 23");
  const result = encodeResult({ status: "completed", answer: 42 }, brief);
  const mismatchedResult = encodeResult({ status: "completed", answer: 43 }, sumBrief("20, 23"));
  const insertTask = db.prepare(
    "INSERT INTO tasks VALUES (?, 'fixture-desktop', ?, ?, ?, ?)");
  insertTask.run('fixture-started', 1700000000000, null, brief, null);
  insertTask.run('fixture-completed', 1699999998000, 1699999999000, brief, result);
  insertTask.run('fixture-invalid', 1699999996000, 1699999997000, brief, mismatchedResult);
} finally { db.close(); }
const server = createServer(join(directory, 'unused.json'), { runnerSnapshotPath: ledger, deviceProfilesPath: profiles });
const errors = [];
let page;
const desktop = '[data-device="fixture-desktop"]';
const ready = () => page.waitFor(() => document.querySelector('.management-card') &&
  !document.querySelector('#management-endpoints').hasAttribute('aria-busy'));

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  page = await launchBrowser(browser, directory, errors);
  const url = `http://127.0.0.1:${server.address().port}/management`;
  await page.send('Page.navigate', { url });
  await ready();

  for (const width of [320, 390, 960]) {
    await page.setViewportSize({ width, height: 700 });
    for (const zoom of [100, 200]) {
      await page.evaluate(zoom => { document.documentElement.style.fontSize = zoom + '%'; }, zoom);
      const layout = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        rows: [...document.querySelectorAll('[data-device="fixture-desktop"] .management-meter')].map(bar => {
          const {x, y, width} = bar.getBoundingClientRect();
          return {x, y, width};
        }),
        controls: [...document.querySelectorAll('.management-card summary, #management-reload')]
          .every(control => control.getBoundingClientRect().height >= 44),
        closed: [...document.querySelectorAll('.management-card details')].every(details => !details.open),
      }));
      assert.equal(layout.overflow, false, `${width}px / ${zoom}%`);
      assert.equal(layout.rows.length, 4);
      assert.ok(layout.rows.every((row, index, rows) =>
        row.width >= 12 && row.x === rows[0].x && (!index || row.y > rows[index - 1].y)));
      assert.equal(layout.controls, true);
      assert.equal(layout.closed, true);
    }
  }
  await page.setViewportSize({ width: 390, height: 550 });
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  const compact = await page.evaluate(desktop => {
    const card = document.querySelector(desktop);
    return {
      labels: [...card.querySelectorAll('.management-metric dt')].map(label => label.textContent),
      readings: [...card.querySelectorAll('.management-metric dd')].map(label => label.textContent),
      text: card.innerText,
      capped: card.querySelector('meter[aria-label="ストレージ"]').value,
      absent: document.querySelector('[data-device="fixture-laptop"] [data-state="absent"]').parentNode.textContent,
      unknown: document.querySelector('[data-device="fixture-unknown"] [data-state="unknown"]').parentNode.textContent,
      filterNote: document.querySelector('main').innerText.includes('先頭 30 台'),
      cloud: document.querySelector('[data-device="fixture-cloud"]').innerText,
    };
  }, desktop);
  assert.deepEqual(compact.labels, ['CPU', 'RAM', 'ストレージ', 'GPU']);
  assert.deepEqual(compact.readings, ['0%', '37.5%', '125%', '21%']);
  assert.match(compact.text, /保存計測.*24 時間以上前/);
  assert.match(compact.text, /開始記録 1/);
  assert.doesNotMatch(compact.text, /稼働中|fixture-started|Fixture GPU A/);
  assert.equal(compact.capped, 100);
  assert.equal(compact.absent, '搭載なし');
  assert.equal(compact.unknown, '未計測');
  assert.equal(compact.filterNote, false);
  assert.match(compact.cloud, /クラウド.*OS 不明[\s\S]*表示設定のみ[\s\S]*作業記録未確認/);

  await page.click('#filter-toggle');
  assert.match(await page.evaluate(() => document.querySelector('#project-filter').innerText), /先頭 30 台.*先頭 6 件/);
  await page.key('Escape');
  await page.click('#filter-toggle');
  await page.click('input[data-filter-field="registration"][value="configured"]');
  await page.click('#filter-apply');
  await ready();
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.management-card')].map(card => card.dataset.device)),
    ['fixture-cloud', 'fixture-laptop', 'fixture-server']);
  await page.evaluate(() => history.back());
  await page.waitFor(desktop => !!document.querySelector(desktop), desktop);
  await ready();
  await page.evaluate(desktop => document.querySelector(desktop + ' summary').focus(), desktop);
  await page.key('Enter');
  assert.match(await page.evaluate(desktop => document.querySelector(desktop).innerText, desktop),
    /Fixture Processor 16[\s\S]*利用可能な論理コア\s+16[\s\S]*割当論理コア\s+8[\s\S]*RAM 容量\s+32 GiB[\s\S]*RAM 割当\s+16 GiB[\s\S]*容量枠\s+100 GiB[\s\S]*使用量\s+125 GiB[\s\S]*Fixture GPU A\s+容量 8 GiB · 利用率 0%[\s\S]*Fixture GPU B\s+容量 16 GiB · 利用率 21%[\s\S]*現在の稼働は未確認[\s\S]*fixture-started/);

  const work = await page.evaluate(desktop => {
    const rows = document.querySelectorAll(desktop + ' details[open] .management-work > li');
    return Object.fromEntries([...rows].map(row => [
      row.querySelector(':scope > strong').textContent,
      row.querySelector(':scope > small')?.innerText,
    ]));
  }, desktop);
  assert.match(work['fixture-completed'], /(?:^| · )結果 42$/);
  for (const id of ['fixture-started', 'fixture-invalid']) {
    assert.equal(typeof work[id], 'string', id);
    assert.doesNotMatch(work[id], /(?:^| · )結果 /, id);
  }

  const initialViewport = await page.evaluate(desktop => {
    const summary = document.querySelector(desktop + ' summary');
    window.initialSummary = summary;
    window.initialIcon = document.querySelector(desktop + ' h2 path').getAttribute('d');
    summary.scrollIntoView({ block: 'center', behavior: 'instant' });
    return scrollY;
  }, desktop);
  assert.ok(initialViewport > 0);
  fixture.devices[0].kind = 'server';
  fixture.devices[0].measurement.memoryPercent = 0.04;
  fixture.devices[0].measurement.gpuPercents = [null, 0];
  await writeFile(profiles, JSON.stringify(fixture));
  await page.evaluate(() => document.querySelector('#management-reload').click());
  await ready();
  assert.deepEqual(await page.evaluate(desktop => {
    const card = document.querySelector(desktop);
    const summary = card.querySelector('summary');
    return {
      scroll: scrollY, open: summary.parentNode.open, focus: document.activeElement === summary,
      same: summary === window.initialSummary,
      changedIcon: card.querySelector('h2 path').getAttribute('d') !== window.initialIcon,
      readings: [...card.querySelectorAll('.management-metric dd')].map(reading => reading.textContent),
    };
  }, desktop), { scroll: initialViewport, open: true, focus: true, same: true, changedIcon: true,
    readings: ['0%', '0.1% 未満', '125%', '未計測'] });

  await page.click('#management-reload');
  await ready();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'management-reload');
  await rm(ledger);
  await page.click('#management-reload');
  await ready();
  const offline = await page.evaluate(desktop => ({
    notice: document.querySelector('#management-status').textContent,
    open: document.querySelector(desktop + ' details').open,
    text: document.querySelector(desktop).innerText,
    count: document.querySelectorAll('.management-card').length,
  }), desktop);
  assert.match(offline.notice, /台帳を読み取れません/);
  assert.equal(offline.open, true);
  assert.match(offline.text, /作業記録未確認/);
  assert.doesNotMatch(offline.text, /fixture-(?:started|completed|invalid)|(?:^| · )結果 /m);
  assert.equal(offline.count, 4);
  assert.deepEqual(errors, []);
  console.log(`${page.version} 端末カード・保存計測・作業結果・設定変更・再読込・台帳の読込失敗を確認`);
} finally {
  try { await page?.close(); }
  finally {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}
