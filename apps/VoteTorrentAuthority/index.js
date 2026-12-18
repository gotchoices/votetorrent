/**
 * @format
 */

// Polyfills MUST run before any library import (libp2p / Optimystic / Quereus).
// Spike 002 scaffold — see polyfills.bootstrap.js.
import './polyfills.bootstrap';

// The on-device profiler (off unless the bundle was built with VT_PROFILE=1; see metro.profile.js).
// Before native-crypto, so the native backends it installs are handed to the profiler too.
import './src/profiler/profiler-boot';

// Native SHA-256/512 + Ed25519 (react-native-quick-crypto) in place of the pure-JS ones above.
// After the bootstrap, whose shims it replaces; before App, because @libp2p/crypto probes
// WebCrypto Ed25519 once when it loads. See polyfills/native-crypto.js.
import './polyfills/native-crypto';

// Before App: see rnscreens-flags.js (keyboard open/close must not reset Screen sizes).
import './rnscreens-flags';

// Dev-only arming of the `debug` namespace filter, so Optimystic's diagnostic markers
// (cluster-tx:read-repair-triggered / cluster-fetch:solo-self-skip / commit:solo-cohort)
// actually reach logcat. Nothing else enables `debug` on React Native: its browser build
// reads localStorage (absent on RN) and falls back to process.env.DEBUG (never set by
// Metro), so those namespaces are silently OFF and a capture greps clean whether or not
// the code path ran. No-op unless __DEV__ && DEBUG_NAMESPACES is non-empty (committed
// default ''). Driven by scripts/run-read-repair-capture.sh. Logs under [optidbg].
import {armDebugNamespaces} from './src/engines/arm-debug-namespaces';
armDebugNamespaces();

import {AppRegistry} from 'react-native';
import App from './App';
import {name as appName} from './app.json';

AppRegistry.registerComponent(appName, () => App);

// Background work: long operations (key generation, a share release, registration intake, serving an
// authority) keep running when the app leaves the screen. Installs the notification copy, the workflows
// port and the Android headless keep-alive task. See src/engines/background-hold-setup.ts.
import {setUpBackgroundHold} from './src/engines/background-hold-setup';
setUpBackgroundHold();

// Phase 14 (D-16 / PERSIST-03) dev-only boot proof. Auto-selects write vs read
// from saved state so the manual test is launch → force-stop → relaunch.
// Disable via PROOF_ENABLED in persistence-proof-runner.ts. Logs under [proof].
// Phase 37 (D-05 / T-37-14): gated off STRAND_PERSISTENCE_PROOF_ENABLED — the
// strand runner below already calls runPersistenceProof(node) internally, so
// when strand mode is on this standalone solo call is redundant and races the
// strand runner on the shared PROOF_CHAIN_REF_KEY (see
// 37-DIAGNOSIS-boolean-default-reattach.md "Secondary finding").
// D-26a LOCAL half (49-CONTEXT D-26/D-26a). Dev-only; no-op unless
// __DEV__ && RECOVERY_BRANCH_PROOF_ENABLED (committed default false). Proves the API 30+
// BiometricPrompt DEVICE_CREDENTIAL recovery path signs and that the schema's own verifier
// accepts it -- WITHOUT needing a network. Below API 30 recovery is unsupported (D-26a
// RESCOPED 2026-08-21), so the runner records UNSUPPORTED-OS.
// Driven by scripts/run-recovery-branch-proof.sh. Logs under [d26a-local].
import {runRecoveryBranchProofRunner} from './src/engines/recovery-branch-proof-runner';
runRecoveryBranchProofRunner();

import {runPersistenceProof} from './src/engines/persistence-proof-runner';
import {STRAND_PERSISTENCE_PROOF_ENABLED} from './src/engines/proof-flags.generated';
if (!STRAND_PERSISTENCE_PROOF_ENABLED) {
  runPersistenceProof();
}

// Phase 17 (P2P-01) dev-only dial probe. Fire-and-forget; no-op unless
// __DEV__ && DIAL_PROBE_ENABLED (see proof-flags.generated.ts). Logs under [dial-probe].
import {runDialProbe} from './src/engines/dial-probe';
runDialProbe();

// Dev-only symmetric replication proof. Fire-and-forget; no-op unless
// __DEV__ && REPLICATION_PROOF_ENABLED (see proof-flags.generated.ts). Logs under [replication-proof].
import {runReplicationProof} from './src/engines/replication-proof-runner';
runReplicationProof();

// Spike 093 dev-only native Noise crypto parity + cost probe. No-op unless
// __DEV__ && NOISE_PARITY_PROBE_ENABLED (a const in the probe, never committed true).
// Logs under [noise-parity].
import {runNoiseParityProbe} from './src/engines/noise-crypto-parity-probe';
runNoiseParityProbe();

// Phase 28 (D-07 / SIGN-04) dev-only signing round-trip proof. Fire-and-forget; no-op unless
// __DEV__ && SIGNING_PROOF_ENABLED (see proof-flags.generated.ts). Logs under [spike013].
import {runSigningProofRunner} from './src/engines/signing-proof-runner';
runSigningProofRunner();

// Phase 52 (D-05) dev-only sealed-payload Hermes proof. Fire-and-forget; no-op unless
// __DEV__ && SEALED_PAYLOAD_PROOF_ENABLED (see proof-flags.generated.ts). Proves
// @noble/ciphers resolves, evaluates and computes byte-correct AES-256-GCM under Hermes;
// the wrapper it emits is cross-decrypted host-side by scripts/lib/seal-kat-verify.mjs.
// Driven by scripts/run-sealed-payload-proof.sh. Logs under [seal-kat].
import {runSealedPayloadProofRunner} from './src/engines/sealed-payload-proof-runner';
runSealedPayloadProofRunner();

// Phase 37 (STR-02) dev-only on-device strand persistence proof. Fire-and-forget; no-op
// unless __DEV__ && STRAND_PERSISTENCE_PROOF_ENABLED (see proof-flags.generated.ts). Boots its
// own bootstrap/solo CadreNode and calls the existing runPersistenceProof(node), which emits
// the FULL-CHAIN VERDICT line under [proof]. Logs its own boot markers under [strand-persistence-proof].
import {runStrandPersistenceProof} from './src/engines/strand-persistence-proof-runner';
runStrandPersistenceProof();
