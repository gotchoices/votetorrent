// The user-facing steps the on-device profiler times as roots, by the module that exports the class.
// A step called inside another open step becomes a span of it (device.ts stepWrapper), so overlapping
// rules add detail instead of splitting time. Steps that are a workflow FUNCTION (join, register,
// vote send, Sync Now) are wrapped in the apps with `profileStep` instead: a module function has no
// prototype to patch. Method names were traced from the screens (2026-12-14); a rule whose method is
// gone is counted as `stepsMissing` in the trace's end record, never thrown. The two P2P transports
// are vote-engine classes (its rn-entry re-exports them), so their rules name module `engine`.

import type { StepRule } from './device.js'

const rule = (module: string, cls: string, method: string, step: string): StepRule => ({ module, cls, method, step })

/** Both apps: node boot, network open/join, invites, elections, keys, results. */
export const DEVICE_STEPS: readonly StepRule[] = Object.freeze([
  rule('cadre-core', 'CadreNode', 'start', 'boot node'),
  rule('cadre-core', 'CadreNode', 'redeemCadreInvitation', 'redeem invite'),
  rule('cadre-core', 'CadreNode', 'createCadreInvitation', 'mint join code'),
  rule('cadre-core', 'CadreNode', 'admitRedeemingDevice', 'admit device'),
  rule('engine', 'NetworksEngine', 'open', 'open network'),
  rule('engine', 'NetworksEngine', 'joinFromStrand', 'join sync'),
  rule('engine', 'NetworksEngine', 'create', 'create network'),
  rule('engine', 'NetworksEngine', 'importFoundingBundle', 'import founding bundle'),
  rule('engine', 'ElectionsEngine', 'createElection', 'propose election'),
  rule('engine', 'ElectionsEngine', 'openElection', 'open election'),
  rule('engine', 'ElectionEngine', 'proposeBallot', 'propose ballot'),
  rule('engine', 'ElectionEngine', 'submitBallotForConfirmation', 'submit ballot'),
  rule('engine', 'ElectionEngine', 'certify', 'certify'),
  rule('engine', 'KeyholderDkgEngine', 'advanceDkg', 'dkg round'),
  rule('engine', 'KeysTasksEngine', 'completeKeyRelease', 'key release'),
  rule('engine', 'ElectionResultsEngine', 'getElectionResults', 'results'),
  rule('engine', 'TallyPublicationEngine', 'publishElectionTally', 'publish tally'),
  rule('engine', 'SignatureTasksEngine', 'completeSignature', 'sign task'),
  rule('engine', 'AssociationEngine', 'processPendingAssociationRequests', 'process associations'),
  rule('engine', 'AssociationEngine', 'approveReassociation', 'approve reassociation'),
  rule('engine', 'AssociationEngine', 'rejectReassociation', 'reject reassociation'),
  rule('engine', 'RegistrationEngine', 'publishRegistrationDecision', 'publish registration decision'),
  rule('engine', 'InvitationEngine', 'respondToInvite', 'answer invite'),
  rule('engine', 'AuthorityEngine', 'saveInviteWithSigning', 'send invite'),
  rule('engine', 'PoolAgent', 'run', 'vote pool'),
  rule('engine', 'P2pRegistrationTransport', 'submitRequest', 'registration request'),
  rule('engine', 'P2pAssociationTransport', 'submitRequest', 'association request'),
  rule('engine', 'P2pAssociationTransport', 'submitAttestation', 'association answer')
])
