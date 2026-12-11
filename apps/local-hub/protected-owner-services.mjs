import { types } from 'node:util';
import { normalizeResearchAggregate } from '../../packages/hub-contracts/research-evidence-summary.mjs';
import { createOwnerSession } from './owner-session.mjs';
import { canonicalOwnerBootstrapScope, createOwnerBootstrapClaimStore } from './owner-bootstrap-claim.mjs';

const scopeId=value=>typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{1,99}$/u.test(value);
function coarseAggregate(value,taskId,runId) {
  if(value?.taskId!==taskId || value.runId!==runId || value.state!=='pending-verification' ||
    value.kind!=='research-evidence-v1') return null;
  const record=normalizeResearchAggregate(value.aggregate);
  if(!record) return null;
  // Never serialize the callback object or any receipt/provenance metadata.
  const {unit,count,minimumMilliunits,maximumMilliunits,meanMilliunits}=record;
  return {unit,count,minimumMilliunits,maximumMilliunits,meanMilliunits};
}

// Separable composition. The installer must supply a separately protected
// ingress, pinned operator verifier and protected stores. Normal CLI/SEA
// and the Tailnet viewer do not call this initializer or expose these methods.
export function createProtectedOwnerServices({ sessionConfiguration, resolveOwnerRequest, bootstrap, researchPreview } = {}) {
  if (typeof resolveOwnerRequest !== 'function' || types.isAsyncFunction(resolveOwnerRequest)) {
    throw new TypeError('Verified owner request resolver required');
  }
  if (bootstrap === undefined && researchPreview!==undefined && (!researchPreview ||
      typeof researchPreview.readTask!=='function' || typeof researchPreview.readAggregate!=='function')) {
    throw new TypeError('Protected research preview callbacks required');
  }
  let verifiedScope, session, expectedOrigin;
  if (bootstrap !== undefined) {
    if (!bootstrap || typeof bootstrap !== 'object' || types.isProxy(bootstrap)) {
      throw new TypeError('Independently verified bootstrap consent required');
    }
    const deployment = Object.getOwnPropertyDescriptor(bootstrap, 'deployment');
    verifiedScope = deployment && Object.hasOwn(deployment, 'value') &&
      canonicalOwnerBootstrapScope(deployment.value);
    if (!verifiedScope || !sessionConfiguration || typeof sessionConfiguration !== 'object' ||
        types.isProxy(sessionConfiguration) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(sessionConfiguration))) {
      throw new TypeError('Owner session and bootstrap scope mismatch');
    }
    const fields = Object.getOwnPropertyDescriptors(sessionConfiguration);
    if (!Reflect.ownKeys(fields).every(key => Object.hasOwn(fields[key], 'value')) ||
        !['issuer', 'origin', 'rpID'].every(key => Object.hasOwn(fields, key) &&
          fields[key].value === verifiedScope[key])) throw new TypeError('Owner session and bootstrap scope mismatch');
    const snapshot = Object.freeze(Object.fromEntries(Reflect.ownKeys(fields).map(key => [key, fields[key].value])));
    session = createOwnerSession(snapshot);
    expectedOrigin = snapshot.origin;
    if (typeof bootstrap.consumeVerifiedConsent !== 'function' ||
        types.isAsyncFunction(bootstrap.consumeVerifiedConsent)) {
      throw new TypeError('Independently verified bootstrap consent required');
    }
  } else {
    session = createOwnerSession(sessionConfiguration);
    expectedOrigin = sessionConfiguration.origin;
  }
  if (bootstrap !== undefined && researchPreview!==undefined && (!researchPreview || typeof researchPreview.readTask!=='function' ||
      typeof researchPreview.readAggregate!=='function')) throw new TypeError('Protected research preview callbacks required');
  const claims = bootstrap === undefined ? null : createOwnerBootstrapClaimStore(
    bootstrap.ownerStoreLock, verifiedScope, undefined, bootstrap.monotonicNow,
    bootstrap.consumeVerifiedConsent);
  const headers = { 'cache-control':'no-store', 'content-type':'application/json; charset=utf-8',
    'x-content-type-options':'nosniff', 'referrer-policy':'no-referrer',
    'content-security-policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'" };

  const reply=(res,status,body='',extra={})=>{res.writeHead(status,{...headers,...extra});res.end(body);};
  const sameOrigin=req=>(req.headers.origin===undefined || req.headers.origin===expectedOrigin) &&
    (!req.headers['sec-fetch-site'] || ['same-origin','none'].includes(req.headers['sec-fetch-site']));
  function authenticate(req) {
    const resolved=resolveOwnerRequest(req);
    if(types.isPromise(resolved)){Promise.prototype.then.call(resolved,undefined,()=>{});return null;}
    if(resolved?.origin!==expectedOrigin) return null;
    const self=session.read(resolved.context,resolved.sessionId);
    return self ? {context:resolved.context,sessionId:resolved.sessionId,self} : null;
  }
  function ownerSelf(req,res) {
    if (req.method!=='GET') return reply(res,405,'', {allow:'GET'});
    // An absent Origin on a same-origin navigation is allowed only because
    // the transport resolver independently binds the effective HTTPS origin.
    if (!sameOrigin(req)) return reply(res,403);
    try {
      const owner=authenticate(req);
      return owner ? reply(res,200,JSON.stringify(owner.self)) : reply(res,403);
    } catch {return reply(res,403);}
  }

  // Optional protected host only. Selection/authorization and verified
  // aggregate are provided by trusted host callbacks, never by HTTP input.
  async function ownerResearchPreview(req,res) {
    if (req.method!=='GET') return reply(res,405,'',{allow:'GET'});
    if (!sameOrigin(req) || req.url?.includes('?')) return reply(res,403);
    try {
      const owner=authenticate(req);
      if(!owner) return reply(res,403);
      const context=Object.freeze({context:owner.context,self:owner.self});
      const current=()=> {
        const active=authenticate(req);
        return active?.context===owner.context && active?.sessionId===owner.sessionId;
      };
      const selected=await researchPreview.readTask(context);
      if(!current()) return reply(res,403);
      const taskId=selected?.taskId,runId=selected?.runId;
      if(!scopeId(taskId) || !scopeId(runId)) return reply(res,204);
      const output=await researchPreview.readAggregate(taskId,context);
      if(!current()) return reply(res,403);
      const latest=await researchPreview.readTask(context);
      if(!current()) return reply(res,403);
      const aggregate=latest?.taskId===taskId && latest.runId===runId
        ? coarseAggregate(output,taskId,runId) : null;
      return aggregate ? reply(res,200,JSON.stringify({taskId,kind:'research-evidence-v1',
        state:'pending-verification',aggregate})) : reply(res,204);
    } catch {return reply(res,403);}
  }

  return Object.freeze({
    ownerSelf,...(researchPreview!==undefined ? {ownerResearchPreview} : {}),beginOwnerSession:session.begin, finishOwnerSession:session.finish,
    logoutOwnerSession:session.logout, stopOwnerSessions:session.stop,
    issueBootstrap: receipt=>claims?.issue(receipt),
    consumeBootstrap: (claim,recipient,writeCredential)=>claims?.consume(claim,recipient,writeCredential) ?? false,
  });
}
