// The officer GOVERNANCE verb group: network revisions, the authority directory and the authority
// configuration (peers, polling devices). Thin verbs over the shared @votetorrent/workflows/authority
// network-revision.ts and authority-config.ts, plus the engine calls the screens make directly. Names
// are pinned by the verb-coverage and README specs.

import type { VerbHandler } from '../../ctl/protocol.js'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import {
  addAuthorityPeerVerb,
  addPollingDeviceVerb,
  authoritiesVerb,
  authorityPeersVerb,
  pinAuthorityVerb,
  pollingDevicesVerb,
  removeAuthorityPeerVerb,
  removePollingDeviceVerb,
  serveAuthorityVerb,
  servedAuthoritiesVerb,
  unpinAuthorityVerb,
  unserveAuthorityVerb
} from './authority-verbs.js'
import {
  applyNetworkRevisionVerb,
  cancelNetworkRevisionVerb,
  networkVerb,
  proposeNetworkRevisionVerb,
  resendNetworkRevisionVerb
} from './network-revision-verbs.js'

export const OFFICER_GOVERNANCE_VERBS: Readonly<Record<string, VerbHandler<OfficerVerbContext>>> = Object.freeze({
  network: networkVerb,
  'propose-network-revision': proposeNetworkRevisionVerb,
  'cancel-network-revision': cancelNetworkRevisionVerb,
  'resend-network-revision': resendNetworkRevisionVerb,
  'apply-network-revision': applyNetworkRevisionVerb,
  authorities: authoritiesVerb,
  'pin-authority': pinAuthorityVerb,
  'unpin-authority': unpinAuthorityVerb,
  'authority-peers': authorityPeersVerb,
  'add-authority-peer': addAuthorityPeerVerb,
  'remove-authority-peer': removeAuthorityPeerVerb,
  'polling-devices': pollingDevicesVerb,
  'add-polling-device': addPollingDeviceVerb,
  'remove-polling-device': removePollingDeviceVerb,
  'served-authorities': servedAuthoritiesVerb,
  'serve-authority': serveAuthorityVerb,
  'unserve-authority': unserveAuthorityVerb
})

export const OFFICER_GOVERNANCE_VERB_NAMES: readonly string[] = Object.freeze(Object.keys(OFFICER_GOVERNANCE_VERBS))
