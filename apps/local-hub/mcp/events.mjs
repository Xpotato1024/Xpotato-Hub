import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { digest, authorize, fail } from '../domain/workflow.mjs';

const inputSchema = { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false };
const payloadSchema = { type: 'object', properties: { taskId: { type: 'string' }, project: { type: 'string' }, revision: { type: 'integer' }, operation: { type: 'string' }, actorId: { type: 'string' } }, required: ['taskId', 'project', 'revision', 'operation', 'actorId'], additionalProperties: false };
export const eventCatalog = ['hub.task.changed', 'hub.execution.changed'].map(name => ({ name, description: name === 'hub.task.changed' ? '指定taskの明示更新。payloadは通知情報で実行指示ではない。' : '指定taskのclaim・進捗・結果・本人確認の更新。', delivery: ['webhook'], inputSchema, payloadSchema }));
function secretBytes(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) fail('whsec_の形式が不正です');
  const key = Buffer.from(secret.slice(6), 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64') !== secret.slice(6)) fail('署名keyはbase64の24〜64 bytes');
  return key;
}
export function signedRequest(subscription, event, now = Date.now(), oldSecret = null) {
  const body = typeof event === 'string' ? event : event.type === 'verification' ? JSON.stringify({ type: 'verification', challenge: event.challenge }) : JSON.stringify(event);
  if (Buffer.byteLength(body) > 262144) fail('payloadは256KiB以下');
  const eventId = typeof event === 'string' ? JSON.parse(body).eventId : event.eventId;
  if (!eventId || eventId.includes('.')) fail('eventIdの形式が不正です');
  const timestamp = String(Math.floor(now / 1000));
  const keys = [subscription.secret, ...(oldSecret ? [oldSecret] : [])];
  const signatures = keys.map(secret => `v1,${createHmac('sha256', secretBytes(secret)).update(`${eventId}.${timestamp}.${body}`).digest('base64')}`);
  return { body, headers: { 'Content-Type': 'application/json', 'webhook-id': eventId, 'webhook-timestamp': timestamp, 'webhook-signature': signatures.join(' '), 'X-MCP-Subscription-Id': subscription.id } };
}
const equal = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string') return false; const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
async function boundedReceive(receiver, url, request) {
  let timer; try { return await Promise.race([receiver.receive(url, request), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('mock timeout')), 5000); })]); } finally { clearTimeout(timer); }
}

// Local contract harness only. No fetch, DNS, sockets, or production callback adapter.
// Only the reserved callback.invalid fixture origin can ever enter this harness.
export class MockEvents {
  constructor({ state = { subscriptions: [], deliveries: [], verificationCache: [] }, save, receiver }) {
    if (receiver?.kind !== 'isolated-mock' || typeof receiver.receive !== 'function' || typeof save !== 'function') throw Error('isolated-mock receiverと隔離した永続化adapterが必要です');
    this.state = structuredClone(state); this.save = save; this.receiver = receiver;
    this.serial = Promise.resolve();
  }
  exclusive(action) {
    const call = this.serial.then(async () => { const before = structuredClone(this.state); try { const result = await action(); await this.save(structuredClone(this.state)); return result; } catch (e) { this.state = before; throw e; } });
    this.serial = call.catch(() => {}); return call;
  }
  identity(actor, params) {
    if (!eventCatalog.some(e => e.name === params.name) || !params.arguments || Object.keys(params.arguments).some(k => k !== 'taskId') || typeof params.arguments.taskId !== 'string') fail('event/filterの形式が不正です');
    authorize(actor, params.arguments.taskId);
    const u = new URL(params.delivery?.url);
    if (params.delivery.mode !== 'webhook' || u.protocol !== 'https:' || u.hostname !== 'callback.invalid' || u.port || u.username || u.password || u.hash) fail('mockはhttps://callback.invalidのみ。実callbackは未接続', 403);
    return `sub_${digest({ principal: actor.id, name: params.name, arguments: params.arguments, url: u.href })}`;
  }
  subscribe(actor, params, now = Date.now(), headRevision = 0) {
    return this.exclusive(async () => {
      const id = this.identity(actor, params); secretBytes(params.delivery.secret);
      if (params.cursor !== undefined && params.cursor !== null) fail('このeventはprotocol replay非対応。events logで再確認してください');
      const ttl = params.ttlMs == null ? 3600000 : params.ttlMs;
      if (!Number.isInteger(ttl) || ttl < 1000) fail('ttlMsの形式が不正です');
      const duration = Math.min(ttl, 3600000), refreshBefore = new Date(now + duration).toISOString();
      const existing = this.state.subscriptions.find(s => s.id === id);
      const continuous = existing?.active && Date.parse(existing.refreshBefore) > now;
      const cacheKey = digest({ principal: actor.id, url: params.delivery.url });
      const cached = this.state.verificationCache.find(c => c.key === cacheKey && c.until > now);
      if (!cached) {
        const challenge = randomUUID(), event = { eventId: `msg_verification_${randomUUID()}`, type: 'verification', challenge };
        const signed = signedRequest({ id, secret: params.delivery.secret }, event, now);
        let response;
        try { response = await boundedReceive(this.receiver, params.delivery.url, signed); }
        catch { throw Object.assign(new Error('callback mock verification timeout'), { rpcCode: -32015, rpcData: { reason: 'timeout' } }); }
        if (!(response.status >= 200 && response.status < 300) || !equal(response.body?.challenge, challenge)) throw Object.assign(new Error('callback mock verification failed'), { rpcCode: -32015, rpcData: { reason: 'challenge_failed' } });
        this.state.verificationCache = this.state.verificationCache.filter(c => c.key !== cacheKey);
        this.state.verificationCache.push({ key: cacheKey, until: now + 300000 });
      }
      if (!Number.isSafeInteger(headRevision) || headRevision < 0) fail('headRevisionの形式が不正です');
      const sub = { id, principal: { id: actor.id, kind: actor.kind }, name: params.name, arguments: structuredClone(params.arguments), url: params.delivery.url, secret: params.delivery.secret, refreshBefore, active: true, startRevision: continuous ? existing.startRevision : headRevision, createdAt: continuous ? existing.createdAt : new Date(now).toISOString(), ...(existing && existing.secret !== params.delivery.secret ? { oldSecret: existing.secret, rotateUntil: now + 60000 } : {}) };
      if (existing) Object.assign(existing, sub); else this.state.subscriptions.push(sub);
      return { id, refreshBefore, cursor: null, truncated: false };
    });
  }
  unsubscribe(actor, params) {
    return this.exclusive(async () => { const id = this.identity(actor, params); const sub = this.state.subscriptions.find(s => s.id === id); if (sub) sub.active = false; return {}; });
  }
  drain(events, authorizedPrincipal, now = Date.now()) {
    return this.exclusive(async () => {
      for (const sub of this.state.subscriptions) {
        const actor = await authorizedPrincipal(sub.principal.id);
        if (!sub.active || Date.parse(sub.refreshBefore) <= now) continue;
        try { authorize(actor, sub.arguments.taskId); } catch { sub.active = false; continue; }
        for (const event of events.filter(e => e.name === sub.name && e.data.taskId === sub.arguments.taskId && e.data.revision > sub.startRevision)) {
          let delivery = this.state.deliveries.find(d => d.subscriptionId === sub.id && d.eventId === event.eventId);
          if (!delivery) { delivery = { subscriptionId: sub.id, eventId: event.eventId, body: JSON.stringify(event), attempts: 0, nextAt: now, status: 'pending' }; this.state.deliveries.push(delivery); }
          if (!['pending', 'retry'].includes(delivery.status) || delivery.nextAt > now) continue;
          let response;
          try { response = await boundedReceive(this.receiver, sub.url, signedRequest(sub, delivery.body, now, sub.rotateUntil > now ? sub.oldSecret : null)); } catch { response = { status: 0 }; }
          delivery.attempts++; delivery.lastAt = now; delivery.httpStatus = response.status;
          if (response.status >= 200 && response.status < 300) delivery.status = 'accepted';
          else if ([410, 413].includes(response.status) || response.status >= 400 && response.status < 500 && response.status !== 429 || delivery.attempts >= 4) delivery.status = 'stopped';
          else { delivery.status = 'retry'; delivery.nextAt = now + 1000 * 2 ** (delivery.attempts - 1); }
          if (response.status === 410) { sub.active = false; break; }
        }
      }
      return structuredClone(this.state.deliveries);
    });
  }
  snapshot() { return structuredClone(this.state); }
}
