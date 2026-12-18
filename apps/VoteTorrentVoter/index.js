/**
 * @format
 */

// Polyfills MUST run before any library import (libp2p / Optimystic / Quereus).
// Ported from apps/VoteTorrentAuthority/index.js (Phase 44, D-02/D-04) — see
// polyfills.bootstrap.js.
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

import {AppRegistry} from 'react-native';
import App from './App';
import {name as appName} from './app.json';

AppRegistry.registerComponent(appName, () => App);

// Background work: long operations (a network join, a registration, a vote send) keep running when the
// voter leaves the app. Installs the notification copy, the workflows port and the Android headless
// keep-alive task. See src/engines/background-hold-setup.ts.
import {setUpBackgroundHold} from './src/engines/background-hold-setup';
setUpBackgroundHold();
