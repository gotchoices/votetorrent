/**
 * strand-changes.ts — the process's one strand change hub (vote-engine reactivity/strand-change-hub.ts).
 *
 * The shared strand factory (strand-db-factory.ts) attaches the open network strand's `StrandDatabase`
 * (cadre-core `watchTables`), and screens subscribe through `useStrandChanges`, so a commit to a table a
 * screen shows (this device's, one replicated into its storage, or, for `"optimystic.network_watch"`
 * tables on a node with `strandReactivity`, one made anywhere) re-runs that screen's read instead of
 * waiting for a focus change or a timer.
 *
 * The hub is built on first use, not at module load. When the vote-engine entry does not provide it (a jest
 * mock of '@votetorrent/vote-engine/rn' that predates the hub), every call is a no-op: screens still re-read
 * on focus, which is what they did before the hub existed.
 *
 * Errors reach the reporter installed with `setStrandChangeErrorReporter`, by label and error class, never
 * with row data. This module reads no build-mode global: the app binding installs its dev-only reporter
 * (a warning line in development builds), and with no reporter installed the hub is silent.
 */
import * as voteEngine from '@votetorrent/vote-engine/rn'
import type { StrandChangeSource, StrandChangeSubscribeOptions, StrandChangeTraceEvent } from '@votetorrent/vote-engine/rn'

type Hub = Pick<voteEngine.StrandChangeHub, 'attach' | 'detach' | 'subscribe'>

/** Receives a hub error's label and the error itself; the reporter decides what, if anything, to log. */
export type StrandChangeErrorReporter = (label: string, err: unknown) => void

/** Receives each hub trace event (closed tokens and counts only); the reporter decides whether to log it. */
export type StrandChangeTraceReporter = (event: StrandChangeTraceEvent) => void

let reporter: StrandChangeErrorReporter | undefined
let traceReporter: StrandChangeTraceReporter | undefined

/** Installs (or, with `undefined`, removes) the reporter the hub's error callback forwards to. */
export function setStrandChangeErrorReporter(next: StrandChangeErrorReporter | undefined): void {
  reporter = next
}

/** Installs (or, with `undefined`, removes) the reporter the hub's trace callback forwards to. */
export function setStrandChangeTraceReporter(next: StrandChangeTraceReporter | undefined): void {
  traceReporter = next
}

const NO_HUB: Hub = {
  attach: () => undefined,
  detach: () => undefined,
  subscribe: () => () => undefined,
}

let hub: Hub | undefined

function getHub(): Hub {
  if (hub === undefined) {
    const Ctor = (voteEngine as { StrandChangeHub?: typeof voteEngine.StrandChangeHub }).StrandChangeHub
    hub =
      typeof Ctor === 'function'
        ? new Ctor(
            (label, err) => {
              // The CURRENT reporter, read at error time, so one installed after the hub was built still hears it.
              reporter?.(label, err)
            },
            (event) => {
              traceReporter?.(event)
            },
          )
        : NO_HUB
  }
  return hub
}

export const strandChanges = {
  attach: (strandId: string, source: StrandChangeSource): void => getHub().attach(strandId, source),
  detach: (strandId?: string): void => getHub().detach(strandId),
  subscribe: (
    tables: readonly string[],
    listener: () => void | Promise<void>,
    options: StrandChangeSubscribeOptions,
  ): (() => void) => getHub().subscribe(tables, listener, options),
}
