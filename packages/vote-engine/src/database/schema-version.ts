/**
 * The App schema version every VoteTorrent sApp config declares (`SAppConfig.schemaVersion`,
 * required since @serfab 1.24.0). A positive whole number, separate from the sApp `version`
 * release string. Raise it with every change to `packages/vote-core/schema/votetorrent.qsql` that a
 * strand would apply. A strand records the highest version any member applied and refuses to open
 * for an app with a lower one (AppSchemaOutdatedError), so a phone on an older build is told to
 * update rather than dropping a column a newer build added.
 */
// 5: the registration intake tables moved out of the core schema into the Registration schema
//    (registration.qsql). A network founded on 4 holds them in `App`; this build drops them there.
// 6: VoteBlockTimestamp (RFC 3161 tokens over vote blocks) and VoteDispute (a voter's second signed vote).
//    New tables only; existing rows are untouched.
// 7: automatic device approvals by a serving phone (AuthorityPeerKey, PeerSigning, and the peer-session
//    branches on the automatic device-change route). Proposed as version 5 on feat/VoterConnectNetwork,
//    renumbered here because 5 and 6 were already taken.
export const VOTETORRENT_SCHEMA_VERSION = 7
