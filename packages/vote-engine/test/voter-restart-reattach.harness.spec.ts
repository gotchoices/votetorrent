/**
 * voter-restart-reattach.harness.spec.ts — how long a RESTARTED Voter takes to get its strand writable again, with
 * and without a saved strand network state. RUN_P2P_HARNESS=1 like every *.harness.spec.ts; pending otherwise.
 *
 * Phone run 2026-12-08 (vt-lean-runs/run-20261208/VOTER-CONNECT-ANALYSIS.md): Voter re-attaches took 27 s to never
 * (the Redmi Voter never became writable in 22 min), while the Authority, which passes a persisted
 * `strandNetworkState` store, re-attached in 18-68 s even with 0 control connections. A restarted Voter's strand
 * node launches with:
 *  - no saved FRET table (the Voter passed no store, so cadre-core's in-memory default starts empty);
 *  - a launch seed of relays only (`resolveCohortSeed` asks only control siblings ALREADY connected, and none was);
 *  - nobody to dial it in (an edge reader is in no cohort).
 *
 * Topology, the smallest that shows it:
 *   relay : a plain loopback libp2p circuit relay (websockets), the Voter's only bootstrap and relay, as on phones.
 *   A, B  : the two-node harness (founder + enrolled member, both serving the strand, per-node edge-reader refusal).
 *   V     : the Voter app's CadreNode shape (buildCadreNodeOptions, role 'voter'): `edgeReaderProtocol`, nodeClass
 *           device, the 30 s strand-addr refresh, relays-only bootstrap, NO listen address (reachable only over the
 *           relay), persisted trusted-owner and bootstrap-peer stores. Its storage outlives the restart (LevelDB).
 *
 * One leg = a fresh Voter identity joins (invitation, addStrand, writable), stays until its strand network state
 * holds a member's signed address record, stops, and restarts with the SAME key, storage and stores. During the
 * restart its control node refuses A's and B's control peers until its strand node has launched, so the launch
 * seed is the relay alone (the phone condition: `controlConnections` 0 or 2 = the relays at attach). Then the
 * gate opens and V dials A and B on the control network (at once by default, the case most favourable to the
 * no-store arm; VRR_CTL_DELAY_MS holds the control siblings off for longer, a phone whose control dials are slow or
 * fail, as for the Redmi Voter that re-attached with 0 control connections).
 * Arms: N = no strand network state store (today's Voter); S = a PersistentStrandNetworkStateStore over an
 * in-memory DurableSlot reopened on the restart (the AsyncStorage store the fix adds). Order from VRR_ORDER
 * (default NSSN), so a fixed order does not confound arm with position.
 *
 * Measured per leg: restart -> strand writable (`whenStrandWritable` resolved), capped at VRR_CAP_MS (default
 * 150 s), plus the first strand connection to A or B and the FRET entries the restarted strand node holds at
 * launch. Assertion: every S leg is writable within the cap. The N legs are the control and only reported.
 *
 * Measured 2026-12-08 (cadre-core 2.1.0 patched, db-p2p 1.31.0, p2p-fret 1.3.0; host load 2-4):
 *   control at once  (NSSN, SNNS): N 6.7-6.8 s (4/4), S 1.7-1.8 s (4/4). S is writable when its strand node
 *                    launches: the imported table names A and B and the redial loop dials them before the build.
 *   control at +60 s (NSSN):       N 66.8 s (2/2, i.e. control arrival + ~6 s), S 1.8 s (2/2).
 *   control never   (NS, cap 120 s): N stuck (StrandAwaitingFirstSyncError), S 1.7 s.
 *   VRR_WITHHOLD=1  (NSSN):        N 6.6-6.7 s, S 1.7-1.8 s: withholding the Voter's own strand addresses does
 *                    not change its re-attach (both arms dial out).
 * Arm N's rescue on loopback is the control connection: its strand-addr pass fills the strand node's address book
 * and FRET dials the member within ~1 s. FRET's maintenance dials are capped at 2 s, below a relayed dial on a
 * slow phone link, which loopback cannot show; on phones that rescue is the 27 s-to-never spread.
 */

import { expect } from 'chai'
import { describeP2PHarness, startTwoNodeHarness, HARNESS_SAPP_ID, VOTETORRENT_INNER_DDL, type TwoNodeHarness } from './harness/two-node-strand.js'
import { VOTETORRENT_SCHEMA_VERSION } from '../src/database/schema-version.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

const SCALE = Number(process.env.P2P_HARNESS_TIMEOUT_SCALE ?? 1)
const ms = (n: number): number => Math.round(n * SCALE)
const CAP_MS = Number(process.env.VRR_CAP_MS ?? ms(150_000))
const ORDER = (process.env.VRR_ORDER ?? 'NSSN').toUpperCase().split('').filter((c) => c === 'N' || c === 'S') as Array<'N' | 'S'>
/**
 * How long after the strand launch the control siblings stay unreachable (default 0: they connect at once, the case
 * most favourable to arm N). A positive value models a phone whose control dials to the members are slow or fail
 * (the Redmi Voter re-attached with 0 control connections; members were backgrounded or frozen).
 */
const CTL_DELAY_MS = Number(process.env.VRR_CTL_DELAY_MS ?? 0)
/** VRR_WITHHOLD=1: the Voter also sets `withholdStrandAddrs: true` (the analysis' fix 3, the dashboard's posture). */
const WITHHOLD = process.env.VRR_WITHHOLD === '1'
/** buildCadreNodeOptions' STRAND_ADDR_REFRESH_MS. */
const STRAND_ADDR_REFRESH_MS = 30_000
const CLUSTER_SIZE = 4

const sleep = async (n: number): Promise<void> => { await new Promise<void>((resolve) => setTimeout(resolve, n)) }

/** An AsyncStorage stand-in: one string per key, surviving the node. */
class MemorySlot {
  private text: string | undefined
  async load (): Promise<string | undefined> { return this.text }
  async save (text: string): Promise<void> { this.text = text }
}

interface LegResult {
  leg: number
  arm: 'N' | 'S'
  joinMs: number
  savedMembersBeforeStop: number
  importedMembersAtLaunch: number
  ctlSiblingsAtLaunch: number
  startMs: number
  launchMs: number
  ctlMs: number | null
  memberMs: number | null
  /** Who opened the first strand connection to A or B: 'outbound' = the Voter dialled it. */
  memberDir: string | null
  writableMs: number | null
  verdict: 'writable' | 'stuck'
  error?: string
}

describeP2PHarness('a restarted Voter re-attaches its strand (voter restart reattach)', function () {
  this.timeout(ms(3_600_000))
  let cadre: any
  let harness: TwoNodeHarness | undefined
  let relay: any
  let relayAddr = ''
  let strandId = ''
  let aStrandPeer = ''
  let bStrandPeer = ''
  let aCtlAddr = ''
  let bCtlAddr = ''
  const results: LegResult[] = []
  const live: any[] = []

  before(async function () {
    this.timeout(ms(400_000))
    cadre = await import('@serfab/cadre-core')
    const { createLibp2p } = await import('libp2p')
    const { webSockets } = await import('@libp2p/websockets')
    const { noise } = await import('@chainsafe/libp2p-noise')
    const { yamux } = await import('@chainsafe/libp2p-yamux')
    const { identify } = await import('@libp2p/identify')
    const { circuitRelayServer } = await import('@libp2p/circuit-relay-v2')
    relay = await createLibp2p({
      transports: [webSockets()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
      services: { identify: identify(), relay: circuitRelayServer({ reservations: { applyDefaultLimit: false, maxReservations: 128 } }) }
    } as any)
    relayAddr = relay.getMultiaddrs().map((m: any) => m.toString()).find((a: string) => a.includes('/ws')) ?? ''
    expect(relayAddr, 'relay ws address').to.match(/\/ws\/p2p\//)

    harness = await startTwoNodeHarness({ clusterSize: CLUSTER_SIZE, extraConfig: { strandReactivity: { enabled: true } }, cohortRefusal: true })
    const shared = await harness.openSharedStrand()
    strandId = shared.strandId
    aStrandPeer = harness.nodeA.node.getStrand(strandId).libp2pNode.peerId.toString()
    bStrandPeer = harness.nodeB.node.getStrand(strandId).libp2pNode.peerId.toString()
    const ws = (n: any): string => (n.getControlNode()?.getMultiaddrs() ?? []).map((m: any) => m.toString()).find((a: string) => a.includes('/ip4/127.0.0.1/') && a.includes('/ws')) ?? ''
    aCtlAddr = ws(harness.nodeA.node)
    bCtlAddr = ws(harness.nodeB.node)
    console.log(`[vrr] order=${ORDER.join('')} cap=${CAP_MS}ms ctlDelay=${CTL_DELAY_MS}ms withhold=${String(WITHHOLD)} strand=${strandId} A.strand=${aStrandPeer.slice(-6)} B.strand=${bStrandPeer.slice(-6)}`)
  })

  after(async function () {
    this.timeout(ms(120_000))
    for (const n of live) { try { await n.stop() } catch { /* idempotent */ } }
    try { await harness?.stop() } catch { /* idempotent */ }
    try { await relay?.stop() } catch { /* idempotent */ }
    if (results.length > 0) {
      console.log('[vrr] RESULTS (ms from restart; null = never within the cap)')
      console.log('[vrr] leg arm join savedBeforeStop importedAtLaunch ctlAtLaunch start launch ctl member(dir) writable verdict')
      for (const r of results) {
        console.log(`[vrr] ${r.leg} ${r.arm} ${r.joinMs} ${r.savedMembersBeforeStop} ${r.importedMembersAtLaunch} ${r.ctlSiblingsAtLaunch} ${r.startMs} ${r.launchMs} ${r.ctlMs} ${r.memberMs}(${r.memberDir}) ${r.writableMs} ${r.verdict}${r.error ? ' ' + r.error : ''}`)
      }
      console.log(`[vrr] JSON ${JSON.stringify(results)}`)
    }
  })

  /** The FRET entries (other than self) in a saved or live table that carry a signed address record and name A or B. */
  function membersWithRecords (table: any): number {
    const entries: any[] = table?.entries ?? []
    return entries.filter((e) => (e.id === aStrandPeer || e.id === bStrandPeer) && e.addressRecord !== undefined).length
  }

  /** The Voter app's node options (workflows buildCadreNodeOptions, role 'voter'), on Node transports. */
  async function voterOptions (o: { privateKey: any, storage: Map<string, any>, slots: Record<'owners' | 'peers' | 'state', MemorySlot>, persistState: boolean, gater: any }): Promise<any> {
    const { memoryNodeStorage } = await import('@optimystic/db-p2p')
    const { webSockets } = await import('@libp2p/websockets')
    const { circuitRelayTransport } = await import('@libp2p/circuit-relay-v2')
    const { createEdgeReaderRefusal, EDGE_READER_PROTOCOL } = await import('../src/network/edge-reader-refusal.js')
    const { registerVoteTorrentFunctions } = await import('../src/database/initialize.js')
    const partyId = harness!.partyId
    const refusal = createEdgeReaderRefusal()
    const trustedOwners = await cadre.PersistentTrustedOwnerStore.open(o.slots.owners, partyId)
    const bootstrapPeers = await cadre.PersistentBootstrapPeerStore.open(o.slots.peers, partyId)
    const strandNetworkState = o.persistState ? await cadre.PersistentStrandNetworkStateStore.open(o.slots.state, partyId) : undefined
    return {
      privateKey: o.privateKey,
      controlNetwork: { partyId, bootstrapNodes: [relayAddr] },
      ...(strandNetworkState ? { strandNetworkState: { store: strandNetworkState } } : {}),
      trustedOwners: { store: trustedOwners },
      bootstrapPeers: { store: bootstrapPeers },
      nodeClass: 'device',
      requireSignedSchemas: false,
      strandFilter: { mode: 'all' },
      storage: {
        open: async (scope: string) => {
          let s = o.storage.get(scope)
          if (!s) { s = memoryNodeStorage(); o.storage.set(scope, s) }
          return s
        }
      },
      strandClusterSize: CLUSTER_SIZE,
      network: {
        controlCohort: { strandAddrRefreshMs: STRAND_ADDR_REFRESH_MS },
        transports: [webSockets(), circuitRelayTransport({ reservationConcurrency: 1 })],
        relayAddrs: [relayAddr],
        requireRelay: false,
        connectionGater: o.gater
      },
      hibernation: { enabled: false },
      strandReactivity: { enabled: true },
      strandCohortRefusal: refusal.hook,
      strandDatabaseSetup: registerVoteTorrentFunctions,
      controlCohortRefusal: refusal.control,
      edgeReaderProtocol: EDGE_READER_PROTOCOL,
      ...(WITHHOLD ? { withholdStrandAddrs: true } : {})
    }
  }

  /** A gater that refuses the listed control peer ids while closed. Strand peer ids differ, so strands are untouched. */
  function controlGate (): { gater: any, close: (ids: string[]) => void, open: () => void } {
    const blocked = new Set<string>()
    const deny = async (peerId: any): Promise<boolean> => blocked.has(String(peerId))
    return {
      gater: {
        denyDialMultiaddr: async () => false,
        denyDialPeer: deny,
        denyOutboundEncryptedConnection: deny,
        denyInboundEncryptedConnection: deny
      },
      close: (ids) => { for (const id of ids) blocked.add(id) },
      open: () => { blocked.clear() }
    }
  }

  /** The harness's joiner addStrand (two-node-strand.ts rawOpen): the real schema, no first-sync block. */
  function strandCfg (): any {
    return {
      strandRow: { Id: strandId, MemberPrivateKey: null, Type: 'o', FounderOwnerKey: null, FounderPeerId: null },
      sAppConfig: { id: HARNESS_SAPP_ID, version: '1.0.0', schema: VOTETORRENT_INNER_DDL, schemaVersion: VOTETORRENT_SCHEMA_VERSION, latencyHint: 'interactive' },
      founder: false,
      awaitFirstSync: false
    }
  }

  async function runLeg (leg: number, arm: 'N' | 'S'): Promise<LegResult> {
    const { CadreNode } = cadre
    const { generateKeyPair } = await import('@libp2p/crypto/keys')
    const { multiaddr } = await import('@multiformats/multiaddr')
    const privateKey = await generateKeyPair('Ed25519')
    const storage = new Map<string, any>()
    const slots = { owners: new MemorySlot(), peers: new MemorySlot(), state: new MemorySlot() }
    const persistState = arm === 'S'
    const aCtl = harness!.nodeA.peerId
    const bCtl = harness!.nodeB.peerId

    // --- Join (gate open), as a phone that scanned a join code.
    const g1 = controlGate()
    const t0 = Date.now()
    let v: any = new CadreNode(await voterOptions({ privateKey, storage, slots, persistState, gater: g1.gater }))
    live.push(v)
    await v.start()
    const vId = v.peerId.toString()
    const { encoded } = await harness!.nodeA.node.createCadreInvitation({ uses: 1, expiresInMs: 15 * 60_000 })
    await v.redeemCadreInvitation(cadre.decodeCadreInvitation(encoded))
    for (const deadline = Date.now() + ms(60_000); !(await harness!.nodeA.node.isAuthorizedMember(vId)); await sleep(250)) {
      if (Date.now() > deadline) throw new Error(`leg ${leg}: A never saw the voter as a member`)
    }
    await v.addStrand(strandCfg())
    await v.whenStrandWritable(strandId, { timeoutMs: ms(180_000) })
    const joinMs = Date.now() - t0

    // --- Stay until this node's strand network state (whichever store it has) holds a member's signed record.
    let saved = 0
    for (const deadline = Date.now() + ms(60_000); Date.now() < deadline; await sleep(500)) {
      saved = membersWithRecords(v.getStrandNetworkStateStore()?.load(strandId)?.fretTable)
      if (saved > 0) break
    }
    await sleep(5000)
    saved = membersWithRecords(v.getStrandNetworkStateStore()?.load(strandId)?.fretTable)
    await v.stop()
    live.splice(live.indexOf(v), 1)
    await sleep(3000)

    // --- Restart: same key, storage and slots. The control gate refuses A and B until the strand has launched.
    const g2 = controlGate()
    g2.close([aCtl, bCtl])
    const r0 = Date.now()
    v = new CadreNode(await voterOptions({ privateKey, storage, slots, persistState, gater: g2.gater }))
    live.push(v)
    const result: LegResult = {
      leg, arm, joinMs, savedMembersBeforeStop: saved, importedMembersAtLaunch: 0, ctlSiblingsAtLaunch: 0,
      startMs: 0, launchMs: 0, ctlMs: null, memberMs: null, memberDir: null, writableMs: null, verdict: 'stuck'
    }
    try {
      await v.start()
      result.startMs = Date.now() - r0
      // The app's re-attach: NetworksEngine.open seeds the strand with the network's relays, then addStrand.
      await v.recordCarriedStrandAddrs(strandId, [relayAddr])
      const ctlPeers = (): string[] => (v.getControlNode()?.getConnections() ?? []).map((c: any) => c.remotePeer.toString())
      result.ctlSiblingsAtLaunch = ctlPeers().filter((p) => p === aCtl || p === bCtl).length
      await v.addStrand(strandCfg())
      for (const deadline = Date.now() + ms(60_000); !v.getStrand(strandId)?.libp2pNode; await sleep(50)) {
        if (Date.now() > deadline) throw new Error('strand node never launched')
      }
      result.launchMs = Date.now() - r0
      const strandNode = v.getStrand(strandId).libp2pNode
      try { result.importedMembersAtLaunch = membersWithRecords(strandNode.services?.fret?.exportTable?.()) } catch { /* no FRET */ }

      // Control siblings arrive after the launch (+ CTL_DELAY_MS): the gate opens and V dials both at once.
      let stopWatch = false
      const ctlNode = v.getControlNode()
      const arrival = (async () => {
        for (const until = Date.now() + CTL_DELAY_MS; Date.now() < until && !stopWatch;) await sleep(100)
        g2.open()
        if (!stopWatch) await Promise.allSettled([aCtlAddr, bCtlAddr].map(async (a) => ctlNode.dial(multiaddr(a))))
      })()
      const watch = (async () => {
        while (!stopWatch) {
          if (result.ctlMs === null && ctlPeers().some((p) => p === aCtl || p === bCtl)) result.ctlMs = Date.now() - r0
          const sNode = v.getStrand(strandId)?.libp2pNode
          const first = result.memberMs === null
            ? (sNode?.getConnections() ?? []).find((c: any) => [aStrandPeer, bStrandPeer].includes(c.remotePeer.toString()))
            : undefined
          if (first !== undefined) {
            result.memberMs = Date.now() - r0
            result.memberDir = String(first.direction)
          }
          await sleep(100)
        }
      })()
      try {
        await v.whenStrandWritable(strandId, { timeoutMs: Math.max(1000, CAP_MS - (Date.now() - r0)) })
        result.writableMs = Date.now() - r0
        result.verdict = 'writable'
      } catch (err) {
        result.error = (err as Error).name
      } finally {
        stopWatch = true
        await watch
        await arrival
      }
    } catch (err) {
      result.error = `${(err as Error).name}: ${(err as Error).message}`.slice(0, 160)
    } finally {
      try { await v.stop() } catch { /* best effort */ }
      live.splice(live.indexOf(v), 1)
    }
    console.log(`[vrr] leg ${leg} arm=${arm} voter=${vId.slice(-6)} ${JSON.stringify(result)}`)
    return result
  }

  ORDER.forEach((arm, i) => {
    it(`VRR-${i + 1} arm ${arm === 'S' ? 'S (saved strand network state)' : 'N (no store)'}: restart -> strand writable`, async function () {
      const r = await runLeg(i + 1, arm)
      results.push(r)
      if (arm === 'S') {
        expect(r.verdict, `leg ${i + 1} (S) writable within ${CAP_MS} ms`).to.equal('writable')
      }
    })
  })
})
