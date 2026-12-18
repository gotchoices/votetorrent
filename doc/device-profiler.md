# Profiling the apps on phones

The phone version of `vt run --profile`. Each phone records every step it takes (join network, register, cast and send a vote, sync, approve a registration, accept a keyholder seat, …) and where that step's time went: encryption, decryption, signing, hashing, SQL, waiting on peers, garbage collection and JS-thread stalls. `vt profile report` turns the traces into `DEVICE-PROFILE.md`: one table per phone, a plain-language "why it took this long" for every step, and the same step compared across phones.

The trace holds names, timings, counts and 8-hex join keys only: never ids, keys, signatures, ciphertext or error text.

## 1. Build a profiled app

Profiling is off in every normal build. It is on only when Metro runs, or the release bundle is built, with `VT_PROFILE=1`:

```sh
cd apps/VoteTorrentVoter        # or apps/VoteTorrentAuthority
VT_PROFILE=1 yarn start         # debug build served by Metro
```

Metro prints `[vt-profile] Metro: profiled bundle, N noble wrappers`, and the app logs `[vt-profile] on role=… label=… file=…` when it starts.

A profiled build and a normal build come from the same checkout. **Before any device run that is not meant to be profiled, check that it isn't:**
- the running Metro was not started with `VT_PROFILE=1`, and its log has no `[vt-profile] Metro:` line;
- the app log has no `[vt-profile] on` line at start;
- a baked release bundle shows `PROFILE_ENABLED=!1`, not `!0`.

## 2. Run the election as usual

The trace is written on the phone to:
- Android: `/sdcard/Android/data/<app id>/files/vt-profile/<role>-<label>-<ms>.trace.jsonl`
- iOS: the app's `Documents/vt-profile/`

The label comes from the phone model (`redmi-8`, `sm-a085f`, …).

To time the app's start on Android, launch it with the profiler command instead of tapping the icon. `--cold` force-stops it first, so the time is a cold start (process start to first frame, as the phone measures it):

```sh
vt profile device launch <state> --label redmi-8 --device <adb serial> --cold [--app authority]
```

It appends `{t, cold, launchState, totalMs, waitMs, status}` to `ev/profile/<label>.startup.jsonl`. The trace itself also holds React Native's startup marks and the app version.

Optional extras while the run is going:

```sh
# per-thread CPU of the app (Android): is the JS thread saturated, or another thread? Each sample
# also has the app's memory (VmRSS), and every 5 s the battery level, temperature, charging
# source and thermal status
vt profile device threads <state> --label redmi-8 --device <adb serial> [--app authority]

# a Hermes CPU profile (debug build over Metro only): which package the JS time went to
vt profile device cpu <state> --label redmi-8 [--port 8081] [--seconds 120] [--app authority]
```

Both stop on Ctrl-C, or after `--seconds`.

## 3. Pull the traces and write the report

```sh
vt profile device pull <state> --device <adb serial> [--app authority] [--label redmi-b]
vt profile device pull <state> --ios --device <devicectl id>
vt profile report <state>
```

`<state>` is an absolute folder. The traces land in `<state>/ev/profile/`, and the report in `<state>/ev/profile/report/`:
- `DEVICE-PROFILE.md`
- `device-steps.csv`
- `device-summary.json`

Times in the report are Nepal time. Use `--label` to tell two phones of the same model apart.

## Reading a step

- **Own work:** the step's own code path. Each instant goes to the deepest instrumented call, so the parts add up to the wall time.
- **Around it:** everything else the phone did during the step, such as answering other peers, background sync, and Noise frames decrypted in socket callbacks.
- **Encryption vs decryption:** counted apart. `crypto.encrypt` and `crypto.decrypt` are the Noise link to peers. The `.data` variants are ballots, envelopes and pool votes.
- **Stalls:** the JS thread could not run on time; anything waiting on it waited too.
- **Mostly WAITING:** the phone was not the bottleneck. The time went to peers, the relay or the link.
- **CPU-BOUND:** the phone's own work was the bottleneck.
