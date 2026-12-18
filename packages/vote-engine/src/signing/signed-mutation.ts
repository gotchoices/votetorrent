import type { Scope, Signature } from '@votetorrent/vote-core'
import type { SqlValue } from '@quereus/quereus'
import { peerSignerOf, type PeerSignerIdentity } from './peer-signer.js'
import { readAuthorityThreshold } from './threshold.js'
import type { EngineContext } from '../types.js'
import { digestToBytes, nowCanonicalDatetime } from '../utils.js'
import { SigningEngine } from './signing-engine.js'
import { adminSigningKeyValidity } from './signer-validity.js'
import { getOnce } from '../database/one-shot.js'

/**
 * Generic scope/digest/tid/sign-callback-parameterized AdminSigning ceremony
 * helper — generalizes `ElectionsEngine.seedElectionSigning`
 * (elections-engine.ts:489-601) so downstream registration/association/
 * authority-config engines (and their builders' `commit()`) reuse ONE
 * implementation instead of hand-copying the 7-step ceremony per table
 * (RESEARCH's "12x seedElectionSigning duplication").
 *
 * D-01 / D-19: the helper NEVER receives or constructs a private key — the
 * caller-supplied `sign` callback is the ONLY place a signature originates.
 *
 * Field-order fidelity (T-42-02-01): `digestExpr` is embedded VERBATIM in
 * both the SELECT (step 2) and the AdminSigning INSERT (step 5) so the
 * stored Digest is guaranteed byte-identical to what the SELECT computed —
 * the caller does not need to (and must not) re-type the field list twice.
 *
 * @param ctx - Shared engine context (db + user).
 * @param authorityId - Authority whose CurrentAdmin.EffectiveAt gates this signing session.
 * @param scope - The AdminSigning.Scope this mutation is authorized under (e.g. 'vrg' | 'mel' | 'cap').
 * @param tid - The Tid the caller's subsequent row-insert will use (PEEKED, not incremented, by the
 *   caller — mirrors `peekNextElectionTid()`). Passed through `digestParams` under whatever key the
 *   caller's `digestExpr` references (conventionally `:tid`); NOT a reserved bind name itself.
 * @param digestExpr - A `select <Digest(...)> as d` SQL expression matching the target table's own
 *   `InsertValid`/`MutationValid`/`DeleteValid` CHECK field order EXACTLY (Pitfall: field-order
 *   fidelity between TS and SQL is the domain-specific risk this helper's spec locks down).
 * @param digestParams - Bind params for `digestExpr`. MUST NOT use the reserved bind names this
 *   helper itself binds: `nonce`, `authorityId`, `adminEffectiveAt`, `scope`, `userId`, `signerKey`,
 *   `signature`, `now`. (`tid`/`authorityId` values referenced BY `digestExpr` are supplied through
 *   `digestParams`, not reused from this function's own `authorityId`/`tid` parameters, since a
 *   table's own row-specific `authorityId` column may differ in name/binding from the ceremony's
 *   `AuthorityId` FK — callers pass exactly what `digestExpr` needs.)
 * @param sign - App-layer signing callback: receives the canonical digest bytes (Uint8Array,
 *   computed via SQL `Digest()`/`digestExpr`) and returns a `Signature`. The private key stays
 *   app-side (D-01) — this helper never sees it.
 * @param options.ownsTransaction - Pass `false` when this call is already inside
 *   an outer `BEGIN`/`COMMIT`/`ROLLBACK` envelope (e.g. a multi-row Register
 *   ceremony) so the internal `SigningEngine.sign()` does not issue its own
 *   nested transaction (Quereus's transaction model is flat, not nested).
 *   Defaults to `true` (this function's own transaction) — every pre-42-03
 *   caller is unaffected.
 * @param options.headerNonce - 62-07 (Finding 4.1): when set, this ceremony's AdminSignature is
 *   written by `SigningEngine.signDerived()` instead of `sign()` — the row only reaches
 *   AdminSignature once `headerNonce` has ALREADY reached AdminSignature, for the SAME scope and
 *   authority. Every pre-62-07 caller omits this and is unaffected (routes through `sign()`
 *   exactly as before).
 * @param options.singleOfficer - Completes the session on the initiator's signature alone (the initiator
 *   must hold `scope`). Only for a caller that enforces its own policy for it; see `EngineSignOptions`.
 * @returns The signing nonce to pass to the caller's row-insert method
 *   (`with context SigningNonce = :nonce, Tid = ${tid}`).
 */
export async function seedSignedMutation (
  ctx: EngineContext,
  authorityId: string,
  scope: Scope,
  tid: number,
  digestExpr: string,
  digestParams: Record<string, unknown>,
  sign: (digest: Uint8Array) => Promise<Signature>,
  options?: { ownsTransaction?: boolean, headerNonce?: string, singleOfficer?: boolean }
): Promise<string> {
  // Schema version 7: a serving phone's peer signer records a PeerSigning row, not an officer session.
  const peer = peerSignerOf(sign)
  if (peer !== undefined) return seedPeerSignedMutation(ctx, authorityId, scope, digestExpr, digestParams, sign, peer)

  // 1. Resolve CurrentAdmin.EffectiveAt for the authority.
  const adminRow = await getOnce(ctx.db, 'select EffectiveAt from CurrentAdmin where AuthorityId = :authorityId', { authorityId })
  if (!adminRow) {
    throw new Error(`seedSignedMutation: CurrentAdmin not found for authorityId=${authorityId}`)
  }
  const adminEffectiveAt = adminRow.EffectiveAt as string | number

  // 2. Compute the Digest via the caller-supplied expression — bytes IDENTICAL to what the
  //    target table's own InsertValid/MutationValid/DeleteValid CHECK will recompute.
  const digestRow = await getOnce(ctx.db, digestExpr, digestParams as Record<string, SqlValue>)
  if (!digestRow || digestRow.d == null) {
    throw new Error('seedSignedMutation: Digest() returned null — crypto plugin not registered?')
  }

  // 3. Hand digest bytes to the app-layer sign callback (D-01/D-19 — engine never holds the key).
  const digestBytes: Uint8Array = digestToBytes(digestRow.d)
  const signature = await sign(digestBytes)

  // 4. Generate nonce + canonical now.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const nonce: string = (globalThis as any).crypto.randomUUID()
  const now = nowCanonicalDatetime()

  // 5. Insert AdminSigning — embeds the SAME digestExpr so the stored Digest matches the SELECT.
  //    `scope` binds as a value (it is not part of the Digest, unlike `tid`, which stays inside
  //    digestExpr/digestParams as a bound integer per the caller's own field list).
  const isSignerKeyValid = await adminSigningKeyValidity(ctx.db, {
    userId: signature.signerUserId,
    signerKey: signature.signerKey,
    now,
    isPlaceholderSignature: false
  })
  await ctx.db.exec(
    `insert into AdminSigning (
      Nonce,
      AuthorityId,
      AdminEffectiveAt,
      Scope,
      Digest,
      UserId,
      SignerKey,
      Signature
    )
    with context now = :now, IsSignerKeyValid = :isSignerKeyValid, IsPlaceholderSignature = false
    values (
      :nonce,
      :authorityId,
      :adminEffectiveAt,
      :scope,
      (${digestExpr}),
      :userId,
      :signerKey,
      :signature
    )`,
    {
      ...(digestParams as Record<string, SqlValue>),
      nonce,
      authorityId,
      adminEffectiveAt,
      scope,
      userId: signature.signerUserId,
      signerKey: signature.signerKey,
      signature: signature.signature,
      now,
      isSignerKeyValid,
    }
  )

  // 6. Drive OfficerSignature + AdminSignature via SigningEngine (threshold=1 -> AdminSignature auto-created).
  //    `options.ownsTransaction` propagates the caller's transaction-composability
  //    intent (Phase 42-03 register() ceremony — see SigningEngine.sign()'s doc comment).
  //    62-07 (Finding 4.1): `options.headerNonce` routes through `signDerived` instead — this
  //    row's AdminSignature is then gated on `headerNonce` having already reached AdminSignature
  //    for the same scope/authority, rather than on this ceremony's own (often threshold-1,
  //    non-holder) signer count. `headerNonce` must never leak into `SignOptions` itself.
  if (options?.headerNonce !== undefined) {
    await new SigningEngine(ctx).signDerived(nonce, signature, options.headerNonce, { ownsTransaction: options.ownsTransaction })
  } else if (options?.singleOfficer === true) {
    // The caller enforces the policy that lets one officer complete this session (see EngineSignOptions).
    await new SigningEngine(ctx).signWithOutcome(nonce, signature, { ownsTransaction: options.ownsTransaction, singleOfficer: true })
  } else {
    await new SigningEngine(ctx).sign(nonce, signature, { ownsTransaction: options?.ownsTransaction })
  }

  // 7. Return the nonce for the caller to pass to the actual row-insert method.
  return nonce
}

/**
 * Schema version 7: a serving phone signs one write of the automatic device-change route. Records
 * PeerSigning (Nonce, AuthorityId, PeerId, SignerKey, Digest, Signature, SignedAt) with the SAME
 * digest expression the write's own check recomputes, and returns the nonce for the write's context
 * SigningNonce. Refused before signing for a scope other than 'vrg' or another authority: only the
 * route's 'vrg' writes accept peer sessions, and the schema refuses the rest anyway.
 */
async function seedPeerSignedMutation (
  ctx: EngineContext,
  authorityId: string,
  scope: Scope,
  digestExpr: string,
  digestParams: Record<string, unknown>,
  sign: (digest: Uint8Array) => Promise<Signature>,
  peer: PeerSignerIdentity
): Promise<string> {
  if (scope !== 'vrg') throw new Error(`seedSignedMutation: a serving phone signs only 'vrg' writes of the automatic route, not '${scope}'`)
  if (peer.authorityId !== authorityId) throw new Error('seedSignedMutation: a serving phone signs only for the authority it serves')
  // The schema refuses a peer session when the latest administration needs more than one 'vrg'
  // signature; refuse here too, before the phone signs anything.
  if (await readAuthorityThreshold(ctx.db, authorityId, 'vrg' as Scope) > 1) {
    throw new Error("seedSignedMutation: this authority needs more than one 'vrg' signature; a serving phone does not act")
  }
  const digestRow = await ctx.db.prepare(digestExpr).get(digestParams as Record<string, SqlValue>)
  if (!digestRow || digestRow.d == null) {
    throw new Error('seedSignedMutation: Digest() returned null — crypto plugin not registered?')
  }
  const signature = await sign(digestToBytes(digestRow.d))
  if (signature.signerKey !== peer.signerKey) {
    throw new Error('seedSignedMutation: the serving phone signed with a key other than its recorded one')
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const nonce: string = (globalThis as any).crypto.randomUUID()
  await ctx.db.exec(
    `insert into PeerSigning (Nonce, AuthorityId, PeerId, SignerKey, Digest, Signature, SignedAt)
     values (:nonce, :peerAuthorityId, :peerId, :signerKey, (${digestExpr}), :signature, :signedAt)`,
    {
      ...(digestParams as Record<string, SqlValue>),
      nonce,
      peerAuthorityId: authorityId,
      peerId: peer.peerId,
      signerKey: peer.signerKey,
      signature: signature.signature,
      signedAt: new Date().toISOString()
    }
  )
  return nonce
}
