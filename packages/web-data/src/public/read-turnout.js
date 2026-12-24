/**
 * read-turnout.js -- ballots cast so far, counted ON THE NETWORK (56-31, gap A
 * filled).
 *
 * USER DECISION 2026-11-13 ("Count on the network"): `VoteBlock` is AGGREGATE
 * (counts yes, rows no: a row carries the block's voter registrant ids and the
 * encrypted ballots). Its rows are NOT replicated into a visitor's browser:
 * this read runs against the page's strand read handle, and only two numbers
 * come back -- how many vote blocks are committed for the election's current
 * revision, and how many votes they hold (`sum(EntryCount)`).
 *
 * The select list is aggregate functions only (the query-shape gate holds it
 * to that, like D-14's key-release aggregate). The current revision is picked
 * in the WHERE clause, never in the select list (`selectListOf` refuses a
 * subquery there by design).
 *
 * NOT IN `PUBLIC_SUBSCRIBED_TABLES`: `subscribe.js` derives the replicated set
 * from the OTHER read modules; this one is deliberately left out, which is the
 * whole point of the decision above.
 *
 * DISPUTED VOTERS (schema 6, `VoteDispute`, AGGREGATE) are counted here too, on
 * the same handle and for the same reason: a row names a registrant, so rows
 * never reach the page. A disputed voter is one registrant whose devices sent
 * two different votes on one ballot; the tally keeps the first one recorded.
 * Only a count per ballot comes back. The select list is the ballot id (a
 * public row key: `Ballot` is PUBLIC) and `count(*)` over the DISTINCT
 * (ballot, registrant) pairs of the current revision, so a registrant who has
 * several dispute rows is one disputed voter. The registrant id appears only
 * inside the subquery and never leaves it.
 *
 * What the count does not re-check: the schema already refuses a dispute row
 * whose signature is not the registrant's own associated device's consent, and
 * the voter's device writes one only when its registrant's vote is recorded in
 * another block. The results engine's validation (R7) additionally requires
 * that recorded vote to be one it counts. A page that recounts nothing reports
 * the rows the network holds.
 */

import { assertPublicSafe, assertNoIdentifyingColumns } from '../classification.js';

const MODULE_LABEL = 'public/read-turnout.js';

export const TABLES_READ = Object.freeze(['VoteBlock', 'ElectionRevision', 'VoteDispute']);

export const PUBLIC_TURNOUT_SQL =
	'select count(*) as blocks, sum(EntryCount) as votes from VoteBlock where ElectionId = :electionId and ElectionRevision = (select max(Revision) from ElectionRevision where ElectionId = :electionId)';

/**
 * @typedef {object} PublicTurnout
 * @property {number} blocks - committed vote blocks for the current revision
 * @property {number} votes - votes in those blocks
 */

/**
 * @param {any} strandDb the strand read handle's database (NOT the page's local store)
 * @param {string} electionId
 * @returns {Promise<Readonly<PublicTurnout>>}
 */
export async function readNetworkTurnout(strandDb, electionId) {
	/** @type {any} */
	let row = null;
	for await (const r of strandDb.eval(PUBLIC_TURNOUT_SQL, { electionId })) {
		row = r;
		break;
	}
	const blocks = Number(row?.blocks ?? 0);
	const votes = Number(row?.votes ?? 0);
	return Object.freeze({
		blocks: Number.isSafeInteger(blocks) && blocks >= 0 ? blocks : 0,
		votes: Number.isSafeInteger(votes) && votes >= 0 ? votes : 0,
	});
}

export const PUBLIC_DISPUTED_SQL =
	'select BallotId, count(*) as disputed from (select distinct BallotId, RegistrantId from VoteDispute where ElectionId = :electionId and ElectionRevision = (select max(Revision) from ElectionRevision where ElectionId = :electionId)) group by BallotId';

/**
 * @typedef {object} PublicDisputedBallot
 * @property {string} ballotId
 * @property {number} disputed - voters of this ballot who sent two different votes
 */

/**
 * Disputed voters per ballot of the current revision, counted on the network.
 * A ballot with none is absent. Sorted by ballot id.
 *
 * @param {any} strandDb the strand read handle's database (NOT the page's local store)
 * @param {string} electionId
 * @returns {Promise<ReadonlyArray<Readonly<PublicDisputedBallot>>>}
 */
export async function readNetworkDisputed(strandDb, electionId) {
	/** @type {PublicDisputedBallot[]} */
	const out = [];
	for await (const r of strandDb.eval(PUBLIC_DISPUTED_SQL, { electionId })) {
		const ballotId = r?.BallotId;
		const disputed = Number(r?.disputed ?? 0);
		if (typeof ballotId !== 'string' || ballotId === '' || !Number.isSafeInteger(disputed) || disputed <= 0) continue;
		out.push(Object.freeze({ ballotId, disputed }));
	}
	out.sort((a, b) => (a.ballotId < b.ballotId ? -1 : a.ballotId > b.ballotId ? 1 : 0));
	return Object.freeze(out);
}

assertPublicSafe(TABLES_READ, MODULE_LABEL);
assertNoIdentifyingColumns(PUBLIC_TURNOUT_SQL, MODULE_LABEL);
assertNoIdentifyingColumns(PUBLIC_DISPUTED_SQL, MODULE_LABEL);
