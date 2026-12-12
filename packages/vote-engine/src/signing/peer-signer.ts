/**
 * peer-signer.ts — schema version 5: a serving phone's own signing key (doc/design/
 * automatic-device-approvals.md; administration.md Security Model: "Automated operations can be
 * signed by one of the Authority's peers").
 *
 * A peer signer is an ordinary sign callback marked with the phone's identity. `seedSignedMutation`
 * recognises the mark and records a `PeerSigning` row instead of an officer session. The schema
 * accepts that row ONLY on the automatic device-change route, and only while the phone is listed in
 * AuthorityPeer with its key recorded in AuthorityPeerKey, the authority's current intake policy is
 * automatic and its 'vrg' threshold is 1. Everywhere else a peer session is refused (fail-closed),
 * so a peer signer handed to any other write fails at that write's own check.
 */
import type { Signature } from '@votetorrent/vote-core'

export interface PeerSignerIdentity {
  readonly authorityId: string
  /** The serving phone's control-node peer id, as listed in AuthorityPeer. */
  readonly peerId: string
  /** The public key recorded in AuthorityPeerKey; every signature must verify against it. */
  readonly signerKey: string
}

export type PeerSignCallback = ((digest: Uint8Array) => Promise<Signature>) & { readonly [PEER_SIGNER]: PeerSignerIdentity }

const PEER_SIGNER: unique symbol = Symbol.for('votetorrent.peer-signer')

/** Marks `sign` as the serving phone `identity`'s signer. `sign` must sign with that phone's key. */
export function createPeerSigner (identity: PeerSignerIdentity, sign: (digest: Uint8Array) => Promise<Signature>): PeerSignCallback {
  const marked = (async (digest: Uint8Array) => sign(digest)) as PeerSignCallback
  Object.defineProperty(marked, PEER_SIGNER, { value: Object.freeze({ ...identity }), enumerable: false })
  return marked
}

/** The serving phone a sign callback signs for, or undefined for an officer's (or any other) callback. */
export function peerSignerOf (sign: unknown): PeerSignerIdentity | undefined {
  if (typeof sign !== 'function') return undefined
  return (sign as { [PEER_SIGNER]?: PeerSignerIdentity })[PEER_SIGNER]
}
