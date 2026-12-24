// The Node side of the profiler catalog: the class patch sets live in @votetorrent/workflows/profiler
// (shared with the on-device profiler); here they get the node:crypto join-key hash.

import { createHash } from 'node:crypto'
import { classPatches, makeJoinKey } from '@votetorrent/workflows/profiler'

export { ownClassCat, protocolShort, skipOwnClass } from '@votetorrent/workflows/profiler'

/** 8 hex characters of SHA-256 over an id: joinable across processes, never the id itself. */
export const joinKey = makeJoinKey((text) => createHash('sha256').update(text, 'utf8').digest('hex'))

export const CLASS_PATCHES = classPatches(joinKey)
