// cadre-owners.spec.ts — more than one owner per network, over a fake that enforces cadre-core's own
// owner-key rules (last-owner, self, not-an-owner, alone).
import { expect } from 'chai'
import {
  addCadreOwner,
  describeOwnerFailure,
  parseOwnerKey,
  readOwners,
  removalBlock,
  removeCadreOwner,
  type CadreOwnersNode,
} from '../../src/authority/cadre-owners.js'

const A = 'A'.repeat(43)
const B = 'B'.repeat(43)
const C = 'C'.repeat(43)

function refusal(name: string, code: string): Error {
  return Object.assign(new Error(`refused ${code}`), { name, code })
}

function fakeNode(opts: { self?: string; owners?: string[]; alone?: boolean; vouched?: Record<string, { owners: string[]; peers: string[] }> } = {}) {
  const self = opts.self ?? A
  const owners = new Map<string, string | null>((opts.owners ?? [A]).map((k) => [k, null]))
  const calls: string[] = []
  let signerWired = false
  let lastRevouch: unknown
  const node: CadreOwnersNode = {
    getIdentityOwnerKey: () => ({ publicKeyB64: self, privateKeyB64: 'priv' }),
    getSeedBootstrapService: () => ({ canAuthorize: () => signerWired }),
    initializeSeedBootstrap: async () => {
      calls.push('initializeSeedBootstrap')
      signerWired = true
    },
    listOwnerKeys: async () => [...owners].map(([key, label]) => ({ key, label, heldHere: key === self })),
    addOwner: async (key, o) => {
      calls.push('addOwner')
      if (!owners.has(self)) throw new Error('not an owner')
      if (opts.alone) throw refusal('OwnerKeyAddRefusedError', 'alone')
      if (owners.has(key)) return false
      owners.set(key, o?.label ?? null)
      return true
    },
    planOwnerKeyRemoval: async (key) => {
      // As cadre-core: "this node is an owner" is the WIRED signer's key being a live owner row.
      const refusalCode = !(signerWired && owners.has(self)) ? 'not-an-owner' : !owners.has(key) ? 'unknown' : owners.size === 1 ? 'last-owner' : key === self ? 'self' : null
      return { refusal: refusalCode, dependents: opts.vouched?.[key] ?? { owners: [], peers: [] } }
    },
    removeOwner: async (key, o) => {
      calls.push('removeOwner')
      lastRevouch = o?.revouch
      if (owners.size === 1) throw refusal('OwnerKeyRemovalRefusedError', 'last-owner')
      return { removed: owners.delete(key) }
    },
  }
  return { node, owners, calls, revouch: () => lastRevouch }
}

describe('cadre owners (any owner adds owners; the last owner stays)', () => {
  let warn: typeof console.warn
  beforeEach(() => {
    warn = console.warn
    console.warn = () => undefined
  })
  afterEach(() => {
    console.warn = warn
  })

  it('parses a 43-char base64url owner key and refuses anything else', () => {
    expect(parseOwnerKey(`  ${B}\n`)).to.equal(B)
    for (const bad of ['', 'short', B + 'x', B.slice(0, 42) + '+', B.slice(0, 42) + '=']) expect(parseOwnerKey(bad), bad).to.equal(undefined)
  })

  it('lists this phone first and says whether it is an owner', async () => {
    const view = await readOwners(fakeNode({ owners: [C, A] }).node)
    expect(view.owners.map((o) => o.key)).to.deep.equal([A, C])
    expect(view.owners[0]!.isThisPhone).to.equal(true)
    expect(view.thisPhoneIsOwner).to.equal(true)
    expect(view.thisPhoneKey).to.equal(A)
  })

  it('any owner adds another owner (wiring its signer first), and a second add of the same key is a no-op', async () => {
    const f = fakeNode()
    expect(await addCadreOwner(f.node, B, ' Second phone ')).to.deep.equal({ ok: true, added: true })
    expect(f.calls).to.deep.equal(['initializeSeedBootstrap', 'addOwner'])
    expect(f.owners.get(B)).to.equal('Second phone')
    expect(await addCadreOwner(f.node, B)).to.deep.equal({ ok: true, added: false })
    // The new owner can add a third.
    const asB = fakeNode({ self: B, owners: [A, B] })
    expect(await addCadreOwner(asB.node, C)).to.deep.equal({ ok: true, added: true })
  })

  it('a non-owner cannot add; a bad key and an alone node are refused without writing', async () => {
    const member = fakeNode({ self: C, owners: [A] })
    expect(await addCadreOwner(member.node, B)).to.deep.equal({ ok: false, reason: 'not-an-owner' })
    expect(member.calls).to.deep.equal([])
    expect(await addCadreOwner(fakeNode().node, 'nope')).to.deep.equal({ ok: false, reason: 'invalid-key' })
    expect(await addCadreOwner(fakeNode({ alone: true }).node, B)).to.deep.equal({ ok: false, reason: 'alone' })
  })

  it('the last owner is never removable: not offered, and refused if asked', async () => {
    const f = fakeNode()
    const view = await readOwners(f.node)
    expect(removalBlock(view, view.owners[0]!)).to.equal('last-owner')
    expect(await removeCadreOwner(f.node, A)).to.deep.equal({ ok: false, reason: 'last-owner' })
    expect(f.calls).to.not.include('removeOwner')
    expect(f.owners.has(A)).to.equal(true)
  })

  it('an owner removes another owner, re-vouching everything that owner admitted; never its own key', async () => {
    const vouched = { [B]: { owners: [C], peers: ['peer-1', 'peer-2'] } }
    const f = fakeNode({ owners: [A, B, C], vouched })
    const view = await readOwners(f.node)
    const self = view.owners.find((o) => o.isThisPhone)!
    const other = view.owners.find((o) => o.key === B)!
    expect(removalBlock(view, self)).to.equal('self')
    expect(removalBlock(view, other)).to.equal(null)
    expect(await removeCadreOwner(f.node, B)).to.deep.equal({ ok: true, removed: true })
    // The signer is wired before the plan is read, or an unwired owner is refused not-an-owner.
    expect(f.calls).to.deep.equal(['initializeSeedBootstrap', 'removeOwner'])
    expect(f.revouch()).to.deep.equal({ owners: [C], peers: ['peer-1', 'peer-2'] })
    expect(await removeCadreOwner(f.node, A)).to.deep.equal({ ok: false, reason: 'self' })
  })

  it('a failed write logs its class and message, naming the constraint, with every key cut out', async () => {
    const logged: unknown[][] = []
    console.warn = (...args: unknown[]) => {
      logged.push(args)
    }
    const sig = 'x'.repeat(86) + '=='
    const f = fakeNode({ owners: [A, B] })
    f.node.removeOwner = async () => {
      throw Object.assign(new Error('CHECK constraint failed: Authorized', { cause: new Error(`verify(${sig}, ${B}) refused`) }), { name: 'ConstraintError' })
    }
    expect(await removeCadreOwner(f.node, B)).to.deep.equal({ ok: false, reason: 'failed' })
    f.node.addOwner = async () => {
      throw new Error(`Cannot add owner key ${C} under stamp 0123456789abcdef0123456789abcdef`)
    }
    expect(await addCadreOwner(f.node, C)).to.deep.equal({ ok: false, reason: 'failed' })
    expect(logged).to.deep.equal([
      ['[cadre-owners] remove failed:', 'ConstraintError: CHECK constraint failed: Authorized (cause Error: verify(<redacted>, <redacted>) refused)'],
      ['[cadre-owners] add failed:', 'Error: Cannot add owner key <redacted> under stamp <redacted>'],
    ])
    expect(describeOwnerFailure('a string')).to.equal('string')
  })

  it('a member that is not an owner is offered no removal and is refused one', async () => {
    const f = fakeNode({ self: C, owners: [A, B] })
    const view = await readOwners(f.node)
    expect(view.thisPhoneIsOwner).to.equal(false)
    expect(removalBlock(view, view.owners[0]!)).to.equal('not-an-owner')
    expect(await removeCadreOwner(f.node, A)).to.deep.equal({ ok: false, reason: 'not-an-owner' })
    // A non-owner never wires a signer for its key.
    expect(f.calls).to.deep.equal([])
  })
})
