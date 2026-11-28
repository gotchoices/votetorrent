/**
 * relayAddressValidation.ts — R4 (D-11): extends the `T-22-09 / Security V5` mitigation already
 * applied to the JOIN path (`NetworksScreen.tsx:36` — "the multiaddr is parsed/validated BEFORE
 * any use so a malformed paste produces an inline error instead of crashing the node") to the
 * network CREATE path. `AddNetworkScreen.tsx`'s `handleCreate` used to do only
 * `relayAddresses.filter(Boolean)`, so a malformed paste was carried straight into `NetworkInit`
 * and only discovered far deeper in the create path.
 *
 * Where the validated addresses go (decided 2026-11-23: the relay field feeds strand bootstrap).
 * They are stored in `Network.Relays` and in the network's reference, and every later re-attach of
 * the network merges them into its strand's bootstrap seed before `addStrand()` — see
 * `engines/strand-relay-seed.ts`. The founding create itself still launches unseeded: a founder
 * given a seed it cannot reach never becomes writable (measured there), which is the create hang
 * the old boundary here guarded against.
 *
 * Whitespace-only entries are normalized away (treated as ABSENT, not INVALID) specifically so
 * the engine's own `networkInit.relays` validation error — and therefore `errRelayRequired` —
 * keeps ownership of the "no relay supplied" case. `errRelayInvalid` is a distinct key for a
 * distinct condition: a non-empty entry that fails to parse.
 *
 * This module is deliberately free of React, i18n and navigation imports so it stays
 * unit-testable in isolation and so the Node gate (`scripts/assert-relay-multiaddr-fixtures.mjs`)
 * can make a source assertion about it without ever loading it.
 */
/*
 * Moved to @votetorrent/workflows (common/relay-address.ts) so the Authority app and the vt CLI
 * refuse the same relays; this path re-exports it so the screens and suites import it unchanged.
 */
export { findInvalidRelayAddress, hasValidPeerIds, normalizeRelayAddresses } from "@votetorrent/workflows";
