/**
 * public-turnout.test.mjs -- 56-31: ballots cast so far, counted on the network.
 * The statement runs against the real schema, returns two numbers, selects
 * aggregates only, and its tables are never replicated to the page.
 *
 * Also the disputed-voter count per ballot (VoteDispute): the ballot id and a
 * count only, one per voter however many dispute rows that voter has, for the
 * current revision only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '@quereus/quereus';
import { prepareDb } from '@votetorrent/vote-engine/browser';
import { readNetworkTurnout, readNetworkDisputed, PUBLIC_TURNOUT_SQL, PUBLIC_DISPUTED_SQL, TABLES_READ } from '../src/public/read-turnout.js';
import { classOf, CLASS, selectListOf, assertNoIdentifyingColumns } from '../src/classification.js';
import { PUBLIC_SUBSCRIBED_TABLES } from '../src/public/subscribe.js';
import { selectItemsOf } from './lib/source-scan.mjs';

test('T1: the statement parses and runs on the real schema; no blocks reads as zero and zero', async () => {
	const db = new Database();
	try {
		await prepareDb(db);
		assert.deepEqual({ ...(await readNetworkTurnout(db, 'no-such-election')) }, { blocks: 0, votes: 0 });
	} finally {
		await db.close();
	}
});

test('T2: the two aggregates come back as numbers; a null sum or junk is zero, never NaN', async () => {
	/** @param {any} row */
	const fake = (row) => ({
		async *eval(/** @type {string} */ sql) {
			assert.equal(sql, PUBLIC_TURNOUT_SQL);
			if (row !== undefined) yield row;
		},
	});
	assert.deepEqual({ ...(await readNetworkTurnout(fake({ blocks: 2, votes: 7 }), 'el')) }, { blocks: 2, votes: 7 });
	assert.deepEqual({ ...(await readNetworkTurnout(fake({ blocks: 0, votes: null }), 'el')) }, { blocks: 0, votes: 0 });
	assert.deepEqual({ ...(await readNetworkTurnout(fake({ blocks: 'x', votes: -3 }), 'el')) }, { blocks: 0, votes: 0 });
	assert.deepEqual({ ...(await readNetworkTurnout(fake(undefined), 'el')) }, { blocks: 0, votes: 0 });
});

test('T3: the select list is aggregates only (counts yes, rows no), and the AGGREGATE table is never replicated to the page', () => {
	const items = selectItemsOf(PUBLIC_TURNOUT_SQL, selectListOf);
	assert.ok(items.length === 2);
	for (const item of items) assert.match(item, /^(count|sum)\s*\(/i, `a non-aggregate select item: ${item}`);
	// Control: the same check rejects a bare column.
	const mutant = PUBLIC_TURNOUT_SQL.replace('count(*) as blocks', 'VoterRegistrantIds');
	assert.ok(selectItemsOf(mutant, selectListOf).some((i) => !/^(count|sum)\s*\(/i.test(i)));
	assert.equal(classOf('VoteBlock'), CLASS.AGGREGATE);
	for (const t of ['VoteBlock', 'VoteBlockVoter']) assert.ok(!PUBLIC_SUBSCRIBED_TABLES.includes(t), `${t} is replicated to the page`);
	assert.deepEqual([...TABLES_READ], ['VoteBlock', 'ElectionRevision', 'VoteDispute']);
});

test('D1: the disputed statement parses and runs on the real schema; no disputes reads as an empty list', async () => {
	const db = new Database();
	try {
		await prepareDb(db);
		assert.deepEqual([...(await readNetworkDisputed(db, 'no-such-election'))], []);
	} finally {
		await db.close();
	}
});

test('D2: one count per ballot of the current revision, one per voter however many dispute rows', async () => {
	// The statement's semantics on Quereus, over two bare tables with the columns it reads (the real tables'
	// CHECKs need a full signed election; D1 runs the same text on the real schema).
	const db = new Database();
	try {
		await db.exec('create table ElectionRevision (ElectionId text, Revision integer, primary key (ElectionId, Revision))');
		await db.exec(
			'create table VoteDispute (ElectionId text, BallotId text, RegistrantId text, BlockCid text, ElectionRevision integer, primary key (ElectionId, BallotId, RegistrantId, BlockCid))',
		);
		await db.exec("insert into ElectionRevision values ('el', 1), ('el', 2), ('other', 1)");
		const rows = [
			['el', 'ballot-b', 'reg-1', 'cid-1', 2],
			['el', 'ballot-b', 'reg-1', 'cid-2', 2], // the same voter refused twice: still one disputed voter
			['el', 'ballot-b', 'reg-2', 'cid-3', 2],
			['el', 'ballot-a', 'reg-3', 'cid-4', 2],
			['el', 'ballot-a', 'reg-4', 'cid-5', 1], // an earlier revision: not counted
			['other', 'ballot-a', 'reg-5', 'cid-6', 1], // another election
		];
		for (const [e, b, r, c, v] of rows) {
			await db.exec('insert into VoteDispute values (:e, :b, :r, :c, :v)', { e, b, r, c, v });
		}
		assert.deepEqual(
			(await readNetworkDisputed(db, 'el')).map((d) => ({ ...d })),
			[
				{ ballotId: 'ballot-a', disputed: 1 },
				{ ballotId: 'ballot-b', disputed: 2 },
			],
		);
		assert.deepEqual([...(await readNetworkDisputed(db, 'nobody'))], []);
	} finally {
		await db.close();
	}
});

test('D3: the select list is the ballot id and a count, never a registrant; junk rows are dropped', async () => {
	const items = selectItemsOf(PUBLIC_DISPUTED_SQL, selectListOf);
	assert.deepEqual(items, ['BallotId', 'count(*) as disputed']);
	assertNoIdentifyingColumns(PUBLIC_DISPUTED_SQL, 'test');
	// Control: the same guard refuses the registrant id in the select list.
	assert.throws(() => assertNoIdentifyingColumns(PUBLIC_DISPUTED_SQL.replace('select BallotId,', 'select BallotId, RegistrantId,'), 'mutant'), /IdentifyingColumnError/);
	assert.equal(classOf('VoteDispute'), CLASS.AGGREGATE);
	assert.ok(!PUBLIC_SUBSCRIBED_TABLES.includes('VoteDispute'), 'VoteDispute is replicated to the page');
	/** @param {any[]} list */
	const fake = (list) => ({
		async *eval(/** @type {string} */ sql) {
			assert.equal(sql, PUBLIC_DISPUTED_SQL);
			yield* list;
		},
	});
	const junk = [{ BallotId: 'b', disputed: 3 }, { BallotId: '', disputed: 1 }, { BallotId: 'c', disputed: 0 }, { BallotId: 'd', disputed: 'x' }, { disputed: 2 }];
	assert.deepEqual((await readNetworkDisputed(fake(junk), 'el')).map((d) => ({ ...d })), [{ ballotId: 'b', disputed: 3 }]);
});
