/**
 * vote-sending-port.ts — the joined network's strand, as the narrow `VoteSendingPort` the send flow
 * Moved verbatim from `apps/VoteTorrentVoter/src/engines/vote-sending-port.ts` (phase 67 plan 22).
 * needs (spike 102, applied). Built by `EngineFactory` over the ALREADY-OPEN strand database, like
 * `strand-port-adapter.ts`: it imports no strand fabric and never closes the shared handle.
 *
 * The block commit goes through vote-engine's `commitPoolBlock` (one transaction: VoteBlock plus
 * every VoteBlockVoter row); the schema's CHECKs are the judge of the block, not this file.
 * `commitPoolBlock`'s result, including any `duplicateRegistrants` named after a duplicate-voter
 * failure, passes through untouched to the pool agent. `recordDispute` writes the VoteDispute row the
 * agent asks for after such a failure names this device's own registrant (vote-engine's
 * `recordVoteDispute`).
 *
 * Block timestamps: when the network requires them (`NumberRequiredTSAs >= 1`), the port asks each
 * timestamp authority's `proxy` for a token over the block while the commit runs, and stores the tokens
 * after the commit lands. A voter phone never calls a TSA's own url (it would see the voter's address).
 * Stamping is best effort: an authority server's sweeper stamps every block too, and a token failure
 * never fails the vote. `onStamp` hears how each landed block's stamping went, in counts and closed codes
 * only, so an app can log why a phone got no token.
 */
import type {Database, SqlValue} from '@quereus/quereus';
import {
  commitPoolBlock,
  readNetworkTimestampPolicy,
  recordVoteDispute,
  requestTimestampTokens,
  storeBlockTimestamps,
  voteBlockImprint,
  type TimestampFetch,
  type TimestampPolicy,
} from '@votetorrent/vote-engine/rn';
import type {PrimedVoteFacts, VoteSendingPort} from './vote-sending.js';

export const VOTE_SENDING_PORT_ENGINE = 'voteSendingPort';

/**
 * How one landed block's stamping went. `asked` is the number of authorities asked through their proxy,
 * `stored` the tokens written; `failed` names each failed request by the authority's index and the
 * client's closed code (`http-503`, `timeout`, `network`, `invalid-token:<check>`, ...). Never a url,
 * a cid or a token.
 */
export interface VoteStampReport {
  asked: number
  tokens: number
  stored: number
  failed: Array<{index: number, code: string}>
}

/** The bound on each proxy request; once the block lands, the commit waits at most this long for tokens. */
export const VOTE_STAMP_TIMEOUT_MS = 5000;

export interface VoteSendingPortOptions {
  /** HTTP for the timestamp proxies. Default: the global fetch, bound. `null` never stamps. */
  fetch?: TimestampFetch | null
  stampTimeoutMs?: number
  /** Called once per landed block on a network that requires timestamps. Its throw is ignored. */
  onStamp?: (report: VoteStampReport) => void
}

function defaultFetch(): TimestampFetch | null {
  const f = (globalThis as {fetch?: unknown}).fetch;
  if (typeof f !== 'function') return null;
  // bound: React Native's fetch throws when called unbound
  return ((url, init) => (f as (u: string, i: unknown) => ReturnType<TimestampFetch>).call(globalThis, url, init)) as TimestampFetch;
}

interface ProxyStamps {
  asked: number
  tokens: string[]
  failed: Array<{index: number, code: string}>
}

/** Tokens from the proxies over this block, or none. Never rejects. */
async function voterBlockStamps(
  policy: TimestampPolicy, scope: {electionId: string, electionRevision: number, ballotId: string, cid: string},
  fetch: TimestampFetch, timeoutMs: number,
): Promise<ProxyStamps> {
  const viaProxy = new Set(policy.authorities.flatMap((a, i) => (a.proxy !== null && a.anchor !== null ? [i] : [])));
  if (viaProxy.size === 0) return {asked: 0, tokens: [], failed: []};
  try {
    const got = await requestTimestampTokens(policy, voteBlockImprint(scope), {fetch, via: 'proxy', timeoutMs, only: viaProxy});
    return {asked: viaProxy.size, tokens: got.tokens, failed: got.failures.map(f => ({index: f.index, code: f.code}))};
  } catch {
    return {asked: viaProxy.size, tokens: [], failed: [{index: -1, code: 'unexpected'}]};
  }
}

async function first(db: Database, sql: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  for await (const row of db.eval(sql, params as Record<string, SqlValue>)) {
    return row as Record<string, unknown>;
  }
  return undefined;
}

/** Quereus's canonical datetime (ISO, seconds, no zone), the form the `now` context compares. */
function canonicalDatetime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

/**
 * What `prime` kept, per open strand database and election revision. In memory only: the key a vote is
 * encrypted to is never taken from phone storage, and a restarted app reads it again.
 */
const primedFacts = new WeakMap<Database, Map<string, PrimedVoteFacts>>();
const factsKey = (electionId: string, revision: number): string => JSON.stringify([electionId, revision]);

export function createVoteSendingPort(db: Database, options: VoteSendingPortOptions = {}): VoteSendingPort {
  const fetch = options.fetch === undefined ? defaultFetch() : options.fetch;
  const stampTimeoutMs = options.stampTimeoutMs ?? VOTE_STAMP_TIMEOUT_MS;
  const port: VoteSendingPort = {
    async prime(electionId, revision) {
      try {
        const jointPublicKey = await port.readElectionKey(electionId, revision);
        const closesAt = await port.readVotingClose(electionId, revision);
        if (jointPublicKey === null || closesAt === null) return;
        const kept = primedFacts.get(db) ?? new Map<string, PrimedVoteFacts>();
        kept.set(factsKey(electionId, revision), {jointPublicKey, closesAt});
        primedFacts.set(db, kept);
      } catch {
        // best effort: the send reads them itself
      }
    },
    primed(electionId, revision) {
      return primedFacts.get(db)?.get(factsKey(electionId, revision)) ?? null;
    },
    async readElectionKey(electionId, revision) {
      const row = await first(db, 'select JointPublicKey from ElectionKey where ElectionId = :e and ElectionRevision = :r', {e: electionId, r: revision});
      const key = row?.JointPublicKey;
      return typeof key === 'string' && key.length > 0 ? key : null;
    },
    async readVotingClose(electionId, revision) {
      const row = await first(db, 'select Timeline from ElectionRevision where ElectionId = :e and Revision = :r', {e: electionId, r: revision});
      try {
        const closes = (JSON.parse(String(row?.Timeline)) as {accruingVotes?: unknown}).accruingVotes;
        return typeof closes === 'number' && Number.isFinite(closes) ? closes : null;
      } catch {
        return null;
      }
    },
    async commit(block, ballot, signatures, nowMs) {
      const scope = {electionId: ballot.electionKey.electionId, electionRevision: ballot.electionKey.revision, ballotId: ballot.ballotId, cid: block.cid};
      // The policy is read before the commit's BEGIN, so no read runs inside its transaction; the token
      // requests then run alongside the commit.
      const policy = fetch === null ? null : await readNetworkTimestampPolicy(db).catch(() => null);
      const stamping = fetch !== null && policy !== null && policy.required > 0
        ? voterBlockStamps(policy, scope, fetch, stampTimeoutMs)
        : null;
      const result = await commitPoolBlock(db, block, ballot, signatures, {nowMs, now: canonicalDatetime(nowMs)});
      if (result.ok && stamping !== null) {
        const got = await stamping;
        const stored = got.tokens.length > 0 ? await storeBlockTimestamps(db, scope.electionId, scope.cid, got.tokens).catch(() => 0) : 0;
        try {
          options.onStamp?.({asked: got.asked, tokens: got.tokens.length, stored, failed: got.failed});
        } catch { /* a listener never touches the vote */ }
      }
      return result;
    },
    async recordDispute(block, ballot, signature, nowMs) {
      return await recordVoteDispute(db, block, ballot, signature, {now: canonicalDatetime(nowMs)});
    },
    async findRecordedVote(electionId, ballotId, registrantId) {
      const row = await first(db, 'select BlockCid from VoteBlockVoter where ElectionId = :e and BallotId = :b and RegistrantId = :reg', {e: electionId, b: ballotId, reg: registrantId});
      return typeof row?.BlockCid === 'string' ? row.BlockCid : null;
    },
  };
  return port;
}
