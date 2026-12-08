import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fail, fields } from '../local-runner/protocol.mjs';
import { PROVIDER_OBSERVATION_MAX_AGE_MS } from '../local-runner/provider-observations.mjs';
import { PROVIDER_RELEASE_CATALOG } from '../local-runner/provider-release-catalog.mjs';

const targets = ['runnerId', 'endpointId', 'profileId'];
const accounts = new Set(['account-verified', 'auth-required', 'auth-rejected', 'unknown']);
const sameRecord = (left, right) => left && right && Object.keys(left).every(key => left[key] === right[key]);
const isFresh = (slot, now = Date.now()) => slot.started <= now && now < slot.expires &&
  performance.now() < slot.monotonicDeadline;

// This listener has one protected target. At most one ticket or observation
// per supported provider is retained, with neither persisted across restarts.
export function createProviderObservationInbox({ fingerprint, readLaunch, readGrants, isRegistered }) {
  const slots = new Map();

  async function authority(provider) {
    const record = await readLaunch();
    if (!record) return;
    const grants = await readGrants(provider, record);
    if (![grants?.setup, grants?.account].every(deadline => Number.isSafeInteger(deadline) && deadline > Date.now()) ||
        !sameRecord(record, await readLaunch())) return;
    return { record, grants };
  }

  async function receive(identity, body) {
    if (identity.fingerprint !== fingerprint) fail(403, 'Runner is not authorized');
    const { phase, provider } = body ?? {};
    const release = PROVIDER_RELEASE_CATALOG.find(item => item.provider === provider && item.provider !== 'codex');
    if (!release || !['begin', 'finish'].includes(phase)) fail(400, 'Invalid provider observation');
    if (phase === 'begin') {
      fields(body, ['phase', 'provider', ...targets, 'version', 'digest']);
      if (body.version !== release.version || body.digest !== release.digest) fail(400, 'Invalid provider release');
      const current = await authority(provider);
      if (!current || !targets.every(key => current.record[key] === body[key]) || !isRegistered(identity, current.record)) {
        fail(403, 'Provider observation is not authorized');
      }
      const started = Date.now();
      const expires = Math.min(started + PROVIDER_OBSERVATION_MAX_AGE_MS, current.grants.setup, identity.validTo);
      if (started >= Math.min(expires, current.grants.account)) fail(403, 'Provider observation is not authorized');
      const ticket = randomUUID();
      slots.set(provider, { ...current, ticket, started, expires, monotonicDeadline: performance.now() + expires - started });
      return { ticket };
    }

    fields(body, ['phase', 'provider', 'ticket', 'installation', 'account']);
    const { ticket, installation, account } = body;
    if (!['installed', 'missing'].includes(installation) || !accounts.has(account) ||
        (installation === 'missing' && account !== 'unknown')) fail(400, 'Invalid provider observation state');
    const slot = slots.get(provider);
    if (!slot?.ticket || slot.ticket !== ticket) fail(403, 'Provider observation ticket unavailable');
    // Consume before awaiting, so a duplicate completion cannot publish. A
    // newer begin, a read that invalidates this slot, or close wins the race.
    delete slot.ticket;
    const current = await authority(provider);
    if (!current || slots.get(provider) !== slot || !sameRecord(slot.record, current.record) ||
        !sameRecord(slot.grants, current.grants) || !isFresh(slot) || Date.now() >= slot.grants.account ||
        !isRegistered(identity, current.record)) {
      fail(403, 'Provider observation is not authorized');
    }
    slot.result = { ...Object.fromEntries(targets.map(key => [key, current.record[key]])), provider, installation, account };
    return { recorded: true };
  }

  async function read(record) {
    const results = await Promise.all([...slots].map(async ([provider, slot]) => {
      if (!sameRecord(slot.record, record) || !isFresh(slot)) {
        if (slots.get(provider) === slot) slots.delete(provider);
        return;
      }
      if (!slot.result) return;
      const grants = await readGrants(provider, record).catch(() => undefined);
      if (slots.get(provider) !== slot) return;
      if (grants?.setup !== slot.grants.setup || !isFresh(slot)) {
        slots.delete(provider);
        return;
      }
      if (grants.account !== slot.grants.account || Date.now() >= slot.grants.account) slot.result.account = 'unknown';
      return slot;
    }));
    return () => results.filter(slot => slot && slots.get(slot.result.provider) === slot && isFresh(slot))
      .map(slot => ({ ...slot.result, account: Date.now() < slot.grants.account ? slot.result.account : 'unknown' }));
  }

  return { receive, read, clear: () => slots.clear() };
}
