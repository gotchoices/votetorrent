/**
 * registration-request-digest.ts — pure, SQL-free recomputation of the digest a registration
 * requester signs (DG-1), for a party that writes a staged request without a strand database:
 * an external registrar or a test rig staging a file into a filesystem bridge's drop folder.
 *
 * Same discipline as `association-request-digest.ts`: it calls the SAME `digestFields`
 * primitive the SQL `Digest()` UDF is built from, with the SAME sha256/base64url configuration,
 * and `registration-request-digest.spec.ts` asserts byte-for-byte equality with a live
 * `select Digest(...)` (including the NULL `bridgeId` position).
 *
 * FIELD ORDER mirrors `RegistrationEngine.submitRegistrationRequest` and the voter's
 * `createRegistrationRequestDigestFn`:
 *   `Digest(Id, AuthorityId, RequesterKey, IssuerType, BridgeId, PayloadCid, SubmittedAt)`
 * where `PayloadCid = Digest(JSON.stringify(init.payload))`.
 */
import type { RegistrationRequestInit } from '@votetorrent/vote-core'
import { digestFields, resolveHasher, resolveOutputEncoder } from '@optimystic/quereus-plugin-crypto'

const hasher = resolveHasher('sha256')
const encode = resolveOutputEncoder('base64url')

/** The base64url digest `submitRegistrationRequest` checks the requester's signature against. */
export function computeRegistrationRequestDigest (init: RegistrationRequestInit, requesterKey: string): string {
  const payloadCid = digestFields([JSON.stringify(init.payload)], hasher, encode) as string
  return digestFields(
    [init.id, init.authorityId, requesterKey, init.issuerType ?? 'registrant', init.bridgeId ?? null, payloadCid, init.submittedAt],
    hasher,
    encode
  ) as string
}
