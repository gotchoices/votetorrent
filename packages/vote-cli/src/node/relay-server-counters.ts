// relay-server-counters.ts: the relay's OWN counters for a vt daemon started with `--relay-server` (T4).
// Instrument only. It wraps, without changing their answers, the circuit-relay-v2 reservation store's
// `reserve` and the server's `handleConnect` on the control node and on every strand node that runs a
// relay service, and cadre-core's control-node admission check (`admitControlRelayReservation`), the
// same wrapper relay-only.mjs uses. `read()` reports counts and peerId8s only: never a full peer id or
// an address.

/** circuit-relay-v2 Status.OK: the protons enum is the string 'OK' (wire value 100); any other status is a refusal. */
const isOk = (status: unknown): boolean => status === 'OK' || status === 100
const STOP_PROTOCOL = '/libp2p/circuit/relay/0.2.0/stop'
const REFRESH_MS = 2_000

interface ReservationLike {
  limit?: { data?: unknown, duration?: unknown } | null
}
interface ReservationStoreLike {
  reservations: Map<unknown, ReservationLike> | { size: number, entries(): IterableIterator<[unknown, ReservationLike]> }
  maxReservations?: number
  reservationTtl?: number
  applyDefaultLimit?: boolean
  reserve: (...args: unknown[]) => { status: unknown }
}
interface RelayServerLike {
  reservationStore?: ReservationStoreLike
  handleConnect?: (...args: unknown[]) => Promise<unknown>
}
interface StreamLike {
  protocol?: string
  status?: string
}
interface ConnectionLike {
  streams?: StreamLike[]
}
interface Libp2pLike {
  services?: { relay?: RelayServerLike }
  getConnections?: () => ConnectionLike[]
}
interface CadreNodeLike {
  getControlNode?: () => Libp2pLike | undefined
  getStrands?: () => Iterable<{ libp2pNode?: Libp2pLike }> | Map<unknown, { libp2pNode?: Libp2pLike }> | undefined
  admitControlRelayReservation?: (peer: unknown) => Promise<boolean>
  listAuthorizedMembers?: (retry?: boolean) => Promise<ReadonlyArray<{ peerId: string }>>
  unauthorizedRelayReservations?: unknown
}

interface NodeCounters {
  reserveOk: number
  reserveRefused: number
  circuitsOpened: number
}

/** The counts of one relaying libp2p node (control or strand). */
export interface RelayNodeView {
  reservations: number
  limitedReservations: number
  /** The holders as peerId8 (last 8 chars), sorted. */
  holders: string[]
  maxReservations: number | null
  /** The store's reservation lifetime in ms (RELAY_SERVER_RESERVATION_TTL_MS when built by workflows). */
  reservationTtlMs: number | null
  applyDefaultLimit: boolean | null
  reserveOk: number
  reserveRefused: number
  circuitsOpened: number
  /** Open stop streams on this node now: one per circuit it is carrying. */
  circuitsOpen: number
}

export interface RelayServerView {
  control: RelayNodeView | null
  strands: RelayNodeView[]
  admissionAdmitted: number
  admissionRefused: number
  admissionInstrument: 'wrapped' | 'unavailable'
  /** Authorized members of this node's own cadre (self excluded); null when unreadable. */
  authorizedMembers: number | null
}

export interface RelayServerCounters {
  read(): Promise<RelayServerView>
  stop(): void
}

const id8 = (p: unknown): string => String(p).slice(-8)

function entriesOf(m: ReservationStoreLike['reservations']): Array<[unknown, ReservationLike]> {
  return [...(m as Map<unknown, ReservationLike>).entries()]
}

function strandNodesOf(node: CadreNodeLike): Libp2pLike[] {
  try {
    const s = node.getStrands?.()
    if (s === undefined || s === null) return []
    const list = s instanceof Map ? [...s.values()] : [...(s as Iterable<{ libp2pNode?: Libp2pLike }>)]
    return list.flatMap((i) => (i?.libp2pNode !== undefined ? [i.libp2pNode] : []))
  } catch {
    return []
  }
}

/** Wraps the relay services of `node` (control now, strands as they appear) and returns a reader. */
export function instrumentRelayServer(node: CadreNodeLike): RelayServerCounters {
  const counted = new WeakMap<object, NodeCounters>()
  let admitted = 0
  let refused = 0
  let admissionInstrument: RelayServerView['admissionInstrument'] = 'unavailable'
  if (typeof node.admitControlRelayReservation === 'function') {
    const original = node.admitControlRelayReservation.bind(node)
    node.admitControlRelayReservation = async (peer: unknown) => {
      const answer = await original(peer)
      if (answer) admitted++
      else refused++
      return answer
    }
    admissionInstrument = 'wrapped'
  }

  const wrap = (lp: Libp2pLike | undefined): void => {
    const relay = lp?.services?.relay
    const store = relay?.reservationStore
    if (relay === undefined || store === undefined || counted.has(relay)) return
    const c: NodeCounters = { reserveOk: 0, reserveRefused: 0, circuitsOpened: 0 }
    counted.set(relay, c)
    const reserve = store.reserve.bind(store)
    store.reserve = (...args: unknown[]) => {
      const r = reserve(...args)
      if (isOk(r?.status)) c.reserveOk++
      else c.reserveRefused++
      return r
    }
    if (typeof relay.handleConnect === 'function') {
      const connect = relay.handleConnect.bind(relay)
      relay.handleConnect = async (...args: unknown[]) => {
        c.circuitsOpened++
        return await connect(...args)
      }
    }
  }
  const refresh = (): void => {
    try {
      wrap(node.getControlNode?.())
    } catch {}
    for (const lp of strandNodesOf(node)) wrap(lp)
  }
  refresh()
  const timer = setInterval(refresh, REFRESH_MS)
  timer.unref?.()

  const view = (lp: Libp2pLike | undefined): RelayNodeView | null => {
    const relay = lp?.services?.relay
    const store = relay?.reservationStore
    if (relay === undefined || store === undefined) return null
    const entries = entriesOf(store.reservations)
    const c = counted.get(relay) ?? { reserveOk: 0, reserveRefused: 0, circuitsOpened: 0 }
    let circuitsOpen = 0
    try {
      for (const conn of lp?.getConnections?.() ?? []) {
        for (const s of conn.streams ?? []) if (s.protocol === STOP_PROTOCOL && (s.status === undefined || s.status === 'open')) circuitsOpen++
      }
    } catch {}
    return {
      reservations: entries.length,
      limitedReservations: entries.filter(([, r]) => r?.limit != null && (r.limit.data != null || r.limit.duration != null)).length,
      holders: entries.map(([p]) => id8(p)).sort(),
      maxReservations: typeof store.maxReservations === 'number' ? store.maxReservations : null,
      reservationTtlMs: typeof store.reservationTtl === 'number' ? store.reservationTtl : null,
      applyDefaultLimit: typeof store.applyDefaultLimit === 'boolean' ? store.applyDefaultLimit : null,
      ...c,
      circuitsOpen
    }
  }

  return {
    async read(): Promise<RelayServerView> {
      refresh()
      let authorizedMembers: number | null = null
      try {
        authorizedMembers = (await node.listAuthorizedMembers?.(false))?.length ?? null
      } catch {
        authorizedMembers = null
      }
      let control: RelayNodeView | null = null
      try {
        control = view(node.getControlNode?.())
      } catch {}
      return {
        control,
        strands: strandNodesOf(node).flatMap((lp) => {
          const v = view(lp)
          return v === null ? [] : [v]
        }),
        admissionAdmitted: admitted,
        admissionRefused: refused,
        admissionInstrument,
        authorizedMembers
      }
    },
    stop(): void {
      clearInterval(timer)
    }
  }
}
