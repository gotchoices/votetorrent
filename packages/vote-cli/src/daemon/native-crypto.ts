// OpenSSL behind the engine's crypto seams for this daemon process: the schema's signature CHECKs
// (`SignatureValid`, `SignatureValidP256`, Ed25519), the plugin's digests, and the envelope and
// block-cipher ECDH. Without it every one of those ran in pure-JS noble, though Node ships OpenSSL:
// 3-30x per call (see vote-engine src/crypto/native-backends.ts for the measurements and the
// strictness rules each native path keeps). The apps install the same backends at boot.
//
// `VT_NATIVE_CRYPTO=0` keeps noble, for A/B runs against the old path.

import * as nodeCrypto from 'node:crypto'
import {
  installNativeCryptoBackends,
  type NativeCryptoInstall,
  type NodeStyleCrypto
} from '@votetorrent/vote-engine/native-crypto'

export const NATIVE_CRYPTO_ENV = 'VT_NATIVE_CRYPTO'

/** Node's crypto module in the shape the engine's backends take. */
export function nodeStyleCrypto (): NodeStyleCrypto {
  return nodeCrypto as unknown as NodeStyleCrypto
}

/** Whether this process should install the native backends (`VT_NATIVE_CRYPTO` unset or not `0`). */
export function nativeCryptoWanted (env: NodeJS.ProcessEnv = process.env): boolean {
  return env[NATIVE_CRYPTO_ENV] !== '0'
}

/** Install, or report `off`; never throws (a refused slot stays on noble). */
export function installDaemonNativeCrypto (env: NodeJS.ProcessEnv = process.env): NativeCryptoInstall | 'off' {
  if (!nativeCryptoWanted(env)) return 'off'
  return installNativeCryptoBackends(nodeStyleCrypto())
}

/** One line for the daemon log: `VT-DAEMON-CRYPTO plugin=installed ecdsa=installed ecdh=installed`. */
export function formatNativeCryptoLine (outcome: NativeCryptoInstall | 'off'): string {
  if (outcome === 'off') return `VT-DAEMON-CRYPTO native=off`
  return `VT-DAEMON-CRYPTO plugin=${outcome.plugin} ecdsa=${outcome.ecdsa} ecdh=${outcome.ecdh}`
}
