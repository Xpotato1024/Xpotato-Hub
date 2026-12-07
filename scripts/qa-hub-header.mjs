import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { createServer } from '../apps/local-hub/server.mjs';
import { projectRunnerSnapshot } from '../apps/local-hub/runner-management.mjs';
import { projectIds } from '../project-overview/application/project-selection.mjs';
import { createOverviewServer } from '../project-overview/server.mjs';
import { sumBrief } from '../apps/local-runner/protocol.mjs';
import { openHub } from '../apps/local-runner/storage.mjs';
import { DatabaseSync } from 'node:sqlite';
import { launchBrowser } from './readability-browser.mjs';

const [browser, tempRoot] = process.argv.slice(2);
assert.ok(browser && tempRoot && isAbsolute(browser) && isAbsolute(tempRoot),
  'ブラウザーと登録済み一時ルートの絶対パスを指定してください');
const temp = await mkdtemp(join(tempRoot, 'hub-header-'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
const snapshot = join(temp, 'synthetic.sqlite');
const now = 1700000000000;
const hub = openHub(snapshot, () => now);
try {
  const register = runner => {
    const identity = { fingerprint: runner + '-fixture', validFrom: now - 1, validTo: now + 10000 };
    hub.join(identity, hub.invite(runner).token);
    hub.approve(runner, identity.fingerprint);
    return identity;
  };
  const identity = register('fixture-a');
  const gitIdentity = register('fixture-b');
  register('fixture-c');
  hub.dispatch('fixture-a', 'fixture-sum', sumBrief('1, 2'));
  const { workId, attemptId } = hub.claim(identity);
  hub.start(identity, workId, attemptId);
  hub.approveGit('fixture-b', gitIdentity.fingerprint, 'fixture-repo');
  hub.dispatchGit('fixture-b', 'fixture-git', 'fixture-repo', 'a'.repeat(40));
} finally { hub.close(); }

const synthetic = new DatabaseSync(snapshot, { readOnly: true });
let preview;
try {
  preview = { ...projectRunnerSnapshot(synthetic), status: 'synthetic-preview' };
  preview.endpoints[0].simulatedActive = true;
  preview.endpoints[0].resources = { cpu: 42, memory: 63, gpu: 18 };
} finally { synthetic.close(); }

const app = createServer(join(temp, 'no-personal-data.json'), { runnerSnapshotPath: snapshot });
const standalone = createOverviewServer({env:{}});
const previewApp = createHttpServer((req, res) => {
  const [path, query] = req.url.split('?');
  if (path === '/api/local/runner-management') {
    const ids = projectIds(new URLSearchParams(query).get('project') ?? '*', preview.projects);
    const endpoints = preview.endpoints.map(endpoint => ({
      ...endpoint, work: endpoint.work.filter(work => ids.includes(work.projectId)),
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...preview, endpoints }));
  } else {
    if (!path.startsWith('/project/') && !['/management', '/management.mjs', '/style.css'].includes(path)) {
      req.url = '/project' + req.url;
    }
    app.emit('request', req, res);
  }
});
const servers = [app, previewApp, standalone];
const errors = [];
const checks = [];
let page;

async function start(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function open(url, selector = '#filter-toggle') {
  await page.send('Page.navigate', { url });
  await page.waitFor(({url, selector}) => {
    const target = new URL(url);
    const current = new URL(location.href);
    const migrated = target.pathname.endsWith('/work.html') && target.origin === current.origin &&
      target.pathname === current.pathname && current.searchParams.get('f') === '1' &&
      ['view','q'].every(key => target.searchParams.get(key) === current.searchParams.get(key));
    return (location.href === url || migrated) && document.readyState === 'complete' &&
      document.querySelector(selector)?.checkVisibility();
  }, {url, selector});
}

const focus = selector => page.evaluate(selector => document.querySelector(selector).focus(), selector);
const active = () => page.evaluate(() => document.activeElement.id || document.activeElement.dataset.filterField);
const cards = () => page.evaluate(() => [...document.querySelectorAll('.management-card')].map(card => ({
  runner: card.querySelector('h2').textContent,
  work: [...card.querySelectorAll('.management-work strong')].map(item => item.textContent),
  agent: card.querySelector('.management-agent').textContent,
})));
const waitSnapshot = () => page.waitFor(() => document.querySelector('.management-card') &&
  !document.querySelector('#management-endpoints').hasAttribute('aria-busy'));
const box = async () => page.evaluate(() => {
  const rect = element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  };
  return {
    controls: ['#hub-logo', '#filter-toggle', '#settings-toggle'].map(selector => rect(document.querySelector(selector))),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    dialogOverflow: document.querySelector('#project-filter').scrollWidth - document.querySelector('#project-filter').clientWidth,
  };
});

async function checkStickyDrawer(current, available, hasTabs) {
  const before = await page.evaluate(async () => {
    window.scrollTo(0, 360);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const header = document.querySelector('.hub-header');
    const row = header.querySelector('.hub-header-row').getBoundingClientRect();
    const bounds = header.getBoundingClientRect();
    const nav = document.querySelector('.hub-nav')?.getBoundingClientRect();
    const controls = [...header.querySelectorAll('.hub-logo, button, .hub-nav a')];
    const hit = controls.every(control => {
      const {x, y, width, height} = control.getBoundingClientRect();
      return x >= 0 && x + width <= document.documentElement.clientWidth + 1 && height >= 44 &&
        control.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    return {
      scroll: scrollY, top: bounds.top, headers: document.querySelectorAll('.hub-header-row').length,
      position: getComputedStyle(header).position, hit,
      tabs: !nav ? 0 : document.querySelectorAll('.hub-nav a').length,
      aligned: !nav || Math.abs(row.bottom - nav.top) <= 1,
      offset: parseFloat(getComputedStyle(document.documentElement).scrollPaddingBlockStart) - bounds.bottom,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  const {scroll, top, ...layout} = before;
  assert.ok(scroll > 0 && Math.abs(top) <= 1, JSON.stringify(before));
  assert.deepEqual(layout, {headers:1, position:'sticky', hit:true, tabs:hasTabs ? 3 : 0, aligned:true, offset:5, overflow:0},
    await page.evaluate(() => location.href + ' / ' + innerWidth + 'px / ' + document.documentElement.style.fontSize));
  if (available) await page.waitFor(() => !document.querySelector('#settings-management').hidden);
  const point = await page.evaluate(() => {
    const {x, y, width, height} = document.querySelector('#settings-toggle').getBoundingClientRect();
    return {x:x + width / 2, y:y + height / 2};
  });
  await page.send('Input.dispatchMouseEvent', {type:'mousePressed', button:'left', clickCount:1, ...point});
  await page.send('Input.dispatchMouseEvent', {type:'mouseReleased', button:'left', clickCount:1, ...point});
  const drawer = await page.evaluate(() => {
    const dialog = document.querySelector('#settings-drawer');
    return {
      modal: dialog.matches(':modal'),
      labels: [...dialog.querySelectorAll('li')].map(item => item.innerText.trim()),
      current: [...dialog.querySelectorAll('[aria-current="page"]')].map(link => link.textContent),
      managementHref: dialog.querySelector('#settings-management:not([hidden])')?.getAttribute('href') ?? null,
      overflow: dialog.scrollWidth - dialog.clientWidth,
    };
  });
  assert.deepEqual(drawer, {
    modal:true, labels:['概要', 'あなたの対応', 'プロジェクト一覧', '全タスク検索',
      available ? '端末・作業管理' : '端末・作業管理（利用不可）'],
    current:[current], managementHref:available ? '/management' : null, overflow:0,
  });
  await page.key('Escape');
  assert.equal(await active(), 'settings-toggle');
  assert.equal(await page.evaluate(() => scrollY), scroll);
}

async function checkTaskIdentity({title, scope, container}) {
  const identity = await page.evaluate(({title, scope, container}) => {
    const card = document.querySelector(container);
    const name = card.querySelector(title);
    const affiliation = card.querySelector(scope);
    const id = name.querySelector('.hub-task-id');
    const bounds = card.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(id);
    const fragments = [...range.getClientRects()];
    return {
      title: name.firstChild.textContent.trim(), id: id.textContent,
      titleFirst: name.getBoundingClientRect().bottom <= affiliation.getBoundingClientRect().top + 1,
      titleLarger: parseFloat(getComputedStyle(name).fontSize) > parseFloat(getComputedStyle(affiliation).fontSize),
      idFits: fragments.length > 0 && fragments.every(rect => rect.width > 0 &&
        rect.left >= bounds.left && rect.right <= bounds.right && rect.right <= document.documentElement.clientWidth),
    };
  }, {title, scope, container});
  assert.deepEqual(identity, {title:'進行パネル', id:'HUB-024', titleFirst:true, titleLarger:true, idFits:true});
}

try {
  const [origin, previewOrigin, standaloneOrigin] = await Promise.all(servers.map(start));
  page = await launchBrowser(browser, temp, errors);
  const map = origin + '/project/?project=hub&view=overview&mode=branch&task=HUB-025';
  const management = origin + '/management';
  assert.equal((await fetch(standaloneOrigin + '/management', {method:'HEAD'})).status, 404);
  const topology = [
    [origin, '/project/', true], [previewOrigin, '/', true], [standaloneOrigin, '/', false],
  ];
  for (const width of [320, 390, 1200]) {
    await page.setViewportSize({width, height:400});
    for (const percent of [100, 200]) {
      for (const [host, base, available] of topology) {
        for (const [path, current, tabs] of [
          [base, '概要', true], [base + 'work.html?view=attention', 'あなたの対応', false],
          ...(available ? [['/management', '端末・作業管理', false]] : []),
        ]) {
          await open(host + path);
          if (current === '端末・作業管理') await waitSnapshot();
          await page.evaluate(percent => { document.documentElement.style.fontSize = percent + '%'; }, percent);
          await checkStickyDrawer(current, available, tabs);
        }
      }
      await open(origin + '/project/?project=hub&view=progress');
      await page.evaluate(percent => { document.documentElement.style.fontSize = percent + '%'; }, percent);
      const container = '[data-task-id="HUB-024"].agent-task-group';
      const identity = {title:'.hub-task-title', scope:'.hub-task-scope', container};
      await checkTaskIdentity(identity);
      await page.click(container + ' summary.task-progress-summary');
      await checkTaskIdentity(identity);
      const action = await page.evaluate(container => {
        const group = document.querySelector(container);
        const link = group.querySelector('.agent-task-focus');
        const {width, height} = link.getBoundingClientRect();
        return { open:group.open, action:link.textContent, width, height,
          smaller:parseFloat(getComputedStyle(link).fontSize) < parseFloat(getComputedStyle(group.querySelector('.hub-task-title')).fontSize),
          markers:[...group.querySelectorAll('[data-trial-shape]')].map(marker => marker.dataset.trialShape) };
      }, container);
      assert.ok(action.open && action.action === 'タスク詳細' && action.width >= 44 && action.height >= 44 && action.smaller);
      assert.deepEqual(action.markers, ['play', 'pause']);
      await page.click(container + ' .agent-task-focus');
      await checkTaskIdentity({title:'#page-name', scope:'#task-scope', container:'#main'});
      await open(origin + '/project/work.html?view=search&q=HUB-024');
      await page.evaluate(percent => { document.documentElement.style.fontSize = percent + '%'; }, percent);
      await checkTaskIdentity({title:'.hub-task-title', scope:'.hub-task-scope', container:'.work-task[data-task="HUB-024"]'});
      checks.push(`共通ドロワー・実スクロール・HUB-024 ${width}px ${percent}%`);
    }
  }
  for (const [host, base] of topology.filter(([, , available]) => available)) {
    await open(host + base + 'work.html?view=attention');
    await page.waitFor(() => !document.querySelector('#settings-management').hidden);
    await page.click('#settings-toggle');
    await page.click('#settings-management');
    await waitSnapshot();
    assert.equal(await page.evaluate(() => location.pathname), '/management');
  }
  for (const width of [320, 390]) {
    await page.setViewportSize({width, height:780});
    for (const percent of [100, 200]) {
      for (const [name, url] of [['overview', map], ['management', management]]) {
        await open(url);
        if (name === 'management') await waitSnapshot();
        await page.evaluate(percent => { document.documentElement.style.fontSize = percent + '%'; }, percent);
        const {controls:[logo, filter, menu], overflow} = await box();
        assert.ok(logo.x >= 0 && logo.x + logo.width <= filter.x && filter.x + filter.width <= menu.x);
        assert.ok(menu.x + menu.width <= width && filter.width >= 44 && menu.width >= 44);
        assert.equal(filter.y, menu.y);
        assert.ok(Math.abs(logo.y + logo.height / 2 - filter.y - filter.height / 2) <= 1);
        assert.equal(overflow, 0, `${name} ${width}px ${percent}%`);
        await focus('#filter-toggle');
        await page.key('Enter');
        assert.equal(await active(), 'filter-close');
        assert.ok(await page.evaluate(() => document.querySelector('#project-filter').matches(':modal')));
        assert.equal((await box()).dialogOverflow, 0);
        await page.key('Tab');
        assert.equal(await active(), name === 'management' ? 'filter-all' : 'owner');
        await page.key('Escape');
        assert.equal(await active(), 'filter-toggle');
        await focus('#settings-toggle');
        await page.key('Enter');
        assert.equal(await active(), 'settings-close');
        await page.key('Escape');
        assert.equal(await active(), 'settings-toggle');
        checks.push(`${name} ${width}px ${percent}%`);
      }
    }
  }

  await page.setViewportSize({width:320, height:780});
  for (const [path, container, count] of [
    ['work.html?view=projects', '#work-results', 1],
    ['work.html?view=search&q=HUB-026', '#work-results', 1],
    ['?project=hub&view=overview&mode=task&task=HUB-026', '#task-scope', 1],
    ['?project=hub&view=progress', '#agent-map .task-progress', 6],
    ['work.html?view=search&q=VIEW-012', '#work-results', 0],
  ]) {
    await open(origin + '/project/' + path, container);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const measured = await page.evaluate(selector => {
      const scope = document.querySelector(selector);
      return {
        count: scope.querySelectorAll('.github-project-mark').length,
        labelled: [...scope.querySelectorAll('.github-project-mark')].every(mark =>
          mark.getAttribute('aria-hidden') === 'true' && mark.nextElementSibling.textContent.trim() === 'GitHub Projects'),
        fits: [...scope.querySelectorAll('.github-project-mark')].every(mark => {
          const box = mark.getBoundingClientRect();
          return box.width > 0 && box.right <= mark.parentElement.getBoundingClientRect().right;
        }),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    }, container);
    assert.deepEqual(measured, {count, labelled:true, fits:true, overflow:0}, path);
    if (path.startsWith('work.html?view=projects')) {
      const {nodes} = await page.send('Accessibility.getFullAXTree');
      assert.ok(nodes.some(node => node.role?.value === 'heading' && node.name?.value === 'デモ組織 / Xpotato Hub GitHub Projects'));
      assert.ok(nodes.some(node => node.role?.value === 'heading' && node.name?.value === 'デモ研究者 / 実験レポート'));
    }
  }
  await open(origin + '/project/work.html?view=projects');
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await page.click('#filter-toggle');
  const {nodes: filterAX} = await page.send('Accessibility.getFullAXTree');
  assert.ok(filterAX.some(node => node.role?.value === 'checkbox' && node.name?.value === 'デモ組織 / Xpotato Hub GitHub Projects'));
  assert.ok(filterAX.some(node => node.role?.value === 'checkbox' && node.name?.value === 'デモ研究者 / 実験レポート'));
  assert.equal(await page.evaluate(() => {
    const filter = document.querySelector('#project-filter');
    return filter.scrollWidth - filter.clientWidth;
  }), 0);
  await page.key('Escape');
  checks.push('ProjectV2 一覧・検索・詳細・進捗・漏斗の 320px 200% 表示と出典');

  await page.setViewportSize({width:390, height:780});
  await open(map);
  await page.click('#filter-toggle');
  assert.equal(await page.evaluate(() => document.querySelector('#filter-all').checked), false);
  await page.click('#filter-projects input[value="hub:viewer"]');
  // 仮の変更を Esc で破棄。再度開いて両方を選び、適用する。
  await page.key('Escape');
  await page.click('#filter-toggle');
  assert.equal(await page.evaluate(() => document.querySelector('input[value="hub:viewer"]').checked), false);
  await page.click('#filter-projects input[value="hub:viewer"]');
  assert.equal(await page.evaluate(() => document.querySelector('#filter-all').checked), false);
  await page.click('#filter-apply');
  await page.waitFor(() => !!document.querySelector('path.branch-edge[d^="M"]'));
  const graph = await page.evaluate(() => ({
    tasks: [...document.querySelectorAll('[data-branch-task]')].map(task => task.dataset.branchTask),
    selected: document.querySelector('[data-branch-task][aria-pressed="true"]').dataset.branchTask,
    links: [...document.querySelectorAll('path.branch-edge[d^="M"]')].map(edge => [edge.dataset.from, edge.dataset.to]),
  }));
  assert.ok(graph.tasks.includes('HUB-025') && graph.tasks.includes('task:viewer:sim:pr:122'));
  assert.equal(graph.selected, 'HUB-025');
  assert.ok(graph.links.some(([from]) => from.startsWith('HUB-')));
  assert.ok(graph.links.some(([from]) => from.startsWith('task:viewer:')));
  assert.ok(graph.links.every(([from, to]) => !from || !to || from.startsWith('HUB-') === to.startsWith('HUB-')));
  await page.click('#filter-toggle');
  await page.click('#filter-projects input[value="github-project-v2:fixture-project-v2-hub"]');
  await page.click('#filter-projects input[value="hub:viewer"]');
  await page.click('#filter-apply');
  assert.ok(await page.evaluate(() => !document.querySelector('#no-project-selection').hidden &&
    document.querySelector('#branch-view').hidden && !new URLSearchParams(location.search).has('task')));
  await page.evaluate(() => history.back());
  await page.waitFor(() => new URLSearchParams(location.search).getAll('project').length === 2);
  assert.equal(await active(), 'filter-toggle');
  await page.evaluate(() => history.back());
  await page.waitFor(() => new URLSearchParams(location.search).get('project') === 'hub');
  assert.equal(await page.evaluate(() => document.querySelector('[data-branch-task][aria-pressed="true"]').dataset.branchTask), 'HUB-025');
  checks.push('概要の選択・キャンセル・両プロジェクトの分岐・選択なし・Back');

  for (const view of ['progress', 'history']) {
    await open(origin + '/project/?project=viewer&view=' + view);
    assert.equal(await page.evaluate(() => document.querySelector('.hub-nav [aria-current=page]').dataset.page), view);
    await page.click('#settings-toggle');
    assert.equal(await page.evaluate(() => document.querySelector('#settings-links [aria-current="location"]').textContent), '概要');
    await page.key('Escape');
    const scoped = await page.evaluate(view => {
      const container = document.querySelector({
        progress: '#agent-map', history: '#review-list',
      }[view]);
      return container.textContent;
    }, view);
    assert.match(scoped, /VIEW-013/);
    assert.doesNotMatch(scoped, /HUB-0/);
  }
  checks.push('進捗・PR／CIで単一プロジェクトの絞り込みを維持');

  const detail = map.replace('mode=branch', 'mode=task');
  await open(detail);
  assert.ok(await page.evaluate(() => !document.querySelector('#task-detail').hidden));
  await page.click('#filter-toggle');
  await page.click('#filter-all');
  await page.click('#filter-apply');
  assert.ok(await page.evaluate(() => !document.querySelector('#task-detail').hidden &&
    new URLSearchParams(location.search).get('task') === 'HUB-025'));
  await page.click('#filter-toggle');
  await page.click('#filter-projects input[value="hub:viewer"]');
  await page.click('#filter-apply');
  assert.ok(await page.evaluate(() => document.querySelector('#task-detail').hidden &&
    new URLSearchParams(location.search).get('project') === 'hub:viewer'));
  checks.push('既存のタスク詳細リンク・フィルタとの整合');

  await page.click('#settings-toggle');
  await page.waitFor(() => !document.querySelector('#settings-management').hidden);
  await page.click('#settings-management');
  await waitSnapshot();
  assert.equal(await page.evaluate(() => location.pathname), '/management');
  const allCards = await cards();
  assert.deepEqual(allCards.map(card => card.runner), ['fixture-a', 'fixture-b', 'fixture-c']);
  assert.match(allCards[0].agent, /現在の稼働は未確認.*fixture-sum/);
  assert.equal(await page.evaluate(() => document.querySelectorAll('meter').length), 0);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.management-resources dd')]
    .every(reading => reading.textContent === '未計測')), true);
  await page.click('#filter-toggle');
  await page.click('#filter-projects input[value="document-review"]');
  await page.click('#filter-projects input[value="development-support"]');
  await page.click('#filter-apply');
  await waitSnapshot();
  const filtered = await cards();
  assert.deepEqual(filtered.map(card => card.runner), allCards.map(card => card.runner));
  assert.deepEqual(filtered.map(card => card.work), [[], ['fixture-git'], []]);
  assert.doesNotMatch(filtered[0].agent, /fixture-sum/);
  assert.equal(await page.evaluate(() => new URLSearchParams(location.hash.slice(1)).getAll('project').join(',')), 'document-review,development-support');
  await page.click('#filter-toggle');
  await page.click('#filter-all');
  await page.click('#filter-all');
  await page.click('#filter-apply');
  await waitSnapshot();
  assert.deepEqual((await cards()).map(card => card.work), [[], [], []]);
  await page.evaluate(() => history.back());
  await page.waitFor(() => document.querySelector('.management-work strong')?.textContent === 'fixture-git');
  assert.deepEqual(await cards(), filtered);
  await page.evaluate(() => history.back());
  await page.waitFor(() => document.querySelector('.management-work strong')?.textContent === 'fixture-sum');
  assert.deepEqual(await cards(), allCards);
  await page.click('#settings-toggle');
  await page.click('#overview-link');
  await page.waitFor(() => location.pathname === '/project/' && document.querySelector('#branch-plot [data-branch-task]'));
  checks.push('管理への遷移・複数絞り込み・全解除・Back・端末の識別・概要への復帰');

  await open(previewOrigin + '/management');
  await waitSnapshot();
  assert.match(await page.evaluate(() => document.querySelector('#management-status').textContent), /合成データのプレビュー/);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('meter')].map(meter => meter.value)), [42, 63, 18]);
  const animation = () => page.evaluate(() => getComputedStyle(document.querySelector('.management-running'), '::before').animationName);
  assert.equal(await animation(), 'management-pulse');
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await animation(), 'none');
  await page.screenshot({path:join(temp, 'synthetic-management-390.png')});
  checks.push('合成専用の数値ゲージと動きの低減');

  await open(standaloneOrigin + '/navigation-check.html', '#result');
  await page.waitFor(() => !!document.querySelector('#result')?.dataset.outcome);
  const navigation = await page.evaluate(() => JSON.parse(document.querySelector('#result').textContent));
  assert.deepEqual(navigation.cases.flatMap(entry => entry.failures.map(failure => [entry.width, entry.percent, failure])), []);
  checks.push(`既存スクロール・レビュー復帰の ${navigation.cases.length} 条件`);
  assert.deepEqual(errors, [], 'browser JavaScript errors');
  console.log(JSON.stringify({browser:page.version, checks}, null, 2));
} finally {
  try { await page?.close(); }
  finally {
    for (const server of servers) {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
  }
}
