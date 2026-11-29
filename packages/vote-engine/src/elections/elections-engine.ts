import { findDuplicateKeyholderName } from '../election/keyholder-names.js'
import { rethrow as rethrowHelper } from '../signing/ceremony-helpers.js'
import { ElectionEngine } from '../election/election-engine.js'
import { digestToBytes, fromCanonicalDatetime, nowCanonicalDatetime, parseJsonOr, toCanonicalDatetime } from '../utils.js'
import { allocateTid } from '../database/tid-allocator.js'
import { verifyUserKeyMembership } from '../user/verify-user-key.js'
import {
  adminSignatureTaskExtensionInserter,
  computeRadProposalDigest,
  readProposedRosterJson
} from '../authority/rad-roster-digest.js'
import type { Database } from '@quereus/quereus'
import type { EngineContext } from '../types.js'
import type {
  ElectionCoreInit,
  ElectionEvent,
  ElectionInit,
  ElectionRevisionInit,
  ElectionSummary,
  ElectionType,
  IElectionEngine,
  KeyholderInvite,
  IElectionsAdjustElectionBuilder,
  IElectionsCreateElectionBuilder,
  IElectionsEngine,
  Proposal,
  Signature
} from '@votetorrent/vote-core'
import { ElectionsCreateElectionBuilder } from './builders/elections-create-election-builder.js'
import { ElectionsAdjustElectionBuilder } from './builders/elections-adjust-election-builder.js'
import { SigningEngine } from '../signing/signing-engine.js'
import { adminSigningKeyValidity } from '../signing/signer-validity.js'
import { assertTimelineAcceptable } from '../election/timeline-rules.js'

// Phase 999.1 D-01/D-02/D-03 — Tids for ElectionsEngine batches are allocated
// through the shared durable, peer-safe allocator (`tid-allocator.ts`,
// namespace 'elections') instead of a process-local `Date.now()`-seeded
// counter. See tid-allocator.ts for the D-07 hybrid seed / D-09
// reserve-before-use / D-10 per-namespace serialization rationale that
// replaces the WR-16/WR-25 heuristic this module used to carry.
//
// [Deviation — Rule 1 auto-fix bug, 999.1-03] The elections byte-alignment
// contract (documented on createElection below) requires that whatever Tid a
// caller peeks BEFORE signing is the EXACT Tid createElection later consumes
// — with NO drift, even across the async gap of a real signing round-trip.
// The shared allocator's `peekTid` is explicitly NOT safe for this: it
// recomputes `max(persisted, Date.now())` fresh on every call (no persist),
// so on a namespace's first-ever allocation (every fresh test/network DB —
// no persisted TidHighWater row yet) a peek and a LATER independent allocate
// can each observe a different Date.now() and diverge, silently breaking the
// signed Digest's Tid vs the INSERT's context.Tid (InsertValid CHECK fails).
// Fix: this module reserves the T/T+1 pair EAGERLY (via allocateTid, which
// IS persist-before-return/durable per D-09) the first time either
// `peekNextElectionTid` or `seedElectionSigning` asks for it, and caches the
// reservation per-`Database`-handle until `createElection` consumes it. A
// second peek before consumption returns the SAME cached pair (still
// peek-safe — no re-reservation); `createElection` called with no prior peek
// falls back to a fresh `allocateTid(db, 'elections', 2)` reservation.
const pendingElectionTidPairs = new WeakMap<Database, number>()

/**
 * Reserve (durably, via `allocateTid`) the next `[T, T+1]` 'elections' Tid
 * pair for `db` if one is not already pending, and return its start `T`.
 * A pending reservation is NOT re-reserved — repeated calls before
 * `consumeElectionTidPair` return the same cached `T` (peek-stable).
 */
async function reserveOrPeekElectionTidPair (db: Database): Promise<number> {
  const cached = pendingElectionTidPairs.get(db)
  if (cached !== undefined) return cached
  const start = await allocateTid(db, 'elections', 2)
  pendingElectionTidPairs.set(db, start)
  return start
}

/**
 * Consume the pending 'elections' Tid pair reserved for `db` (from a prior
 * `peekNextElectionTid`/`seedElectionSigning` call), or reserve a fresh pair
 * if none is pending (e.g. `createElection` called with no preceding peek).
 */
async function consumeElectionTidPair (db: Database): Promise<number> {
  const cached = pendingElectionTidPairs.get(db)
  if (cached !== undefined) {
    pendingElectionTidPairs.delete(db)
    return cached
  }
  return allocateTid(db, 'elections', 2)
}

/**
 * For test use only — returns the Tid that the next `createElection()` call
 * will use, WITHOUT allocating a NEW reservation (a pending reservation, if
 * any, is reused — see `reserveOrPeekElectionTidPair` above). Backed by the
 * shared allocator (999.1 D-01) — mirrors the pre-existing
 * `peekNextElectionTid()` test hook's contract, now async and scoped to a
 * caller-supplied `db` handle (the allocator holds no cross-call TS-side
 * state of its own — see tid-allocator.ts).
 */
export async function peekNextElectionTid (db: Database): Promise<number> {
  return reserveOrPeekElectionTidPair(db)
}

// digestToBytes promoted to packages/vote-engine/src/utils.ts (WR-01 single source of truth).
// Imported above from '../utils.js'.

/**
 * ElectionsEngine — Phase 05 (ELEC-01, ELEC-02) implementation.
 *
 * The engine is constructed with the shared {@link EngineContext}. Methods
 * that perform only in-memory work do not require `ctx`; methods that hit
 * the DB throw a recognisable error if `ctx` is missing.
 *
 * Schema kept as-written per the project's "assume upstream Quereus bugs
 * are fixed" directive. INSERT paths trip
 * [quereus#23](https://github.com/gotchoices/quereus/issues/23) (CantDelete
 * fires on INSERT) and are marked `it.skip` with a link in
 * `elections.spec.ts`.
 */
export class ElectionsEngine implements IElectionsEngine {
  constructor (private readonly ctx?: EngineContext) {}

  /**
   * 999.1 D-15 fix: interface-level peek so app-layer callers (which only ever
   * hold an `IElectionsEngine`, never the concrete `Database` handle) can
   * compute `T + 1` for `seedElectionRevisionSigning` without needing `db`.
   * Delegates to the SAME `peekNextElectionTid(db)` `seedElectionSigning`
   * already calls — idempotent (returns the cached pending pair's start if one
   * is already reserved for this context's `db`, else reserves fresh).
   */
  async peekNextTid (): Promise<number> {
    this.requireCtx('peekNextTid')
    return peekNextElectionTid(this.ctx!.db)
  }

  /**
   * ELEC-05 (narrative) / `adjustElection` (interface) — UPSERT the
   * ProposedElection + ProposedElectionRevision pair for an election. The
   * schema's ProposedElection.UserValid / ProposedElectionRevision.UserValid
   * CHECKs are a dumb `context.IsUserValid` gate the engine computes into.
   * D-21 (Class B): this path carries no `Signature` argument, so
   * `IsUserValid` is bound to registered/unexpired UserKey membership only,
   * via `verifyUserKeyMembership` — resolved ONCE per invocation and reused
   * across all four `with context` clauses below (two branches x two
   * tables), not a signature verification. See `election-engine.ts`'s
   * `proposeRevision`/`proposeBallot` for the same treatment.
   *
   * A proposal is a *pending* amendment keyed by `ProposedElection.Id`
   * (primary key), so re-proposing for the same election REPLACES the
   * outstanding proposal rather than inserting a second one. Blind-INSERTing
   * (the pre-fix behaviour) made the second revise of any election fail with
   * `UNIQUE constraint failed: ProposedElection PK`, which the authority app
   * could only surface as a generic "could not save" message.
   */
  async adjustElection (election: ElectionInit): Promise<void> {
    this.requireCtx('adjustElection')
    // A timeline the Voter would refuse is refused here, before any Tid or write
    // (todo 2026-10-29-engine-timeline-validation; rules in election/timeline-rules.ts).
    assertTimelineAcceptable(election.revision?.timeline, election.election, 'adjustElection')
    // 62-104 (IN-06): a keyholder slot binds to its invitee by name, so names are unique per election.
    // Refused before any Tid is reserved or row written.
    if (findDuplicateKeyholderName((election.revision?.keyholders ?? []).map(k => k.name ?? '')) !== undefined) {
      throw Object.assign(new Error('Two keyholders on one election cannot share a name'), { code: 'duplicate-keyholder-name' })
    }
    const tid = await allocateTid(this.ctx!.db, 'elections')
    const e = election.election
    // IN-24 (17-REVIEW): the revision row belongs to THIS proposal — a
    // mismatched revision.electionId would key the revision elsewhere
    // (possibly a valid foreign Election), leaving this ProposedElection
    // with no revision row and getProposedElections with nothing to project.
    if (election.revision.electionId !== e.id) {
      throw new Error(
				`ElectionsEngine.adjustElection: revision.electionId (${election.revision.electionId}) does not match election.id (${e.id})`
      )
    }
    const userId = this.ctx!.user?.id ?? null
    const signerKey = this.ctx!.user?.activeKeys?.[0]?.key ?? null
    // D-21 (Class B): resolved ONCE per invocation and reused across all four
    // `with context` clauses below — no Signature is available on this path,
    // so registered/unexpired UserKey membership is the whole of real
    // IsUserValid here.
    const membership = await verifyUserKeyMembership(this.ctx!, userId, signerKey)
    try {
      // WR-24 (17-REVIEW): the ProposedElection + ProposedElectionRevision
      // inserts must be atomic — a second-insert failure would otherwise
      // strand a core row with no revision row, the exact partial state
      // getProposedElections has to guard against. BEGIN/COMMIT/ROLLBACK
      // mirrors the AUTH-08 envelope in SigningEngine.sign.
      await this.ctx!.db.exec('BEGIN')
      try {
      // Does an outstanding proposal already exist for this election? If so
      // the pair is UPDATEd in place (same PKs, same dependents) instead of
      // re-INSERTed — see the upsert rationale on the method doc above.
      const existingCore = await this.ctx!.db
        .prepare('select Id from ProposedElection where Id = :id')
        .get({ id: e.id })
      await this.ctx!.db.exec(
        existingCore
					? `update ProposedElection
						with context UserId = :userId, UserKey = :userKey, Signature = :signature, Tid = ${tid}, now = :now, IsUserValid = :isUserValid
						set
							AuthorityId = :authorityId,
							Title = :title,
							Date = :date,
							RevisionDeadline = :revisionDeadline,
							BallotDeadline = :ballotDeadline,
							Type = :type
						where Id = :id`
					: `insert into ProposedElection (
					Id,
					AuthorityId,
					Title,
					Date,
					RevisionDeadline,
					BallotDeadline,
					Type
				)
				with context UserId = :userId, UserKey = :userKey, Signature = :signature, Tid = ${tid}, now = :now, IsUserValid = :isUserValid
				values (
					:id,
					:authorityId,
					:title,
					:date,
					:revisionDeadline,
					:ballotDeadline,
					:type
				)`,
        {
          id: e.id,
          authorityId: e.authorityId,
          title: e.title,
          // ProposedElection has no DateValid CHECK — raw epoch ms is fine
          // here (quereus 3.1.2 datetime columns accept raw numbers).
          date: e.date,
          revisionDeadline: e.revisionDeadline,
          ballotDeadline: e.ballotDeadline,
          type: e.type,
          userId,
          userKey: signerKey,
          // No application-level signature is carried on ElectionInit; the
          // caller pre-signs via the signing engine and binds the signature
          // through the AdminSigning/AdminSignature pipeline. Phase 6 /
          // TEST-01 will tighten this contract to require a Signature here.
          signature: null,
          isUserValid: membership.valid,
          now: nowCanonicalDatetime()
        }
      )

      // WR-18 (17-REVIEW): persist the proposal's required revision payload
      // alongside the core row — previously `election.revision` was silently
      // dropped at write time, forcing getProposedElections() to fabricate it.
      // Serialization mirrors ElectionEngine.proposeRevision exactly; the
      // schema's ElectionIdValid accepts an ElectionId that references the
      // ProposedElection row inserted above.
      const revTid = await allocateTid(this.ctx!.db, 'elections')
      const r = election.revision
      const existingRev = await this.ctx!.db
        .prepare('select ElectionId from ProposedElectionRevision where ElectionId = :id')
        .get({ id: r.electionId })
      await this.ctx!.db.exec(
        existingRev
					? `update ProposedElectionRevision
						with context UserId = :userId, UserKey = :userKey, Signature = :signature, Tid = ${revTid}, now = :now, IsUserValid = :isUserValid
						set
							Revision = :revision,
							RevisionTimestamp = :revisionTimestamp,
							Tags = :tags,
							Instructions = :instructions,
							Timeline = :timeline,
							KeyholderThreshold = :keyholderThreshold,
							Keyholders = :keyholders
						where ElectionId = :electionId`
					: `insert into ProposedElectionRevision (
					ElectionId,
					Revision,
					RevisionTimestamp,
					Tags,
					Instructions,
					Timeline,
					KeyholderThreshold,
					Keyholders
				)
				with context UserId = :userId, UserKey = :userKey, Signature = :signature, Tid = ${revTid}, now = :now, IsUserValid = :isUserValid
				values (
					:electionId,
					:revision,
					:revisionTimestamp,
					:tags,
					:instructions,
					:timeline,
					:keyholderThreshold,
					:keyholders
				)`,
        {
          electionId: r.electionId,
          revision: r.revision,
          revisionTimestamp: r.revisionTimestamp,
          tags: JSON.stringify(r.tags),
          instructions: r.instructions,
          timeline: JSON.stringify(r.timeline),
          keyholderThreshold: r.keyholderThreshold,
          // 39-02 D-04 Gap 2 sibling: persist the proposal's keyholder
          // invitees into the UNSIGNED ProposedElectionRevision.Keyholders
          // column that getProposedElections already reads back. Without
          // this write, keyholders edited on a revision were silently
          // dropped by the engine (the app compensated with a local cache).
          keyholders: JSON.stringify(r.keyholders ?? []),
          userId,
          userKey: signerKey,
          signature: null,
          isUserValid: membership.valid,
          now: nowCanonicalDatetime()
        }
      )
      await this.ctx!.db.exec('COMMIT')
      } catch (innerErr) {
        // WR-24: roll back the ProposedElection row if the revision insert
        // (or the COMMIT itself) failed, so no partial proposal persists.
        await this.ctx!.db.exec('ROLLBACK')
        throw innerErr
      }
    } catch (err) {
      this.rethrow(err, 'adjustElection')
    }
  }

  /**
   * ELEC-02 — INSERT a new Election row. The schema's `InsertValid` CHECK
   * gates on an AdminSignature row whose digest covers
   * (Tid, Id, AuthorityId, Title, Date, RevisionDeadline, BallotDeadline, Type).
   * Callers are expected to have already run the AdminSigning/AdminSignature
   * pipeline (e.g. via SigningEngine.startSigningSession) to produce a
   * matching AdminSignature row prior to this call.
   *
   * The schema's `InsertOnly check on update, delete (false)` is exactly
   * the constraint pattern that quereus#23 breaks today on INSERT.
   */
  /**
   * Byte-alignment contract for the revision insert (T-16-21 mitigation,
   * re-anchored on the 999.1 D-01/D-03 shared allocator):
   * `allocateTid(db, 'elections', 2)` reserves the contiguous pair `[T, T+1]`
   * in ONE mutex hold — the Election row uses T, the ElectionRevision row
   * uses T + 1. Because the pair is reserved atomically under the allocator's
   * per-namespace lock (D-10), a concurrent 'elections' allocation can never
   * slip between the two and break adjacency (D-03).
   * seedElectionRevisionSigning MUST be called with tid = (peekNextElectionTid(db) + 1)
   * AFTER seedElectionSigning (which peeks at T) but BEFORE createElection (which
   * consumes T then T+1). This guarantees the seam's signed revTid equals the INSERT's
   * context.Tid. The caller controls revisionTimestamp — pass the SAME past epoch ms
   * to both the seam and election.revision.revisionTimestamp so both
   * toCanonicalDatetime() calls produce identical byte strings.
   */
  async createElection (election: ElectionInit, options?: { signingNonce?: string; revisionSigningNonce?: string }): Promise<void> {
    this.requireCtx('createElection')
    // A timeline the Voter would refuse is refused here, before any Tid or write
    // (todo 2026-10-29-engine-timeline-validation; rules in election/timeline-rules.ts).
    if (election.revision) assertTimelineAcceptable(election.revision.timeline, election.election, 'createElection')
    // 62-104 (IN-06): a keyholder slot binds to its invitee by name, so names are unique per election.
    // Refused before any Tid is reserved or row written.
    if (findDuplicateKeyholderName((election.revision?.keyholders ?? []).map(k => k.name ?? '')) !== undefined) {
      throw Object.assign(new Error('Two keyholders on one election cannot share a name'), { code: 'duplicate-keyholder-name' })
    }
    // D-03: consume the T/T+1 pair reserved as ONE count=2 block (either the
    // pending reservation a prior peekNextElectionTid/seedElectionSigning
    // already made — the common byte-alignment-contract path, see the deviation
    // note on `pendingElectionTidPairs` above — or, if none is pending, a fresh
    // reservation right here). Either way the pair is reserved atomically under
    // the allocator's per-namespace lock (D-10), so a concurrent 'elections'
    // allocation can never slip between T and T+1. `revTid` is only consumed
    // below when a revision is actually inserted; if the caller omits revision
    // data, T+1 is a harmless unconsumed reservation (Tid is never a
    // PK/unique/index — D-09).
    const tid = await consumeElectionTidPair(this.ctx!.db)
    const revTid = tid + 1
    const e = election.election
    try {
      await this.ctx!.db.exec(
				`insert into Election (
					Id,
					AuthorityId,
					Title,
					Date,
					RevisionDeadline,
					BallotDeadline,
					Type
				)
				with context SigningNonce = :signingNonce, Tid = ${tid}, now = :now
				values (
					:id,
					:authorityId,
					:title,
					:date,
					:revisionDeadline,
					:ballotDeadline,
					:type
				)`,
        {
          id: e.id,
          authorityId: e.authorityId,
          title: e.title,
          date: toCanonicalDatetime(e.date),
          revisionDeadline: toCanonicalDatetime(e.revisionDeadline),
          ballotDeadline: toCanonicalDatetime(e.ballotDeadline),
          type: e.type,
          signingNonce: options?.signingNonce ?? null,
          now: nowCanonicalDatetime()
        }
      )
    } catch (err) {
      this.rethrow(err, 'createElection')
    }

    // Insert the initial ElectionRevision (Revision = 0) if revision data and nonce are provided.
    // Skipped if either is absent (back-compat for callers that intentionally omit the revision).
    if (election.revision && options?.revisionSigningNonce) {
      const r = election.revision
      // Serialize tags/timeline with JSON.stringify — byte-identical to seedElectionRevisionSigning binds.
      const tags = JSON.stringify(r.tags)
      const timeline = JSON.stringify(r.timeline)
      // Use the CALLER-SUPPLIED revisionTimestamp (must be a past epoch ms — < context.now AND
      // < Election.RevisionDeadline). Do NOT generate a fresh Date.now() here; that would diverge
      // from the timestamp the seam already signed, reproducing the 16-06 digest-mismatch class.
      const revTimestamp = toCanonicalDatetime(r.revisionTimestamp)
      // 39-02 D-04 Gap 1 fix: persist the create-time keyholder invitees
      // (r.keyholders) into the new UNSIGNED ElectionRevision.Keyholders
      // column. Deliberately NOT added to seedElectionRevisionSigning's
      // Digest tuple (A1, see the comment there) — these are pending
      // invitee names, not signed keyholder commitments. Byte-consistent
      // with the Gap 2 read-back projections (JSON.parse of this exact
      // JSON.stringify output). KEY-P2P-01 (future work): once the signed
      // invite flow lands, keyholder invitees will be persisted via the
      // signed inviteKeyholder path instead of this unsigned column.
      const keyholders = JSON.stringify(r.keyholders ?? [])
      try {
        await this.ctx!.db.exec(
          `insert into ElectionRevision (ElectionId, Revision, RevisionTimestamp, Tags, Instructions, Timeline, KeyholderThreshold, Keyholders)
          with context SigningNonce = :signingNonce, Tid = ${revTid}, now = :now
          values (:electionId, 0, :revTimestamp, :tags, :instructions, :timeline, :keyholderThreshold, :keyholders)`,
          {
            signingNonce: options.revisionSigningNonce,
            electionId: e.id,
            revTimestamp,
            tags,
            instructions: r.instructions,
            timeline,
            keyholderThreshold: r.keyholderThreshold,
            keyholders,
            now: nowCanonicalDatetime(),
          }
        )
      } catch (err) {
        this.rethrow(err, 'createElection')
      }
    }
  }

  /**
   * ELEC-01 (history half) — return past elections from the Election
   * table joined with Authority for the authority name.
   */
  async getElectionHistory (): Promise<ElectionSummary[]> {
    if (!this.ctx) return []
    const out: ElectionSummary[] = []
    const now = nowCanonicalDatetime()
    try {
      for await (const row of this.ctx.db.eval(
				`select E.Id, E.Title, A.Name as AuthorityName, E.Date, E.Type
					from Election E join Authority A on A.Id = E.AuthorityId
					where E.Date < :now`,
        { now }
      )) {
        out.push({
          id: row.Id as string,
          title: row.Title as string,
          authorityName: row.AuthorityName as string,
          date: fromCanonicalDatetime(row.Date as string),
          type: row.Type as ElectionType
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getElectionHistory')
    }
  }

  /**
   * ELEC-01 (current half) — return upcoming elections from the Election
   * table joined with Authority for the authority name. The IEngine
   * surface splits past/future into two methods; this engine matches.
   */
  async getElections (): Promise<ElectionSummary[]> {
    if (!this.ctx) return []
    const out: ElectionSummary[] = []
    const now = nowCanonicalDatetime()
    try {
      for await (const row of this.ctx.db.eval(
				`select E.Id, E.Title, A.Name as AuthorityName, E.Date, E.Type
					from Election E join Authority A on A.Id = E.AuthorityId
					where E.Date >= :now`,
        { now }
      )) {
        out.push({
          id: row.Id as string,
          title: row.Title as string,
          authorityName: row.AuthorityName as string,
          date: fromCanonicalDatetime(row.Date as string),
          type: row.Type as ElectionType
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getElections')
    }
  }

  async getProposedElections (): Promise<Array<Proposal<ElectionInit>>> {
    if (!this.ctx) return []
    const out: Array<Proposal<ElectionInit>> = []
    try {
      // Materialize the core rows BEFORE issuing the per-row revision lookups
      // so the eval cursor is not interleaved with other statements on the
      // same db handle.
      const coreRows: Array<{
        id: string
        authorityId: string
        title: string
        date: number
        revisionDeadline: number
        ballotDeadline: number
        type: ElectionType
      }> = []
      for await (const row of this.ctx.db.eval(
				`select Id, AuthorityId, Title, Date, RevisionDeadline, BallotDeadline, Type
					from ProposedElection`,
        {}
      )) {
        coreRows.push({
          id: row.Id as string,
          authorityId: row.AuthorityId as string,
          title: row.Title as string,
          date: fromCanonicalDatetime(row.Date as string),
          revisionDeadline: fromCanonicalDatetime(row.RevisionDeadline as string),
          ballotDeadline: fromCanonicalDatetime(row.BallotDeadline as string),
          type: row.Type as ElectionType
        })
      }

      for (const core of coreRows) {
        // WR-18 (17-REVIEW): project the revision from the persisted
        // ProposedElectionRevision row (written by adjustElection alongside
        // the core row) instead of a type-defeating `undefined as unknown`
        // cast that crashed consumers at `proposal.proposed.revision.*`.
        const revRow = await this.ctx.db
          .prepare(
						`select Revision, RevisionTimestamp, Tags, Instructions, Timeline, KeyholderThreshold, Keyholders
							from ProposedElectionRevision where ElectionId = :id`
          )
          .get({ id: core.id })
        // IN-26 (17-REVIEW): rows without a persisted revision (written before
        // WR-18, when adjustElection dropped the revision payload — WR-24's
        // transaction now makes fresh partial writes impossible) previously
        // surfaced a type-lying `undefined as unknown as ElectionRevisionInit`
        // that crashed consumers at `proposal.proposed.revision.*`. Skip such
        // legacy rows with a warning instead — dev-phase stores are reset via
        // `pm clear`.
        if (!revRow) {
          console.warn(
						`ElectionsEngine.getProposedElections: skipping proposal ${core.id} — no persisted ProposedElectionRevision row (legacy/partial write)`
          )
          continue
        }
        const revision: ElectionRevisionInit = {
          electionId: core.id,
          revision: revRow.Revision as number,
          revisionTimestamp: fromCanonicalDatetime(revRow.RevisionTimestamp as string | number),
          tags: parseJsonOr<string[]>(revRow.Tags, [], 'ProposedElectionRevision.Tags'),
          instructions: revRow.Instructions as string,
          // 39-02 D-04 Gap 2: proposeRevision does not currently write this
          // column (out of this plan's Gap 1 scope) — falls back to [] via
          // the shared parser rather than a hardcoded literal.
          keyholders: parseJsonOr<KeyholderInvite[]>(revRow.Keyholders, [], 'ProposedElectionRevision.Keyholders'),
          timeline: parseJsonOr<Record<ElectionEvent, number>>(
            revRow.Timeline,
            {} as Record<ElectionEvent, number>,
            'ProposedElectionRevision.Timeline'
          ),
          keyholderThreshold: revRow.KeyholderThreshold as number
        }

        out.push({
          proposed: {
            election: core,
            revision
          },
          // WR-18: Proposal.timestamp is optional and no proposal time is
          // persisted — omit it rather than fabricating the read time, which
          // changed on every call.
          signers: []
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getProposedElections')
    }
  }

  async openElection (electionId: string): Promise<IElectionEngine> {
    this.requireCtx('openElection')
    const row = await this.ctx!.db
      .prepare('select Id, AuthorityId from Election where Id = :id')
      .get({ id: electionId })
    if (!row) {
      throw new Error(`Election ${electionId} not found`)
    }
    return new ElectionEngine(
      {
        id: row.Id as string,
        authorityId: row.AuthorityId as string
      },
      this.ctx!
    )
  }

  // ---------- election-signing seam (D-01 / Phase 16 Plan 03) ----------

  /**
   * The Election row's signing digest at `tid`: Digest(context.Tid, new.Id, new.AuthorityId,
   * new.Title, new.Date, new.RevisionDeadline, new.BallotDeadline, new.Type), the tuple
   * Election.InsertValid recomputes. `tid` binds as an INTEGER (Digest('1', …) ≠ Digest(1, …)) and
   * the dates in the canonical form createElection inserts.
   */
  private async electionSigningDigest (
    fields: Pick<ElectionCoreInit, 'id' | 'authorityId' | 'title' | 'date' | 'revisionDeadline' | 'ballotDeadline' | 'type'>,
    tid: number,
  ): Promise<Uint8Array> {
    const row = await this.ctx!.db
      .prepare('select Digest(:tid, :id, :authorityId, :title, :date, :revisionDeadline, :ballotDeadline, :type) as d')
      .get({
        tid,
        id: fields.id,
        authorityId: fields.authorityId,
        title: fields.title,
        date: toCanonicalDatetime(fields.date),
        revisionDeadline: toCanonicalDatetime(fields.revisionDeadline),
        ballotDeadline: toCanonicalDatetime(fields.ballotDeadline),
        type: fields.type,
      })
    if (!row || row.d == null) {
      throw new Error('seedElectionSigning: Digest() returned null — crypto plugin not registered?')
    }
    return digestToBytes(row.d)
  }

  /**
   * The Revision-0 ElectionRevision row's signing digest at `tid`, the tuple MutationValid
   * recomputes. Keyholder invitees are deliberately NOT in it (39-02 D-04).
   */
  private async electionRevisionSigningDigest (
    electionId: string,
    revision: { revisionTimestamp: number; tags: string[]; instructions: string; timeline: Record<string, number>; keyholderThreshold: number },
    tid: number,
  ): Promise<Uint8Array> {
    const row = await this.ctx!.db
      .prepare('select Digest(:tid, :electionId, :revision, :revTimestamp, :tags, :instructions, :timeline, :keyholderThreshold) as d')
      .get({
        tid,
        electionId,
        revision: 0,
        revTimestamp: toCanonicalDatetime(revision.revisionTimestamp),
        tags: JSON.stringify(revision.tags),
        instructions: revision.instructions,
        timeline: JSON.stringify(revision.timeline),
        keyholderThreshold: revision.keyholderThreshold,
      })
    if (!row || row.d == null) {
      throw new Error('seedElectionRevisionSigning: Digest() returned null — crypto plugin not registered?')
    }
    return digestToBytes(row.d)
  }

  /**
   * Batched signing: the two digests an election create signs (the Election row at the next
   * election tid, then Revision 0 at `revTid`), so the caller can sign both with one prompt
   * (signing/signature-batch.ts createBatchedSigner) and pass that signer to seedElectionSigning
   * and seedElectionRevisionSigning. Reads only; consumes no tid.
   */
  async getCreateElectionDigests (
    electionFields: Pick<ElectionCoreInit, 'id' | 'authorityId' | 'title' | 'date' | 'revisionDeadline' | 'ballotDeadline' | 'type'>,
    revision: { revisionTimestamp: number; tags: string[]; instructions: string; timeline: Record<string, number>; keyholderThreshold: number },
    revTid: number,
  ): Promise<Uint8Array[]> {
    this.requireCtx('getCreateElectionDigests')
    const tid = await peekNextElectionTid(this.ctx!.db)
    return [
      await this.electionSigningDigest(electionFields, tid),
      await this.electionRevisionSigningDigest(electionFields.id, revision, revTid),
    ]
  }

  /**
   * Seed the AdminSigning → OfficerSignature → AdminSignature prerequisite that
   * `Election.InsertValid` requires before `createElection()` can succeed.
   *
   * Owns the FULL crypto pipeline — the screen passes only election fields and
   * the device private key hex; the screen never computes tid, Digest, or signs:
   *
   * 1. Resolve `CurrentAdmin.EffectiveAt` for the authority.
   * 2. Peek the next Tid (the same value `createElection` will use — peek, not consume).
   * 3. Compute the election Digest via `select Digest(...)` over the DB so the bytes
   *    are IDENTICAL to what `Election.InsertValid` re-computes at insert time.
   * 4. Produce a REAL secp256k1 signature over those digest bytes using the device
   *    private key (inside the engine — screen never signs, D-01).
   * 5. Insert `AdminSigning` with scope='mel' and the election Digest.
   * 6. Call `SigningEngine.sign()` → OfficerSignature → (threshold=1) → AdminSignature.
   * 7. Return the nonce so the screen can pass it to `createElection(payload, { signingNonce })`.
   *
   * 999.1 R-02: the AdminSigning insert no longer binds a hardcoded IsSignatureValid — the
   * schema's `SignatureValid(new.Digest, new.Signature, new.SignerKey)` UDF verifies the
   * stored `Signature` directly, and it IS a genuine secp256k1 signature over the correct
   * Digest (D-01). `OfficerSignature.SignatureValid` verifies the same real crypto downstream.
   *
   * @param electionFields - The core election fields (id, authorityId, title, date,
   *   revisionDeadline, ballotDeadline, type) — must match exactly what the builder
   *   payload will carry so the Digests align.
   * @param sign - App-layer signing callback: receives the canonical digest bytes
   *   (computed via SQL Digest()) and returns a Signature `{ signerUserId, signerKey,
   *   signature }`. The private key stays app-side (D-01); the callback MUST use
   *   @noble/curves v2 defaults (prehash:true — WR-10). signerUserId/signerKey arrive
   *   inside the returned Signature (D-04).
   * @returns The signing nonce to pass to `createElection(payload, { signingNonce })`.
   */
  async seedElectionSigning (
    electionFields: Pick<ElectionCoreInit, 'id' | 'authorityId' | 'title' | 'date' | 'revisionDeadline' | 'ballotDeadline' | 'type'>,
    sign: (digest: Uint8Array) => Promise<Signature>
  ): Promise<string> {
    this.requireCtx('seedElectionSigning')
    const ctx = this.ctx!
    const { id, authorityId, title, date, revisionDeadline, ballotDeadline, type } = electionFields

    // 1. Resolve CurrentAdmin.EffectiveAt for the authority
    const adminRow = await ctx.db
      .prepare('select EffectiveAt from CurrentAdmin where AuthorityId = :authorityId')
      .get({ authorityId })
    if (!adminRow) {
      throw new Error(`seedElectionSigning: CurrentAdmin not found for authorityId=${authorityId}`)
    }
    const adminEffectiveAt = adminRow.EffectiveAt as string | number

    // 2. Peek the Tid that createElection() will use (peek — do NOT consume)
    const tid = await peekNextElectionTid(ctx.db)
    // 3–4. The election Digest (electionSigningDigest) and the sign callback.
    const digestBytes = await this.electionSigningDigest(electionFields, tid)
    const signature = await sign(digestBytes)
    // The AdminSigning insert below binds the same canonical forms the digest used.
    const dateCanon = toCanonicalDatetime(date)
    const revDeadlineCanon = toCanonicalDatetime(revisionDeadline)
    const ballotDeadlineCanon = toCanonicalDatetime(ballotDeadline)


    // 5. Generate nonce and insert AdminSigning with the election-specific Digest.
    //    999.1 R-02: AdminSigning.SignatureValid now verifies `signature` (a genuine
    //    secp256k1 signature) via the in-schema UDF; OfficerSignature.SignatureValid verifies
    //    the same real crypto downstream.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nonce: string = (globalThis as any).crypto.randomUUID()
    const now = nowCanonicalDatetime()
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
        'mel',
        Digest(:tid, :id, :authorityId, :title, :date, :revisionDeadline, :ballotDeadline, :type),
        :userId,
        :signerKey,
        :signature
      )`,
      {
        nonce,
        authorityId,
        adminEffectiveAt,
        tid: tid,
        id,
        title,
        date: dateCanon,
        revisionDeadline: revDeadlineCanon,
        ballotDeadline: ballotDeadlineCanon,
        type,
        userId: signature.signerUserId,
        signerKey: signature.signerKey,
        signature: signature.signature,
        now,
        isSignerKeyValid,
      }
    )

    // 6. Drive OfficerSignature + AdminSignature via SigningEngine (threshold=1 → AdminSignature).
    await new SigningEngine(ctx).sign(nonce, signature)

    // 7. Return the nonce for the screen to pass to createElection(payload, { signingNonce }).
    return nonce
  }

  // ---------- revision-signing seam (D-01 / Phase 16 Plan 07) ----------

  /**
   * Seed a SECOND AdminSigning row (scope='mel') whose Digest covers the
   * `ElectionRevision` row that `createElection` will insert (Revision = 0).
   *
   * This is a COMPANION to `seedElectionSigning` — the Election-row signing
   * path is UNCHANGED. The revision Digest field order mirrors the schema's
   * `ElectionRevision.MutationValid` CHECK:
   *   Digest(context.Tid, new.ElectionId, new.Revision, new.RevisionTimestamp,
   *          new.Tags, new.Instructions, new.Timeline, new.KeyholderThreshold)
   *
   * Byte-alignment contract (T-16-21 mitigation):
   *   - `tid`          binds as INTEGER (JS number) — same 16-06 fix as seedElectionSigning.
   *   - `revision`     binds as INTEGER literal 0 (RevisionStart constraint).
   *   - `revTimestamp` binds as `toCanonicalDatetime(revision.revisionTimestamp)` — the
   *     CALLER supplies a PAST timestamp (< context.now AND < Election.RevisionDeadline).
   *     Do NOT generate a fresh Date.now() here; it must equal what createElection binds.
   *   - `tags`         binds as `JSON.stringify(revision.tags)` — byte-identical to
   *     what the ElectionRevision INSERT binds in Task 2.
   *   - `timeline`     binds as `JSON.stringify(revision.timeline)` — same byte-identity.
   *
   * The `revTid` used here is `(await peekNextElectionTid(db)) + 1` because
   * `createElection` reserves the T/T+1 pair via `allocateTid(db, 'elections', 2)`
   * — the Election row consumes T, the revision row consumes T + 1 (D-03).
   * Callers MUST call seedElectionSigning (which peeks at `peekNextElectionTid(db)`)
   * BEFORE calling this method so the +1 offset is stable.
   *
   * @returns A DISTINCT nonce (different from the election-row nonce) for the caller
   *   to pass to `createElection(payload, { signingNonce, revisionSigningNonce })`.
   */
  async seedElectionRevisionSigning (
    electionId: string,
    authorityId: string,
    revision: {
      revision: number
      revisionTimestamp: number
      tags: string[]
      instructions: string
      timeline: Record<string, number>
      keyholderThreshold: number
    },
    tid: number,
    sign: (digest: Uint8Array) => Promise<Signature>
  ): Promise<string> {
    this.requireCtx('seedElectionRevisionSigning')
    const ctx = this.ctx!

    // 39-02 D-04 (A1, deliberate — NOT a silent omission): the digest computed
    // below intentionally does NOT include the revision's keyholder invitees
    // (ElectionRevision.Keyholders, Gap 1). Create-time keyholder names are
    // pending invitees, not yet-signed keyholder commitments — the signed
    // binding is the separate inviteKeyholder -> Keyholder flow. Adding
    // keyholders to this signed digest would ripple into the schema's
    // MutationValid Digest tuple (votetorrent.qsql ElectionRevision) and
    // every existing revision-signing test; out of scope for this fix.
    // KEY-P2P-01 (future work) is the tracked follow-up for a signed
    // keyholder-invite flow.
    //
    // 1. Resolve CurrentAdmin.EffectiveAt for the authority (same as seedElectionSigning).
    const adminRow = await ctx.db
      .prepare('select EffectiveAt from CurrentAdmin where AuthorityId = :authorityId')
      .get({ authorityId })
    if (!adminRow) {
      throw new Error(`seedElectionRevisionSigning: CurrentAdmin not found for authorityId=${authorityId}`)
    }
    const adminEffectiveAt = adminRow.EffectiveAt as string | number

    // 2–4. The revision Digest (electionRevisionSigningDigest) and the sign callback.
    const digestBytes = await this.electionRevisionSigningDigest(electionId, revision, tid)
    const signature = await sign(digestBytes)
    // The AdminSigning insert below binds the same serialized forms the digest used.
    const tags = JSON.stringify(revision.tags)
    const timeline = JSON.stringify(revision.timeline)
    const revTimestamp = toCanonicalDatetime(revision.revisionTimestamp)

    // 5. Generate a FRESH nonce (DISTINCT from the election-row nonce).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nonce: string = (globalThis as any).crypto.randomUUID()
    const now = nowCanonicalDatetime()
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
        'mel',
        Digest(:tid, :electionId, :revision, :revTimestamp, :tags, :instructions, :timeline, :keyholderThreshold),
        :userId,
        :signerKey,
        :signature
      )`,
      {
        nonce,
        authorityId,
        adminEffectiveAt,
        tid: tid,
        electionId,
        revision: 0,
        revTimestamp,
        tags,
        instructions: revision.instructions,
        timeline,
        keyholderThreshold: revision.keyholderThreshold,
        userId: signature.signerUserId,
        signerKey: signature.signerKey,
        signature: signature.signature,
        now,
        isSignerKeyValid,
      }
    )

    // 6. Drive OfficerSignature + AdminSignature via SigningEngine (threshold=1 → AdminSignature).
    await new SigningEngine(ctx).sign(nonce, signature)

    // 7. Return the nonce for the caller to pass as revisionSigningNonce.
    return nonce
  }

  /**
   * DEBUG-ONLY seed: inserts ≥1 pending signature Task (AdminSignatureTaskExtension)
   * and ≥1 pending release-key Task (ReleaseKeyTaskExtension) for `userId`, using
   * real Authority, Admin, and Election data already present in the DB.
   *
   * This method is NOT on IElectionsEngine — it is a concrete-class-only debug helper.
   * Screens access it via `(engine as any).debugSeedPendingTasks(userId)` behind a
   * __DEV__ guard; it must NEVER ship in a release path.
   *
   * Idempotency: if pending tasks already exist for `userId` of the target type,
   * skip that seed (do not duplicate).
   *
   * Seeding strategy follows the established test-fixture pattern from signing.spec.ts:
   *   - For signature task: ProposedAdmin + AdminSigning + BEGIN Task + AdminSignatureTaskExtension COMMIT
   *     (explicit transaction so deferred ExtensionExists / TaskIdValid see sibling rows at COMMIT).
   *   - For release-key task: BEGIN Task + ReleaseKeyTaskExtension COMMIT (same pattern).
   *
   * @returns An object describing what was seeded (taskId or null if skipped).
   */
  async debugSeedPendingTasks (userId: string): Promise<{ signatureTaskId: string | null; releaseKeyTaskId: string | null }> {
    this.requireCtx('debugSeedPendingTasks')
    const ctx = this.ctx!

    // ----- Guard: skip signature seed if a PENDING 'admin' signature task already exists for this user -----
    // Idempotency is keyed on (UserId, Type='signature', SignatureType='admin', IsCompleted=0).
    // A completed task (IsCompleted=1) is treated as consumed — a fresh pending task is created.
    const existingSignatureTask = await ctx.db
      .prepare(`select Id from Task where UserId = :userId and Type = 'signature' and SignatureType = 'admin' and IsCompleted = 0 limit 1`)
      .get({ userId })

    let signatureTaskId: string | null = null

    if (!existingSignatureTask) {
      // 1. Find the first Authority and its CurrentAdmin.EffectiveAt + ThresholdPolicies.
      //    Read ThresholdPolicies from the Admin table (source of truth for the current admin)
      //    so the AdminSigning Digest matches exactly what AdminSignatureTaskExtension.MutationValid
      //    will recompute from ProposedAdmin.ThresholdPolicies.
      const authorityRow = await ctx.db
        .prepare(
          `select CA.AuthorityId, CA.EffectiveAt, A.ThresholdPolicies
             from CurrentAdmin CA
             join Admin A on A.AuthorityId = CA.AuthorityId and A.EffectiveAt = CA.EffectiveAt
             limit 1`
        )
        .get({})
      if (!authorityRow) {
        throw new Error('debugSeedPendingTasks: No CurrentAdmin found — create a network + authority first')
      }
      const authorityId = authorityRow.AuthorityId as string
      const adminEffectiveAt = authorityRow.EffectiveAt as string
      // Use the real ThresholdPolicies from Admin so the Digest in AdminSigning matches
      // the Digest recomputed by AdminSignatureTaskExtension.MutationValid via ProposedAdmin.
      const adminThresholdPolicies = (authorityRow.ThresholdPolicies as string | null) ?? '[]'

      // 2. Generate fresh IDs for every re-seed so new rows never collide with completed ones.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nonce: string = (globalThis as any).crypto.randomUUID()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      signatureTaskId = (globalThis as any).crypto.randomUUID()
      // 999.1 D-01: tid is used in the AdminSigning Digest and the Task/Extension
      // context.Tid — a re-seed helper, not createElection, but still routed through
      // the shared durable allocator ('elections' namespace) rather than the wall
      // clock, so a restart/clock-rollback cannot re-issue a value already consumed
      // by a real 'elections' allocation elsewhere in this process.
      const tid = await allocateTid(ctx.db, 'elections')
      const now = nowCanonicalDatetime()

      // Placeholder key/sig values — 999.1 R-02/R-04 (DEBT-11): this debug-only seed helper
      // never calls sign(), so AdminSigning.SignatureValid must take the explicit
      // IsPlaceholderSignature escape hatch rather than a real verifiable signature.
      const placeholderKey = '0'.repeat(66)
      const placeholderSig = '0'.repeat(128)

      // 3. Ensure a ProposedAdmin row exists for (AuthorityId, EffectiveAt).
      //    AdminSignatureTaskExtension.MutationValid and AdminEffectiveAtValid both require it.
      //    If it already exists (from a prior seed call), the silent-catch keeps the existing row.
      //    The Digest in step 4 is computed using adminThresholdPolicies read from Admin, NOT from
      //    ProposedAdmin — so the Digest is correct regardless of what ProposedAdmin.ThresholdPolicies
      //    contains (the values should match, but we don't rely on ProposedAdmin being fresh here).
      // 49-08 (D-21) exemption, D-11-style: this is the SAME debug-only seed helper
      // documented above (never calls sign() — placeholderKey/placeholderSig, no real
      // crypto). authority-engine.ts's proposeAdmin now computes a real, verified
      // IsUserValid for every production caller; this raw-SQL ProposedAdmin insert
      // stays hardcoded IsUserValid = true on purpose, exactly like its sibling
      // IsPlaceholderSignature = true a few lines below. Confirmed __DEV__-only via
      // its sole call site (SettingsScreen.tsx's debug seed button, gated by
      // `{__DEV__ && (...)}`) — never reachable from a release build. Do not "finish
      // the job" here; leave this bound to the placeholder.
      try {
        await ctx.db.exec(
          `insert into ProposedAdmin (AuthorityId, EffectiveAt, ThresholdPolicies)
           with context IsUserValid = true, Tid = :tid, now = :now,
                        UserId = :userId, UserKey = :signerKey, Signature = :signature
           values (:authorityId, :adminEffectiveAt, :thresholdPolicies)`,
          { authorityId, adminEffectiveAt, thresholdPolicies: adminThresholdPolicies, tid, now, userId, signerKey: placeholderKey, signature: placeholderSig }
        )
      } catch {
        // ProposedAdmin already exists for this (AuthorityId, EffectiveAt) PK — treat as idempotent.
      }

      // 4. Insert a fresh AdminSigning row with a NEW nonce.
      //    62-03 (D-33/D-34): the Digest now uses the SAME full-roster 'rad' PROPOSAL
      //    formula AdminSignatureTaskExtension.MutationValid (Trigger B) recomputes —
      //    Digest(AuthorityId, EffectiveAt, Officers, ThresholdPolicies), no Tid. The
      //    ThresholdPolicies and roster are RE-READ from ProposedAdmin/ProposedOfficer
      //    themselves (the exact source the schema CHECK reads), not assumed to match
      //    `adminThresholdPolicies` (the live Admin table's value) — the ProposedAdmin
      //    row may already have existed from a prior seed call.
      //    Do NOT call sign() here: AdminSigning must stay unsigned (no AdminSignature) so that
      //    MutationValid's "not exists AdminSignature for uncompleted task" gate passes.
      const proposedAdminRow = await ctx.db
        .prepare('select ThresholdPolicies from ProposedAdmin where AuthorityId = :authorityId and EffectiveAt = :adminEffectiveAt')
        .get({ authorityId, adminEffectiveAt })
      const proposedThresholdPolicies = (proposedAdminRow?.ThresholdPolicies as string | null) ?? adminThresholdPolicies
      const rosterJson = await readProposedRosterJson(ctx.db, authorityId, adminEffectiveAt)
      const digest = await computeRadProposalDigest(ctx.db, {
        authorityId,
        effectiveAt: adminEffectiveAt,
        officers: rosterJson,
        thresholdPolicies: proposedThresholdPolicies
      })
      await ctx.db.exec(
        `insert into AdminSigning (Nonce, AuthorityId, AdminEffectiveAt, Scope, Digest, UserId, SignerKey, Signature)
         with context now = :now, IsSignerKeyValid = true, IsPlaceholderSignature = true
         values (:nonce, :authorityId, :adminEffectiveAt, 'rad', :digest, :userId, :signerKey, :signature)`,
        { nonce, authorityId, adminEffectiveAt, digest, now, userId, signerKey: placeholderKey, signature: placeholderSig }
      )

      // 5. Insert Task + AdminSignatureTaskExtension in a single atomic transaction.
      //    Both inserts use separate db.exec calls within BEGIN/COMMIT so each statement's
      //    within-transaction state is visible to the next statement's inline checks.
      //    The deferred ExtensionExists (on Task) and TaskIdValid (on AdminSignatureTaskExtension)
      //    are both evaluated at COMMIT time when both rows are present.
      //    62-03: the extension insert now runs through the shared
      //    adminSignatureTaskExtensionInserter helper (same inserter fanOutSignatureTasks uses).
      const insertExtension = adminSignatureTaskExtensionInserter(ctx.db, authorityId, adminEffectiveAt, tid)
      await ctx.db.exec('BEGIN')
      try {
        await ctx.db.exec(
          `insert into Task (Id, UserId, Type, SignatureType, SigningNonce, IsCompleted)
           with context IsMutationValid = true, Tid = :tid
           values (:id, :userId, 'signature', 'admin', :nonce, 0)`,
          { id: signatureTaskId, userId, nonce, tid }
        )
        await insertExtension(signatureTaskId as string, userId)
        await ctx.db.exec('COMMIT')
      } catch (err) {
        await ctx.db.exec('ROLLBACK')
        throw err
      }
    }

    // ----- Guard: skip release-key seed if a PENDING release-key task already exists for this user -----
    // Idempotency is keyed on (UserId, Type='release-key', IsCompleted=0).
    // A completed task (IsCompleted=1) is treated as consumed — a fresh pending task is created.
    const existingReleaseKeyTask = await ctx.db
      .prepare(`select Id from Task where UserId = :userId and Type = 'release-key' and IsCompleted = 0 limit 1`)
      .get({ userId })

    let releaseKeyTaskId: string | null = null

    if (!existingReleaseKeyTask) {
      // 6. Find an Election that has an ElectionRevision row (revision 0) so
      //    ReleaseKeyTaskExtension.ElectionRevisionValid can be satisfied.
      //    Prefer elections with a future RevisionDeadline for UAT-8 countdown.
      const electionRow = await ctx.db
        .prepare(
          `select E.Id, ER.Revision
             from Election E join ElectionRevision ER on ER.ElectionId = E.Id and ER.Revision = 0
             order by E.RevisionDeadline desc
             limit 1`
        )
        .get({})
      if (!electionRow) {
        throw new Error(
          'debugSeedPendingTasks: No Election with ElectionRevision found — ' +
          'create an election via the Elections flow first (the creation pipeline inserts revision 0)'
        )
      }
      const electionId = electionRow.Id as string
      const electionRevision = electionRow.Revision as number  // always 0

      // Generate fresh IDs — a new UUID Task id prevents PK collisions with the prior completed task.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      releaseKeyTaskId = (globalThis as any).crypto.randomUUID()
      // 999.1 D-01: same re-seed-helper rationale as the signature-task tid above —
      // route through the shared allocator instead of the wall clock.
      const rkTid = await allocateTid(ctx.db, 'elections')

      // 7. Insert Task + ReleaseKeyTaskExtension in one explicit transaction.
      await ctx.db.exec('BEGIN')
      try {
        await ctx.db.exec(
          `insert into Task (Id, UserId, Type, IsCompleted)
           with context IsMutationValid = true, Tid = :tid
           values (:id, :userId, 'release-key', 0)`,
          { id: releaseKeyTaskId, userId, tid: rkTid }
        )
        await ctx.db.exec(
          `insert into ReleaseKeyTaskExtension (TaskId, ElectionId, ElectionRevision)
           with context Tid = :tid
           values (:taskId, :electionId, :electionRevision)`,
          { taskId: releaseKeyTaskId, electionId, electionRevision, tid: rkTid }
        )
        await ctx.db.exec('COMMIT')
      } catch (err) {
        await ctx.db.exec('ROLLBACK')
        throw err
      }
    }

    return { signatureTaskId, releaseKeyTaskId }
  }

  // ---------- builder factories ----------

  buildCreateElection (): IElectionsCreateElectionBuilder {
    return new ElectionsCreateElectionBuilder(this)
  }

  buildAdjustElection (): IElectionsAdjustElectionBuilder {
    return new ElectionsAdjustElectionBuilder(this)
  }

  // ---------- helpers ----------

  private requireCtx (method: string): void {
    if (!this.ctx) {
      throw new Error(
				`ElectionsEngine.${method}: no EngineContext bound — construct with (ctx) for DB-backed methods`
      )
    }
  }

  private rethrow (err: unknown, method: string): never {
    return rethrowHelper(err, 'ElectionsEngine', method)
  }
}
