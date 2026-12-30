# Test steps: full election

How to run a full election with the Voter and Authority apps: who does what, in order, the values to type and the result to expect.
Allow 2 to 3 hours. The release itself is in [RELEASE-STEPS.md](RELEASE-STEPS.md).

## 1. People and phones

| Role | App | How many | Rules |
|---|---|---|---|
| Officer | Authority | 1 | Cannot be a keyholder. Use a fast phone. |
| Keyholder | Authority | 2 | The app refuses fewer than 2 |
| Extra Authority phone | Authority | 1, advised | With only 3 Authority devices, one silent phone stops every save. With 4, one may be silent. |
| Voter | Voter | 3 or more | Votes are sent in groups of at least 3. Include one low-end Android phone. |

- **One app per phone.** Do not run Authority and Voter on the same phone. Saves can fail when one phone runs both.
- Mac peers (`vt`) can stand in for a keyholder and some voters, but only with a **test build that uses a test party id**. They are refused on the real party `votetorrent`.
- With the real release build, use three phone voters.

## 2. Checks before you start

- [ ] All phones run a build from the **same commit**. Write down each file's checksum.
- [ ] The relays answer, both apps list the same ones, and the peer ids match. Rig script: `vt-lean-runs/phone-relay-1215/scripts/relay-check.mjs`; the command is in its header. Expect `PASS` for each relay. Run it once, not in a loop.
- [ ] Old app data is gone: uninstall and reinstall, or clear storage on Android. A phone can be in only one network. **Get the owner's yes first; it erases saved votes.**
- [ ] Each phone has a screen lock and an enrolled fingerprint or Face ID.
- [ ] Each phone has automatic time, working internet and battery saver off.
- [ ] Android asks for the camera: choose **While using the app**. With "Only this time", Android later closes the app, and a closed phone blocks the others.
- [ ] iPhone asks for the local network: choose **Allow**.
- [ ] Phones behave as in real life. Leave them locked and charging between steps. Do not use `svc power stayon` or a battery whitelist.
- [ ] A fingerprint and Face ID counter and a sheet for the step times are ready.
- [ ] Emulators only: use at most two. Keep the Mac unlocked with the screen saver off. A locked Mac makes the apps look offline.
- [ ] Emulators only: after a boot, unlock the emulator with its PIN before you open the app. A clock a few seconds behind is fine.
- [ ] Recording the screens: keep the phones unlocked and plugged in, and skip step 17. Android records seat invitations and the vote receipt as black on purpose. Cover join codes and QR codes before you share a video.

## 3. Which build to use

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

## 4. Full election

Do the steps in this order. Write down the start and end time of each.

### 4.1 Network and joins

| # | Who | Do | Expected |
|---|---|---|---|
| 1 | Officer | **Networks > Add Network**. Name `Release Test Net`, authority `Release Test Authority`, officer name, title `Election Officer`. Tick **Sign**, tap **Create**. | A new install opens **Secure Signing Setup** first. Finish it, then tap **Create** again. The network is listed. |
| 2 | Officer | **Settings > Keep screen on**, then **Serve … from this phone**, then **Keep syncing when locked** | The "No phone serves this authority" notice goes away |
| 3 | Officer | **Registration Requests > Bulk Import / Sync > Enable Encrypted Intake** | Turned on after one confirmation. **Without steps 2 and 3, no voter can register.** |
| 4 | Officer | Tap **Invite voters** next to the network. Keep the app open. | QR code, 16-character fingerprint and expiry are shown. To send the code to someone, use **Share join code**. |
| 5 | Keyholders, extra Authority phone | **Join a network**, scan the QR, compare the fingerprint, **Join network** | "You joined …". Turn on **Keep screen on** and **Keep syncing when locked** here too. Takes about a minute. |
| 6 | Voters | **Settings > Join a network**, then the same | "You joined …". Takes 1 to 13 minutes. |

If the fingerprints differ, stop. Send join codes and seat invitations privately, and never put them in the test record.

### 4.2 Election

| # | Who | Do | Expected |
|---|---|---|---|
| 7 | Officer | **Elections > Create Election**. Type **Official**, title `Release Test Election`, two keyholders, threshold **2 of 2**, times from the table below. | **Propose** works after one confirmation |
| 8 | Officer | Open the election and read every saved time back | Same as planned. A wrong time cannot be repaired later in the run. |
| 9 | Officer | **Registration Policy > Don't Require Attestation**, then confirm the card that appears | Shows not required. Skip this step when you are testing attestation itself. |
| 10 | Officer | Invite each keyholder; send each invitation privately. Send **one** each. | Each shows **Accepted** after the keyholder accepts |
| 11 | Keyholders | Keep the app open; fingerprint when asked | **Key generation complete** on both. Takes 30 seconds to 16 minutes. |
| 12 | Officer | **Create Ballot Template**. Question `Best fruit?`, type **Select**, min 1, max 1; options `Apple`, `Banana`, `Mango`. Tap **Propose**. | Status is Proposed |
| 13 | Officer | Open the ballot again, **Submit for confirmation**, then **Tasks** and sign it. The task can take a moment to appear. | Status is **Confirmed**; signing can take over a minute. Voters cannot vote before this. |

**Election times.** Choose **R**, the end of registration, at least 60 minutes after you propose. With only fast devices, 45 minutes is enough.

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

Three rules matter:

- Times must be in this order.
- **Date must be after Certification Starts.** Once Date passes, the election disappears from the voters' phones.
- **Closed must not be before Date.**

### 4.3 Registration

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

- Allow 7 to 15 minutes per batch.
- **If a voter looks stuck, do not register again.** On Android that makes a new key and can lose the voter. First have the officer sync and look for the request in **Association Requests**.
- All voters must be registered before Registration Ends.

### 4.4 Voting

| # | Who | Do | Expected |
|---|---|---|---|
| 17 | Keyholders | Lock the phones and unplug them before voting opens | They stay connected, because **Keep syncing when locked** is on |
| 18 | Voters | When voting opens, tap **Vote now**. Voter 1 picks `Apple`, voter 2 `Banana`, voter 3 `Apple`. Submit and give the fingerprints. | "Vote saved". The vote is **only on this phone** so far. |
| 19 | Voters | Each voter taps **Send my vote** when their vote is saved. They do not have to tap at the same moment. | The app waits until at least 3 voters are sending, then sends their votes as one group. Until then it shows that it is waiting for other voters. |
| 20 | Voters | Keep the screen open while waiting. When the group forms, confirm with fingerprint or Face ID **within one minute**. | "Your vote has been sent to the election." Takes 1 to 6 minutes. |

- "This election's ballot isn't available yet" can show just after voting opens. Go back and tap **Vote now** again.
- A vote is only sent together with at least 2 others. Do not leave one or two voters for the end: if fewer than 3 are still waiting, their votes cannot be sent. With few voters, agree on a time when everyone has the Send screen open.
- A voter who has tapped **Send my vote** must keep the app open until it says the vote was sent.
- A late or missed fingerprint breaks the group for everyone. The app then tries again.
- Every vote must be sent before voting ends. An unsent vote is not counted.

### 4.5 Keys, results and certification

| # | Who | Do | Expected |
|---|---|---|---|
| 21 | Officer | Open **Results** before the keys are released | "Results are locked", 0 of 2 |
| 22 | Keyholders | At Releasing Keys: **Tasks**, open the Release task, **Release My Share**, fingerprint | "Your share has been released". If the first try fails, try once more. |
| 23 | Officer | **Results**, then **Refresh** | Valid votes 3, Apple 2, Banana 1, Mango 0, "Decrypted with 2 released key shares" |
| 24 | Officer | After Validation, **Publish results** and confirm | "An officer published this count… It matches the count on this device." |
| 25 | Officer | At Certification Starts, **Certify** as positive | The certification is shown on the election |
| 26 | Every phone | Open **Results** | Same counts everywhere, and "It matches the count on this device" (or "this phone"). The Authority phones also show the same number of vote blocks and tally root; the Voter app does not show these. The Voter opens results from **Timeline > View results** and can take about 40 s to count. |

**The election passes only if** it is certified, every vote cast is counted, there are 0 invalid votes, the count matches what the voters
chose, and every phone shows the same result. If one vote is missing, record the run as **partial**, not as a pass.
