/**
 * network-revision.ts: build, propose, cancel, resend and apply a network revision.
 *
 * Moved from `apps/VoteTorrentAuthority/src/screens/networks/NetworkRevisionScreen.tsx` (`onPropose`'s
 * revision object), `screens/tasks/ProposedRevisionScreen.tsx` (resend, cancel) and
 * `screens/networks/NetworkDetailsScreen.tsx` (`handleApplyRevision`), so the screens and the vt CLI
 * send the same revision. Propose, cancel and resend do not sign. Apply signs the revision's 'rn' digest
 * and writes the new network row; the engine refuses it (FeatureNotAvailableError, before any write)
 * when the 'rn' threshold needs more than one officer.
 */
import type { ElectionType, INetworkEngine, NetworkDetails, NetworkRevision } from '@votetorrent/vote-core'
import type { SignCallback } from '../platform/signer.js'
import { findInvalidRelayAddress, normalizeRelayAddresses } from '../common/relay-address.js'

export interface NetworkRevisionForm {
  name: string
  /** Blank means no image. */
  imageUrl: string
  /** The content id of `imageUrl` when the media pin has one. */
  imageCid?: string
  /** Trimmed; blank rows are dropped. */
  relays: readonly string[]
  electionType: ElectionType
  numberRequiredTSAs: number
  /** Blank rows are dropped. */
  tsaUrls: readonly string[]
}

/** The revision the screen's form describes. */
export function buildNetworkRevision(form: NetworkRevisionForm): NetworkRevision {
  return {
    name: form.name,
    imageRef: form.imageUrl ? (form.imageCid ? { url: form.imageUrl, cid: form.imageCid } : { url: form.imageUrl }) : undefined,
    relays: normalizeRelayAddresses(form.relays),
    policies: {
      electionType: form.electionType,
      numberRequiredTSAs: Number(form.numberRequiredTSAs),
      timestampAuthorities: form.tsaUrls.filter((url) => url.trim() !== '').map((url) => ({ url }))
    }
  }
}

/** The form a revision screen starts from: the current network's own values. */
export function networkRevisionFormFrom(details: Pick<NetworkDetails, 'network'>): NetworkRevisionForm {
  const n = details.network
  return {
    name: n.name,
    imageUrl: n.imageRef?.url ?? '',
    imageCid: n.imageRef?.cid,
    relays: [...n.relays],
    electionType: n.policies.electionType,
    numberRequiredTSAs: n.policies.numberRequiredTSAs,
    tsaUrls: n.policies.timestampAuthorities.map((tsa) => tsa.url)
  }
}

/** The proposed revision's key (`name`, `revision`), or undefined when none is proposed. */
export function proposedRevisionKey(details: Pick<NetworkDetails, 'proposed' | 'proposedRevision'>): { name: string, revision: number } | undefined {
  const proposal = details.proposed?.proposed
  if (!proposal || details.proposedRevision === undefined) return undefined
  return { name: proposal.name, revision: details.proposedRevision }
}

/** The first relay of the form that is not a usable relay address (AddNetworkScreen's rule), or undefined. */
export function invalidRevisionRelay(form: Pick<NetworkRevisionForm, 'relays'>): string | undefined {
  return findInvalidRelayAddress(normalizeRelayAddresses(form.relays))
}

/**
 * Propose the form's revision. A relay with whitespace inside, a /p2p/ id that is not a base58 peer
 * id, or no multiaddr shape is refused (`RELAY_INVALID`) before the write: such a relay, once stored,
 * makes the network impossible to reopen.
 */
export async function proposeNetworkRevision(network: Pick<INetworkEngine, 'proposeRevision'>, form: NetworkRevisionForm): Promise<NetworkRevision> {
  if (invalidRevisionRelay(form) !== undefined) {
    throw Object.assign(new Error('network-revision: a relay address is not usable'), { code: 'RELAY_INVALID' })
  }
  const revision = buildNetworkRevision(form)
  await network.proposeRevision(revision)
  return revision
}

export interface ApplyNetworkRevisionParams {
  network: Pick<INetworkEngine, 'applyRevision' | 'getDetails'>
  name: string
  revision: number
  sign: SignCallback
}

/** Sign and apply the proposed revision, then re-read the network details. */
export async function applyNetworkRevision(params: ApplyNetworkRevisionParams): Promise<NetworkDetails> {
  await params.network.applyRevision(params.name, params.revision, params.sign)
  return params.network.getDetails()
}
