# Android builds and releases

The checklist to follow for a release is [RELEASE-STEPS.md](RELEASE-STEPS.md), and its tests are in
[TEST-STEPS.md](TEST-STEPS.md). This page is the background.

There are two distinct things here, and keeping them separate is the whole design:

| | Who | Key | Publishable |
|---|---|---|---|
| **Verification builds** | CI, on pull requests and pushes to `master` and `develop` — [`build-android.yml`](../../.github/workflows/build-android.yml) | debug (committed) | no |
| **Release builds** | the key holder, locally | the real VoteTorrent keystore | yes |

**The signing key never leaves the key holder's machine.** No keystore is uploaded
to GitHub, no signing secrets exist on the repository, and CI cannot produce a
publishable artifact even if it wanted to.

## 1. Verification builds (automatic, no key)

Every pull request, and every push to `master` or `develop`, builds **release-variant** APKs for both apps and
attaches them as workflow artifacts (Actions → the run → Artifacts, kept 14 days).

Release variant rather than debug, on purpose: the release path is where this
project's bugs have actually lived — the Metro production bundle and the Hermes
compile (`99ddcf0`, `7f430ae`, `599dda6`). A debug build skips JS bundling
entirely and loads from a Metro dev server, so it cannot catch any of them. The
workflow explicitly fails if the APK comes out without `assets/index.android.bundle`.

With no `STORE_FILE_VOTETORRENT` in the environment, `apps/*/android/app/build.gradle`
falls back to the committed debug key. The resulting APK installs and runs
standalone, so it is genuinely testable — it simply carries a different app
identity and must never be published.

Anyone can produce the same thing locally:

```bash
yarn build android --dev          # both apps, from the repo root, nothing to prepare first
```

or one lane at a time, in an already-prepared workspace:

```bash
cd apps/VoteTorrentVoter          # or VoteTorrentAuthority
yarn build:apk:dev
```

## 2. Release builds (manual, key required)

Only the key holder can make one. See
[apps/VoteTorrentAuthority/BUILD-RELEASE.md](../../apps/VoteTorrentAuthority/BUILD-RELEASE.md)
for the full signing setup.

```bash
export STORE_FILE_VOTETORRENT="$HOME/path/to/votetorrent.keystore"
export PASSWORD_STORE_VOTETORRENT='...'
export PASSWORD_KEY_AUTHORITY='...'
export PASSWORD_KEY_VOTER='...'

cd apps/VoteTorrentAuthority && yarn verify:keystore && yarn build:apk
cd ../VoteTorrentVoter        && yarn verify:keystore && yarn build:apk
```

`yarn build android` at the repo root does the same for both apps in one step: it
checks the keystore first, prepares the workspace, then runs `build_apk` for each.

`build_apk` runs `apksigner verify` on the result and **fails** if the APK carries
the debug certificate, so a missing or misspelled env var can never yield a
silently debug-signed "release".

`yarn ship:apk`, from either app directory, adds one to that app's `versionCode`
(`scripts/bump-version-code.sh`), runs `build:apk`, then `publish:apk`. **Do not use it for
a tested release:** it uploads a file nobody has tested, and it does not rebuild
`packages/*/dist`, so an old engine can ship. Build once with `yarn build android`, test
those APKs, then run `yarn publish:apk`. `versionName` and the iOS build number are not
changed by any of these.

## 3. Publishing

votetorrent.org hosts both the download page and the files:

| Where | What lives there | Updated by |
|---|---|---|
| your disk | `android/app/build/outputs/apk/release/app-release.apk` | `yarn build android` |
| votetorrent.org | `voter.apk` and `authority.apk`, the files people download | `yarn publish:apk` (scp) |
| votetorrent.org | `web/join.html`, the page linking to those two files | `cd web && ./publish html` |

`publish:apk` replaces the public file at once, so save the current one first. It refuses a
debug-signed APK but does **not** notice a wrong release key: compare the certificate with
the live APK before uploading. The commands for both, and for checking the upload, are in
[RELEASE-STEPS.md](RELEASE-STEPS.md), sections 6 to 8.

**GitHub Releases is no longer the download source.** `join.html` used to link to the
rolling `latest-voter` and `latest-authority` releases. On 30 Dec 2026 the `latest-voter`
link returned 404 and `latest-authority` still held the August 2026 APK.

## 4. Changing the signing key or application id

Both are **permanent** once an app is published. Android treats a build signed
with a different key, or carrying a different `applicationId`, as a different
app: existing users cannot update in place and must uninstall and reinstall.

The live APKs (August 2026) are signed with the "Got Choices Foundation" certificate, so
only that keystore can sign an update. Its fingerprints are in
[RELEASE-STEPS.md](RELEASE-STEPS.md), section 6.

Back up the keystore and its password somewhere durable (a password manager, not
this repo). Losing the key means the app can never be updated in place again.

Keystores are never committed — `apps/*/android/.gitignore` blocks `*.keystore`
and suffixed copies. Do not override that with `git add -f`.

When the Voter app's signing key or application id changes, update the pinned
values in
[`apps/VoteTorrentAuthority/src/engines/attestation-keys.generated.ts`](../../apps/VoteTorrentAuthority/src/engines/attestation-keys.generated.ts)
— the Authority app pins the Voter app's package name and signing-certificate
digest for device attestation, and a mismatch fails closed once the Play Console
keys there are provisioned.
