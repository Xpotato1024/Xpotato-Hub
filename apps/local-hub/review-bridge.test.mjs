import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localReviewHref, localReviewPullNumber } from '../../public/model.mjs';
import { createServer } from './server.mjs';
import { localProjectId } from './storage/store.mjs';

const repository = 'Xpotato1024/Hub';
const sourceUrl = `https://github.com/${repository}/pull/44`;

test('review API reads are limited to visible task-linked pull requests', async () => {
  const visible = { id: 'fixture-visible', project: 'Visible fixture', sourceUrl };
  const hidden = { id: 'fixture-hidden', project: 'Hidden fixture', sourceUrl: sourceUrl.replace('/44', '/45') };
  const data = { tasks: [visible, hidden] };
  const calls = [];
  const server = createServer('unused', {
    readOnlyData: data,
    visibleProjectIds: [localProjectId(visible.project)],
    reviewRepo: repository,
    reviewHandler(req, res, target) { calls.push(target); res.writeHead(200); res.end(); },
  });
  const [handle] = server.listeners('request');
  const request = async path => {
    let status;
    const headers = {};
    await handle({ method: 'GET', url: path, headers: { host: 'localhost:1234', 'x-hub-review': '1' },
      socket: { localPort: 1234, remoteAddress: '127.0.0.1' } }, {
      setHeader(name, value) { headers[name.toLowerCase()] = value; }, writeHead(code) { status = code; }, end() {},
    });
    return { status, headers };
  };
  const tasksResponse = await request('/api/tasks');
  assert.equal(tasksResponse.status, 200);
  assert.equal(tasksResponse.headers['x-hub-local-review-repo'], repository);
  assert.deepEqual(calls, []);
  const files = number => `/local-review/api/github-review-files?pr=${number}&baseSha=${'b'.repeat(40)}&headSha=${'a'.repeat(40)}&installationId=10&repositoryId=20&ownerId=30&pullId=40`;
  for (const path of ['/local-review/api/github-review?pr=44', files(44)]) {
    calls.length = 0;
    assert.equal((await request(path)).status, 200, path);
    assert.deepEqual(calls, [path.slice('/local-review'.length)]);
  }
  for (const path of ['/local-review/api/github-review?pr=45', '/local-review/api/github-review?pr=46',
    files(45), files(46)]) {
    calls.length = 0;
    assert.equal((await request(path)).status, 404, path);
    assert.deepEqual(calls, [], path);
  }
  for (const path of ['/local-review/api/github-review?pr=044', '/local-review/api/github-review?pr=44&pr=44',
    files(44) + '&pr=44', files(44).replace('pullId=40', 'pullId=040'), '/local-review/api/github-review-files?pr=44']) {
    calls.length = 0;
    assert.ok([400, 404].includes((await request(path)).status), path);
    assert.deepEqual(calls, [], path);
  }
});

test('only canonical pull URLs for the configured repository qualify', () => {
  assert.equal(localReviewPullNumber(sourceUrl, repository), 44);
  assert.equal(localReviewPullNumber(sourceUrl, null), null);
  for (const invalid of [
    sourceUrl.replace('https:', 'http:'),
    sourceUrl.replace('github.com', 'github.com.evil.test'),
    sourceUrl.replace('github.com', 'github.com:443'),
    sourceUrl.replace('github.com', 'user@github.com'),
    sourceUrl.replace(repository, 'Xpotato1024/Other'),
    sourceUrl.replace('/44', '/044'),
    sourceUrl.replace('/44', '/%34%34'),
    sourceUrl.replace('/44', '/9007199254740992'),
    `${sourceUrl}/`, `${sourceUrl}?x=1`, `${sourceUrl}#files`, `${sourceUrl}\n`,
  ]) assert.equal(localReviewPullNumber(invalid, repository), null, invalid);
});

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('the desk advertises and serves only matching task review links when enabled', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hub-review-bridge-'));
  const dataPath = join(directory, 'tasks.json');
  t.after(async () => {
    await rm(dataPath, { force: true });
    await rmdir(directory);
  });
  const at = '2026-01-01T00:00:00.000Z';
  const task = {
    id: 'review-task', project: 'Hub', title: 'Review', status: '未確認', nextAction: 'Read',
    owner: 'Owner', deadline: null, updatedAt: at, verifiedAt: null, sourceUrl,
    progressThread: null, progressRef: null, notes: '', completionNote: '',
  };
  const otherTask = { ...task, id: 'other-task', sourceUrl: sourceUrl.replace(repository, 'Xpotato1024/Other') };
  await writeFile(dataPath, JSON.stringify({
    schemaVersion: 1, revision: 1, seededAt: at, updatedAt: at, sourceNote: 'Fixture', sourceThread: null,
    tasks: [task, otherTask], history: [],
  }));

  const calls = [];
  const enabled = await listen(t, createServer(dataPath, {
    reviewRepo: repository,
    reviewHandler(req, res, target) {
      calls.push([req.method, req.url, target]);
      res.end('overview');
    },
  }));
  const tasksResponse = await fetch(`${enabled}/api/tasks`);
  assert.equal(tasksResponse.status, 200);
  const repoHeader = tasksResponse.headers.get('X-Hub-Local-Review-Repo');
  assert.equal(repoHeader, repository);
  const { tasks } = await tasksResponse.json();
  const href = localReviewHref(tasks[0], repoHeader);
  assert.equal(href, '/local-review/review.html?source=github&pr=44&task=review-task');
  assert.equal(localReviewHref(tasks[1], repoHeader), null);
  assert.deepEqual(calls, []);

  assert.equal(await (await fetch(enabled + href)).text(), 'overview');
  assert.equal((await fetch(enabled + href, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(enabled + href.replace('pr=44', 'pr=45'))).status, 404);
  assert.equal((await fetch(enabled + href.replace('review-task', 'other-task'))).status, 404);
  assert.equal((await fetch(enabled + href.replace('review-task', 'missing-task'))).status, 404);
  assert.equal((await fetch(`${enabled}${href}&task=review-task`)).status, 400);
  assert.equal((await fetch(enabled + href, { method: 'POST' })).status, 405);
  for (const path of ['/local-review/ui-source.json', '/local-review/adapters/ui-fixture.mjs']) {
    assert.equal((await fetch(enabled + path)).status, 404, path);
  }
  const ciPath = '/local-review/api/github-review?pr=44';
  assert.equal(await (await fetch(enabled + ciPath)).text(), 'overview');
  assert.deepEqual(calls, [
    ['GET', href, href.slice('/local-review'.length)],
    ['HEAD', href, href.slice('/local-review'.length)],
    ['GET', ciPath, '/api/github-review?pr=44'],
  ]);

  const disabled = await listen(t, createServer(dataPath));
  const defaultTasks = await fetch(`${disabled}/api/tasks`);
  assert.equal(defaultTasks.status, 200);
  const absentRepo = defaultTasks.headers.get('X-Hub-Local-Review-Repo');
  assert.equal(absentRepo, null);
  assert.equal(localReviewHref((await defaultTasks.json()).tasks[0], absentRepo), null);
  assert.equal((await fetch(disabled + href)).status, 404);
});
