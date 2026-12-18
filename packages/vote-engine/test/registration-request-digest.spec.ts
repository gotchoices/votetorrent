/**
 * registration-request-digest.spec.ts — parity gate for the pure DG-1 recomputation.
 *
 * Same pattern as association-request-digest.spec.ts: EXACT equality against a LIVE
 * `select Digest(...)` from a real `Database` with the real plugin registration, using the very
 * SQL `RegistrationEngine.submitRegistrationRequest` runs, never a hard-coded vector.
 */

import { Database } from '@quereus/quereus'
import { expect } from 'chai'
import type { RegistrationRequestInit } from '@votetorrent/vote-core'
import { prepareDb } from '../src/database/initialize.js'
import { computeRegistrationRequestDigest } from '../src/registration/transport/registration-request-digest.js'

const REQUESTER_KEY = '02aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899'

function makeInit (overrides: Partial<RegistrationRequestInit> = {}): RegistrationRequestInit {
  return {
    id: 'reg-req-0001',
    authorityId: 'authority-sid-0001',
    payload: {
      registrant: { id: 'registrant-0001', authorityId: 'authority-sid-0001', expiration: '2027-12-09T00:00:00.000Z' },
      private: { expiration: '2027-12-09T00:00:00.000Z', details: [{ name: 'firstName', value: 'Ada' }] }
    },
    submittedAt: '2026-12-09T00:00:00.000Z',
    ...overrides
  } as RegistrationRequestInit
}

describe('registration request digest parity with the schema Digest() (DG-1)', () => {
  let db: Database

  before(async () => {
    db = new Database()
    await prepareDb(db)
  })

  async function sqlDigest (init: RegistrationRequestInit, requesterKey: string): Promise<string> {
    const cid = (await db.prepare('select Digest(:payload) as d').get({ payload: JSON.stringify(init.payload) })) as { d: unknown }
    const row = (await db
      .prepare('select Digest(:id, :rowAuthorityId, :requesterKey, :issuerType, :bridgeId, :payloadCid, :submittedAt) as d')
      .get({
        id: init.id,
        rowAuthorityId: init.authorityId,
        requesterKey,
        issuerType: init.issuerType ?? 'registrant',
        bridgeId: init.bridgeId ?? null,
        payloadCid: cid.d as string,
        submittedAt: init.submittedAt
      })) as { d: unknown }
    expect(row.d, 'Digest() returned null — crypto plugin not registered?').to.be.a('string')
    return row.d as string
  }

  it('matches the engine tuple with the default issuer type and no bridge id', async () => {
    const init = makeInit()
    expect(computeRegistrationRequestDigest(init, REQUESTER_KEY)).to.equal(await sqlDigest(init, REQUESTER_KEY))
  })

  it('matches with an explicit issuer type and bridge id', async () => {
    const init = makeInit({ issuerType: 'bridge', bridgeId: 'bridge-0001' } as Partial<RegistrationRequestInit>)
    expect(computeRegistrationRequestDigest(init, REQUESTER_KEY)).to.equal(await sqlDigest(init, REQUESTER_KEY))
  })

  it('covers the payload: a changed detail changes the digest', async () => {
    const a = makeInit()
    const b = makeInit({ payload: { ...a.payload, private: { ...a.payload.private, details: [{ name: 'firstName', value: 'Bob' }] } } } as Partial<RegistrationRequestInit>)
    expect(computeRegistrationRequestDigest(a, REQUESTER_KEY)).to.not.equal(computeRegistrationRequestDigest(b, REQUESTER_KEY))
  })
})
