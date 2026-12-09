import { lstatSync, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { fields, fail, MAX_BODY } from '../local-runner/protocol.mjs';
import { hostMemoryTask } from '../local-runner/host-memory-task.mjs';
import { localPath } from './device-profiles.mjs';

function databaseUrl(path, snapshotPath, readOnly) {
  if (!localPath(path) || !lstatSync(path).isFile()) throw new Error();
  const resolved = realpathSync(path);
  if (!localPath(resolved)) throw new Error();
  if (localPath(snapshotPath)) {
    const snapshot = statSync(snapshotPath, { throwIfNoEntry: false });
    const live = statSync(resolved);
    if (snapshot && (realpathSync(snapshotPath) === resolved
      || (snapshot.ino !== 0 && snapshot.dev === live.dev && snapshot.ino === live.ino))) throw new Error();
  }
  // Never initialize a missing database or run Runner schema migrations here.
  return pathToFileURL(resolved).href + (readOnly ? '?mode=ro' : '?mode=rw');
}

async function readCommand(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) fail(413, '入力が大きすぎます');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    fail(400, 'UTF-8 の JSON を指定してください');
  }
}

export async function manageSchedules(req, path, snapshotPath, scheduleId = null) {
  const readOnly = req.method === 'GET';
  const origin = req.headersDistinct.origin ?? [];
  const site = req.headersDistinct['sec-fetch-site'] ?? [];
  if (req.headersDistinct.host?.length !== 1 || origin.length > 1 || site.length > 1
    || (site.length && !['same-origin', 'none'].includes(site[0]))
    || ((origin.length || !readOnly) && origin[0] !== `http://${req.headers.host}`)) {
    fail(403, '同じ localhost の画面から操作してください');
  }
  if (path === undefined) {
    if (readOnly) return { status: 'not-configured' };
    fail(503, '定期実行の保存先が未設定です');
  }
  let command;
  let exactPlan;
  if (!readOnly) {
    const contentType = req.headersDistinct['content-type'];
    if (contentType?.length !== 1 || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(contentType[0])) {
      fail(415, 'application/json を指定してください');
    }
    command = await readCommand(req);
    if (req.method === 'POST') {
      const scheduleFields = ['scheduleId', 'runner', 'firstUtc', 'intervalSeconds'];
      if (command?.taskKind !== undefined || command?.planRevision !== undefined) {
        fields(command, [...scheduleFields, 'taskKind', 'planRevision']);
        if (command.taskKind !== hostMemoryTask.kind || command.planRevision !== hostMemoryTask.planRevision) {
          fail(400, '未対応の定期実行プランです');
        }
        exactPlan = { kind: hostMemoryTask.kind, planRevision: hostMemoryTask.planRevision };
      } else {
        fields(command, scheduleFields);
      }
    } else {
      fields(command, ['scheduleId']);
    }
  }
  let hub;
  try {
    const { openHub } = await import('../local-runner/storage.mjs');
    hub = openHub(databaseUrl(path, snapshotPath, readOnly), Date.now, { existing: true, readOnly });
    if (readOnly) {
      if (scheduleId === null) {
        const overview = hub.scheduleOverview();
        return {
          status: 'ready',
          ...overview,
          ...(overview.hostMemoryRunners && {
            hostMemoryPlan: { taskKind: hostMemoryTask.kind, planRevision: hostMemoryTask.planRevision },
          }),
        };
      }
      return { status: 'ready', occurrences: hub.scheduleHistory(scheduleId) };
    }
    const { runner, firstUtc, intervalSeconds } = command;
    return req.method === 'POST'
      ? hub.createSchedule(command.scheduleId, runner, firstUtc, intervalSeconds, exactPlan)
      : hub.disableSchedule(command.scheduleId);
  } catch (error) {
    if (readOnly && hub && scheduleId !== null && error.status === 404) fail(404, '予定が見つかりません');
    if (!readOnly && hub && [400, 403, 404, 409].includes(error.status)) throw error;
    fail(503, 'Runner の定期実行データベースを利用できません。設定を確認し、再試行してください');
  } finally {
    hub?.close();
  }
}
