/**
 * association.spec.ts — Phase 42-04 real-engine spec for AssociationEngine +
 * StubAttestationVerifier + MockAssociationEngine + AssociationAssociateBuilder.
 *
 * Covers (per 42-04-PLAN.md):
 *   - Task 1: attestation-challenge issuance, the associate ceremony (seam
 *     verify -> AssociationPrivate -> public Association via AttestationCid),
 *     seam-reject, replay-reject, device-uniqueness reject + PollingDevice
 *     waiver-allow (D-06), StubAttestationVerifier unit behavior (D-07), and
 *     MockAssociationEngine parity.
 *   - Task 2: AssociationAssociateBuilder (KIND='association.associate')
 *     validation/delegation/serialization, root-barrel wiring.
 *   - Task 3: trust-boundary assertions (forged-field reject, nonce-replay
 *     structural reject, DeviceId non-disclosure, uniqueness reject).
 */

import { expect } from 'chai'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import {
  BuilderAlreadyCommittedError,
  BuilderValidationError
} from '@votetorrent/vote-core'
import type { AssociationRequestInit, AttestationChallenge, AttestationVerification, DeviceAttestation, IAttestationVerifier, Signature, Scope } from '@votetorrent/vote-core'
import { AssociationEngine } from '../src/association/association-engine.js'
import { MockAssociationEngine } from '../src/association/mock-association-engine.js'
import { StubAttestationVerifier } from '../src/association/stub-attestation-verifier.js'
import { AssociationAssociateBuilder } from '../src/association/builders/association-associate-builder.js'
import { RegistrationEngine } from '../src/registration/registration-engine.js'
import { createTestNetwork, addTestAuthority, addTestElection, seedAuthorityInvite, seedSignedMutation as seedSignedMutationFixture, testKeyPairFor } from './fixtures/test-context.js'
import { digestToBytes, nowCanonicalDatetime } from '../src/utils.js'
import { toIsoZDatetime, toDeferredCheckDatetime } from '../src/signing/ceremony-helpers.js'
import type { TestAuthorityContext } from './fixtures/test-context.js'
import type { EngineContext } from '../src/types.js'

/** Resolve the single Election row seeded by addTestElection() for this authority (mirrors attestation-policy.spec.ts). */
async function resolveElectionId (ctx: EngineContext, authorityId: string): Promise<string> {
  const row = await ctx.db
    .prepare('select Id from Election where AuthorityId = :authorityId limit 1')
    .get({ authorityId })
  if (!row) throw new Error('resolveElectionId: Election not found for authority')
  return row.Id as string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a real secp256k1 sign callback (@noble/curves v2 defaults — prehash:true). */
function makeRealSigner (userId: string): { sign: (digest: Uint8Array) => Promise<Signature>; publicHex: string; privateHex: string } {
  const { privateHex, publicHex } = testKeyPairFor(userId)
  const privBytes = hexToBytes(privateHex)
  const sign = async (digest: Uint8Array): Promise<Signature> => {
    const sig = secp256k1.sign(digest, privBytes) // v2 default: prehash:true
    return { signerUserId: userId, signerKey: publicHex, signature: bytesToHex(sig) }
  }
  return { sign, publicHex, privateHex }
}

/** sha256(input) hex — mirrors association-engine.ts's internal (unexported) sha256Hex. */
function sha256Hex (input: string): string {
  return bytesToHex(sha256(utf8ToBytes(input)))
}

let registrantSeq = 0
function nextRegistrantId (): string {
  registrantSeq += 1
  return `assoc-registrant-${Date.now()}-${registrantSeq}`
}

let deviceSeq = 0
function nextDeviceKey (): string {
  deviceSeq += 1
  return `assoc-device-key-${Date.now()}-${deviceSeq}`
}

const FUTURE_REGISTRANT_EXPIRATION = Date.now() + 365 * 86_400_000

function makeDeviceAttestation (overrides?: Partial<DeviceAttestation>): DeviceAttestation {
  deviceSeq += 1
  return {
    publicKey: `device-pubkey-${deviceSeq}`,
    deviceId: `device-id-${Date.now()}-${deviceSeq}`,
    attestationTime: Date.now(),
    certificateChain: ['cert-a', 'cert-b'],
    ...overrides
  }
}

/** Seed an active Registrant (Status='a') for the attestation flow to associate against. */
async function setupAssociationTest (): Promise<{
  auth: TestAuthorityContext
  registrantId: string
  engine: AssociationEngine
  sign: (digest: Uint8Array) => Promise<Signature>
  publicHex: string
  privateHex: string
}> {
  const net = await createTestNetwork()
  const auth = await addTestAuthority(net)
  const { sign, publicHex, privateHex } = makeRealSigner(auth.user.id)
  const registrationEngine = new RegistrationEngine(auth.ctx)
  const registrantId = nextRegistrantId()
  await registrationEngine.createRegistrant(
    { id: registrantId, authorityId: auth.authority.id, privateCid: 'assoc-test-private-cid-placeholder', expiration: FUTURE_REGISTRANT_EXPIRATION },
    sign
  )
  const engine = new AssociationEngine(auth.ctx)
  return { auth, registrantId, engine, sign, publicHex, privateHex }
}

/** Seed a PollingDevice whitelist entry (D-06 shared-tablet waiver) via a raw 'vrg' ceremony. */
async function seedPollingDevice (auth: TestAuthorityContext, deviceHash: string, label?: string): Promise<void> {
  const tid = Date.now() + Math.floor(Math.random() * 100_000)
  const digestExpr = 'select Digest(:tid, :authorityId, :deviceHash, :label) as d'
  const digestParams = { tid, authorityId: auth.authority.id, deviceHash, label: label ?? null }
  const { nonce } = await seedSignedMutationFixture(auth.ctx, auth.authority.id, 'vrg', tid, digestExpr, digestParams, auth.user)
  await auth.ctx.db.exec(
    `insert into PollingDevice (AuthorityId, DeviceHash, Label)
     with context SigningNonce = :nonce, Tid = ${tid}
     values (:authorityId, :deviceHash, :label)`,
    { authorityId: auth.authority.id, deviceHash, label: label ?? null, nonce }
  )
}

// ===========================================================================
// AssociationEngine — attestation-challenge issuance + associate ceremony (Task 1)
// ===========================================================================

describe('AssociationEngine', () => {
  describe('issueAttestationChallenge / removeAttestationChallenge', () => {
    it('issues a one-time AttestationChallenge bound to (RegistrantId, DeviceKey) with a short TTL', async () => {
      const { auth, registrantId, engine, sign } = await setupAssociationTest()
      const deviceKey = nextDeviceKey()

      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      expect(challenge.registrantId).to.equal(registrantId)
      expect(challenge.deviceKey).to.equal(deviceKey)
      expect(challenge.authorityId).to.equal(auth.authority.id)
      expect(challenge.nonce).to.be.a('string').with.length.greaterThan(0)

      const row = await auth.ctx.db
        .prepare('select count(*) as n from Registration.AttestationChallenge where Nonce = :nonce')
        .get({ nonce: challenge.nonce })
      expect(Number(row?.n)).to.equal(1)
    })

    it('authorizes the challenge insert via a vrg-scoped AdminSigning row', async () => {
      const { auth, registrantId, engine, sign } = await setupAssociationTest()
      const deviceKey = nextDeviceKey()
      await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      const row = await auth.ctx.db
        .prepare(`select count(*) as n from AdminSigning where AuthorityId = :id and Scope = 'vrg'`)
        .get({ id: auth.authority.id })
      expect(Number(row?.n)).to.be.greaterThan(0)
    })

    it('removeAttestationChallenge deletes the row via its own vrg-signed delete', async () => {
      const { auth, registrantId, engine, sign } = await setupAssociationTest()
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)

      await engine.removeAttestationChallenge(challenge.nonce, sign)

      const row = await auth.ctx.db
        .prepare('select count(*) as n from Registration.AttestationChallenge where Nonce = :nonce')
        .get({ nonce: challenge.nonce })
      expect(Number(row?.n)).to.equal(0)
    })

    // D-14a (45-04): the schema's welded `AttestationChallenge.InsertValid` Digest(...) and the
    // engine's digestExpr must include `ElectionId` in the identical slot — proved by a 4-arg
    // (null-electionId) insert still passing InsertValid (above tests already exercise that path)
    // AND a 5-arg call round-tripping a non-null electionId through the DB row + returned object.
    it('a 5-arg call with electionId round-trips ElectionId through the DB row and the returned object (D-14a digest weld)', async () => {
      const { auth, registrantId, engine, sign } = await setupAssociationTest()
      const elec = await addTestElection(auth)
      const electionId = await resolveElectionId(elec.ctx, elec.authority.id)
      const deviceKey = nextDeviceKey()

      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign, electionId)
      expect(challenge.electionId).to.equal(electionId)

      const row = await auth.ctx.db
        .prepare('select ElectionId from Registration.AttestationChallenge where Nonce = :nonce')
        .get({ nonce: challenge.nonce })
      expect(row?.ElectionId).to.equal(electionId)
    })
  })

  describe('associate — happy path', () => {
    it('verifies the seam, writes AssociationPrivate then the public Association (AttestationCid), Association=1/AssociationPrivate=1', async () => {
      const { auth, registrantId, engine, sign } = await setupAssociationTest()
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      const attestation = makeDeviceAttestation()

      await engine.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation }, sign)

      const associationCount = await auth.ctx.db
        .prepare('select count(*) as n from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey')
        .get({ registrantId, deviceKey })
      expect(Number(associationCount?.n)).to.equal(1)

      const privateCount = await auth.ctx.db
        .prepare('select count(*) as n from AssociationPrivate where RegistrantId = :registrantId and DeviceKey = :deviceKey')
        .get({ registrantId, deviceKey })
      expect(Number(privateCount?.n)).to.equal(1)

      const association = await engine.getAssociation(registrantId, deviceKey)
      expect(association).to.not.be.undefined
      expect(association!.attestationCid).to.be.a('string').with.length.greaterThan(0)
      // CR-02: a datetime-column read-back is Z-stripped by Quereus; getAssociation must
      // re-stamp Expiration so a caller's `new Date(expiration)` reads UTC, not host-local time.
      expect(association!.expiration, 'getAssociation must return a Z-suffixed UTC datetime (CR-02)').to.match(/Z$/)
    })

    it('carries deviceHash through to the public Association row when supplied', async () => {
      const { registrantId, engine, sign } = await setupAssociationTest()
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      const attestation = makeDeviceAttestation()
      const deviceHash = sha256Hex(attestation.deviceId)

      await engine.associate({ registrantId, deviceKey, deviceHash, nonce: challenge.nonce, attestation }, sign)

      const association = await engine.getAssociation(registrantId, deviceKey)
      expect(association!.deviceHash).to.equal(deviceHash)
    })

    it('WR-01: refuses a submitted deviceHash that is not sha256(attestation.deviceId), and writes no row', async () => {
      // `Association.DeviceHash` feeds the public `AssociationDeviceHash` transparency index —
      // the mechanism for spotting one physical device across registrants. It arrives here off
      // the wire (`doc.answer.deviceHash`), and no schema CHECK binds it to
      // `AssociationPrivate.DeviceId`, so a fabricated value could manufacture a collision or
      // hide a real one. The engine derives the value itself and refuses a disagreeing one.
      const { auth, registrantId, engine, sign } = await setupAssociationTest()
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      const attestation = makeDeviceAttestation()
      const fabricated = sha256Hex('some-other-device-id')
      expect(fabricated).to.not.equal(sha256Hex(attestation.deviceId))

      let thrown: unknown
      try {
        await engine.associate({ registrantId, deviceKey, deviceHash: fabricated, nonce: challenge.nonce, attestation }, sign)
      } catch (err) { thrown = err }

      expect(thrown, 'a fabricated deviceHash must be refused').to.be.instanceOf(Error)
      expect((thrown as Error).message).to.contain('authority-derived')
      const written = await auth.ctx.db
        .prepare('select count(*) as n from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey')
        .get({ registrantId, deviceKey })
      expect(written?.n, 'no Association row may be written').to.equal(0)
    })

    it('WR-01: the published deviceHash is the authority-derived one, and omitting it publishes null', async () => {
      const { registrantId, engine, sign } = await setupAssociationTest()
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      const attestation = makeDeviceAttestation()

      // Omitted — the transparency toggle is OFF, so nothing is published.
      await engine.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation }, sign)
      const association = await engine.getAssociation(registrantId, deviceKey)
      expect(association!.deviceHash, 'an omitted deviceHash must publish nothing').to.equal(undefined)
    })
  })

  describe('associate — seam-reject (D-07)', () => {
    it('writes no Association/AssociationPrivate row and throws when the verifier returns ok:false', async () => {
      const { auth, registrantId, engine: _unused, sign } = await setupAssociationTest()
      const rejectingVerifier: IAttestationVerifier = {
        async verify (): Promise<AttestationVerification> {
          return { ok: false, reason: 'simulated rejection' }
        }
      }
      const engine = new AssociationEngine(auth.ctx, rejectingVerifier)
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      const attestation = makeDeviceAttestation()

      let threw = false
      try {
        await engine.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation }, sign)
      } catch {
        threw = true
      }
      expect(threw, 'expected associate() to throw on seam rejection').to.be.true

      const associationCount = await auth.ctx.db
        .prepare('select count(*) as n from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey')
        .get({ registrantId, deviceKey })
      expect(Number(associationCount?.n)).to.equal(0)
      const privateCount = await auth.ctx.db
        .prepare('select count(*) as n from AssociationPrivate where RegistrantId = :registrantId and DeviceKey = :deviceKey')
        .get({ registrantId, deviceKey })
      expect(Number(privateCount?.n)).to.equal(0)
    })
  })

  describe('associate — replay-reject (D-06 structural)', () => {
    it('rejects a second associate for the same (RegistrantId, DeviceKey) — Association PK collision, no 2nd row', async () => {
      const { auth, registrantId, engine, sign } = await setupAssociationTest()
      const deviceKey = nextDeviceKey()
      const challenge1 = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      await engine.associate({ registrantId, deviceKey, nonce: challenge1.nonce, attestation: makeDeviceAttestation() }, sign)

      // A second challenge for the SAME (registrantId, deviceKey) — the challenge layer
      // permits re-issuance, but the Association PK still structurally blocks a 2nd row.
      const challenge2 = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      let threw = false
      try {
        await engine.associate({ registrantId, deviceKey, nonce: challenge2.nonce, attestation: makeDeviceAttestation() }, sign)
      } catch {
        threw = true
      }
      expect(threw, 'expected the second associate() to be rejected by the Association PK').to.be.true

      const row = await auth.ctx.db
        .prepare('select count(*) as n from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey')
        .get({ registrantId, deviceKey })
      expect(Number(row?.n)).to.equal(1)
    })
  })

  describe('associate — device uniqueness (D-06) + PollingDevice waiver', () => {
    it('rejects associating a DeviceId already bound to a different registrant when no waiver exists', async () => {
      const { auth, registrantId: registrantA, engine, sign } = await setupAssociationTest()
      const registrationEngine = new RegistrationEngine(auth.ctx)
      const registrantB = nextRegistrantId()
      await registrationEngine.createRegistrant(
        { id: registrantB, authorityId: auth.authority.id, privateCid: 'assoc-test-private-cid-b', expiration: FUTURE_REGISTRANT_EXPIRATION },
        sign
      )

      const sharedDeviceId = `shared-device-${Date.now()}`
      const deviceKeyA = nextDeviceKey()
      const challengeA = await engine.issueAttestationChallenge(registrantA, deviceKeyA, sign)
      await engine.associate({ registrantId: registrantA, deviceKey: deviceKeyA, nonce: challengeA.nonce, attestation: makeDeviceAttestation({ deviceId: sharedDeviceId }) }, sign)

      const deviceKeyB = nextDeviceKey()
      const challengeB = await engine.issueAttestationChallenge(registrantB, deviceKeyB, sign)
      let threw = false
      try {
        await engine.associate({ registrantId: registrantB, deviceKey: deviceKeyB, nonce: challengeB.nonce, attestation: makeDeviceAttestation({ deviceId: sharedDeviceId }) }, sign)
      } catch {
        threw = true
      }
      expect(threw, 'expected the second registrant reusing the same DeviceId to be rejected without a waiver').to.be.true

      const row = await auth.ctx.db
        .prepare('select count(*) as n from AssociationPrivate where RegistrantId = :registrantId')
        .get({ registrantId: registrantB })
      expect(Number(row?.n)).to.equal(0)
    })

    it('allows the second registrant to reuse the same DeviceId once a PollingDevice waiver is seeded', async () => {
      const { auth, registrantId: registrantA, engine, sign } = await setupAssociationTest()
      const registrationEngine = new RegistrationEngine(auth.ctx)
      const registrantB = nextRegistrantId()
      await registrationEngine.createRegistrant(
        { id: registrantB, authorityId: auth.authority.id, privateCid: 'assoc-test-private-cid-b2', expiration: FUTURE_REGISTRANT_EXPIRATION },
        sign
      )

      const sharedDeviceId = `shared-device-waived-${Date.now()}`
      const deviceKeyA = nextDeviceKey()
      const challengeA = await engine.issueAttestationChallenge(registrantA, deviceKeyA, sign)
      await engine.associate({ registrantId: registrantA, deviceKey: deviceKeyA, nonce: challengeA.nonce, attestation: makeDeviceAttestation({ deviceId: sharedDeviceId }) }, sign)

      // Seed the PollingDevice whitelist entry for sha256(sharedDeviceId).
      await seedPollingDevice(auth, sha256Hex(sharedDeviceId), 'Precinct 7 shared tablet')

      const deviceKeyB = nextDeviceKey()
      const challengeB = await engine.issueAttestationChallenge(registrantB, deviceKeyB, sign)
      await engine.associate({ registrantId: registrantB, deviceKey: deviceKeyB, nonce: challengeB.nonce, attestation: makeDeviceAttestation({ deviceId: sharedDeviceId }) }, sign)

      const row = await auth.ctx.db
        .prepare('select count(*) as n from AssociationPrivate where RegistrantId = :registrantId and DeviceId = :deviceId')
        .get({ registrantId: registrantB, deviceId: sharedDeviceId })
      expect(Number(row?.n)).to.equal(1)
    })
  })

  describe('associate — election-terms attestation gate (D-14c/D-14e, A5 fail-closed)', () => {
    /** A verifier that always rejects — proves whether verify() was called at all. */
    const rejectingVerifier: IAttestationVerifier = {
      async verify (): Promise<AttestationVerification> {
        return { ok: false, reason: 'rejecting-verifier (attestation gate test)' }
      }
    }

    it('AttestationRequired=0: associate() SUCCEEDS with a rejecting verifier (verify skipped), writes minimal AssociationPrivate + non-null AttestationCid', async () => {
      const { auth, registrantId, sign } = await setupAssociationTest()
      const elec = await addTestElection(auth)
      const electionId = await resolveElectionId(elec.ctx, elec.authority.id)
      const registrationEngine = new RegistrationEngine(auth.ctx)
      await registrationEngine.setElectionAttestationPolicy(electionId, false, sign)

      const engine = new AssociationEngine(auth.ctx, rejectingVerifier)
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign, electionId)
      const attestation = makeDeviceAttestation()

      await engine.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation }, sign)

      const privateCount = await auth.ctx.db
        .prepare('select count(*) as n from AssociationPrivate where RegistrantId = :registrantId and DeviceKey = :deviceKey')
        .get({ registrantId, deviceKey })
      expect(Number(privateCount?.n)).to.equal(1)

      const cidRow = await auth.ctx.db
        .prepare('select AttestationCid from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey')
        .get({ registrantId, deviceKey })
      expect(cidRow?.AttestationCid).to.be.a('string').with.length.greaterThan(0)
    })

    it('AttestationRequired=1: associate() THROWS with a rejecting verifier (verify called)', async () => {
      const { auth, registrantId, sign } = await setupAssociationTest()
      const elec = await addTestElection(auth)
      const electionId = await resolveElectionId(elec.ctx, elec.authority.id)
      const registrationEngine = new RegistrationEngine(auth.ctx)
      await registrationEngine.setElectionAttestationPolicy(electionId, true, sign)

      const engine = new AssociationEngine(auth.ctx, rejectingVerifier)
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign, electionId)
      const attestation = makeDeviceAttestation()

      let threw = false
      try {
        await engine.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation }, sign)
      } catch {
        threw = true
      }
      expect(threw, 'expected associate() to throw when AttestationRequired=1 with a rejecting verifier').to.be.true
    })

    it('no policy row (unconfigured election): associate() THROWS with a rejecting verifier (fail-closed, A5)', async () => {
      const { auth, registrantId, sign } = await setupAssociationTest()
      const elec = await addTestElection(auth)
      const electionId = await resolveElectionId(elec.ctx, elec.authority.id)
      // Deliberately no setElectionAttestationPolicy call — no row exists for electionId.

      const engine = new AssociationEngine(auth.ctx, rejectingVerifier)
      const deviceKey = nextDeviceKey()
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign, electionId)
      const attestation = makeDeviceAttestation()

      let threw = false
      try {
        await engine.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation }, sign)
      } catch {
        threw = true
      }
      expect(threw, 'expected associate() to throw when no policy row exists (fail-closed, A5)').to.be.true
    })

    it('null-electionId challenge (electionId omitted from issueAttestationChallenge): associate() THROWS with a rejecting verifier (fail-closed)', async () => {
      const { auth, registrantId, sign } = await setupAssociationTest()

      const engine = new AssociationEngine(auth.ctx, rejectingVerifier)
      const deviceKey = nextDeviceKey()
      // No electionId arg — challenge.electionId will be undefined.
      const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
      const attestation = makeDeviceAttestation()

      let threw = false
      try {
        await engine.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation }, sign)
      } catch {
        threw = true
      }
      expect(threw, 'expected associate() to throw when the challenge carries a null electionId (fail-closed)').to.be.true
    })
  })

  describe('MockAssociationEngine parity', () => {
    it('exposes the same IAssociationEngine surface (buildAssociate + issue/associate/get) without a DB', async () => {
      const mock = new MockAssociationEngine()
      const registrantId = nextRegistrantId()
      const deviceKey = nextDeviceKey()
      const dummySig: Signature = { signature: 'a'.repeat(128), signerKey: 'b'.repeat(66), signerUserId: 'user-1' }

      const challenge = await mock.issueAttestationChallenge(registrantId, deviceKey, dummySig)
      expect(challenge.nonce).to.be.a('string').with.length.greaterThan(0)

      await mock.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation: makeDeviceAttestation() }, dummySig)
      const association = await mock.getAssociation(registrantId, deviceKey)
      expect(association).to.not.be.undefined
      expect(association!.registrantId).to.equal(registrantId)

      let threw = false
      try {
        await mock.associate({ registrantId, deviceKey, nonce: challenge.nonce, attestation: makeDeviceAttestation() }, dummySig)
      } catch {
        threw = true
      }
      expect(threw, 'expected a second associate() for the same key to throw (mock replay parity)').to.be.true
    })

    it("WR-04: the 'c' row's challengeNonce is the nonce of an ACTUALLY ISSUED challenge", async () => {
      // The real engine enforces `answer.nonce !== challengeNonce -> throw`. The mock used to
      // publish a second, unrelated UUID and discard the challenge it had just minted, so a
      // screen that paired a 'c' row's nonce with getAttestationChallenges() validated an
      // inconsistent state under the mock and would have failed against the real engine.
      const mock = new MockAssociationEngine()
      const dummySig: Signature = { signature: 'a'.repeat(128), signerKey: 'b'.repeat(66), signerUserId: 'user-1' }
      const authorityId = 'mock-authority-wr04'
      const registrantId = nextRegistrantId()
      const deviceKey = nextDeviceKey()

      const requestId = await mock.submitAssociationRequest(
        {
          id: 'mock-request-wr04',
          authorityId,
          registrantId,
          deviceKey,
          submittedAt: new Date().toISOString()
        } as AssociationRequestInit,
        deviceKey,
        dummySig
      )

      const result = await mock.processPendingAssociationRequests(authorityId, dummySig)
      expect(result.challengesIssued).to.equal(1)

      const row = await mock.getAssociationRequest(requestId)
      expect(row?.status).to.equal('c')
      const issued = await mock.getAttestationChallenges(registrantId)
      expect(issued.map((c) => c.nonce), "the published challengeNonce must be one getAttestationChallenges() returns").to.include(row!.challengeNonce)
    })
  })
})

// ===========================================================================
// StubAttestationVerifier — D-07 seam unit behavior
// ===========================================================================

describe('StubAttestationVerifier', () => {
  const verifier = new StubAttestationVerifier()

  // D-10 (51-05): AttestationChallenge carries no `expiration` — the stub verifier's
  // challenge-not-expired check was removed along with the column. Single-use is now D-11's
  // consumption in associate(), not a TTL this seam checks.
  function makeChallenge (overrides?: Partial<AttestationChallenge>): AttestationChallenge {
    return {
      nonce: 'challenge-nonce-1',
      authorityId: 'authority-1',
      registrantId: 'registrant-1',
      deviceKey: 'device-key-1',
      ...overrides
    }
  }

  it('returns ok:true with no platform-level nonce to check (iOS shape)', async () => {
    const result = await verifier.verify(makeChallenge(), makeDeviceAttestation())
    expect(result.ok).to.equal(true)
  })

  it('returns ok:true when the Android platform nonce matches the challenge nonce', async () => {
    const challenge = makeChallenge({ nonce: 'match-me' })
    const attestation = makeDeviceAttestation({
      platformDetails: { type: 'Android', safetyNetAttestation: 'blob', keystorePublicKey: 'kpk', nonce: 'match-me' }
    })
    const result = await verifier.verify(challenge, attestation)
    expect(result.ok).to.equal(true)
  })

  it('returns ok:false when the Android platform nonce does NOT match the challenge nonce', async () => {
    const challenge = makeChallenge({ nonce: 'expected-nonce' })
    const attestation = makeDeviceAttestation({
      platformDetails: { type: 'Android', safetyNetAttestation: 'blob', keystorePublicKey: 'kpk', nonce: 'wrong-nonce' }
    })
    const result = await verifier.verify(challenge, attestation)
    expect(result.ok).to.equal(false)
    expect(result.reason).to.match(/nonce/)
  })
})

// ===========================================================================
// AssociationAssociateBuilder — validation/delegation/serialization (Task 2)
// ===========================================================================

describe('AssociationAssociateBuilder', () => {
  it('has the expected KIND/KIND_VERSION', () => {
    expect(AssociationAssociateBuilder.KIND).to.equal('association.associate')
    expect(AssociationAssociateBuilder.KIND_VERSION).to.equal(1)
  })

  it('commit() validates, delegates 1:1 to engine.associate, and lands both rows', async () => {
    const { auth, registrantId, engine, sign } = await setupAssociationTest()
    const deviceKey = nextDeviceKey()
    const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)

    const builder = engine
      .buildAssociate()
      .setRegistrantId(registrantId)
      .setDeviceKey(deviceKey)
      .setNonce(challenge.nonce)
      .setAttestation(makeDeviceAttestation())
      .setSignatureOrCallback(sign)

    await builder.commit()

    const row = await auth.ctx.db
      .prepare('select count(*) as n from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey')
      .get({ registrantId, deviceKey })
    expect(Number(row?.n)).to.equal(1)
  })

  it('throws BuilderValidationError from toEngineInput()/commit() when required fields are missing', async () => {
    const { engine } = await setupAssociationTest()
    const builder = engine.buildAssociate()
    expect(() => builder.toEngineInput()).to.throw(BuilderValidationError)
    let threw = false
    try {
      await builder.commit()
    } catch (err) {
      threw = err instanceof BuilderValidationError
    }
    expect(threw, 'expected commit() to throw BuilderValidationError').to.be.true
  })

  it('rejects a cross-field Android platform-nonce mismatch before any engine call', async () => {
    const { registrantId, engine, sign } = await setupAssociationTest()
    const deviceKey = nextDeviceKey()
    const builder = engine
      .buildAssociate()
      .setRegistrantId(registrantId)
      .setDeviceKey(deviceKey)
      .setNonce('the-real-nonce')
      .setAttestation(makeDeviceAttestation({
        platformDetails: { type: 'Android', safetyNetAttestation: 'blob', keystorePublicKey: 'kpk', nonce: 'a-different-nonce' }
      }))
      .setSignatureOrCallback(sign)

    expect(() => builder.toEngineInput()).to.throw(BuilderValidationError)
  })

  it('throws BuilderAlreadyCommittedError on a second commit()', async () => {
    const { registrantId, engine, sign } = await setupAssociationTest()
    const deviceKey = nextDeviceKey()
    const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
    const builder = engine
      .buildAssociate()
      .setRegistrantId(registrantId)
      .setDeviceKey(deviceKey)
      .setNonce(challenge.nonce)
      .setAttestation(makeDeviceAttestation())
      .setSignatureOrCallback(sign)

    await builder.commit()
    let threw = false
    try {
      await builder.commit()
    } catch (err) {
      threw = err instanceof BuilderAlreadyCommittedError
    }
    expect(threw, 'expected the second commit() to throw BuilderAlreadyCommittedError').to.be.true
  })

  it('round-trips a draft via toJSON()/fromJSON() (minus the non-serializable signature callback)', async () => {
    const { registrantId, engine } = await setupAssociationTest()
    const deviceKey = nextDeviceKey()
    const attestation = makeDeviceAttestation()
    const builder = engine
      .buildAssociate()
      .setRegistrantId(registrantId)
      .setDeviceKey(deviceKey)
      .setNonce('some-nonce')
      .setAttestation(attestation)

    const json = builder.toJSON()
    expect(json.kind).to.equal('association.associate')
    expect(json.version).to.equal(1)

    const restored = AssociationAssociateBuilder.fromJSON(json, engine)
    const input = restored.toEngineInput()
    expect(input.registrantId).to.equal(registrantId)
    expect(input.deviceKey).to.equal(deviceKey)
    expect(input.attestation.deviceId).to.equal(attestation.deviceId)
  })
})

// ===========================================================================
// Association trust boundaries (Task 3)
// ===========================================================================

describe('Association trust boundaries', () => {
  it('T-42-01: a forged/altered field on the Association insert is rejected by InsertValid re-derivation — no row lands', async () => {
    const { auth, registrantId, sign } = await setupAssociationTest()
    const deviceKey = nextDeviceKey()
    const honestDeviceHash = 'honest-hash-value'
    const forgedDeviceHash = 'forged-hash-value'
    const expiration = new Date(Date.now() + 3_600_000).toISOString()

    // Real row-level signature over the HONEST field set (SignatureValid's own digest formula).
    const rowDigestRow = await auth.ctx.db
      .prepare('select Digest(:registrantId, :deviceKey, :deviceHash, :attestationCid, :expiration) as d')
      .get({ registrantId, deviceKey, deviceHash: honestDeviceHash, attestationCid: null, expiration })
    const realSig = await sign(digestToBytes(rowDigestRow!.d))

    // Seed the 'vrg' AdminSigning ceremony's digest around the HONEST DeviceHash.
    const tid = Date.now() + Math.floor(Math.random() * 100_000)
    const digestExpr = 'select Digest(:tid, :registrantId, :deviceKey, :deviceHash, :attestationCid, :expiration, :rowSignorKey, :rowSignature) as d'
    const digestParams = {
      tid,
      registrantId,
      deviceKey,
      deviceHash: honestDeviceHash,
      attestationCid: null,
      expiration,
      rowSignorKey: realSig.signerKey,
      rowSignature: realSig.signature
    }
    const { nonce } = await seedSignedMutationFixture(auth.ctx, auth.authority.id, 'vrg', tid, digestExpr, digestParams, auth.user)

    let caught: unknown
    try {
      // Attempt the insert with a FORGED DeviceHash — the stored AdminSigning.Digest
      // (computed above with the honest value) will not match InsertValid's re-derivation.
      await auth.ctx.db.exec(
        `insert into Association (RegistrantId, DeviceKey, DeviceHash, AttestationCid, Expiration, SignorKey, Signature)
         with context SigningNonce = :nonce, Tid = ${tid}, now = :now
         values (:registrantId, :deviceKey, :deviceHash, null, :expiration, :signorKey, :signature)`,
        {
          registrantId,
          deviceKey,
          deviceHash: forgedDeviceHash,
          expiration,
          signorKey: realSig.signerKey,
          signature: realSig.signature,
          nonce,
          now: nowCanonicalDatetime()
        }
      )
    } catch (err) {
      caught = err
    }
    expect(caught, 'expected the forged-field insert to be rejected').to.be.instanceOf(Error)

    const row = await auth.ctx.db
      .prepare('select count(*) as n from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey')
      .get({ registrantId, deviceKey })
    expect(Number(row?.n)).to.equal(0)
  })

  it('T-42-02: a challenge nonce cannot be redirected to a different (RegistrantId, DeviceKey) pair', async () => {
    const { registrantId, engine, sign } = await setupAssociationTest()
    const deviceKeyA = nextDeviceKey()
    const deviceKeyB = nextDeviceKey()
    const challenge = await engine.issueAttestationChallenge(registrantId, deviceKeyA, sign)

    let threw = false
    try {
      // Attempt to answer the SAME nonce for a DIFFERENT deviceKey — the engine's
      // (nonce, registrantId, deviceKey) lookup must fail to find a bound challenge.
      await engine.associate({ registrantId, deviceKey: deviceKeyB, nonce: challenge.nonce, attestation: makeDeviceAttestation() }, sign)
    } catch {
      threw = true
    }
    expect(threw, 'expected the redirected nonce to be rejected').to.be.true
  })

  it('T-42-03: the public Association read surface exposes at most DeviceHash — never AssociationPrivate.DeviceId', async () => {
    const { registrantId, engine, sign } = await setupAssociationTest()
    const deviceKey = nextDeviceKey()
    const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)
    const attestation = makeDeviceAttestation()
    const deviceHash = sha256Hex(attestation.deviceId)

    await engine.associate({ registrantId, deviceKey, deviceHash, nonce: challenge.nonce, attestation }, sign)

    const association = await engine.getAssociation(registrantId, deviceKey)
    expect(association).to.not.be.undefined
    expect(association).to.not.have.property('deviceId')
    expect(Object.keys(association!).sort()).to.deep.equal(
      ['attestationCid', 'deviceHash', 'deviceKey', 'expiration', 'registrantId', 'signature', 'signorKey'].sort()
    )
    expect(association!.deviceHash).to.equal(deviceHash)
    expect(association!.deviceHash).to.not.equal(attestation.deviceId)
  })

  it('T-42-04: without a PollingDevice waiver, a second registrant reusing a DeviceId is rejected (explicit re-assertion)', async () => {
    const { auth, registrantId: registrantA, engine, sign } = await setupAssociationTest()
    const registrationEngine = new RegistrationEngine(auth.ctx)
    const registrantB = nextRegistrantId()
    await registrationEngine.createRegistrant(
      { id: registrantB, authorityId: auth.authority.id, privateCid: 'assoc-test-private-cid-t42-04', expiration: FUTURE_REGISTRANT_EXPIRATION },
      sign
    )
    const sharedDeviceId = `shared-device-t42-04-${Date.now()}`
    const deviceKeyA = nextDeviceKey()
    const challengeA = await engine.issueAttestationChallenge(registrantA, deviceKeyA, sign)
    await engine.associate({ registrantId: registrantA, deviceKey: deviceKeyA, nonce: challengeA.nonce, attestation: makeDeviceAttestation({ deviceId: sharedDeviceId }) }, sign)

    const deviceKeyB = nextDeviceKey()
    const challengeB = await engine.issueAttestationChallenge(registrantB, deviceKeyB, sign)
    let threw = false
    try {
      await engine.associate({ registrantId: registrantB, deviceKey: deviceKeyB, nonce: challengeB.nonce, attestation: makeDeviceAttestation({ deviceId: sharedDeviceId }) }, sign)
    } catch {
      threw = true
    }
    expect(threw, 'expected device-uniqueness to reject the unwaived reuse').to.be.true
  })

  // CR-01 follow-up (42-secure): `AssociationPrivate.InsertValid` was the one CR-01-class
  // sibling missing the authority-ownership binding — it required *some* valid `vrg`
  // AdminSigning by Digest alone, never that the signing authority OWNS the target
  // registrant. The added `join Registrant R on R.Id = new.RegistrantId ... and
  // A.AuthorityId = R.AuthorityId` clause (byte-identical to CR-01's on the other six
  // tables) closes it. This test forges a raw AssociationPrivate insert under a DIFFERENT
  // authority's legitimate `vrg` ceremony (reject) and then the SAME row under the owning
  // authority (accept) — the accept is the inline positive control proving the reject is
  // the ownership binding, not a malformed digest/prerequisite.
  it('CR-01 (AssociationPrivate): rejects a raw insert whose vrg ceremony belongs to a DIFFERENT authority than the registrant owner, accepts it under the owner', async () => {
    const { auth, registrantId, engine, sign } = await setupAssociationTest()
    const ctx = auth.ctx
    const deviceKey = nextDeviceKey()
    const attestation = makeDeviceAttestation()
    const expiration = new Date(Date.now() + 3_600_000).toISOString()
    const expirationDeferred = toDeferredCheckDatetime(expiration)
    const attestationTime = toIsoZDatetime(attestation.attestationTime)
    const attestationTimeDeferred = toDeferredCheckDatetime(attestationTime)
    const attestationDetailsJson = JSON.stringify({
      location: attestation.location,
      attestationStatement: attestation.attestationStatement,
      certificateChain: attestation.certificateChain,
      platformDetails: attestation.platformDetails
    })

    // Legit challenge under the owning authority A.
    const challenge = await engine.issueAttestationChallenge(registrantId, deviceKey, sign)

    // AssociationPrivate.Cid = cid(Digest(RegistrantId, DeviceKey, DeviceId, AttestationTime, Nonce, AttestationDetails, Expiration)).
    const cidRow = await ctx.db
      .prepare('select cid(Digest(:registrantId, :deviceKey, :deviceId, :attestationTime, :nonce, :attestationDetails, :expiration)) as c')
      .get({ registrantId, deviceKey, deviceId: attestation.deviceId, attestationTime, nonce: challenge.nonce, attestationDetails: attestationDetailsJson, expiration })
    const cid = cidRow!.c as string

    // Insert the public Association FIRST (AssociationCidMatch needs it) — under A, legitimately.
    // A throw here would signal a malformed setup, not the binding under test.
    const rowDigestRow = await ctx.db
      .prepare('select Digest(:registrantId, :deviceKey, :deviceHash, :attestationCid, :expiration) as d')
      .get({ registrantId, deviceKey, deviceHash: null, attestationCid: cid, expiration })
    const rowSig = await sign(digestToBytes(rowDigestRow!.d))
    const assocTid = Date.now() + Math.floor(Math.random() * 100_000)
    const assocDigestExpr = 'select Digest(:tid, :registrantId, :deviceKey, :deviceHash, :attestationCid, :expirationDeferred, :rowSignorKey, :rowSignature) as d'
    const assocDigestParams = { tid: assocTid, registrantId, deviceKey, deviceHash: null, attestationCid: cid, expirationDeferred, rowSignorKey: rowSig.signerKey, rowSignature: rowSig.signature }
    const { nonce: assocNonce } = await seedSignedMutationFixture(ctx, auth.authority.id, 'vrg', assocTid, assocDigestExpr, assocDigestParams, auth.user)
    await ctx.db.exec(
      `insert into Association (RegistrantId, DeviceKey, DeviceHash, AttestationCid, Expiration, SignorKey, Signature)
       with context SigningNonce = :nonce, Tid = ${assocTid}, now = :now
       values (:registrantId, :deviceKey, null, :attestationCid, :expiration, :signorKey, :signature)`,
      { registrantId, deviceKey, attestationCid: cid, expiration, signorKey: rowSig.signerKey, signature: rowSig.signature, nonce: assocNonce, now: nowCanonicalDatetime() }
    )

    // The AssociationPrivate digest is identical across both ceremonies — only the signing
    // authority differs. Build a helper that seeds under a given authority and attempts the insert.
    const privateDigestExpr = 'select Digest(:tid, :cid, :registrantId, :deviceKey, :deviceId, :attestationTimeDeferred, :challengeNonce, :attestationDetails, :expirationDeferred) as d'
    const attemptPrivateInsert = async (signingAuthorityId: string): Promise<void> => {
      const tid = Date.now() + Math.floor(Math.random() * 100_000)
      const digestParams = { tid, cid, registrantId, deviceKey, deviceId: attestation.deviceId, attestationTimeDeferred, challengeNonce: challenge.nonce, attestationDetails: attestationDetailsJson, expirationDeferred }
      const { nonce } = await seedSignedMutationFixture(ctx, signingAuthorityId, 'vrg', tid, privateDigestExpr, digestParams, auth.user)
      await ctx.db.exec(
        `insert into AssociationPrivate (Cid, RegistrantId, DeviceKey, DeviceId, AttestationTime, Nonce, AttestationDetails, Expiration)
         with context SigningNonce = :signingNonce, Tid = ${tid}, now = :now
         values (:cid, :registrantId, :deviceKey, :deviceId, :attestationTime, :challengeNonce, :attestationDetails, :expiration)`,
        { cid, registrantId, deviceKey, deviceId: attestation.deviceId, attestationTime, challengeNonce: challenge.nonce, attestationDetails: attestationDetailsJson, expiration, signingNonce: nonce, now: nowCanonicalDatetime() }
      )
    }

    // Materialize a genuine SECOND authority B (its own Admin/Officer, able to produce a real vrg signing).
    const inviteCtx = await seedAuthorityInvite(auth, {
      name: 'Forger Authority',
      domainName: 'forger.example.com',
      officers: [{ userId: auth.user.id, title: 'Chair', scopes: JSON.stringify(['rad']) }]
    })
    await auth.networkEngine.createAuthority(
      { name: 'Forger Authority', domainName: 'forger.example.com' },
      {
        officers: [{ init: { name: 'Officer Forger', title: 'Chair', scopes: ['rad'] as Scope[] } }],
        effectiveAt: inviteCtx.adminEffectiveAt,
        thresholdPolicies: [{ policy: 'rad', threshold: 1 }]
      },
      { inviteSlotCid: inviteCtx.inviteSlotCid, inviteSignature: 'a'.repeat(128) }
    )
    const forgerRow = await ctx.db.prepare('select Id from Authority where Name = :n').get({ n: 'Forger Authority' })
    const forgerAuthorityId = forgerRow!.Id as string
    expect(forgerAuthorityId).to.be.a('string').and.not.equal(auth.authority.id)

    // Forge under authority B — a fully-valid vrg ceremony over the EXACT digest, but B does
    // not own the registrant. The new authority-ownership binding must reject it.
    let threw = false
    try {
      await attemptPrivateInsert(forgerAuthorityId)
    } catch {
      threw = true
    }
    expect(threw, 'expected a vrg ceremony under a DIFFERENT authority to be rejected by AssociationPrivate.InsertValid (authority-ownership binding)').to.be.true
    const afterForge = await ctx.db
      .prepare('select count(*) as n from AssociationPrivate where RegistrantId = :registrantId and DeviceKey = :deviceKey')
      .get({ registrantId, deviceKey })
    expect(Number(afterForge?.n)).to.equal(0)

    // Positive control: the SAME insert under the OWNING authority A must succeed — proving the
    // reject above was the ownership binding, not a malformed digest/prerequisite.
    await attemptPrivateInsert(auth.authority.id)
    const afterOwner = await ctx.db
      .prepare('select count(*) as n from AssociationPrivate where RegistrantId = :registrantId and DeviceKey = :deviceKey')
      .get({ registrantId, deviceKey })
    expect(Number(afterOwner?.n)).to.equal(1)
  })
})
