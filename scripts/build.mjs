#!/usr/bin/env node
// One-step builds for the two mobile apps, driven through fastlane.
//
//   yarn build                       every workspace's `build` (unchanged behaviour)
//   yarn build android [app] [mode]  APK/AAB for the Voter and the Authority
//   yarn build ios [app] [mode]      .ipa (or a simulator build) for both apps
//
// A platform build does everything a fresh clone needs, in order: Ruby gems,
// a keystore/config check that fails in seconds rather than after the slow
// steps, `yarn install`, the workspace packages, CocoaPods (iOS), then the
// fastlane lane for each app. Nothing here uploads anything anywhere.
//
// Run `yarn build --help` for the options.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const APPS = {
  voter: { dir: "apps/VoteTorrentVoter", scheme: "VoteTorrentVoter" },
  authority: { dir: "apps/VoteTorrentAuthority", scheme: "VoteTorrentAuthority" },
};

// mode -> fastlane lane, the artifact it leaves (relative to the app dir), and
// the fast checks worth running before the slow steps.
const MODES = {
  android: {
    release: {
      lane: "build_apk",
      artifact: () => "android/app/build/outputs/apk/release/app-release.apk",
      preflight: (app) => ["verify_keystore", ...(app === "authority" ? ["verify_appattest_config"] : [])],
    },
    aab: {
      lane: "build_aab",
      artifact: () => "android/app/build/outputs/bundle/release/app-release.aab",
      preflight: (app) => ["verify_keystore", ...(app === "authority" ? ["verify_appattest_config"] : [])],
    },
    dev: { lane: "build_apk_dev", artifact: () => "android/app/build/outputs/apk/release/app-release.apk" },
    debug: { lane: "build_debug", artifact: () => "android/app/build/outputs/apk/debug/app-debug.apk" },
  },
  ios: {
    release: { lane: "build_ipa", artifact: (app) => `ios/build/${APPS[app].scheme}.ipa` },
    sim: { lane: "build_simulator", artifact: () => null },
  },
};

const HELP = `Usage:
  yarn build                         build every workspace (packages and apps)
  yarn build android [app] [mode]    build the Android apps
  yarn build ios [app] [mode]        build the iOS apps

  app    voter | authority           default: both

Android modes (default: a signed release APK)
  --dev      release-mode APK signed with the debug key — installable, not publishable,
             needs no keystore
  --debug    debug APK
  --aab      signed release bundle for the Play Store
  The signed modes need STORE_FILE_VOTETORRENT, PASSWORD_STORE_VOTETORRENT,
  PASSWORD_KEY_VOTER and PASSWORD_KEY_AUTHORITY. See apps/VoteTorrentAuthority/BUILD-RELEASE.md.

iOS modes (default: a development-signed release .ipa, not uploaded)
  --sim               unsigned debug build for the simulator — needs no Apple account
  --export=<method>   development (default), ad-hoc, app-store or enterprise
  The signed mode needs the paid Apple team set up in Xcode on this Mac.
  See apps/VoteTorrentVoter/BUILD-RELEASE-IOS.md.

Both platforms
  --skip-prepare   skip yarn install, the workspace package build and pod install
  --dry-run        print the steps without running them
`;

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

function parse(argv) {
  const opts = { platform: null, apps: [], mode: "release", skipPrepare: false, dryRun: false, exportMethod: null };
  const setMode = (mode) => {
    if (opts.mode !== "release") fail(`Pick one mode: --${opts.mode} and --${mode} were both given.`);
    opts.mode = mode;
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      console.log(HELP);
      process.exit(0);
    } else if (arg === "android" || arg === "ios") {
      if (opts.platform) fail(`One platform per run: got both ${opts.platform} and ${arg}.`);
      opts.platform = arg;
    } else if (arg in APPS) {
      if (!opts.apps.includes(arg)) opts.apps.push(arg);
    } else if (["--dev", "--debug", "--aab", "--sim"].includes(arg)) {
      setMode(arg.slice(2));
    } else if (arg.startsWith("--export=")) {
      opts.exportMethod = arg.slice("--export=".length);
    } else if (arg === "--skip-prepare") {
      opts.skipPrepare = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else {
      fail(`Unknown argument: ${arg}\n\n${HELP}`);
    }
  }
  if (opts.apps.length === 0) opts.apps = Object.keys(APPS);
  return opts;
}

const opts = parse(process.argv.slice(2));

function run(label, command, args, cwd, extraEnv = {}) {
  const shown = `${command} ${args.join(" ")}`;
  console.log(`\n▶ ${label}\n  ${shown}   (in ${relative(REPO_ROOT, cwd) || "."})`);
  if (opts.dryRun) return true;
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...extraEnv } });
  if (result.error) fail(`Could not start \`${command}\`: ${result.error.message}`);
  return result.status === 0;
}

function must(...step) {
  if (!run(...step)) fail(`Step failed: ${step[0]}`);
}

// No platform: the build every workspace has always had under this name.
if (!opts.platform) {
  const extras = process.argv.slice(2);
  if (extras.length > 0) fail(`\`yarn build\` without a platform takes no options (got: ${extras.join(" ")}).\n\n${HELP}`);
  must("Build every workspace", "yarn", ["workspaces", "foreach", "-A", "run", "build"], REPO_ROOT);
  process.exit(0);
}

const mode = MODES[opts.platform][opts.mode];
if (!mode) {
  fail(`--${opts.mode} is not a mode for ${opts.platform}.\n\n${HELP}`);
}
if (opts.exportMethod && !(opts.platform === "ios" && opts.mode === "release")) {
  fail("--export only applies to the signed iOS build (`yarn build ios`).");
}
if (opts.platform === "ios" && process.platform !== "darwin") {
  fail("iOS builds need a Mac with Xcode.");
}

// Gemfile.lock is kept on the Bundler it was resolved with (1.17.2, the macOS system
// Ruby), and each app's .bundle/config tells a newer Bundler to run as itself instead
// of switching to that version, which cannot start on Ruby 3.2+. Frozen keeps a newer
// Bundler from rewriting the lockfile as a side effect of a build.
process.env.BUNDLE_FROZEN = "true";

// fastlane refuses to run without a UTF-8 locale.
const fastlaneEnv = {
  LANG: process.env.LANG || "en_US.UTF-8",
  LC_ALL: process.env.LC_ALL || "en_US.UTF-8",
  // Keep the release-notes banner out of the build log.
  FASTLANE_SKIP_UPDATE_CHECK: "1",
  FASTLANE_HIDE_CHANGELOG: "1",
  ...(opts.exportMethod ? { VT_IOS_EXPORT_METHOD: opts.exportMethod } : {}),
};

function fastlane(label, app, lane) {
  return run(label, "bundle", ["exec", "fastlane", opts.platform, lane], join(REPO_ROOT, APPS[app].dir, opts.platform), fastlaneEnv);
}

// 1. Ruby gems (fastlane, CocoaPods). The two apps have separate Gemfiles.
for (const app of opts.apps) {
  const appDir = join(REPO_ROOT, APPS[app].dir);
  const installed = opts.dryRun || spawnSync("bundle", ["check"], { cwd: appDir, stdio: "ignore" }).status === 0;
  if (!installed) must(`Install Ruby gems (${app})`, "bundle", ["install"], appDir);
}

// 2. Fast checks, before anything slow: a wrong keystore password should cost
//    seconds, not a full package build.
for (const app of opts.apps) {
  for (const lane of mode.preflight?.(app) ?? []) {
    if (!fastlane(`Check before building (${app}): ${lane}`, app, lane)) {
      const hint = opts.platform === "android"
        ? "\nFor an installable build without the release keystore: yarn build android --dev"
        : "";
      fail(`${lane} failed for the ${app} app — nothing was built.${hint}`);
    }
  }
}

// 3. The workspace: node_modules and packages/*/dist are both gitignored, and
//    the release bundle is made from dist, so a stale dist ships stale code.
if (!opts.skipPrepare) {
  must("Install workspace dependencies", "yarn", ["install"], REPO_ROOT);
  must("Build the workspace packages", "yarn", ["workspaces", "foreach", "-At", "--include", "packages/*", "run", "build"], REPO_ROOT);

  if (opts.platform === "ios") {
    for (const app of opts.apps) {
      const iosDir = join(REPO_ROOT, APPS[app].dir, "ios");
      if (podsInSync(iosDir)) {
        console.log(`\n▶ CocoaPods (${app}): already in sync with Podfile.lock`);
      } else {
        must(`Install CocoaPods (${app})`, "bundle", ["exec", "pod", "install"], iosDir, fastlaneEnv);
      }
    }
  }
}

// The same test Xcode's "Check Pods Manifest.lock" build phase applies.
function podsInSync(iosDir) {
  const lock = join(iosDir, "Podfile.lock");
  const manifest = join(iosDir, "Pods", "Manifest.lock");
  return existsSync(lock) && existsSync(manifest) && readFileSync(lock, "utf8") === readFileSync(manifest, "utf8");
}

// 4. Build each app. One app failing does not stop the other, so a single run
//    reports both; the exit code is non-zero if either failed.
const results = [];
for (const app of opts.apps) {
  const ok = fastlane(`Build ${opts.platform} (${app}): ${mode.lane}`, app, mode.lane);
  const artifact = mode.artifact(app);
  const path = artifact ? join(REPO_ROOT, APPS[app].dir, artifact) : null;
  // A lane that reports success without leaving its artifact is a failure.
  const produced = opts.dryRun || !path || existsSync(path);
  results.push({ app, ok: ok && produced, path, missing: ok && !produced });
}

console.log("\n──────────────────────────────────────────");
console.log(`${opts.platform} build${opts.dryRun ? " (dry run — nothing was built)" : ""}`);
for (const r of results) {
  const detail = r.ok
    ? (r.path ? relative(REPO_ROOT, r.path) : "built")
    : (r.missing ? `lane passed but ${relative(REPO_ROOT, r.path)} is missing` : "FAILED — see the output above");
  console.log(`  ${r.ok ? "✔" : "✖"} ${r.app.padEnd(10)} ${detail}`);
}
if (opts.platform === "android" && opts.mode === "dev") {
  console.log("  Signed with the debug key: installable for testing, not publishable.");
}
console.log("──────────────────────────────────────────");

process.exit(results.every((r) => r.ok) ? 0 : 1);
