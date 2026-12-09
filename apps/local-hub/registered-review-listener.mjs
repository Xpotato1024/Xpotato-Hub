import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { fail, validCertificateFingerprint, validId, validProviderTargetId } from '../local-runner/protocol.mjs';
import { createRunnerServer } from '../local-runner/transport.mjs';
import { loadData } from './storage/store.mjs';
import { createCodexLogin } from './provider-codex-login.mjs';
import { createProviderObservationInbox } from './provider-observation-inbox.mjs';

/** @typedef {{port: number, key: string | undefined, cert: string | undefined}} RegisteredListenerSettings */

export function readRegisteredListenerSettings(env) {
  const { HUB_REVIEW_REGISTERED_PORT: port, HUB_REVIEW_REGISTERED_TLS_KEY: key,
    HUB_REVIEW_REGISTERED_TLS_CERT: cert } = env;
  return { port: /^(?:0|[1-9][0-9]{3,4})$/u.test(port ?? '') ? Number(port) : NaN, key, cert };
}

export function createRegisteredProviderStatusCheck(queue, { runner, fingerprint, readTarget }) {
  return async identity => {
    if (identity.fingerprint !== fingerprint) fail(403, 'Runner is not authorized');
    const enrollment = queue.status(identity);
    if (enrollment.runner !== runner || enrollment.state !== 'active') fail(403, 'Runner is not authorized');
    const target = await readTarget();
    // Recheck enrollment after the asynchronous read, even when the target
    // is null, so revocation during the read still applies.
    return queue.isWindowsProviderRegistered(identity, runner, target);
  };
}

export function createRegisteredProviderDiagnosticListener(queue, tls, pinnedTarget) {
  const { runnerId, endpointId, profileId, certificateFingerprint } = pinnedTarget ?? {};
  if (!validId(runnerId) || !validProviderTargetId(endpointId) ||
      !validProviderTargetId(profileId) || !validCertificateFingerprint(certificateFingerprint)) {
    throw new Error('Expected a pinned provider diagnostic target');
  }
  const target = Object.freeze({ runnerId, endpointId, profileId });
  return createRunnerServer(queue, tls, {
    registrationStatusOnly: true,
    checkProviderRegistration: createRegisteredProviderStatusCheck(queue, {
      runner: runnerId, fingerprint: certificateFingerprint, readTarget: () => target,
    }),
  });
}

/** @param {RegisteredListenerSettings} settings */
export function createRegisteredReviewListener(dataPath, {
  reviewIntake, openRegisteredQueue, providerRegistration, verifyCodexOwner, readBoundProviderObservations, providerOnly = false,
}, settings) {
  const { port, key, cert } = settings;
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535)) ||
      ![key, cert].every(path => /^[a-z]:[\\/][^:]+$/iu.test(path ?? '')) ||
      typeof openRegisteredQueue !== 'function' || (providerOnly
        ? !providerRegistration?.readLaunchRecord || typeof verifyCodexOwner !== 'function'
        : typeof reviewIntake?.checkReviewBridge !== 'function' || typeof reviewIntake.startRegisteredReconciliation !== 'function')) {
    throw new Error('Expected the local registered review listener configuration');
  }
  const queue = openRegisteredQueue();
  try {
    let codexLogin;
    const runnerCodexLogin = (identity, body) => {
      if (!codexLogin) fail(404, 'Runner route not found');
      return codexLogin.runner(identity, body);
    };
    const readTasks = () => loadData(dataPath);
    const transportOptions = {
      correctionOnly: true,
      providerOnly,
      get codexLogin() {
        if (providerRegistration && (verifyCodexOwner || codexLogin)) return runnerCodexLogin;
      },
      checkReviewBridge: !providerOnly ? (...args) => reviewIntake.checkReviewBridge(...args, readTasks) : undefined,
      checkProviderRegistration: providerRegistration && (providerOnly ? async identity => {
        const { runner, fingerprint } = providerRegistration;
        if (identity.fingerprint !== fingerprint) fail(403, 'Runner is not authorized');
        const enrollment = queue.status(identity);
        if (enrollment.runner !== runner || enrollment.state !== 'active') fail(403, 'Runner is not authorized');
        const record = await readProviderLaunchRecord();
        return record !== null && queue.isWindowsProviderRegistered(identity, runner, record);
      } : createRegisteredProviderStatusCheck(queue, {
        runner: providerRegistration.runner,
        fingerprint: providerRegistration.fingerprint,
        readTarget: () => providerRegistration.readSelector(),
      })),
      get providerObservation() { return inbox?.receive; },
    };
    const readEnrollment = providerRegistration && (async () => {
      const { runner, fingerprint, readSelector } = providerRegistration;
      const selector = await readSelector();
      const registration = queue.readWindowsProviderEnrollmentForDisplay(runner, fingerprint, selector);
      return registration === null ? null : { target: selector, registration };
    });
    // Bind the protected record to the live enrollment and the queue already
    // opened by this listener.
    const readProviderLaunchRecord = providerRegistration?.readLaunchRecord && (async () => {
      try {
        const record = await providerRegistration.readLaunchRecord();
        if (!record) return null;
        const target = await providerRegistration.readSelector();
        const { runner, fingerprint } = providerRegistration;
        if (!target || target.runnerId !== record.runnerId || target.endpointId !== record.endpointId ||
            target.profileId !== record.profileId || record.certificateFingerprint !== fingerprint ||
            record.queueId !== queue.correctionQueueId()) return null;
        return queue.readWindowsProviderEnrollmentForDisplay(runner, fingerprint, target) === 'active' ? record : null;
      } catch {
        return null;
      }
    });
    const inbox = !readBoundProviderObservations && readProviderLaunchRecord && providerRegistration.readObservationGrants ? createProviderObservationInbox({
      fingerprint: providerRegistration.fingerprint,
      readLaunch: readProviderLaunchRecord,
      readGrants: providerRegistration.readObservationGrants,
      isRegistered: (identity, record) => queue.isWindowsProviderRegistered(identity, record.runnerId, record),
    }) : undefined;
    const server = createRunnerServer(queue, { key: readFileSync(key), cert: readFileSync(cert) }, transportOptions);
    const readRegisteredProviderTarget = providerRegistration && (async () => {
      const enrollment = await readEnrollment();
      if (enrollment?.registration !== 'active') {
        inbox?.clear();
        return enrollment;
      }
      if (!providerRegistration.readSetupDeadline && !readBoundProviderObservations && !inbox) return enrollment;
      const provider = 'google-antigravity';
      const record = await readProviderLaunchRecord?.();
      if (!record) {
        inbox?.clear();
        return providerOnly ? null : readEnrollment();
      }
      const deadline = await providerRegistration.readSetupDeadline?.(provider, record).catch(() => undefined);
      let observations;
      let projectObservations;
      try {
        if (readBoundProviderObservations) observations = await readBoundProviderObservations(record, providerRegistration.protectedDirectory);
        else if (inbox) projectObservations = await inbox.read(record);
      } catch {
        // Unavailable observations leave the provider rows unverified.
      }
      const current = await readProviderLaunchRecord();
      if (!current || !Object.keys(record).every(field => current[field] === record[field]) ||
          !['runnerId', 'endpointId', 'profileId'].every(field => current[field] === enrollment.target[field])) {
        inbox?.clear();
        return providerOnly ? null : readEnrollment();
      }
      return {
        ...enrollment, observations: projectObservations ? projectObservations() : observations,
        setupApprovedProvider: Number.isSafeInteger(deadline) && deadline > Date.now() ? provider : undefined,
      };
    });
    const startCodexLogin = providerRegistration?.readLoginDeadline && (async () => {
      if (codexLogin) return codexLogin;
      const record = await readProviderLaunchRecord?.();
      if (!record || codexLogin) return codexLogin;
      const { runnerId, endpointId, profileId, ownerSid, certificateFingerprint, queueId } = record;
      const target = Object.freeze({ runnerId, endpointId, profileId });
      const intent = { ...target, certificateFingerprint };
      codexLogin = createCodexLogin({
        target, executionIdentity: ownerSid, codexHome: win32.join(providerRegistration.protectedDirectory, 'codex-home'),
        async authorize() {
          const deadline = await providerRegistration.readLoginDeadline(record);
          const current = await readProviderLaunchRecord();
          if (current && Object.keys(record).every(field => current[field] === record[field])) return deadline;
        },
        isRegistered(identity) {
          if (identity.fingerprint !== certificateFingerprint || queue.correctionQueueId() !== queueId) return false;
          try {
            return queue.isWindowsProviderRegistered(identity, runnerId, target);
          } catch {
            return false;
          }
        },
        issueIntent: deadline => queue.issueCodexLoginIntent(intent, deadline),
        claimIntent: identity => queue.claimCodexLoginIntent(identity, intent),
      });
      return codexLogin;
    });
    return { port, server, readRegisteredProviderTarget, readProviderLaunchRecord, startCodexLogin,
      checkStartupAuthority: providerOnly ? async () => {
        if (!await readProviderLaunchRecord()) throw new Error('Provider authority does not match the active queue');
      } : undefined,
      closeQueue() { inbox?.clear(); codexLogin?.close(); queue.close(); },
      startReconciliation: () => reviewIntake?.startRegisteredReconciliation(readTasks) };
  } catch (error) {
    queue.close();
    throw error;
  }
}
