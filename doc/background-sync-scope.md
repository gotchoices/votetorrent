# Background work for the VoteTorrent apps: scope

Status, 2026-12-04, branch `feat/background-sync` (from `86e9cb32`), uncommitted:
- Done: the shared native and JS pieces, the Voter join, and the hold points in section 6.
- Tested on host with jest and mocha.
- Not yet: no device or emulator run, no full Gradle or Xcode build.

User direction: every long-running operation keeps running when the app leaves the screen.

## 1. The problem

Each phone runs its own libp2p/Sereus `CadreNode` in the app's main Hermes runtime, with its strand databases (Quereus over Optimystic) on LevelDB. Every strand write needs a super-majority of members. A member whose app is not on screen stops answering, so one locked or backgrounded phone can stall every other phone's writes. In the 30 Nov device run, the key-release shares never reached the officer phone after one phone stalled.

Before this work, the only fix was to keep the app open with the screen unlocked: Authority Settings > Keep screen on (`src/engines/keep-awake.ts`).

## 2. Where the network runtime lives

| | Authority | Voter |
|---|---|---|
| Node boot | `src/providers/CadreNodeProvider.tsx`: one mount effect calls the shared `bootCadreNode` / `buildCadreNodeOptions` (`packages/workflows/src/common/cadre-node-options.ts`) | `src/providers/CadreNodeProvider.tsx`, same shape |
| Node stop | Only on provider unmount (process exit or JS reload) | same |
| Engines | `src/engines/engine-factory.ts` via `AppProvider` | via `VoterAppProvider` |
| Hibernation | `hibernation: { enabled: false }`; cadre-core's `hibernateAll()` is never called | same |

Neither app reacts to AppState for the node. Before this work, AppState was read only by single screens, for example the DKG loop in `KeyholderScreen.tsx` and `canPrompt` in the Voter's `vote-send-flow.ts`.

### What happens when the app leaves the screen (verified in RN 0.87.1 source)

1. **Android stops JS timers at once.** `JavaTimerManager.onHostPause()` removes the timer frame callback. Timers fire again only on `onHostResume`, or while a headless JS task is active (`onHeadlessJsTaskStart`); see `ReactAndroid/.../modules/core/JavaTimerManager.kt` lines 72-145. Bridgeless still uses this class (`runtime/ReactInstance.kt:138`).
   - Every libp2p, Optimystic and cadre-core keep-alive is timer-driven, so they all stop.
   - That includes the self-record heartbeat: 7.5 min, against a 15 min `DEFAULT_PEER_RECORD_MAX_AGE_MS` in cadre-core `peer-record.js:39-44`.
2. **Android freezes or kills a cached process soon after.**
3. **iOS keeps timers firing in the background, on an `NSTimer`** (`RCTTiming.mm` `appDidMoveToBackground` / `scheduleSleepTimer`), but suspends the whole app within seconds unless a background task is open.
4. **With the screen off and no wake lock, the Android CPU deep-sleeps.**

## 3. Android choices

### 3.1 A dataSync foreground service

A foreground service (FGS) keeps the process at the `FOREGROUND_SERVICE` state. That means no freezing and no cached-app kill. Per AOSP, network access and partial wake locks also keep working in Doze; to be confirmed on device.

| Type | Fit | Limits | Policy |
|---|---|---|---|
| **`dataSync`** (chosen) | Keeping a replicated database in sync with peers | Android 15+: about 6 h per 24 h in the background. Then `onTimeout` fires and the service must stop within seconds. The timer resets when the user opens the app. | Standard. We plan for sideloaded APKs. |
| `connectedDevice` | Poor: meant for Bluetooth, USB or NFC devices | none | Likely rejected |
| `specialUse` | Honest fit, no time limit | needs a subtype property | Play review. The fallback if 6 h bites. |

Rules the design follows:
- **Notification.** A visible ongoing notification is mandatory. On Android 13+ it needs `POST_NOTIFICATIONS`; when refused, the work still runs.
- **No start from the background (Android 12+).** `startForegroundService` throws `ForegroundServiceStartNotAllowedException` while the app is in the background. Consequences:
  - Holds start while the app is open.
  - A refused start is retried at the next AppState `active`.
  - Notice changes while the service runs (notably the approval notice) re-post the notification through `NotificationManager.notify`. They never call `startForegroundService` again.
- **`startForeground` within about 5 s** of every `startForegroundService`.

### 3.2 Partial wake lock (inside the service)

Without it the CPU sleeps with the screen off and the timers stall. It is held only while the service runs.
- Risk: Play vitals' excessive-wake-lock metric.
- To check on device: Choreographer keeps ticking with the display off (SurfaceFlinger synthetic VSYNC).

### 3.3 Wi-Fi lock: not used

`WIFI_MODE_FULL_HIGH_PERF` is deprecated, and `LOW_LATENCY` only applies with the screen on. Add one only if device logs show the relay WebSocket dropping with the screen off.

### 3.4 Battery-optimisation exemption: not requested

An FGS already gets network and wake locks in Doze, and `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` is Play-restricted. Use the no-permission settings intent only if tests show it is needed.

### 3.5 Doze and OEM killers (MIUI, Redmi 8)

MIUI kills apps, including FGS apps, unless the user turns on Autostart, sets Battery saver to "No restrictions", and locks the app in Recents. Plan in-app help text for Xiaomi, Redmi and POCO phones. dontkillmyapp.com lists other vendors.

### 3.6 Keep the existing JS runtime alive; no second runtime

The node, its LevelDB handles and its strand databases live in the main Hermes runtime. A separate headless runtime would boot a second node on the same storage, which is ruled out.

The native module starts one headless JS task in the app's current React context (`HeadlessJsTaskContext.startTask`). This is the same context `HeadlessJsTaskService` itself uses (`reactHost.currentReactContext`). The task body is a promise that stays pending until the work ends. An active task is what makes React Native keep JS timers running while the app is paused. Nothing else moves.

### 3.7 One shared native implementation, in `packages/attestation-native`

- **Why there:**
  - Both apps already autolink it on Android and iOS, so there is no new workspace, no `yarn.lock` change and no hand-edited Xcode project.
  - Its podspec globs `ios/**/*.{swift,h,m,mm}`.
  - It already holds non-attestation native helpers (file share, secure screen, sign cancel).
- **Android:**
  - `android/src/main/java/org/votetorrent/attestationnative/BackgroundSyncService.kt`: the dataSync FGS, ongoing notification, partial wake lock, `onTimeout`, not sticky.
  - `BackgroundSyncModule.kt`: `VtBackgroundSync` with `start` (or re-post), `stop`, `isRunning`, and the headless keep-alive task. It is a plain module served by TurboModule interop and listed in `AttestationNativePackage` with `isTurboModule = false`.
  - The service and its four permissions are declared in the library manifest, and both apps also list the permissions. The icon is `res/drawable/ic_stat_background_sync.xml`.
- **iOS:** `ios/VtBackgroundTask.m`: `VtBackgroundTask.begin(name)` / `end(id)` around `UIApplication.beginBackgroundTask`. The expiration handler ends the task itself.
- **JS:** `src/background-hold.ts`, exported from the package index:
  - `holdBackground(reason)` / `withBackgroundHold`: counted per reason; the notification shows the newest reason still held.
  - `configureBackgroundHold`: each app's translated copy.
  - `awaitForegroundForPrompt` / `runPromptStep`: see section 7.
  - `registerBackgroundKeepAliveTask`, `requestBackgroundNotificationPermission`.
  - On iOS, every return to the foreground ends the old background task and starts a fresh one, so each departure gets its own ~30 s.
- **The seam for shared code:** `packages/workflows/src/common/background-work.ts`, exported from the workflows root.
  - `setBackgroundWorkPort` (each app installs `holdBackground` at startup).
  - `withBackgroundWork(reason, run)` / `holdBackgroundWork(reason)`.
  - `holdWhileUnshared(source)`.
  - It is pure, so the CLI installs nothing and every hold is a no-op there. The purity guard still passes.
- **App startup wiring**, called from each `index.js`: `apps/VoteTorrentAuthority/src/engines/background-hold-setup.ts` and `apps/VoteTorrentVoter/src/engines/background-hold-setup.ts`. Each installs its translated copy, the workflows port and the Android keep-alive task. The Authority's `src/engines/background-sync.ts` holds only the screen hook and the Settings check, so importing it never loads i18n.

## 4. iOS: what is realistic

| Mechanism | Gives | Use |
|---|---|---|
| `beginBackgroundTask` | about 30 s after leaving the app | **Used** for every hold |
| `BGAppRefreshTask` / `BGProcessingTask` | rare, OS-scheduled runs | Too rare for live consensus. Maybe later for catch-up. |
| VoIP / audio / location modes | continuous | App Review rejects this use |
| Silent push | short wake-up | Needs an APNs server, which the design has none of |

Tell iOS users to keep the app open, on a charger with Keep screen on, during election duties. Guided Access can pin an unattended phone.

iOS phones should not be a network's only always-on members. Prefer an Android phone or a desktop/CLI peer.

## 5. Voter join

- **Hold:** `apps/VoteTorrentVoter/src/providers/VoterAppProvider.tsx` `joinNetwork`.
  - After the `no node` early return, it asks for the notification permission (Android 13+; the join continues either way).
  - It then runs the existing body, unchanged, inside `withBackgroundWork('network-join', ...)`. The hold is released in `finally` on success, a failed join and a throw.
  - The join logic and timeouts are not touched.
- **Android:** an ongoing notification titled "Joining the election network…" for as long as the join runs.
- **iOS:** about 30 s after leaving the app.
- **Copy:** `JoinNetworkScreen.tsx` shows one line under the join progress.
  - Android: "You can leave the app while it joins. A notification shows until it is done."
  - iPhone: "Keep the app open until it joins. If you leave, iPhone pauses the join after a few seconds."
  - English and Spanish, keys `join:leaveAppAndroid` / `join:leaveAppIos`.
- **Setup:** `src/engines/background-hold-setup.ts`, called from `index.js`. It installs the copy, the workflows port and the Android keep-alive task.
- **Tests:**
  - `VoterAppProvider.test.tsx` "the join keeps running in the background": the hold is held during the join and released on success, failure and throw, and none is taken when the node has not started. A negative control (wrap removed) fails it.
  - `src/engines/__tests__/background-hold.test.ts`: the shared holder.

## 6. Hold points (file : function)

Holds start and end in shared workflow code where possible, so leaving a screen does not end them.

| Reason | Where | Ends |
|---|---|---|
| `network-join` | `apps/VoteTorrentVoter/src/providers/VoterAppProvider.tsx` : `joinNetwork` | when the join settles (`finally`) |
| `registration` | `packages/workflows/src/voter/registration-ceremony.ts` : `runRegistrationCeremony` (submit and the officer-decision wait, `pollForNotice`) | when the ceremony settles |
| `vote-send` | `packages/workflows/src/voter/run-vote-send.ts` : `runVoteSend` | when the send settles. The consent prompt still waits for the app via `canPrompt`, unchanged. |
| `key-generation` | `packages/workflows/src/authority/keyholder-dkg-driver.ts` : `driveKeyholderDkg` (each round) | when the drive settles |
| `key-generation` | `apps/VoteTorrentAuthority/src/engines/keyholder-dkg-runner.ts` : the app-level runner (section 6a) | while any seat is active: until generation completes or fails, or a prompt is declined. It is no longer tied to the Keyholder page. |
| `key-release` | `packages/workflows/src/authority/key-release-ceremony.ts` : `releaseKeyholderShare` | when the release settles, then `share-changes` below until the share has reached another member |
| `share-changes` | `packages/workflows/src/common/background-work.ts` : `holdWhileUnshared`, attached in both apps' `CadreNodeProvider.tsx` commit-tracker effect | while this phone holds commits no other member has yet (`CommitDurabilityTracker`, excluding unfollowed ones). Let go after 30 min with no change; taken again on the next change. |
| `peer-sync` | `packages/workflows/src/authority/attach-peer-sync-binding.ts` : `createPeerSyncBinding().syncNow` | when the pass settles |
| `registration-intake` | `packages/workflows/src/authority/registration-bridge.ts` : `createRestRegistrationSyncBinding().syncNow` | when the pass settles |
| `results` | `apps/VoteTorrentAuthority/src/screens/elections/ElectionResultsScreen.tsx` : `compute` (the tally count) and `publish` (`publishElectionTally`) | when each settles |
| `serve-authority` | `apps/VoteTorrentAuthority/src/components/ServeAuthorityHold.tsx` (mounted in `App.tsx` under `AppProvider`) | while this phone is in any served authority's `AuthorityPeer` list. It re-reads on `App.AuthorityPeer` / `App.Officer` changes and never creates a device user. |
| `stay-connected` | `apps/VoteTorrentAuthority/src/providers/SettingsProvider.tsx` : `SyncWhenLocked` | while Settings > "Keep syncing when locked" (off by default, Android only) and Keep screen on are both on |

Tests:
- `packages/workflows/test/common/background-work-holds.spec.ts`: each workflow hold point is held and released, including on failure.
- `background-work.spec.ts`: the seam and `holdWhileUnshared`.
- `keyholder-dkg-runner.test.ts`, and `KeyholderScreen.dkgPoll.test.tsx` P4, P5, P10 and H1-H3.
- The Authority's `background-sync.test.tsx`: the port, the screen hook, the settings combinations and the copy.

## 6a. Keyholder key generation: the app-level runner

Key generation used to be driven by `KeyholderScreen`'s focus effect, so it stopped as soon as the keyholder opened another page. It now runs in `apps/VoteTorrentAuthority/src/engines/keyholder-dkg-runner.ts`, one runner per app process.

- **Started by** `src/components/KeyholderDkgRunnerHost.tsx`, mounted in `App.tsx` under `AppProvider`.
- **Finding seats** (`listLocalKeyholderSeats`). It never prompts, and does nothing on a phone with no keyholder identity.
  - This phone's keyholder identities (an AsyncStorage read).
  - Only those whose signing key is in the vault (`hasSecret`).
  - Then one engine read, `IKeyholderDkgEngine.listKeyholderSeats(userIds)` (new in vote-core and vote-engine): seats on each election's current revision with no signature-valid `ElectionKey` yet. That is two plain table reads, with no snapshot and no vault.
  - It looks again when a network opens, and on `App.Keyholder` / `App.ElectionRevision` / `App.ElectionKey` changes.
- **Driving.**
  - While any seat is active, it drives each one in turn every `DKG_POLL_INTERVAL_MS` (10 s) with `driveKeyholderDkg`, one drive at a time. An interval tick while a drive runs is dropped.
  - It holds `key-generation` background work while any seat is active, so it keeps going in the background.
  - A check with nothing due never prompts, and the keyholder session allows at most one prompt per drive.
- **Stopping and resuming.**
  - A seat stops on complete, failed or threshold-too-low, and after a declined prompt.
  - `resume()` wakes declined seats. It runs when the Keyholder page or the Tasks tab opens.
  - A resume never wakes a seat declined after it was asked for, so one opening never prompts twice.
  - A new revision of a finished seat starts it again.
- **The Keyholder page** is a view of the runner, with no second loop.
  - Each focus re-reads the election (invite state and the names for the overdue notice).
  - It then `watch`es its seat, which drives it afresh. A seat this phone does not hold (an officer following someone else's) is driven read-only, only while watched.
  - The notice copy is now `keyholderDkgRunsInBackground` on Android and `keyholderDkgRunsWhileOpen` on iPhone, replacing `keyholderDkgStayOnPage`.
- **Prompt safety**, now that a prompt can come up on any page:
  - Prompts are one at a time process-wide (`withPromptLock` in attestation-native's `runPromptStep`, used by signing, unseal and unwrap).
  - The keyboard is closed before any certain prompt (the MIUI undrawn-dialog bug).
  - The runner waits before each drive while one of the app's full-screen RN Modals is up (`src/engines/prompt-blockers.ts`, marked in `PairBrowserScreen`, `JoinCodeScanner` and `VoterInviteQrView`). A system fingerprint dialog would open under such a modal, unseen.
  - Prompts the user starts from inside a modal are not affected.
- **Tests:** `src/engines/__tests__/keyholder-dkg-runner.test.ts` (14), the updated `KeyholderScreen.*.test.tsx` suites, and `packages/vote-engine/test/keyholder-seats.spec.ts`.

## 7. Fingerprint and Face ID while in the background

A prompt cannot show in the background. A long operation that reaches one now waits instead of failing:
- `awaitForegroundForPrompt()` resolves at once on screen. iOS `inactive` under its own Face ID sheet counts as on screen.
- Otherwise it switches the ongoing notification to "Open VoteTorrent to approve" (high-importance channel) and resolves when the app comes back.

Gated call sites:
- `packages/attestation-native/src/real-attestation-producer.ts`: both `signWithDeviceKey` calls. The wait sits before the abort check, which stays the last step before the native call.
- `secret-seal.ts` `unsealSecret` (always prompts).
- `secret-wrap.ts` `wrapSecret` / `unwrapSecret`, when `requireAuth`. With an auth window open (`authWindowSeconds > 0`, for example a keyholder session) it tries first, then waits and retries once on a failure.
- `apps/VoteTorrentAuthority/src/engines/device-signer.ts`, before `signWithDeviceKey`.

Not gated: the provisioning screens, which are always in the foreground.

iOS posts no notification; the step simply waits for the app.

## 8. What a build needs

- **Android:** nothing extra; autolinking picks up the new module and the library manifest.
  - Checked: `:app:compileDebugKotlin -PreactNativeArchitectures=arm64-v8a` on the Voter, `BUILD SUCCESSFUL`. This compiles the shared library's Kotlin.
  - Not checked: manifest merging and resource linking, which `assembleDebug` covers.
- **iOS:** run `pod install` in `apps/VoteTorrentVoter/ios` and `apps/VoteTorrentAuthority/ios`, so the `AttestationNative` development pod's file list includes `VtBackgroundTask.m`. The podspec and `Podfile.lock` do not change.
  - No Info.plist change: `beginBackgroundTask` needs no `UIBackgroundModes`.
  - Not built yet.
- **JS:** rebuild `packages/vote-core`, `packages/vote-engine` (new `listKeyholderSeats`) and `packages/workflows` before bundling or app jest runs; the apps read their `dist`. For example: `yarn workspace @votetorrent/vote-core build`, then the same for `vote-engine` and `workflows`.

## 9. Risks

- **Screen-off timer cadence** on some OEMs (section 3.2). Device test T3.
- **Battery.** An all-day officer wake lock. Duty-bound holds and the 30 min cap on the replication hold limit it.
- **Android 15's 6 h dataSync limit** for long serving windows. The service stops cleanly, restarts when the app is opened, and `specialUse` is the fallback.
- **MIUI kills the app anyway** (section 3.5).
- **An operation that starts while the app is already in the background** cannot start the service. It runs as far as Android lets it and is covered from the next foreground. In practice:
  - every user-started operation begins on screen;
  - the replication hold begins during an operation that already holds.
- **A drive that starts just before a modal opens** can still show its prompt under that modal. The runner only checks for modals before a drive.
- **RN `Alert` dialogs are not marked as blockers.** They are short-lived.
- **Memory:** a longer-lived process meets the Nitro `JSICache` leak sooner.

## 10. Remaining work

1. **Device proof**, emulator first, then the Redmi (section 11). Nothing here has run on a device.
2. **Done:** the app-level keyholder DKG runner (section 6a).
3. **MIUI help text** in Settings.
4. **iOS:** decide whether a `BGProcessingTask` catch-up is worth it.
5. **Done:** the `KeyholderScreen` copy now says key generation keeps going by itself (Android and iPhone wording).
6. **Consolidate the Authority's old screen-level holds** if more appear. The shared module already covers them.

## 11. Test plan (not run yet)

Emulator (Pixel AVD, API 35), then the Redmi 8:

- **T1:** start a join (Voter) or key generation (Authority). The notification appears, and `adb shell dumpsys activity services org.votetorrent.<app>` shows `BackgroundSyncService` with `isForeground=true types=0x1`.
- **T2:** press Home during the operation. With the vtDebug recipe, check that the process stays at FGS proc state and that its timers keep logging.
- **T3:** screen off for 20 min while serving an authority. A second peer still sees this phone's `CadrePeer` record refreshed.
- **T4:** Doze (`adb shell dumpsys deviceidle force-idle`). Repeat T3, and the relay connection stays up.
- **T5:** the work ends, so the service and notification go, and `dumpsys power` has no `VoteTorrent:backgroundSync` lock.
- **T6:** Android 15 limit: `adb shell device_config put activity_manager data_sync_fgs_timeout_duration 60000`. The service stops cleanly with no crash and restarts when the app is opened.
- **T7:** deny notifications. The work still runs.
- **T8:** lock the keyholder phone right after it releases its share. The officer receives it with no phone unlocked (the 30 Nov case).
- **T9:** background the app before a fingerprint step. The notification changes to "Open VoteTorrent to approve", the step waits, and it completes after opening.
- **T11:** a keyholder accepts a seat, then moves to Elections or Settings. Rounds keep advancing, and a due round's fingerprint prompt appears on that page. With the voter-invite QR open, the prompt waits until it closes.
- **T10, iPhone:** start a join, leave, and come back within 30 s. The join is still running.
