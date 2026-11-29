// The keyholder DECLINE and DKG-STATUS verbs (KeyholderInvitationScreen's Decline, KeyholderScreen's
// DKG status row and overdue notice), over the shared @votetorrent/workflows/authority
// `declineKeyholderInvitation` and `overdueKeyholderLabels`.
//   `decline`     answer a seat invitation no, from its 0600 share file (no keyholder key is made; the
//                 answer is signed with the invite's own one-time key, so no token)
//   `dkg-status`  read: the DKG phase for `--election`, this seat's state, and the overdue keyholders

import type { ElectionDetails, IElectionEngine } from '@votetorrent/vote-core'
import { ElectionsEngine } from '@votetorrent/vote-engine/rn'
import { declineKeyholderInvitation, overdueKeyholderLabels, parseInviteShare } from '@votetorrent/workflows/authority'
import type { VerbHandler } from '../../ctl/protocol.js'
import type { VerbContext } from '../../daemon/verb-context.js'
import { KeyholderVerbError, keyholderErrorCode, parseKeyholderArgs, readSeatShareFile } from './keyholder-args.js'
import { openKeyholderEngines, withKeyholderVerbLock } from './keyholder-engines.js'

export const decline: VerbHandler<VerbContext> = async (ctx, args) => {
  const t0 = Date.now()
  const a = parseKeyholderArgs('decline', args, { network: { kind: 'network', required: true }, shareFile: { kind: 'abs-path', required: true } } as const)
  return withKeyholderVerbLock(ctx, 'decline', async () => {
    const text = ctx.secrets.add(readSeatShareFile('decline', a.shareFile!), { windows: false })
    const parsed = parseInviteShare(text)
    if (parsed !== undefined) ctx.secrets.add(parsed.invitePrivate, { windows: true })
    const engines = await openKeyholderEngines(ctx, a.network!, ctx.device.vault, 'decline')
    try {
      await declineKeyholderInvitation({ invitations: engines.invitations, shareText: text })
    } catch (err) {
      throw new KeyholderVerbError('decline', keyholderErrorCode(err))
    }
    return { declined: true, ms: Date.now() - t0 }
  })
}

export const dkgStatus: VerbHandler<VerbContext> = async (ctx, args) => {
  const t0 = Date.now()
  const a = parseKeyholderArgs('dkg-status', args, { network: { kind: 'network', required: true }, election: { kind: 'election', required: true } } as const)
  const electionId = a.election!
  const engines = await openKeyholderEngines(ctx, a.network!, ctx.device.vault, 'dkg-status')
  const status = await engines.dkg.getDkgStatus(electionId)
  let details: ElectionDetails | undefined
  try {
    details = await ((await new ElectionsEngine(engines.est).openElection(electionId)) as IElectionEngine).getElectionDetails()
  } catch {
    details = undefined
  }
  const keyholders = (details?.current.keyholders ?? []) as unknown as Parameters<typeof overdueKeyholderLabels>[1]
  const s = status as unknown as { phase?: string, round?: unknown, self?: { state?: unknown } } | null
  return {
    electionId,
    phase: s?.phase ?? null,
    round: s?.round ?? null,
    selfState: s?.self?.state ?? null,
    overdue: overdueKeyholderLabels(status, keyholders, '(unnamed)'),
    ms: Date.now() - t0
  }
}

export const KEYHOLDER_STATUS_VERBS: Readonly<Record<string, VerbHandler<VerbContext>>> = Object.freeze({
  decline,
  'dkg-status': dkgStatus
})
