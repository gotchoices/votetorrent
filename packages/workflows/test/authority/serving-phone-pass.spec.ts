import { expect } from 'chai'
import { runServingPhonePass } from '../../src/authority/serving-phone-pass.js'

describe('serving-phone pass (schema version 5)', () => {
  function rig () {
    const calls: string[] = []
    const peerSign = async () => ({ signature: 's', signerKey: 'PEER', signerUserId: '' })
    let decisionSign: unknown
    const association = {
      readStagedRequestsReport: async () => ({ delivered: [
        { requestId: 'mine', init: { authorityId: 'A' }, requesterKey: 'k', signature: {} },
        { requestId: 'other', init: { authorityId: 'B' }, requesterKey: 'k', signature: {} }
      ], unreadable: [] }),
      readStagedAttestationsReport: async () => ({ delivered: [], unreadable: [] }),
      close: async () => { calls.push('close') }
    }
    const engine = {
      getAssociationRequest: async () => undefined,
      submitAssociationRequest: async (init: { authorityId: string }) => { calls.push(`import ${init.authorityId}`); return 'id' },
      submitAssociationAttestation: async () => { calls.push('attestation') },
      processPendingAssociationRequests: async () => { calls.push('FIRST-ASSOCIATION'); return {} },
      processPendingReassociations: async (_a: string, sign: unknown) => { calls.push(`reassociate ${sign === peerSign}`); return { challengesIssued: 1, associated: 0 } }
    }
    const deps = {
      getEngine: async (name: string) => (name === 'intake' ? { createOpener: () => ({}) } : engine) as never,
      createTransports: (d: { decisionSigner: { sign: unknown } }) => { decisionSign = d.decisionSigner.sign; return { association, registration: {} } as never },
      resolveVault: () => ({}) as never,
      peerSign
    }
    return { calls, deps, peerSign, decisionSign: () => decisionSign }
  }

  it('imports only this authority\'s requests, runs only the re-association pass, and signs notices with the phone', async () => {
    const r = rig()
    const result = await runServingPhonePass('A', r.deps)
    expect(r.calls, 'the transport is closed at the end of every pass').to.deep.equal(['import A', 'reassociate true', 'close'])
    expect(r.decisionSign(), 'the voter-facing notices are signed by the phone').to.equal(r.peerSign)
    expect(result.summary).to.deep.equal({ challengesIssued: 1, associated: 0 })
  })

  it('refuses without an authority', async () => {
    const r = rig()
    let refused = false
    try { await runServingPhonePass('', r.deps) } catch { refused = true }
    expect(refused).to.equal(true)
  })
})
