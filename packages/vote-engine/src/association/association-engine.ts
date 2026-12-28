import { bytesToHex } from '@noble/curves/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { asText, digestToBytes, nowCanonicalDatetime, SEQUENCE_ALLOCATION_ATTEMPTS } from '../utils.js'
import { seedSignedMutation } from '../signing/signed-mutation.js'
import { peerSignerOf } from '../signing/peer-signer.js'
import { batchCovers, createBatchedSigner } from '../signing/signature-batch.js'
import { allocateTid } from '../database/tid-allocator.js'
import { resolveSignedSubmittedAt } from '../signing/signed-submitted-at.js'
import { toIsoZDatetime, toDeferredCheckDatetime, reZuluDatetime, restoreCanonicalDatetime, resolveSign as resolveSignHelper, requireCtx as requireCtxHelper, rethrow as rethrowHelper } from '../signing/ceremony-helpers.js'
import { verifySig, verifySigP256 } from '../database/initialize.js'
import { StubAttestationVerifier } from './stub-attestation-verifier.js'
import { AssociationAssociateBuilder } from './builders/association-associate-builder.js'
import { resolveRecordValidity as resolveRecordValidityFromPolicy } from './record-validity.js'
import { REASSOCIATION_WRITE_MODE } from './reassociation/write-mode.js'
import type { ReassociationWriteMode } from './reassociation/write-mode.js'
import { deriveRegistrationCodeWith } from './reassociation/registration-code.js'
import * as reassociationDriver from './reassociation/driver.js'
import type { ReassociationHost } from './reassociation/driver.js'
import type { EngineContext } from '../types.js'
import { REASSOCIATION_NOT_APPROVED_REASON, REASSOCIATION_REJECTION_NONCE_PREFIX, REASSOCIATION_UNRESOLVED_REGISTRANT_ID, REGISTRANT_HAS_ACTIVE_DEVICE_REASON } from '@votetorrent/vote-core'
import { readAuthorityThreshold } from '../signing/threshold.js'
import { listAssociationReviews, liveReview, openAssociationReview, reachedReview } from './association-review.js'
// 51-09 Task 2: `IAssociationRequestIntake`/`StagedAttestation` are declared in the FILESYSTEM
// transport module (deliberately, per that file's own doc comment — "transport-agnostic despite
// living in the filesystem module for now"). This is a TYPE-ONLY import of that shared interface,
// never a value import and never a concrete transport binding — the driver below never
// constructs, imports as a value, or depends on `FilesystemAssociationTransport` itself, so it
// never drags `node:fs` toward the RN bundle.
import type { IAssociationRequestIntake, StagedAttestation } from './transport/filesystem-association-transport.js'
import type {
  AssociateInit,
  Association,
  AssociationProcessingOptions,
  IntakeRoute,
  IntakeSubmitOptions,
  AssociationAttestationAnswer,
  AssociationRequestInit,
  AssociationRequestRead,
  AssociationRequestStatus,
  AttestationChallenge,
  AttestationVerdict,
  AttestationVerdictCode,
  AttestationVerification,
  DeviceAttestation,
  DeviceRetirement,
  IAssociationAssociateBuilder,
  IAssociationEngine,
  IAttestationVerifier,
  IReassociationEngine,
  ReassociationApprovalInput,
  ReassociationApprovalResult,
  ReassociationDecisionSource,
  ReassociationIntake,
  ReassociationOpener,
  ReassociationProcessingSummary,
  ReassociationRejectionResult,
  ReassociationReview,
  ReassociationSignatureOrCallback,
  Signature
} from '@votetorrent/vote-core'
import { electionNow } from '../clock/election-clock.js'
import { getOnce } from '../database/one-shot.js'

/**
 * D-01/D-19: every mutating method's signing parameter is a real `Signature`
 * OR a callback that receives the canonical digest bytes and returns one —
 * NEVER a raw private key. The engine never holds the key (D-01). Matches
 * `IAssociationEngine`'s (unexported) `SignatureOrCallback` shape structurally.
 */
type SignatureOrCallback = Signature | ((digest: Uint8Array) => Promise<Signature>)

/**
 * The persisted `AssociationRequest` row shape `validateStagedAttestationAnswer` (51-08 Task 2)
 * loads and returns. Deliberately NOT exported from `@votetorrent/vote-core` — this is an
 * engine-internal load result, not a wire type; `AssociationRequestRead` (vote-core) remains the
 * public read shape. 51-09's driver (`processPendingAssociationRequests`, same class/file) calls
 * `validateStagedAttestationAnswer` again on every staged document and consumes this same shape.
 */
/**
 * 62-18 (D-41) — the minimal structural shape `rejectPendingRequest`/`completeInterruptedRejections`
 * need from an intake: just `publishDecision`, over the base (no `revokesDeviceKey`/`matchMethod`)
 * decision shape every intake publishes for a rejection. Both `IAssociationRequestIntake` (the
 * 51-09 driver's own param type) and vote-core's `ReassociationIntake` (62-18's driver) satisfy
 * this structurally, so `reassociationHost()` can pass a `ReassociationIntake` through to these
 * two shared helpers without a second, duplicated implementation.
 */
interface DecisionPublisher {
  publishDecision (decision: { requestId: string; status: AssociationRequestStatus; reason?: string; decidedAt: string }): Promise<string>
}

interface AssociationRequestRow {
  id: string
  authorityId: string
  registrantId: string
  deviceKey: string
  electionId?: string
  status: AssociationRequestStatus
  challengeNonce?: string
}

/**
 * 62-18 (D-41) — everything `prepareAssociation` resolves before any write: the matched
 * `AttestationChallenge` (carrying `authorityId`, needed by every ceremony in
 * `commitPreparedAssociation`), the verified `DeviceAttestation`, and every derived value the
 * original `associate()` computed before `BEGIN` (expiration + its deferred form, attestation
 * time + its deferred form, the serialized attestation-details JSON, and the authority-derived
 * `DeviceHash` to publish). Engine-internal — never exported.
 */
interface PreparedAssociation {
  registrantId: string
  deviceKey: string
  /** The `AttestationChallenge.Nonce` this attestation answered — also `AssociationPrivate.Nonce`. */
  nonce: string
  challenge: AttestationChallenge
  attestation: DeviceAttestation
  expiration: string
  expirationDeferred: string
  attestationTime: string
  attestationTimeDeferred: string
  attestationDetailsJson: string
  publishedDeviceHash: string | null
}

// 999.1 D-01/D-02: AssociationEngine mutations allocate Tids through the
// shared durable, peer-safe allocator (`../database/tid-allocator.js`,
// namespace 'association') instead of a process-local `Date.now()` counter
// — closes the restart/multi-peer Tid-collision replay window this module
// previously carried (superseded the retired `nextAssociationTid`/
// `peekNextAssociationTid()` pair; see `tid-allocator.ts`'s `peekTid` for
// the equivalent introspection hook).

// WR-01/WR-04 (42-REVIEW): datetime + ceremony helpers consolidated into
// ../signing/ceremony-helpers.js (shared by all three Phase-42 engines).

/** sha256(deviceId) hex-encoded — matches `PollingDevice.DeviceHash`/`Association.DeviceHash`'s documented "sha256 hash of the device ID" convention. */
function sha256Hex (input: string): string {
  return bytesToHex(sha256(utf8ToBytes(input)))
}

/**
 * L-3 skew-guard bounds for `submitAssociationRequest`'s submitter-supplied `SubmittedAt`
 * (51-08 Task 1). SAME VALUES, SAME rationale, and the SAME named-constant discipline as
 * `RegistrationEngine`'s identically-named module constants (`registration-engine.ts:91/101`) —
 * declared as siblings here rather than imported because the registration copy is not exported
 * (WR-04 consolidated the datetime/ceremony HELPERS into `ceremony-helpers.js`, not these two
 * plan-specific bound constants). A later change to either bound has to move the test that pins
 * it, not just a comment.
 *
 * +5 minutes forward: a submitter's device clock is not the authority's own (this project has a
 * recorded ~45s emulator/host clock-skew failure — project memory: device proof clock skew — so
 * the tolerance is deliberately an order of magnitude wider than that observed drift).
 */
const SUBMITTED_AT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

/**
 * -30 days backward: mirrors `RegistrationEngine`'s identical bound — an offline courier (51-06)
 * may legitimately deliver a staged, already-signed request well after it was signed.
 */
const SUBMITTED_AT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/**
 * AssociationEngine — Phase 42-04 (D-03..D-07, D-01/D-02) implementation.
 *
 * Unwired `(ctx?: EngineContext)` constructor per the `ElectionsEngine`/
 * `RegistrationEngine` precedent, PLUS an injectable `verifier` (D-07): the
 * device-attestation platform-verification seam defaults to
 * `StubAttestationVerifier` (nonce-freshness only, seam-only this phase) so
 * the engine is Node-testable without a real iOS/Android device. A real
 * verifier can be swapped in later without any change to this class's shape.
 *
 * Attestation flow (D-03..D-05): `issueAttestationChallenge` seeds a one-time
 * nonce bound to (RegistrantId, DeviceKey); `associate` verifies the device's
 * answering attestation through the seam BEFORE opening any transaction,
 * then writes the authority-held `AssociationPrivate` row and the public
 * `Association` row (committing to it via `AttestationCid`) inside one
 * BEGIN/COMMIT/ROLLBACK envelope (Pitfall 4 — Cids-before-parent order,
 * Association-before-AssociationPrivate here because `AssociationCidMatch`
 * needs the public row to already exist).
 *
 * Device uniqueness (D-06) is authority-side (needs the private DeviceId)
 * and engine-enforced — no cross-row schema CHECK. Waived only for a
 * `PollingDevice` whitelist entry (shared-tablet scenario), keyed by
 * `sha256(DeviceId)` — the same hash convention `Association.DeviceHash`/
 * `PollingDevice.DeviceHash` document.
 */
/**
 * The `AttestationChallenge.InsertValid` digest tuple. One constant for the ceremony and for the
 * LEG 1 batch plan, so the digest the officer signs in a batch is the one the CHECK recomputes.
 * Bind names `challengeNonce`/`challengeAuthorityId` avoid seedSignedMutation's reserved binds.
 */
const CHALLENGE_DIGEST_EXPR = 'select Digest(:tid, :challengeNonce, :challengeAuthorityId, :registrantId, :deviceKey, :electionId) as d'
/** `AssociationRequest.TransitionValid`'s challenge-echo clause: Digest(context.Tid, new.Id, new.Status, new.ChallengeNonce). */
const CHALLENGE_TRANSITION_DIGEST_EXPR = 'select Digest(:tid, :requestId, :status, :challengeNonce) as d'
/** `AssociationRequest.TransitionValid`'s decision clause: Digest(context.Tid, new.Id, new.Status, new.DecidedAt, new.RejectionReason). */
const TERMINAL_TRANSITION_DIGEST_EXPR = 'select Digest(:tid, :requestId, :status, :decidedAtDeferred, :rejectionReason) as d'
// The associate ceremony's digests, one constant each for the ceremony and the LEG 2 batch plan.
/** `Association`'s row-level signature digest. */
const ASSOCIATION_ROW_DIGEST_EXPR = 'select Digest(:registrantId, :deviceKey, :deviceHash, :attestationCid, :expiration) as d'
/** The `Association` insert's 'vrg' digest; it covers the row-level signature. */
const ASSOCIATION_INSERT_DIGEST_EXPR = 'select Digest(:tid, :registrantId, :deviceKey, :deviceHash, :attestationCid, :expirationDeferred, :rowSignorKey, :rowSignature) as d'
/** The `AssociationPrivate` insert's 'vrg' digest (`challengeNonce`, not `nonce`: a reserved bind). */
const ASSOCIATION_PRIVATE_DIGEST_EXPR = 'select Digest(:tid, :cid, :registrantId, :deviceKey, :deviceId, :attestationTimeDeferred, :challengeNonce, :attestationDetails, :expirationDeferred) as d'
/** The `Association` delete's 'vrg' digest. */
const ASSOCIATION_DELETE_DIGEST_EXPR = "select Digest(:tid, :registrantId, :deviceKey, 'delete') as d"
/** D-11's challenge consumption ('vrg' delete). */
const CHALLENGE_CONSUME_DIGEST_EXPR = "select Digest(:tid, :challengeNonce, 'delete') as d"

/** Values LEG 2's batch plan fixes before the officer signs, handed to `commitPreparedAssociation`. */
interface PlannedAssociationCommit {
  cid: string
  rowDigest: Uint8Array
  rowSignature: Signature
  associationTid: number
  privateTid: number
  consumeTid: number
}

/**
 * One old device link a device move changes. `ended` set: the link is replaced by the same row, re-signed, with
 * an Expiration of now. `ended` unset: a link of the NEW device key that an earlier move ended is removed, so the
 * new link can take its primary key.
 */
interface LinkChange {
  deviceKey: string
  deleteTid: number
  ended?: { insertTid: number, deviceHash: string | null, attestationCid: string | null, expiration: string, rowDigest: Uint8Array }
}

/** True while a link's Expiration is later than the election clock. An unreadable value is never current. */
function isCurrentLink (expiration: unknown): boolean {
  return typeof expiration === 'string' && Date.parse(toIsoZDatetime(expiration)) > electionNow()
}

/** One staged answer in a LEG 2 round (see `processPendingAssociationRequests`). */
interface AnswerRoundEntry {
  doc: StagedAttestation
  writer: AssociationEngine
  validated: { registrantId: string, deviceKey: string }
  /** Decided 'r' before any write (the race guard). */
  rejectionReason?: string
  /** associate()'s first half passed: commit it. */
  prepared?: PreparedAssociation
  /** associate() (its first half, or the row-level signature) threw: re-read before deciding. */
  associateErr?: unknown
  rowSignature?: Signature
}

/** LEG 2's per-entry plan: the terminal transition, and for a prepared answer its commit values. */
interface AnswerPlan {
  transitionTid: number
  decidedAt: string
  /** The transition digest when the outcome is already known to be 'r'. */
  transitionDigest?: Uint8Array
  commit?: Omit<PlannedAssociationCommit, 'rowSignature'>
}

export class AssociationEngine implements IAssociationEngine, IReassociationEngine {
  /**
   * D-18: same-process holding pen for a validated staged attestation answer, keyed by
   * `requestId`. NOT the durable home for an in-flight answer — that is the TRANSPORT's staging
   * area (`readStagedAttestations`, 51-06), which is where 51-09's driver actually reads answers
   * from in a real multi-process deployment. This map exists only because
   * `submitAssociationAttestation` needs somewhere to put a validated answer within a single
   * `AssociationEngine` instance's lifetime (e.g. same-process tests); a second table is
   * explicitly rejected by D-18, and `AssociationRequest.TransitionValid` admits only the two
   * 'vrg'-signed UPDATE transitions, neither of which this staging step is.
   */
  private readonly pendingAttestationAnswers = new Map<string, AssociationAttestationAnswer>()

  /** 62-18 (D-41): per-instance write-mode override, defaulting to the shipped
   * `REASSOCIATION_WRITE_MODE` verdict — exists so `association-removal.spec.ts`'s probe can
   * exercise BOTH modes against the same real schema in one spec run. Every pre-62-18
   * two-argument call site is unaffected (an omitted third argument resolves to `undefined`,
   * which `commitPreparedAssociation` treats as "use the shipped default"). */
  private readonly reassociationWriteMode?: ReassociationWriteMode

  /**
   * Schema version 2: the reached 'vrg' review session (a co-signed association decision) every
   * 'vrg' write of THIS instance derives from (signDerived). Set only on the short-lived instance
   * `reassociationHost().withVrgHeader(nonce)` builds for carrying out that one decision; never on a
   * shared engine, so no other request's write can inherit it.
   */
  private readonly vrgHeaderNonce?: string

  constructor (
    private readonly ctx?: EngineContext,
    private readonly verifier: IAttestationVerifier = new StubAttestationVerifier(),
    options?: { reassociationWriteMode?: ReassociationWriteMode, vrgHeaderNonce?: string }
  ) {
    this.reassociationWriteMode = options?.reassociationWriteMode
    this.vrgHeaderNonce = options?.vrgHeaderNonce
  }

  /** A short-lived engine whose every 'vrg' write derives from the reached review session `headerNonce`. */
  private derivedFrom (headerNonce: string): AssociationEngine {
    return new AssociationEngine(this.ctx, this.verifier, { reassociationWriteMode: this.reassociationWriteMode, vrgHeaderNonce: headerNonce })
  }

  /** Every 'vrg' ceremony of this engine goes through here, so a header-bound instance derives them all. */
  private seedVrgMutation (...args: Parameters<typeof seedSignedMutation>): Promise<string> {
    const [ctx, authorityId, scope, tid, digestExpr, digestParams, sign, options] = args
    const headerOptions = this.vrgHeaderNonce !== undefined && scope === 'vrg'
      ? { ...(options ?? {}), headerNonce: this.vrgHeaderNonce }
      : options
    return seedSignedMutation(ctx, authorityId, scope, tid, digestExpr, digestParams, sign, headerOptions)
  }

  /** Normalizes the Signature|callback union into a single callback shape (WR-04: shared). */
  private resolveSign (signatureOrCallback: SignatureOrCallback): (digest: Uint8Array) => Promise<Signature> {
    return resolveSignHelper(signatureOrCallback)
  }

  // ---------- Cid compute helper (pure, no insert — Pitfall 4) ----------

  /** AssociationPrivate.CidValid: Cid = cid(Digest(RegistrantId, DeviceKey, DeviceId, AttestationTime, Nonce, AttestationDetails, Expiration)). */
  private async computeAssociationPrivateCid (input: {
    registrantId: string
    deviceKey: string
    deviceId: string
    attestationTime: string
    nonce: string
    attestationDetails: string
    expiration: string
  }): Promise<string> {
    const ctx = this.ctx!
    const row = await getOnce(ctx.db, 'select cid(Digest(:registrantId, :deviceKey, :deviceId, :attestationTime, :nonce, :attestationDetails, :expiration)) as c', input)
    if (!row || row.c == null) {
      throw new Error('computeAssociationPrivateCid: cid(Digest(...)) returned null — crypto plugin not registered?')
    }
    return row.c as string
  }

  /**
   * D-12 — thin per-instance wrapper around the shared `resolveRecordValidity` helper
   * (`./record-validity.js`), which runs, field for field, the EXACT select-then-fallback shape
   * modeled on the EXISTING `ElectionAttestationPolicy` read above (`associate()`'s `policyRow`
   * lookup):
   *
   *   select RegistrantValidityDays, AssociationValidityDays
   *     from ElectionRecordValidityPolicy where ElectionId = :electionId
   *
   * A failure of that SELECT itself PROPAGATES (rejects `associate()`), never silently defaults —
   * the only silent-default case is "no row for this election, or `electionId` is `undefined`",
   * which falls back to the shared module's CONSERVATIVE named constants
   * (`DEFAULT_REGISTRANT_VALIDITY_DAYS`/`DEFAULT_ASSOCIATION_VALIDITY_DAYS`), never a permissive
   * window. Lifted into a shared free function — rather than kept inline here — so
   * `SignatureTasksEngine.finalizeRegistrantApproval` (the `Registrant`/`RegistrantPrivate`
   * expiration site) reads the SAME `ElectionRecordValidityPolicy` row without constructing an
   * `AssociationEngine` instance from `signature-tasks-engine.ts` (see 51-09-SUMMARY.md's "chosen
   * mechanism" note — the plan's other option).
   */
  private async resolveRecordValidity (electionId: string | undefined): Promise<{ registrantExpiration: string; associationExpiration: string }> {
    return resolveRecordValidityFromPolicy(this.ctx!, electionId)
  }

  // ---------- D-03: attestation-challenge issuance / removal ----------

  /**
   * D-03: issue a one-time `AttestationChallenge` nonce bound to
   * (RegistrantId, DeviceKey). `AuthorityId` is resolved from the
   * `Registrant` row (the interface takes no explicit authorityId param);
   * the schema's own `RegistrantIdValid` CHECK rejects a non-`Status='a'`
   * registrant at insert time.
   */
  async issueAttestationChallenge (
    registrantId: string,
    deviceKey: string,
    signatureOrCallback: SignatureOrCallback,
    electionId?: string
  ): Promise<AttestationChallenge> {
    return await this.issuePlannedChallenge(registrantId, deviceKey, signatureOrCallback, electionId)
  }

  /**
   * `issueAttestationChallenge`, optionally with a Tid and nonce fixed in advance by LEG 1's batch
   * plan (`planChallengeBatch`), so their digest was already in the batch the officer signed. Kept
   * private: no outside caller may choose a challenge nonce.
   */
  private async issuePlannedChallenge (
    registrantId: string,
    deviceKey: string,
    signatureOrCallback: SignatureOrCallback,
    electionId?: string,
    planned?: { tid: number, nonce: string }
  ): Promise<AttestationChallenge> {
    this.requireCtx('issueAttestationChallenge')
    const ctx = this.ctx!
    const tid = planned?.tid ?? await allocateTid(ctx.db, 'association')
    try {
      const registrantRow = await getOnce(ctx.db, 'select AuthorityId from Registrant where Id = :registrantId', { registrantId })
      if (!registrantRow) {
        throw new Error(`issueAttestationChallenge: Registrant not found for registrantId=${registrantId}`)
      }
      const authorityId = asText(registrantRow.AuthorityId, 'Registrant.AuthorityId')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nonce: string = planned?.nonce ?? (globalThis as any).crypto.randomUUID()
      const electionIdValue = electionId ?? null

      // NOTE: bind names `challengeNonce`/`challengeAuthorityId` (NOT `nonce`/`authorityId`) —
      // seedSignedMutation reserves `nonce`/`authorityId`/etc for ITS OWN ceremony bind params
      // and would silently overwrite a same-named digestParams entry (T-42-03 bug class found
      // via TDD on 42-03's RegistrationEngine: a `signature` key collided there; here the
      // colliding keys would have been the challenge's own Nonce/AuthorityId). `electionId`
      // does NOT collide with seedSignedMutation's reserved set (nonce/authorityId/signature).
      //
      // D-10 (51-05): the trailing `expiration`/`expirationDeferred` argument is GONE — removed
      // in lockstep with the schema's `AttestationChallenge.InsertValid` `Digest(...)` (D-10).
      // `:electionId` is now the LAST slot in this 6-argument tuple; both sides moved together
      // in the same commit (45-04/51-05 atomicity requirement) — a slot/arity mismatch fails
      // every insert.
      const digestExpr = CHALLENGE_DIGEST_EXPR
      const digestParams = { tid, challengeNonce: nonce, challengeAuthorityId: authorityId, registrantId, deviceKey, electionId: electionIdValue }
      const signingNonce = await this.seedVrgMutation(ctx, authorityId, 'vrg', tid, digestExpr, digestParams, this.resolveSign(signatureOrCallback))

      await ctx.db.exec(
        `insert into Registration.AttestationChallenge (Nonce, AuthorityId, RegistrantId, DeviceKey, ElectionId)
         with context SigningNonce = :signingNonce, Tid = ${tid}
         values (:nonce, :authorityId, :registrantId, :deviceKey, :electionId)`,
        {
          nonce,
          authorityId,
          registrantId,
          deviceKey,
          electionId: electionIdValue,
          signingNonce
        }
      )

      return { nonce, authorityId, registrantId, deviceKey, electionId: electionIdValue ?? undefined }
    } catch (err) {
      this.rethrow(err, 'issueAttestationChallenge')
    }
  }

  /** D-03: authority deletes a consumed/stale challenge ('vrg'-signed delete). */
  async removeAttestationChallenge (nonce: string, signatureOrCallback: SignatureOrCallback): Promise<void> {
    this.requireCtx('removeAttestationChallenge')
    const ctx = this.ctx!
    const tid = await allocateTid(ctx.db, 'association')
    try {
      const row = await getOnce(ctx.db, 'select AuthorityId from Registration.AttestationChallenge where Nonce = :nonce', { nonce })
      if (!row) {
        throw new Error(`removeAttestationChallenge: AttestationChallenge not found for nonce=${nonce}`)
      }
      const authorityId = asText(row.AuthorityId, 'AttestationChallenge.AuthorityId')

      // NOTE: `challengeNonce` (not `nonce`) — avoids the seedSignedMutation reserved-bind collision (see issueAttestationChallenge).
      const digestExpr = "select Digest(:tid, :challengeNonce, 'delete') as d"
      const digestParams = { tid, challengeNonce: nonce }
      const signingNonce = await this.seedVrgMutation(ctx, authorityId, 'vrg', tid, digestExpr, digestParams, this.resolveSign(signatureOrCallback))

      // D-10 (51-05): the `with context` clause's `now` param is GONE — `context.now` was used
      // by nothing in this table except the removed `ExpirationFuture` CHECK.
      await ctx.db.exec(
        `delete from Registration.AttestationChallenge
         with context SigningNonce = :signingNonce, Tid = ${tid}
         where Nonce = :nonce`,
        { nonce, signingNonce }
      )
    } catch (err) {
      this.rethrow(err, 'removeAttestationChallenge')
    }
  }

  // ---------- D-03..D-06: the associate ceremony ----------

  buildAssociate (): IAssociationAssociateBuilder {
    return new AssociationAssociateBuilder(this)
  }

  /**
   * D-03/D-04/D-05/D-06/D-07: the multi-row associate ceremony.
   *
   * 1. Load the `AttestationChallenge` bound to (nonce, registrantId, deviceKey) —
   *    a mismatch on ANY of the three (wrong nonce, wrong registrant, wrong
   *    device) fails the lookup, which is the structural nonce-replay
   *    mitigation (T-42-02): the nonce cannot be redirected to a different
   *    registrant+device pair.
   * 2. Call `IAttestationVerifier.verify(challenge, attestation)` BEFORE
   *    opening any transaction (D-07) — reject on `!ok`, no row written.
   * 3. D-06 device-uniqueness: reject if `AssociationPrivate` already has a
   *    row for this `DeviceId` under a DIFFERENT `RegistrantId`, UNLESS a
   *    `PollingDevice` row whitelists `sha256(DeviceId)` for this authority
   *    (the shared-tablet waiver). Engine-side only — no cross-row CHECK.
   * 4. BEGIN. Compute `AssociationPrivate.Cid` (pure select). Insert the
   *    public `Association` FIRST (its own row-level `SignatureValid`
   *    signature PLUS a 'vrg' AdminSigning ceremony, mirroring
   *    `RegistrationEngine.createRegistrant`'s two-digest pattern) — THEN
   *    `AssociationPrivate` (`AssociationCidMatch` needs the public row to
   *    already exist). COMMIT, ROLLBACK on any failure.
   * 5. D-11 (51-05): AFTER step 4's transaction COMMITs, DELETE the matched
   *    `AttestationChallenge` row under its own `'vrg'`-signed delete ceremony,
   *    in a SEPARATE transaction — a replay with the same nonce then fails at
   *    step 1's lookup. NOT folded into step 4's transaction: `AssociationPrivate
   *    .ChallengeValid` is a deferred (subquery) CHECK that Quereus evaluates
   *    against the transaction's FINAL row state at COMMIT, so deleting the
   *    challenge inside that same transaction made the already-satisfied CHECK
   *    fail (empirically confirmed via TDD). A failure in step 4 never reaches
   *    this step at all, so the challenge is trivially left intact for the
   *    device to retry — single-use is enforced by BOTH this consumption AND
   *    the pre-existing Association primary-key collision (D-06).
   *
   * D-10/D-12 (51-09): `AttestationChallenge` carries no `Expiration` — the challenge no longer
   * supplies an expiration value. `Association`/`AssociationPrivate.Expiration` are computed here
   * from the authority's OWN per-election `ElectionRecordValidityPolicy` row (via
   * `resolveRecordValidity`, above), with a CONSERVATIVE named-constant fallback when no such row
   * exists. The expiration is authority policy, per election — it does NOT derive from the
   * challenge, and `AssociateInit` deliberately still carries no expiration field: the voter does
   * not propose the validity window of a record the authority signs. This is deliberately NOT a
   * ten-year window — see `ConfirmationScreen.tsx:150`'s `TEN_YEARS_MS` "dev posture", the exact
   * anti-pattern D-12 exists to retire.
   */
  async associate (init: AssociateInit, signatureOrCallback: SignatureOrCallback): Promise<void> {
    this.requireCtx('associate')
    // NOTE: deliberately NO try/catch here — matches the ORIGINAL (pre-62-18) method shape
    // exactly: everything `prepareAssociation` does (challenge lookup, the D-07 verify-before-
    // transaction gate, device uniqueness) was never wrapped by `this.rethrow`, and a caller
    // depends on that (`attestation-verdict.spec.ts`'s ordering-guard case (a) asserts
    // `caught.cause` survives UNCHANGED — `rethrow` would strip it). Only
    // `commitPreparedAssociation`'s transactional section keeps its own rethrow wrapping, exactly
    // where the original method's own try/catch began (at `BEGIN`).
    const prepared = await this.prepareAssociation(init)
    await this.commitPreparedAssociation(prepared, signatureOrCallback)
  }

  /**
   * 62-18 (D-41) — everything `associate()` used to do BEFORE `BEGIN`, split out so the D-41
   * compound write (`commitPreparedAssociation`, below) can run the SAME verification exactly
   * once whether this is a first association or a re-association's new-device leg. Steps 1-3 of
   * `associate()`'s own doc comment above, UNCHANGED (moved verbatim — same messages, same order,
   * same fail-closed gates).
   *
   * `options.registrantIdForChallenge`, when supplied, is the registrantId the
   * `AttestationChallenge` row was issued under (the `IReassociationEngine` re-association driver
   * issues the challenge for the ALREADY-RESOLVED registrant, so this defaults to `init.registrantId`
   * — the two are the same value on every call this plan makes, but kept distinct so a future
   * caller is never forced to synthesize a matching `init.registrantId` just to look up the row).
   */
  private async prepareAssociation (
    init: AssociateInit,
    options?: { registrantIdForChallenge?: string }
  ): Promise<PreparedAssociation> {
    const ctx = this.ctx!
    const { registrantId, deviceKey, deviceHash, nonce, attestation } = init
    const challengeRegistrantId = options?.registrantIdForChallenge ?? registrantId

    const challengeRow = await getOnce(ctx.db, 'select Nonce, AuthorityId, RegistrantId, DeviceKey, ElectionId from Registration.AttestationChallenge where Nonce = :nonce and RegistrantId = :registrantId and DeviceKey = :deviceKey', { nonce, registrantId: challengeRegistrantId, deviceKey })
    if (!challengeRow) {
      throw new Error(
        `AssociationEngine.associate: no AttestationChallenge found for nonce=${nonce} registrantId=${challengeRegistrantId} deviceKey=${deviceKey} — either it was never issued, has already been consumed, or does not bind this exact (registrant, device) pair`
      )
    }
    const challenge: AttestationChallenge = {
      nonce: asText(challengeRow.Nonce, 'AttestationChallenge.Nonce'),
      authorityId: asText(challengeRow.AuthorityId, 'AttestationChallenge.AuthorityId'),
      registrantId: asText(challengeRow.RegistrantId, 'AttestationChallenge.RegistrantId'),
      deviceKey: asText(challengeRow.DeviceKey, 'AttestationChallenge.DeviceKey'),
      // D-14a: null (unset) ElectionId reads back as undefined — associate()'s policy gate
      // (below) treats a missing electionId as fail-closed attestation-required (Assumption A5).
      electionId: challengeRow.ElectionId == null ? undefined : asText(challengeRow.ElectionId, 'AttestationChallenge.ElectionId')
    }

    // D-14c/A5/CR-03 (LOCKED, fail-closed): read the election's attestation policy and skip
    // verifier.verify() ONLY when a policy row exists AND AttestationRequired is exactly 0.
    // No row (unconfigured election), a null challenge.electionId, or any non-zero/unexpected
    // value ⇒ attestation is REQUIRED. A failure in this SELECT itself propagates (rejects
    // associate()) rather than silently skipping — fail-closed by rejection, never by omission.
    const policyRow = await getOnce(ctx.db, 'select AttestationRequired from ElectionAttestationPolicy where ElectionId = :electionId', { electionId: challenge.electionId ?? null })
    const attestationRequired = policyRow == null || Number(policyRow.AttestationRequired) !== 0

    // D-07 seam — verify BEFORE opening any transaction; no row written on rejection.
    if (attestationRequired) {
      const verification: AttestationVerification = await this.verifier.verify(challenge, attestation)

      // D-03/T-47-11/T-47-12 (LOCKED ORDER — do not reorder): the verdict is
      // recorded HERE, unconditionally on both the pass and the fail path,
      // BEFORE the fail-closed gate below AND before `await ctx.db.exec('BEGIN')`
      // further down — recording failures is the entire point of D-03, and an
      // insert placed after the throw or inside the transaction would record
      // nothing on the fail path (the transaction is never opened there, and a
      // ROLLBACK would erase it anyway). The record's own outcome is CAPTURED,
      // never let to influence the gate directly: a storage failure must never
      // be able to mask or re-shape the "attestation verification failed"
      // rejection (a caller distinguishing "attestation rejected" from
      // "storage error" would mis-classify a rejected device), and on the pass
      // path a record failure must never be silently swallowed.
      let recordError: unknown
      try {
        await this.recordAttestationVerdict(registrantId, deviceKey, verification)
      } catch (err) {
        recordError = err
      }

      if (!verification.ok) {
        const message = `AssociationEngine.associate: attestation verification failed${verification.reason ? `: ${verification.reason}` : ''}`
        throw recordError !== undefined ? new Error(message, { cause: recordError }) : new Error(message)
      }

      if (recordError !== undefined) throw recordError
    }

    // D-06 device-uniqueness (authority-side — needs the private DeviceId).
    //
    // WR-02 (51-REVIEW) — THIS CHECK IS STRUCTURALLY INERT ON iOS. It keys on
    // `AssociationPrivate.DeviceId`, which on iOS is the App Attest key id
    // (`real-attestation-producer.ts`: "iOS has no stable device id by design"). An App Attest
    // key id is an APP-INSTALL identity, not a device identity: `provisionDeviceKey` calls
    // `DCAppAttestService.generateKey()` unconditionally and overwrites the stored id, and
    // `attestKey` may be called only ONCE per key — so a re-attestation REQUIRES a fresh key id
    // (ATTESTATION-CONTRACT-IOS.md §9). The same physical iPhone therefore presents a DIFFERENT
    // `deviceId` for every ceremony, this lookup never matches, and no `PollingDevice` waiver is
    // ever demanded. The Sybil control this comment and the schema comment both describe is
    // enforced on ANDROID ONLY.
    //
    // Do not read a passing iOS association as evidence that device uniqueness held. Closing this
    // needs either a durable iOS device identity (none exists at Bar A) or a policy flag that
    // refuses iOS where uniqueness is required — `ElectionAttestationPolicy` has no such column
    // today, so it is a schema change, not a local fix.
    const deviceIdHash = sha256Hex(attestation.deviceId)

    // WR-01 (51-REVIEW): `Association.DeviceHash` is AUTHORITY-DERIVED, never taken from the wire.
    //
    // The schema documents it as "sha256 hash of the device's ID" and the public
    // `AssociationDeviceHash` index is the TRANSPARENCY mechanism for spotting one physical
    // device across registrants — but no CHECK binds the column to `AssociationPrivate.DeviceId`.
    // `init.deviceHash` reaches here from `doc.answer.deviceHash`, i.e. off the wire, so a voter
    // who published `sha256("some-other-device-id")` could manufacture a collision or hide a real
    // one, and the index would faithfully report the fabrication.
    //
    // The submitted field is therefore treated as a BOOLEAN TOGGLE ("publish my device hash"),
    // and the VALUE published is always the one derived here. A submitted value that disagrees is
    // rejected rather than silently corrected, so a caller that computed it differently gets an
    // attributable error instead of a row that does not say what they think it says.
    if (deviceHash !== undefined && deviceHash !== deviceIdHash) {
      throw new Error(
        'AssociationEngine.associate: init.deviceHash does not equal sha256(attestation.deviceId) — Association.DeviceHash is authority-derived and may not be chosen by the submitter (WR-01)'
      )
    }
    const publishedDeviceHash = deviceHash === undefined ? null : deviceIdHash
    const conflictingRow = await getOnce(ctx.db, 'select RegistrantId from AssociationPrivate where DeviceId = :deviceId and RegistrantId <> :registrantId limit 1', { deviceId: attestation.deviceId, registrantId })
    if (conflictingRow) {
      const waiverRow = await getOnce(ctx.db, 'select AuthorityId from PollingDevice where AuthorityId = :authorityId and DeviceHash = :deviceHash', { authorityId: challenge.authorityId, deviceHash: deviceIdHash })
      if (!waiverRow) {
        throw new Error(
          `AssociationEngine.associate: device already associated with a different registrant (no PollingDevice waiver present for this device — D-06)`
        )
      }
    }

    // D-10/D-12 (51-09): the challenge no longer carries an expiration (D-10 removed
    // `AttestationChallenge.Expiration`) — read the authority-owned per-election
    // `ElectionRecordValidityPolicy` row instead (conservative named-constant fallback when no
    // such row exists). Do NOT change this to a ten-year window — see
    // `ConfirmationScreen.tsx:150`'s `TEN_YEARS_MS`, the exact "dev posture" anti-pattern D-12
    // exists to retire.
    const { associationExpiration: expiration } = await this.resolveRecordValidity(challenge.electionId)
    const expirationDeferred = toDeferredCheckDatetime(expiration)
    const attestationTime = toIsoZDatetime(attestation.attestationTime)
    const attestationTimeDeferred = toDeferredCheckDatetime(attestationTime)
    const attestationDetailsJson = JSON.stringify({
      location: attestation.location,
      attestationStatement: attestation.attestationStatement,
      certificateChain: attestation.certificateChain,
      platformDetails: attestation.platformDetails
    })

    return {
      registrantId,
      deviceKey,
      nonce,
      challenge,
      attestation,
      expiration,
      expirationDeferred,
      attestationTime,
      attestationTimeDeferred,
      attestationDetailsJson,
      publishedDeviceHash
    }
  }

  /**
   * 62-18 (D-41) — the commit half of the associate ceremony (steps 4/5 of `associate()`'s own
   * doc comment, UNCHANGED — same digests, same insert order, same D-11 post-commit challenge
   * consumption). `revoke`, when present, ENDS the links of `revoke.deviceKeys` (the registrant's
   * OLD device keys) with or before the new insert, per the engine's write mode
   * (`this.reassociationWriteMode ?? REASSOCIATION_WRITE_MODE`):
   *
   *   - 'single-transaction': inside this method's own `BEGIN`, sorted, BEFORE the Association
   *     insert. On any error the whole transaction ROLLBACKs, so a failed move changes nothing.
   *   - 'delete-then-insert': in a transaction of their own, committed BEFORE this method opens the
   *     insert's transaction.
   *
   * An ended link stays on record with an Expiration of now. It used to be deleted, and the tally
   * reads links when it runs: a voter who voted and then moved to a new phone made their whole vote
   * block invalid, and the other voters in it lost their votes (run `two-devices-1217b`, 2026-12-17:
   * cast 6, valid 3, excluded 2). An ended link still authorizes the vote it already signed (the
   * tally compares Expiration with votingStarts) and no new one (VoteBlockVoter.VoterAssociated
   * compares it with now). It is never cleaned up, because the tally can be recomputed at any time.
   *
   * Association rows take no UPDATE, so ending one is a signed delete plus an insert of the same row,
   * re-signed over the new Expiration.
   *
   * Verification already happened in `prepareAssociation` (called by this method's caller) BEFORE
   * either path runs, so a failed attestation never reaches a revoke (research ruling 2, A5): the
   * registrant's old device is untouched whenever this method is never called.
   */
  private async commitPreparedAssociation (
    prepared: PreparedAssociation,
    signatureOrCallback: SignatureOrCallback,
    revoke?: { registrantId: string; deviceKeys: readonly string[] },
    planned?: PlannedAssociationCommit
  ): Promise<void> {
    const ctx = this.ctx!
    const { registrantId, deviceKey, nonce, challenge, attestation, expiration, expirationDeferred, attestationTime, attestationTimeDeferred, attestationDetailsJson, publishedDeviceHash } = prepared

    const writeMode = this.reassociationWriteMode ?? REASSOCIATION_WRITE_MODE
    const changes = await this.planLinkChanges(registrantId, deviceKey, revoke)

    // A move adds signatures to the ceremony. For an officer (one prompt per signature on a phone) every
    // digest known now is signed in one batch, and the inserts that cover a row signature in a second.
    const signsInBatches = changes.length > 0 && planned === undefined && typeof signatureOrCallback === 'function' && peerSignerOf(signatureOrCallback) === undefined
    const plan = signsInBatches ? await this.planMoveCommit(prepared) : undefined
    const plainSign = this.resolveSign(signatureOrCallback)
    const firstSign = plan === undefined
      ? plainSign
      : createBatchedSigner([
        ...await this.linkChangeDigests(registrantId, changes),
        plan.rowDigest,
        await this.digestOf(CHALLENGE_CONSUME_DIGEST_EXPR, { tid: plan.consumeTid, challengeNonce: nonce })
      ], plainSign)

    if (changes.length > 0 && writeMode === 'delete-then-insert') {
      await ctx.db.exec('BEGIN')
      try {
        await this.writeLinkChanges(challenge.authorityId, registrantId, changes, firstSign, firstSign)
        await ctx.db.exec('COMMIT')
      } catch (err) {
        await ctx.db.exec('ROLLBACK')
        throw err
      }
    }

    // Restored outer try/catch -> rethrow('associate'), matching the ORIGINAL method's own
    // wrapping exactly (begins at BEGIN, covers the write transaction AND the post-commit
    // challenge consumption below) — everything BEFORE this point (prepareAssociation, and the
    // optional delete-then-insert pre-transaction ceremonies above) stays UNWRAPPED, preserving
    // `attestation-verdict.spec.ts`'s ordering-guard `.cause` assertion.
    try {
      let insertSign = plainSign
      if (plan !== undefined) {
        planned = { ...plan, rowSignature: await firstSign(plan.rowDigest) }
        insertSign = createBatchedSigner([
          ...await this.endedInsertDigests(registrantId, changes, firstSign),
          ...await this.associationInsertDigests(prepared, planned)
        ], plainSign)
      }
      await ctx.db.exec('BEGIN')
      try {
      if (changes.length > 0 && writeMode === 'single-transaction') {
        await this.writeLinkChanges(challenge.authorityId, registrantId, changes, firstSign, insertSign)
      }

      // LEG 2's batch plan (when given) fixed the Cid, the Tids and the row-level signature before
      // the officer signed; everything else below is the ceremony unchanged.
      const cid = planned?.cid ?? await this.computeAssociationPrivateCid({
        registrantId,
        deviceKey,
        deviceId: attestation.deviceId,
        attestationTime,
        nonce,
        attestationDetails: attestationDetailsJson,
        expiration
      })

      // ---- Association (public row) FIRST — AssociationCidMatch (below) needs it. ----
      const associationTid = planned?.associationTid ?? await allocateTid(ctx.db, 'association')
      const rowDigestRow = await getOnce(ctx.db, ASSOCIATION_ROW_DIGEST_EXPR, { registrantId, deviceKey, deviceHash: publishedDeviceHash, attestationCid: cid, expiration })
      if (!rowDigestRow || rowDigestRow.d == null) {
        throw new Error('AssociationEngine.associate: Digest() returned null for Association row-level signature — crypto plugin not registered?')
      }
      const rowDigest = digestToBytes(rowDigestRow.d)
      // A planned signature is used only for the very digest it was made over.
      const rowSignature = planned !== undefined && bytesToHex(planned.rowDigest) === bytesToHex(rowDigest)
        ? planned.rowSignature
        : await firstSign(rowDigest)

      const associationDigestExpr = ASSOCIATION_INSERT_DIGEST_EXPR
      const associationDigestParams = {
        tid: associationTid,
        registrantId,
        deviceKey,
        deviceHash: publishedDeviceHash,
        attestationCid: cid,
        expirationDeferred,
        rowSignorKey: rowSignature.signerKey,
        rowSignature: rowSignature.signature
      }
      const associationNonce = await this.seedVrgMutation(
        ctx,
        challenge.authorityId,
        'vrg',
        associationTid,
        associationDigestExpr,
        associationDigestParams,
        insertSign,
        { ownsTransaction: false }
      )

      await ctx.db.exec(
        `insert into Association (RegistrantId, DeviceKey, DeviceHash, AttestationCid, Expiration, SignorKey, Signature)
         with context SigningNonce = :signingNonce, Tid = ${associationTid}, now = :now
         values (:registrantId, :deviceKey, :deviceHash, :attestationCid, :expiration, :signorKey, :signature)`,
        {
          registrantId,
          deviceKey,
          deviceHash: publishedDeviceHash,
          attestationCid: cid,
          expiration,
          signorKey: rowSignature.signerKey,
          signature: rowSignature.signature,
          signingNonce: associationNonce,
          now: nowCanonicalDatetime()
        }
      )

      // ---- AssociationPrivate (authority-held) SECOND — re-derives the SAME Cid. ----
      // NOTE: `challengeNonce` (not `nonce`) — avoids the seedSignedMutation reserved-bind
      // collision (see issueAttestationChallenge's doc comment); this is the AttestationChallenge
      // nonce this attestation answered, stored in AssociationPrivate.Nonce.
      const privateTid = planned?.privateTid ?? await allocateTid(ctx.db, 'association')
      const privateDigestExpr = ASSOCIATION_PRIVATE_DIGEST_EXPR
      const privateDigestParams = {
        tid: privateTid,
        cid,
        registrantId,
        deviceKey,
        deviceId: attestation.deviceId,
        attestationTimeDeferred,
        challengeNonce: nonce,
        attestationDetails: attestationDetailsJson,
        expirationDeferred
      }
      const privateNonce = await this.seedVrgMutation(
        ctx,
        challenge.authorityId,
        'vrg',
        privateTid,
        privateDigestExpr,
        privateDigestParams,
        insertSign,
        { ownsTransaction: false }
      )

      await ctx.db.exec(
        `insert into AssociationPrivate (Cid, RegistrantId, DeviceKey, DeviceId, AttestationTime, Nonce, AttestationDetails, Expiration)
         with context SigningNonce = :signingNonce, Tid = ${privateTid}, now = :now
         values (:cid, :registrantId, :deviceKey, :deviceId, :attestationTime, :nonce, :attestationDetails, :expiration)`,
        {
          cid,
          registrantId,
          deviceKey,
          deviceId: attestation.deviceId,
          attestationTime,
          nonce,
          attestationDetails: attestationDetailsJson,
          expiration,
          signingNonce: privateNonce,
          now: nowCanonicalDatetime()
        }
      )

      await ctx.db.exec('COMMIT')
    } catch (innerErr) {
      await ctx.db.exec('ROLLBACK')
      throw innerErr
    }

    // ---- D-11 (51-05): consume the challenge — its OWN transaction, run ONLY after the
    // Association/AssociationPrivate write above has durably COMMITted. This is NOT folded
    // into that transaction (a deliberate deviation from the original plan text, which asked
    // for the delete inside the same BEGIN/COMMIT): AssociationPrivate.ChallengeValid is a
    // subquery ("deferred") CHECK, and empirically (via TDD — every associate() test failed
    // with "CHECK constraint failed: ChallengeValid" once the in-transaction delete was added)
    // Quereus evaluates deferred CHECKs against the transaction's FINAL row state at COMMIT,
    // not per-statement. Deleting AttestationChallenge inside the same transaction as the
    // AssociationPrivate insert made that already-satisfied CHECK fail at commit — the exact
    // "deferred-CHECK sibling-row visibility" class this project has hit before (quereus #25).
    //
    // Consequence: the write and the consumption are two honest, sequential transactions, not
    // one atomic unit. A crash in the narrow window between them would leave a used-but-not-
    // yet-deleted challenge — NOT a live replay vector, because a second associate() attempt
    // for the same (registrantId, deviceKey) is independently rejected by the Association
    // primary-key collision (D-06 structural — proven in association.spec.ts's "replay-reject"
    // suite). Single-use is therefore enforced by TWO independent layers (PK collision +
    // this consumption), not by this delete alone.
    //
    // Modeled on removeAttestationChallenge's existing 'vrg'-signed delete ceremony shape,
    // called with its OWN transaction (no `ownsTransaction: false` — the outer BEGIN/COMMIT
    // above has already closed).
    const consumeTid = planned?.consumeTid ?? await allocateTid(ctx.db, 'association')
    // NOTE: `challengeNonce` (not `nonce`) — avoids the seedSignedMutation reserved-bind
    // collision (see issueAttestationChallenge's doc comment).
    const consumeDigestExpr = CHALLENGE_CONSUME_DIGEST_EXPR
    const consumeDigestParams = { tid: consumeTid, challengeNonce: nonce }
    const consumeNonce = await this.seedVrgMutation(
      ctx,
      challenge.authorityId,
      'vrg',
      consumeTid,
      consumeDigestExpr,
      consumeDigestParams,
      firstSign
    )
    // D-10 (51-05): the `with context` clause's `now` param is GONE from this table.
    await ctx.db.exec(
      `delete from Registration.AttestationChallenge
       with context SigningNonce = :signingNonce, Tid = ${consumeTid}
       where Nonce = :nonce`,
      { nonce, signingNonce: consumeNonce }
    )
    } catch (err) {
      this.rethrow(err, 'associate')
    }
  }

  /** What a device move changes on record: every current old link it retires, and an ended link of the new key. */
  private async planLinkChanges (registrantId: string, newDeviceKey: string, revoke?: { deviceKeys: readonly string[] }): Promise<LinkChange[]> {
    const ctx = this.ctx!
    const endedAt = this.linkEndTimes().endedAt
    const changes: LinkChange[] = []
    for (const oldDeviceKey of [...new Set([newDeviceKey, ...(revoke?.deviceKeys ?? [])])].sort()) {
      const row = await getOnce(ctx.db, 'select DeviceHash, AttestationCid, Expiration from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey', { registrantId, deviceKey: oldDeviceKey })
      if (!row) continue
      const current = isCurrentLink(row.Expiration)
      if (oldDeviceKey === newDeviceKey) {
        // A current link of the new key is a replayed ceremony: left for the primary key to refuse (D-06).
        if (!current) changes.push({ deviceKey: oldDeviceKey, deleteTid: await allocateTid(ctx.db, 'association') })
        continue
      }
      if (!current) continue
      const deviceHash = row.DeviceHash == null ? null : asText(row.DeviceHash, 'Association.DeviceHash')
      const attestationCid = row.AttestationCid == null ? null : asText(row.AttestationCid, 'Association.AttestationCid')
      changes.push({
        deviceKey: oldDeviceKey,
        deleteTid: await allocateTid(ctx.db, 'association'),
        ended: {
          insertTid: await allocateTid(ctx.db, 'association'),
          deviceHash,
          attestationCid,
          expiration: endedAt,
          rowDigest: await this.digestOf(ASSOCIATION_ROW_DIGEST_EXPR, { registrantId, deviceKey: oldDeviceKey, deviceHash, attestationCid, expiration: endedAt })
        }
      })
    }
    return changes
  }

  /**
   * When a link ended now stops, and the `context.now` its insert is written with. The schema takes no row
   * that has already expired (ExpirationFuture), so the insert is dated one second before the end; that way
   * the link has ended by the time the move commits, not a second later.
   */
  private linkEndTimes (endedAt?: string): { endedAt: string, writtenAt: string } {
    const endMs = endedAt === undefined ? Math.floor(electionNow() / 1000) * 1000 : Date.parse(endedAt)
    return { endedAt: toIsoZDatetime(endMs), writtenAt: new Date(endMs - 1000).toISOString().slice(0, 19) }
  }

  /** Writes `changes` inside the caller's open transaction. */
  private async writeLinkChanges (
    authorityId: string,
    registrantId: string,
    changes: readonly LinkChange[],
    sign: (digest: Uint8Array) => Promise<Signature>,
    insertSign: (digest: Uint8Array) => Promise<Signature>
  ): Promise<void> {
    const ctx = this.ctx!
    for (const { deviceKey, deleteTid, ended } of changes) {
      const deleteNonce = await this.seedVrgMutation(ctx, authorityId, 'vrg', deleteTid, ASSOCIATION_DELETE_DIGEST_EXPR, { tid: deleteTid, registrantId, deviceKey }, sign, { ownsTransaction: false })
      await ctx.db.exec(
        `delete from Association
         with context SigningNonce = :signingNonce, Tid = ${deleteTid}, now = :now
         where RegistrantId = :registrantId and DeviceKey = :deviceKey`,
        { registrantId, deviceKey, signingNonce: deleteNonce, now: nowCanonicalDatetime() }
      )
      if (ended === undefined) continue
      const rowSignature = await sign(ended.rowDigest)
      const insertNonce = await this.seedVrgMutation(ctx, authorityId, 'vrg', ended.insertTid, ASSOCIATION_INSERT_DIGEST_EXPR, this.endedInsertParams(registrantId, deviceKey, ended, rowSignature), insertSign, { ownsTransaction: false })
      await ctx.db.exec(
        `insert into Association (RegistrantId, DeviceKey, DeviceHash, AttestationCid, Expiration, SignorKey, Signature)
         with context SigningNonce = :signingNonce, Tid = ${ended.insertTid}, now = :now
         values (:registrantId, :deviceKey, :deviceHash, :attestationCid, :expiration, :signorKey, :signature)`,
        {
          registrantId,
          deviceKey,
          deviceHash: ended.deviceHash,
          attestationCid: ended.attestationCid,
          expiration: ended.expiration,
          signorKey: rowSignature.signerKey,
          signature: rowSignature.signature,
          signingNonce: insertNonce,
          now: this.linkEndTimes(ended.expiration).writtenAt
        }
      )
    }
  }

  private endedInsertParams (registrantId: string, deviceKey: string, ended: NonNullable<LinkChange['ended']>, rowSignature: Signature): Record<string, string | number | null> {
    return {
      tid: ended.insertTid,
      registrantId,
      deviceKey,
      deviceHash: ended.deviceHash,
      attestationCid: ended.attestationCid,
      expirationDeferred: toDeferredCheckDatetime(ended.expiration),
      rowSignorKey: rowSignature.signerKey,
      rowSignature: rowSignature.signature
    }
  }

  /** The digests of `changes` that depend on no other signature: each delete, and each ended row itself. */
  private async linkChangeDigests (registrantId: string, changes: readonly LinkChange[]): Promise<Uint8Array[]> {
    const digests: Uint8Array[] = []
    for (const { deviceKey, deleteTid, ended } of changes) {
      digests.push(await this.digestOf(ASSOCIATION_DELETE_DIGEST_EXPR, { tid: deleteTid, registrantId, deviceKey }))
      if (ended !== undefined) digests.push(ended.rowDigest)
    }
    return digests
  }

  /** The insert digests of the ended rows; each covers the row signature `sign` gives. */
  private async endedInsertDigests (registrantId: string, changes: readonly LinkChange[], sign: (digest: Uint8Array) => Promise<Signature>): Promise<Uint8Array[]> {
    const digests: Uint8Array[] = []
    for (const { deviceKey, ended } of changes) {
      if (ended === undefined) continue
      digests.push(await this.digestOf(ASSOCIATION_INSERT_DIGEST_EXPR, this.endedInsertParams(registrantId, deviceKey, ended, await sign(ended.rowDigest))))
    }
    return digests
  }

  /** Fixes the Cid, the Tids and the row digest of a device move's new link, so they can be signed in a batch. */
  private async planMoveCommit (p: PreparedAssociation): Promise<Omit<PlannedAssociationCommit, 'rowSignature'>> {
    const cid = await this.computeAssociationPrivateCid({
      registrantId: p.registrantId,
      deviceKey: p.deviceKey,
      deviceId: p.attestation.deviceId,
      attestationTime: p.attestationTime,
      nonce: p.nonce,
      attestationDetails: p.attestationDetailsJson,
      expiration: p.expiration
    })
    const firstTid = await allocateTid(this.ctx!.db, 'association', 3)
    return {
      cid,
      associationTid: firstTid,
      privateTid: firstTid + 1,
      consumeTid: firstTid + 2,
      rowDigest: await this.digestOf(ASSOCIATION_ROW_DIGEST_EXPR, { registrantId: p.registrantId, deviceKey: p.deviceKey, deviceHash: p.publishedDeviceHash, attestationCid: cid, expiration: p.expiration })
    }
  }

  // ---------- reads / removal ----------

  // The three reads below return CURRENT links only. A device move keeps the old link on record, ended
  // (commitPreparedAssociation); the tally reads those rows itself (election-results-engine.ts).

  /** D-04 information-disclosure boundary: exposes at most `DeviceHash` — never `AssociationPrivate.DeviceId`. */
  async getAssociation (registrantId: string, deviceKey: string): Promise<Association | undefined> {
    if (!this.ctx) return undefined
    try {
      const row = await getOnce(this.ctx.db, 'select RegistrantId, DeviceKey, DeviceHash, AttestationCid, Expiration, SignorKey, Signature from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey', { registrantId, deviceKey })
      if (!row || !isCurrentLink(row.Expiration)) return undefined
      return {
        registrantId: asText(row.RegistrantId, 'Association.RegistrantId'),
        deviceKey: asText(row.DeviceKey, 'Association.DeviceKey'),
        deviceHash: row.DeviceHash == null ? undefined : asText(row.DeviceHash, 'Association.DeviceHash'),
        attestationCid: row.AttestationCid == null ? undefined : asText(row.AttestationCid, 'Association.AttestationCid'),
        // CR-02: a datetime-column read-back is Z-stripped (Quereus canonical form); re-stamp
        // it to UTC via toIsoZDatetime (which appends `Z` to the bare form) rather than
        // returning the ambiguous string a caller's `new Date(...)` would misread as local time.
        expiration: toIsoZDatetime(row.Expiration as string),
        signorKey: asText(row.SignorKey, 'Association.SignorKey'),
        signature: asText(row.Signature, 'Association.Signature')
      }
    } catch (err) {
      this.rethrow(err, 'getAssociation')
    }
  }

  /**
   * Array variant of `getAssociation` — every public `Association` row bound
   * to `registrantId`. Same column list as the point read, hence the same
   * D-04 information-disclosure boundary by construction.
   */
  async getAssociations (registrantId: string): Promise<Association[]> {
    if (!this.ctx) return []
    const ctx = this.ctx
    const out: Association[] = []
    try {
      for await (const row of ctx.db.eval(
        'select RegistrantId, DeviceKey, DeviceHash, AttestationCid, Expiration, SignorKey, Signature from Association where RegistrantId = :registrantId',
        { registrantId }
      )) {
        if (!isCurrentLink(row.Expiration)) continue
        out.push({
          registrantId: asText(row.RegistrantId, 'Association.RegistrantId'),
          deviceKey: asText(row.DeviceKey, 'Association.DeviceKey'),
          deviceHash: row.DeviceHash == null ? undefined : asText(row.DeviceHash, 'Association.DeviceHash'),
          attestationCid: row.AttestationCid == null ? undefined : asText(row.AttestationCid, 'Association.AttestationCid'),
          expiration: toIsoZDatetime(row.Expiration as string),
          signorKey: asText(row.SignorKey, 'Association.SignorKey'),
          signature: asText(row.Signature, 'Association.Signature')
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getAssociations')
    }
  }

  /**
   * D-23a reverse lookup — every public `Association` row bound to a DEVICE
   * rather than to a registrant.
   *
   * `Association`'s primary key is `(RegistrantId, DeviceKey)` — `DeviceKey`
   * is the TRAILING column, so filtering on it alone is structurally a SCAN,
   * not a point lookup. This mirrors the existing `associate()` D-06
   * device-uniqueness precedent (`select RegistrantId from
   * AssociationPrivate where DeviceId = ...` above): a deliberate scan at
   * voter-local row counts, documented inline rather than backed by an
   * index. An index is NOT added per D-23a.
   *
   * Results are ordered `RegistrantId` ascending (mirrors
   * `getAttestationVerdicts`' documented ordering discipline). Same
   * seven-column projection and D-04 disclosure boundary as `getAssociation`
   * / `getAssociations`.
   */
  async getAssociationsByDeviceKey (deviceKey: string): Promise<Association[]> {
    if (!this.ctx) return []
    const ctx = this.ctx
    const out: Association[] = []
    try {
      for await (const row of ctx.db.eval(
        'select RegistrantId, DeviceKey, DeviceHash, AttestationCid, Expiration, SignorKey, Signature from Association where DeviceKey = :deviceKey order by RegistrantId asc',
        { deviceKey }
      )) {
        if (!isCurrentLink(row.Expiration)) continue
        out.push({
          registrantId: asText(row.RegistrantId, 'Association.RegistrantId'),
          deviceKey: asText(row.DeviceKey, 'Association.DeviceKey'),
          deviceHash: row.DeviceHash == null ? undefined : asText(row.DeviceHash, 'Association.DeviceHash'),
          attestationCid: row.AttestationCid == null ? undefined : asText(row.AttestationCid, 'Association.AttestationCid'),
          expiration: toIsoZDatetime(row.Expiration as string),
          signorKey: asText(row.SignorKey, 'Association.SignorKey'),
          signature: asText(row.Signature, 'Association.Signature')
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getAssociationsByDeviceKey')
    }
  }

  /**
   * D-11 inspect half: every outstanding `AttestationChallenge`, optionally
   * narrowed to one registrant. Pairs with `removeAttestationChallenge` (the
   * expire half) — a removed challenge disappears from this read for free.
   */
  async getAttestationChallenges (registrantId?: string): Promise<AttestationChallenge[]> {
    if (!this.ctx) return []
    const ctx = this.ctx
    const out: AttestationChallenge[] = []
    try {
      const sql = registrantId === undefined
        ? 'select Nonce, AuthorityId, RegistrantId, DeviceKey, ElectionId from Registration.AttestationChallenge'
        : 'select Nonce, AuthorityId, RegistrantId, DeviceKey, ElectionId from Registration.AttestationChallenge where RegistrantId = :registrantId'
      const params: Record<string, string> = registrantId === undefined ? {} : { registrantId }
      for await (const row of ctx.db.eval(sql, params)) {
        out.push({
          nonce: asText(row.Nonce, 'AttestationChallenge.Nonce'),
          authorityId: asText(row.AuthorityId, 'AttestationChallenge.AuthorityId'),
          registrantId: asText(row.RegistrantId, 'AttestationChallenge.RegistrantId'),
          deviceKey: asText(row.DeviceKey, 'AttestationChallenge.DeviceKey'),
          electionId: row.ElectionId == null ? undefined : asText(row.ElectionId, 'AttestationChallenge.ElectionId')
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getAttestationChallenges')
    }
  }

  /** 'vrg'-signed delete. */
  async removeAssociation (registrantId: string, deviceKey: string, signatureOrCallback: SignatureOrCallback): Promise<void> {
    this.requireCtx('removeAssociation')
    const ctx = this.ctx!
    const tid = await allocateTid(ctx.db, 'association')
    try {
      const existing = await getOnce(ctx.db, 'select 1 as found from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey', { registrantId, deviceKey })
      if (!existing) {
        throw new Error(`removeAssociation: Association not found for registrantId=${registrantId} deviceKey=${deviceKey}`)
      }
      // Association carries no AuthorityId column of its own — resolve via Registrant.
      const registrantRow = await getOnce(ctx.db, 'select AuthorityId from Registrant where Id = :registrantId', { registrantId })
      if (!registrantRow) {
        throw new Error(`removeAssociation: Registrant not found for registrantId=${registrantId}`)
      }
      const authorityId = asText(registrantRow.AuthorityId, 'Registrant.AuthorityId')

      const digestExpr = "select Digest(:tid, :registrantId, :deviceKey, 'delete') as d"
      const digestParams = { tid, registrantId, deviceKey }
      const signingNonce = await this.seedVrgMutation(ctx, authorityId, 'vrg', tid, digestExpr, digestParams, this.resolveSign(signatureOrCallback))

      await ctx.db.exec(
        `delete from Association
         with context SigningNonce = :signingNonce, Tid = ${tid}, now = :now
         where RegistrantId = :registrantId and DeviceKey = :deviceKey`,
        { registrantId, deviceKey, signingNonce, now: nowCanonicalDatetime() }
      )
    } catch (err) {
      this.rethrow(err, 'removeAssociation')
    }
  }

  // ---------- D-03: attestation verdict store ----------

  /**
   * D-03: append-only, UNSIGNED insert — no `seedSignedMutation`,
   * `SigningNonce`, `AdminSigning`, or `Digest(...)` ceremony (D-02),
   * following the `InviteCancellation` precedent, not `UserEvent`.
   * `Sequence` is monotonic per `(RegistrantId, DeviceKey)` so
   * re-verifications accumulate rather than overwrite. Called
   * unconditionally from `associate()` on both the pass and the fail path.
   * Persisting a verdict neither authorizes nor blocks anything — the
   * fail-closed control is `associate()`'s own `if (!verification.ok) throw`.
   */
  async recordAttestationVerdict (registrantId: string, deviceKey: string, verification: AttestationVerification): Promise<void> {
    this.requireCtx('recordAttestationVerdict')
    const ctx = this.ctx!
    try {
      // Text code, never a boolean — a boolean-shaped bind fails VerdictValid.
      const verdict = verification.ok ? 'pass' : 'fail'
      // Z-suffixed, required by VerifiedAtValid's like('%Z', VerifiedAt); the
      // context `now` param stays Z-less (nowCanonicalDatetime()) — the same
      // split every other like('%Z', X)-checked datetime column in this
      // codebase uses (Association.Expiration, the private device-association
      // row's own attestation-time column,
      // 47-07's RegistrantAccessEvent.Timestamp). Do NOT bind
      // nowCanonicalDatetime() into this column.
      const verifiedAt = toIsoZDatetime(electionNow())

      // Sequence allocation is a read-then-insert with no enclosing
      // transaction, so two overlapping calls read the same `max(Sequence)`
      // and the loser violates `primary key (RegistrantId, DeviceKey,
      // Sequence)`. Here a lost row is a lost VERDICT — potentially a lost
      // FAIL verdict — so it retries rather than letting the row vanish.
      // Broadly the same discipline as `recordRegistrantAccessEvent`: on
      // failure, probe for our own row (below) before retrying. Deliberately
      // does not sniff the driver's error text for "primary key". UNLIKE the
      // sibling, this method retries UNCONDITIONALLY on any failure where our
      // own row did not land (not only when the high-water mark advanced) —
      // see the retry loop's own comment for why that gate does not transfer
      // here. Bounded by SEQUENCE_ALLOCATION_ATTEMPTS attempts before the
      // original error is rethrown.
      const readNextSequence = async (): Promise<number> => {
        const seqRow = await getOnce(ctx.db, 'select coalesce(max(Sequence), -1) + 1 as n from Registration.AttestationVerdict where RegistrantId = :registrantId and DeviceKey = :deviceKey', { registrantId, deviceKey })
        return Number(seqRow?.n ?? 0)
      }

      // "Did the counter move?" is NOT "did another writer win?" — our own
      // row moves it too. If `db.exec` rejects AFTER the row landed (project
      // memory records intermittent `stale revision: rev 1 vs rev 1`
      // rejections from @optimystic/db-p2p 0.18), a bare high-water test
      // reads our own row as someone else's and appends a SECOND copy at
      // sequence + 1. `AttestationVerdict` is
      // `constraint InsertOnly check on update, delete (false)`, so a
      // duplicated pass/fail judgement can never be removed from the table
      // that exists to keep those judgements honest. The
      // fresh-Tid-per-attempt note above rules out Tid replay, not row
      // duplication. Same fix as `recordRegistrantAccessEvent`.
      //
      // WR-01 FIX (folded 2026-08-25 defect, 51-02): `VerifiedAt` round-trips
      // through Quereus's `datetime` normalization, which BOTH drops the
      // trailing `Z` that `VerifiedAtValid`'s like('%Z', VerifiedAt) requires
      // on the way in, AND strips trailing zeros from the fractional seconds
      // — a bound `...:31.910Z` comes back as `...:31.91`. The prior `stripZ`
      // helper only undid the first transform, so comparing the two as TEXT
      // still failed whenever `Date.now()` landed on a millisecond ending in
      // zero (~1 in 10 calls): the probe answered "not ours", the retry ran,
      // and a SECOND copy of the same verdict was appended to a table
      // declared `constraint InsertOnly check on update, delete (false)`,
      // where it could never be removed. This is the EXACT bug
      // `recordRegistrantAccessEvent` already found and fixed for
      // `RegistrantAccessEvent.Timestamp` (see that method's `sameInstant`
      // comment) — `recordAttestationVerdict` had only received the
      // Z-stripping half of that fix, not the semantic-instant half.
      //
      // Comparing instants sidesteps every formatting question: parse both
      // sides to epoch milliseconds, appending `Z` to the stored value
      // because Quereus stores UTC without a designator and `new Date()`
      // would otherwise read it as LOCAL time.
      const asInstant = (value: string): number => {
        const withZone = value.endsWith('Z') ? value : `${value}Z`
        return new Date(withZone).getTime()
      }
      const sameInstant = (stored: string, bound: string): boolean => {
        const a = asInstant(stored)
        const b = asInstant(bound)
        // An unparseable value must never compare equal — that would report a
        // foreign row as ours and DROP a legitimate verdict write.
        return !Number.isNaN(a) && !Number.isNaN(b) && a === b
      }
      const ownRowLanded = async (seq: number): Promise<boolean> => {
        const row = await getOnce(ctx.db, 'select Verdict, Reason, VerifiedAt from Registration.AttestationVerdict where RegistrantId = :registrantId and DeviceKey = :deviceKey and Sequence = :sequence', { registrantId, deviceKey, sequence: seq })
        if (row === null || row === undefined) return false
        const reason = verification.reason ?? null
        const rowReason = row.Reason === null || row.Reason === undefined ? null : String(row.Reason)
        return String(row.Verdict ?? '') === verdict &&
          rowReason === reason &&
          sameInstant(String(row.VerifiedAt ?? ''), verifiedAt)
      }

      for (let attempt = 0; attempt < SEQUENCE_ALLOCATION_ATTEMPTS; attempt++) {
        const sequence = await readNextSequence()
        // A fresh Tid per attempt — never replayed into a second insert.
        const tid = await allocateTid(ctx.db, 'association')

        try {
          await ctx.db.exec(
            `insert into Registration.AttestationVerdict (RegistrantId, DeviceKey, Sequence, Verdict, Reason, VerifiedAt)
             with context Tid = ${tid}, now = :now
             values (:registrantId, :deviceKey, :sequence, :verdict, :reason, :verifiedAt)`,
            {
              registrantId,
              deviceKey,
              sequence,
              verdict,
              reason: verification.reason ?? null,
              verifiedAt,
              now: nowCanonicalDatetime()
            }
          )
          return
        } catch (err) {
          if (attempt + 1 >= SEQUENCE_ALLOCATION_ATTEMPTS) throw err
          // The probe is a fresh round trip issued immediately after a
          // storage failure — exactly when it is most likely to fail too.
          // Its rejection must never REPLACE the insert error the caller
          // needs, so the whole diagnosis collapses to `throw err`.
          try {
            if (await ownRowLanded(sequence)) return
          } catch {
            throw err
          }
          // Our own row did NOT land at `sequence`. Unlike
          // `recordRegistrantAccessEvent`'s stricter "only retry if the
          // high-water mark advanced" gate, `recordAttestationVerdict`
          // retries UNCONDITIONALLY here (still bounded by
          // SEQUENCE_ALLOCATION_ATTEMPTS above): the sibling's gate exists to
          // avoid wasting attempts on a deterministic, non-transient failure,
          // but this table is a permanent audit trail
          // (`constraint InsertOnly`) and a rejected pass/fail judgement that
          // never landed is worth one more attempt with a freshly re-derived
          // sequence rather than surfacing a possibly-transient storage error
          // to `associate()`. The next loop iteration re-reads
          // `readNextSequence()` before retrying, so this never reuses the
          // sequence that just failed.
        }
      }
    } catch (err) {
      this.rethrow(err, 'recordAttestationVerdict')
    }
  }

  /**
   * `deviceKey` is an OPTIONAL narrowing predicate. Results are ordered
   * `DeviceKey` asc then `Sequence` asc — the LAST element of a narrowed
   * read is the most recent verdict (the ordering contract 47-15/47-16
   * render "the latest verdict" from). T-47-05: projects only
   * `AttestationVerdict`'s own six columns — no column from the private,
   * authority-held device-association row, and no join; `DeviceKey` is
   * already public via `Association`.
   */
  async getAttestationVerdicts (registrantId: string, deviceKey?: string): Promise<AttestationVerdict[]> {
    if (!this.ctx) return []
    const ctx = this.ctx
    const out: AttestationVerdict[] = []
    try {
      const sql = deviceKey === undefined
        ? 'select RegistrantId, DeviceKey, Sequence, Verdict, Reason, VerifiedAt from Registration.AttestationVerdict where RegistrantId = :registrantId order by DeviceKey asc, Sequence asc'
        : 'select RegistrantId, DeviceKey, Sequence, Verdict, Reason, VerifiedAt from Registration.AttestationVerdict where RegistrantId = :registrantId and DeviceKey = :deviceKey order by DeviceKey asc, Sequence asc'
      const params: Record<string, string> = deviceKey === undefined ? { registrantId } : { registrantId, deviceKey }
      for await (const row of ctx.db.eval(sql, params)) {
        out.push({
          registrantId: asText(row.RegistrantId, 'AttestationVerdict.RegistrantId'),
          deviceKey: asText(row.DeviceKey, 'AttestationVerdict.DeviceKey'),
          sequence: Number(row.Sequence),
          verdict: asText(row.Verdict, 'AttestationVerdict.Verdict') as AttestationVerdictCode,
          // undefined, never null — the model declares `reason?: string`.
          reason: row.Reason == null ? undefined : asText(row.Reason, 'AttestationVerdict.Reason'),
          // CR-02: a datetime read-back is Z-stripped; re-stamp it.
          verifiedAt: toIsoZDatetime(row.VerifiedAt as string)
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getAttestationVerdicts')
    }
  }

  // ---------- helpers ----------

  private requireCtx (method: string): void {
    requireCtxHelper(this.ctx, 'AssociationEngine', method)
  }

  private rethrow (err: unknown, method: string): never {
    return rethrowHelper(err, 'AssociationEngine', method)
  }

  // ---------- 51-04: stub bodies for the widened IAssociationEngine ----------
  // Land here so packages/vote-engine compiles at the end of wave 2 (51-04). Real
  // bodies land in 51-08 (both submit legs) and 51-09 (the driver + both reads).

  /**
   * D-02: the ceremony-free self-signed intake — the voter's ONLY write path into the
   * association flow after D-01. Deliberately runs NO `seedSignedMutation`, creates NO
   * `AdminSigning`/`AdminSignature`/`SigningNonce` row, touches no `User` row and references no
   * `IsUserValid` — the requester's own signature under `requesterKey` (the device key) is the
   * entire authorization gate. `requesterKey` is bound to `AssociationRequest.DeviceKey` (the
   * same column `init.deviceKey` describes) — see the pre-flight guard below for why both must
   * agree rather than silently preferring one.
   *
   * Allocates Tids through a NEW `'association-request'` allocator namespace, distinct from the
   * `'association'` namespace `issueAttestationChallenge`/`associate`/`removeAttestationChallenge`/
   * `removeAssociation` draw from (mirrors 48-07's `'registration-request'` beside
   * `'registration'`) — a Tid is never reused across a ceremony-bearing write and this
   * ceremony-free one. `AssociationRequest`'s own `with context (SigningNonce, Tid)` INSERT-time
   * `Tid` is inert (no INSERT-time CHECK references `context.Tid` — only the D-18 UPDATE
   * transitions do), but a value must still be supplied.
   */
  async submitAssociationRequest (init: AssociationRequestInit, requesterKey: string, signatureOrCallback: SignatureOrCallback, options?: IntakeSubmitOptions): Promise<string> {
    this.requireCtx('submitAssociationRequest')
    const ctx = this.ctx!
    try {
      const route = options?.route ?? null
      if (route !== null && route !== 'rest' && route !== 'filesystem') {
        throw new Error(`submitAssociationRequest: unknown route ${JSON.stringify(route)}`)
      }
      // Re-association (the sentinel registrant) is peer-only: its identity fields are sealed to
      // the officers over the strand, and its driver publishes only to the strand.
      if (route !== null && init.registrantId === REASSOCIATION_UNRESOLVED_REGISTRANT_ID) {
        throw new Error('submitAssociationRequest: a re-association request cannot arrive over a bridge')
      }
      // Pre-flight guard: produces an ATTRIBUTABLE error only. SignatureValid remains the actual
      // enforcement boundary (a mismatched DeviceKey fails signature verification regardless) —
      // this guard exists so a caller who bound the two independently gets a clear diagnosis
      // instead of an opaque "signature invalid" from deep inside the INSERT.
      if (init.deviceKey !== requesterKey) {
        throw new Error(
          `submitAssociationRequest: init.deviceKey (${init.deviceKey}) does not match requesterKey (${requesterKey}) — AssociationRequest.DeviceKey must be the same key that authorizes the insert`
        )
      }

      // A NEW allocator namespace, distinct from 'association' above — see doc comment.
      const tid = await allocateTid(ctx.db, 'association-request')

      // Defensive renames (rowAuthorityId, not authorityId) — this method runs no
      // seedSignedMutation today, but a future refactor that adds one must not silently collide
      // with its reserved bind names (nonce/authorityId/adminEffectiveAt/scope/userId/signerKey/
      // signature/now — see issueAttestationChallenge's NOTE).
      const rowAuthorityId = init.authorityId
      const registrantId = init.registrantId
      const deviceKey = requesterKey
      const electionId = init.electionId ?? null

      // L-3 (mirrors RegistrationEngine.submitRegistrationRequest): SubmittedAt is the
      // SUBMITTER's own value, bound VERBATIM. NEVER toIsoZDatetime(new Date()) /
      // nowCanonicalDatetime() here — an engine-generated value would make an offline courier's
      // own pre-resolved signature unverifiable, since the signer could not have known it at
      // signing time.
      const submittedAt = init.submittedAt
      if (Number.isNaN(Date.parse(submittedAt))) {
        // Attributable-error guard only; the schema's SignatureValid/SubmittedAt-shaped CHECKs remain the enforcement.
        throw new Error(`submitAssociationRequest: init.submittedAt does not parse as a date: ${submittedAt}`)
      }

      // ReceivedAt: the AUTHORITY's OWN observation of intake time, inside NO digest.
      const receivedAt = toIsoZDatetime(electionNow())

      // Skew guard: BOUNDS the submitter-supplied SubmittedAt, does not authenticate it — inside
      // the window it remains a submitter-chosen value covered only by the submitter's own
      // signature.
      const submittedAtMs = Date.parse(submittedAt)
      const receivedAtMs = Date.parse(receivedAt)
      if (submittedAtMs - receivedAtMs > SUBMITTED_AT_MAX_FUTURE_SKEW_MS) {
        throw new Error(
          `submitAssociationRequest: submittedAt (${submittedAt}) is more than ${SUBMITTED_AT_MAX_FUTURE_SKEW_MS}ms ahead of receivedAt (${receivedAt})`
        )
      }
      if (receivedAtMs - submittedAtMs > SUBMITTED_AT_MAX_AGE_MS) {
        throw new Error(
          `submitAssociationRequest: submittedAt (${submittedAt}) is more than ${SUBMITTED_AT_MAX_AGE_MS}ms before receivedAt (${receivedAt})`
        )
      }

      // D-02's ONLY authorization gate — AssociationRequest.SignatureValid, field for field
      // (51-01's landed digest tuple): Digest(Id, AuthorityId, RegistrantId, DeviceKey,
      // ElectionId, SubmittedAt). NO context.Tid — unlike RegistrationRequest's DG-1, this CHECK
      // is UNQUALIFIED so it re-evaluates on the D-18 UPDATE transitions too (51-01's schema
      // comment), and a Tid changes per statement.
      const digestRow = await getOnce(ctx.db, 'select Digest(:id, :rowAuthorityId, :registrantId, :deviceKey, :electionId, :submittedAt) as d', {
          id: init.id,
          rowAuthorityId,
          registrantId,
          deviceKey,
          electionId,
          submittedAt
        })
      if (!digestRow || digestRow.d == null) {
        throw new Error('submitAssociationRequest: Digest() returned null — crypto plugin not registered?')
      }
      const digestBytes = digestToBytes(digestRow.d)
      const signature = await this.resolveSign(signatureOrCallback)(digestBytes)
      // D-02/D-04: `signature.signerUserId` is NEVER read here — a prospective registrant has no
      // user id, the field is a type artifact on this path, and touching it is how a User
      // dependency would creep back in.

      // No signing session exists at INSERT — SigningNonce binds null (D-02: run NO
      // seedSignedMutation, create NO AdminSigning row).
      await ctx.db.exec(
        `insert into Registration.AssociationRequest (
          Id, AuthorityId, RegistrantId, DeviceKey, ElectionId, Status, ChallengeNonce, SubmittedAt, ReceivedAt, DecidedAt, RejectionReason, RequesterSignature, Route
        )
        with context SigningNonce = :signingNonce, Tid = ${tid}
        values (:id, :rowAuthorityId, :registrantId, :deviceKey, :electionId, :status, null, :submittedAt, :receivedAt, null, null, :requesterSignature, :route)`,
        {
          id: init.id,
          rowAuthorityId,
          registrantId,
          deviceKey,
          electionId,
          status: 'p',
          submittedAt,
          receivedAt,
          requesterSignature: signature.signature,
          signingNonce: null,
          route
        }
      )

      return init.id
    } catch (err) {
      this.rethrow(err, 'submitAssociationRequest')
    }
  }

  /**
   * D-18: the second, distinct voter-to-authority message — stages an answer to the challenge
   * the authority issued for `answer.requestId`. ALL validation lives in
   * `validateStagedAttestationAnswer` below (T-51-08-09) — this method is a THIN caller of it, so
   * that 51-09's driver, which calls the SAME helper again on every staged document before
   * building an `AssociateInit`, keeps this check on the production path rather than a
   * pre-filter the driver could bypass.
   *
   * Writes NO `Association`, `AssociationPrivate` or `AttestationVerdict` row, and runs NO
   * `seedSignedMutation` — verification, signing and the two-row write remain `associate()`'s
   * (51-09's driver) job, not this intake leg's.
   */
  async submitAssociationAttestation (answer: AssociationAttestationAnswer, requesterKey: string, signatureOrCallback: SignatureOrCallback): Promise<void> {
    this.requireCtx('submitAssociationAttestation')
    try {
      const row = await this.validateStagedAttestationAnswer(answer, requesterKey, signatureOrCallback)
      // Stage the validated answer where the driver will find it — see pendingAttestationAnswers'
      // own doc comment for the transport-staging-area division this deliberately does NOT paper
      // over.
      this.pendingAttestationAnswers.set(row.id, answer)
    } catch (err) {
      this.rethrow(err, 'submitAssociationAttestation')
    }
  }

  /**
   * validateStagedAttestationAnswer(answer, requesterKey, signatureOrCallback) —
   * D-18's SHARED validation gate. Loads the `AssociationRequest` row by `answer.requestId` and
   * either THROWS or returns it. Called by `submitAssociationAttestation` above AND, by name, by
   * 51-09's `processPendingAssociationRequests` driver on every staged document before building
   * an `AssociateInit` — a rename breaks 51-09 (recorded verbatim in the plan SUMMARY).
   *
   * `registrantId`/`deviceKey`/`electionId` are read from THE PERSISTED ROW, never from
   * `answer` — `AssociationAttestationAnswer` does not even carry those fields — which is the
   * structural reason a second message cannot re-point an answer at a different registrant or
   * device (T-51-08-03).
   *
   * Rejects (throws) when:
   *   1. the row is missing;
   *   2. `Status !== 'c'` (nothing to answer yet, or already terminal);
   *   3. `requesterKey !== row.DeviceKey` (the answer must come from the same key that made the ask);
   *   4. `answer.nonce !== row.ChallengeNonce` (T-51-08-04 replay/wrong-nonce guard);
   *   5. the self-signature does not verify under `requesterKey`.
   *
   * ENGINE-SIDE ONLY verification (T-51-08-06, accepted risk) — declared here rather than left
   * implicit: the staged answer is not itself a schema row (`AssociationRequest.TransitionValid`
   * admits only the two 'vrg'-signed UPDATE transitions, neither of which this staging step is),
   * so there is NO schema CHECK behind this self-signature verification. Uses the same
   * `verifySig`/`verifySigP256` primitives (`../database/initialize.js`) the schema's
   * `SignatureValid`/`SignatureValidP256` UDFs call, mixed-curve "try both" exactly like the
   * schema's own `or` form — neither curve is privileged.
   *
   * The digest tuple, field for field: `Digest(RequestId, Nonce, AttestationJson, DeviceHash)`
   * where `AttestationJson = JSON.stringify(answer.attestation)` — mirrors `associate()`'s own
   * `attestationDetailsJson` precedent for turning a `DeviceAttestation`-shaped object into a
   * digestible string. Any party (including 51-06's transport bindings) that wants to reproduce
   * this digest independently must serialize `answer.attestation` with the SAME `JSON.stringify`
   * call — object key ORDER matters to the digest, matching every other JSON-digest site in this
   * codebase.
   */
  private async validateStagedAttestationAnswer (
    answer: AssociationAttestationAnswer,
    requesterKey: string,
    signatureOrCallback: SignatureOrCallback
  ): Promise<AssociationRequestRow> {
    const ctx = this.ctx!
    const row = await getOnce(ctx.db, 'select Id, AuthorityId, RegistrantId, DeviceKey, ElectionId, Status, ChallengeNonce from Registration.AssociationRequest where Id = :requestId', { requestId: answer.requestId })
    if (!row) {
      throw new Error(`validateStagedAttestationAnswer: AssociationRequest not found for requestId=${answer.requestId}`)
    }

    const status = asText(row.Status, 'AssociationRequest.Status') as AssociationRequestStatus
    const deviceKey = asText(row.DeviceKey, 'AssociationRequest.DeviceKey')
    const registrantId = asText(row.RegistrantId, 'AssociationRequest.RegistrantId')
    const authorityId = asText(row.AuthorityId, 'AssociationRequest.AuthorityId')
    const electionId = row.ElectionId == null ? undefined : asText(row.ElectionId, 'AssociationRequest.ElectionId')
    const challengeNonce = row.ChallengeNonce == null ? undefined : asText(row.ChallengeNonce, 'AssociationRequest.ChallengeNonce')

    if (status !== 'c') {
      throw new Error(
        `validateStagedAttestationAnswer: AssociationRequest ${answer.requestId} is not awaiting an attestation answer (Status=${status}, expected 'c')`
      )
    }
    if (requesterKey !== deviceKey) {
      throw new Error(
        `validateStagedAttestationAnswer: requesterKey (${requesterKey}) does not match the persisted AssociationRequest.DeviceKey — an answer must come from the same key that made the ask`
      )
    }
    if (answer.nonce !== challengeNonce) {
      throw new Error(
        `validateStagedAttestationAnswer: answer.nonce does not match the persisted ChallengeNonce for requestId=${answer.requestId}`
      )
    }

    // No schema CHECK behind this — see this method's doc comment (T-51-08-06).
    const attestationJson = JSON.stringify(answer.attestation)
    const digestRow = await getOnce(ctx.db, 'select Digest(:requestId, :nonce, :attestationJson, :deviceHash) as d', {
        requestId: answer.requestId,
        nonce: answer.nonce,
        attestationJson,
        deviceHash: answer.deviceHash ?? null
      })
    if (!digestRow || digestRow.d == null) {
      throw new Error('validateStagedAttestationAnswer: Digest() returned null for the answer self-signature — crypto plugin not registered?')
    }
    const digestBytes = digestToBytes(digestRow.d)
    const signature = await this.resolveSign(signatureOrCallback)(digestBytes)
    const signatureValid =
      verifySig(digestRow.d, signature.signature, requesterKey) ||
      verifySigP256(digestRow.d, signature.signature, requesterKey)
    if (!signatureValid) {
      throw new Error(
        'validateStagedAttestationAnswer: self-signature does not verify under requesterKey (no schema CHECK behind this — engine-side only, T-51-08-06)'
      )
    }

    return { id: answer.requestId, authorityId, registrantId, deviceKey, electionId, status, challengeNonce }
  }

  // ---------- 62-18 Task 2: transition helpers + D-41 synthetic rejection ----------

  /**
   * LEG 1's batch plan: for each row about to be challenged, reserve the challenge insert's and the
   * `'p' -> 'c'` transition's Tids and draw the challenge nonce NOW, and compute both digests with
   * the same expressions (`CHALLENGE_DIGEST_EXPR`, `CHALLENGE_TRANSITION_DIGEST_EXPR`) and params
   * `issuePlannedChallenge` / `writeChallengeTransition` will hand to `seedSignedMutation`. Index
   * i of the result belongs to `rows[i]`. Reserved Tids a failed row never uses are simply skipped
   * (the allocator only ever moves its high-water mark forward).
   */
  private async planChallengeBatch (
    rows: ReadonlyArray<{ id: string, registrantId: string, deviceKey: string, electionId?: string }>
  ): Promise<Array<{ challengeTid: number, transitionTid: number, nonce: string, challengeDigest: Uint8Array, transitionDigest: Uint8Array }>> {
    if (rows.length === 0) return []
    const ctx = this.ctx!
    const firstChallengeTid = await allocateTid(ctx.db, 'association', rows.length)
    const firstTransitionTid = await allocateTid(ctx.db, 'association-request', rows.length)
    const digestOf = async (expr: string, params: Record<string, string | number | null>): Promise<Uint8Array> => {
      const row = await getOnce(ctx.db, expr, params)
      if (!row || row.d == null) {
        throw new Error('planChallengeBatch: Digest() returned null — crypto plugin not registered?')
      }
      return digestToBytes(row.d)
    }
    const plan: Array<{ challengeTid: number, transitionTid: number, nonce: string, challengeDigest: Uint8Array, transitionDigest: Uint8Array }> = []
    for (const [i, row] of rows.entries()) {
      const registrantRow = await getOnce(ctx.db, 'select AuthorityId from Registrant where Id = :registrantId', { registrantId: row.registrantId })
      if (!registrantRow) {
        throw new Error(`issueAttestationChallenge: Registrant not found for registrantId=${row.registrantId}`)
      }
      const challengeAuthorityId = asText(registrantRow.AuthorityId, 'Registrant.AuthorityId')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nonce: string = (globalThis as any).crypto.randomUUID()
      const challengeTid = firstChallengeTid + i
      const transitionTid = firstTransitionTid + i
      plan.push({
        challengeTid,
        transitionTid,
        nonce,
        challengeDigest: await digestOf(CHALLENGE_DIGEST_EXPR, {
          tid: challengeTid,
          challengeNonce: nonce,
          challengeAuthorityId,
          registrantId: row.registrantId,
          deviceKey: row.deviceKey,
          electionId: row.electionId ?? null
        }),
        transitionDigest: await digestOf(CHALLENGE_TRANSITION_DIGEST_EXPR, { tid: transitionTid, requestId: row.id, status: 'c', challengeNonce: nonce })
      })
    }
    return plan
  }

  /**
   * LEG 2's batch plan for one round (index i belongs to `round[i]`): every entry's terminal
   * transition Tid and DecidedAt; the transition digest when the outcome is already known to be
   * 'r' (the race guard, or associate()'s first half failed, whose usual outcome is
   * 'attestation-verification-failed'); and for a prepared answer the Cid, the three commit Tids
   * and the Association row-level digest, with the expressions `commitPreparedAssociation` and
   * `writeTerminalTransition` use. Reserved Tids an outcome never uses are simply skipped.
   */
  private async planAnswerBatch (authorityId: string, round: readonly AnswerRoundEntry[]): Promise<AnswerPlan[]> {
    if (round.length === 0) return []
    void authorityId
    const ctx = this.ctx!
    const preparedCount = round.filter((e) => e.prepared !== undefined).length
    const firstTransitionTid = await allocateTid(ctx.db, 'association-request', round.length)
    let nextCommitTid = preparedCount > 0 ? await allocateTid(ctx.db, 'association', preparedCount * 3) : 0
    const decidedAt = toIsoZDatetime(electionNow())
    const plans: AnswerPlan[] = []
    for (const [i, entry] of round.entries()) {
      const plan: AnswerPlan = { transitionTid: firstTransitionTid + i, decidedAt }
      const knownReason = entry.rejectionReason ?? (entry.associateErr !== undefined ? 'attestation-verification-failed' : undefined)
      if (knownReason !== undefined) {
        plan.transitionDigest = await this.digestOf(TERMINAL_TRANSITION_DIGEST_EXPR, {
          tid: plan.transitionTid, requestId: entry.doc.requestId, status: 'r', decidedAtDeferred: toDeferredCheckDatetime(decidedAt), rejectionReason: knownReason
        })
      }
      const p = entry.prepared
      if (p !== undefined) {
        const cid = await this.computeAssociationPrivateCid({
          registrantId: p.registrantId,
          deviceKey: p.deviceKey,
          deviceId: p.attestation.deviceId,
          attestationTime: p.attestationTime,
          nonce: p.nonce,
          attestationDetails: p.attestationDetailsJson,
          expiration: p.expiration
        })
        plan.commit = {
          cid,
          associationTid: nextCommitTid,
          privateTid: nextCommitTid + 1,
          consumeTid: nextCommitTid + 2,
          rowDigest: await this.digestOf(ASSOCIATION_ROW_DIGEST_EXPR, {
            registrantId: p.registrantId, deviceKey: p.deviceKey, deviceHash: p.publishedDeviceHash, attestationCid: cid, expiration: p.expiration
          })
        }
        nextCommitTid += 3
      }
      plans.push(plan)
    }
    return plans
  }

  /**
   * LEG 2's second batch: for each prepared answer whose row-level signature is in hand, the four
   * digests that cover it or follow it (the Association and AssociationPrivate inserts, the
   * challenge consumption and the 'c' -> 'a' transition), with the ceremony's own expressions.
   */
  private async planAnswerCommitDigests (round: readonly AnswerRoundEntry[], plans: readonly AnswerPlan[]): Promise<Uint8Array[]> {
    const digests: Uint8Array[] = []
    for (const [i, entry] of round.entries()) {
      const p = entry.prepared
      const commit = plans[i]!.commit
      const rowSignature = entry.rowSignature
      if (p === undefined || commit === undefined || rowSignature === undefined) continue
      digests.push(
        ...await this.associationInsertDigests(p, { ...commit, rowSignature }),
        await this.digestOf(CHALLENGE_CONSUME_DIGEST_EXPR, { tid: commit.consumeTid, challengeNonce: p.nonce }),
        await this.digestOf(TERMINAL_TRANSITION_DIGEST_EXPR, {
          tid: plans[i]!.transitionTid, requestId: entry.doc.requestId, status: 'a', decidedAtDeferred: toDeferredCheckDatetime(plans[i]!.decidedAt), rejectionReason: null
        })
      )
    }
    return digests
  }

  /** The 'vrg' digests of one prepared association's two inserts (Association, then AssociationPrivate). */
  private async associationInsertDigests (p: PreparedAssociation, commit: PlannedAssociationCommit): Promise<Uint8Array[]> {
    return [
      await this.digestOf(ASSOCIATION_INSERT_DIGEST_EXPR, {
        tid: commit.associationTid,
        registrantId: p.registrantId,
        deviceKey: p.deviceKey,
        deviceHash: p.publishedDeviceHash,
        attestationCid: commit.cid,
        expirationDeferred: p.expirationDeferred,
        rowSignorKey: commit.rowSignature.signerKey,
        rowSignature: commit.rowSignature.signature
      }),
      await this.digestOf(ASSOCIATION_PRIVATE_DIGEST_EXPR, {
        tid: commit.privateTid,
        cid: commit.cid,
        registrantId: p.registrantId,
        deviceKey: p.deviceKey,
        deviceId: p.attestation.deviceId,
        attestationTimeDeferred: p.attestationTimeDeferred,
        challengeNonce: p.nonce,
        attestationDetails: p.attestationDetailsJson,
        expirationDeferred: p.expirationDeferred
      })
    ]
  }

  /** `select Digest(...) as d` as bytes, for the batch plans. */
  private async digestOf (expr: string, params: Record<string, string | number | null>): Promise<Uint8Array> {
    const row = await getOnce(this.ctx!.db, expr, params)
    if (!row || row.d == null) {
      throw new Error('AssociationEngine: Digest() returned null in a batch plan — crypto plugin not registered?')
    }
    return digestToBytes(row.d)
  }

  /**
   * 62-18 Task 2 — the leg-1 `'p' -> 'c'` challenge-echo transition, extracted verbatim out of
   * `processPendingAssociationRequests`'s former inline body (same SQL, same digest tuple, same
   * `SubmittedAt`/`ReceivedAt` rebinding — the partial-UPDATE trap). Re-reads the row's own
   * current timestamps rather than trusting a caller-supplied copy, so every caller (LEG 1 here,
   * and `rejectPendingRequest` below) gets the same rebinding discipline for free.
   */
  private async writeChallengeTransition (
    requestId: string,
    authorityId: string,
    challengeNonce: string,
    signatureOrCallback: SignatureOrCallback,
    plannedTid?: number
  ): Promise<void> {
    const ctx = this.ctx!
    const rowBefore = await getOnce(ctx.db, 'select SubmittedAt, ReceivedAt from Registration.AssociationRequest where Id = :id', { id: requestId })
    if (!rowBefore) {
      throw new Error(`writeChallengeTransition: AssociationRequest ${requestId} disappeared before the transition UPDATE`)
    }
    // The exact spelling the requester signed (resolveSignedSubmittedAt), before allocateTid/signing.
    const submittedAt = await resolveSignedSubmittedAt(ctx.db, 'AssociationRequest', requestId, rowBefore.SubmittedAt as string)
    const receivedAt = restoreCanonicalDatetime(rowBefore.ReceivedAt as string)

    const tid = plannedTid ?? await allocateTid(ctx.db, 'association-request')
    // TransitionValid's challenge-echo clause, field for field: Digest(context.Tid, new.Id, new.Status, new.ChallengeNonce).
    const digestExpr = CHALLENGE_TRANSITION_DIGEST_EXPR
    const digestParams = { tid, requestId, status: 'c', challengeNonce }
    const signingNonce = await this.seedVrgMutation(ctx, authorityId, 'vrg', tid, digestExpr, digestParams, this.resolveSign(signatureOrCallback))

    await ctx.db.exec(
      `update Registration.AssociationRequest
       with context SigningNonce = :signingNonce, Tid = ${tid}
       set Status = :status, ChallengeNonce = :challengeNonce, SubmittedAt = :submittedAt, ReceivedAt = :receivedAt
       where Id = :requestId`,
      { requestId, status: 'c', challengeNonce, submittedAt, receivedAt, signingNonce }
    )
  }

  /**
   * 62-18 Task 2 — the leg-2 `'c' -> 'a'/'r'` terminal transition, extracted verbatim out of
   * `processPendingAssociationRequests`'s former inline body (same SQL, digest tuple and
   * `toDeferredCheckDatetime`/rebinding discipline). Returns the `DecidedAt` it wrote (ISO-Z), so
   * every caller (LEG 2 here, `rejectPendingRequest` and `completeInterruptedRejections` below)
   * can publish the matching decision notice with the exact value the row now carries.
   */
  private async writeTerminalTransition (
    requestId: string,
    authorityId: string,
    status: 'a' | 'r',
    rejectionReason: string | null,
    signatureOrCallback: SignatureOrCallback,
    planned?: { tid: number, decidedAt: string }
  ): Promise<string> {
    const ctx = this.ctx!
    const rowBefore = await getOnce(ctx.db, 'select SubmittedAt, ReceivedAt from Registration.AssociationRequest where Id = :id', { id: requestId })
    if (!rowBefore) {
      throw new Error(`writeTerminalTransition: AssociationRequest ${requestId} disappeared before the transition UPDATE`)
    }
    // The exact spelling the requester signed (resolveSignedSubmittedAt), before allocateTid/signing.
    const submittedAt = await resolveSignedSubmittedAt(ctx.db, 'AssociationRequest', requestId, rowBefore.SubmittedAt as string)
    const receivedAt = restoreCanonicalDatetime(rowBefore.ReceivedAt as string)
    // LEG 2's batch plan (when given) fixed the Tid and DecidedAt before the officer signed.
    const tid = planned?.tid ?? await allocateTid(ctx.db, 'association-request')
    const decidedAt = planned?.decidedAt ?? toIsoZDatetime(electionNow())
    // `new.DecidedAt` is a datetime column inside TransitionValid's deferred (subquery) clause —
    // the digest argument MUST use toDeferredCheckDatetime, never the raw ISO-Z value bound into
    // the stored column below.
    const decidedAtDeferred = toDeferredCheckDatetime(decidedAt)

    // TransitionValid's decision clause, field for field: Digest(context.Tid, new.Id, new.Status, new.DecidedAt, new.RejectionReason).
    const digestExpr = TERMINAL_TRANSITION_DIGEST_EXPR
    const digestParams = { tid, requestId, status, decidedAtDeferred, rejectionReason }
    const signingNonce = await this.seedVrgMutation(ctx, authorityId, 'vrg', tid, digestExpr, digestParams, this.resolveSign(signatureOrCallback))

    await ctx.db.exec(
      `update Registration.AssociationRequest
       with context SigningNonce = :signingNonce, Tid = ${tid}
       set Status = :status, DecidedAt = :decidedAt, RejectionReason = :rejectionReason, SubmittedAt = :submittedAt, ReceivedAt = :receivedAt
       where Id = :requestId`,
      { requestId, status, decidedAt, rejectionReason, submittedAt, receivedAt, signingNonce }
    )

    return decidedAt
  }

  /**
   * 62-18 (D-41) — synthetic `'p' -> 'c' -> 'r'` rejection. `AssociationRequest.TransitionValid`
   * admits no direct `'p' -> 'r'` transition, so this passes through a `'c'` state using a
   * SYNTHETIC `ChallengeNonce` (`REASSOCIATION_REJECTION_NONCE_PREFIX + reasonCode + ':' + a
   * uuid`) instead of a real `AttestationChallenge` nonce: no `AttestationChallenge` row is ever
   * minted for it, and no `'c'` decision is published for this synthetic leg (a device polling
   * for its own `'c'` notice must never see one for a request the authority is about to reject).
   * The real, visible decision is the `'c' -> 'r'` leg that follows, which publishes `'r'` with
   * `reasonCode`.
   */
  private async rejectPendingRequest (
    row: { id: string; authorityId: string; registrantId: string; deviceKey: string },
    reasonCode: string,
    signatureOrCallback: SignatureOrCallback,
    intake: DecisionPublisher
  ): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const syntheticNonce = `${REASSOCIATION_REJECTION_NONCE_PREFIX}${reasonCode}:${(globalThis as any).crypto.randomUUID()}`
    await this.writeChallengeTransition(row.id, row.authorityId, syntheticNonce, signatureOrCallback)
    const decidedAt = await this.writeTerminalTransition(row.id, row.authorityId, 'r', reasonCode, signatureOrCallback)
    await intake.publishDecision({ requestId: row.id, status: 'r', reason: reasonCode, decidedAt })
  }

  /**
   * 62-18 (D-41) — idempotent sweep for a `'c'` row an interrupted `rejectPendingRequest` call
   * left behind (the process died between its synthetic `'p' -> 'c'` and the `'c' -> 'r'` that
   * follows it). Selects this authority's `'c'` rows whose `ChallengeNonce` starts with
   * `REASSOCIATION_REJECTION_NONCE_PREFIX` — a BOUND `like` pattern, never a reserved bind name —
   * parses the reason segment back out, and finishes each with the same
   * `writeTerminalTransition` + `publishDecision` pair `rejectPendingRequest`'s second leg uses.
   * Per-row isolated: one row's failure here must never block the rest of the sweep or the
   * caller's own driver loop. Returns the count of rows it completed, for the caller's own
   * `rejected` tally.
   */
  private async completeInterruptedRejections (
    authorityId: string,
    signatureOrCallback: SignatureOrCallback,
    intake: DecisionPublisher
  ): Promise<number> {
    const ctx = this.ctx!
    const likePattern = `${REASSOCIATION_REJECTION_NONCE_PREFIX}%`
    const rows: Array<{ id: string; challengeNonce: string }> = []
    for await (const row of ctx.db.eval(
      "select Id, ChallengeNonce from Registration.AssociationRequest where AuthorityId = :rowAuthorityId and Status = 'c' and ChallengeNonce like :likePattern",
      { rowAuthorityId: authorityId, likePattern }
    )) {
      rows.push({ id: asText(row.Id, 'AssociationRequest.Id'), challengeNonce: asText(row.ChallengeNonce, 'AssociationRequest.ChallengeNonce') })
    }

    let completed = 0
    for (const row of rows) {
      try {
        const withoutPrefix = row.challengeNonce.slice(REASSOCIATION_REJECTION_NONCE_PREFIX.length)
        const lastColon = withoutPrefix.lastIndexOf(':')
        const reasonCode = lastColon === -1 ? withoutPrefix : withoutPrefix.slice(0, lastColon)
        const decidedAt = await this.writeTerminalTransition(row.id, authorityId, 'r', reasonCode, signatureOrCallback)
        await intake.publishDecision({ requestId: row.id, status: 'r', reason: reasonCode, decidedAt })
        completed++
      } catch (err) {
        console.warn(
          `AssociationEngine.completeInterruptedRejections: failed to complete requestId=${row.id} — the row stays 'c' for a later sweep`,
          err instanceof Error ? err.message : String(err)
        )
      }
    }
    return completed
  }

  /**
   * D-05/D-19 — the automatic authority-side processing driver. Turns the persisted D-02/D-18
   * intake into real records by orchestrating the two UNCHANGED engine methods
   * (`issueAttestationChallenge`, `associate`) across both legs of the D-18 challenge round-trip.
   * No `Task` row, no `SignatureType` reference, and no per-request human decision anywhere in this
   * method — D-05 is explicit that processing is automatic and authority-VERIFIED, not
   * officer-APPROVED. An officer key must still be present to SIGN (the `'vrg'` ceremonies below),
   * which is why D-19 sites the trigger in the existing "Sync Now" mechanism rather than a
   * background poller.
   *
   * LEG 1 (pending 'p' rows): for each, call the UNCHANGED `issueAttestationChallenge` — the
   * `'vrg'` ceremony, run HERE, on the authority side, with an officer key the voter does not
   * hold — then write the `'p' -> 'c'` signed transition and publish a `'c'` decision notice
   * carrying the fresh `challengeNonce`. Per-row isolated, like LEG 2 (WR-06, 51-REVIEW): a row
   * that throws leaves that row at `'p'`, retracts the challenge it may already have committed,
   * and the batch continues — one bad row never stalls the remaining rows or all of LEG 2.
   *
   * LEG 2 (challenge-issued 'c' rows with a staged answer): for each staged document belonging to
   * THIS authority's still-'c' rows, validate the envelope through 51-08's SHARED
   * `validateStagedAttestationAnswer` helper — never a re-implemented nonce/deviceKey/status check
   * — build an `AssociateInit` from the PERSISTED ROW (registrantId, deviceKey) plus the staged
   * answer's wire fields (nonce, attestation, deviceHash), and call the UNCHANGED `associate()`.
   * On success: `'c' -> 'a'`. If `associate()` itself throws — the REQUESTER's own attestation
   * failing — a `'c' -> 'r'` transition carrying a GENERIC rejection-reason class, never a raw
   * verifier reason or `err.message`. Processing continues with the remaining staged documents;
   * one bad answer never stalls the batch (T-51-09-07).
   *
   * An ENVELOPE validation failure is NOT a decision (CR-05, 51-REVIEW). It means the document
   * did not come from the requester, so it is SKIPPED and the row is left in `'c'` — see the
   * catch block itself for why deciding on it would be a permanent, unrecoverable denial of
   * service on the honest voter's request.
   *
   * Idempotent by construction: LEG 1 only selects `Status = 'p'` rows (a row the previous run
   * already transitioned to `'c'` is invisible to a second run), and LEG 2 only matches a staged
   * document to a row that is STILL `Status = 'c'` (a row the previous run already resolved to
   * `'a'`/`'r'` is invisible too) — re-running this method over the same input issues no duplicate
   * challenge and creates no duplicate `Association`.
   *
   * Both signed transitions explicitly rebind `SubmittedAt`/`ReceivedAt` on every UPDATE — an
   * unqualified CHECK on this table re-evaluates against a Z-stripped row snapshot when a
   * timestamp column is left unbound (this project's own recorded partial-UPDATE trap).
   *
   * WIDENED BEYOND `IAssociationEngine`'s vote-core interface (Rule 3 — blocking-issue fix,
   * documented in 51-09-SUMMARY.md): 51-04's declared signature is 2-arg
   * (`authorityId, signatureOrCallback`). `IAssociationRequestIntake` is declared in the
   * filesystem-transport module named in this file's own type-only import above, an
   * ENGINE-layer file — `@votetorrent/vote-core` cannot type-reference it without inverting the
   * package dependency direction (vote-engine already depends on vote-core, never the reverse).
   * The intake is therefore an OPTIONAL third parameter here: type-compatible with the narrower
   * `IAssociationEngine` signature (an extra optional parameter does not break `implements`), but
   * REQUIRED at runtime — a call that omits it throws immediately, below, rather than reaching a
   * bare `undefined.readStagedAttestations` a layer away from its cause.
   */
  async processPendingAssociationRequests (
    authorityId: string,
    signatureOrCallback: SignatureOrCallback,
    intake?: IAssociationRequestIntake,
    options?: AssociationProcessingOptions
  ): Promise<{ challengesIssued: number; associated: number; rejected: number }> {
    this.requireCtx('processPendingAssociationRequests')
    // One route per pass: `intake` is the transport this pass publishes to, so it may only touch
    // the requests that transport delivered. No route: peer-delivered or direct rows only.
    const route = options?.route
    if (route !== undefined && route !== 'rest' && route !== 'filesystem') {
      throw new Error(`processPendingAssociationRequests: unknown route ${JSON.stringify(route)}`)
    }
    const routeClause = route === undefined ? 'Route is null' : 'Route = :route'
    const routeParams: Record<string, string> = route === undefined ? {} : { route }
    if (!intake) {
      throw new Error(
        'processPendingAssociationRequests: an IAssociationRequestIntake is required — this parameter widens IAssociationEngine\'s declared (2-arg) signature and cannot be defaulted (see 51-09-SUMMARY.md)'
      )
    }
    const ctx = this.ctx!
    let challengesIssued = 0
    let associated = 0
    let rejected = 0
    try {
      // Schema version 2: above a 'vrg' threshold of 1 every decision below is a co-signed review.
      // This officer proposes it; the writes that carry it out derive from the reached review.
      const vrgThreshold = await readAuthorityThreshold(ctx.db, authorityId, 'vrg')

      // ---------------- R0 (62-18, D-41): finish any interrupted synthetic rejection first ----------------
      // Synthetic rejections belong to sentinel (re-association) rows, which only ever arrive over
      // the peer cluster, so a bridge-route pass never runs this step.
      if (route === undefined) {
        rejected += await this.completeInterruptedRejections(authorityId, signatureOrCallback, intake)
      }

      // ---------------- LEG 1: pending ('p') rows -> issue challenge, transition to 'c' ----------------
      const pendingRows: Array<{ id: string; registrantId: string; deviceKey: string; electionId?: string }> = []
      for await (const row of ctx.db.eval(
        `select Id, RegistrantId, DeviceKey, ElectionId from Registration.AssociationRequest where AuthorityId = :rowAuthorityId and Status = 'p' and ${routeClause}`,
        { rowAuthorityId: authorityId, ...routeParams }
      )) {
        pendingRows.push({
          id: asText(row.Id, 'AssociationRequest.Id'),
          registrantId: asText(row.RegistrantId, 'AssociationRequest.RegistrantId'),
          deviceKey: asText(row.DeviceKey, 'AssociationRequest.DeviceKey'),
          electionId: row.ElectionId == null ? undefined : asText(row.ElectionId, 'AssociationRequest.ElectionId')
        })
      }

      const toChallenge: Array<{ row: (typeof pendingRows)[number], writer: AssociationEngine }> = []
      for (const row of pendingRows) {
        // 62-18 (D-41) — classify BEFORE issueAttestationChallenge, so an unresolved sentinel
        // row, a not-yet-replicated registrant, or a registrant that already has another device
        // never makes the batch throw and never mints a challenge.
        if (row.registrantId === REASSOCIATION_UNRESOLVED_REGISTRANT_ID) {
          // Task 3's re-association driver (IReassociationEngine.processPendingReassociations)
          // owns sentinel-registrant rows — this driver never touches them.
          continue
        }
        const registrantStatusRow = await getOnce(ctx.db, 'select Status from Registrant where Id = :registrantId', { registrantId: row.registrantId })
        if (!registrantStatusRow || asText(registrantStatusRow.Status, 'Registrant.Status') !== 'a') {
          // The registrant row has not replicated yet (P2P rows can arrive before it does), or is
          // not active — never batch-fatal, never a rejection.
          continue
        }
        const hasOtherDevice = (await this.getAssociations(row.registrantId)).some((a) => a.deviceKey !== row.deviceKey)

        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let writer: AssociationEngine = this
        if (vrgThreshold > 1) {
          const reviews = await listAssociationReviews(ctx.db, row.id)
          const reached = reachedReview(reviews)
          if (reached === undefined) {
            if (liveReview(reviews) === undefined) {
              try {
                await openAssociationReview(
                  ctx,
                  { id: row.id, authorityId, deviceKey: row.deviceKey },
                  hasOtherDevice ? 'r' : 'a',
                  hasOtherDevice ? null : row.registrantId,
                  this.resolveSign(signatureOrCallback)
                )
              } catch (reviewErr) {
                console.warn(
                  `AssociationEngine.processPendingAssociationRequests: could not open a co-signed review for requestId=${row.id}; the row is left 'p' for a later sync`,
                  reviewErr instanceof Error ? reviewErr.message : String(reviewErr)
                )
              }
            }
            continue
          }
          writer = this.derivedFrom(reached.nonce)
          if (reached.decision === 'r' && !hasOtherDevice) {
            await writer.rejectPendingRequest(
              { id: row.id, authorityId, registrantId: row.registrantId, deviceKey: row.deviceKey },
              REASSOCIATION_NOT_APPROVED_REASON,
              signatureOrCallback,
              intake
            )
            rejected++
            continue
          }
        }

        if (hasOtherDevice) {
          try {
            await writer.rejectPendingRequest(
              { id: row.id, authorityId, registrantId: row.registrantId, deviceKey: row.deviceKey },
              REGISTRANT_HAS_ACTIVE_DEVICE_REASON,
              signatureOrCallback,
              intake
            )
            rejected++
          } catch (conflictErr) {
            console.warn(
              `AssociationEngine.processPendingAssociationRequests: D-41 leg-1 conflict rejection failed for requestId=${row.id} — the row is left 'p' for a later sync`,
              conflictErr instanceof Error ? conflictErr.message : String(conflictErr)
            )
          }
          continue
        }

        // WR-06 (51-REVIEW): per-row isolation for the TRANSITION, mirroring LEG 2's. This
        // method's doc comment promises "one bad answer never stalls the batch (T-51-09-07)",
        // but that only held for LEG 2 — LEG 1 had no per-row try, so a single row throwing
        // anywhere below propagated through `this.rethrow` and skipped every remaining pending
        // row AND ALL OF LEG 2 for that sync. It also left the challenge that had ALREADY
        // committed as a permanent orphan.
        //
        // Narrower than 51-REVIEW's sketch, deliberately: that sketch isolated
        // `issueAttestationChallenge` too, which would swallow an officer-key/authorization
        // failure — see the note on that call below for why it must stay batch-fatal.
        // D-01/D-03: the 'vrg' challenge-issuance ceremony runs HERE — nothing in this method may
        // accept a voter-supplied signer.
        //
        // DELIBERATELY OUTSIDE the per-row try below. A failure to issue the challenge is a
        // SIGNING-AUTHORITY failure, not a bad row: the officer key is absent, wrong, or not
        // authorized for 'vrg', which is true of every other row too. It must stay loud and
        // batch-fatal — `AdminSigning.UserIdValid` failing structurally is one of this phase's
        // own asserted properties, and swallowing it per-row would turn a security-relevant
        // misconfiguration into a silent no-op sync.
        // (That call is the issuePlannedChallenge in the loop below, once the batch is planned.)
        toChallenge.push({ row, writer })
      }

      // Batched signing (signing/signature-batch.ts): every row challenged below costs two 'vrg'
      // signatures (the AttestationChallenge insert and the 'p' -> 'c' transition). Their Tids
      // and nonces are fixed first, so the officer signs ONE batch over exactly those digests: one
      // biometric prompt for the whole pass on a per-use key (Android), where it used to be two
      // per row. A pre-made Signature (not a callback) cannot sign a batch and keeps the old path.
      const plan = await this.planChallengeBatch(toChallenge.map(({ row }) => row))
      const batchSign: SignatureOrCallback = typeof signatureOrCallback === 'function' && plan.length > 0
        ? createBatchedSigner(
          plan.flatMap((p) => [p.challengeDigest, p.transitionDigest]),
          this.resolveSign(signatureOrCallback),
          () => console.warn('[signature-batch] association LEG 1: a row digest was outside the batch')
        )
        : signatureOrCallback

      for (const [index, { row, writer }] of toChallenge.entries()) {
        const planned = plan[index]
        const challenge = await writer.issuePlannedChallenge(
          row.registrantId,
          row.deviceKey,
          batchSign,
          row.electionId,
          planned === undefined ? undefined : { tid: planned.challengeTid, nonce: planned.nonce }
        )

        try {
          // 62-18 Task 2: same SQL/digest/rebinding as before, now the shared helper.
          await writer.writeChallengeTransition(row.id, authorityId, challenge.nonce, batchSign, planned?.transitionTid)

          await intake.publishDecision({ requestId: row.id, status: 'c', challengeNonce: challenge.nonce, decidedAt: toIsoZDatetime(electionNow()) })
          challengesIssued++
        } catch (legOneErr) {
          // The AttestationChallenge row has already COMMITTED (issueAttestationChallenge runs its
          // own ceremony). Whether it is now an ORPHAN depends on WHERE this threw:
          //   - before/at the 'p' -> 'c' UPDATE  -> the row is still 'p', nothing references the
          //     challenge, and leaving it would accumulate a live nonce with no expiry (D-10
          //     removed the column) and no consumer, plus the next run would mint another;
          //   - at publishDecision, AFTER the UPDATE committed -> the row IS 'c' and DOES
          //     reference this nonce. Retracting it there would strand a 'c' row whose challenge
          //     no longer exists, and the voter's genuine answer would then fail in associate().
          // So read the status back and retract only in the first case. Both the read and the
          // retraction are best-effort: neither may stall the batch.
          let stillPending = false
          try {
            const statusRow = await getOnce(ctx.db, 'select Status from Registration.AssociationRequest where Id = :id', { id: row.id })
            stillPending = statusRow?.Status === 'p'
          } catch { /* cannot tell — leave the challenge alone, the conservative choice */ }
          if (stillPending) {
            await writer.removeAttestationChallenge(challenge.nonce, signatureOrCallback).catch(() => {})
          }
          console.warn(
            `AssociationEngine.processPendingAssociationRequests: LEG 1 failed for requestId=${row.id} after the challenge was issued (orphan retracted: ${String(stillPending)}); the batch continues`,
            legOneErr instanceof Error ? legOneErr.message : String(legOneErr)
          )
          continue
        }
      }

      // ---------------- LEG 2: challenge-issued ('c') rows with a staged answer ----------------
      // Batched signing (signing/signature-batch.ts), in rounds. A round first runs every check
      // that needs no officer signature (the row, the envelope, the race guard and associate()'s
      // own verification: `prepareAssociation`), then fixes every Tid, Cid and timestamp the
      // writes will sign, and signs in TWO batches: (1) each Association row-level digest, plus
      // the transition of every answer already decided 'r'; (2) everything that covers a
      // row-level signature and so cannot share its batch (the Association and AssociationPrivate
      // inserts, the challenge consumption, the 'c' -> 'a' transition). Two biometric prompts for
      // the whole pass on a per-use key (Android), where it used to be five per approved answer.
      // The writes then run in staged order, unchanged. A digest the plan did not predict (an
      // associate() that fails at commit, a co-signed review) signs through the plain callback:
      // one more prompt, never a wrong signature.
      //
      // Answers are decided one at a time against COMMITTED state (the race guard below and
      // prepareAssociation's device-uniqueness check both read it). So an answer for a registrant
      // or a device an earlier answer in the same round already claims is deferred to the next
      // round, which runs after this round's writes, exactly as the one-at-a-time loop saw it.
      // Only this authority's rows still at 'c' can take an answer: the staged answers of requests
      // already decided are never opened again, so a sync no longer costs one open per voter ever.
      const awaitingAnswer = new Set<string>()
      for await (const row of ctx.db.eval(
        "select Id from Registration.AssociationRequest where AuthorityId = :rowAuthorityId and Status = 'c'",
        { rowAuthorityId: authorityId }
      )) awaitingAnswer.add(asText(row.Id, 'AssociationRequest.Id'))
      let answerQueue: StagedAttestation[] = awaitingAnswer.size === 0 ? [] : await intake.readStagedAttestations(undefined, awaitingAnswer)
      while (answerQueue.length > 0) {
        const deferred: StagedAttestation[] = []
        const claimedRegistrants = new Set<string>()
        const claimedDevices = new Set<string>()
        const round: AnswerRoundEntry[] = []

        for (const doc of answerQueue) {
          const rowC = await getOnce(ctx.db, `select Id, RegistrantId, ChallengeNonce, SubmittedAt, ReceivedAt from Registration.AssociationRequest where Id = :id and AuthorityId = :rowAuthorityId and Status = 'c' and ${routeClause}`, { id: doc.requestId, rowAuthorityId: authorityId, ...routeParams })
          if (!rowC) {
            // Not one of THIS authority's still-'c' rows (a different authority's request, or a row
            // this method already resolved on a prior run) — this batch is scoped to `authorityId`,
            // and idempotency relies on this skip. Nor one this pass's route delivered: an answer
            // for a request that came another way is left for that route's own pass.
            continue
          }

          const rowCRegistrantId = asText(rowC.RegistrantId, 'AssociationRequest.RegistrantId')
          const rowCChallengeNonce = rowC.ChallengeNonce == null ? '' : asText(rowC.ChallengeNonce, 'AssociationRequest.ChallengeNonce')
          if (rowCRegistrantId === REASSOCIATION_UNRESOLVED_REGISTRANT_ID || rowCChallengeNonce.startsWith(REASSOCIATION_REJECTION_NONCE_PREFIX)) {
            // 62-18 (D-41): Task 3's re-association driver owns sentinel-registrant rows; a
            // synthetic rejection in progress is owned by `completeInterruptedRejections` above —
            // this LEG never calls `associate()` for either.
            continue
          }

          // Above a 'vrg' threshold of 1 the association writes derive from the request's reached review.
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          let answerWriter: AssociationEngine = this
          if (vrgThreshold > 1) {
            const reached = reachedReview(await listAssociationReviews(ctx.db, doc.requestId))
            if (reached === undefined) continue
            answerWriter = this.derivedFrom(reached.nonce)
          }

          // LEG 2 MANDATORY GATE (T-51-08-09/T-51-09-10): route every staged answer through 51-08's
          // shared `validateStagedAttestationAnswer` BEFORE building an `AssociateInit` — never a
          // re-implemented nonce/deviceKey/status check. This is what keeps the self-signature check
          // on the production driver path rather than a bypassable pre-filter (the `e64e112` defect
          // class this phase exists to eliminate). `associate()`'s real attestation verification
          // remains the load-bearing gate for the attestation itself; this helper gates the ENVELOPE.
          let validated: { registrantId: string; deviceKey: string }
          try {
            const loaded = await this.validateStagedAttestationAnswer(doc.answer, doc.requesterKey, doc.signature)
            validated = { registrantId: loaded.registrantId, deviceKey: loaded.deviceKey }
          } catch (envelopeErr) {
            // CR-05 (51-REVIEW): SKIP, never DECIDE. Every way this gate throws means the document
            // is not an answer from this requester at all. The staging channel is untrusted and
            // pending request ids are enumerable, so letting such a document DECIDE the row would
            // hand any attacker a permanent denial of service (`AssociationRequest` has `NoDelete`
            // and no `'r' -> *` transition). Skipping leaves the row in 'c' for the genuine answer.
            console.warn(
              `AssociationEngine.processPendingAssociationRequests: skipping a staged answer for requestId=${doc.requestId} whose envelope did not validate (not an answer from this requester) — the request stays 'c'`,
              envelopeErr instanceof Error ? envelopeErr.message : String(envelopeErr)
            )
            continue
          }

          // Decided against committed state: an answer an earlier answer of this round could
          // change the verdict for waits for the next round (see the LEG 2 header).
          if (claimedRegistrants.has(validated.registrantId) || claimedDevices.has(doc.answer.attestation.deviceId)) {
            deferred.push(doc)
            continue
          }

          // 62-18 (D-41) — LEG 2 race guard: two first-association requests for the same
          // registrant can both reach 'c' before either completes. Once the first is associated,
          // decide the SECOND 'r' here rather than letting it collide inside associate()'s own
          // commit (whose only recovery path, the alreadyAssociated re-read below, would wrongly
          // read this as "my own write landed" and decide 'a').
          const hasOtherDevice = (await this.getAssociations(validated.registrantId)).some((a) => a.deviceKey !== validated.deviceKey)
          if (hasOtherDevice) {
            round.push({ doc, writer: answerWriter, validated, rejectionReason: REGISTRANT_HAS_ACTIVE_DEVICE_REASON })
            continue
          }
          claimedRegistrants.add(validated.registrantId)
          claimedDevices.add(doc.answer.attestation.deviceId)

          // T-51-09-02: registrantId/deviceKey come from the PERSISTED ROW (via
          // validateStagedAttestationAnswer's own row load), never the wire — only nonce,
          // attestation and deviceHash come from the staged document.
          const associateInit: AssociateInit = {
            registrantId: validated.registrantId,
            deviceKey: validated.deviceKey,
            deviceHash: doc.answer.deviceHash,
            nonce: asText(rowC.ChallengeNonce, 'AssociationRequest.ChallengeNonce'),
            attestation: doc.answer.attestation
          }
          try {
            // associate()'s first half, UNCHANGED (verification, verdict recording, device
            // uniqueness); its second half runs below, after the batch is signed.
            const prepared = await answerWriter.prepareAssociation(associateInit)
            round.push({ doc, writer: answerWriter, validated, prepared })
          } catch (prepareErr) {
            round.push({ doc, writer: answerWriter, validated, associateErr: prepareErr })
          }
        }

        // Plan, then sign batch (1): row-level digests, and the transitions already known to be 'r'.
        const plans = await this.planAnswerBatch(authorityId, round)
        const canBatch = typeof signatureOrCallback === 'function' && round.length > 0
        const plainSign = this.resolveSign(signatureOrCallback)
        const rowBatch = canBatch
          ? createBatchedSigner(
            plans.flatMap((p) => p.commit !== undefined ? [p.commit.rowDigest] : p.transitionDigest !== undefined ? [p.transitionDigest] : []),
            plainSign,
            () => console.warn('[signature-batch] association LEG 2: a row digest was outside the batch')
          )
          : plainSign
        for (const [index, entry] of round.entries()) {
          const commit = plans[index]!.commit
          if (entry.prepared === undefined || commit === undefined) continue
          try {
            entry.rowSignature = await rowBatch(commit.rowDigest)
          } catch (signErr) {
            // Handled exactly as associate() throwing (below), as before batching.
            entry.associateErr = signErr
          }
        }

        // Sign batch (2): everything that covers a row-level signature.
        const commitDigests = await this.planAnswerCommitDigests(round, plans)
        const commitBatch = canBatch && commitDigests.length > 0
          ? createBatchedSigner(commitDigests, plainSign, () => console.warn('[signature-batch] association LEG 2: a row digest was outside the batch'))
          : plainSign
        const transitionSign = (digest: Uint8Array): Promise<Signature> =>
          batchCovers(rowBatch, [digest]) ? rowBatch(digest) : commitBatch(digest)

        for (const [index, entry] of round.entries()) {
          const { doc } = entry
          const plan = plans[index]!
          let rejectionReason = entry.rejectionReason
          if (rejectionReason === undefined) {
            let associateErr = entry.associateErr
            if (associateErr === undefined && entry.prepared !== undefined && entry.rowSignature !== undefined && plan.commit !== undefined) {
              try {
                // THE DRIVER CALLS associate()'s commit half UNCHANGED — no reimplementation of the
                // two-row write or D-11's challenge consumption; only its Tids, Cid and row-level
                // signature come from the plan.
                await entry.writer.commitPreparedAssociation(entry.prepared, commitBatch, undefined, {
                  cid: plan.commit.cid,
                  rowDigest: plan.commit.rowDigest,
                  rowSignature: entry.rowSignature,
                  associationTid: plan.commit.associationTid,
                  privateTid: plan.commit.privateTid,
                  consumeTid: plan.commit.consumeTid
                })
              } catch (commitErr) {
                associateErr = commitErr
              }
            }
            if (associateErr !== undefined) {
              // WR-05 (51-REVIEW): associate() is DELIBERATELY two sequential transactions — the
              // Association/AssociationPrivate write commits, and only then does D-11's challenge
              // consumption run in its own transaction. So a throw does NOT imply nothing was
              // written. Deciding 'r' when the authority holds a valid Association row could never
              // be reconciled (`NoDelete`, no `'r' -> 'a'`), so re-read the association before
              // deciding: only its ABSENCE is a genuine failure.
              let alreadyAssociated: Association | undefined
              let recheckFailed = false
              try {
                alreadyAssociated = await this.getAssociation(entry.validated.registrantId, entry.validated.deviceKey)
              } catch {
                recheckFailed = true
              }
              if (recheckFailed) {
                // An unrecoverable 'r' must never be manufactured out of uncertainty: leave 'c'.
                console.warn(
                  `AssociationEngine.processPendingAssociationRequests: associate() threw for requestId=${doc.requestId} and the association re-read ALSO failed — leaving the request in 'c' rather than recording an unrecoverable rejection`,
                  associateErr instanceof Error ? associateErr.message : String(associateErr)
                )
                continue
              }
              if (alreadyAssociated === undefined) {
                rejectionReason = 'attestation-verification-failed'
              } else {
                // The write landed; the consume step failed. The voter IS associated — decide 'a'
                // and leave the orphaned challenge for a later cleanup (single-use still holds
                // through the Association primary key, D-06).
                console.warn(
                  `AssociationEngine.processPendingAssociationRequests: associate() threw for requestId=${doc.requestId} AFTER the Association row committed (D-11 challenge consumption failed) — deciding 'a' and leaving an orphaned AttestationChallenge`,
                  associateErr instanceof Error ? associateErr.message : String(associateErr)
                )
              }
            }
          }

          const finalStatus = rejectionReason === undefined ? 'a' : 'r'
          const rejectionReasonBind = rejectionReason ?? null

          // 62-18 Task 2: same SQL/digest/rebinding as before, now the shared helper.
          const decidedAt = await entry.writer.writeTerminalTransition(
            doc.requestId, authorityId, finalStatus, rejectionReasonBind, transitionSign,
            { tid: plan.transitionTid, decidedAt: plan.decidedAt }
          )

          if (finalStatus === 'a') {
            await intake.publishDecision({ requestId: doc.requestId, status: 'a', decidedAt })
            associated++
          } else {
            await intake.publishDecision({ requestId: doc.requestId, status: 'r', reason: rejectionReasonBind ?? undefined, decidedAt })
            rejected++
          }
        }

        answerQueue = deferred
      }

      return { challengesIssued, associated, rejected }
    } catch (err) {
      this.rethrow(err, 'processPendingAssociationRequests')
    }
  }

  /**
   * D-06 — read-only, ordered newest-`submittedAt`-first (id as the tiebreak) so the status screen
   * does not render a shuffling list. SELECT-and-map only: no `insert`/`update`/`delete`/
   * `seedSignedMutation` anywhere in this method or `getAssociationRequest` below.
   */
  async listAssociationRequests (authorityId: string, status?: AssociationRequestStatus, options?: { limit?: number }): Promise<AssociationRequestRead[]> {
    if (!this.ctx) return []
    const ctx = this.ctx
    const out: AssociationRequestRead[] = []
    const limit = options?.limit
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new TypeError(`listAssociationRequests: options.limit must be a positive integer, got ${String(limit)}`)
    }
    try {
      // Reserved bind-name trap: never `:limit`/`:desc`/`:group`/`:order`/`:type` — `:rowStatus`
      // (not `:status`) and `:rowLimit` (not `:limit`) sidestep it, mirroring this file's other
      // `row`-prefixed binds. Spike 110: without a status, AssociationRequestAuthorityTime serves
      // the order and the limit stops the walk early (no SORT over every request).
      const where = status === undefined
        ? 'where AuthorityId = :rowAuthorityId'
        : 'where AuthorityId = :rowAuthorityId and Status = :rowStatus'
      const sql = `select Id, AuthorityId, RegistrantId, DeviceKey, ElectionId, Status, ChallengeNonce, SubmittedAt, ReceivedAt, DecidedAt, RejectionReason, Route
             from Registration.AssociationRequest ${where} order by SubmittedAt desc, Id desc${limit === undefined ? '' : ' limit :rowLimit'}`
      const params: Record<string, string | number> = { rowAuthorityId: authorityId }
      if (status !== undefined) params.rowStatus = status
      if (limit !== undefined) params.rowLimit = limit
      for await (const row of ctx.db.eval(sql, params)) {
        out.push(this.mapAssociationRequestRow(row))
      }
      return out
    } catch (err) {
      this.rethrow(err, 'listAssociationRequests')
    }
  }

  /** Every request under one device key, newest first. Filters on `DeviceKey` ALONE so the
   * planner walks AssociationRequestDeviceTime (spike 110: adding `AuthorityId = ...` made it pick
   * AssociationRequestAuthorityTime and filter every request of the authority instead). */
  async listAssociationRequestsByDeviceKey (deviceKey: string): Promise<AssociationRequestRead[]> {
    if (!this.ctx) return []
    const out: AssociationRequestRead[] = []
    try {
      const sql = `select Id, AuthorityId, RegistrantId, DeviceKey, ElectionId, Status, ChallengeNonce, SubmittedAt, ReceivedAt, DecidedAt, RejectionReason, Route
             from Registration.AssociationRequest where DeviceKey = :rowDeviceKey order by SubmittedAt desc, Id desc`
      for await (const row of this.ctx.db.eval(sql, { rowDeviceKey: deviceKey })) {
        out.push(this.mapAssociationRequestRow(row))
      }
      return out
    } catch (err) {
      this.rethrow(err, 'listAssociationRequestsByDeviceKey')
    }
  }

  /** D-06 — the single-row counterpart of `listAssociationRequests`. Returns `undefined` for an
   * unknown id rather than throwing, so the read-only screen's fail-conservative resolver has a
   * value to render. */
  async getAssociationRequest (requestId: string): Promise<AssociationRequestRead | undefined> {
    if (!this.ctx) return undefined
    try {
      const row = await getOnce(this.ctx.db, `select Id, AuthorityId, RegistrantId, DeviceKey, ElectionId, Status, ChallengeNonce, SubmittedAt, ReceivedAt, DecidedAt, RejectionReason, Route
             from Registration.AssociationRequest where Id = :id`, { id: requestId })
      if (!row) return undefined
      return this.mapAssociationRequestRow(row)
    } catch (err) {
      this.rethrow(err, 'getAssociationRequest')
    }
  }

  /**
   * The ids of this authority's association requests that one bridge delivered, oldest
   * `ReceivedAt` first. The bridge importers use it to send each request's current state back the
   * way the request came (the phone's filesystem export has no folder listing to go by).
   */
  async listRequestIdsByRoute (authorityId: string, route: IntakeRoute): Promise<string[]> {
    this.requireCtx('listRequestIdsByRoute')
    if (route !== 'rest' && route !== 'filesystem') {
      throw new Error(`listRequestIdsByRoute: unknown route ${JSON.stringify(route)}`)
    }
    try {
      const ids: string[] = []
      for await (const row of this.ctx!.db.eval(
        'select Id from Registration.AssociationRequest where AuthorityId = :rowAuthorityId and Route = :route order by ReceivedAt, Id',
        { rowAuthorityId: authorityId, route }
      )) {
        ids.push(asText(row.Id, 'AssociationRequest.Id'))
      }
      return ids
    } catch (err) {
      this.rethrow(err, 'listRequestIdsByRoute')
    }
  }

  /** Shared row->`AssociationRequestRead` mapper for both D-06 reads above. */
  private mapAssociationRequestRow (row: Record<string, unknown>): AssociationRequestRead {
    return {
      requestId: asText(row.Id, 'AssociationRequest.Id'),
      authorityId: asText(row.AuthorityId, 'AssociationRequest.AuthorityId'),
      registrantId: asText(row.RegistrantId, 'AssociationRequest.RegistrantId'),
      deviceKey: asText(row.DeviceKey, 'AssociationRequest.DeviceKey'),
      electionId: row.ElectionId == null ? undefined : asText(row.ElectionId, 'AssociationRequest.ElectionId'),
      status: asText(row.Status, 'AssociationRequest.Status') as AssociationRequestStatus,
      challengeNonce: row.ChallengeNonce == null ? undefined : asText(row.ChallengeNonce, 'AssociationRequest.ChallengeNonce'),
      // CR-02/T-42-06: a plain SELECT read-back of a datetime column is Z-stripped; re-stamp it.
      submittedAt: reZuluDatetime(asText(row.SubmittedAt, 'AssociationRequest.SubmittedAt')),
      receivedAt: reZuluDatetime(asText(row.ReceivedAt, 'AssociationRequest.ReceivedAt')),
      decidedAt: row.DecidedAt == null ? undefined : reZuluDatetime(asText(row.DecidedAt, 'AssociationRequest.DecidedAt')),
      rejectionReason: row.RejectionReason == null ? undefined : asText(row.RejectionReason, 'AssociationRequest.RejectionReason'),
      ...(row.Route == null ? {} : { route: asText(row.Route, 'AssociationRequest.Route') as IntakeRoute })
    }
  }

  // ---------- 62-18: IReassociationEngine (D-40, D-41, D-45, D-46) ----------
  //
  // Thin delegators over `./reassociation/driver.js`'s free functions, bound to this instance's
  // private surface through `reassociationHost()` below — the SAME `prepareAssociation`/
  // `commitPreparedAssociation`/transition-helper/synthetic-rejection machinery Task 2 proved,
  // never duplicated. Read methods (`listPendingReassociations`/`getReassociationReview`/
  // `getDeviceRetirement`) return an empty/`undefined` result when unwired, mirroring
  // `getAssociations`'s own convention; every write method still calls `requireCtx` first.

  /** D-01/D-45: the registering device's own code derivation — needs no ctx (pure crypto over a
   * signing callback). */
  async deriveRegistrationCode (registrantId: string, sign: (digest: Uint8Array) => Promise<Signature>): Promise<string> {
    return deriveRegistrationCodeWith(registrantId, sign)
  }

  async getRegistrationCodeHolderKey (registrantId: string): Promise<string | undefined> {
    if (!this.ctx) return undefined
    return reassociationDriver.getRegistrationCodeHolderKey(this.reassociationHost(), registrantId)
  }

  async processPendingReassociations (
    authorityId: string,
    signatureOrCallback: ReassociationSignatureOrCallback,
    intake: ReassociationIntake,
    opener: ReassociationOpener
  ): Promise<ReassociationProcessingSummary> {
    this.requireCtx('processPendingReassociations')
    return reassociationDriver.processPendingReassociations(this.reassociationHost(), authorityId, signatureOrCallback, intake, opener)
  }

  async listPendingReassociations (authorityId: string, intake: ReassociationIntake, opener: ReassociationOpener): Promise<ReassociationReview[]> {
    if (!this.ctx) return []
    return reassociationDriver.listPendingReassociations(this.reassociationHost(), authorityId, intake, opener)
  }

  async getReassociationReview (
    requestId: string,
    intake: ReassociationIntake,
    opener: ReassociationOpener,
    options?: { readonly registrantId?: string }
  ): Promise<ReassociationReview | undefined> {
    if (!this.ctx) return undefined
    return reassociationDriver.getReassociationReview(this.reassociationHost(), requestId, intake, opener, options)
  }

  async approveReassociation (
    requestId: string,
    input: ReassociationApprovalInput,
    signatureOrCallback: ReassociationSignatureOrCallback,
    intake: ReassociationIntake,
    opener: ReassociationOpener
  ): Promise<ReassociationApprovalResult> {
    this.requireCtx('approveReassociation')
    return reassociationDriver.approveReassociation(this.reassociationHost(), requestId, input, signatureOrCallback, intake, opener)
  }

  async rejectReassociation (
    requestId: string,
    signatureOrCallback: ReassociationSignatureOrCallback,
    intake: ReassociationIntake
  ): Promise<ReassociationRejectionResult> {
    this.requireCtx('rejectReassociation')
    return reassociationDriver.rejectReassociation(this.reassociationHost(), requestId, signatureOrCallback, intake)
  }

  async getDeviceRetirement (deviceKey: string, source?: ReassociationDecisionSource): Promise<DeviceRetirement | undefined> {
    if (!this.ctx) return undefined
    return reassociationDriver.getDeviceRetirement(this.reassociationHost(), deviceKey, source)
  }

  /** Builds the bound-private-method seam `./reassociation/driver.js`'s free functions run
   * against — never constructed until a re-association method is actually called. */
  private reassociationHost (): ReassociationHost {
    const ctx = this.ctx!
    return {
      ctx,
      prepareAssociation: (init, options) => this.prepareAssociation(init, options),
      commitPreparedAssociation: (prepared, sig, revoke) => this.commitPreparedAssociation(prepared as PreparedAssociation, sig, revoke),
      issueAttestationChallenge: (registrantId, deviceKey, sig, electionId) => this.issueAttestationChallenge(registrantId, deviceKey, sig, electionId),
      validateStagedAttestationAnswer: (answer, requesterKey, sig) => this.validateStagedAttestationAnswer(answer, requesterKey, sig),
      writeChallengeTransition: (requestId, authorityId, challengeNonce, sig) => this.writeChallengeTransition(requestId, authorityId, challengeNonce, sig),
      writeTerminalTransition: (requestId, authorityId, status, rejectionReason, sig) => this.writeTerminalTransition(requestId, authorityId, status, rejectionReason, sig),
      rejectPendingRequest: (row, reasonCode, sig, intake) => this.rejectPendingRequest(row, reasonCode, sig, intake),
      completeInterruptedRejections: (authorityId, sig, intake) => this.completeInterruptedRejections(authorityId, sig, intake),
      getAssociation: (registrantId, deviceKey) => this.getAssociation(registrantId, deviceKey),
      getAssociations: (registrantId) => this.getAssociations(registrantId),
      getAssociationsByDeviceKey: (deviceKey) => this.getAssociationsByDeviceKey(deviceKey),
      withVrgHeader: (headerNonce) =>
        new AssociationEngine(ctx, this.verifier, { reassociationWriteMode: this.reassociationWriteMode, vrgHeaderNonce: headerNonce }).reassociationHost()
    }
  }
}
