// dial-only-transport.ts — a libp2p transport with listening switched off (T4-phone). Kept apart from
// socket-ws-listener.ts and free of imports, so the shared node builder can use it without loading libp2p code
// into every module that loads the builder (the apps' jest runs load the builder through the voter barrel).
import type { Transport } from '@libp2p/interface'

/**
 * The same transport with listening switched off: it keeps every dial and never claims a listen address. For
 * the stock WebSocket transport on a phone, whose browser listener throws when libp2p asks it to listen.
 */
export function dialOnlyTransport<C>(factory: (components: C) => Transport): (components: C) => Transport {
  return components => {
    const inner = factory(components)
    return new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === 'listenFilter') return () => []
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
}
