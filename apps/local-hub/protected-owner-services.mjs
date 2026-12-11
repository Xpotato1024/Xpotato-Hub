import { types } from 'node:util';
import { createOwnerSession } from './owner-session.mjs';
import { createOwnerBootstrapClaimStore } from './owner-bootstrap-claim.mjs';

// Separable composition. The installer must supply a separately protected
// ingress, pinned operator verifier and protected stores. Normal CLI/SEA
// and the Tailnet viewer do not call this initializer or expose these methods.
export function createProtectedOwnerServices({ sessionConfiguration, resolveOwnerRequest, bootstrap } = {}) {
  if (typeof resolveOwnerRequest !== 'function' || types.isAsyncFunction(resolveOwnerRequest)) {
    throw new TypeError('Verified owner request resolver required');
  }
  if (bootstrap !== undefined && (typeof bootstrap.consumeVerifiedConsent !== 'function' ||
      types.isAsyncFunction(bootstrap.consumeVerifiedConsent))) {
    throw new TypeError('Independently verified bootstrap consent required');
  }
  const session = createOwnerSession(sessionConfiguration);
  const claims = bootstrap === undefined ? null : createOwnerBootstrapClaimStore(
    bootstrap.ownerStoreLock, bootstrap.deployment, undefined, bootstrap.monotonicNow,
    bootstrap.consumeVerifiedConsent);
  const expectedOrigin = sessionConfiguration.origin;
  const headers = { 'cache-control':'no-store', 'content-type':'application/json; charset=utf-8',
    'x-content-type-options':'nosniff', 'referrer-policy':'no-referrer',
    'content-security-policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'" };

  function ownerSelf(req,res) {
    const reply=(status,body,extra={})=>{res.writeHead(status,{...headers,...extra});res.end(body);};
    if (req.method!=='GET') return reply(405,'', {allow:'GET'});
    // An absent Origin on a same-origin navigation is allowed only because
    // the transport resolver independently binds the effective HTTPS origin.
    if ((req.headers.origin !== undefined && req.headers.origin !== expectedOrigin) ||
        (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site']))) {
      return reply(403,'');
    }
    try {
      const resolution=resolveOwnerRequest(req);
      if(types.isPromise(resolution)) Promise.prototype.then.call(resolution,undefined,()=>{});
      if (!resolution || resolution.origin!==expectedOrigin) return reply(403,'');
      const self=session.read(resolution.context,resolution.sessionId);
      if (!self) return reply(403,'');
      return reply(200,JSON.stringify(self));
    } catch {
      return reply(403,'');
    }
  }

  return Object.freeze({
    ownerSelf, beginOwnerSession:session.begin, finishOwnerSession:session.finish,
    logoutOwnerSession:session.logout, stopOwnerSessions:session.stop,
    issueBootstrap: receipt=>claims?.issue(receipt),
    consumeBootstrap: (claim,recipient,writeCredential)=>claims?.consume(claim,recipient,writeCredential) ?? false,
  });
}
