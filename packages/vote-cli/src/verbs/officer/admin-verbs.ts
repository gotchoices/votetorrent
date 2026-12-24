// The officer ADMINISTRATION verb group: the signature-task inbox, officer and authority invitations,
// and administration changes. Each handler is a thin verb over the shared
// @votetorrent/workflows/authority functions the Authority app's screens call (signature-task.ts,
// invite-send.ts, admin-change.ts). The names are pinned by test/officer-admin-verbs.spec.ts, because a
// duplicate name in a later group would silently override.

import type { VerbHandler } from '../../ctl/protocol.js'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import acceptInvite from './accept-invite.js'
import admin from './admin.js'
import cancelAdminChange from './cancel-admin-change.js'
import inviteAuthority from './invite-authority.js'
import inviteOfficer from './invite-officer.js'
import { cancelInvite, resendInvite } from './invite-upkeep.js'
import invites from './invites.js'
import proposeAdmin from './propose-admin.js'
import tasks from './tasks.js'

export const OFFICER_ADMIN_VERBS: Readonly<Record<string, VerbHandler<OfficerVerbContext>>> = Object.freeze({
  tasks,
  'invite-officer': inviteOfficer,
  'invite-authority': inviteAuthority,
  'accept-invite': acceptInvite,
  invites,
  'resend-invite': resendInvite,
  'cancel-invite': cancelInvite,
  admin,
  'propose-admin': proposeAdmin,
  'cancel-admin-change': cancelAdminChange
})

export const OFFICER_ADMIN_VERB_NAMES: readonly string[] = Object.freeze(Object.keys(OFFICER_ADMIN_VERBS))
