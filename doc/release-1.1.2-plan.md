# 1.1.2: bringing the apps in line with the design docs

1.1.2 has not been sent to testers yet, so everything below ships in it, rebuilt under the same
version. Work goes in the order listed. Each part gets unit tests, `vt` workflow runs where the shared
workflows change, and the Maestro Voter registration flow before the APKs are rebuilt. The final
check on phones (approving a registration from Tasks, certifying) needs an officer's fingerprint.

Status: ☐ not started · ◐ in progress · ☑ done (with commit)

## 1. Registration questions (`registration.md`: the authority decides what registration asks for)

| | Item | Status |
|---|---|---|
| 1a | Voter form shows the default questions only when the election has none of its own. With no election on the phone it says to join the election first; when reading the questions fails it shows an error with Retry. | ☑ `987e0774` |
| 1b | Create Election writes the default questions as the election's own rows, inside the signing session it already opens (no extra prompt). Registration Policy shows them as editable rows. An existing election with none shows "No questions set: voters see the defaults" with a **Use defaults** button. Party is not a default question. | ☑ `6fec615e` |

## 2. Tasks tab: every approval waiting on this officer (`administration.md` Administrative Actions)

| | Item | Status |
|---|---|---|
| 2a | Registration and device requests appear in Tasks for authorities where this officer can approve them, with "Registration" and "Device" chips and in the tab badge. Tapping one opens the existing approval screen. The Registration Inbox under Authorities stays. | ☑ `85edfb4d` |
| 2b | Certification (`election.md` Certification): once certification starts, each authority publishes a positive or negative certification of the outcome, signed by its administrators at the usual threshold. New schema table, a "Certify" signature task, the certification on Election details, and a `vt` verb. It certifies the tally; the validation report it is meant to rest on does not exist yet (an open question in the doc). | ☑ `8c2183ba`, `2d2376c3` (schema version 3) |

## 3. Authorities tab: the authority's presence through its peers (`registration.md`, `administration.md` AuthorityPeer and Security Model)

| | Item | Status |
|---|---|---|
| 3a | "Serve this authority from this phone": turning on Keep screen on offers to add this phone to the authority's AuthorityPeers list (a signed write, Configure Authority Peers scope); turning it off offers to remove it. The Authority Peers screen can add or remove this phone directly. | ☑ `85edfb4d` |
| 3b | Authority details > Peers shows whether each peer is reachable now. With no peer reachable, Authority details and the Tasks tab warn: "No phone of this authority is open: voters can't join or register." | ☑ `85edfb4d` |
| 3c | Automatic device approvals: the device-decision check also accepts an authority peer's key (existing rows still pass, so existing networks keep working). A listed peer phone kept open approves device requests that pass attestation, with no fingerprint. Registration approvals stay with officers. | ✗ deferred (see the log) |

## 4. Network behaviour (Authority phones are storage members; at least one stays open)

| | Item | Status |
|---|---|---|
| 4a | Faster detection of a silent phone: set the connection-monitor default from the stall measurements (35/30 s baseline against 10/8 s and 6/5 s). The option exists (`35f72c95`). | ☑ decided: keep cadre-core's default (see the log) |
| 4b | If the first write after a phone goes silent still fails at the chosen setting, retry it once in the shared write paths (join codes, voter admission, officer writes). | ☑ `da9d0f0c` (join and pairing codes, voter admission; officer data writes not retried, see the log) |

## Not in 1.1.2

- Administration expiry and handoff (`administration.md` Administration Lifecycle): the schema has no expiry.
- Voters reaching the authority through a dedicated authority protocol (`registration.md`): requests keep going through the shared network.
- Onboarding tasks: the schema has only a placeholder and the docs do not describe them.

## Schema

Schema version 3 (2b): two new tables (ElectionCertification, ElectionCertificationProposal), a new
signature type and one relaxed Task check. It applies to existing networks: the upgrade harness
(`RUN_P2P_HARNESS=1`, schema-v2-upgrade) shows a network on an older schema taking it with its rows
unchanged, and a phone still on an older build is asked to update (AppSchemaOutdatedError).

## Already in 1.1.2

- Settings > Keep screen on (`8f7628b7`).
- Settable silent-peer detection in the shared node builder (`35f72c95`).
- Version bump (`587798b8`).

## Progress log

- 2026-11-29: plan agreed; both certification (2b) and automatic device approvals (3c) are in 1.1.2.
- 2026-11-29: 1a done (`987e0774`): Voter form gated on where its questions came from; 476 Voter tests and the workflows registration-fields spec pass.
- 2026-11-29: 1b done (`6fec615e`): new elections carry the default questions, written in the election's own signing batch (one prompt, real-schema test R3); Registration Policy offers Use defaults; `vt create-election` writes them too. Party removed from the default questions at the user's request (an authority adds it when it needs it). Workflows 321, Voter 503, Authority elections/registration/i18n 2075, CLI 540 tests pass.
- 2026-11-29: 4a measurements (interim, from the stall runs): at 10/8 s the first write after both members freeze still fails, after 49.9 s; 6/5 s is unreliable under load and drops live connections. The first write is ended by Optimystic's 42.5 s per-member dial deadline, not the ping monitor, so a shorter ping does not fix it. Final numbers pending.
- 2026-11-30: 4a decided. Final stall numbers (loopback, same setting on every node): 35/30 s (default) first write fails after 62.6 s with 0 healthy connections dropped in a full workflows run; 10/8 s fails after 49.9 s and drops 289; 6/5 s succeeds after 130.9 s, drops 260 and failed one workflow leg. The first write is ended by the 42.5 s request-dial deadline (cadre-core link budget: 11 × 3.5 s + 2 × 2 s), so shorter pings cost live connections without bounding it. cadre-core's default stays; the finding is posted to Optimystic#72.
- 2026-11-30: 4b done (`da9d0f0c`): a join-code or pairing-code mint that fails with a super-majority shortfall runs once more (the write group has shrunk by then), and a voter's join redeems its code at most twice (never a used-up code). Officer data writes (elections, policy, approvals) are not retried: re-presenting a signed write costs another fingerprint prompt, so they keep their error and Try again.
- 2026-11-30: 2a, 3a, 3b done (`85edfb4d`): registration and device approvals in Tasks (badge included; decided or closed requests hidden via the engine's `requestOpen`), Serve this authority from this phone, peer status, and the no-reachable-peer warning. Engine 491, workflows 324, CLI 540 tests passed on that tree.
- 2026-11-30: 2b done (`8c2183ba`, `2d2376c3`): schema version 3 certification, real-schema spec (threshold 1: one prompt, in effect at once, names the tally; refusals; immutability), Election details > Certification, certification co-signer tasks, `vt certifications` / `vt certify-election`. The co-signing path above a 'mel' threshold of 1 mirrors intake policy and has no real-schema test yet.
- 2026-11-30: 3c deferred out of 1.1.2. Every write on the automatic device route (AttestationChallenge, AssociationRequest transitions, Association, AssociationPrivate) needs a 'vrg' signing session, and the schema only accepts an officer as a session's signer (AdminSigning.UserIdValid, OfficerSignature.OfficerValid). Letting a serving phone sign means admitting a non-officer signer into the core signing model (peer signing keys bound to AuthorityPeers, those checks, and a second path through the signing engine). That is security-critical and needs its own design and review. Until then the existing automatic route still runs, signed by an officer's phone during sync.
- 2026-11-30: `vt run workflows` gains a certification step (`a445a8ed`): after the results agree, it waits for Certification Starts, certifies the published tally and reads the certification back (C1–C4).
- 2026-11-30: full suites on the tree at `86678a9d`: Authority jest 5428 passed (3 skipped), Voter jest 3603, workflows 328, the CLI's run and coverage specs, and the engine's registrant, threshold, registration, task, field-policy, join and certification specs. The schema upgrade harness (`RUN_P2P_HARNESS=1`) passes 5 of 6 with the sixth fixed to expect the shipped version. Fixes found by the full run: the new sections no longer need the app providers in screen tests, and Serve this authority no longer re-renders without end when a provider hands out a new getEngine on every render.
- 2026-11-30: CLI session work merged (`54a86bf9`): `vt run stalls` / `stalls-write`, `officer sync-status`, and per-daemon ping settings (the runs behind 4a).
- 2026-11-30: first `vt run workflows` on 1.1.2 failed at h9-voters: every election now carries the default questions, so approval requires phone and address line 1, which the run's voters did not supply. Fixed in `f110ca2a`: the run's voters answer every default question, and the shared ceremony refuses a registration missing a required answer before staging it (named fields; `missing-required-fields` in vt) when the election has questions of its own. Rerun: SUMMARY PASS, all 16 legs, certification C1–C4 in 0.55 s (1426 s run, loopback).
- 2026-11-30: Maestro Voter registration journeys pass on an API 31 emulator (registration-form-validation 64 s, registration-request 114 s).
- 2026-11-30: 1.1.2 tester APKs rebuilt from `de23d82d` (Authority versionCode 6, Voter versionCode 4). Both bundles carry the five tester relays, and the release builds allow cleartext only to the two ws:// relay hosts. Not yet checked on phones: approving a registration from Tasks, certifying, and serving an authority, all of which need an officer's fingerprint.
- 2026-11-30: 1.1.2 tester APKs rebuilt from `95e8e97d`, which adds `01e6a964` (keyholder screen drives key generation, full ballot on the signing page, roomier Registration Policy) and the vt counterparts merged from `vt/workflow-coverage`. Same versions (Authority 6, Voter 4), five tester relays in both bundles, cleartext only to the two ws:// relay hosts. The stale CLI worktree was removed.
