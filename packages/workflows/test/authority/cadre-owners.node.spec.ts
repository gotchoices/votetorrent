// cadre-owners.node.spec.ts — owner add and removal on a REAL cadre-core CadreNode (solo founder, in
// memory, loopback websocket, no bootstrap), through cadre-owners.ts exactly as the officer's
// `add-owner` / `remove-owner` verbs call it.
//
// Regression (2026-12-09, `vt run workflows` w5-dashboard D13): after the 7 Dec bump to cadre-core 2.1.0
// and quereus 5.10.0, every owner removal failed with `ConstraintError: CHECK constraint failed:
// Authorized`. `CadreControl.OwnerKey.Authorized` is ONE `check on insert, delete` whose delete branch
// starts `new.Key is null`. quereus 5.9 added a planner fold (`planner/analysis/scalar-simplify.js`) that
// turns `x is null` into false when x's type is NOT NULL, and the CHECK builder typed `new.<col>` with the
// column's declared nullability even when planning a DELETE, whose NEW row is all NULL. `Key` is the
// primary key, so the delete branch folded to false and no signed removal could pass. Fixed by the
// VoteTorrent quereus patch hunk `delete-new-row-nullable` (planner/building/constraint-builder.js);\n// quereus 6.1.1 fixed it upstream (the NEW row of a delete is typed nullable), so the hunk was retired\n// with the 6.1.1 bump (2026-12-10) and this spec now pins the upstream fix.
//
// The first test is the bare quereus shape, no cadre-core: it pins the root cause on the installed
// quereus. The second is the officer's flow on a real control database.
import { expect } from 'chai'
import { Database } from '@quereus/quereus'
import { ensureVoterInviteOwner, type VoterInviteNode } from '../../src/authority/voter-invite.js'
import { withIdentityOwnerKey } from '../../src/authority/identity-owner-key.js'
import { addCadreOwner, readOwners, removeCadreOwner, type CadreOwnersNode } from '../../src/authority/cadre-owners.js'

describe('cadre owners on a real CadreNode (owner removal passes OwnerKey.Authorized)', function () {
  this.timeout(120_000)

  it('quereus: a `check on insert, delete` whose delete branch tests `new.<primary key> is null` admits the delete', async () => {
    const db = new Database()
    try {
      await db.exec(`create table T (
        Key text primary key,
        constraint Authorized check on insert, delete (old.Key is null or (new.Key is null and old.Key = 'a'))
      )`)
      await db.exec(`insert into T (Key) values ('a')`)
      await db.exec(`delete from T where Key = 'a'`)
      const left = await db.prepare('select count(*) as n from T').get()
      expect(Number((left as { n: number }).n)).to.equal(0)
    } finally {
      await db.close()
    }
  })

  describe('a solo founder', () => {
    let raw: { start(): Promise<void>; stop(): Promise<void> } | undefined
    let node: CadreOwnersNode & VoterInviteNode
    let otherKey: string
    const warnings: unknown[][] = []
    let warn: typeof console.warn

    // Builds and starts a CadreNode over `storage` with `privateKey`; a second call on the same pair
    // is a restart: the control rows survive, the owner signer does not (cadre-core wires none itself).
    let boot: () => Promise<CadreOwnersNode & VoterInviteNode>
    let ownerSignerWired: () => boolean

    before(async function () {
      this.timeout(120_000)
      const { CadreNode, ed25519KeyPairFromLibp2p, softwareOwnerSigner } = await import('@serfab/cadre-core')
      const { memoryNodeStorage } = await import('@optimystic/db-p2p')
      const { webSockets } = await import('@libp2p/websockets')
      const { generateKeyPair } = await import('@libp2p/crypto/keys')
      const privateKey = await generateKeyPair('Ed25519')
      const storage = memoryNodeStorage()
      const partyId = `vt-owners-${Date.now()}`
      boot = async () => {
        const made = new CadreNode({
          privateKey,
          controlNetwork: { partyId, bootstrapNodes: [] },
          // Test posture (the two-node harness's baseConfig), never a production config.
          requireSignedSchemas: false,
          strandFilter: { mode: 'all' },
          storage: { open: async () => storage },
          hibernation: { enabled: false },
          nodeClass: 'server',
          network: { transports: [webSockets()], listenAddrs: ['/ip4/127.0.0.1/tcp/0/ws'] },
        } as unknown as ConstructorParameters<typeof CadreNode>[0])
        raw = made
        await made.start()
        ownerSignerWired = () => made.getSeedBootstrapService()?.canAuthorize() === true
        return withIdentityOwnerKey(made, privateKey, { ed25519KeyPairFromLibp2p, softwareOwnerSigner }) as unknown as CadreOwnersNode & VoterInviteNode
      }
      node = await boot()
      // Owner genesis, as the founder's first voter invitation does it.
      await ensureVoterInviteOwner(node)
      otherKey = ed25519KeyPairFromLibp2p(await generateKeyPair('Ed25519')).publicKeyB64
    })

    after(async () => {
      await raw?.stop()
    })

    beforeEach(() => {
      warnings.length = 0
      warn = console.warn
      console.warn = (...args: unknown[]) => {
        warnings.push(args)
      }
    })

    afterEach(() => {
      console.warn = warn
    })

    it('adds a second owner', async () => {
      expect((await readOwners(node)).owners).to.have.length(1)
      expect(await addCadreOwner(node, otherKey, 'Officer B phone')).to.deep.equal({ ok: true, added: true })
      const view = await readOwners(node)
      expect(view.owners.map((o) => o.key)).to.have.members([node.getIdentityOwnerKey().publicKeyB64, otherKey])
    })

    it('removes it again, leaving the founder the only owner', async () => {
      const outcome = await removeCadreOwner(node, otherKey)
      expect(outcome, `warnings: ${JSON.stringify(warnings)}`).to.deep.equal({ ok: true, removed: true })
      const view = await readOwners(node)
      expect(view.owners.map((o) => o.key)).to.deep.equal([node.getIdentityOwnerKey().publicKeyB64])
    })

    it('still refuses the last owner by name', async () => {
      const self = node.getIdentityOwnerKey().publicKeyB64
      expect(await removeCadreOwner(node, self)).to.deep.equal({ ok: false, reason: 'last-owner' })
    })

    // Review 2026-12-15: removeCadreOwner asked cadre-core for its plan BEFORE wiring the owner signer,
    // and cadre-core's plan judges "this node is an owner" by the WIRED signer, so an owner phone with
    // none wired (an owner added while its app ran, or a boot re-anchor that timed out) was refused
    // `not-an-owner`: exactly the phone that must remove a lost founder.
    it('after a restart, with no owner signer wired yet, an owner still removes another owner', async () => {
      expect(await addCadreOwner(node, otherKey, 'Officer B phone')).to.deep.equal({ ok: true, added: true })
      await raw?.stop()
      node = await boot()
      expect(ownerSignerWired(), 'the restart wired no owner signer').to.equal(false)
      expect((await readOwners(node)).thisPhoneIsOwner).to.equal(true)
      const outcome = await removeCadreOwner(node, otherKey)
      expect(outcome, `warnings: ${JSON.stringify(warnings)}`).to.deep.equal({ ok: true, removed: true })
      expect((await readOwners(node)).owners.map((o) => o.key)).to.deep.equal([node.getIdentityOwnerKey().publicKeyB64])
      expect(await removeCadreOwner(node, node.getIdentityOwnerKey().publicKeyB64)).to.deep.equal({ ok: false, reason: 'last-owner' })
    })
  })
})
