# Test steps: Voter and Authority apps

What to test before a release, in order, with the values to type and the result to expect.
The release itself is in [RELEASE-STEPS.md](RELEASE-STEPS.md).

The steps come from the phone and emulator elections run between 24 Nov and 28 Dec 2026. Section 10 lists them. Times are Nepal time (NPT).

## 1. What to run

| Level | Section | Needs | When |
|---|---|---|---|
| A. Computer tests | 2 | Mac | Every release, before building |
| B. Install and update | 5 | The built files, 1 low-end Android phone, 1 iPhone | Every release |
| C. Full election | 6 | Phones, relays, about 2 to 3 hours | Every release |
| D. Fault checks | 7 | The same network as C, or a second run | When network, voting or key code changed |
| E. Screen checks | 8 | Any phone or emulator | When screens or wording changed |

## 2. Computer tests

Build the shared packages first. The apps use the built files, not the source.

```bash
yarn install --immutable
yarn workspaces foreach -At --include 'packages/*' run build
bash scripts/check-dist-freshness.sh
```

| # | Command | Expected | Last recorded |
|---|---|---|---|
| A1 | `yarn workspace votetorrent-voter test` | 0 failed | 3,779 passed (25 Dec) |
| A2 | `yarn workspace votetorrent-authority test` | 0 failed | 6,232 passed, 3 skipped (25 Dec) |
| A3 | `yarn workspace votetorrent-voter typecheck` | 0 errors | 0 (25 Dec) |
| A4 | `yarn workspace votetorrent-authority typecheck` | At most 26 errors, none new | 25 (25 Dec) |
| A5 | `yarn workspace @votetorrent/vote-engine test` | 0 failed | 4,394 passed, 2 failed (25 Dec, see below) |
| A6 | `yarn workspace @votetorrent/workflows test` | 0 failed | 551 passed (25 Dec) |
| A7 | `yarn workspace @votetorrent/vote-cli test` | 0 failed | 662 passed, 146 pending (25 Dec) |
| A8 | `yarn lint:peers`, `yarn lint:stubs`, `yarn lint:copy`, `yarn lint:screen-scroll` (run each one) | All pass | 30 Dec: the first three pass, **`lint:screen-scroll` FAILED**, RELEASE-STEPS.md B5 |
| A9 | `yarn verify:relay-smoke` | `marker=PASS exit=0` | Pass (30 Dec) |
| A10 | `node scripts/check-ios-usage-keys.mjs` | Gate passes | **FAILED (30 Dec)**, RELEASE-STEPS.md B3 |
| A11 | `for t in scripts/fastlane/*_test.rb; do ruby "$t"; done` | 0 failures | 31 tests passed (30 Dec) |

- **A1 and A2:** read the `Tests:` and `Test Suites:` lines. Both have ended with exit code 1 even when every test passed.
- **A5:** the 2 failures on 25 Dec were checks that expect no local `db-p2p` patch, and we carry one on purpose. Any other failure is new.
- Do not run these while an emulator or phone election is running. A busy Mac makes the apps look broken.

**Whole election on the Mac, no phones.** Do this before using phones:

```bash
yarn workspace @votetorrent/vote-cli exec vt run election --relay <relay.env> --state <new dir outside the repo> --party <test id> --voters 3 --keyholders 2
```

Expected: `SUMMARY PASS` and exit code 0. Set up the local relay as in the [vote-cli README](../../packages/vote-cli/README.md).

**Voter screens on one emulator** (about 15 minutes, debug build):

```bash
maestro/scripts/run.sh --device emulator-5554 --app voter
```

Expected: 11 of 11 flows pass (29 Nov result). The Authority flows have never passed on a device and need a patch first
([maestro/README.md](../../maestro/README.md)), so test the Authority by hand.

## 3. Prepare the run

### People and phones

| Role | App | How many | Rules |
|---|---|---|---|
| Officer | Authority | 1 | Cannot be a keyholder. Use a fast phone. |
| Keyholder | Authority | 2 | The app refuses fewer than 2 |
| Extra Authority phone | Authority | 1, advised | With only 3 Authority devices, one silent phone stops every save. With 4, one may be silent. |
| Voter | Voter | 3 or more | Votes are sent in groups of at least 3. Include one low-end Android phone. |

- **One app per phone.** Do not run Authority and Voter on the same phone. In the 24 Dec run, saves kept failing while one phone ran both.
- Mac peers (`vt`) can stand in for a keyholder and some voters, but only with a **test build that uses a test party id**. They are refused on the real party `votetorrent`.
- With the real release build, use three phone voters.

### Checks before you start

- [ ] All phones run a build from the **same commit**. Write down each file's checksum.
- [ ] The relays answer, both apps list the same ones, and the peer ids match. Rig script: `vt-lean-runs/phone-relay-1215/scripts/relay-check.mjs`; the command is in its header. Expect `PASS` for each relay. Run it once, not in a loop.
- [ ] Old app data is gone: uninstall and reinstall, or clear storage on Android. A phone can be in only one network. **Get the owner's yes first; it erases saved votes.**
- [ ] Each phone has a screen lock and an enrolled fingerprint or Face ID.
- [ ] Each phone has automatic time, working internet and battery saver off.
- [ ] Android asks for the camera: choose **While using the app**. With "Only this time", Android later closes the app, and a closed phone blocks the others.
- [ ] iPhone asks for the local network: choose **Allow**.
- [ ] Phones behave as in real life. Leave them locked and charging between steps. Do not use `svc power stayon` or a battery whitelist.
- [ ] A fingerprint and Face ID counter and a step-time sheet are ready (section 9).
- [ ] Emulators only: use at most two. Keep the Mac unlocked with the screen saver off. A locked Mac made the apps look offline and hang.

## 4. Which build to test

| Build | Use it for | Android voters can register? |
|---|---|---|
| Real release build | Install, update, screens, an iPhone voter from TestFlight | **Not until Play Integrity is set up** (RELEASE-STEPS.md, B1) |
| Test ("rehearsal") build | The full election with Android voters | Yes |

A test build is a release build with a few local edits. **Never commit or publish it.**

1. Authority: `SKIP_PLAY_INTEGRITY_HALF = true`, and remove the `__DEV__ &&` in `resolveSkipPlayIntegrityHalf()`.
2. Voter: `USE_STUB_PLAY_INTEGRITY = true`, and remove the `__DEV__ &&` in `resolvePlayIntegrityEnabled()`.
3. Only when Mac peers join: the same test `PARTY_ID` in both `CadreNodeProvider.tsx` files.
4. Build with `yarn build android --dev`, copy the APKs out, then undo the edits and check with `git diff`.

The phone's own keys, fingerprint and encryption still work in a test build. Only Google's check is skipped, so a pass here
does **not** prove Play Integrity. If you use a debug Voter instead, also set `USE_REAL_ATTESTATION_PRODUCER = true`, or registration fails.

## 5. Install and update tests

Do these with the exact files you will publish. Repeat for both apps.

| # | Step | Expected |
|---|---|---|
| B1 | Fresh install on a phone that never had the app | Installs and opens, no crash |
| B2 | Stop any Metro server, unplug the cable, open the app | It still opens |
| B3 | Voter with no network | Header says "No network joined"; Settings has **Join a network** |
| B4 | Authority with no network | "Choose a network to get started" |
| B5 | Enter a wrong join code | A clear error; the app stays open |
| B6 | Install the version now on votetorrent.org, then the new one over it (`adb install -r <apk>`) | Installs without uninstalling. A signature error means the wrong key: **stop the release**. |
| B7 | Open the app after the update | It opens. Write down exactly what it says about an existing network. |
| B8 | On a network made with an earlier build signed with the **same key**: update one phone, then the rest | Phones reconnect with their data. A phone still on the old build is asked to update. |
| B9 | Close the app fully and open it again | It reconnects by itself. 63 seconds was measured on 10 Dec. |
| B10 | Change the language to Spanish and back | Texts change; nothing runs off the screen |
| B11 | Restart the phone and open the app | Network and registration are still there |

## 6. Full election

Do the steps in this order. Write the start and end time of each. "Fast" and "slow" are times from the December runs.

### 6.1 Network and joins

| # | Who | Do | Expected | Fast / slow |
|---|---|---|---|---|
| 1 | Officer | **Networks > Add Network**. Name `Release Test Net`, authority `Release Test Authority`, officer name, title `Election Officer`. Tick **Sign**, tap **Create**. | A new install opens **Secure Signing Setup** first. Finish it, then tap **Create** again. The network is listed. | - |
| 2 | Officer | **Settings > Keep screen on**, then **Serve … from this phone**, then **Keep syncing when locked** | The "No phone serves this authority" notice goes away | - |
| 3 | Officer | **Registration Requests > Bulk Import / Sync > Enable Encrypted Intake** | Turned on after one confirmation. **Without steps 2 and 3, no voter can register.** | - |
| 4 | Officer | Tap **Invite voters** next to the network. Keep the app open. | QR code, 16-character fingerprint and expiry are shown | - |
| 5 | Keyholders, extra Authority phone | **Join a network**, scan the QR, compare the fingerprint, **Join network** | "You joined …". Turn on **Keep screen on** and **Keep syncing when locked** here too. | 23 s / 56 s |
| 6 | Voters | **Settings > Join a network**, then the same | "You joined …" | 1 min / 13 min |

If the fingerprints differ, stop. Send join codes and seat invitations privately, and never put them in the test record.

### 6.2 Election

| # | Who | Do | Expected |
|---|---|---|---|
| 7 | Officer | **Elections > Create Election**. Type **Official**, title `Release Test Election`, two keyholders, threshold **2 of 2**, times from the table below. | **Propose** works after one confirmation |
| 8 | Officer | Open the election and read every saved time back | Same as planned. A wrong time cannot be repaired later in the run. |
| 9 | Officer | **Registration Policy > Don't Require Attestation**, then confirm the card that appears | Shows not required. Skip this step when you are testing attestation itself. |
| 10 | Officer | Invite each keyholder; send each invitation privately. Send **one** each. | Each shows **Accepted** after the keyholder accepts |
| 11 | Keyholders | Keep the app open; fingerprint when asked | **Key generation complete** on both. 1 min fast, 16 min slow. |
| 12 | Officer | **Create Ballot Template**. Question `Best fruit?`, type **Select**, min 1, max 1; options `Apple`, `Banana`, `Mango`. Tap **Propose**. | Status is Proposed |
| 13 | Officer | Open the ballot again, **Submit for confirmation**, then **Tasks** and sign it | Status is **Confirmed**. Voters cannot vote before this. |

**Election times.** Choose **R**, the end of registration, at least 60 minutes after you propose. With only fast devices, 45 minutes has worked.

| Field | Time | Example |
|---|---|---|
| Registration Ends, Ballots Final, Ballot Deadline, Revision Deadline | R | 14:00 |
| Voting Starts | R + 2 min | 14:02 |
| Accruing Votes (voting ends) | R + 27 min | 14:27 |
| Hashing Votes | R + 29 min | 14:29 |
| Releasing Keys | R + 31 min | 14:31 |
| Tallying Starts | R + 34 min | 14:34 |
| Validation | R + 36 min | 14:36 |
| Certification Starts | R + 38 min | 14:38 |
| Date | R + 75 min | 15:15 |
| Closed | R + 85 min | 15:25 |

This is the timetable of the two complete runs on 28 Dec. Three rules matter:

- Times must be in this order.
- **Date must be after Certification Starts.** Once Date passes, the election disappears from the voters' phones.
- **Closed must not be before Date.**

### 6.3 Registration

| # | Who | Do | Expected |
|---|---|---|---|
| 14 | Each voter | **Registration > Register now**. Use the values below, then **Submit** and **Confirm with biometrics**. | "Your registration has been submitted…" |
| 15 | Officer | **Registration Requests**: open and approve each request. Then stay on the list; signing starts by itself, or tap **Sign now**. | Every request is approved and signed |
| 16 | Each voter | Keep the app open; give the second fingerprint when asked | "Your device is registered. You can vote in this election." |

| Field | Voter 1 | Voter 2 | Voter 3 |
|---|---|---|---|
| First / last name | `Asha` / `Tester` | `Bikash` / `Tester` | `Chandra` / `Tester` |
| Date of birth | `04/15/1990` | `08/22/1988` | `12/03/1995` |
| Email | `voter1@example.com` | `voter2@example.com` | `voter3@example.com` |
| Phone (10 digits or more) | `9800000001` | `9800000002` | `9800000003` |
| Address line 1 | `Ward 1, Kathmandu` | `Ward 2, Kathmandu` | `Ward 3, Kathmandu` |

- Allow 7 to 15 minutes per batch. It took 33 minutes in the slowest run.
- **If a voter looks stuck, do not register again.** On Android that makes a new key and can lose the voter. First have the officer sync and look for the request in **Association Requests**.
- All voters must be registered before Registration Ends.

### 6.4 Voting

| # | Who | Do | Expected |
|---|---|---|---|
| 17 | Keyholders | Lock the phones and unplug them before voting opens | They stay connected, because **Keep syncing when locked** is on |
| 18 | Voters | When voting opens, tap **Vote now**. Voter 1 picks `Apple`, voter 2 `Banana`, voter 3 `Apple`. Submit and give the fingerprints. | "Vote saved". The vote is **only on this phone** so far. |
| 19 | Voters | When **all** voters have a saved vote, everyone taps **Send my vote** together | "Waiting for other voters…" |
| 20 | Voters | Stay on the screen. Confirm with fingerprint or Face ID **within one minute**. | "Your vote has been sent to the election." 1 min fast, 6 min slow. |

- Do not start the others when someone says "submitted". Wait until everyone is ready to tap **Send my vote**. On 15 Dec, one vote was lost this way.
- A late or missed fingerprint breaks the group for everyone. The app then tries again.
- Every vote must be sent before voting ends. An unsent vote is not counted.

### 6.5 Keys, results and certification

| # | Who | Do | Expected |
|---|---|---|---|
| 21 | Officer | Open **Results** before the keys are released | "Results are locked", 0 of 2 |
| 22 | Keyholders | At Releasing Keys: **Tasks**, open the Release task, **Release My Share**, fingerprint | "Your share has been released". 4 to 25 s; the first try has sometimes failed, so try once more. |
| 23 | Officer | **Results**, then **Refresh** | Valid votes 3, Apple 2, Banana 1, Mango 0, "Decrypted with 2 released key shares" |
| 24 | Officer | After Validation, **Publish results** and confirm | "An officer published this count… It matches the count on this device." |
| 25 | Officer | At Certification Starts, **Certify** as positive | The certification is shown on the election |
| 26 | Every phone | Open **Results** | Same counts, same number of vote blocks, same tally root |

**The election passes only if** it is certified, every vote cast is counted, there are 0 invalid votes, the count matches what the voters
chose, and every phone shows the same result. If one vote is missing, record the run as **partial**, not as a pass.

## 7. Fault checks

| # | Do | Expected | Earlier result |
|---|---|---|---|
| D1 | Keyholder phone locked during voting, **Keep syncing when locked** on | Votes are saved while it is locked | Pass, 28 Dec afternoon |
| D2 | The same with the switch off | Known limit: with 3 Authority devices, no vote is saved until the phone wakes | 18 minutes with no vote saved, 28 Dec morning |
| D3 | One voter leaves the group's fingerprint unanswered once | The group stops, forms again, and all votes are sent | Pass, 26 Dec evening |
| D4 | Turn off Wi-Fi on a voter for a minute, then on | Offline banner appears, then goes away; the app reconnects | Pass, 10 Dec |
| D5 | Close the Voter fully after "Vote saved", open it, then send | The saved vote is still there and is sent | Not recorded on a phone |
| D6 | A registered voter moves to a new phone after voting | New phone works, old one is retired, the vote stays counted | Pass, 24 Dec |
| D7 | Officer proposes while a keyholder is offline | A message says member phones can't be reached; the app stays open | The message was right, but the app closed on the first try, 10 Dec |
| D8 | Nobody votes; release, publish, certify | "No votes were cast in this election." | Publishing passed, 26 Dec |
| D9 | iPhone officer: cancel one Face ID prompt | "Signing was cancelled. Tap Sign now when you are ready." | Not recorded |

## 8. Screen checks

- [ ] Both apps, English and Spanish: no text cut off, no button off the screen.
- [ ] Large system text: main buttons can still be reached.
- [ ] VoiceOver and TalkBack: join, register, vote and send can be done by ear. **Never done so far.**
- [ ] Times on the officer and voter timelines are in local time.
- [ ] Paste a long join code in the Authority: **Join network** stays on the screen.
- [ ] After voting closes, the Vote tab no longer asks the voter to vote.

Problems already known, so do not report them again. Check whether they are still there:

| Problem | Where |
|---|---|
| "Can't reach the other phones" on a new network with one member | Authority |
| "You're all set!" appears before the fingerprint is given | Voter registration |
| Registrants opened from an election says "Showing 0 of 0" | Authority |
| **Review & Submit Ballot** did nothing on the question screen; it worked on the overview (emulator, 28 Dec) | Voter |
| The question screen took about 45 s to load (emulator, 28 Dec) | Voter |
| A closed election is hidden in the collapsed Election History | Authority |

## 9. Record the result

Copy this for every run. Never write down join codes, seat invitations, relay addresses, passwords or full peer ids.

```
Run:            Date:            Commit:
Files (app, version, checksum):
Phones (model, system version, role):
Build type: release / test build        Attestation: required / not required
Relay check: PASS / FAIL at __:__

Step              Start   End   Fingerprints or Face ID   Retries, exact error text
Create network
Join (each phone)
Propose
Key generation
Ballot confirmed
Register (each voter)
Approve all
Vote saved (each voter)
Send
Release (each keyholder)
Publish
Certify

Votes cast:            Votes counted:           Invalid:
Same result on every phone: yes / no
Result: PASS / PARTIAL / FAIL           New problems:
```

A failed step is written down as failed, even if the second try works.

**Compare with earlier runs:**

| Step | 18 Dec (p4) | 24 Dec | 28 Dec morning | 28 Dec afternoon |
|---|---|---|---|---|
| Mac peers join | 87 to 105 s | 65 to 160 s | 55 to 122 s | 25 to 316 s |
| Voter app joins | 4 min 25 s (Redmi) | about 11 min, 2nd try | about 5 min | 12 min 45 s |
| Key generation | about 30 s (Samsung) | 13.5 min | 65 s | 59 s |
| Mac voters registered | 12 to 15 min | about 33 min | 11 to 14 min | 11 to 15 min |
| Votes sent | 2 min 30 s (Redmi) | 53 to 106 s | 18 min (phone locked) | 5 min 47 s |
| Votes counted | 5 of 5 | 4 of 4 | 5 of 5 | 5 of 5 |

On 24 and 28 Dec the Voter app ran on an emulator, which is faster than a low-end phone.

**Normal number of prompts:** a voter gives about 5 to 7 fingerprints in one election: 2 to register, the rest to save, open and send the vote.
A keyholder gives about 3 to 5. An officer on an Android emulator gave 21 to 23. Many more than that is worth reporting.

## 10. After the run, and sources

- [ ] Save the logs before you close an emulator. One of ours loses everything when it restarts.
- [ ] Undo every test-only edit; `git diff` shows only the relay lists.
- [ ] Remove test builds from the phones before installing the real one. They are signed with a different key.
- [ ] Ask the relay operator to restart the relays after a heavy run, then do one relay check.

| Run | What it showed |
|---|---|
| 24 Nov, 27 Nov, 8 Dec | Elections that did not finish: role rules, slow joins, too few voters |
| 10 Dec | First election on phones that was published and certified |
| 11 Dec | 20 peers: failed three times through one relay, then passed with 11 votes |
| 15 to 18 Dec (u1, p1 to p4) | Same election five times; 5 of 5 votes counted only in p4 |
| 24 Dec | Hung save and device change passed |
| 25 and 26 Dec | Screen checks on emulators; late fingerprints; results with real votes |
| 28 Dec (two runs) | Locked keyholder phone, with **Keep syncing when locked** off and on |

The full records are in the private planning repo: `.planning/DEVICE-TEST-*.md` and `.planning/mobile-election-profiling/runs/RUNS.md`.
