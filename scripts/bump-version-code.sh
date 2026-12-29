#!/usr/bin/env bash
set -euo pipefail
# Increment an app's Android versionCode. Android refuses to install a lower code over a
# higher one, and a browser-download reinstall of the same code is unreliable, so every
# shipped APK needs a new one; `yarn ship:apk` runs this before it builds. versionName is
# left alone: change it by hand when it means something. The iOS build number is separate
# and is not touched here (see doc/releases/RELEASE-IOS.md).
#   scripts/bump-version-code.sh <app dir>     e.g. apps/VoteTorrentVoter
APP="${1:?usage: bump-version-code.sh <app dir>}"
G="$APP/android/app/build.gradle"
[ -f "$G" ] || { echo "ERROR: $G not found" >&2; exit 1; }
cur=$(sed -n 's/^ *versionCode \([0-9]*\) *$/\1/p' "$G")
[ -n "$cur" ] && [ "$(printf '%s\n' "$cur" | wc -l)" -eq 1 ] \
	|| { echo "ERROR: expected exactly one 'versionCode <number>' line in $G" >&2; exit 1; }
next=$((cur + 1))
sed -i '' "s/^\( *versionCode \)${cur} *$/\1${next}/" "$G"
grep -q "^ *versionCode ${next}$" "$G" || { echo "ERROR: could not write versionCode $next to $G" >&2; exit 1; }
echo "versionCode $cur -> $next ($G)"
