// officer-owner-grant.spec.ts — officer cohorts: a 'vrg' officer invitation carries a single-use cadre
// owner grant that lives no longer than the invitation, and redeeming it wires the invitee's owner key.
import { expect } from 'chai'
import {
  OFFICER_OWNER_GRANT_MAX_MS,
  OfficerOwnerGrantError,
  mintOfficerOwnerGrant,
  officerOwnerGrantLifetimeMs,
  redeemOfficerOwnerGrant,
  type OwnerGrantMintNode,
  type OwnerGrantRedeemNode,
} from '../../src/authority/cadre-owners.js'

const NOW = Date.parse('2026-12-20T00:00:00Z')

describe('officer owner grants (officer cohorts)', () => {
  it('lives until the invitation expires, at most seven days, and reads a zone-less expiration as UTC', () => {
    expect(officerOwnerGrantLifetimeMs('2026-12-20T01:00:00Z', NOW)).to.equal(3_600_000)
    expect(officerOwnerGrantLifetimeMs('2026-12-20T01:00:00', NOW)).to.equal(3_600_000)
    expect(officerOwnerGrantLifetimeMs('2027-02-01T00:00:00Z', NOW)).to.equal(OFFICER_OWNER_GRANT_MAX_MS)
  })

  it('refuses an expired or unreadable invitation expiration before any mint', async () => {
    let minted = 0
    const node: OwnerGrantMintNode = { createOwnerGrant: async () => { minted++; return { encoded: 'g', reach: 'anywhere' } } }
    for (const [exp, reason] of [['2026-12-19T23:59:59Z', 'invite-expired'], ['not a date', 'invite-expiration-invalid']] as const) {
      const err = await mintOfficerOwnerGrant(node, { label: 'B', inviteExpiration: exp, nowMs: NOW }).catch((e: unknown) => e)
      expect(err).to.be.instanceOf(OfficerOwnerGrantError)
      expect((err as OfficerOwnerGrantError).reason).to.equal(reason)
    }
    expect(minted).to.equal(0)
  })

  it('mints ONE use with the lifetime and the trimmed label', async () => {
    const seen: unknown[] = []
    const node: OwnerGrantMintNode = { createOwnerGrant: async (o) => { seen.push(o); return { encoded: 'sereus-owner-grant:1.x', reach: 'anywhere' } } }
    const r = await mintOfficerOwnerGrant(node, { label: '  Officer B  ', inviteExpiration: '2026-12-21T00:00:00Z', nowMs: NOW })
    expect(seen).to.deep.equal([{ uses: 1, expiresInMs: 86_400_000, label: 'Officer B' }])
    expect(r).to.deep.equal({ encoded: 'sereus-owner-grant:1.x', reach: 'anywhere', expiresInMs: 86_400_000 })
  })

  it('redeems with the identity owner signer, then wires that same signer', async () => {
    const calls: string[] = []
    const signer = { tag: 'identity' }
    const node: OwnerGrantRedeemNode = {
      getIdentityOwnerSigner: () => signer,
      redeemOwnerGrant: async (bundle, s) => { calls.push(`redeem:${String((bundle as { v: string }).v)}:${s === signer}`); return { ownerKey: 'K', alreadyOwner: false } },
      wireOwnKeyIfOwner: async (s) => { calls.push(`wire:${s === signer}`); return true },
    }
    const r = await redeemOfficerOwnerGrant(node, '  enc  ', (e) => ({ v: e }))
    expect(calls).to.deep.equal(['redeem:enc:true', 'wire:true'])
    expect(r).to.deep.equal({ ownerKey: 'K', alreadyOwner: false, wired: true })
  })

  it('a grant the decoder refuses is never redeemed', async () => {
    let redeemed = false
    const node: OwnerGrantRedeemNode = {
      getIdentityOwnerSigner: () => ({}),
      redeemOwnerGrant: async () => { redeemed = true; return { ownerKey: 'K', alreadyOwner: false } },
      wireOwnKeyIfOwner: async () => true,
    }
    const err = await redeemOfficerOwnerGrant(node, 'sereus-invite:1.x', () => { throw new Error('not a grant') }).catch((e: unknown) => e)
    expect(err).to.be.instanceOf(Error)
    expect(redeemed).to.equal(false)
  })
})
