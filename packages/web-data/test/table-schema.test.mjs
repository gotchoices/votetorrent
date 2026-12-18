/**
 * table-schema.test.mjs -- pins the ONE table -> schema map (src/officer/table-schema.js).
 *
 *   M1  REGISTRATION_SCHEMA_OBJECTS equals the tables + views registration.qsql declares, both ways,
 *       and none of them is still declared in votetorrent.qsql.
 *   M2  every allowlisted intake name (OFFICER_SUBSCRIBED_TABLES, REGISTRATIONS_TABLES_READ,
 *       CAPABILITY_TABLES) maps to Registration; every other allowlisted name maps to the core schema.
 *   M3  against a real prepared local store, every allowlisted name resolves in the schema the map
 *       names, and the qualified spelling reads; a bare intake name does NOT resolve (the tripwire).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Database } from '@quereus/quereus';
import { prepareDb } from '@votetorrent/vote-engine/browser';
import {
	REGISTRATION_SCHEMA_NAME,
	REGISTRATION_SCHEMA_OBJECTS,
	isRegistrationTable,
	schemaNameForTable,
	qualifiedTableName,
	OFFICER_SUBSCRIBED_TABLES,
	REGISTRATIONS_TABLES_READ,
	CAPABILITY_TABLES,
} from '@votetorrent/web-data/officer';
import { workspacePath } from '../../../scripts/lib/source-paths.mjs';
import { stripSqlComments } from './lib/source-scan.mjs';

const CORE_QSQL = workspacePath('packages/vote-core', 'schema', 'votetorrent.qsql');
const REGISTRATION_QSQL = workspacePath('packages/vote-core', 'schema', 'registration.qsql');

/** @param {string} path */
function declaredObjects(path) {
	const names = [];
	for (const line of stripSqlComments(readFileSync(path, 'utf8')).split('\n')) {
		const m = /^\s*(?:table\s+([A-Za-z_]\w*)\s*\(|view\s+([A-Za-z_]\w*)\s+as\b)/.exec(line);
		if (m) names.push(m[1] ?? m[2]);
	}
	return names;
}

test('M1: REGISTRATION_SCHEMA_OBJECTS is exactly what registration.qsql declares, and votetorrent.qsql declares none of it', () => {
	const text = readFileSync(REGISTRATION_QSQL, 'utf8');
	assert.match(text, /declare\s+schema\s+Registration\b/, 'registration.qsql no longer declares the Registration schema');
	assert.equal(REGISTRATION_SCHEMA_NAME, 'Registration');
	const declared = declaredObjects(REGISTRATION_QSQL);
	assert.equal(declared.length, 18, 'the parser found a different number of declarations than the 7 views + 11 tables moved');
	assert.deepEqual([...declared].sort(), [...REGISTRATION_SCHEMA_OBJECTS].sort());
	assert.ok(Object.isFrozen(REGISTRATION_SCHEMA_OBJECTS));
	const core = new Set(declaredObjects(CORE_QSQL));
	assert.ok(core.size > 50, 'the core schema parse is vacuous');
	assert.deepEqual(REGISTRATION_SCHEMA_OBJECTS.filter((n) => core.has(n)), []);
});

test('M2: every allowlisted intake name maps to Registration; every other allowlisted name maps to the core schema', () => {
	const allowlisted = new Set([...OFFICER_SUBSCRIBED_TABLES, ...REGISTRATIONS_TABLES_READ, ...Object.values(CAPABILITY_TABLES).flat()]);
	const intake = [...allowlisted].filter((t) => REGISTRATION_SCHEMA_OBJECTS.includes(t)).sort();
	// The officer surface reads these four intake tables today; a growth here is fine, a silent loss is not.
	for (const t of ['AssociationRequest', 'AttestationChallenge', 'AuthorityIntakePolicy', 'RegistrationBridgeKey', 'RegistrationRequest']) {
		assert.ok(intake.includes(t), `${t} is no longer allowlisted, so this test no longer covers it`);
	}
	for (const t of intake) {
		assert.equal(isRegistrationTable(t), true, t);
		assert.equal(schemaNameForTable(t, 'main'), 'Registration', t);
		assert.equal(schemaNameForTable(t, 'App'), 'Registration', t);
		assert.equal(qualifiedTableName(t), `Registration.${t}`, t);
	}
	for (const t of [...allowlisted].filter((n) => !intake.includes(n))) {
		assert.equal(isRegistrationTable(t), false, t);
		assert.equal(schemaNameForTable(t, 'main'), 'main', t);
		assert.equal(schemaNameForTable(t, 'App'), 'App', t);
		assert.equal(qualifiedTableName(t), t, t);
	}
});

test('M3: on a real prepared local store every allowlisted name resolves in the mapped schema; a bare intake name does not', async () => {
	const db = new Database();
	await prepareDb(db);
	const core = db.schemaManager.getCurrentSchemaName();
	assert.equal(core, 'main');
	for (const t of OFFICER_SUBSCRIBED_TABLES) {
		assert.ok(db.schemaManager.getTable(schemaNameForTable(t, core), t), `${t} is not declared in ${schemaNameForTable(t, core)}`);
		// eslint-disable-next-line no-await-in-loop -- sequential against one handle
		const row = await db.prepare(`select count(*) as c from ${qualifiedTableName(t)}`).get({});
		assert.equal(row?.c, 0, t);
	}
	const intake = OFFICER_SUBSCRIBED_TABLES.filter((t) => isRegistrationTable(t));
	assert.ok(intake.length > 0);
	for (const t of intake) {
		assert.equal(db.schemaManager.getTable(core, t), undefined, `${t} is still declared in ${core}`);
		// eslint-disable-next-line no-await-in-loop -- sequential against one handle
		await assert.rejects(db.prepare(`select count(*) as c from ${t}`).get({}), /not found/, `bare ${t} resolved: the tripwire is gone`);
	}
});
