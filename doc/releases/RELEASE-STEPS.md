# Release steps: Voter and Authority apps

The working checklist for one release of both apps, Android and iOS. Follow it top to bottom.
The tests it calls for are in [TEST-STEPS.md](TEST-STEPS.md).
Background and troubleshooting: [RELEASE-ANDROID.md](RELEASE-ANDROID.md), [RELEASE-IOS.md](RELEASE-IOS.md),
[Authority Android](../../apps/VoteTorrentAuthority/BUILD-RELEASE.md),
[Voter iOS](../../apps/VoteTorrentVoter/BUILD-RELEASE-IOS.md),
[Authority iOS](../../apps/VoteTorrentAuthority/BUILD-RELEASE-IOS.md).

Facts below were checked on 30 Dec 2026 at commit `fb957331`. Run every command from the repo root unless it says otherwise.

## The order

1. Clear the blockers (section 1).
2. Freeze the code and set the versions (sections 2 and 3).
3. Set the relay list, locally only (section 4).
4. Run the computer tests (section 5).
5. Build **once** (section 6 for Android, section 9 for iOS).
6. Check those files, install them on phones and test them (section 7).
7. Publish **the same files you tested** (section 8 for Android, section 9 for iOS).
8. Check the download, commit, tag, announce (section 10).

## 1. Blockers to clear before a public release

| # | Blocker | Affects | How it was found | What clears it |
|---|---|---|---|---|
| B1 | **Google Play Integrity is not set up.** The two Play Console keys are empty, so a release Authority refuses every Android voter while attestation is required, which is the default. A release Voter also always asks Google for a token, and no Play project exists. | Android voters | `attestation-keys.generated.ts`; field tests since 23 Nov used special test builds because of this | Set up Play Integrity ([SETUP.md](../../packages/vote-engine/SETUP.md)). Never commit the keys. "Don't Require Attestation" makes the officer skip the check, but no unmodified release build has been shown to register an Android voter that way. |
| B2 | **The Voter's release certificate is not in the Authority's allowed list.** Only the public debug certificate is listed, and release builds drop it. | Android voters, when attestation is required | Same file, `EXPECTED_APP_CERT_SHA256_DIGESTS` | Section 6, step 4 |
| B3 | **The iOS permission-text check fails.** English and Spanish `InfoPlist.strings` lack the Local Network text in both apps, and the Photo Library text in the Authority. | iOS; the iOS CI build will fail | `node scripts/check-ios-usage-keys.mjs` prints `gate FAILED` | Add the missing texts and rerun until it passes |
| B4 | **"Web gates" fails on `master`** (29 Dec): the ui-web typecheck, the vote-engine suite and the browser persistence test. | Confidence in the shared engine | GitHub Actions | Fix each one, or write down why it does not affect the apps |
| B5 | **`yarn lint:screen-scroll` fails** on the Voter's `ScanScreen.tsx`: it has no scrolling area. | Voter, small phones or large text | Run 30 Dec | Make the screen scroll, or add it to the script's list of exceptions with a reason |
| B6 | **This Mac has no iOS distribution certificate**, only development ones. | TestFlight and App Store | `security find-identity -v -p codesigning` | Upload from the admin's Mac, or add the certificate |

If B1 is still open, you can release for iPhone voters and for Authority users, but **do not tell Android voters they can register**.
For an Android field test, use a test build instead (TEST-STEPS.md, section 3) and never publish it.

## 2. Freeze the code

- [ ] Everything for the release is merged into `master`, and both remotes (`origin`, `gotchoices`) point to the same commit.
- [ ] `git status --short` shows no changes except the two `bootstrap.config.json` files.
- [ ] Every development flag is off. This must print nothing:
  ```bash
  grep -nE "^export .*= true" apps/*/src/engines/proof-flags.generated.ts
  ```
- [ ] The party id is the real one. Both lines must say `'votetorrent'`:
  ```bash
  grep -n "const PARTY_ID" apps/*/src/providers/CadreNodeProvider.tsx
  ```
- [ ] No test-only edit is left in the source. This must print nothing:
  ```bash
  grep -rn "REHEARSAL BUILD" apps/*/src
  ```
- [ ] **Database rules compared with the last release.** Look at the `.qsql` changes since the last released commit:
  - A new table, a new index or a nullable column is safe on existing networks.
  - A changed `CHECK` can stop an existing network from opening ("We couldn't open this network on this device"). If one changed, tell testers they need a new network.
- [ ] **Join code format compared with the last release.** An older app refuses a code with a new field ("This isn't a valid join code").

## 3. Set the versions

Current values:

| App | Android `versionCode` / `versionName` | iOS build / version |
|---|---|---|
| Voter | 4 / 1.1.2 | 4 / 1.1.2 |
| Authority | 6 / 1.1.2 | 6 / 1.1.2 |

What is live on votetorrent.org is much older (uploaded 20 Aug 2026): Voter 1 / 1.0 and Authority 3 / 0.0.3.

1. Add one to each Android `versionCode`:
   ```bash
   sh scripts/bump-version-code.sh apps/VoteTorrentVoter
   sh scripts/bump-version-code.sh apps/VoteTorrentAuthority
   ```
2. If the visible version changes, edit it by hand, the same in both apps:
   - Android: `versionName` in `apps/*/android/app/build.gradle`
   - iOS: `MARKETING_VERSION` in Xcode, for Debug and Release
3. Leave the iOS build number. The upload lane raises it by itself.

Android refuses to install a lower `versionCode` over a higher one, so never reuse or lower a number.

## 4. Set the relay list (local only, never committed)

The repo keeps `bootstrap.config.json` empty on purpose. **An app built with the empty list cannot reach other phones or create join codes.**

- [ ] Put the current relay list in both `apps/VoteTorrentVoter/bootstrap.config.json` and `apps/VoteTorrentAuthority/bootstrap.config.json`.
- [ ] The two files match: `diff apps/VoteTorrentVoter/bootstrap.config.json apps/VoteTorrentAuthority/bootstrap.config.json` prints nothing.
- [ ] The relays answer **with the listed peer ids**. On 25 Dec the relays had new ids, and builds with the old list could not connect. Use the relay check in TEST-STEPS.md, section 2.
- [ ] If you change only this file after a build, clear the old bundle first, or Gradle reuses it with the old relay list:
  ```bash
  rm -rf apps/*/android/app/build/generated/assets/react/release
  ```

## 5. Computer tests

Every line must meet its expected result before you build.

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
| A8 | `yarn lint:peers`, `yarn lint:stubs`, `yarn lint:copy`, `yarn lint:screen-scroll` (run each one) | All pass | 30 Dec: the first three pass, **`lint:screen-scroll` FAILED**, blocker B5 |
| A9 | `yarn verify:relay-smoke` | `marker=PASS exit=0` | Pass (30 Dec) |
| A10 | `node scripts/check-ios-usage-keys.mjs` | Gate passes | **FAILED (30 Dec)**, blocker B3 |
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

## 6. Build Android

**Who can do this:** only the holder of the original VoteTorrent keystore. The APKs people have now are signed with the
"Got Choices Foundation" certificate. An APK signed with any other key will not install over them.
Neither the August keystores made on this Mac nor the debug key will do.

| App | SHA-256 of the certificate on the live APK (read 30 Dec 2026) |
|---|---|
| Voter | `5d17ec96b51ef4d0e1c41f3407778ef6fb456e273b2ee88599e6d99dd970b281` |
| Authority | `bd226631d45bd377c2a72952ba508c8ad30b548822df4355ead36525e6768811` |

1. **Tools:** Node 20.19 or newer, Yarn 4.7.0, JDK 17, the Android SDK, Ruby with Bundler.
2. **Signing values.** Take them from the password manager. Do not type them where shell history keeps them.
   ```bash
   export STORE_FILE_VOTETORRENT=/absolute/path/to/votetorrent.keystore
   export PASSWORD_STORE_VOTETORRENT=...
   export PASSWORD_KEY_VOTER=...
   export PASSWORD_KEY_AUTHORITY=...
   ```
3. **Check the keystore** (seconds):
   ```bash
   yarn verify:keystore
   ```
4. **Allow the Voter's certificate in the Authority** (once, clears B2). Try it without `--apply` first, read the diff, then apply and commit:
   ```bash
   bash scripts/pin-voter-cert-digest.sh 5d17ec96b51ef4d0e1c41f3407778ef6fb456e273b2ee88599e6d99dd970b281 --production
   bash scripts/pin-voter-cert-digest.sh 5d17ec96b51ef4d0e1c41f3407778ef6fb456e273b2ee88599e6d99dd970b281 --production --apply
   ```
   If the app will ship through Google Play, Google signs it again. Use the certificate shown in Play Console instead.
5. **Build both apps:**
   ```bash
   yarn build android
   ```
   The summary at the end must show ✔ for both apps. For Play Store bundles, use `yarn build android --aab`.
6. **Keep a copy** of both APKs outside the repo, named with app, version and commit. The next build overwrites them.
   They are at `apps/VoteTorrentVoter/android/app/build/outputs/apk/release/app-release.apk` and the same path under `VoteTorrentAuthority`.

**Do not use `yarn ship:apk` or `yarn release:apk` for a tested release.** They build and upload in one go, so nobody tests the
file that goes out. They also do not rebuild the shared packages, so an old engine can ship without any warning.

## 7. Check and test the built files

For each APK:

- [ ] The certificate matches the table in section 6:
  ```bash
  bash scripts/read-apk-cert-digest.sh apps/VoteTorrentVoter/android/app/build/outputs/apk/release/app-release.apk
  ```
  `yarn publish:apk` only refuses the debug key. It does **not** notice a wrong release key, so this check is yours.
- [ ] It carries its JavaScript: `unzip -l <apk> | grep index.android.bundle` prints one line.
- [ ] Version and app id are right: `$ANDROID_HOME/build-tools/<version>/aapt2 dump badging <apk> | head -1`
- [ ] Install and update tests pass (appendix A).
- [ ] The full election passes (TEST-STEPS.md, section 4) at this commit.
- [ ] Results are written down (appendix B).

**Go or no-go.** Publish only if all of these are true:

| Check | Go when |
|---|---|
| Blockers | Each one in section 1 is cleared, or accepted in writing |
| Computer tests | All at the expected result |
| Install and update | Pass on at least one low-end Android phone and one iPhone |
| Full election | Certified, every vote counted, the count matches the votes cast |
| Files | The ones you will upload are the ones you tested |

## 8. Publish Android

Publishing replaces the public download, so get a clear yes from the release owner first. You need `scp` access to the votetorrent.org server.

1. **Save the current public APKs** for a rollback:
   ```bash
   mkdir -p ~/votetorrent-previous-release && cd ~/votetorrent-previous-release
   curl -fO https://votetorrent.org/voter.apk
   curl -fO https://votetorrent.org/authority.apk
   ```
2. **Upload**, from the repo root:
   ```bash
   yarn publish:apk
   ```
   It copies to `voter.apk` and `authority.apk`, the files that [web/join.html](../../web/join.html) links to.
3. **Check the public files are yours.** Each pair of checksums must be equal:
   ```bash
   curl -s https://votetorrent.org/voter.apk | shasum -a 256
   shasum -a 256 apps/VoteTorrentVoter/android/app/build/outputs/apk/release/app-release.apk
   curl -s https://votetorrent.org/authority.apk | shasum -a 256
   shasum -a 256 apps/VoteTorrentAuthority/android/app/build/outputs/apk/release/app-release.apk
   ```
4. **Download from https://votetorrent.org/join.html on a phone**, install and open both apps.
5. Only if the page text changed: `cd web && ./publish html`

GitHub Releases is optional. The download page no longer links there.
On 30 Dec the `latest-voter` link returned 404, and `latest-authority` holds the August file.

## 9. Build and publish iOS

Nothing has been uploaded to TestFlight yet, so expect the first upload to need fixing along the way. Signed Release builds have run on
the iPhone 13 in many test elections, but only with a development certificate.

1. **Set up once:** Xcode has the paid team `6849Q7KVP5` under Accounts, and both projects have been opened with automatic signing on.
   Both apps must exist in App Store Connect: `org.votetorrent.voter` and `org.votetorrent.authority`.
2. **Checks:**
   ```bash
   node scripts/check-ios-usage-keys.mjs
   for t in scripts/fastlane/*_test.rb; do ruby "$t"; done
   ```
   On 30 Dec the Ruby tests passed and the first check failed (B3).
3. **Build a file for registered test phones:**
   ```bash
   yarn build ios
   ```
   It leaves `apps/VoteTorrentVoter/ios/build/VoteTorrentVoter.ipa`, and the same for Authority, and uploads nothing.
4. **Test it** (TEST-STEPS.md, section 4).
   A development-signed Voter fails attestation against a release Authority. That is by design: only TestFlight and App Store builds
   pass. Test attestation again with the TestFlight build.
5. **Upload to TestFlight:**
   ```bash
   export APPLE_ID=...
   export TEAM_ID=6849Q7KVP5
   export FASTLANE_APPLE_APPLICATION_SPECIFIC_PASSWORD=...
   yarn workspace votetorrent-voter release:ios:beta
   yarn workspace votetorrent-authority release:ios:beta
   ```
   This builds again from the same commit and raises the build number. The password variable name has not been tried yet;
   confirm it with `fastlane action upload_to_testflight`.
6. **Install from TestFlight** as an internal tester. Repeat the install test and one voter registration **with attestation required**.
   An attestation under the paid team worked on 8 Oct, but only in the development setting, so this is the first production proof.
7. **Download page:** show the iOS section only once testers can install the build. Follow RELEASE-IOS.md, section 8.
8. **App Store:** `release:ios:release` submits for review **and releases automatically** once approved. Run it only after a clear yes.

## 10. Finish

- [ ] Commit the version changes: both `build.gradle` files, plus each `project.pbxproj` the iOS upload changed.
- [ ] Before the commit and again before the push, make sure the relay lists are not included. This has gone wrong twice. Both must print nothing:
  ```bash
  git diff --cached --name-only -- 'apps/*/bootstrap.config.json'
  git diff --name-only origin/master..HEAD -- 'apps/*/bootstrap.config.json'
  ```
- [ ] Tag the released commit and push the tag.
- [ ] Record the version, commit, date, APK checksums, iOS build numbers and the test record.
- [ ] Tell testers what changed, and that **everyone on a network must update**. An older app is refused with "Update VoteTorrent…" once a newer one has opened the network.
- [ ] Unset the signing values: `unset STORE_FILE_VOTETORRENT PASSWORD_STORE_VOTETORRENT PASSWORD_KEY_VOTER PASSWORD_KEY_AUTHORITY`

## 11. If the release is bad

1. **Stop new installs:** from `~/votetorrent-previous-release`, copy the saved APKs back:
   ```bash
   scp voter.apk authority.apk root@gotchoices.org:/var/www/votetorrent.org/
   ```
2. **People who already updated cannot go back.** Android refuses the lower number. Fix the problem, or rebuild the old code, with a **higher** `versionCode`, and publish that.
3. **Do not tell voters to uninstall or clear the app.** A saved vote that was not sent exists only on that phone.
4. **iOS:** expire the build in TestFlight and upload a new one.
5. An old app may not open a network that the new one has upgraded. Test that before you suggest it.

## Appendix A. Install and update tests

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

## Appendix B. Result sheet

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
