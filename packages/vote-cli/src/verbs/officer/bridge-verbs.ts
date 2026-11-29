// The officer REST REGISTRATION BRIDGE verbs (RestBridgeConfigCard, BulkImportSyncScreen's REST leg),
// over the shared @votetorrent/workflows/authority registration-bridge.ts, on the intake verb deps.
//   `bridge-config`   read: the saved bridge URL and the policy revision
//   `set-bridge-url`  'vrg', approval-class: save the https bridge URL (`saved` or `co-sign-required`)
//   `bridge-sync`     one REST sync pass: import staged requests, post decisions back. It loads
//                     vote-engine's RestRegistrationTransport through the package export; until that
//                     export exists it refuses `transport-unavailable`.

import { readRegistrationBridgeConfig, saveRegistrationBridgeUrl, createRestRegistrationSyncBinding, isSaveableBridgeUrl, type RestRegistrationTransportCtor } from '@votetorrent/workflows/authority'
import { elapsedMs, refuse, startedNow } from './election-deps.js'
import { assertIntakeTestParty, bindIntakeVerb, pickIntakeArgs, requireAuthorityArg, requireNetworkArg, withIntakeApproval, type IntakeDeps } from './intake-deps.js'

function base(deps: IntakeDeps, args: Record<string, unknown>, extra: readonly string[]): Record<string, string | boolean> {
  const a = pickIntakeArgs(args, ['network', 'authority', ...extra])
  assertIntakeTestParty(deps.partyId)
  requireNetworkArg(a)
  requireAuthorityArg(a)
  return a
}

export async function runBridgeConfig(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  base(deps, args, [])
  const net = await deps.open()
  const config = await readRegistrationBridgeConfig({ getEngine: deps.getEngine }, net.authorityId)
  return { savedUrl: config.savedUrl, revision: config.revision ?? null, ms: elapsedMs(t0) }
}

export async function runSetBridgeUrl(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['url', 'expectedRevision', 'tokenFile', 'approvalToken'])
  if (typeof a.url !== 'string' || !isSaveableBridgeUrl(a.url)) refuse('url-invalid')
  if (a.expectedRevision !== undefined && (typeof a.expectedRevision !== 'string' || !/^\d{1,9}$/.test(a.expectedRevision))) refuse('bad-arg')
  const url = a.url
  return withIntakeApproval(deps, args, async ({ sign }) => {
    const net = await deps.open()
    const r = await saveRegistrationBridgeUrl({ getEngine: deps.getEngine }, net.authorityId, url, sign, typeof a.expectedRevision === 'string' ? Number(a.expectedRevision) : undefined)
    if (r.outcome !== 'saved' && r.outcome !== 'co-sign-required') refuse(`bridge-${r.outcome}`)
    return { outcome: r.outcome, savedUrl: r.config?.savedUrl ?? null, revision: r.config?.revision ?? null, ms: elapsedMs(t0) }
  })
}

async function loadTransport(): Promise<RestRegistrationTransportCtor> {
  const mod = (await import('@votetorrent/vote-engine/rn')) as unknown as { RestRegistrationTransport?: RestRegistrationTransportCtor }
  if (typeof mod.RestRegistrationTransport !== 'function') refuse('transport-unavailable')
  return mod.RestRegistrationTransport
}

export async function runBridgeSync(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  base(deps, args, [])
  const net = await deps.open()
  const Transport = await loadTransport()
  const binding = createRestRegistrationSyncBinding({ getEngine: deps.getEngine, loadTransport: () => Transport })
  const report = await binding.syncNow({ authorityId: net.authorityId })
  return { imported: report.imported, pending: report.pending, errors: report.errorItemIds.length, syncedAt: report.syncedAt, ms: elapsedMs(t0) }
}

export const OFFICER_BRIDGE_VERBS = Object.freeze({
  'bridge-config': bindIntakeVerb(runBridgeConfig),
  'set-bridge-url': bindIntakeVerb(runSetBridgeUrl),
  'bridge-sync': bindIntakeVerb(runBridgeSync)
})
