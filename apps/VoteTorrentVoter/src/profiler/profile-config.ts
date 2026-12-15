// The on-device profiler switch. Committed OFF. A bundle built with VT_PROFILE=1 (Metro or the release
// bundle task) is served this file with the line below flipped to `true` by
// metro.profile-transformer.js, which refuses to build if the line ever changes shape.
// BYTE-IDENTICAL in both apps.
export const PROFILE_ENABLED: boolean = false;
