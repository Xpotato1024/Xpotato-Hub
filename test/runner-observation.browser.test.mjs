import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createRegisteredRunnerObservation } from '../apps/local-hub/domain/registered-runner-observation.mjs';
import { createServer } from '../apps/local-hub/server.mjs';
import { writeData } from '../apps/local-hub/storage/store.mjs';
import { createObservationChannel } from '../apps/local-runner/observation-transport.mjs';
import { openHub } from '../apps/local-runner/storage.mjs';
import { seed } from './fixture.mjs';

const { HUB_QA_EDGE, HUB_QA_PLAYWRIGHT } = process.env;
test('phone management UI shows verified endpoint count, not mere registration', {
  skip: !(HUB_QA_EDGE && HUB_QA_PLAYWRIGHT), timeout: 25_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-endpoint-observation-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const dataPath = join(dir, 'tasks.json'), registryPath = join(dir, 'runner.sqlite');
  await writeData(dataPath, structuredClone(seed));
  const at = Date.now();
  const registry = openHub(registryPath, () => at);
  for (const runnerId of ['fixture-observed', 'fixture-registered']) {
    const id = { fingerprint:'fingerprint-' + runnerId, validFrom:at - 1000, validTo:at + 60000 };
    registry.join(id, registry.invite(runnerId).token);
    registry.approve(runnerId, id.fingerprint);
  }
  registry.close();
  const observation = createRegisteredRunnerObservation({
    withRunningObservation(peer, binding, cb) {
      return cb({ workId:binding.runId, expiresAtMs:at + 60000, runnerId:peer.runnerId });
    },
  }, { staleAfterMs:30000, challengeTtlMs:1000 }, Date.now);
  const server = createServer(dataPath, { runnerSnapshotPath:registryPath,
    readEndpointObservationCounts:observation.readEndpointObservationCounts });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { chromium } = await import(pathToFileURL(HUB_QA_PLAYWRIGHT));
  const browser = await chromium.launch({ executablePath:HUB_QA_EDGE, headless:true,
    args:['--disable-background-networking','--disable-component-update','--disable-sync'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport:{ width:390,height:844 }, serviceWorkers:'block' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  const page = await context.newPage();
  const binding = { taskId:'fixture-task', attemptId:'fixture-attempt', runId:'fixture-run', fence:1 };
  const identity = { runnerId:'fixture-observed' };
  const socket = new EventEmitter();
  t.after(() => socket.emit('close'));
  const observe = createObservationChannel(observation.withReceiver);
  const challenge = observe(identity, socket, { action:'challenge', ...binding });
  assert.deepEqual(observe(identity, socket, { action:'receipt', ...binding, ...challenge, kind:'spawned', seq:1 }), { accepted:true });
  async function view() {
    await page.goto(origin + '/management');
    const observed = page.locator('[data-device="fixture-observed"]');
    const registered = page.locator('[data-device="fixture-registered"]');
    await observed.waitFor();
    await registered.waitFor();
    for (const card of [observed, registered]) await card.locator('summary').click();
    return Promise.all([observed, registered].map(card => card.locator('.management-observation-count').textContent()));
  }
  const [active, noReceipt] = await view();
  assert.match(active, /: 1 /u);
  assert.doesNotMatch(noReceipt, /: [01] /u);
  socket.destroyed = true;
  const [disconnected, unobserved] = await view();
  assert.match(disconnected, /: 0 /u);
  assert.equal(unobserved, noReceipt);
});
