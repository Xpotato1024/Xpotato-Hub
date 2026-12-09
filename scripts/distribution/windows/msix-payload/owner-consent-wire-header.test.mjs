import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OWNER_CONSENT_CHALLENGE_FRAME_BYTES,
  OWNER_CONSENT_NONCE_BYTES,
  OWNER_CONSENT_RECEIPT_FRAME_BYTES,
  OWNER_CONSENT_WIRE_DECISION,
  OWNER_CONSENT_WIRE_KIND,
  OWNER_CONSENT_WIRE_VERSION,
} from '../../../../packages/hub-contracts/owner-consent-wire.mjs';
import { renderOwnerConsentWireHeader } from './owner-consent-wire-header.mjs';

test('renders the exact C++17 header from the wire contract', () => {
  const header = renderOwnerConsentWireHeader();
  assert.equal(header, [
    '#pragma once',
    '#include <cstddef>',
    '#include <cstdint>',
    '',
    'namespace xpotato::owner_consent_wire {',
    `inline constexpr std::size_t kNonceBytes = ${OWNER_CONSENT_NONCE_BYTES};`,
    `inline constexpr std::uint8_t kVersion = ${OWNER_CONSENT_WIRE_VERSION};`,
    `inline constexpr std::uint8_t kChallengeKind = ${OWNER_CONSENT_WIRE_KIND.challenge};`,
    `inline constexpr std::uint8_t kReceiptKind = ${OWNER_CONSENT_WIRE_KIND.receipt};`,
    `inline constexpr std::uint8_t kRefusedDecision = ${OWNER_CONSENT_WIRE_DECISION.refused};`,
    `inline constexpr std::uint8_t kAcceptedDecision = ${OWNER_CONSENT_WIRE_DECISION.accepted};`,
    `inline constexpr std::size_t kChallengeFrameBytes = ${OWNER_CONSENT_CHALLENGE_FRAME_BYTES};`,
    `inline constexpr std::size_t kReceiptFrameBytes = ${OWNER_CONSENT_RECEIPT_FRAME_BYTES};`,
    '}  // namespace xpotato::owner_consent_wire',
    '',
  ].join('\n'));
  assert.equal(renderOwnerConsentWireHeader(), header);
});

test('uses printable ASCII, LF, and unsigned decimal literals that fit their types', () => {
  const header = renderOwnerConsentWireHeader();
  assert.doesNotMatch(header, /[^\x20-\x7e\n]/u);
  for (const line of header.split('\n').filter((line) => line.startsWith('inline constexpr '))) {
    const declaration = /^inline constexpr std::(size_t|uint8_t) k[A-Za-z]+ = (0|[1-9][0-9]*);$/u.exec(line);
    assert.ok(declaration, line);
    const [, type, literal] = declaration;
    assert.ok(Number(literal) <= (type === 'uint8_t' ? 0xff : Number.MAX_SAFE_INTEGER), line);
  }
});
