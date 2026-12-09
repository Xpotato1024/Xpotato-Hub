import {
  OWNER_CONSENT_CHALLENGE_FRAME_BYTES,
  OWNER_CONSENT_NONCE_BYTES,
  OWNER_CONSENT_RECEIPT_FRAME_BYTES,
  OWNER_CONSENT_WIRE_DECISION,
  OWNER_CONSENT_WIRE_KIND,
  OWNER_CONSENT_WIRE_VERSION,
} from '../../../../packages/hub-contracts/owner-consent-wire.mjs';

// Build-time rendering only. This module adds no root code.
export function renderOwnerConsentWireHeader() {
  return `#pragma once
#include <cstddef>
#include <cstdint>

namespace xpotato::owner_consent_wire {
inline constexpr std::size_t kNonceBytes = ${OWNER_CONSENT_NONCE_BYTES};
inline constexpr std::uint8_t kVersion = ${OWNER_CONSENT_WIRE_VERSION};
inline constexpr std::uint8_t kChallengeKind = ${OWNER_CONSENT_WIRE_KIND.challenge};
inline constexpr std::uint8_t kReceiptKind = ${OWNER_CONSENT_WIRE_KIND.receipt};
inline constexpr std::uint8_t kRefusedDecision = ${OWNER_CONSENT_WIRE_DECISION.refused};
inline constexpr std::uint8_t kAcceptedDecision = ${OWNER_CONSENT_WIRE_DECISION.accepted};
inline constexpr std::size_t kChallengeFrameBytes = ${OWNER_CONSENT_CHALLENGE_FRAME_BYTES};
inline constexpr std::size_t kReceiptFrameBytes = ${OWNER_CONSENT_RECEIPT_FRAME_BYTES};
}  // namespace xpotato::owner_consent_wire
`;
}
