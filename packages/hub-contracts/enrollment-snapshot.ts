type EnrollmentState = 'pending' | 'active' | 'revoked';

type EnrollmentRecord = {
  runnerId: string;
  fingerprint: string;
  state: EnrollmentState;
  certificateExpiresAt: number;
  invitationExpiresAt: number;
  targetBinding?: string | null;
};

type EnrollmentMatch = {
  runnerId: string;
  fingerprint: string;
  targetBinding?: string;
};

export type EnrollmentSnapshot = {
  schemaVersion: 1;
  state: EnrollmentState | 'expired';
  loginReady: false;
};

export function projectEnrollmentSnapshot(
  record: EnrollmentRecord,
  expected: EnrollmentMatch,
  now: number | undefined,
): EnrollmentSnapshot | null {
  if (record.runnerId !== expected.runnerId || record.fingerprint !== expected.fingerprint ||
      (expected.targetBinding !== undefined && record.targetBinding !== expected.targetBinding)) return null;

  let state: EnrollmentSnapshot['state'] = record.state;
  // Revocation remains visible after either deadline and without a clock reading.
  if (state !== 'revoked') {
    if (now === undefined || !Number.isSafeInteger(now) || now < 0 ||
        !Number.isSafeInteger(record.certificateExpiresAt) || record.certificateExpiresAt <= 0) return null;
    const invitationExpiry = record.invitationExpiresAt;
    if (state === 'pending' && (!Number.isSafeInteger(invitationExpiry) || invitationExpiry <= 0)) return null;
    if (now >= record.certificateExpiresAt || (state === 'pending' && now >= invitationExpiry)) state = 'expired';
  }

  // This schema carries no owner authorization for a new login.
  return { schemaVersion: 1, state, loginReady: false };
}
