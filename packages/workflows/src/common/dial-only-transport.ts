// dial-only-transport.ts — a libp2p transport with listening switched off (T4-phone). Kept apart from
// socket-ws-listener.ts and free of imports, so the shared node builder can use it without loading libp2p code
// into every module that loads the builder (the apps' jest runs load the builder through the voter barrel).
import type { Transport } from '@libp2p/interface'

/**
 * The same transport with listening switched off: it keeps every dial and never claims a listen address. For
 * the stock WebSocket transport on a phone, whose browser listener throws when libp2p asks it to listen.
 *
 * A write to `listenFilter` is dropped, never passed to the inner transport. cadre-core widens every transport
 * by writing `t.listenFilter = wrap(t.listenFilter)` and the same for `dialFilter` (http-path-transport.ts).
 * Passed through, that write would put the empty filter on the inner object itself, and `@libp2p/websockets`
 * answers `dialFilter` by calling `this.listenFilter`, so the transport would refuse every dial: a phone with the
 * relay on reached no relay at all (device test 2026-12-24). Every other write goes to the inner transport.
 */
export function dialOnlyTransport<C>(factory: (components: C) => Transport): (components: C) => Transport {
  const noListen = (): [] => []
  return components => {
    const inner = factory(components)
    return new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === 'listenFilter') return noListen
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
      set(target, prop, value) {
        if (prop === 'listenFilter') return true
        return Reflect.set(target, prop, value)
      },
      defineProperty(target, prop, descriptor) {
        if (prop === 'listenFilter') return true
        return Reflect.defineProperty(target, prop, descriptor)
      },
    })
  }
}
