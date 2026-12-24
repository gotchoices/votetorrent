# `vt` verbs for every app workflow

Status: IN PROGRESS since 2026-11-28. This file is the only tracking record (not in ROADMAP.md, no GSD phase dirs).

## Decisions (user, 2026-11-28)

1. Separate `vt run <scenario>` scenarios; `vt run election` stays as is.
2. ReviseUser: add an engine-computed revise digest and switch the screen to it.
3. Dashboard and Public web apps: OUT of scope.
4. No roadmap placement; track progress in this file only.
5. Biometric / attestation parts: substitute a keystore file or a similar mechanism (the existing `FileKeyVault`, approval token file and token attestation).

## Progress

Rig spec `admin-flows.rig.loopback` (six-daemon election rig + a 4th voter device): 12/13 on the last run; the 13th (secret scan) was a false positive from the rig windowing the whole keyholder seat-share JSON, fixed in `test/support/vote-election-rig.ts` and re-checked offline against that run's outputs (0 whole, 0 windows). Bugs it caught in the new verbs and fixed: `export-founding-bundle` returned the network fingerprint in its reply (now 0600 file only), `eligibility` evaluated empty selections, the private-tier read recorded no access event, `remove-authority-peer --peer` collided with the daemon's colocation key (now `--authority-peer`).

Checks as of the last update: workflows 295 passing (purity guard included); vt units 537 passing; no-mirror audit 0 violations; Authority jest green for every touched area (the 6 ReviseUserScreen failures were stale test fakes, fixed); Voter jest green apart from the environmental nitro native-build test; `run-election.loopback` 4/4 (both runs SUMMARY PASS) with the refactored election deps and the other session's batched signing.

Scenario form: each phase's multi-daemon scenario is a host-tier mocha spec (`officer-admin-verbs`, `officer-governance-verbs`, `admin-flows.rig`). There is also one `vt run workflows` command: the election legs (network, h6..h10) with a leg per app area in between (w1-admin, w2-governance, w3-election-config, w4-registrants, w5-dashboard, w6-voter-reads, then w7-continuity, w8-bridge and w9-keys after the release) and a final w10-coverage leg. w10 fails unless every registered officer/keyholder/voter verb was called in the run, according to ev/commands.log. Spec: `test/run-workflows.loopback.spec.ts`.

`vt run workflows` status: run 5 passed network through h10-release-decrypt (tally identical on 6 peers) and every w1..w6 leg. w7-continuity failed on a scenario error: it expected an attestation challenge on an identity request that nobody approved, and challenges are only issued on approval. Fixed: the junk request is now just rejected. A second identity request carries v3's fields; the officer approves it as the ranked candidate (`reassociation-review` now returns `candidateIds`, ids and match counts only), reads the new challenge, removes it and checks it is gone. Run 6 got past every leg up to w7-continuity and failed at K5c: `reject-reassociation` returned 500 "read-only review session". The verb opened its decide session with `readOnlyReviewSign`, and the decision's strand publication signs through that session's `decisionSigner`. Fixed in vt: the decide session now signs with the approved signer. The same bug has been in AssociationRequestApprovalScreen since e7404279: every Reject throws, and an Approve's decision isn't published until a later sync. It's queued with the other session, which owns that screen.

Run 7 passed every leg through w9-keys (303 checks, clean scan). Its w10-coverage leg found 0 missing verbs, but my body recorded a duration key the results schema doesn't allow (`bad-token`); that's fixed. **Run 8: SUMMARY PASS.** All 16 legs passed: network, h6..h10 with the tally identical on 6 peers, and w1..w10 with every registered officer/keyholder/voter verb called. The secret scan was clean (0 whole, 0 windows, 59 files), about 16 minutes on the loopback relay. Full CLI coverage of the in-scope workflows is done, and `vt run workflows` exercises all of it.

Perf A/B (2026-11-29): `vt run election`, e6242f00 (base) vs ee136003 plus the vt-cli changes (cur). Two runs per tree, alternating order, one relay, 4/4 SUMMARY PASS. Driver and report are scratchpad `perf-ab.mjs` / `perf-report.mjs`. A qemu emulator process was up throughout, and n=2, so moves under ~10% are noise.
- Wall time is unchanged at ~924 s; the election's lead/window clock sets it.
- Faster in cur: reopen −14%, ballot −24%, election −20%, approve −13%, task-sign −23%, create-election −18%, ballot-submit −26%, register −21%, stage-association −25%, voter join −8%.
- Possibly real regression: dkgMs +8% (+0.45 s; base 5355/5362 vs cur 5656/5951). It is all in the keyholder that finishes second. Sent to the other session.
- DKG rerun, settled (reduced topology `--voters 1 --lead-ms 120000 --window-ms 60000`, n=5 per tree, emulator off, 10/10 PASS). dkgMs median: base 5712 (5439–5874) vs cur 5515 (5449–5931). No regression; the first A/B's +8% was noise.
- Within noise: hvJoinMs (one 9.0 s outlier), associatedMs +3.8 s (5 s poll granularity; one extra officer cycle), release, peer-sync. Voter send (the mixing-pool window) 33.8 → 29.8 s is schedule-bound.

App unit suites (2026-11-29, shared tree on feat/VoterConnectNetwork, run one at a time, jest default workers on a 28-thread host, nothing else heavy running):

| Suite | Commit | Result | Jest time | Wall time |
|---|---|---|---|---|
| Authority, first run | d739e483 | 373/374 suites, 5762 passed, 2 failed, 3 skipped | 448.1 s | 452 s |
| Authority, after the fix | 4dd385e2 | 374/374 suites, 5764 passed, 3 skipped | 448.3 s | 449 s |
| Voter | d739e483 | 166/166 suites, 3588 passed | 65.3 s | 66 s |
| vote-engine (mocha) | d739e483 | 4207 passing, 149 pending | 14 min | |
| workflows (mocha) | d739e483 | 299 passing | 11 s | |

The one Authority failure was `persistence-proof.strand.test.ts`: its virtual vote-core mock lacked `sanitizeRelayAddresses`, which the strand relay seed has called since 94f9a935. The mock now loads the real relay-address module (4dd385e2). The Voter `nitro-jsicache-prune` failures listed above as environmental are fixed: the check force-includes `<unordered_map>` for GCC 16 (d739e483). Also since run 6: the AssociationRequestApprovalScreen Reject fix (371e15d2).

Where the work lives (2026-11-29): the user asked to move it to its own worktree. It's now in `.claude/worktrees/vt-cli` on branch `vt/workflow-coverage` (from ee136003), with its own install and dist. The shared tree was restored to HEAD for my files. The other session fixes what the CLI runs find, on feat/VoterConnectNetwork, and sends commit hashes to cherry-pick.

Not covered live: `withdraw-ballot` (would unconfirm the rig's ballot), `import-founding-bundle` (needs the founder's second device), `bridge-sync` against a real bridge (https only; verified only to fail cleanly; the REST association pass it now runs is covered by the workflows spec `bridge-importers-e2e`), a drop-folder sync with real staged requests (w8-bridge syncs an empty folder; real requests are covered by `bridge-importers-e2e` and `officer-bridge-verbs`), and the `--threshold`/co-sign paths of `apply-network-revision` (the engine refuses above rn 1).

Engine findings (not fixed, reported):
- A network revision that RENAMES the network is stored under its new name, and `NetworkEngine.getDetails` looks proposals up by the current name, so a rename is never shown as proposed and cannot be applied.
- `resendRevision` copies a proposal to a new revision without cancelling the original, so cancelling the resent one brings the original back.
- `createVoterJoinCode` (voter-invite.ts) refuses `admin-revised` once the administration has changed (it should use `getJoinAnchor`), so after any admin change no new voter can be invited. `vt run workflows` works around it by minting before w1's change.
- From the other session (app reports): network relays with a whitespace or non-base58 `/p2p/` id make the network impossible to reopen. The other session is moving the relay validation into vote-core/workflows; `proposeNetworkRevision` and vt's revision verb will refuse such addresses once it lands.
All four were fixed by the other session (commits 94f9a935 relays, 478b072f network-engine #1/#2, ee136003 voter-invite #3). Picked up here: `proposeNetworkRevision` refuses `RELAY_INVALID` via the new `invalidRevisionRelay` and trims relays; NetworkRevisionScreen refuses up front (`errRelayInvalid`); vt `propose-network-revision` refuses `relay-invalid`. The governance spec and the run's G6/G7 (rename) and K3 (mint after the admin change) now assert the fixed behavior.

| Phase | State | Notes |
|---|---|---|
| VT-A | DONE (loopback 10/10) | Shared: `signature-task.ts` (inbox helpers + `signatureTaskKey`), new `invite-send.ts`, new `admin-change.ts`. App screens switched: AdministratorInvitation, AuthorityInvitation, EditOfficer, ProposedAdministration, useAdminChangeCancel, officer-accept-provisioning, adminChangeErrors, foundingOfficerScopes, renderable-signature-tasks (Authority jest: 38 suites / 410 tests pass). Verbs: `tasks`, `task-sign --task`, `invite-officer`, `invite-authority`, `accept-invite`, `invites`, `resend-invite`, `cancel-invite`, `admin`, `propose-admin`, `cancel-admin-change`. The delay override is a per-call `--delay-ms` (every write already refuses the production party), not a daemon flag. Spec: `test/officer-admin-verbs.loopback.spec.ts`. vt unit suite: 537 passing. |
| VT-B | DONE (loopback 7/7) | Shared: new `network-revision.ts`, `authority-config.ts` (polling-device hash rules moved verbatim, peer duplicate check). App: NetworkRevision, NetworkDetails (apply), AuthorityPeers, polling-device-hash, AuthorityInvitation. Verbs: `network`, `propose/cancel/resend/apply-network-revision`, `authorities`, `pin/unpin-authority`, `authority-peers`, `add/remove-authority-peer`, `polling-devices`, `add/remove-polling-device` (+ `invite-authority`, `accept-invite --kind authority` from VT-A). Spec: `test/officer-governance-verbs.loopback.spec.ts`. |
| VT-C | DONE (rig loopback) | Shared: new `registration-policy.ts` (reconciliation moved verbatim; field/disclosure/attestation writes with the fresh-read, stored-casing rules; D-13 gate). App: RegistrationPolicyScreen writes, registration-policy-reconciliation re-export (the screen's loader stays inline: it sets state per read). Verbs: `elections`, `revise-election`, `withdraw-ballot`, `registration-policy`, `set/remove-registration-field`, `set/remove-disclosure-policy`, `set/remove-attestation-policy` (`--confirm` = the D-13 card). |
| VT-D | DONE (rig loopback) | Shared: new `registrant-model.ts` (detail model moved verbatim + verdicts + lifecycle write), `reassociation-decision.ts`, voter `continuity.ts` (466-line app module moved; app keeps thin wrappers with the same exports). App: RegistrantDetail, AssociationRequestApproval, verdicts, registrant-detail-model, Voter continuity. Verbs: officer `registrants`, `registrant`, `access-history`, `set-registrant-status`, `associations`, `remove-association`, `attestation-challenges`, `remove-attestation-challenge`, `reassociations`, `reassociation-review`, `approve/reject-reassociation`; voter `registration-code`, `reassociate`, `reassociate-advance`, `reassociation-status`, `device-retired`. |
| VT-E | DONE (rig loopback) | Engine: new `IUserEngine.getReviseDigest` (UserEngine + mock). Shared: new `user-keys.ts`, `founding-bundle.ts`. App: AddKey, RevokeKey, ReviseUser (signs the engine digest; still one prompt), FoundingBundleExportCard, foundingBundleState. ProvisionSigningKeyScreen is left to the other session; its engine-call order is in `replaceSigningKey`. Verbs: `user`, `add-key [--recovery]`, `revoke-key`, `revise-user`, `replace-signing-key`, `renew-intake-key`, `export/inspect/import-founding-bundle`. Recovery key = vault alias `vt.authority.recovery`. |
| VT-F | DONE (rig loopback) | Shared: new `paired-browsers.ts` (app engine moved, store + revoke injected), `registration-bridge.ts` (bridge config verbatim + REST sync pass). App: paired-browsers + store, registration-bridge-config, attach-sync-bindings. Verbs: officer `paired-browsers`, `revoke-browser`, `network-stats`, `transparency-stats`, `owners`, `owner-key`, `add-owner`, `remove-owner` (over the other session's `cadre-owners.ts`), `bridge-config`, `set-bridge-url`, `bridge-sync`; voter `receipt`, `eligibility`. Web apps out of scope. |

## Goal

Every user-facing workflow in the Authority and Voter apps gets a `vt` verb that runs the same shared code the screen runs. Then the core app can be tested on plain Node over a loopback relay, without React Native, Hermes or a device.

## Where coverage stands (2026-11-28)

To find the gaps, I compared every `@votetorrent/workflows` function and every vote-core engine method the app screens call with what `packages/vote-cli/src` calls.

**Covered today.** The election from end to end:

- found, join, owner setup and mint;
- create the election, set the keyholder policy, invite keyholders;
- ballot submit and the ballot signature task;
- enable intake, approve, refuse, peer sync;
- keyholder accept, DKG and release;
- voter join, registration ceremony, cast and send;
- release window, tally, publish and results;
- the dashboard pairing code.

**Not covered.** The flows in VT-A to VT-F below.

**Out of scope, with the reason:**

| Flow | Why it stays out |
|---|---|
| Add device (`userEngine.connectDevice`) | The engine always throws `FeatureNotAvailableError` (`vote-engine/src/user/user-engine.ts:202`). Revisit when the engine has it. |
| Attestation provisioning status | It reads a build fact (generated Play Console key constants) with no engine method behind it. |
| Real App Attest / Play Integrity | Native only. `vt` uses token attestation by design, and that is refused on the production party. |
| `tasks/EditRevisionFormScreen`, `tasks/EditElectionScreen` | Stubs with disabled buttons and no logic. |
| Voter-invite QR via `createPairingInvitation` | No screen calls it. It runs only inside `pair-mint-host.ts`, which `vt officer dashboard-code` already drives. |

## Rules every phase follows

These are the existing `vt` rules from `packages/vote-cli/README.md`; restated here so each phase's plans cite them.

1. **Extract before you wrap.** If a flow's logic sits in a `.tsx` screen or an app-local `engines/` file, move it into `packages/workflows` first. Then the screen calls the extracted function, and only after that does the verb call it. `scripts/audit-no-mirrors.mjs` must stay clean. The app's own Jest tests must still pass, with no change in behavior. Native calls (device signer, file picker, `Share`, biometric) stay in the app and are passed in as ports.
2. **One verb file per verb, one frozen group record per group.** A new group is added with the two-line append to `src/verbs/<role>/registry.ts`. Each group's spec pins its names, because a duplicate name in a later spread silently wins.
3. **Naming.** Reads are nouns (`registrations`, `results`). Writes are verb-noun (`create-election`, `invite-keyholder`). Names match `[a-z0-9-]{1,64}`.
4. **Approval-class writes** (anything that signs) go through `withCallApproval` and read the token fresh on every call. Unsigned writes (cancel or resend an invite, withdraw a ballot confirmation) do not take a token. Passing token arguments to them is `bad-arg`, as with `task-sign --reject`.
5. **Secrets by path only.** Invite shares, founding bundles, registration codes, reasons and private registrant fields go in 0600 files under `secrets/`. Verbs take and return their paths; none prints them. The end-of-run secret scan has to stay at zero.
6. **Test party only.** Every write calls `assertTestParty`.
7. **Every new verb gets a README row.** `readme.spec.ts` keeps the table honest.
8. **Each phase ends with a `vt run <scenario>` loopback run.** It drives that phase's verbs across real daemons. `vt run election` is left as is.

## Cross-cutting prerequisites (land in VT-A)

- **Multi-officer topology in `vt run`.** Several flows only finish with a second current officer (co-signing above threshold 1), a second authority, or an invitee device. The officer `join` verb exists but no run uses it. VT-A adds a scenario helper that starts N officer daemons and makes the extra ones current officers (this depends on VT-A's own invite and admin-change verbs).
- **Admin-change delay injection.** `ADMIN_CHANGE_DELAY_MS` is 300 000 ms (`vote-core/src/authority/admin-change.ts`). `adminChangeEffectiveAt(nowMs, delayMs)` already takes an override. Add a test-posture daemon flag, `--admin-change-delay-ms`, that is refused on the production party at flag parse, like `--accept-token-attestations`.
- **Generic signature tasks.** `signTask` and `rejectTask` already work for every task kind; only `findBallotSignatureTask` is ballot-only. Move the pure helpers in `apps/VoteTorrentAuthority/src/screens/tasks/renderable-signature-tasks.ts` (about 80 lines: `loadTaskSigningStatus`, `selectRenderableSignatureTasks`) into `workflows/authority/signature-task.ts`.

## Phases

### VT-A: Officer administration and signature tasks

Flows: officer invitation (send, accept, decline, resend, cancel), admin change (propose, cancel), and signature tasks of every kind.

Extract into `workflows/authority`:

- The officer-invite send sequence from `AdministratorInvitationScreen`: `createOfficerInvite` → `saveInviteWithSigning('rad')`. Have it use `serializeInviteShare` instead of the inline JSON.
- Officer-accept provisioning (`engines/officer-accept-provisioning.ts`, with the AsyncStorage read as a port) and the accept/decline call.
- The roster builders and the `proposeAdmin` sequence from `EditOfficerScreen` and `ProposedAdministrationScreen`, plus `promotionWasRefused` and `adminChangeErrorKey` from `utils/adminChangeErrors.ts`, and `isAdminChangeConfirmStale`.
- The cancel call from `screens/authorities/useAdminChangeCancel.ts`.

About 130 lines plus the 80-line task helpers.

| Role | Verb | Drives |
|---|---|---|
| officer | `tasks` | List renderable signature tasks with kind and signing status |
| officer | `task-sign --task <id>` | Extend the existing verb: sign or reject any task kind; with no `--task`, keep today's ballot lookup |
| officer | `invite-officer` | Create and sign an officer invite; write the share to a file |
| officer | `accept-invite --kind officer` | Accept an officer invite from a share file (the invitee daemon) |
| officer | `decline-invite` | Decline an invite |
| officer | `invites` | Pending invites |
| officer | `resend-invite`, `cancel-invite` | Unsigned invite upkeep |
| officer | `admin` | Read admin details: roster, pending change, thresholds |
| officer | `propose-admin` | Add, edit or remove officers and set thresholds |
| officer | `cancel-admin-change` | Cancel the pending change (`rad` only) |

Scenario: `vt run governance`.

1. Officer 1 founds the network and invites officer 2.
2. Officer 2 accepts.
3. Officer 1 proposes the admin change, with the delay injected at 5 s.
4. The change takes effect and officer 2 is current.
5. Officer 1 sets `rad` to 2.
6. Officer 2 co-signs that admin task through `tasks` and `task-sign`.
7. A cancel, plus a refused lockout as the negative control.

This scenario then serves as the topology helper for VT-B to VT-D.

### VT-B: Network governance, authorities and authority config

Flows: network revisions; authority invitation, accept, search, pin and unpin; authority peers; polling devices.

Extract:

- The authority-invite send sequence from `AuthorityInvitationScreen` (about 50 lines), including re-opening the network with the user attached.
- `screens/authorities/polling-device-hash.ts` (95 lines, pure). It has to be shared: a hash in the wrong case writes a whitelist row that matches nothing.
- The duplicate-peer pre-check from `AuthorityPeersScreen`.
- The roughly 15 lines that build the network revision object stay as a small workflows builder, so the screen and the verb can't drift apart.

| Role | Verb | Drives |
|---|---|---|
| officer | `propose-network-revision` | `proposeRevision` (unsigned) |
| officer | `cancel-network-revision`, `resend-network-revision` | Unsigned upkeep |
| officer | `apply-network-revision` | `applyRevision` (signed; single approver for now, as the engine refuses above `rn` 1) |
| officer | `network` | Network details and pending revision |
| officer | `invite-authority` | Create and sign an authority invite (`iad`), with the share written to a file |
| officer | `accept-invite --kind authority` | Same verb as in VT-A, authority kind |
| officer | `authorities` | Search by name (cursor) and list pinned authorities |
| officer | `pin-authority`, `unpin-authority` | Local pins |
| officer | `authority-peers`, `add-authority-peer`, `remove-authority-peer` | `cap` scope, signed |
| officer | `polling-devices`, `add-polling-device`, `remove-polling-device` | `cap` scope, signed, hash normalized by the shared helper |

Scenario: extend `vt run governance` with a revision round and a second authority (officer daemon 3 accepts the authority invite), and add and remove a peer and a polling device.

### VT-C: Election configuration and registration policy

Flows: general election revision, ballot withdrawal, election history, registration fields, disclosure policies, attestation policy.

Extract:

- The write semantics in `RegistrationPolicyScreen.tsx`: replace means remove then add; the stored name is matched case-insensitively; and the confirmation gate `rosterNonEmpty || registrationOpen`.
- `elections/registration-policy-reconciliation.ts` (127 lines, pure).
- About 80 lines inline in total.
- The election revision itself is already shared: `vt officer keyholder-policy` uses `proposeElectionRevision`.

| Role | Verb | Drives |
|---|---|---|
| officer | `revise-election` | `proposeElectionRevision` with the full input (timeline, name), from a JSON file |
| officer | `elections` | Current, proposed and history |
| officer | `withdraw-ballot` | `withdrawBallotConfirmation` (unsigned) |
| officer | `registration-policy` | Read fields, disclosures and attestation policy, plus the reconciliation result |
| officer | `set-registration-field`, `remove-registration-field` | `mel` scope, signed |
| officer | `set-disclosure-policy`, `remove-disclosure-policy` | `mel` scope, signed |
| officer | `set-attestation-policy`, `remove-attestation-policy` | `mel` scope, signed |

Policy writes take `--confirm`, which is required whenever the shared gate says confirmation is needed. That is the CLI's stand-in for the screen's confirm dialog.

Scenario: `vt run election --policy <file>` (opt-in). It sets fields, disclosure and attestation policy before intake, revises the timeline once, and proves voters see the fields during registration.

### VT-D: Registrant management, reassociation and voter continuity

Flows:

- Officer side: the registrant list and detail (public, selective and private tiers), lifecycle status and expiry, associations, attestation challenges, access history, and the reassociation queue, review and decision.
- Voter side: continue on another device, reassociation resume, and the retired-device notice.

Extract:

- `registration/registrant-detail-model.ts` (lifecycle mapping, `availableLifecycleActions`, `isNoOpTransition`) and `components/verdicts.ts`.
- The approve/reject sequence from `AssociationRequestApprovalScreen` (about 40 lines). The session helpers in `continuity-review.ts` are already shared.
- The big one: `apps/VoteTorrentVoter/src/engines/continuity.ts` (466 lines). Split it into a workflows module (about 350 lines: `buildReassociationRequestInit`, `advanceReassociation`, `resolveReassociationResume`, `resolveDeviceRetired`) and a native shim that keeps `device-signer`, `device-user` and the attestation producer in the app. `vt`'s token attestation producer plugs into the same port.

| Role | Verb | Drives |
|---|---|---|
| officer | `registrants` | `listRegistrants` with filter and cursor |
| officer | `registrant --tier public\|selective\|private` | Detail read. It records the access event, as the screen does. A private read writes its fields to a 0600 file. |
| officer | `access-history` | `getRegistrantAccessEvents` |
| officer | `set-registrant-status`, `set-registrant-expiry` | Signed, validated by the shared lifecycle model |
| officer | `associations`, `remove-association` | Remove is signed |
| officer | `attestation-challenges`, `remove-attestation-challenge` | Remove is signed |
| officer | `reassociations` | Pending queue (read-only session) |
| officer | `reassociation-review` | Evidence classification for one request |
| officer | `approve-reassociation`, `reject-reassociation` | Signed; reports `awaiting-co-signers` above threshold 1 |
| voter | `reassociate` | On the new device: submit the request with the registration code from a file, then advance through the challenge |
| voter | `reassociation-status` | Resume state |
| voter | `device-retired` | `getDeviceRetirement` on the old device |
| voter | `registration-code` | Mint the code on the old device into a file. This reuses `mintVoterRegistrationCode` from `voter-deps.ts`. |

Scenario: `vt run continuity`.

1. A registered voter (daemon A) mints a code.
2. A new voter daemon B reassociates.
3. The officer reviews and approves, with a second-officer co-sign above threshold 1.
4. A reads as retired, and B casts.
5. Negative controls: a rejected reassociation, and a cast from the retired device that gets refused.

### VT-E: Keys, founding bundle and intake key renewal

Flows: add key, revoke key, revise user, key replacement with intake key renewal, and founding-bundle export, inspect and import.

Extract:

- AddKey's key generation and 10-year expiry, and RevokeKey's digest, sign and revoke loop (about 40 lines).
- The order of engine calls in `ProvisionSigningKeyScreen` (`getRevokeKeyDigest` → `revokeKey` → `addKey` → rebind → `renewOfficerIntakeKeyAfterKeyReplacement`), as a workflows function over a key-provider port. The app passes its native provider and `vt` passes `FileKeyVault`.
- `screens/networks/foundingBundleState.ts` (93 lines, pure).
- **ReviseUser needs an engine change first.** The screen signs a string it makes up (`revise:${id}:${name}`). Add an engine-computed `getReviseDigest`, like `getRevokeKeyDigest`, and switch the screen to it, so the CLI never copies the string.

| Role | Verb | Drives |
|---|---|---|
| officer | `user` | Summary and key list |
| officer | `add-key`, `revoke-key` | Signed |
| officer | `revise-user` | Signed, over the engine digest |
| officer | `replace-signing-key` | The full key-replacement order, including intake key renewal; reports the renewal outcome |
| officer | `export-founding-bundle` | Writes the bundle to a 0600 file |
| officer | `inspect-founding-bundle` | Prints the fingerprint |
| officer | `import-founding-bundle --fingerprint <hex>` | On a fresh officer daemon |

Scenario: `vt run keys`.

1. Replace a signing key with intake enabled.
2. Prove a voter registration still reaches the officer after renewal.
3. Export the founding bundle and import it on a fresh daemon.
4. Revoke a key and see the old key refused.

### VT-F: Dashboard browsers, REST bridge, read-only views, voter receipt

Extract:

- `engines/paired-browsers.ts` (369 lines). It is already store-injectable through `PairedBrowsersStorePort`, and the `vt` side can extend `createKvPairedBrowsers` in `network/pair-mint-ports.ts`.
- `registration/registration-bridge-config.ts` (142 lines) and the REST sync binding in `registration/attach-sync-bindings.ts` (about 370 lines). Pass `fetch` in as a port, and replace the deep relative import into vote-engine dist with a package export.

| Role | Verb | Drives |
|---|---|---|
| officer | `paired-browsers`, `revoke-browser` | Signed revoke; reports `removed` or `removal-pending` |
| officer | `bridge-config`, `set-bridge-url` | `vrg`; reports `saved` or `co-sign-required` |
| officer | `bridge-sync` | One REST sync pass |
| officer | `bridge-fs-sync` | One drop-folder sync pass (`--dir`): registration and association, route `filesystem` (added 2026-12-09, feat/bridge-importers) |
| officer | `bridge-fs-unpack` | Writes a phone officer's decision bundle (`--file`) into the drop folder; refuses another authority's bundle (added 2026-12-09) |
| officer | `bridge-fs-export` | Writes the drop-folder decisions as a new 0600 bundle file into `--out`, the phone's Share decisions from the CLI (added 2026-12-09) |
| officer | `network-stats`, `transparency-stats` | Reads |
| voter | `receipt` | Read the vote receipt through the shared `createVoteReceiptReader` |
| voter | `eligibility` | `evaluateVoteEligibility` without casting |

Scenario:

- A loopback spec runs a local stub HTTP bridge (127.0.0.1, ephemeral port) for `bridge-sync`.
- `vt run workflows` w8-bridge (2026-12-09): `bridge-fs-sync` over an empty drop folder (D21-D22); `bridge-fs-export` of the empty folder, whose bundle is the rig's only source of the full authority id (D23-D25); a registration request staged in the folder, imported, refused, and the refusal posted back to the folder (D26-D30); the refusal exported and unpacked into a second folder, again as a no-op, and another authority's bundle refused (D31-D37). Without these calls w10-coverage would report the three verbs missing. The first version of this leg wrote its own bundle with the rig's 8-character authority id, so the unpack verb correctly refused it as another authority's (rig run 2026-12-09); the export verb was added so the rig works from a real bundle.
- `vt run election --instruments` gains a receipt read for each voter.
- Paired-browser revoke is proven against a headless pair through `dashboard-code`.

## Order and dependencies

```
VT-A ──► VT-B ──► VT-D
  │        
  ├──► VT-C (needs only one officer; can run in parallel with VT-B)
  ├──► VT-E (needs one officer; the renewal check uses the intake verbs that already exist)
  └──► VT-F (independent; the REST bridge co-sign path needs VT-A)
```

VT-A comes first because its admin-change verbs build the multi-officer topology every co-sign test needs. VT-D carries the most extraction (continuity) and has the most parties, so it goes after VT-B has proven the topology helper.

## Rough size

| Phase | New verbs | Extraction |
|---|---|---|
| VT-A | 11 (+1 extended) | ~210 lines |
| VT-B | 16 | ~170 lines |
| VT-C | 10 | ~210 lines |
| VT-D | 17 | ~500 lines (continuity is ~350) |
| VT-E | 7 | ~180 lines + one engine method |
| VT-F | 8 | ~880 lines |

## Coordination

As of 2026-11-28 another session has uncommitted edits in these files. Check with it before touching them:

- `packages/vote-cli/src/node/build-role-node.ts`
- `packages/vote-cli/src/node/role-networks.ts`
- `packages/vote-cli/src/network/network-verb-support.ts`
- `packages/vote-cli/src/verbs/officer/join.ts`
- `packages/workflows/src/common/{founder-intent,strand-db-factory,joined-networks}.ts`
- `packages/workflows/src/authority/authority-network-join.ts`

VT-A and VT-B will touch `network-verb-support.ts`, because the officer verb context lives there.
