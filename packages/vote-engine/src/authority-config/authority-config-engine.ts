import type {
  AuthorityPeer,
  IAuthorityConfigEngine,
  PollingDevice,
  Signature
} from '@votetorrent/vote-core'
import type { EngineContext } from '../types.js'
import type { SqlValue } from '@quereus/quereus'
import { seedSignedMutation } from '../signing/signed-mutation.js'
import { resolveSign as resolveSignHelper, requireCtx as requireCtxHelper, rethrow as rethrowHelper } from '../signing/ceremony-helpers.js'
import { allocateTid } from '../database/tid-allocator.js'
import { createBatchedSigner } from '../signing/signature-batch.js'
import { digestToBytes } from '../utils.js'

type SignatureOrCallback = Signature | ((digest: Uint8Array) => Promise<Signature>)

// Phase 999.1 D-01/D-02 — Tids for AuthorityConfigEngine mutations are
// allocated through the shared durable, peer-safe allocator
// (`tid-allocator.ts`, namespace 'authority-config') instead of a
// process-local `Date.now()`-seeded counter (the former 42-05 WR-16/WR-25
// heuristic — see elections-engine.ts for the full write-up it replaces).

/**
 * AuthorityConfigEngine — Phase 42-05 (D-01) implementation.
 *
 * AuthorityId-keyed direct-CRUD engine (no builder — per D-02, config
 * mutations are direct async methods) for two authority-config tables:
 *
 *  - `AuthorityPeer` (network-peer roster) — gated by the `'cap'`
 *    (Configure Authority Peers) AdminSigning scope.
 *  - `PollingDevice` (shared-tablet uniqueness-waiver whitelist, D-06) —
 *    gated by the `'vrg'` (Validate Registrations) AdminSigning scope,
 *    NOT `'cap'`.
 *
 * Every mutation runs the shared `seedSignedMutation` ceremony exactly once
 * per row, then performs the actual insert/delete
 * `with context SigningNonce = :nonce, Tid = ${tid}`. The schema's own
 * `InsertValid`/`DeleteValid` CHECK independently re-derives
 * `Digest(context.Tid, ...)` and compares against `AdminSigning.Digest` —
 * the app-computed digest is never trusted alone (T-42-05-01).
 */

/** Schema version 5: the digest an AuthorityPeerKey insert is signed over (its InsertValid recomputes it). */
const PEER_KEY_DIGEST = "select Digest(:tid, 'AuthorityPeerKey', :authorityId, :peerId, :signingKey) as d"

export class AuthorityConfigEngine implements IAuthorityConfigEngine {
  constructor (private readonly ctx?: EngineContext) {}

  async addAuthorityPeer (
    authorityId: string,
    peerId: string,
    signatureOrCallback: SignatureOrCallback
  ): Promise<void> {
    this.requireCtx('addAuthorityPeer')
    const ctx = this.ctx!
    const tid = await allocateTid(ctx.db, 'authority-config')
    try {
      const nonce = await seedSignedMutation(
        ctx,
        authorityId,
        'cap',
        tid,
        'select Digest(:tid, :authorityId, :peerId) as d',
        { tid, authorityId, peerId },
        this.resolveSign(signatureOrCallback)
      )
      await ctx.db.exec(
        `insert into AuthorityPeer (AuthorityId, PeerId)
         with context SigningNonce = :nonce, Tid = ${tid}
         values (:authorityId, :peerId)`,
        { authorityId, peerId, nonce }
      )
    } catch (err) {
      this.rethrow(err, 'addAuthorityPeer')
    }
  }

  async removeAuthorityPeer (
    authorityId: string,
    peerId: string,
    signatureOrCallback: SignatureOrCallback
  ): Promise<void> {
    this.requireCtx('removeAuthorityPeer')
    const ctx = this.ctx!
    try {
      // Schema version 5: a recorded signing key goes with the phone, in the same batch (one prompt).
      const hasKey = await this.peerKeyOf(authorityId, peerId) !== undefined
      const tid = await allocateTid(ctx.db, 'authority-config', hasKey ? 2 : 1)
      const peerExpr = `select Digest(:tid, :authorityId, :peerId, 'delete') as d`
      const keyExpr = `select Digest(:tid, 'AuthorityPeerKey', :authorityId, :peerId, 'delete') as d`
      const keyTid = tid + 1
      const sign = this.resolveSign(signatureOrCallback)
      const batch = hasKey
        ? createBatchedSigner([
          await this.digestOf(peerExpr, { tid, authorityId, peerId }),
          await this.digestOf(keyExpr, { tid: keyTid, authorityId, peerId })
        ], sign)
        : sign
      if (hasKey) {
        const keyNonce = await seedSignedMutation(ctx, authorityId, 'cap', keyTid, keyExpr, { tid: keyTid, authorityId, peerId }, batch)
        await ctx.db.exec(
          `delete from AuthorityPeerKey
           with context SigningNonce = :nonce, Tid = ${keyTid}
           where AuthorityId = :authorityId and PeerId = :peerId`,
          { authorityId, peerId, nonce: keyNonce }
        )
      }
      const nonce = await seedSignedMutation(ctx, authorityId, 'cap', tid, peerExpr, { tid, authorityId, peerId }, batch)
      await ctx.db.exec(
        `delete from AuthorityPeer
         with context SigningNonce = :nonce, Tid = ${tid}
         where AuthorityId = :authorityId and PeerId = :peerId`,
        { authorityId, peerId, nonce }
      )
    } catch (err) {
      this.rethrow(err, 'removeAuthorityPeer')
    }
  }

  async addAuthorityPeerWithKey (
    authorityId: string,
    peerId: string,
    signingKey: string,
    signatureOrCallback: SignatureOrCallback
  ): Promise<void> {
    this.requireCtx('addAuthorityPeerWithKey')
    const ctx = this.ctx!
    try {
      const tid = await allocateTid(ctx.db, 'authority-config', 2)
      const keyTid = tid + 1
      const peerExpr = 'select Digest(:tid, :authorityId, :peerId) as d'
      const sign = createBatchedSigner([
        await this.digestOf(peerExpr, { tid, authorityId, peerId }),
        await this.digestOf(PEER_KEY_DIGEST, { tid: keyTid, authorityId, peerId, signingKey })
      ], this.resolveSign(signatureOrCallback))
      const nonce = await seedSignedMutation(ctx, authorityId, 'cap', tid, peerExpr, { tid, authorityId, peerId }, sign)
      await ctx.db.exec(
        `insert into AuthorityPeer (AuthorityId, PeerId)
         with context SigningNonce = :nonce, Tid = ${tid}
         values (:authorityId, :peerId)`,
        { authorityId, peerId, nonce }
      )
      await this.insertPeerKey(authorityId, peerId, signingKey, keyTid, sign)
    } catch (err) {
      this.rethrow(err, 'addAuthorityPeerWithKey')
    }
  }

  async setAuthorityPeerKey (
    authorityId: string,
    peerId: string,
    signingKey: string,
    signatureOrCallback: SignatureOrCallback
  ): Promise<void> {
    this.requireCtx('setAuthorityPeerKey')
    const ctx = this.ctx!
    try {
      const current = await this.peerKeyOf(authorityId, peerId)
      if (current === signingKey) return
      const tid = await allocateTid(ctx.db, 'authority-config', current !== undefined ? 2 : 1)
      const keyExprDelete = `select Digest(:tid, 'AuthorityPeerKey', :authorityId, :peerId, 'delete') as d`
      const insertTid = current !== undefined ? tid + 1 : tid
      const digests = [await this.digestOf(PEER_KEY_DIGEST, { tid: insertTid, authorityId, peerId, signingKey })]
      if (current !== undefined) digests.unshift(await this.digestOf(keyExprDelete, { tid, authorityId, peerId }))
      const sign = this.resolveSign(signatureOrCallback)
      const batch = digests.length > 1 ? createBatchedSigner(digests, sign) : sign
      if (current !== undefined) {
        const nonce = await seedSignedMutation(ctx, authorityId, 'cap', tid, keyExprDelete, { tid, authorityId, peerId }, batch)
        await ctx.db.exec(
          `delete from AuthorityPeerKey
           with context SigningNonce = :nonce, Tid = ${tid}
           where AuthorityId = :authorityId and PeerId = :peerId`,
          { authorityId, peerId, nonce }
        )
      }
      await this.insertPeerKey(authorityId, peerId, signingKey, insertTid, batch)
    } catch (err) {
      this.rethrow(err, 'setAuthorityPeerKey')
    }
  }

  async getAuthorityPeerKeys (authorityId: string): Promise<Array<{ peerId: string, signingKey: string }>> {
    if (!this.ctx) return []
    const out: Array<{ peerId: string, signingKey: string }> = []
    for await (const row of this.ctx.db.eval('select PeerId, SigningKey from AuthorityPeerKey where AuthorityId = :authorityId order by PeerId', { authorityId })) {
      out.push({ peerId: String(row.PeerId), signingKey: String(row.SigningKey) })
    }
    return out
  }

  async getPeerSigningActivity (authorityId: string): Promise<Array<{ peerId: string, signedCount: number, lastSignedAt: string }>> {
    if (!this.ctx) return []
    const out: Array<{ peerId: string, signedCount: number, lastSignedAt: string }> = []
    for await (const row of this.ctx.db.eval(
      'select PeerId, count(*) as n, max(SignedAt) as last from PeerSigning where AuthorityId = :authorityId group by PeerId order by PeerId',
      { authorityId }
    )) {
      out.push({ peerId: String(row.PeerId), signedCount: Number(row.n), lastSignedAt: String(row.last) })
    }
    return out
  }

  private async insertPeerKey (authorityId: string, peerId: string, signingKey: string, tid: number, sign: (digest: Uint8Array) => Promise<Signature>): Promise<void> {
    const ctx = this.ctx!
    const nonce = await seedSignedMutation(ctx, authorityId, 'cap', tid, PEER_KEY_DIGEST, { tid, authorityId, peerId, signingKey }, sign)
    await ctx.db.exec(
      `insert into AuthorityPeerKey (AuthorityId, PeerId, SigningKey)
       with context SigningNonce = :nonce, Tid = ${tid}
       values (:authorityId, :peerId, :signingKey)`,
      { authorityId, peerId, signingKey, nonce }
    )
  }

  private async peerKeyOf (authorityId: string, peerId: string): Promise<string | undefined> {
    const row = await this.ctx!.db.prepare('select SigningKey from AuthorityPeerKey where AuthorityId = :authorityId and PeerId = :peerId').get({ authorityId, peerId })
    return row?.SigningKey == null ? undefined : String(row.SigningKey)
  }

  private async digestOf (expr: string, params: Record<string, unknown>): Promise<Uint8Array> {
    const row = await this.ctx!.db.prepare(expr).get(params as Record<string, SqlValue>)
    if (!row || row.d == null) throw new Error('AuthorityConfigEngine: Digest() returned null')
    return digestToBytes(row.d)
  }

  async getAuthorityPeers (authorityId: string): Promise<AuthorityPeer[]> {
    if (!this.ctx) return []
    const out: AuthorityPeer[] = []
    try {
      for await (const row of this.ctx.db.eval(
        'select AuthorityId, PeerId from AuthorityPeer where AuthorityId = :authorityId',
        { authorityId }
      )) {
        out.push({
          authorityId: row.AuthorityId as string,
          peerId: row.PeerId as string
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getAuthorityPeers')
    }
  }

  async addPollingDevice (
    authorityId: string,
    deviceHash: string,
    label: string | undefined,
    signatureOrCallback: SignatureOrCallback
  ): Promise<void> {
    this.requireCtx('addPollingDevice')
    const ctx = this.ctx!
    const tid = await allocateTid(ctx.db, 'authority-config')
    try {
      const nonce = await seedSignedMutation(
        ctx,
        authorityId,
        'vrg',
        tid,
        'select Digest(:tid, :authorityId, :deviceHash, :label) as d',
        { tid, authorityId, deviceHash, label: label ?? null },
        this.resolveSign(signatureOrCallback)
      )
      await ctx.db.exec(
        `insert into PollingDevice (AuthorityId, DeviceHash, Label)
         with context SigningNonce = :nonce, Tid = ${tid}
         values (:authorityId, :deviceHash, :label)`,
        { authorityId, deviceHash, label: label ?? null, nonce }
      )
    } catch (err) {
      this.rethrow(err, 'addPollingDevice')
    }
  }

  async removePollingDevice (
    authorityId: string,
    deviceHash: string,
    signatureOrCallback: SignatureOrCallback
  ): Promise<void> {
    this.requireCtx('removePollingDevice')
    const ctx = this.ctx!
    const tid = await allocateTid(ctx.db, 'authority-config')
    try {
      const nonce = await seedSignedMutation(
        ctx,
        authorityId,
        'vrg',
        tid,
        `select Digest(:tid, :authorityId, :deviceHash, 'delete') as d`,
        { tid, authorityId, deviceHash },
        this.resolveSign(signatureOrCallback)
      )
      await ctx.db.exec(
        `delete from PollingDevice
         with context SigningNonce = :nonce, Tid = ${tid}
         where AuthorityId = :authorityId and DeviceHash = :deviceHash`,
        { authorityId, deviceHash, nonce }
      )
    } catch (err) {
      this.rethrow(err, 'removePollingDevice')
    }
  }

  async getPollingDevices (authorityId: string): Promise<PollingDevice[]> {
    if (!this.ctx) return []
    const out: PollingDevice[] = []
    try {
      for await (const row of this.ctx.db.eval(
        'select AuthorityId, DeviceHash, Label from PollingDevice where AuthorityId = :authorityId',
        { authorityId }
      )) {
        out.push({
          authorityId: row.AuthorityId as string,
          deviceHash: row.DeviceHash as string,
          label: (row.Label as string | null) ?? undefined
        })
      }
      return out
    } catch (err) {
      this.rethrow(err, 'getPollingDevices')
    }
  }

  // ---------- helpers ----------

  /**
   * D-01/D-19: normalize the incoming `Signature | callback` param to a sign
   * callback for `seedSignedMutation` — the engine never holds a private key.
   * A caller-supplied completed `Signature` (test-fixture path) is wrapped in
   * a callback that just returns it; a callback param passes through as-is.
   */
  private resolveSign (signatureOrCallback: SignatureOrCallback): (digest: Uint8Array) => Promise<Signature> {
    return resolveSignHelper(signatureOrCallback)
  }

  private requireCtx (method: string): void {
    requireCtxHelper(this.ctx, 'AuthorityConfigEngine', method)
  }

  private rethrow (err: unknown, method: string): never {
    return rethrowHelper(err, 'AuthorityConfigEngine', method)
  }
}
