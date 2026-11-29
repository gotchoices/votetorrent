/**
 * Phase 46-04 (D-04 / D-05) — read-time reconciliation of the two
 * independently-writable, `'mel'`-signed registration policy tables:
 * `ElectionRegistrationField` (field name x tier x requirement) and
 * `ElectionDisclosurePolicy` (selective field name -> audience).
 *
 * This is read-time DETECTION ONLY. It performs no writes, no signing, and
 * no engine calls — the screen that consumes `PolicyReconciliation` is the
 * one that fires the repair (a normal `'mel'`-signed engine call keyed on
 * the `fieldName` this module emits).
 *
 * THE CRITICAL FRAMING, STATED PLAINLY AND NOT HEDGED: there is NO FK and
 * NO cross-table CHECK between `ElectionDisclosurePolicy.FieldName` and
 * `ElectionRegistrationField`, and none is being added this phase. Both
 * tables validate only `ElectionId` existence, enum membership, and the
 * `'mel'` signature digest (`MutationValid`/`DeleteValid`).
 *
 * THESE STATES ARE REACHABLE. Concrete producers (verbatim from CONTEXT.md
 * D-04): a partial failure of the two non-atomic signed writes, a
 * non-cascading remove, a tier flip (a field moved away from `selective`
 * while its disclosure row survives), and any other writer — the voter
 * app, a second officer's device, direct engine use, P2P replication. This
 * module exists precisely because these two states can genuinely occur in
 * a live database, in production, regardless of UI shape — CONTEXT.md
 * withdrew an earlier, mistaken claim to the contrary after the user
 * challenged it. Only a cross-table schema CHECK would remove the
 * possibility structurally, and Deferred Ideas explicitly defers adding one.
 *
 * CASE-FOLDING RULE AND WHY: field names are compared case-insensitively,
 * mirroring `field-policy.ts`'s `publicFixedByLowerName` convention
 * (`packages/vote-engine/src/registration/field-policy.ts:98-105`), so that
 * a `District`/`district` mismatch is not reported as an inconsistency the
 * officer cannot explain. The emitted `fieldName` on every issue keeps its
 * STORED ORIGINAL CASING (never lower-cased) because it is the PK argument
 * the repair engine call (`removeElectionDisclosurePolicy` /
 * `addElectionDisclosurePolicy`) is keyed on — a folded name would produce
 * a repair call that finds no row.
 */


/** The `'mel'`-signed engine call a flagged row's repair maps to (D-05). */

// The bodies live in @votetorrent/workflows/authority (registration-policy.ts), verbatim, so the vt
// CLI's `registration-policy` read reports exactly the issues this screen renders.
export {
  reconcilePolicyState,
  type AudienceLessFieldIssue,
  type OrphanDisclosureIssue,
  type OrphanDisclosureReason,
  type PolicyReconciliation,
  type PolicyRepairAction
} from '@votetorrent/workflows/authority'
