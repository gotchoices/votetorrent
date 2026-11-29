// The `vt run workflows` leg table: the election legs (network, election, accept, DKG, voters, release)
// with a leg per remaining app area in between, ordered so nothing disturbs the tally: the areas that
// only add or read run before the release leg; the continuity move (it retires v1) and the officer key
// replacement run after it; the coverage check runs last.

import type { ElectionLeg } from './election-legs.js'
import { ELECTION_LEGS } from './election-legs.js'
import {
  adminBody,
  bridgeBody,
  cohort63Body,
  continuityBody,
  coverageBody,
  dashboardBody,
  electionConfigBody,
  governanceBody,
  keysBody,
  registrantsBody,
  voterReadsBody
} from './leg-bodies/workflows.js'
import { joinStallBody, notSharedBody, relayBounceBody, restartReadBody, voterRestartReadBody } from './leg-bodies/stalls.js'

const byName = (name: string): ElectionLeg => {
  const leg = ELECTION_LEGS.find((l) => l.name === name)
  if (leg === undefined) throw new TypeError('workflow-legs: missing election leg')
  return leg
}

const leg = (name: string, body: ElectionLeg['body']): ElectionLeg => Object.freeze({ name, part: 'p2' as const, body })

export const WORKFLOW_LEGS: readonly ElectionLeg[] = Object.freeze([
  byName('network'),
  byName('h6-election'),
  byName('h7-accept'),
  byName('h8-dkg'),
  byName('h9-voters'),
  leg('w1-admin', adminBody),
  leg('w2-governance', governanceBody),
  leg('w3-election-config', electionConfigBody),
  leg('w4-registrants', registrantsBody),
  leg('w5-dashboard', dashboardBody),
  leg('w6-voter-reads', voterReadsBody),
  byName('h10-release-decrypt'),
  leg('w7-continuity', continuityBody),
  leg('w8-bridge', bridgeBody),
  leg('w9-keys', keysBody),
  leg('w10-coverage', coverageBody)
])

/** `vt run cohort63`: the network, then the sereus#63 re-measure (control writes with one member frozen). */
export const COHORT63_LEGS: readonly ElectionLeg[] = Object.freeze([
  byName('network'),
  leg('c63-control-writes', cohort63Body)
])

/** `vt run stalls`: the network, then the four phone stalls reproduced on the CLI (leg-bodies/stalls.ts). */
export const STALLS_LEGS: readonly ElectionLeg[] = Object.freeze([
  byName('network'),
  leg('s1-join-stall', joinStallBody),
  leg('s2-not-shared', notSharedBody),
  leg('s3-restart-read', restartReadBody),
  leg('s4-relay-bounce', relayBounceBody)
])

/** `vt run stalls-read`: an election exists (network, election, accept), then a Voter restarts and reads it. */
export const STALLS_READ_LEGS: readonly ElectionLeg[] = Object.freeze([
  byName('network'),
  byName('h6-election'),
  byName('h7-accept'),
  leg('s3v-voter-restart-read', voterRestartReadBody)
])

/** `vt run stalls-write`: the network, then s1 (join stall) and s2 (not shared) only, for timing settings such as --ping-*. */
export const STALLS_WRITE_LEGS: readonly ElectionLeg[] = Object.freeze([
  byName('network'),
  leg('s1-join-stall', joinStallBody),
  leg('s2-not-shared', notSharedBody)
])
