import { createHash } from 'node:crypto';

export const RESEARCH_EVIDENCE_SUMMARY_PROFILE = 'research-evidence-summary-v1';
const declaredUnits = new Set(['newton','millimetre','second','unitless','synthetic-unit']);
const MAX_BYTES = 16_384;
const MAX_ROWS = 256;
const MAX_ABSOLUTE_MILLIUNITS = 1_000_000_000;
const header = 'trial_id,value_milliunit';
const boundKeys = ['profile','slot','measurementId','unit','taskId','runId','assignmentId','fence','inputSha256'];
const id = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/u.test(value);
const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const positiveSafeInt = value => Number.isSafeInteger(value) && value > 0;
const denied = Object.freeze({state:'not-authorized'});
const invalid = Object.freeze({state:'invalid-evidence'});

function exactData(source, keys) {
  if (!source || typeof source !== 'object' || Object.getPrototypeOf(source) !== Object.prototype ||
      Reflect.ownKeys(source).length !== keys.length) return null;
  const entries = [];
  for (const key of keys) {
    const item = Object.getOwnPropertyDescriptor(source,key);
    if (!item?.enumerable || !Object.hasOwn(item,'value')) return null;
    entries.push([key,item.value]);
  }
  return Object.fromEntries(entries);
}

// This pure dry-run has no path, file open, network, claim, receipt or persistence.
// A future trusted caller must independently obtain the current exact scope and
// lease, supply this host-provided byte snapshot and revalidate authority before
// adopting any result. Caller-provided copies are not grants. Results are not
// evidence of execution or acceptance; repeated calls cannot resume a lease.
export function matchResearchEvidenceScope(request, activeScope, nowMs) {
  try {
    const r = exactData(request,boundKeys);
    const s = exactData(activeScope,[...boundKeys,'leaseExpiresAtMs']);
    if (!r || !s || !positiveSafeInt(nowMs) || !positiveSafeInt(s.leaseExpiresAtMs) ||
        nowMs >= s.leaseExpiresAtMs || r.profile !== RESEARCH_EVIDENCE_SUMMARY_PROFILE ||
        !id(r.slot) || !id(r.measurementId) || !declaredUnits.has(r.unit) || !id(r.taskId) || !id(r.runId) || !id(r.assignmentId) ||
        !positiveSafeInt(r.fence) || !sha(r.inputSha256) ||
        boundKeys.some(key=>r[key] !== s[key])) return null;

    return Object.freeze(r);
  } catch { return null; }
}

export function summarizeResearchEvidenceDryRun(request, activeScope, bytes, nowMs) {
  const r = matchResearchEvidenceScope(request,activeScope,nowMs);
  if (!r) return denied;
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_BYTES) return invalid;
    const snapshot = Uint8Array.from(bytes);
    const inputSha256 = createHash('sha256').update(snapshot).digest('hex');
    if (inputSha256 !== r.inputSha256) return invalid;
    const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(snapshot);
    // Input values are thousandths of the explicitly declared sourceUnit.
    // Canonical LF-only format, integer milliunits, no quoting, headings, blank
    // rows, implicit conversion, guessed thesis units, or statistical inference.
    const lines = text.split('\n');
    if (lines.at(-1) !== '') return invalid;
    lines.pop();
    if (lines.shift() !== header || !lines.length || lines.length > MAX_ROWS) return invalid;
    const seen = new Set();
    let minimum = Infinity, maximum = -Infinity, total = 0;
    for (const line of lines) {
      const match = /^([a-z0-9][a-z0-9_-]{0,39}),(0|-?[1-9][0-9]{0,9})$/u.exec(line);
      if (!match || seen.has(match[1])) return invalid;
      const value = Number(match[2]);
      if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_ABSOLUTE_MILLIUNITS) return invalid;
      seen.add(match[1]);
      minimum = Math.min(minimum,value);
      maximum = Math.max(maximum,value);
      total += value;
    }
    // Mean is an exact rational; never quietly round or interpret these trial
    // rows as participants or independent measurements in a real experiment.
    return Object.freeze({
      state:'dry-run-summary',
      schema:'declared-trial-aggregate-v1',
      sourceUnit:r.unit,
      inputSha256,
      aggregate:Object.freeze({
        count:lines.length, minimumMilliunits:minimum, maximumMilliunits:maximum,
        sumMilliunits:total,
        meanMilliunits:Object.freeze({numerator:total,denominator:lines.length})
      })
    });
  } catch { return invalid; }
}

// Validate one canonical aggregate for durable binding and protected reads.
export function normalizeResearchAggregate(value) {
  try {
    const v = exactData(value,[
      'unit','count','minimumMilliunits','maximumMilliunits','sumMilliunits','meanMilliunits'
    ]);
    if (!v || !declaredUnits.has(v.unit)) return null;
    const mean = exactData(v.meanMilliunits,['numerator','denominator']);
    const {count,minimumMilliunits:min,maximumMilliunits:max,sumMilliunits:sum}=v;
    if (!mean || !positiveSafeInt(count) || count > MAX_ROWS ||
        ![min,max,sum].every(n=>Number.isSafeInteger(n) && !Object.is(n,-0)) ||
        Math.abs(min) > MAX_ABSOLUTE_MILLIUNITS || Math.abs(max) > MAX_ABSOLUTE_MILLIUNITS || min > max ||
        (count === 1 ? min !== max || sum !== min : sum < min * (count-1) + max || sum > max * (count-1) + min) ||
        mean.numerator !== sum || Object.is(mean.numerator,-0) || mean.denominator !== count) return null;
    return Object.freeze({...v, meanMilliunits:Object.freeze(mean)});
  } catch { return null; }
}

// A digest is integrity evidence, not authority to view or accept an aggregate.
export function bindResearchAggregate(value, expectedUnit, inputSha256) {
  try {
    const aggregate=normalizeResearchAggregate(value);
    if (!aggregate || aggregate.unit!==expectedUnit || !sha(inputSha256)) return null;
    const resultDigest = createHash('sha256').update(
      JSON.stringify(['research-aggregate-record-v1',RESEARCH_EVIDENCE_SUMMARY_PROFILE,inputSha256,aggregate])
    ).digest('hex');
    return Object.freeze({aggregate,resultDigest});
  } catch { return null; }
}
