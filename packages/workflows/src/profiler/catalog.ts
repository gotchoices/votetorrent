// What the profiler instruments in each library, by patch-set id (the CLI's module-hooks MODULE_RULES
// and the device installer name the module each id is applied to). Category names are the report's
// columns: crypto.*, sql.*, txn.*, read.*, rpc.*, repo.*, cluster.*, storage, sync, cadre.*, net.*,
// timer, plus engine / workflow / core for our own packages.
//
// Portable: the join-key hash is injected (Node: node:crypto; device: the unwrapped native SHA-256),
// and both must give the same 8 hex characters of SHA-256 over the id, so keys join across a run's
// host daemons and its phones.

import type { Span, Tracer } from './tracer.js'
import type { ClassPatch, WrapSpec } from './wrap.js'

/** 8 hex characters of SHA-256 over an id, or undefined for a non-id. */
export type JoinKeyFn = (id: unknown) => string | undefined

/** A join-key function from a SHA-256-to-hex function. Never the id itself. */
export function makeJoinKey (sha256Hex: (text: string) => string): JoinKeyFn {
  return (id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) return undefined
    try {
      return sha256Hex(id).slice(0, 8)
    } catch {
      return undefined
    }
  }
}

function peer8Of (self: unknown): string {
  try {
    const id = (self as { peerId?: { toString(): string } } | null)?.peerId
    const s = id === undefined ? '' : id.toString()
    return s.length >= 8 ? s.slice(-8) : ''
  } catch {
    return ''
  }
}

type KeyFn = (args: ArrayLike<unknown>) => unknown

let joinKey: JoinKeyFn = () => undefined

function keyed (pick: KeyFn, withPeer: boolean): WrapSpec['onSpan'] {
  return (tracer: Tracer, span: Span, self: unknown, args: ArrayLike<unknown>) => {
    const k = joinKey(pick(args))
    if (k !== undefined) tracer.key(span, k, withPeer ? peer8Of(self) : '')
  }
}

const a0 = (args: ArrayLike<unknown>): any => args[0]
const actionIdOf = (args: ArrayLike<unknown>): unknown => a0(args)?.actionId
const firstActionIdOf = (args: ArrayLike<unknown>): unknown => a0(args)?.[0]?.actionId
const firstBlockOf = (args: ArrayLike<unknown>): unknown => a0(args)?.blockIds?.[0]
const recordHashOf = (args: ArrayLike<unknown>): unknown => a0(args)?.messageHash
const messageRecordHashOf = (args: ArrayLike<unknown>): unknown => a0(args)?.record?.messageHash

/** Tiny synchronous accessors not worth a span under '*'. */
const TINY = ['isValid', 'describe', 'committedRevision', 'committedActionId', 'hasUnsyncedChanges', 'getSelfId', 'getLibp2p', 'setLibp2p', 'getStatus', 'formatBatchStatuses']

/**
 * The class patch sets, keyed by patch-set id, with join keys hashed by `keyFn`. One process uses one
 * key function: a later call replaces it for every set built before.
 */
export function classPatches (keyFn: JoinKeyFn): Record<string, Record<string, ClassPatch>> {
  joinKey = keyFn
  return CLASS_PATCH_TABLE
}

const CLASS_PATCH_TABLE: Record<string, Record<string, ClassPatch>> = {
  'db-core': {
    NetworkTransactor: {
      prefix: 'NetworkTransactor',
      cat: 'txn.net',
      methods: '*',
      skip: TINY,
      per: {
        get: { cat: 'read.remote' },
        pend: { cat: 'rpc.pend' },
        pendMany: { cat: 'rpc.pend' },
        commit: { cat: 'rpc.commit' },
        commitMany: { cat: 'rpc.commit' },
        cancel: { cat: 'rpc.cancel' }
      }
    },
    TransactionCoordinator: { prefix: 'TransactionCoordinator', cat: 'txn.coord', methods: '*', skip: TINY },
    TransactionSession: { prefix: 'TransactionSession', cat: 'txn.session', methods: '*', skip: TINY },
    TransactionValidator: { prefix: 'TransactionValidator', cat: 'txn.validate', methods: '*', skip: TINY },
    Tree: { prefix: 'Tree', cat: 'txn.tree', methods: '*', skip: [...TINY, 'moveNext', 'movePrior', 'next', 'prior', 'at'] },
    Collection: { prefix: 'Collection', cat: 'txn.collection', methods: '*', skip: TINY },
    CacheSource: { prefix: 'CacheSource', cat: 'read.cache', methods: ['tryGet'] },
    TransactorSource: { prefix: 'TransactorSource', cat: 'read.source', methods: ['tryGet', 'transact'], per: { transact: { cat: 'txn.transact' } } }
  },
  'db-p2p': {
    RepoClient: {
      prefix: 'RepoClient',
      cat: 'rpc.repo',
      methods: ['get', 'pend', 'cancel', 'commit', 'pendMany', 'commitMany'],
      per: {
        get: { cat: 'read.remote', onSpan: keyed(firstBlockOf, true) },
        pend: { cat: 'rpc.pend', onSpan: keyed(actionIdOf, true) },
        pendMany: { cat: 'rpc.pend', onSpan: keyed(firstActionIdOf, true) },
        commit: { cat: 'rpc.commit', onSpan: keyed(actionIdOf, true) },
        commitMany: { cat: 'rpc.commit', onSpan: keyed(firstActionIdOf, true) },
        cancel: { cat: 'rpc.cancel' }
      }
    },
    ProtocolClient: { prefix: 'ProtocolClient', cat: 'net.rpc', methods: ['processMessage'] },
    ClusterClient: {
      prefix: 'ClusterClient',
      cat: 'rpc.cluster',
      methods: ['update', 'updateCarrying'],
      per: { update: { onSpan: keyed(recordHashOf, true) }, updateCarrying: { onSpan: keyed(recordHashOf, true) } }
    },
    ClusterService: {
      prefix: 'ClusterService',
      cat: 'cluster.serve',
      methods: ['processOperation', 'processRecord', 'checkRedirect'],
      per: { processRecord: { onSpan: keyed(messageRecordHashOf, false) } }
    },
    ClusterCoordinator: { prefix: 'ClusterCoordinator', cat: 'txn.cluster', methods: '*', skip: TINY },
    ClusterMember: { prefix: 'ClusterMember', cat: 'cluster.member', methods: '*', skip: TINY },
    CoordinatorRepo: {
      prefix: 'CoordinatorRepo',
      cat: 'repo.coord',
      methods: '*',
      skip: [...TINY, 'ageMs', 'nextPassSeq'],
      per: {
        get: { cat: 'repo.get', onSpan: keyed(firstBlockOf, false) },
        pend: { cat: 'repo.pend', onSpan: keyed(actionIdOf, false) },
        pendMany: { cat: 'repo.pend', onSpan: keyed(firstActionIdOf, false) },
        commit: { cat: 'repo.commit', onSpan: keyed(actionIdOf, false) },
        commitMany: { cat: 'repo.commit', onSpan: keyed(firstActionIdOf, false) },
        fetchBlockFromCluster: { cat: 'read.remote' },
        queryClusterForLatest: { cat: 'read.consult' },
        readRepairBlock: { cat: 'read.consult' },
        runHeldBlockConsult: { cat: 'read.consult' }
      }
    },
    RepoService: { prefix: 'RepoService', cat: 'repo.serve', methods: ['checkRedirect', 'runBatch', 'answerGet', 'responsiblePeerIds'] },
    SyncService: { prefix: 'SyncService', cat: 'sync', methods: '*', skip: [...TINY, 'start', 'stop'] },
    BlockStorage: { prefix: 'BlockStorage', cat: 'storage', methods: '*', skip: TINY },
    KvRawStorage: {
      prefix: 'KvRawStorage',
      cat: 'storage',
      methods: '*',
      skip: [...TINY, 'checkedId', 'checkedActionId', 'checkedRev'],
      per: { flush: { cat: 'storage.flush' }, whenDurable: { cat: 'storage.flush' } }
    },
    BlockTransferCoordinator: { prefix: 'BlockTransferCoordinator', cat: 'sync', methods: '*', skip: [...TINY, 'acquireSemaphore', 'releaseSemaphore', 'backoffMs'] },
    BlockTransferService: { prefix: 'BlockTransferService', cat: 'sync', methods: ['handleRequest', 'handlePush', 'resolveProof'] },
    BlockTransferClient: { prefix: 'BlockTransferClient', cat: 'sync', methods: ['pushBlocks'] }
  },
  quereus: {
    Database: {
      prefix: 'sql',
      cat: 'sql.exec',
      methods: ['exec', 'get', 'eval', 'prepare', '_commitTransaction', '_rollbackTransaction', 'runGlobalAssertions', '_flushDeferredMaintenance', 'runPostCommitWatchers', '_acquireExecMutex'],
      per: {
        // resolves once the database's exec mutex is held: the span is the time queued behind another
        // statement (P13), never the statement's own work
        _acquireExecMutex: { name: 'sql.mutex', cat: 'sync.lock' },
        exec: { name: 'sql.exec' },
        get: { name: 'sql.get' },
        eval: { name: 'sql.eval' },
        prepare: { name: 'sql.prepare', cat: 'sql.plan', mode: 'leaf' },
        _commitTransaction: { name: 'sql.commit', cat: 'sql.commit' },
        _rollbackTransaction: { name: 'sql.rollback', cat: 'sql.commit' },
        runGlobalAssertions: { name: 'sql.assertions', cat: 'sql.check' },
        _flushDeferredMaintenance: { name: 'sql.maintenance', cat: 'sql.maint' },
        runPostCommitWatchers: { name: 'sql.watchers', cat: 'sql.watch' }
      }
    },
    Statement: {
      prefix: 'stmt',
      cat: 'sql.exec',
      methods: ['run', 'get', 'all', 'compile'],
      per: {
        run: { name: 'sql.stmt.run' },
        get: { name: 'sql.stmt.get' },
        all: { name: 'sql.stmt.all' },
        compile: { name: 'sql.compile', cat: 'sql.plan', mode: 'leaf' }
      }
    }
  },
  'quereus-plugin-optimystic': {
    QuereusEngine: { prefix: 'QuereusEngine', cat: 'sql.engine', methods: '*', skip: TINY },
    OptimysticVirtualTable: { prefix: 'OptimysticVirtualTable', cat: 'sql.vtab', methods: '*', skip: TINY }
  },
  'cadre-core': {
    CadreNode: { prefix: 'CadreNode', cat: 'cadre', methods: '*', skip: TINY },
    ControlDatabase: { prefix: 'ControlDatabase', cat: 'cadre.control', methods: '*', skip: TINY },
    StrandDatabase: { prefix: 'StrandDatabase', cat: 'cadre.strand', methods: '*', skip: TINY },
    StrandInstanceManager: { prefix: 'StrandInstanceManager', cat: 'cadre.strand', methods: '*', skip: TINY },
    StrandFormationManager: { prefix: 'StrandFormationManager', cat: 'cadre.strand', methods: '*', skip: TINY },
    StrandAdmissionService: { prefix: 'StrandAdmissionService', cat: 'cadre.join', methods: '*', skip: TINY },
    MemberRedemptionHandler: { prefix: 'MemberRedemptionHandler', cat: 'cadre.join', methods: '*', skip: TINY },
    CadreInviteHandler: { prefix: 'CadreInviteHandler', cat: 'cadre.join', methods: '*', skip: TINY },
    PeerJoinBackfill: { prefix: 'PeerJoinBackfill', cat: 'sync', methods: '*', skip: TINY },
    PushFanoutService: { prefix: 'PushFanoutService', cat: 'sync', methods: '*', skip: TINY },
    HibernationManager: { prefix: 'HibernationManager', cat: 'sync', methods: '*', skip: TINY },
    StrandWakeService: { prefix: 'StrandWakeService', cat: 'sync', methods: '*', skip: TINY }
  },
  'libp2p-node': {
    Libp2p: { prefix: 'libp2p', cat: 'net.dial', methods: ['dial', 'dialProtocol'] }
  },
  // The phones' LevelDB (P12): rn-leveldb is synchronous JSI, so each call is timed exactly on the JS
  // thread, with key and value byte lengths (kv.* is a sized category). Every store over it goes
  // through these: optimystic's block, journal, KV and piece stores, the peer key, and Quereus's
  // LevelDB plugin. A batch's put/delete only stage in memory (kv.batch); LevelDB.write commits it.
  '@optimystic/rn-leveldb': {
    LevelDB: {
      prefix: 'LevelDB',
      cat: 'kv.get',
      methods: ['getStr', 'getBuf', 'put', 'delete', 'write', 'newIterator', 'close', 'merge'],
      per: {
        getStr: { mode: 'leaf', cat: 'kv.get' },
        getBuf: { mode: 'leaf', cat: 'kv.get' },
        put: { mode: 'leaf', cat: 'kv.put' },
        delete: { mode: 'leaf', cat: 'kv.put' },
        write: { mode: 'leaf', cat: 'kv.write' },
        newIterator: { mode: 'leaf', cat: 'kv.iter' },
        close: { mode: 'leaf', cat: 'kv.open' },
        merge: { mode: 'leaf', cat: 'kv.write' }
      }
    },
    LevelDBWriteBatch: {
      prefix: 'LevelDBWriteBatch',
      cat: 'kv.batch',
      methods: ['put', 'delete', 'close'],
      per: { put: { mode: 'leaf' }, delete: { mode: 'leaf' }, close: { mode: 'leaf' } }
    },
    LevelDBIterator: {
      prefix: 'LevelDBIterator',
      cat: 'kv.iter',
      methods: ['seek', 'seekToFirst', 'seekLast', 'valid', 'next', 'prev', 'keyBuf', 'keyStr', 'valueBuf', 'valueStr', 'compareKey', 'close'],
      per: Object.fromEntries(['seek', 'seekToFirst', 'seekLast', 'valid', 'next', 'prev', 'keyBuf', 'keyStr', 'valueBuf', 'valueStr', 'compareKey', 'close'].map((m) => [m, { mode: 'leaf' as const }]))
    }
  }
}

/** Category of a class of our own packages, by name: the vote pool gets its own column. */
export function ownClassCat (pkgCat: string, className: string): string {
  if (className === 'PoolAgent') return 'pool'
  return pkgCat
}

/** Classes of our own packages never wrapped (errors, tiny value types). */
export function skipOwnClass (className: string): boolean {
  return /Error$/.test(className)
}

/** A protocol id reduced to `<namespace>/<service>`: no network id, version or hash survives. */
export function protocolShort (protocol: unknown): string {
  if (typeof protocol !== 'string') return 'unknown'
  const parts = protocol.split('/').filter((p) => p.length > 0)
  const words = parts.filter((p) => /^[a-z][a-z-]{1,30}$/.test(p) && !/\d/.test(p))
  if (words.length === 0) return 'unknown'
  const ns = words[0] as string
  const svc = words[words.length - 1] as string
  return ns === svc ? ns : `${ns}/${svc}`
}
