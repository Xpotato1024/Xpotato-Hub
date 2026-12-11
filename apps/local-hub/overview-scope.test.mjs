import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createServer } from './server.mjs';
import { writeData } from './storage/store.mjs';

const projectId = name => 'hub-project-' + createHash('sha256').update(name).digest('hex');

test('表示対象を絞っても旧タスクは原本とローカルの読み取りに残る', async () => {
  const parent = await realpath(tmpdir());
  const work = await mkdtemp(join(parent, 'hub-overview-scope-'));
  const file = join(work, 'tasks.json');
  const at = new Date().toISOString();
  const tasks = ['Active A','Old','Active B'].map((project,i) => ({
    id: 'fixture-' + i, project, title: 'Visible task ' + i, status: '未確認',
    owner: 'Fixture', nextAction: 'Check', deadline: null, updatedAt: at, verifiedAt: null,
    sourceUrl: null, progressThread: null, progressRef: null, notes: '', completionNote: '',
  }));
  const ledger = {schemaVersion:1, revision:1, seededAt:at, updatedAt:at,
    sourceNote:'Synthetic', sourceThread:null, tasks, history:[]};
  try {
    await writeData(file,ledger);
    assert.throws(() => createServer(file,{overviewProjectIds:'malformed'}),/HUB_LOCAL_OVERVIEW_PROJECT_IDS/);
    for (const [scope,projects] of [[undefined,['Active A','Old','Active B']],
      [[projectId('Active A'), projectId('Active B')].join(','),['Active A','Active B']],
      [projectId('Not present'),[]]]) {
      const server = createServer(file,{overviewProjectIds:scope});
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      const base = 'http://127.0.0.1:' + server.address().port;
      try {
        const visible = await fetch(base + '/project/ui-source.json');
        assert.equal(visible.status, 200);
        const source = await visible.json();
        assert.deepEqual(source.catalog.projects.map(x => x.name),projects);
        assert.deepEqual(source.catalog.tasks.map(x => x.id),
          tasks.filter(x => projects.includes(x.project)).map(x => x.id));
        const all = await (await fetch(base + '/api/tasks')).json();
        assert.equal(all.revision,1);
        assert.deepEqual(all.tasks,tasks);
      } finally { await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())); }
    }
  } finally {
    assert.equal(dirname(await realpath(work)),parent);
    await rm(work,{recursive:true,force:true});
  }
});
