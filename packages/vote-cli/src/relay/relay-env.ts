// relay.env: the one file every vt daemon takes as `--relay <relay.env>`. Same format as the lean
// rig (`RELAY_MULTIADDR=<addr>` on its own line), so an existing VT_LEAN_RELAY_ENV file still works.
// The file may hold up to RELAY_ENV_MAX lines of `RELAY_MULTIADDR=` (a relay pool): every line is
// shape-checked, two lines naming the same relay peer id are refused, and the first line stays the
// primary (`multiaddr`), so a one-line file reads exactly as before.
//
// A private relay address (loopback or LAN) and its peer id are secrets under the rig's
// relayIsPrivate rule, so no error here ever carries file content or the address: the message names
// the code only. A group- or other-writable file is refused outright, because whoever can write it
// can point every daemon at another relay.

import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'

export type RelayEnvCode = 'missing' | 'mode' | 'no-multiaddr' | 'shape' | 'duplicate' | 'too-many'

/** The most relays one relay.env may list. */
export const RELAY_ENV_MAX = 8

export class RelayEnvError extends Error {
  readonly code: RelayEnvCode

  constructor (code: RelayEnvCode) {
    super(`relay.env ${code}`)
    this.name = 'RelayEnvError'
    this.code = code
  }
}

const LINE = /^RELAY_MULTIADDR=(\S+)$/

/** The relay's own `multiaddr-shape` rule: leading `/`, a `/p2p/` segment, at most 256 chars, no whitespace. */
function hasMultiaddrShape (value: string): boolean {
  return value.startsWith('/') && value.includes('/p2p/') && value.length <= 256 && !/\s/.test(value)
}

/** The relay peer id of a bare relay address: its last `/p2p/<id>` segment. */
function relayIdOf (multiaddr: string): string {
  const parts = multiaddr.split('/p2p/')
  const last = parts[parts.length - 1] ?? ''
  const end = last.indexOf('/')
  return end === -1 ? last : last.slice(0, end)
}

/** Shape, count and distinct-peer-id checks shared by read and write; throws the code only. */
function checkRelayList (multiaddrs: readonly string[]): void {
  if (multiaddrs.length === 0) throw new RelayEnvError('no-multiaddr')
  if (multiaddrs.length > RELAY_ENV_MAX) throw new RelayEnvError('too-many')
  const ids = new Set<string>()
  for (const a of multiaddrs) {
    if (!hasMultiaddrShape(a)) throw new RelayEnvError('shape')
    const id = relayIdOf(a)
    if (ids.has(id)) throw new RelayEnvError('duplicate')
    ids.add(id)
  }
}

export interface RelayEnv {
  /** The first `RELAY_MULTIADDR=` line: the primary relay. */
  multiaddr: string
  /** Every `RELAY_MULTIADDR=` line in file order, the primary first. */
  multiaddrs: string[]
}

export function readRelayEnv (path: string): RelayEnv {
  let mode: number
  let text: string
  try {
    mode = statSync(path).mode
    text = readFileSync(path, 'utf8')
  } catch {
    throw new RelayEnvError('missing')
  }
  if ((mode & 0o022) !== 0) throw new RelayEnvError('mode')
  const multiaddrs: string[] = []
  for (const line of text.split('\n')) {
    // Same line rule as the one-relay reader: a line that is not `RELAY_MULTIADDR=<one token>` is skipped.
    const m = LINE.exec(line)
    if (m?.[1] !== undefined) multiaddrs.push(m[1])
  }
  checkRelayList(multiaddrs)
  return { multiaddr: multiaddrs[0]!, multiaddrs }
}

/** Write one `RELAY_MULTIADDR=<addr>` line per relay as a 0600 file, via a per-process temp file and rename. */
export function writeRelayEnv (path: string, multiaddr: string | readonly string[]): void {
  const list = typeof multiaddr === 'string' ? [multiaddr] : [...multiaddr]
  checkRelayList(list)
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, list.map((a) => `RELAY_MULTIADDR=${a}\n`).join(''), { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}
