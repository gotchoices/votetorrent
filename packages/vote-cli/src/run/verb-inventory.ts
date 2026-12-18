// The REQUIREMENTS CLI-01 workflow inventory and the command-log coverage rule. The inventory is the 116
// workflow verbs the three landed role registries serve (officer 90, keyholder 7, voter 19), each mapped
// to a REQUIREMENTS CLI-01 / CONTEXT workflow or to the read a workflow needs. The daemon support verbs
// (built-in `verbs`, `readback`, `stop`, `clock-advance`, officer `capability`) are SUPPORT_VERBS. A registered verb the
// run never calls is NOT_IN_RUN with a reason. test/verb-coverage.spec.ts pins all three to the registries.

import { BUILTIN_VERBS_VERB, type Role } from '../ctl/protocol.js'
import { roleForLabel } from './daemon-launcher.js'

export type InventorySource = 'REQUIREMENTS CLI-01 + CONTEXT workflow coverage (locked)'

export type RunUse = 'workflow' | 'negative-control' | 'not-in-run'

export interface InventoryEntry {
  readonly workflow: string
  readonly role: Role
  readonly verb: string
  readonly source: InventorySource
  readonly runUse: RunUse
}

export interface SupportEntry {
  readonly role: Role | 'builtin'
  readonly verb: string
  readonly source: string
}

export interface NotInRunEntry {
  readonly role: Role
  readonly verb: string
  readonly reason: string
}

const SOURCE: InventorySource = 'REQUIREMENTS CLI-01 + CONTEXT workflow coverage (locked)'

function entry (workflow: string, role: Role, verb: string, runUse: RunUse = 'workflow'): InventoryEntry {
  return Object.freeze({ workflow, role, verb, source: SOURCE, runUse })
}

export const CLI01_VERB_INVENTORY: readonly InventoryEntry[] = Object.freeze([
  // officer, network (6)
  entry('found network', 'officer', 'found'),
  entry('join network', 'officer', 'join', 'not-in-run'),
  entry('mint join code', 'officer', 'mint'),
  entry('found network: owner setup', 'officer', 'owner-setup'),
  entry('found network: authority read', 'officer', 'authority-id'),
  entry('mint dashboard code', 'officer', 'dashboard-code'),
  // officer, election (5)
  entry('create election', 'officer', 'create-election'),
  entry('keyholder policy', 'officer', 'keyholder-policy'),
  entry('invite keyholders', 'officer', 'invite-keyholder'),
  entry('ballot submit', 'officer', 'ballot-submit'),
  entry('ballot sign', 'officer', 'task-sign'),
  // officer, intake (5)
  entry('enable encrypted intake', 'officer', 'enable-intake'),
  entry('peer sync', 'officer', 'peer-sync'),
  entry('approve registration', 'officer', 'approve'),
  entry('refuse registration', 'officer', 'refuse', 'negative-control'),
  entry('approve/refuse registration: request list', 'officer', 'registrations'),
  // officer, results (4)
  entry('release window', 'officer', 'release-window'),
  entry('tally', 'officer', 'tally'),
  entry('publish', 'officer', 'publish'),
  entry('read results', 'officer', 'results'),
  entry('certify the published tally', 'officer', 'certify-election'),
  entry('read certifications', 'officer', 'certifications'),
  // keyholder (5)
  entry('join network', 'keyholder', 'join'),
  entry('accept invitation', 'keyholder', 'accept'),
  entry('drive DKG', 'keyholder', 'dkg'),
  entry('release share', 'keyholder', 'release'),
  entry('read results on every peer', 'keyholder', 'results'),
  // voter (8)
  entry('join with code', 'voter', 'join'),
  entry('register', 'voter', 'register'),
  entry('stage association', 'voter', 'stage-association'),
  entry('answer challenge', 'voter', 'answer-challenge'),
  entry('read decision', 'voter', 'read-decision'),
  entry('build and sign vote', 'voter', 'cast'),
  entry('pool and send', 'voter', 'send'),
  entry('read results', 'voter', 'results'),
  // officer, administration (10): run by `vt run governance`, never by `vt run election`
  entry('signature-task inbox', 'officer', 'tasks', 'not-in-run'),
  entry('invite officer', 'officer', 'invite-officer', 'not-in-run'),
  entry('invite authority', 'officer', 'invite-authority', 'not-in-run'),
  entry('accept officer or authority invitation', 'officer', 'accept-invite', 'not-in-run'),
  entry('invitation list', 'officer', 'invites', 'not-in-run'),
  entry('resend officer invitation', 'officer', 'resend-invite', 'not-in-run'),
  entry('cancel officer invitation', 'officer', 'cancel-invite', 'not-in-run'),
  entry('administration read', 'officer', 'admin', 'not-in-run'),
  entry('propose administration change', 'officer', 'propose-admin', 'not-in-run'),
  entry('cancel administration change', 'officer', 'cancel-admin-change', 'not-in-run'),
  // officer, network governance and authority configuration (14): run by `vt run governance`
  entry('network read', 'officer', 'network', 'not-in-run'),
  entry('propose network revision', 'officer', 'propose-network-revision', 'not-in-run'),
  entry('cancel network revision', 'officer', 'cancel-network-revision', 'not-in-run'),
  entry('resend network revision', 'officer', 'resend-network-revision', 'not-in-run'),
  entry('apply network revision', 'officer', 'apply-network-revision', 'not-in-run'),
  entry('authority directory', 'officer', 'authorities', 'not-in-run'),
  entry('pin authority', 'officer', 'pin-authority', 'not-in-run'),
  entry('unpin authority', 'officer', 'unpin-authority', 'not-in-run'),
  entry('authority peers', 'officer', 'authority-peers', 'not-in-run'),
  entry('add authority peer', 'officer', 'add-authority-peer', 'not-in-run'),
  entry('remove authority peer', 'officer', 'remove-authority-peer', 'not-in-run'),
  entry('polling devices', 'officer', 'polling-devices', 'not-in-run'),
  entry('add polling device', 'officer', 'add-polling-device', 'not-in-run'),
  entry('remove polling device', 'officer', 'remove-polling-device', 'not-in-run'),
  entry('authorities this officer can serve from this peer', 'officer', 'served-authorities', 'not-in-run'),
  entry('serve an authority from this peer', 'officer', 'serve-authority', 'not-in-run'),
  entry('stop serving an authority from this peer', 'officer', 'unserve-authority', 'not-in-run'),
  // officer, election (scenario: vt run election)
  entry('Read current, proposed and past elections', 'officer', 'elections', 'not-in-run'),
  entry('Propose an election revision from a JSON `--revision-file`', 'officer', 'revise-election', 'not-in-run'),
  entry('Withdraw a ballot from confirmation', 'officer', 'withdraw-ballot', 'not-in-run'),
  entry('Read the registration policy, its issues and the confirmation gate', 'officer', 'registration-policy', 'not-in-run'),
  entry('Add or replace a registration field', 'officer', 'set-registration-field', 'not-in-run'),
  entry('Remove a registration field', 'officer', 'remove-registration-field', 'not-in-run'),
  entry("Write the default questions as the election's own", 'officer', 'use-default-registration-fields', 'not-in-run'),
  entry("Set a field's disclosure audience", 'officer', 'set-disclosure-policy', 'not-in-run'),
  entry("Remove a field's disclosure policy", 'officer', 'remove-disclosure-policy', 'not-in-run'),
  entry('Set whether attestation is required', 'officer', 'set-attestation-policy', 'not-in-run'),
  entry('Revert to the default attestation requirement', 'officer', 'remove-attestation-policy', 'not-in-run'),
  // officer, continuity (scenario: vt run continuity)
  entry('List the registrant roster', 'officer', 'registrants', 'not-in-run'),
  entry('Read one registrant and its lifecycle actions (sealed tiers to a 0600 `--out-file`)', 'officer', 'registrant', 'not-in-run'),
  entry("Read a registrant's access history", 'officer', 'access-history', 'not-in-run'),
  entry('Renew, reinstate, suspend or revoke a registrant', 'officer', 'set-registrant-status', 'not-in-run'),
  entry("List a registrant's device associations", 'officer', 'associations', 'not-in-run'),
  entry('Remove a device association', 'officer', 'remove-association', 'not-in-run'),
  entry('List attestation challenges', 'officer', 'attestation-challenges', 'not-in-run'),
  entry('Remove an attestation challenge', 'officer', 'remove-attestation-challenge', 'not-in-run'),
  entry('List pending re-association requests', 'officer', 'reassociations', 'not-in-run'),
  entry('Review one re-association request', 'officer', 'reassociation-review', 'not-in-run'),
  entry('Approve a re-association request', 'officer', 'approve-reassociation', 'not-in-run'),
  entry('Reject a re-association request', 'officer', 'reject-reassociation', 'not-in-run'),
  // officer, keys (scenario: vt run keys)
  entry("Read this officer's user record and keys", 'officer', 'user', 'not-in-run'),
  entry('Add a key (`--recovery` for a vault-held recovery key)', 'officer', 'add-key', 'not-in-run'),
  entry('Revoke a key', 'officer', 'revoke-key', 'not-in-run'),
  entry("Revise the user's name, signed over the engine digest", 'officer', 'revise-user', 'not-in-run'),
  entry('Replace the signing key under the recovery key and renew the intake key', 'officer', 'replace-signing-key', 'not-in-run'),
  entry('Renew a stranded officer intake key', 'officer', 'renew-intake-key', 'not-in-run'),
  entry('Export the founding bundle to a 0600 `--bundle-file`', 'officer', 'export-founding-bundle', 'not-in-run'),
  entry('Inspect a founding bundle file', 'officer', 'inspect-founding-bundle', 'not-in-run'),
  entry('Import a founding bundle with its `--fingerprint`', 'officer', 'import-founding-bundle', 'not-in-run'),
  // voter, continuity (scenario: vt run continuity)
  entry('Write the registration code to a 0600 `--code-file` (registered device)', 'voter', 'registration-code', 'not-in-run'),
  entry('Re-associate a new device with a code or identity file', 'voter', 'reassociate', 'not-in-run'),
  entry('Advance a pending re-association', 'voter', 'reassociate-advance', 'not-in-run'),
  entry('Read the re-association resume state', 'voter', 'reassociation-status', 'not-in-run'),
  entry('Read whether this device was retired', 'voter', 'device-retired', 'not-in-run'),
  // officer, dashboard, owners and bridge (scenario: vt run dashboard)
  entry('List the dashboard browsers this peer paired', 'officer', 'paired-browsers', 'not-in-run'),
  entry('Revoke a paired browser', 'officer', 'revoke-browser', 'not-in-run'),
  entry('Read the network statistics', 'officer', 'network-stats', 'not-in-run'),
  entry('Read the registration transparency counts', 'officer', 'transparency-stats', 'not-in-run'),
  entry('List the cadre owner keys', 'officer', 'owners', 'not-in-run'),
  entry('Read the sync state: commits no other member holds yet (the sync chip)', 'officer', 'sync-status', 'not-in-run'),
  entry('Run one serving-phone pass: automatic device changes signed with this daemon\'s key', 'officer', 'serving-pass', 'not-in-run'),
  entry('Set the device-change review mode: manual, or automatic for code-matched changes', 'officer', 'set-reassociation-mode', 'not-in-run'),
  entry("Write this peer's owner public key to a 0600 `--key-file`", 'officer', 'owner-key', 'not-in-run'),
  entry('Add an owner key from a 0600 `--key-file`', 'officer', 'add-owner', 'not-in-run'),
  entry('Remove an owner (never the last one)', 'officer', 'remove-owner', 'not-in-run'),
  entry('Read the REST registration bridge URL', 'officer', 'bridge-config', 'not-in-run'),
  entry('Save the REST registration bridge URL', 'officer', 'set-bridge-url', 'not-in-run'),
  entry('Run one REST bridge sync pass', 'officer', 'bridge-sync', 'not-in-run'),
  entry('Run one drop-folder bridge sync pass', 'officer', 'bridge-fs-sync', 'not-in-run'),
  entry("Unpack a phone officer's decision bundle into a drop folder", 'officer', 'bridge-fs-unpack', 'not-in-run'),
  entry('Export the drop-folder decisions as a bundle file', 'officer', 'bridge-fs-export', 'not-in-run'),
  // voter, receipt and eligibility (scenario: vt run dashboard)
  entry('Reveal the saved vote receipt into a 0600 `--out-file`', 'voter', 'receipt', 'not-in-run'),
  entry('Read whether this voter may vote now', 'voter', 'eligibility', 'not-in-run'),
  entry('Read the registration form an election asks for (its field policy)', 'voter', 'registration-fields', 'not-in-run'),
  // officer and voter reads (scenario: vt run reads)
  entry('Read one election: details, ballots and confirmation states', 'officer', 'election', 'not-in-run'),
  entry("Read this officer's user event history", 'officer', 'user-history', 'not-in-run'),
  entry("Preview a registrant's disclosure to an audience (values to a 0600 `--out-file`)", 'officer', 'disclosure-preview', 'not-in-run'),
  entry("List the authority's association requests", 'officer', 'association-requests', 'not-in-run'),
  entry('Read the election card (title, state, key counts)', 'voter', 'election', 'not-in-run'),
  entry('Read the derived election timeline', 'voter', 'timeline', 'not-in-run'),
  entry("Read the election's keyholders and released key count", 'voter', 'keyholders', 'not-in-run'),
  entry("Clear this peer's recent-networks list", 'voter', 'forget-networks', 'not-in-run'),
  // keyholder seat decline and DKG status (scenario: keyholder spec)
  entry('decline seat', 'keyholder', 'decline', 'not-in-run'),
  entry('DKG status', 'keyholder', 'dkg-status', 'not-in-run')
])

/** The verbs a scenario other than `vt run election` drives, and that scenario's name. */
export const SCENARIO_VERBS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  governance: Object.freeze([
    'tasks', 'invite-officer', 'invite-authority', 'accept-invite', 'invites', 'resend-invite', 'cancel-invite', 'admin', 'propose-admin', 'cancel-admin-change',
    'network', 'propose-network-revision', 'cancel-network-revision', 'resend-network-revision', 'apply-network-revision',
    'authorities', 'pin-authority', 'unpin-authority', 'authority-peers', 'add-authority-peer', 'remove-authority-peer',
    'polling-devices', 'add-polling-device', 'remove-polling-device',
    'served-authorities', 'serve-authority', 'unserve-authority'
  ]),
  election: Object.freeze(['elections', 'revise-election', 'withdraw-ballot', 'registration-policy', 'set-registration-field', 'remove-registration-field', 'use-default-registration-fields', 'set-disclosure-policy', 'remove-disclosure-policy', 'set-attestation-policy', 'remove-attestation-policy']),
  continuity: Object.freeze(['set-reassociation-mode', 'serving-pass', 'registrants', 'registrant', 'access-history', 'set-registrant-status', 'associations', 'remove-association', 'attestation-challenges', 'remove-attestation-challenge', 'reassociations', 'reassociation-review', 'approve-reassociation', 'reject-reassociation']),
  keys: Object.freeze(['user', 'add-key', 'revoke-key', 'revise-user', 'replace-signing-key', 'renew-intake-key', 'export-founding-bundle', 'inspect-founding-bundle', 'import-founding-bundle']),
  dashboard: Object.freeze(['paired-browsers', 'revoke-browser', 'network-stats', 'transparency-stats', 'owners', 'owner-key', 'add-owner', 'remove-owner', 'sync-status', 'bridge-config', 'set-bridge-url', 'bridge-sync', 'bridge-fs-sync', 'bridge-fs-unpack', 'bridge-fs-export']),
  reads: Object.freeze(['election', 'user-history', 'disclosure-preview', 'association-requests']),
  voterReads: Object.freeze(['election', 'timeline', 'keyholders', 'forget-networks']),
  keyholderStatus: Object.freeze(['decline', 'dkg-status']),
  voterReceipt: Object.freeze(['receipt', 'eligibility', 'registration-fields']),
  voterContinuity: Object.freeze(['registration-code', 'reassociate', 'reassociate-advance', 'reassociation-status', 'device-retired'])
})

export const SUPPORT_VERBS: readonly SupportEntry[] = Object.freeze([
  Object.freeze({ role: 'builtin', verb: BUILTIN_VERBS_VERB, source: '67-12 built-in listing on every role' }),
  Object.freeze({ role: 'officer', verb: 'capability', source: '67-23 common authority verb; owner capability read in the network leg' }),
  Object.freeze({ role: 'officer', verb: 'readback', source: '67-23 common verb; peer readiness and RSS' }),
  Object.freeze({ role: 'keyholder', verb: 'readback', source: '67-23 common verb; peer readiness and RSS' }),
  Object.freeze({ role: 'voter', verb: 'readback', source: '67-23 common verb; peer readiness and RSS' }),
  Object.freeze({ role: 'officer', verb: 'stop', source: '67-23 common verb; called by the launcher' }),
  Object.freeze({ role: 'keyholder', verb: 'stop', source: '67-23 common verb; called by the launcher' }),
  Object.freeze({ role: 'voter', verb: 'stop', source: '67-23 common verb; called by the launcher' }),
  Object.freeze({ role: 'officer', verb: 'clock-advance', source: 'common test-posture verb; moves the virtual election clock (benchmark runner only)' }),
  Object.freeze({ role: 'keyholder', verb: 'clock-advance', source: 'common test-posture verb; moves the virtual election clock (benchmark runner only)' }),
  Object.freeze({ role: 'voter', verb: 'clock-advance', source: 'common test-posture verb; moves the virtual election clock (benchmark runner only)' })
])

export const NOT_IN_RUN: readonly NotInRunEntry[] = Object.freeze([
  Object.freeze({ role: 'officer', verb: 'join', reason: 'a one-officer election has no second officer; proven by 67-24 ctl test' }),
  Object.freeze({ role: 'keyholder', verb: 'capability', reason: 'a keyholder mints no voter code, so the run reads the capability on the officer only' }),
  ...(['governance', 'election', 'continuity', 'keys', 'dashboard', 'reads'] as const).flatMap((scenario) =>
    SCENARIO_VERBS[scenario]!.map((verb) => Object.freeze({ role: 'officer' as Role, verb, reason: `driven by the ${scenario} scenario spec, not by the election run` }))),
  ...SCENARIO_VERBS.voterContinuity!.map((verb) => Object.freeze({ role: 'voter' as Role, verb, reason: 'driven by the continuity scenario spec, not by the election run' })),
  ...SCENARIO_VERBS.voterReceipt!.map((verb) => Object.freeze({ role: 'voter' as Role, verb, reason: 'driven by the dashboard scenario spec, not by the election run' })),
  ...SCENARIO_VERBS.voterReads!.map((verb) => Object.freeze({ role: 'voter' as Role, verb, reason: 'driven by the reads scenario spec, not by the election run' })),
  ...SCENARIO_VERBS.keyholderStatus!.map((verb) => Object.freeze({ role: 'keyholder' as Role, verb, reason: 'driven by the keyholder scenario spec, not by the election run' }))
])

export interface CommandLogLine {
  readonly iso: string
  readonly label: string
  readonly verb: string
  readonly ok: boolean
  readonly ms: number
}

const LINE_RE = /^(\S+) ([a-z0-9-]+) ([a-z0-9-]+) ok=(true|false) ms=(\d+)$/

/** Parses the launcher's argument-free command log; a line outside the grammar throws. */
export function parseCommandsLog (text: string): CommandLogLine[] {
  const out: CommandLogLine[] = []
  for (const line of text.split('\n')) {
    if (line.length === 0) continue
    const m = LINE_RE.exec(line)
    if (m === null) throw new TypeError('verb-inventory: bad-command-line')
    out.push(Object.freeze({ iso: m[1]!, label: m[2]!, verb: m[3]!, ok: m[4] === 'true', ms: Number(m[5]) }))
  }
  return out
}

export interface CoverageResult {
  readonly missing: string[]
  readonly unexpectedOk: string[]
}

/**
 * Every inventory pair needs an ok=true line; a negative-control pair needs ok=false and never ok=true;
 * a not-in-run pair needs none.
 */
export function checkCommandsLogCoverage (
  log: readonly CommandLogLine[],
  inventory: readonly InventoryEntry[] = CLI01_VERB_INVENTORY
): CoverageResult {
  const roleOf = (label: string): Role | null => {
    try {
      return roleForLabel(label)
    } catch {
      return null
    }
  }
  const missing: string[] = []
  const unexpectedOk: string[] = []
  for (const item of inventory) {
    if (item.runUse === 'not-in-run') continue
    const pair = `${item.role} ${item.verb}`
    const lines = log.filter((l) => l.verb === item.verb && roleOf(l.label) === item.role)
    const okTrue = lines.some((l) => l.ok)
    const okFalse = lines.some((l) => !l.ok)
    if (item.runUse === 'negative-control') {
      if (!okFalse) missing.push(pair)
      if (okTrue) unexpectedOk.push(pair)
    } else if (!okTrue) {
      missing.push(pair)
    }
  }
  return { missing, unexpectedOk }
}
