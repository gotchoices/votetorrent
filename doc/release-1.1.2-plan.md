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
| 2a | Registration and device requests appear in Tasks for authorities where this officer can approve them, with "Registration" and "Device" chips and in the tab badge. Tapping one opens the existing approval screen. The Registration Inbox under Authorities stays. | ☐ |
| 2b | Certification (`election.md` Certification): once certification starts, each authority publishes a positive or negative certification of the outcome, signed by its administrators at the usual threshold. New schema table, a "Certify" signature task, the certification on Election details, and a `vt` verb. It certifies the tally; the validation report it is meant to rest on does not exist yet (an open question in the doc). | ☐ |

## 3. Authorities tab: the authority's presence through its peers (`registration.md`, `administration.md` AuthorityPeer and Security Model)

| | Item | Status |
|---|---|---|
| 3a | "Serve this authority from this phone": turning on Keep screen on offers to add this phone to the authority's AuthorityPeers list (a signed write, Configure Authority Peers scope); turning it off offers to remove it. The Authority Peers screen can add or remove this phone directly. | ☐ |
| 3b | Authority details > Peers shows whether each peer is reachable now. With no peer reachable, Authority details and the Tasks tab warn: "No phone of this authority is open: voters can't join or register." | ☐ |
| 3c | Automatic device approvals: the device-decision check also accepts an authority peer's key (existing rows still pass, so existing networks keep working). A listed peer phone kept open approves device requests that pass attestation, with no fingerprint. Registration approvals stay with officers. | ☐ |

## 4. Network behaviour (Authority phones are storage members; at least one stays open)

| | Item | Status |
|---|---|---|
| 4a | Faster detection of a silent phone: set the connection-monitor default from the stall measurements (35/30 s baseline against 10/8 s and 6/5 s). The option exists (`35f72c95`). | ◐ measuring |
| 4b | If the first write after a phone goes silent still fails at the chosen setting, retry it once in the shared write paths (join codes, voter admission, officer writes). | ☐ |

## Not in 1.1.2

- Administration expiry and handoff (`administration.md` Administration Lifecycle): the schema has no expiry.
- Voters reaching the authority through a dedicated authority protocol (`registration.md`): requests keep going through the shared network.
- Onboarding tasks: the schema has only a placeholder and the docs do not describe them.

## Schema

2b adds a table and 3c relaxes one check. Both apply to existing networks. The app schema version
goes up, so a phone still on 1.1.1 is asked to update.

## Already in 1.1.2

- Settings > Keep screen on (`8f7628b7`).
- Settable silent-peer detection in the shared node builder (`35f72c95`).
- Version bump (`587798b8`).

## Progress log

- 2026-11-29: plan agreed; both certification (2b) and automatic device approvals (3c) are in 1.1.2.
- 2026-11-29: 1a done (`987e0774`): Voter form gated on where its questions came from; 476 Voter tests and the workflows registration-fields spec pass.
- 2026-11-29: 1b done (`6fec615e`): new elections carry the default questions, written in the election's own signing batch (one prompt, real-schema test R3); Registration Policy offers Use defaults; `vt create-election` writes them too. Party removed from the default questions at the user's request (an authority adds it when it needs it). Workflows 321, Voter 503, Authority elections/registration/i18n 2075, CLI 540 tests pass.
- 2026-11-29: 4a measurements (interim, from the stall runs): at 10/8 s the first write after both members freeze still fails, after 49.9 s; 6/5 s is unreliable under load and drops live connections. The first write is ended by Optimystic's 42.5 s per-member dial deadline, not the ping monitor, so a shorter ping does not fix it. Final numbers pending.
