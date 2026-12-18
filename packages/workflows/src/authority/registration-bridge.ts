/**
 * registration-bridge.ts: the authority's REST registration bridge: its URL (read and the 'vrg'-signed
 * save) and the REST sync pass (import staged requests, post decisions back). Moved from
 * `apps/VoteTorrentAuthority/src/screens/registration/registration-bridge-config.ts` (verbatim; that file
 * re-exports it) and `attach-sync-bindings.ts`'s `createRestRegistrationSyncBinding` (the app keeps its
 * transport loader and the binding registration), so the bulk-import screen and the vt CLI run the same
 * sync.
 *
 * No logging. Error codes are read structurally (`name === 'IntakeError'` and a string `code`), never
 * with `instanceof`. Failure messages are fixed strings carrying at most a numeric status, never the
 * URL, a body or engine text.
 */
import { REGISTRATION_DUPLICATE_CLOSED_REASON, isValidRestBridgeUrl } from '@votetorrent/vote-engine/rn'
import type { AuthorityIntakePolicyInput, AuthorityIntakePolicyView } from '@votetorrent/vote-engine/rn'
import type { Signature } from '@votetorrent/vote-core'
import type { SyncBindingContext, TransportSyncReport } from './sync-report.js'
import { withBackgroundWork } from '../common/background-work.js'
import { mergeBridgeReports, runAssociationBridgePass, createRestAssociationBridgeSource } from './bridge-intake.js'

export type RestRegistrationTransportCtor = new (options: { baseUrl: string }) => {
  pollDecisions(sinceCursor?: string): Promise<unknown[]>
}

export interface RestRegistrationSyncBinding {
  id: 'rest'
  syncNow: (context?: SyncBindingContext) => Promise<TransportSyncReport>
}

export interface RegistrationBridgeConfig {
  readonly savedUrl: string | null;
  /** `undefined` only when the read itself failed. */
  readonly revision: number | undefined;
}

export type RegistrationBridgeSaveOutcome =
  | 'saved'
  | 'invalid-url'
  | 'co-sign-required'
  | 'not-authorized'
  | 'conflict'
  | 'failed';

export interface RegistrationBridgeConfigDeps {
  getEngine: <T>(engineName: string) => Promise<T>;
}

/** The minimal local structural type this file needs from `IntakeEngine`. */
interface BridgeConfigIntakeEngine {
  readIntakePolicy(authorityId: string): Promise<AuthorityIntakePolicyView>;
  setIntakePolicy(
    input: AuthorityIntakePolicyInput,
    sign: (digest: Uint8Array) => Promise<Signature>,
  ): Promise<AuthorityIntakePolicyView>;
}

/** The single 62-14 https-only validator — trims first, since a copy/paste draft commonly carries
 * leading/trailing whitespace. */
export function isSaveableBridgeUrl(input: string): boolean {
  return isValidRestBridgeUrl(input.trim());
}

function toConfig(view: AuthorityIntakePolicyView): RegistrationBridgeConfig {
  return { savedUrl: view.restBridgeUrl, revision: view.revision };
}

/** Never throws: a rejected read (no engine, a network hiccup over the replicated store, etc.)
 * reports `{ savedUrl: null, revision: undefined }` rather than propagating. */
export async function readRegistrationBridgeConfig(
  deps: RegistrationBridgeConfigDeps,
  authorityId: string,
): Promise<RegistrationBridgeConfig> {
  try {
    const intake = await deps.getEngine<BridgeConfigIntakeEngine>('intake');
    const view = await intake.readIntakePolicy(authorityId);
    return toConfig(view);
  } catch {
    return { savedUrl: null, revision: undefined };
  }
}

function isIntakeError(err: unknown): err is { name: 'IntakeError'; code: string } {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: unknown; code?: unknown };
  return e.name === 'IntakeError' && typeof e.code === 'string';
}

function mapOutcome(err: unknown): RegistrationBridgeSaveOutcome {
  if (isIntakeError(err)) {
    switch (err.code) {
      case 'invalid-policy':
        // 'invalid-url' now means ONLY the local pre-check (the card shows that itself); an
        // engine refusal of the policy must be visible as a save error.
        return 'failed';
      case 'threshold-requires-co-sign':
        return 'co-sign-required';
      case 'not-authorized':
      case 'not-a-current-officer':
        return 'not-authorized';
      case 'policy-revision-conflict':
        return 'conflict';
      default:
        return 'failed';
    }
  }
  return 'failed';
}

/**
 * Never throws: every failure resolves `{ outcome }` with `config` present ONLY for `'saved'`.
 * `reassociationMode` is never set by this module — it only ever writes `restBridgeUrl`.
 */
export async function saveRegistrationBridgeUrl(
  deps: RegistrationBridgeConfigDeps,
  authorityId: string,
  url: string,
  sign: (digest: Uint8Array) => Promise<Signature>,
  expectedRevision?: number,
): Promise<{ outcome: RegistrationBridgeSaveOutcome; config?: RegistrationBridgeConfig }> {
  const trimmed = url.trim();
  if (!isSaveableBridgeUrl(trimmed)) {
    return { outcome: 'invalid-url' };
  }

  try {
    const intake = await deps.getEngine<BridgeConfigIntakeEngine>('intake');
    const view = await intake.setIntakePolicy(
      {
        authorityId,
        restBridgeUrl: trimmed,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
      sign,
    );
    // Above a vrg threshold of 1 the URL was proposed for co-signing; the saved URL is still the old one.
    if (view.pendingProposal !== undefined) return { outcome: 'co-sign-required', config: toConfig(view) };
    return { outcome: 'saved', config: toConfig(view) };
  } catch (err) {
    return { outcome: mapOutcome(err) };
  }
}

export const REST_SYNC_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** The shape the bridge's `GET /staged-requests` response carries per document — a superset of
 * what this file reads is tolerated (unused keys are ignored), never a subset. */
interface StagedRequestJson {
  requestId: unknown;
  init: unknown;
  requesterKey: unknown;
  signature: unknown;
}

/** The minimal local structural type this file needs from `IRegistrationEngine` — declared here
 * rather than imported from `@votetorrent/vote-engine`, so this file's only vote-engine imports
 * stay the one deep relative path documented above and the `/rn` entry. Type-only imports from `@votetorrent/vote-core`
 * are fine (erased at build time; they never pull the package's runtime code into the bundle). */
interface RegistrationIntakeEngine {
  getRegistrationRequest(
    requestId: string,
  ): Promise<{ status: string; decidedAt?: string; rejectionReason?: string } | undefined>;
  submitRegistrationRequest(init: unknown, requesterKey: string, signature: unknown, options?: { route?: 'rest' }): Promise<string>;
  getDuplicateClosure(
    requestId: string,
  ): Promise<{ requestId: string; state: 'closed' | 'closing'; closedAt?: string } | undefined>;
}

/** The minimal local structural type this file needs from `IntakeEngine`. */
interface IntakePolicyReader {
  readIntakePolicy(authorityId: string): Promise<{ restBridgeUrl: string | null }>;
}

export interface RestRegistrationSyncDeps {
  getEngine: <T>(engineName: string) => Promise<T>;
  /** vote-engine's RestRegistrationTransport class (the app loads it from vote-engine's dist). */
  loadTransport: () => RestRegistrationTransportCtor;
  /** The default calls the global `fetch` as a plain call — never a stored, unbound
   * `globalThis.fetch` reference (an RN runtime rebinds `fetch`'s own `this`, so a destructured
   * reference is unsafe), with a JSON content-type set on every POST. */
  fetchJson?: (
    url: string,
    init?: { method: 'GET' | 'POST'; body?: string },
  ) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  /**
   * The officer signer. When given, the same sync also runs the REST ASSOCIATION pass
   * (`bridge-intake.ts`): staged association requests and answers from the bridge, the driver
   * scoped to route 'rest', and the challenges and decisions posted back. Resolved lazily, on the
   * driver's first signature. Absent: registration only, as before.
   */
  createSigner?: () => Promise<(digest: Uint8Array) => Promise<Signature>>;
}

/** A bridge that never answers must not leave the card 'syncing' forever (initial/G3 WR-03). The
 * deadline covers the whole exchange: the response headers AND the body (WR-R3-05), so a bridge that
 * sends headers and then stalls the body still fails the sync. */
export const REST_BRIDGE_FETCH_TIMEOUT_MS = 15_000;

const DEFAULT_FETCH_JSON: NonNullable<RestRegistrationSyncDeps['fetchJson']> = async (url, init) => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('registration bridge request timed out'));
    }, REST_BRIDGE_FETCH_TIMEOUT_MS);
  });
  try {
    const request =
      init?.method === 'POST'
        ? fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: init.body,
            signal: controller.signal,
          })
        : fetch(url, { signal: controller.signal });
    // The body is read under the same deadline, before the timer is cleared: the caller's `json()`
    // then returns the already-read body and can never hang on a stalled stream.
    const exchange = (async () => {
      const res = await request;
      let body: { value: unknown } | { error: unknown };
      try {
        body = { value: await res.json() };
      } catch (error) {
        // A non-JSON body (an error page, an empty 204) only matters if the caller reads it.
        body = { error };
      }
      return {
        ok: res.ok,
        status: res.status,
        json: async () => {
          if ('error' in body) throw body.error;
          return body.value;
        },
      };
    })();
    // Swallow a late rejection of the losing branch (the abort rejects the request itself).
    exchange.catch(() => undefined);
    return await Promise.race([exchange, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/** A bridge-reported decision notice, as read back from `pollDecisions()` (R-3 wire format). */
interface BridgeNotice {
  requestId?: unknown;
}

function isNonEmptyAuthorityId(authorityId: unknown): authorityId is string {
  return typeof authorityId === 'string' && authorityId.length > 0;
}

function isValidStagedDoc(doc: unknown): doc is { requestId: string; init: { id: string; authorityId?: string } } {
  if (typeof doc !== 'object' || doc === null) return false;
  const d = doc as StagedRequestJson;
  if (typeof d.requestId !== 'string' || !REST_SYNC_REQUEST_ID_PATTERN.test(d.requestId)) return false;
  if (typeof d.init !== 'object' || d.init === null) return false;
  const init = d.init as { id?: unknown };
  return typeof init.id === 'string' && init.id === d.requestId;
}

export function createRestRegistrationSyncBinding(deps: RestRegistrationSyncDeps): RestRegistrationSyncBinding {
  const fetchJson = deps.fetchJson ?? DEFAULT_FETCH_JSON;

  const binding: RestRegistrationSyncBinding = {
    id: 'rest' as const,
    syncNow: async (context): Promise<TransportSyncReport> => {
      const authorityId = context?.authorityId;
      if (!isNonEmptyAuthorityId(authorityId)) {
        throw new Error('rest sync requires an authority');
      }

      const intake = await deps.getEngine<IntakePolicyReader>('intake');
      const policy = await intake.readIntakePolicy(authorityId);
      const url = policy.restBridgeUrl;
      if (url === null || !isValidRestBridgeUrl(url)) {
        throw new Error('no registration bridge URL is configured');
      }

      const RestRegistrationTransport = deps.loadTransport();
      const transport = new RestRegistrationTransport({ baseUrl: url });

      let noticesKnown = true;
      let notices: BridgeNotice[] = [];
      try {
        notices = (await transport.pollDecisions()) as BridgeNotice[];
      } catch {
        noticesKnown = false;
      }
      const posted = new Set(
        notices
          .map((n) => n.requestId)
          .filter((id): id is string => typeof id === 'string'),
      );

      // A listing that throws, times out or answers non-2xx is a FAILED sync, never an honest
      // empty batch (initial/G3 WR-03). Messages are fixed strings carrying at most the numeric
      // status — never the URL, a body or engine text.
      let staged: unknown[] = [];
      let res: { ok: boolean; status: number; json: () => Promise<unknown> };
      try {
        res = await fetchJson(`${url}/staged-requests`);
      } catch {
        throw new Error('registration bridge listing failed');
      }
      if (!res.ok) {
        throw new Error(`registration bridge listing failed (status ${res.status})`);
      }
      try {
        const body = (await res.json()) as { staged?: unknown };
        if (Array.isArray(body.staged)) staged = body.staged;
      } catch {
        throw new Error('registration bridge listing failed');
      }

      const engine = await deps.getEngine<RegistrationIntakeEngine>('registration');
      const errorItemIds = new Set<string>();
      let imported = 0;

      const acceptedDocs: { requestId: string; init: { id: string; authorityId?: string } }[] = [];
      for (const raw of staged) {
        if (!isValidStagedDoc(raw)) continue; // untrusted shape — skip silently (T-62-25-04)
        if (raw.init.authorityId !== authorityId) continue;
        acceptedDocs.push(raw);

        const existing = await engine.getRegistrationRequest(raw.requestId);
        if (existing) continue;

        const d = raw as unknown as StagedRequestJson;
        if (typeof d.requesterKey !== 'string' || typeof d.signature !== 'object' || d.signature === null) {
          errorItemIds.add(raw.requestId);
          continue;
        }
        try {
          await engine.submitRegistrationRequest(d.init, d.requesterKey, d.signature, { route: 'rest' });
          imported += 1;
        } catch {
          errorItemIds.add(raw.requestId);
        }
      }

      let pending = 0;
      for (const doc of acceptedDocs) {
        if (posted.has(doc.requestId)) continue;
        if (!noticesKnown) {
          // Cannot tell what the bridge already knows — count, never post.
          const local = await engine.getRegistrationRequest(doc.requestId);
          if (local && (local.status === 'a' || local.status === 'r') && local.decidedAt !== undefined) {
            pending += 1;
          }
          continue;
        }

        const local = await engine.getRegistrationRequest(doc.requestId);
        let body: { requestId: string; status: 'a' | 'r'; reason?: string; decidedAt: string } | undefined;
        if (local && (local.status === 'a' || local.status === 'r') && local.decidedAt !== undefined) {
          body = {
            requestId: doc.requestId,
            status: local.status as 'a' | 'r',
            ...(local.status === 'r' ? { reason: local.rejectionReason } : {}),
            decidedAt: local.decidedAt,
          };
        } else if (!local || local.status === 'p') {
          const closure = await engine.getDuplicateClosure(doc.requestId);
          if (closure && closure.state === 'closed' && closure.closedAt !== undefined) {
            body = {
              requestId: doc.requestId,
              status: 'r',
              reason: REGISTRATION_DUPLICATE_CLOSED_REASON,
              decidedAt: closure.closedAt,
            };
          }
        }

        if (!body) continue;

        try {
          const res = await fetchJson(`${url}/registration-decisions`, {
            method: 'POST',
            body: JSON.stringify(body),
          });
          if (!res.ok) errorItemIds.add(doc.requestId);
        } catch {
          errorItemIds.add(doc.requestId);
        }
      }

      if (!noticesKnown) {
        // No further 'still not local' counting needed — the loop above already folded the
        // decided-but-unposted set into pending.
      } else {
        for (const doc of acceptedDocs) {
          if (!(await engine.getRegistrationRequest(doc.requestId))) pending += 1;
        }
      }

      const registrationReport: TransportSyncReport = {
        syncedAt: new Date().toISOString(),
        imported,
        pending,
        errorItemIds: [...errorItemIds],
      };
      const createSigner = deps.createSigner;
      if (createSigner === undefined) return registrationReport;

      let resolvedSigner: Promise<(digest: Uint8Array) => Promise<Signature>> | undefined;
      const association = await runAssociationBridgePass({
        deps,
        authorityId,
        route: 'rest',
        source: createRestAssociationBridgeSource(url, fetchJson),
        sign: async (digest) => {
          if (resolvedSigner === undefined) resolvedSigner = createSigner();
          return (await resolvedSigner)(digest);
        },
      });
      return mergeBridgeReports(registrationReport, association);
    },
  };
  // One intake pass; it keeps running if the officer leaves the app (background-work.ts).
  return { ...binding, syncNow: (context) => withBackgroundWork('registration-intake', () => binding.syncNow(context)) };
}

/**
 * Attaches the REST sync binding. Called exactly once from `AppProvider.tsx`, at the point
 * engines become available. `getEngine` is the app's existing engine-factory accessor
 * (`useApp().getEngine`) — this file never constructs or imports an engine class directly.
 *
 * D-29: attached unconditionally, in every build. The binding is inert — `syncNow` refuses
 * before any network call — until an officer with `'vrg'` saves an https bridge URL.
 */
