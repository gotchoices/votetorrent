/**
 * polling-device-hash.ts — Phase 47 plan 47-17 (D-08/D-13). Pure, dependency-free
 * helpers deciding, in exactly one place, what string may become a
 * `PollingDevice.DeviceHash`.
 *
 * (a) WHAT `PollingDevice` IS. A row on this table is the in-person device
 * whitelist: a matching `(AuthorityId, DeviceHash)` row WAIVES device-uniqueness
 * for the `associate()` ceremony (Phase 42 D-06) — see
 * `packages/vote-engine/src/association/association-engine.ts:287-300`, an
 * exact-match `where AuthorityId = :authorityId and DeviceHash = :deviceHash`
 * that skips the "device already associated with a different registrant"
 * rejection when a row is found. This whitelist is an authorization asset, not
 * a label store.
 *
 * (b) WHAT `DeviceHash` IS. `sha256Hex(deviceId)` =
 * `bytesToHex(sha256(utf8ToBytes(deviceId)))` — see
 * `association-engine.ts:42-44`. `@noble/hashes`' `bytesToHex` emits
 * LOWERCASE hex, always exactly 64 characters. There is no other valid shape.
 *
 * (c) WHY THIS MATTERS. The waiver lookup above is an EXACT STRING MATCH. An
 * uppercase, whitespace-padded, or truncated value inserts a `PollingDevice`
 * row that renders correctly in the UI (the read has no format constraint —
 * `DeviceHash text`, no CHECK on shape) and matches NOTHING at the ceremony.
 * The whitelist looks populated and grants nothing, with no error anywhere.
 * This is why normalization and validation live here, in a pure module with
 * its own truth-table test, instead of inline in the screen where a later
 * edit could silently weaken the gate without a dedicated test noticing.
 */
//
// The bodies live in @votetorrent/workflows/authority (authority-config.ts), verbatim, so the vt CLI's
// add-polling-device decides what may become a DeviceHash by exactly these rules.
export {
	DEVICE_HASH_PATTERN,
	formatDeviceTitle,
	isValidDeviceHash,
	normalizeDeviceHash,
	truncateDeviceHash,
} from "@votetorrent/workflows/authority";
