import type { Signature } from '../common/index.js'
import type { AuthorityPeer, PollingDevice } from './models.js'

/**
 * D-01/D-19: every mutating method's signing parameter is a `Signature` OR a
 * callback that receives the canonical digest bytes and returns one — NEVER
 * a raw private key. The engine never holds the key (D-01).
 */
type SignatureOrCallback = Signature | ((digest: Uint8Array) => Promise<Signature>)

/**
 * AuthorityId-keyed direct-CRUD engine for network-peer + in-person device
 * configuration (D-01). AuthorityPeer mutations are 'cap'-scoped (Configure
 * Authority Peers); PollingDevice mutations are 'vrg'-scoped (device
 * uniqueness waiver is a registration-validation concern).
 */
export interface IAuthorityConfigEngine {
  addAuthorityPeer(authorityId: string, peerId: string, signatureOrCallback: SignatureOrCallback): Promise<void>
  removeAuthorityPeer(authorityId: string, peerId: string, signatureOrCallback: SignatureOrCallback): Promise<void>
  getAuthorityPeers(authorityId: string): Promise<AuthorityPeer[]>
  /**
   * Schema version 5: list `peerId` as one of the authority's peers AND record its signing key, so the
   * phone can sign the automatic device-change route (one signature prompt; 'cap').
   */
  addAuthorityPeerWithKey?(authorityId: string, peerId: string, signingKey: string, signatureOrCallback: SignatureOrCallback): Promise<void>
  /** Schema version 5: record (or replace) the signing key of an already-listed peer ('cap', one prompt). */
  setAuthorityPeerKey?(authorityId: string, peerId: string, signingKey: string, signatureOrCallback: SignatureOrCallback): Promise<void>
  /** Schema version 5: the recorded signing keys of the authority's peers. */
  getAuthorityPeerKeys?(authorityId: string): Promise<Array<{ peerId: string, signingKey: string }>>
  /**
   * Schema version 5: what each serving phone signed on the automatic route: how many writes and
   * when it last signed (ISO-Z). Peers that never signed are absent.
   */
  getPeerSigningActivity?(authorityId: string): Promise<Array<{ peerId: string, signedCount: number, lastSignedAt: string }>>

  addPollingDevice(
    authorityId: string,
    deviceHash: string,
    label: string | undefined,
    signatureOrCallback: SignatureOrCallback
  ): Promise<void>
  removePollingDevice(authorityId: string, deviceHash: string, signatureOrCallback: SignatureOrCallback): Promise<void>
  getPollingDevices(authorityId: string): Promise<PollingDevice[]>
}
