import {isDeepStrictEqual} from 'node:util';

const limit = 128;
const id = value => typeof value === 'string' && value.length > 0 && value === value.trim() && !value.includes('*');
const bounded = value => Array.isArray(value) && value.length <= limit;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Readers are host-owned capabilities. current() must affirm the same scoped resource.
export function createAssignmentSnapshotReader({projectId, readRoster, readPlan, readObservation, clock} = {}) {
  if (!id(projectId) || [readRoster, readPlan, readObservation, clock].some(fn => typeof fn !== 'function')) {
    throw new TypeError('Assignment snapshot requires scoped host readers and a clock');
  }
  return async function readAssignmentSnapshot(selector) {
    if (selector?.projectId !== projectId || !timestamp(selector.revision) || !bounded(selector.taskIds) ||
        !selector.taskIds.length || !Array.from(selector.taskIds).every(id) || new Set(selector.taskIds).size !== selector.taskIds.length) {
      throw new Error('Invalid assignment snapshot selection');
    }
    const request = Object.freeze({projectId, revision:selector.revision, taskIds:Object.freeze([...selector.taskIds])});
    const handles = [];
    const valid = ({handle, validUntilMs}, now) => timestamp(now) && now < validUntilMs &&
      handle.validUntilMs === validUntilMs && handle.projectId === projectId && handle.revision === request.revision;
    const check = async () => {
      // ロールの権限は、計画と観測の非同期確認が終わってから再確認する。
      for (const entry of handles.toReversed()) {
        if (!valid(entry, clock()) || await entry.handle.current() !== true) {
          throw new Error('Assignment snapshot unavailable');
        }
      }
      const now = clock();
      if (!timestamp(now) || handles.some(entry => !valid(entry, now))) throw new Error('Assignment snapshot unavailable');
    };
    for (const read of [readRoster, readPlan, readObservation]) {
      await check();
      const handle = await read(request);
      if (!handle || handle.projectId !== projectId || handle.revision !== request.revision ||
          !timestamp(handle.validUntilMs) || typeof handle.current !== 'function') throw new Error('Assignment snapshot unavailable');
      handles.push({handle, validUntilMs:handle.validUntilMs});
      await check();
    }
    // Clone JSON data so the validated view cannot change after publication.
    const copy = value => {
      const result = JSON.parse(JSON.stringify(value));
      // JSON serialization must not turn malformed source evidence into valid data.
      if (!isDeepStrictEqual(value, result)) throw new Error('Assignment snapshot unavailable');
      return result;
    };
    const values = handles.map(({handle}) => handle.value);
    if (!values.every(bounded)) throw new Error('Assignment snapshot unavailable');
    const [roster, plan, observation] = values.map(copy);
    if (!bounded(roster) || !bounded(plan) || !bounded(observation) || plan.length !== request.taskIds.length ||
        plan.some(row => !row || row.projectId !== projectId || !id(row.id) || !bounded(row.dependencyIds) ||
          !row.dependencyIds.every(id)) || new Set(plan.map(row => row.id)).size !== plan.length ||
        plan.some(row => !request.taskIds.includes(row.id))) throw new Error('Assignment snapshot unavailable');
    await check();
    return freeze({project:{projectId, actors:roster}, revision:request.revision,
      validUntilMs:Math.min(...handles.map(entry => entry.validUntilMs)),
      tasks:plan, observations:observation, revalidate:async () => { try { await check(); return true; } catch { return false; } }});
  };
}
