import { expect } from 'chai'
import { certificationOf, certificationOpen, certifyElection } from '../../src/authority/certification.js'

const view = { electionId: 'e1', authorityId: 'a1', electionRevision: 0, tallyRoot: 'r', outcome: 'positive' as const, statement: '', certifiedAt: 'x', status: 'certified' as const }

function signer () {
  let created = 0
  return { createSigner: async () => { created++; return async () => ({ signature: 's', signerKey: 'k', signerUserId: 'u' }) }, created: () => created }
}

describe('certification workflow', () => {
  it('opens at the Certification Starts instant (or at once without one)', () => {
    expect(certificationOpen(1000, 999)).to.equal(false)
    expect(certificationOpen(1000, 1000)).to.equal(true)
    expect(certificationOpen(undefined, 0)).to.equal(true)
  })

  it('refuses before certification opens, and for a bad outcome or statement, without creating a signer', async () => {
    const s = signer()
    const engine = { certify: async () => view }
    const base = { electionEngine: engine, authorityId: 'a1', certificationStartsMs: 1000, createSigner: s.createSigner }
    expect(await certifyElection({ ...base, outcome: 'positive', statement: '', now: 999 })).to.deep.equal({ ok: false, refusal: 'before-certification' })
    expect(await certifyElection({ ...base, outcome: 'maybe' as any, statement: '', now: 2000 })).to.deep.equal({ ok: false, refusal: 'invalid-outcome' })
    expect(await certifyElection({ ...base, outcome: 'positive', statement: 'x'.repeat(2001), now: 2000 })).to.deep.equal({ ok: false, refusal: 'statement-too-long' })
    expect(await certifyElection({ ...base, electionEngine: {} as any, outcome: 'positive', statement: '', now: 2000 })).to.deep.equal({ ok: false, refusal: 'not-supported' })
    expect(s.created()).to.equal(0)
  })

  it('certifies once open, and turns the engine\'s refusals into typed results', async () => {
    const s = signer()
    const ok = await certifyElection({ electionEngine: { certify: async () => view }, authorityId: 'a1', outcome: 'positive', statement: '', certificationStartsMs: 1000, now: 1000, createSigner: s.createSigner })
    expect(ok).to.deep.equal({ ok: true, certification: view })
    const refused = await certifyElection({
      electionEngine: { certify: async () => { throw Object.assign(new Error('x'), { name: 'CertificationError', code: 'no-tally' }) } },
      authorityId: 'a1', outcome: 'positive', statement: '', certificationStartsMs: undefined, now: 0, createSigner: s.createSigner
    })
    expect(refused).to.deep.equal({ ok: false, refusal: 'no-tally' })
    await certifyElection({
      electionEngine: { certify: async () => { throw new Error('network') } },
      authorityId: 'a1', outcome: 'positive', statement: '', certificationStartsMs: undefined, now: 0, createSigner: s.createSigner
    }).then(() => expect.fail('resolved'), (e) => expect((e as Error).message).to.equal('network'))
    expect(certificationOf([view], 'a1')).to.equal(view)
    expect(certificationOf([view], 'a2')).to.equal(undefined)
  })
})
