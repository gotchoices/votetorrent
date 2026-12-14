/**
 * relay-homecoming.ts — move a node back to a relay it prefers once that relay is reachable again.
 *
 * Why (T4 step 4c, leg H4c): cadre-core's relay supervisor re-drives a reservation only when the node holds
 * NO reservation through any relay in its list. A node whose first-choice relay goes down moves to the next
 * one and then stays there after the first choice comes back, so load drifts to the relays that stayed up and
 * the rendezvous-hash order (`relay-order.ts`) stops spreading it.
 *
 * This loop runs beside cadre-core's supervisor and only ever acts when that supervisor reports a settled
 * reservation. On each tick, if the node holds a reservation only through relays it ranks below position p:
 *
 *  1. it checks that relay p is reachable and offers the relay protocol (`probe`), and stops there if not;
 *  2. it releases every relay it holds below p. cadre-core gives a control node ONE circuit listener, so a
 *     node that holds a reservation has no free slot for a second one: asking relay p while still held
 *     elsewhere is refused locally ("holds no pending circuit reservation", T4 step 4d leg H4h, 3 of 3).
 *     libp2p frees a reservation only when its connection closes, so releasing closes that connection;
 *  3. it asks for a reservation through relay p alone (`reserve([relays[p]])`), then ALWAYS hands the full
 *     list back (`reserve(relays)`), so a failed move falls back at once to whichever relay still answers.
 *
 * The node is unreachable between steps 2 and 3, about one reservation round trip. A refused or failed
 * attempt backs off per relay, doubling from `checkMs` up to `maxBackoffMs`, so a relay that is down, full or
 * refusing this node costs one probe (or one move) per backoff.
 *
 * Every node-facing action goes through a {@link RelayHomecomingPort}, so this module imports nothing from
 * cadre-core or libp2p; the vt daemon (and later the apps) build the port over their CadreNode.
 */
import { relayKey } from './relay-order.js'

// the peer-id key the homecoming compares relays by, for ports that match relays to circuit addresses
export { relayKey }

export const RELAY_HOMECOMING_CHECK_MS = 60_000
export const RELAY_HOMECOMING_MAX_BACKOFF_MS = 15 * 60_000
export const RELAY_HOMECOMING_JITTER = 0.2

export interface RelayHomecomingPort {
  /** True when the node's own relay supervisor holds a reservation and is not driving one. */
  settled(): boolean
  /** The relay multiaddrs a live circuit address of this node goes through, in any order. */
  heldRelays(): string[]
  /** Reserve through exactly this list (CadreNode.reserveRelays); true when a reservation through it is held. */
  reserve(addrs: string[]): Promise<boolean>
  /** Close this node's connections to the relay, which releases its reservation there. */
  release(addr: string): Promise<void>
  /** True when the relay is reachable and offers the circuit relay (hop) protocol; holds no reservation. */
  probe(addr: string): Promise<boolean>
}

export type RelayHomecomingOutcome =
  | { kind: 'idle'; reason: 'one-relay' | 'unsettled' | 'none-held' | 'home' | 'backoff' | 'stopped' }
  | { kind: 'moved'; to: number; released: number[] }
  | { kind: 'stayed'; tried: number[] }

export interface RelayHomecomingOptions {
  checkMs?: number
  maxBackoffMs?: number
  jitter?: number
  now?: () => number
  random?: () => number
  onOutcome?: (outcome: RelayHomecomingOutcome) => void
}

export interface RelayHomecoming {
  /** One tick, as the timer runs it; exported for tests and for a caller that wants a check now. */
  tick(): Promise<RelayHomecomingOutcome>
  stop(): void
}

/** Positions (into `relays`) of the relays in `held`, ascending; relays not in the list are ignored. */
export function heldPositions(relays: readonly string[], held: readonly string[]): number[] {
  const keys = relays.map(relayKey)
  const heldKeys = new Set(held.map(relayKey))
  return keys.flatMap((k, i) => (heldKeys.has(k) ? [i] : []))
}

export function superviseRelayHomecoming(
  relays: readonly string[],
  port: RelayHomecomingPort,
  opts: RelayHomecomingOptions = {}
): RelayHomecoming {
  const list = [...relays]
  const checkMs = Math.max(1, opts.checkMs ?? RELAY_HOMECOMING_CHECK_MS)
  const maxBackoffMs = Math.max(checkMs, opts.maxBackoffMs ?? RELAY_HOMECOMING_MAX_BACKOFF_MS)
  const jitter = Math.min(0.5, Math.max(0, opts.jitter ?? RELAY_HOMECOMING_JITTER))
  const now = opts.now ?? Date.now
  const random = opts.random ?? Math.random
  // per position: when it may be tried again, and the wait after its next failure
  const retryAt = new Map<number, number>()
  const backoff = new Map<number, number>()
  let stopped = false
  let running: Promise<RelayHomecomingOutcome> | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  const fail = (p: number): void => {
    const wait = backoff.get(p) ?? checkMs
    retryAt.set(p, now() + wait)
    backoff.set(p, Math.min(wait * 2, maxBackoffMs))
  }
  const succeed = (p: number): void => {
    retryAt.delete(p)
    backoff.delete(p)
  }

  const once = async (): Promise<RelayHomecomingOutcome> => {
    if (stopped) return { kind: 'idle', reason: 'stopped' }
    if (list.length < 2) return { kind: 'idle', reason: 'one-relay' }
    if (!port.settled()) return { kind: 'idle', reason: 'unsettled' }
    const held = heldPositions(list, port.heldRelays())
    if (held.length === 0) return { kind: 'idle', reason: 'none-held' }
    const best = held[0] as number
    if (best === 0) return { kind: 'idle', reason: 'home' }
    const due = Array.from({ length: best }, (_, p) => p).filter((p) => (retryAt.get(p) ?? 0) <= now())
    if (due.length === 0) return { kind: 'idle', reason: 'backoff' }
    const tried: number[] = []
    for (const p of due) {
      if (stopped) break
      tried.push(p)
      const reachable = await port.probe(list[p] as string).catch(() => false)
      if (!reachable || stopped) {
        fail(p)
        continue
      }
      // free the one circuit slot: release every relay held below p before asking p
      const released = heldPositions(list, port.heldRelays()).filter((q) => q > p)
      for (const q of released) await port.release(list[q] as string).catch(() => undefined)
      let landed = false
      try {
        landed = await port.reserve([list[p] as string])
      } catch {
        landed = false
      } finally {
        // the full list goes back whatever happened, so the node keeps its fallback
        await port.reserve(list).catch(() => false)
      }
      const nowHeld = heldPositions(list, port.heldRelays())
      if (landed && nowHeld.includes(p)) {
        succeed(p)
        // a lower relay the full-list drive picked up again is released too
        const lower = nowHeld.filter((q) => q > p)
        for (const q of lower) await port.release(list[q] as string).catch(() => undefined)
        return { kind: 'moved', to: p, released: [...new Set([...released, ...lower])].sort((a, b) => a - b) }
      }
      fail(p)
      // the move failed after a release: the node is on its fallback again, so stop for this tick
      if (released.length > 0) break
    }
    return { kind: 'stayed', tried }
  }

  const tick = (): Promise<RelayHomecomingOutcome> => {
    running ??= once().finally(() => {
      running = null
    })
    return running
  }

  const schedule = (): void => {
    if (stopped) return
    const wait = Math.round(checkMs * (1 + (random() * 2 - 1) * jitter))
    timer = setTimeout(() => {
      void tick()
        .then((o) => opts.onOutcome?.(o))
        .catch(() => undefined)
        .finally(schedule)
    }, wait)
    ;(timer as { unref?: () => void }).unref?.()
  }
  schedule()

  return {
    tick,
    stop () {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
