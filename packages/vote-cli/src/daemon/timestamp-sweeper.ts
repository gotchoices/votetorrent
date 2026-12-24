// The officer daemon's block-timestamp sweeper. The loop itself lives in vote-engine
// (src/timestamp/sweeper.ts) so the Authority app runs the same copy; this file keeps the daemon's names.
// The daemon is the always-on stamper: the Authority app only stamps while it is running.

export {
  sweepTimestampsOnce,
  startTimestampSweeper,
  TIMESTAMP_SWEEP_INTERVAL_MS,
  TIMESTAMP_SWEEP_TIMEOUT_MS,
  TIMESTAMP_POLICY_RECHECK_MS,
  type TimestampSweeperDeps,
  type TimestampSweeper,
  type TimestampSweepReport as SweepTickReport,
  type TimestampPolicyCache as PolicyCache
} from '@votetorrent/vote-engine/rn'
