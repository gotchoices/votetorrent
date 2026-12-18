/**
 * turnout-source.js -- the hand-off between the peer boot (which holds the
 * strand read handle) and the page (which shows ballots cast so far), 56-31.
 *
 * The boot registers ONE reader for the network it serves once it has
 * STARTED, and removes it when it stops; the page asks `countTurnout`. The
 * reader runs `readNetworkTurnout` against the strand read handle, so the
 * count comes from the network and no vote block is stored in the browser
 * (user decision 2026-11-13, "Count on the network").
 *
 * A page-global holder rather than a value threaded through the boot result:
 * the boot result's shape is pinned by its own tests and the page reads
 * turnout from a different component than the one that owns the boot. Only
 * one boot runs per page, and a reader registered for another network is
 * never used.
 *
 * The reader may also return `disputed`: the disputed voters per ballot (a
 * ballot id and a count, never a voter). It is passed on only when it is a
 * well-formed list; otherwise the turnout is still counted and `disputed` is
 * left out, so a bad figure is never shown.
 *
 * Never throws; a failure is reported by its error NAME only.
 */

/** @typedef {{ ballotId: string, disputed: number }} DisputedBallot */
/** @typedef {{ votes: number, blocks: number, disputed?: ReadonlyArray<DisputedBallot> }} TurnoutRead */
/** @typedef {{ state: 'counted', votes: number, blocks: number, disputed?: ReadonlyArray<DisputedBallot> } | { state: 'unavailable', errorName: string | null }} TurnoutCount */

/** @type {{ networkHash: string, read: (electionId: string) => Promise<TurnoutRead> } | null} */
let current = null;

/**
 * A copy of `list` when every entry is a non-empty ballot id with a positive
 * count, else `null`.
 * @param {unknown} list
 * @returns {ReadonlyArray<DisputedBallot> | null}
 */
function disputedList(list) {
	if (!Array.isArray(list)) return null;
	/** @type {DisputedBallot[]} */
	const out = [];
	for (const d of list) {
		const ballotId = d?.ballotId;
		const disputed = Number(d?.disputed);
		if (typeof ballotId !== 'string' || ballotId === '' || !Number.isSafeInteger(disputed) || disputed <= 0) return null;
		out.push(Object.freeze({ ballotId, disputed }));
	}
	return Object.freeze(out);
}

/**
 * @param {string} networkHash
 * @param {(electionId: string) => Promise<TurnoutRead>} read
 * @returns {() => void} unregister (a no-op once another reader replaced this one)
 */
export function registerTurnoutReader(networkHash, read) {
	const entry = { networkHash, read };
	current = entry;
	return () => {
		if (current === entry) current = null;
	};
}

/**
 * @param {string} networkHash
 * @param {string} electionId
 * @returns {Promise<TurnoutCount>}
 */
export async function countTurnout(networkHash, electionId) {
	const entry = current;
	if (!entry || entry.networkHash !== networkHash || typeof electionId !== 'string' || electionId === '') {
		return { state: 'unavailable', errorName: null };
	}
	try {
		const r = await entry.read(electionId);
		const votes = Number(r?.votes);
		const blocks = Number(r?.blocks);
		if (!Number.isSafeInteger(votes) || !Number.isSafeInteger(blocks) || votes < 0 || blocks < 0) {
			return { state: 'unavailable', errorName: 'TurnoutShapeError' };
		}
		const disputed = r?.disputed === undefined ? null : disputedList(r.disputed);
		return disputed === null ? { state: 'counted', votes, blocks } : { state: 'counted', votes, blocks, disputed };
	} catch (err) {
		const name = err && typeof (/** @type {any} */ (err).name) === 'string' ? /** @type {any} */ (err).name : 'Error';
		return { state: 'unavailable', errorName: name };
	}
}
