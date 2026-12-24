// dkg-pending-invites.spec.ts — which keyholder invitations hold key generation at
// blocked/pending-invites ("Waiting for other keyholders to join").
//
// 2026-12-07 (Redmi, rehearsal build): both keyholders of a 2-of-2 election read "Accepted", yet key
// generation stayed at "Waiting for other keyholders to join". The gate counted EVERY unanswered,
// unexpired Type='k' slot, so an invitation nobody will ever answer held key generation until it
// expired (up to 7 days): a second copy sent to someone already seated, a cancelled invitation, or a
// slot written just before the officer's fingerprint prompt was cancelled (its share never left the
// officer's phone). Only an invitation that can still add a keyholder may hold it.

import { expect } from 'chai'
import type { KeyholderInvite } from '@votetorrent/vote-core'
import { allocateTid } from '../src/database/tid-allocator.js'
import { nowCanonicalDatetime } from '../src/utils.js'
import { seedDkgElection } from './fixtures/dkg-keyholders.js'
import { mintInviteKeyPair } from './fixtures/invite-keys.js'
import { makeTestSignCallback } from './fixtures/test-context.js'

function keyholderInvite (name: string): KeyholderInvite {
  return {
    name,
    type: 'k',
    expiration: new Date(Date.now() + 3_600_000).toISOString(),
    inviteKey: mintInviteKeyPair().inviteKey,
    inviteSignature: ''
  }
}

describe('DKG pending-invites gate: only an invitation that can still add a keyholder holds key generation', function () {
  this.timeout(120000)

  it('an unanswered invitation for a new keyholder still holds it (unchanged)', async () => {
    const { auth, electionEngine, electionId, participants } = await seedDkgElection({ keyholders: ['A', 'B'], threshold: 2 })
    await electionEngine.inviteKeyholder(keyholderInvite('Cee'), electionId, makeTestSignCallback(auth.user))

    const status = await participants[0]!.engine.getDkgStatus(electionId)
    expect(status.phase).to.equal('blocked')
    expect(status.blockedReason).to.equal('pending-invites')
  })

  it('a second, unanswered copy sent to a keyholder already seated on this revision does not', async () => {
    const { auth, electionEngine, electionId, participants } = await seedDkgElection({ keyholders: ['A', 'B'], threshold: 2 })
    await electionEngine.inviteKeyholder(keyholderInvite('B'), electionId, makeTestSignCallback(auth.user))
    // The name match is the keyholder-name key (trimmed, case-insensitive), as the election screen's is.
    await electionEngine.inviteKeyholder(keyholderInvite(' a '), electionId, makeTestSignCallback(auth.user))

    const status = await participants[0]!.engine.getDkgStatus(electionId)
    expect(status.blockedReason, 'a re-sent copy must not read as a keyholder still to come').to.equal(undefined)
    expect(status.phase).to.equal('not-started')
  })

  it('a cancelled invitation does not', async () => {
    const { auth, electionEngine, electionId, participants } = await seedDkgElection({ keyholders: ['A', 'B'], threshold: 2 })
    await electionEngine.inviteKeyholder(keyholderInvite('Cee'), electionId, makeTestSignCallback(auth.user))
    const slot = await auth.ctx.db.prepare("select Cid from InviteSlot where Type = 'k' and Name = 'Cee'").get()
    const tid = await allocateTid(auth.ctx.db, 'election')
    const now = nowCanonicalDatetime()
    await auth.ctx.db.exec(
      `insert into InviteCancellation (SlotCid, CancelledAt) with context Tid = ${tid}, now = :now values (:slotCid, :now)`,
      { slotCid: slot!.Cid as string, now }
    )

    const status = await participants[0]!.engine.getDkgStatus(electionId)
    expect(status.blockedReason).to.equal(undefined)
    expect(status.phase).to.equal('not-started')
  })

  it('a slot whose officer signature never happened (fingerprint cancelled) does not', async () => {
    const { electionEngine, electionId, participants, auth } = await seedDkgElection({ keyholders: ['A', 'B'], threshold: 2 })
    let refused: unknown
    try {
      await electionEngine.inviteKeyholder(keyholderInvite('Cee'), electionId, async () => {
        throw Object.assign(new Error('the officer cancelled the fingerprint prompt'), { code: 'auth-denied' })
      })
    } catch (err) {
      refused = err
    }
    expect(refused, 'the invite itself fails').to.be.instanceOf(Error)
    const orphan = await auth.ctx.db.prepare("select Cid from InviteSlot where Type = 'k' and Name = 'Cee'").get()
    expect(orphan, 'precondition: the slot row was written before the prompt').to.not.equal(undefined)

    const status = await participants[0]!.engine.getDkgStatus(electionId)
    expect(status.blockedReason).to.equal(undefined)
    expect(status.phase).to.equal('not-started')
  })
})
