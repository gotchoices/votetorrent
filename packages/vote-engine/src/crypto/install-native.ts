// src/crypto/install-native.ts — install the OpenSSL backends of `native-backends.ts` into both
// crypto seams of this process: `@optimystic/quereus-plugin-crypto` (schema digest and signature
// CHECKs) and this package's `crypto-backend` (envelope and block-cipher ECDH).
//
// Subpath `@votetorrent/vote-engine/native-crypto`. The caller passes the crypto module, so this
// file stays free of `node:` imports: the `vt` CLI passes Node's, a test may pass a fake. The apps
// install the same backends from their own polyfills/native-crypto.js, which adds the WebCrypto and
// noble-sha2 hooks a Hermes bundle needs.
//
// Both slots live on `globalThis` under `Symbol.for` keys, so one install covers every copy of the
// plugin and of this package loaded in the process. A refused install leaves noble in place.

import { setCryptoBackend as setPluginCryptoBackend } from '@optimystic/quereus-plugin-crypto'
import { setCryptoBackend as setEngineCryptoBackend } from './backend.js'
import {
  makePluginCryptoBackend,
  makePluginEcdsaVerifyMembers,
  makeVoteEngineBackend,
  type NodeStyleCrypto
} from './native-backends.js'

export type NativeInstallOutcome = 'installed' | 'refused' | 'skipped'

export interface NativeCryptoInstall {
  /** sha256, sha512, Ed25519 sign and verify behind the plugin. */
  plugin: NativeInstallOutcome
  /** P-256 and secp256k1 ECDSA verify behind `SignatureValid` / `SignatureValidP256`. */
  ecdsa: NativeInstallOutcome
  /** secp256k1 ECDH behind `ecdhX`. */
  ecdh: NativeInstallOutcome
  /** The self-check message of each refused install, by slot. */
  refusals: Partial<Record<'plugin' | 'ecdsa' | 'ecdh', string>>
}

/**
 * Install every native backend `qc` supports. Each install runs its seam's self-check against noble
 * first; a refusal keeps the previous backend and is reported, never thrown.
 */
export function installNativeCryptoBackends (qc: NodeStyleCrypto): NativeCryptoInstall {
  const refusals: NativeCryptoInstall['refusals'] = {}
  const attempt = (slot: 'plugin' | 'ecdsa' | 'ecdh', fn: () => void): NativeInstallOutcome => {
    try {
      fn()
      return 'installed'
    } catch (error) {
      refusals[slot] = error instanceof Error ? error.message : String(error)
      return 'refused'
    }
  }
  const pluginBackend = makePluginCryptoBackend(qc)
  const plugin = attempt('plugin', () => setPluginCryptoBackend(pluginBackend))
  // The ECDSA members go in as a second, larger install: a refusal throws before the slot changes,
  // so the members installed just above stay.
  const ecdsa: NativeInstallOutcome = plugin === 'installed'
    ? attempt('ecdsa', () => setPluginCryptoBackend({ ...pluginBackend, ...makePluginEcdsaVerifyMembers(qc) }))
    : 'skipped'
  const ecdh = attempt('ecdh', () => setEngineCryptoBackend(makeVoteEngineBackend(qc)))
  return { plugin, ecdsa, ecdh, refusals }
}

/** Restore noble in both seams (tests). */
export function uninstallNativeCryptoBackends (): void {
  setPluginCryptoBackend(undefined)
  setEngineCryptoBackend(undefined)
}

export type { NodeStyleCrypto } from './native-backends.js'
