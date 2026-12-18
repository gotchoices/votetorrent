/**
 * table-schema.js -- the ONE map from a table name to the Quereus schema that declares it.
 *
 * Registration intake lives in a schema of its own, `Registration` (vote-core
 * `schema/registration.qsql`), so an external registration system can run intake
 * through the REST or filesystem bridges apart from the core app. Every other table
 * stays in the core schema: `App` on a network strand, `main` in a local store.
 *
 * No session schema path includes `Registration`, so a bare intake name fails to
 * resolve ("not found in schema path"). That is the intended tripwire: SQL must
 * qualify. The allowlists (`OFFICER_SUBSCRIBED_TABLES`, `TABLES_READ`,
 * `CAPABILITY_TABLES`) and the change notices keep BARE names, because screens
 * match changed tables by bare name; code that turns a listed name into SQL or a
 * schema lookup resolves it here.
 *
 * `REGISTRATION_SCHEMA_OBJECTS` is pinned against the `declare schema Registration`
 * block of registration.qsql by `test/table-schema.test.mjs`, in both directions.
 */

/** The intake schema's name, as `ensureRegistrationSchema` declares it. */
export const REGISTRATION_SCHEMA_NAME = 'Registration';

/** Every table and view `registration.qsql` declares (7 views, 11 tables). */
export const REGISTRATION_SCHEMA_OBJECTS = Object.freeze([
	'AssociationAttestationStaging',
	'AssociationDecision',
	'AssociationMatchMethod',
	'AssociationRequest',
	'AssociationRequestStaging',
	'AssociationRequestStatus',
	'AttestationChallenge',
	'AttestationVerdict',
	'AttestationVerdictResult',
	'AuthorityIntakePolicy',
	'ReassociationMode',
	'RegistrationBridgeKey',
	'RegistrationDecision',
	'RegistrationDecisionStatus',
	'RegistrationRequest',
	'RegistrationRequestIssuer',
	'RegistrationRequestStaging',
	'RegistrationRequestStatus',
]);

const REGISTRATION_SET = new Set(REGISTRATION_SCHEMA_OBJECTS);

/**
 * True when `table` is declared by the Registration schema.
 * @param {string} table
 * @returns {boolean}
 */
export function isRegistrationTable(table) {
	return REGISTRATION_SET.has(table);
}

/**
 * The schema that declares `table`: `Registration` for an intake object, otherwise
 * `coreSchemaName` (the handle's current schema: `main` locally, `App` on a strand).
 * @param {string} table
 * @param {string} coreSchemaName
 * @returns {string}
 */
export function schemaNameForTable(table, coreSchemaName) {
	return REGISTRATION_SET.has(table) ? REGISTRATION_SCHEMA_NAME : coreSchemaName;
}

/**
 * `table` as SQL must spell it: `Registration.X` for an intake object, the bare name
 * otherwise (a core table resolves through the handle's schema path). Identifier
 * only; the caller has already checked `table` against an allowlist.
 * @param {string} table
 * @returns {string}
 */
export function qualifiedTableName(table) {
	return REGISTRATION_SET.has(table) ? `${REGISTRATION_SCHEMA_NAME}.${table}` : table;
}
