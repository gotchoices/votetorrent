# Android builds and releases

There are two distinct things here, and keeping them separate is the whole design:

| | Who | Key | Publishable |
|---|---|---|---|
| **Verification builds** | CI, on every push — [`build-android.yml`](../../.github/workflows/build-android.yml) | debug (committed) | no |
| **Release builds** | the key holder, locally | the real VoteTorrent keystore | yes |

**The signing key never leaves the key holder's machine.** No keystore is uploaded
to GitHub, no signing secrets exist on the repository, and CI cannot produce a
publishable artifact even if it wanted to.

## 1. Verification builds (automatic, no key)

Every push and pull request builds **release-variant** APKs for both apps and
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

`yarn ship:apk`, from either app directory, is the whole release in one command: it
adds one to that app's `versionCode` (`scripts/bump-version-code.sh`), runs
`build:apk`, then `publish:apk` (the app's `./publish`, which copies the APK to
votetorrent.org by scp). The steps are chained with `&&` on purpose: a failed build must
not upload, or the previous APK stays on the server looking like the new one. Commit
the `versionCode` change with the release. `versionName` and the iOS build number are
not changed.

## 3. Publishing

Three separate places hold artifacts, and it is worth keeping them straight:

| Where | What lives there | Updated by |
|---|---|---|
| your disk | `android/app/build/outputs/apk/release/app-release.apk` | `yarn build:apk` |
| GitHub Releases | the `.apk` files people download | `gh release upload` |
| votetorrent.org | `web/join.html` — the *page* holding the download links | `web/publish` (scp) |

votetorrent.org hosts the **page**; GitHub hosts the **files**. The download
links in `join.html` point at
`github.com/gotchoices/votetorrent/releases/download/...`, so an APK never
touches the web server.

Create the rolling release first if it does not exist yet — `gh release upload`
fails against a tag that has no release behind it:

```bash
gh release create latest-voter --prerelease --latest=false \
  --title "Rolling: latest Voter APK" --notes "Always the newest Voter APK."
```

`--prerelease --latest=false` keeps these rolling tags from hijacking the
"Latest" badge on the Releases page.

### Rename before uploading — the filename becomes the URL

A release asset carries both a `name` and a `label`. The permalink is built from
the **name**, and `gh` takes that from the basename of the file you hand it.
Gradle emits `app-release.apk`, so uploading that path directly publishes
`.../download/latest-voter/app-release.apk` and leaves the documented permalink
returning 404 — with the upload itself reporting success.

Copy to the permalink's filename first:

```bash
VOTER=apps/VoteTorrentVoter/android/app/build/outputs/apk/release/app-release.apk
AUTH=apps/VoteTorrentAuthority/android/app/build/outputs/apk/release/app-release.apk

cp "$VOTER" /tmp/votetorrent-voter-latest.apk
cp "$AUTH"  /tmp/votetorrent-authority-latest.apk

gh release upload latest-voter     /tmp/votetorrent-voter-latest.apk     --clobber
gh release upload latest-authority /tmp/votetorrent-authority-latest.apk --clobber
```

`gh`'s `file#label` syntax does not solve this — it sets the label, which is
display text only, and leaves the name and therefore the URL unchanged.

The retired CI workflow did the same copy before publishing
(`cp "$SRC" "$STAGE_DIR/${slug}-latest.apk"`); doing it by hand is the step that
replaces it.

Then confirm the permalinks actually resolve, rather than trusting the upload:

```bash
for u in latest-voter/votetorrent-voter-latest.apk \
         latest-authority/votetorrent-authority-latest.apk; do
  printf '%s  %s\n' \
    "$(curl -sIL -o /dev/null -w '%{http_code}' \
       "https://github.com/gotchoices/votetorrent/releases/download/$u")" "$u"
done
```

Both must print `200`. These are the exact URLs `web/join.html` links to, so a
404 here is a dead download button on votetorrent.org.

Then, only if the HTML changed:

```bash
cd web && ./publish html
```

## 4. Changing the signing key or application id

Both are **permanent** once an app is published. Android treats a build signed
with a different key, or carrying a different `applicationId`, as a different
app: existing users cannot update in place and must uninstall and reinstall.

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
