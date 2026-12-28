// common-strand.spec.ts: plain-Node proof of the shared strand factory over a fake StrandHost (phase 67 plan 06).
// Mirrors the Authority's DF founder-intent and RS relay-seed jest cases: the founder flag, the one-shot
// founding window, the joined-list precedence, the relay seed, the addStrand config, the first-sync gate
// and the change hub with no reporter installed. Every case ends with the founder-intent slot empty.
import { expect } from 'chai'
import { Database } from '@quereus/quereus'
import { ensureRegistrationSchema, registerDbPlugins } from '@votetorrent/vote-engine/rn'
import {
  createStrandDbFactory,
  isJoinedNetworksUnreadableError,
  setStrandChangeErrorReporter,
  strandChanges,
  takeFounderIntent,
  withFounding,
  withJoining,
  type StrandHost,
  VOTETORRENT_INNER_DDL,
} from '../src/common/strand.js'

type AddStrandConfig = {
  strandRow: Record<string, unknown>
  sAppConfig: { id: string; version: string; schema: string; schemaVersion: unknown; latencyHint: string }
  founder: boolean
}

type FakeDb = { setSchemaPath: (path: string[]) => void; schemaPaths: string[][] }

type FakeHost = StrandHost & {
  calls: {
    addStrand: AddStrandConfig[]
    recordCarriedStrandAddrs: Array<{ strandId: string; addrs: readonly string[] }>
    whenStrandWritable: string[]
  }
  db: FakeDb
}

function makeFakeHost (opts: { connections?: number; carried?: string[]; addStrand?: (config: AddStrandConfig) => Promise<unknown> } = {}): FakeHost {
  const connections = opts.connections ?? 0
  const db: FakeDb = { schemaPaths: [], setSchemaPath (path) { this.schemaPaths.push(path) } }
  const strand = { database: { getDatabase: () => db } }
  const calls: FakeHost['calls'] = { addStrand: [], recordCarriedStrandAddrs: [], whenStrandWritable: [] }
  const host = {
    calls,
    db,
    getControlNode: () => ({ getConnections: () => new Array(connections).fill({}) }),
    addStrand: async (config: unknown) => {
      calls.addStrand.push(config as AddStrandConfig)
      if (opts.addStrand) return (await opts.addStrand(config as AddStrandConfig)) as never
      return strand as never
    },
    whenStrandWritable: async (strandId: string) => {
      calls.whenStrandWritable.push(strandId)
      return strand as never
    },
    getCarriedStrandAddrs: () => [...(opts.carried ?? [])],
    recordCarriedStrandAddrs: async (strandId: string, addrs: readonly string[]) => {
      calls.recordCarriedStrandAddrs.push({ strandId, addrs })
    },
  }
  return host as unknown as FakeHost
}

function gateError (strandId: string): Error {
  const err = new Error('awaiting first sync')
  err.name = 'StrandAwaitingFirstSyncError'
  ;(err as { strandId?: string }).strandId = strandId
  return err
}

describe('common strand', function () {
  this.timeout(10_000)

  let savedInfo: typeof console.info
  let savedWarn: typeof console.warn
  beforeEach(() => {
    savedInfo = console.info
    savedWarn = console.warn
    console.info = () => undefined
    console.warn = () => undefined
  })
  afterEach(() => {
    console.info = savedInfo
    console.warn = savedWarn
    expect(takeFounderIntent('__probe__')).to.equal(null)
  })

  it('MS-1: with no intent and no joined list, 0 control connections opens as founder and 2 do not', async () => {
    const solo = makeFakeHost({ connections: 0 })
    await createStrandDbFactory(solo)('h-ms1a')
    expect(solo.calls.addStrand).to.have.lengthOf(1)
    expect(solo.calls.addStrand[0]!.founder).to.equal(true)

    const peered = makeFakeHost({ connections: 2 })
    await createStrandDbFactory(peered)('h-ms1b')
    expect(peered.calls.addStrand).to.have.lengthOf(1)
    expect(peered.calls.addStrand[0]!.founder).to.equal(false)
  })

  it('MS-2: a factory call inside withFounding is founder despite 2 connections, and the window is consumed', async () => {
    const host = makeFakeHost({ connections: 2 })
    const factory = createStrandDbFactory(host)
    await withFounding(async () => {
      await factory('h-ms2')
      expect(takeFounderIntent('__probe__')).to.equal(null)
    })
    expect(host.calls.addStrand).to.have.lengthOf(1)
    expect(host.calls.addStrand[0]!.founder).to.equal(true)
  })

  it('MS-3: a joining window for h1 makes h1 a joiner and leaves h2 at the default', async () => {
    const host = makeFakeHost({ connections: 0 })
    const factory = createStrandDbFactory(host)
    await withJoining('h1', async () => {
      await factory('h1')
      await factory('h2')
    })
    expect(host.calls.addStrand).to.have.lengthOf(2)
    expect(host.calls.addStrand[0]!.strandRow.Id).to.equal('h1')
    expect(host.calls.addStrand[0]!.founder).to.equal(false)
    expect(host.calls.addStrand[1]!.strandRow.Id).to.equal('h2')
    expect(host.calls.addStrand[1]!.founder).to.equal(true)
  })

  it('MS-4: a joined hash is never founder; an unreadable joined list refuses the open before addStrand', async () => {
    const joined = makeFakeHost({ connections: 0 })
    await createStrandDbFactory(joined, { isJoinedNetwork: () => true })('h-ms4a')
    expect(joined.calls.addStrand).to.have.lengthOf(1)
    expect(joined.calls.addStrand[0]!.founder).to.equal(false)

    const unreadable = makeFakeHost({ connections: 0 })
    const factory = createStrandDbFactory(unreadable, {
      isJoinedNetwork: () => {
        throw new Error('storage down')
      },
    })
    let caught: unknown
    try {
      await factory('h-ms4b')
    } catch (e) {
      caught = e
    }
    expect(caught, 'the open must reject').to.not.equal(undefined)
    expect(isJoinedNetworksUnreadableError(caught)).to.equal(true)
    expect(unreadable.calls.addStrand).to.have.lengthOf(0)
  })

  it('MS-4b: a founding open records the hash; a re-attach of a founded hash is founder despite connections', async () => {
    const founded = new Set<string>()
    const opts = {
      isJoinedNetwork: (id: string) => id === 'h-joined',
      isFoundedNetwork: (id: string) => founded.has(id),
      rememberFoundedNetwork: (id: string) => {
        founded.add(id)
      },
    }
    const create = makeFakeHost({ connections: 0 })
    await withFounding(() => createStrandDbFactory(create, opts)('h-ms4c'))
    expect([...founded]).to.deep.equal(['h-ms4c'])

    // The relaunch that hung: the creator has a control connection, so the default says joiner.
    const relaunch = makeFakeHost({ connections: 1 })
    await createStrandDbFactory(relaunch, opts)('h-ms4c')
    expect(relaunch.calls.addStrand[0]!.founder).to.equal(true)

    // A plain re-attach never records, a joined hash stays a joiner even if listed as founded,
    // and an unfounded hash keeps the connection-count default.
    founded.add('h-joined')
    const other = makeFakeHost({ connections: 1 })
    await createStrandDbFactory(other, opts)('h-joined')
    await createStrandDbFactory(other, opts)('h-unfounded')
    expect(other.calls.addStrand.map((c) => c.founder)).to.deep.equal([false, false])
    expect(founded.has('h-unfounded')).to.equal(false)
  })

  it('MS-4c: an unreadable founded list falls back to the default; a failed record does not fail the open', async () => {
    const host = makeFakeHost({ connections: 1 })
    await createStrandDbFactory(host, {
      isFoundedNetwork: () => {
        throw new Error('storage down')
      },
    })('h-ms4d')
    expect(host.calls.addStrand[0]!.founder).to.equal(false)

    const create = makeFakeHost({ connections: 0 })
    const db = await withFounding(() =>
      createStrandDbFactory(create, {
        rememberFoundedNetwork: async () => {
          throw new Error('storage down')
        },
      })('h-ms4e'),
    )
    expect(db).to.not.equal(undefined)
    expect(create.calls.addStrand[0]!.founder).to.equal(true)
  })

  it('MS-5: relays on a plain open are merged into the carried seed once; a founding open never seeds', async () => {
    const relay = '/dns4/r/tcp/1/p2p/12D3KooW' + 'A'.repeat(44)
    const carried = '/dns4/c/tcp/2/p2p/12D3KooW' + 'B'.repeat(44)
    const plain = makeFakeHost({ connections: 0, carried: [carried] })
    await createStrandDbFactory(plain)('h-ms5a', { relays: [relay] })
    expect(plain.calls.recordCarriedStrandAddrs).to.have.lengthOf(1)
    expect(plain.calls.recordCarriedStrandAddrs[0]!.strandId).to.equal('h-ms5a')
    expect(plain.calls.recordCarriedStrandAddrs[0]!.addrs).to.deep.equal([carried, relay])

    const founding = makeFakeHost({ connections: 0, carried: [carried] })
    await withFounding(() => createStrandDbFactory(founding)('h-ms5b', { relays: [relay] }))
    expect(founding.calls.recordCarriedStrandAddrs).to.have.lengthOf(0)
    expect(founding.calls.addStrand[0]!.founder).to.equal(true)
  })

  it('MS-5b (M16 reopen failure): a relay with a space inside its peer id is repaired, an invalid one dropped, and the carried list cleaned', async () => {
    const id = '12D3KooW' + 'C'.repeat(44)
    const spaced = `/dns4/r/tcp/443/wss/p2p/${id.slice(0, 30)} ${id.slice(30)}`
    const invalid = '/dns4/x/tcp/443/wss/p2p/12D3KooW0OIl'
    const badCarried = `/dns4/c/tcp/2/p2p/${id} `
    const host = makeFakeHost({ connections: 0, carried: [badCarried] })
    await createStrandDbFactory(host)('h-ms5c', { relays: [spaced, invalid] })
    expect(host.calls.recordCarriedStrandAddrs[0]!.addrs).to.deep.equal([`/dns4/c/tcp/2/p2p/${id}`, `/dns4/r/tcp/443/wss/p2p/${id}`])
  })

  it('MS-5c: a carried relay the network no longer lists is dropped; circuits, a listed relay and a member\'s own address stay', async () => {
    const oldRelay = '/ip4/127.0.0.1/tcp/4873/ws/p2p/12D3KooW' + 'D'.repeat(44)
    const newRelay = '/dns4/r/tcp/443/wss/p2p/12D3KooW' + 'E'.repeat(44)
    const listedElsewhere = '/ip4/10.0.0.9/tcp/4011/ws/p2p/12D3KooW' + 'E'.repeat(44)
    const circuit = `${oldRelay}/p2p-circuit/p2p/12D3KooW${'F'.repeat(44)}`
    const viaNew = `${listedElsewhere}/p2p-circuit/p2p/12D3KooW${'H'.repeat(44)}`
    const member = '/ip4/10.0.0.5/tcp/4001/ws/p2p/12D3KooW' + 'G'.repeat(44)
    const host = makeFakeHost({ connections: 0, carried: [oldRelay, circuit, member, listedElsewhere, viaNew] })
    await createStrandDbFactory(host)('h-ms5d', { relays: [newRelay] })
    expect(host.calls.recordCarriedStrandAddrs[0]!.addrs).to.deep.equal([circuit, member, listedElsewhere, viaNew, newRelay])
  })

  it('MS-6: the addStrand config carries the strand row, the org.votetorrent sApp with the inner DDL, and the db gets setSchemaPath([App, main])', async () => {
    const host = makeFakeHost({ connections: 0 })
    const db = await createStrandDbFactory(host)('h-ms6')
    const config = host.calls.addStrand[0]!
    expect(config.strandRow).to.deep.equal({ Id: 'h-ms6', MemberPrivateKey: null, Type: 'o', FounderOwnerKey: null, FounderPeerId: null })
    expect(config.sAppConfig.id).to.equal('org.votetorrent')
    expect(config.sAppConfig.version).to.equal('1.0.0')
    expect(config.sAppConfig.latencyHint).to.equal('interactive')
    expect(config.sAppConfig.schema).to.be.a('string').and.not.match(/^\s*declare\s+schema/)
    expect(config.sAppConfig.schema.length).to.be.greaterThan(0)
    expect(db).to.equal(host.db as unknown)
    expect(host.db.schemaPaths).to.deep.equal([['App', 'main']])
  })

  it('MS-6b: a real strand handle has the Registration schema declared BEFORE the change hub binds a live subscription to it', async function () {
    this.timeout(60_000)
    // A real Quereus Database with the App schema applied the way cadre-core applies it on a strand.
    const db = new Database()
    await registerDbPlugins(db)
    await db.exec(`declare schema App {\n${VOTETORRENT_INNER_DDL}\n}\napply schema App;`)
    const declaredAtBind: boolean[] = []
    const source = {
      watchTables: (tables: readonly string[]) => {
        expect(tables).to.deep.equal(['Registration.RegistrationRequest'])
        declaredAtBind.push(db.declaredSchemaManager.hasDeclaredSchema('Registration'))
        return { trigger: () => undefined, dispose: () => undefined }
      },
    }
    const strand = { database: Object.assign(source, { getDatabase: () => db }) }
    const host = makeFakeHost({ connections: 0, addStrand: async () => strand })
    // Subscribed before the network opens, as a mounted screen is.
    const unsubscribe = strandChanges.subscribe(['Registration.RegistrationRequest'], () => undefined, { label: 'ms6b' })
    try {
      const opened = await createStrandDbFactory(host)('h-ms6b')
      expect(opened).to.equal(db as unknown)
      expect(declaredAtBind).to.deep.equal([true])
      // A second ensure (NetworksEngine.open runs it too) is a no-op.
      await ensureRegistrationSchema(db)
      const row = await db.prepare('select count(*) as n from Registration.RegistrationRequest').get()
      expect(Number((row as { n: unknown }).n)).to.equal(0)
    } finally {
      unsubscribe()
      strandChanges.detach('h-ms6b')
      await db.close()
    }
  })

  it('MS-7: the first-sync gate error for this strand fires onAwaitingFirstSync once and waits on whenStrandWritable without a second addStrand', async () => {
    const host = makeFakeHost({
      connections: 1,
      addStrand: async (config) => {
        throw gateError(config.strandRow.Id as string)
      },
    })
    const awaiting: string[] = []
    const db = await createStrandDbFactory(host, { onAwaitingFirstSync: (id) => awaiting.push(id) })('h-ms7')
    expect(awaiting).to.deep.equal(['h-ms7'])
    expect(host.calls.whenStrandWritable).to.deep.equal(['h-ms7'])
    expect(host.calls.addStrand).to.have.lengthOf(1)
    expect(db).to.equal(host.db as unknown)
    expect(host.db.schemaPaths).to.deep.equal([['App', 'main']])
  })

  it('MS-8: with no reporter installed, subscribe returns an unsubscribe that does not throw, and clearing the reporter does not throw', () => {
    const unsubscribe = strandChanges.subscribe(['Network'], () => undefined, { label: 'ms8' })
    expect(unsubscribe).to.be.a('function')
    expect(() => unsubscribe()).to.not.throw()
    expect(() => setStrandChangeErrorReporter(undefined)).to.not.throw()
  })
})
