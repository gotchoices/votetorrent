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
import { answerOfficerInvite, cancelOfficerInvite, sendOfficerInvite, type AnswerOfficerInviteParams, type SendOfficerInviteParams } from '../../src/authority/invite-send.js'
import { parseInviteShare } from '../../src/authority/invite-share.js'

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

describe('officer owner grants travel in the invitation share', () => {
  const priv = '11'.repeat(32)
  const grant = 'sereus-owner-grant:1.abc'
  const invite = { invitePrivate: priv, inviteKey: undefined, inviteSignature: 's', expiration: '2999-01-01T00:00:00', type: 'of', name: 'B', title: 'T' }
  const engine = (log: string[]) => ({
    createOfficerInvite: () => invite,
    saveInviteWithSigning: async () => { log.push('save') },
  }) as unknown as SendOfficerInviteParams['authorityEngine']
  const owner = (log: string[], over: Record<string, unknown> = {}) => ({
    getIdentityOwnerKey: () => ({ publicKeyB64: 'ME', privateKeyB64: 'x' }),
    getControlDatabase: () => ({ getOwnerKeys: async () => new Set(['ME']) }),
    getSeedBootstrapService: () => ({ canAuthorize: () => true }),
    createOwnerGrant: async () => { log.push('mint'); return { encoded: grant, reach: 'anywhere' } },
    ...over,
  }) as unknown as NonNullable<SendOfficerInviteParams['ownerGrantNode']>
  const sign = (async () => ({})) as unknown as SendOfficerInviteParams['sign']
  const init = (scopes: string[]) => ({ name: 'B', title: 'T', scopes }) as unknown as SendOfficerInviteParams['init']
  const invitations = (log: string[]) => ({
    resolveInviteSlot: async () => ({ status: 'live', cid: 'slot' }),
    getOfficerInvite: async () => ({ invite: { name: 'B' } }),
    respondToInvite: async (_c: string, yes: boolean) => { log.push(`respond:${yes}`) },
  }) as unknown as AnswerOfficerInviteParams['invitations']
  const provisioning = async () => ({ userId: 'u', name: 'B', signingKey: { key: 'k', type: 'P', expiration: 1 } }) as never

  it('is minted after the invite is saved and read back from the share; without a node the share is unchanged', async () => {
    const log: string[] = []
    const sent = await sendOfficerInvite({ authorityEngine: engine(log), init: init(['vrg']), sign, ownerGrantNode: owner(log) })
    expect(log).to.deep.equal(['save', 'mint'])
    expect(sent.ownerGrant?.ok).to.equal(true)
    expect(parseInviteShare(sent.shareText)?.ownerGrant).to.equal(grant)
    const plain = await sendOfficerInvite({ authorityEngine: engine([]), init: init(['vrg']), sign })
    expect(plain).to.have.all.keys('shareText')
    expect(plain.shareText).to.not.contain('ownerGrant')
  })

  it('refuses a scope set without vrg, and a device that is not an owner, before the invite is saved', async () => {
    const log: string[] = []
    const e1 = await sendOfficerInvite({ authorityEngine: engine(log), init: init(['rad']), sign, ownerGrantNode: owner(log) }).catch((e: unknown) => e)
    expect((e1 as { code?: string }).code).to.equal('grant-needs-vrg')
    const other = owner(log, { getControlDatabase: () => ({ getOwnerKeys: async () => new Set(['SOMEONE']) }) })
    expect(await sendOfficerInvite({ authorityEngine: engine(log), init: init(['vrg']), sign, ownerGrantNode: other }).catch((e: unknown) => e)).to.be.instanceOf(Error)
    expect(log).to.deep.equal([])
  })

  it('a failed mint still returns the saved invitation', async () => {
    const sent = await sendOfficerInvite({ authorityEngine: engine([]), init: init(['vrg']), sign, ownerGrantNode: owner([], { createOwnerGrant: async () => { throw new Error('no address') } }) })
    expect(sent.ownerGrant?.ok).to.equal(false)
    expect(parseInviteShare(sent.shareText)?.invitePrivate).to.equal(priv)
  })

  it('is redeemed after the accept, never on a decline, and a refusal leaves the accept standing', async () => {
    const shareText = JSON.stringify({ invitePrivate: priv, type: 'of', ownerGrant: grant })
    const run = async (accept: boolean, fail = false) => {
      const log: string[] = []
      const node: OwnerGrantRedeemNode = {
        getIdentityOwnerSigner: () => ({}),
        redeemOwnerGrant: async () => { log.push('redeem'); if (fail) throw new Error('alone'); return { ownerKey: 'K', alreadyOwner: false } },
        wireOwnKeyIfOwner: async () => true,
      }
      const r = await answerOfficerInvite({ invitations: invitations(log), shareText, accept, provisioning, ownerGrant: { node, decode: (e) => e } })
      return { log, ok: r.ownerGrant?.ok }
    }
    expect(await run(true)).to.deep.equal({ log: ['respond:true', 'redeem'], ok: true })
    expect(await run(true, true)).to.deep.equal({ log: ['respond:true', 'redeem'], ok: false })
    expect(await run(false)).to.deep.equal({ log: ['respond:false'], ok: undefined })
  })

  it('withdrawing the invitation withdraws its live, unused grants and counts the ones it could not', async () => {
    const gone: string[] = []
    const row = (key: string, label: string, live = true, usesRecorded = 0) => ({ grant: { key, label }, live, usesRecorded })
    const node = {
      listOwnerGrants: async () => [row('a', 'B'), row('stuck', 'B'), row('used', 'B', true, 1), row('dead', 'B', false), row('other', 'C')],
      withdrawOwnerGrant: async (k: string) => { if (k === 'stuck') throw new Error('not an owner'); gone.push(k); return true },
    }
    const cancel = async () => { gone.push('cancel') }
    const r = await cancelOfficerInvite({ authorityEngine: { cancelInvite: cancel }, invitations: invitations([]), slotCid: 'slot', node })
    expect(gone).to.deep.equal(['cancel', 'a'])
    expect(r).to.deep.equal({ name: 'B', grantsWithdrawn: 1, grantsLeft: 1 })
  })
})
