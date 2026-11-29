/**
 * Maps the engine's `overdueUserIds` to the names shown in the overdue notice.
 *
 * The flag is advisory: the engine computes it at the status read (injected time, per-round deadline) and no
 * automatic action follows. The viewing keyholder's own id (`status.self.userId`) is dropped, so nobody is told
 * they are overdue on their own screen; their own state is the Key Generation row. Pure: no React, no i18n; the
 * caller passes the translated fallback for an id that matches no listed keyholder or has no name.
 */
//
// The body lives in @votetorrent/workflows/authority (keyholder-overdue.ts), verbatim.
export { overdueKeyholderLabels } from "@votetorrent/workflows/authority";
