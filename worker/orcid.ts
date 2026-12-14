/**
 * Connects a reader's ORCID iD to their PaperTok account.
 *
 * ORCID's sign-in (OAuth 2 with the `/authenticate` scope) proves that the
 * person holds the iD. As with Zotero (worker/zotero.ts), the exchange is
 * split across two signed-in requests so the account that started it is the
 * one that finishes it: `/orcid/connect` makes a random `state`, keeps only
 * its SHA-256 hash and the time in `users/{uid}/orcid/link`, and returns
 * ORCID's authorize address; ORCID returns the browser to the frontend's
 * `/orcid/callback`; and `/orcid/complete` exchanges the code only when its
 * state is the one this account asked for in the last 15 minutes. A callback
 * served by the Worker itself could not tell whose browser arrived.
 *
 * ORCID answers the exchange with the iD and the record's public name beside
 * an access token. Only the iD, the name and the registry are kept, on
 * `users/{uid}.orcid`, a field the Firestore rules freeze for the client; the
 * token is never stored. The Firestore rules close `users/{uid}/orcid` to
 * every client except `works`, where the account keeps its own decisions
 * about the works OpenAlex attributes to the iD
 * (src/services/orcid-work-decisions-service.ts). Those belong to the iD they
 * were made for, so connecting and disconnecting both delete them.
 *
 * Connecting and completing are limited per account and per UTC day in the
 * request quota ledger. Removing a connected iD is not: its three writes undo
 * a completion that the daily write limit counted, or a connection made before
 * it, so they are bounded by those, and a reader can always take the iD back.
 */

import type { WorkerEnv } from './env.ts';
import type { FirestoreWrite } from './firestore-admin.ts';
import type { PortraitAdmin } from './author-portrait-upload.ts';
import type { QuotaRequest } from './request-quota-ledger.ts';
import type { OrcidHost } from '../src/utils/orcid-id.ts';
import { sha256 } from './ai-explanation.ts';
import { readBoundedJson } from './bounded-body.ts';
import { verifyFirebaseIdentity } from './firebase-auth.ts';
import { FirebaseServiceAccountError, isServiceAccountConfigured } from './firebase-service-account.ts';
import { clearFieldsWrite, createFirestoreAdmin, deleteWrite, encodeFields, FirestoreAdminError, mergeWrite } from './firestore-admin.ts';
import { isRequestQuotaLedgerConfigured, releaseRequestQuota, reserveRequestQuota } from './request-quota-ledger.ts';
import { isValidOrcidId } from '../src/utils/orcid-id.ts';
import { revokeUploadedAuthorPortrait } from './author-portrait-upload.ts';

export const ORCID_PATHS = new Set(['/orcid/connect', '/orcid/complete', '/orcid/disconnect']);

/** `ORCID_ENVIRONMENT` in wrangler.toml picks the registry; unset is production. */
const ORCID_REGISTRIES: Record<string, OrcidHost> = { production: 'orcid.org', sandbox: 'sandbox.orcid.org' };
const PENDING_LIFETIME_MS = 15 * 60 * 1000;
const BODY_LIMIT_BYTES = 4096;
const FIELD_LIMIT = 512;
const REQUEST_TIMEOUT_MS = 8000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ACCOUNT_ROUTE_HOURLY_LIMIT = 6;
// Firestore's Spark write allowance is shared with the rest of the app.
// Removing a connected iD is outside this limit (see the file comment).
const GENERAL_DAILY_WRITE_LIMIT = 1200;
const GLOBAL_DAILY_COMPLETION_LIMIT = 2400;

export class OrcidError extends Error {
  declare code: string;
  declare status: number;
  declare retryAfter?: string;
  constructor(code: string, status = 502, retryAfter?: string) {
    super(code);
    this.name = 'OrcidError';
    this.code = code;
    this.status = status;
    if (retryAfter) this.retryAfter = retryAfter;
  }
}

type Admin = PortraitAdmin;
interface OrcidOptions { admin?: Admin; now?: () => number }
interface LinkDocument { stateHash?: string; createdAt?: number }
interface OrcidConnection { id: string; name: string | null; host: OrcidHost; connectedAt: string }

async function reserveOrcidQuota(env: WorkerEnv, uid: string, route: string, now: number, {
  budget, globalLimit, globalAmount,
}: { budget: 'writes' | 'attempts'; globalLimit: number; globalAmount: number }) {
  if (!isRequestQuotaLedgerConfigured(env.REQUEST_QUOTA_LEDGER)) throw new OrcidError('ORCID_NOT_CONFIGURED', 503);
  const hour = Math.floor(now / HOUR_MS);
  const day = Math.floor(now / DAY_MS);
  const quota: QuotaRequest = {
    periodKey: `orcid-${budget}:${day}`,
    subject: `${hour}:${route}:${uid}`,
    subjectLimit: ACCOUNT_ROUTE_HOURLY_LIMIT,
    globalLimit,
    globalAmount,
    expiresAt: (day + 1) * DAY_MS + HOUR_MS,
  };
  const reservation = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, quota).catch(() => {
    throw new OrcidError('ORCID_FAILED', 503);
  });
  if (reservation.accepted) return quota;
  if (reservation.scope === 'user' || reservation.scope === 'global') {
    const dailyLimitReached = reservation.scope === 'global'
      || (globalAmount > 0 && (reservation.globalUsage ?? 0) + globalAmount > globalLimit);
    const resetAt = dailyLimitReached ? (day + 1) * DAY_MS : (hour + 1) * HOUR_MS;
    throw new OrcidError('ORCID_WRITE_LIMIT', 429, String(Math.ceil((resetAt - now) / 1000)));
  }
  throw new OrcidError('ORCID_FAILED', 503);
}

async function releaseOrcidWrites(env: WorkerEnv, quota: QuotaRequest) {
  try {
    const result = await releaseRequestQuota(env.REQUEST_QUOTA_LEDGER, quota);
    if (result.released) return;
  } catch {
    // Preserve the original ORCID error if the ledger cannot return the units.
  }
  console.warn('Could not return the ORCID write reservation');
}

async function commitFirstOrcidWrites(admin: Admin, writes: FirestoreWrite[], env: WorkerEnv, quota: QuotaRequest) {
  try {
    await admin.commit(writes);
  } catch (error) {
    // A lost response may hide a successful commit.
    const refused = error instanceof FirestoreAdminError && (error.status === 409
      || (error.code === 'FIRESTORE_WRITE_FAILED'
        && ['PERMISSION_DENIED', 'UNAUTHENTICATED', 'INVALID_ARGUMENT', 'RESOURCE_EXHAUSTED'].includes(error.detail)));
    if (refused || error instanceof FirebaseServiceAccountError) {
      await releaseOrcidWrites(env, quota);
    }
    throw error;
  }
}

export function configuredOrcidHost(env: WorkerEnv) {
  const environment = env.ORCID_ENVIRONMENT || 'production';
  const host = Object.hasOwn(ORCID_REGISTRIES, environment) ? ORCID_REGISTRIES[environment] : null;
  if (!host || !env.ORCID_CLIENT_ID || !env.ORCID_CLIENT_SECRET || !isServiceAccountConfigured(env)) return null;
  return host;
}

function linkSegments(uid: string) {
  return ['users', uid, 'orcid', 'link'];
}

function decisionsSegments(uid: string) {
  return ['users', uid, 'orcid', 'works'];
}

function randomState() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function readBody(request: Request) {
  const body = await readBoundedJson<Record<string, unknown>>(request, BODY_LIMIT_BYTES, {
    tooLarge: () => new OrcidError('BODY_TOO_LARGE', 413),
    invalid: () => new OrcidError('INVALID_BODY', 400),
  });
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new OrcidError('INVALID_BODY', 400);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  const state = typeof body.state === 'string' ? body.state : '';
  if (!code || code.length > FIELD_LIMIT || !state || state.length > FIELD_LIMIT) throw new OrcidError('INVALID_BODY', 400);
  return { code, state };
}

/**
 * Trades the code for ORCID's answer and keeps only the iD and the name. A
 * refusal of PaperTok's own credentials means the client is not set up; any
 * other refusal (a code already used, expired or issued for another address)
 * means this connection has to start again.
 */
async function exchangeCode(env: WorkerEnv, host: OrcidHost, code: string, redirectUri: string) {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`https://${host}/oauth/token`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: String(env.ORCID_CLIENT_ID),
        client_secret: String(env.ORCID_CLIENT_SECRET),
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // Read inside the deadline too: a body that stalls is an unavailable ORCID.
    text = await response.text();
  } catch {
    throw new OrcidError('ORCID_UNAVAILABLE', 502);
  }
  if (response.status === 429) throw new OrcidError('ORCID_RATE_LIMITED', 429, response.headers.get('retry-after') || '60');
  let payload: { orcid?: unknown; name?: unknown; error?: unknown } | null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (response.status === 400 || response.status === 401) {
    const error = typeof payload?.error === 'string' ? payload.error : '';
    const clientRefused = error === 'invalid_client' || error === 'unauthorized_client';
    // Only a fixed category: ORCID's error string is not ours to log.
    console.warn('ORCID refused the code exchange', { status: response.status, refused: clientRefused ? 'client' : 'code' });
    throw clientRefused ? new OrcidError('ORCID_NOT_CONFIGURED', 503) : new OrcidError('ORCID_CONNECTION_EXPIRED', 400);
  }
  if (!response.ok || !payload || !isValidOrcidId(payload.orcid)) throw new OrcidError('ORCID_UNAVAILABLE', 502);
  const name = typeof payload.name === 'string' ? payload.name.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return { id: payload.orcid, name: name || null };
}

export async function handleOrcidRequest(request: Request, env: WorkerEnv, origin: string, options: OrcidOptions = {}) {
  const pathname = new URL(request.url).pathname;
  if (request.method !== 'POST') throw new OrcidError('METHOD_NOT_ALLOWED', 405);
  const host = configuredOrcidHost(env);
  // Connect and complete need the ledger's limits. Disconnect does not: removing a connected iD reserves nothing.
  if (!host || (pathname !== '/orcid/disconnect' && !isRequestQuotaLedgerConfigured(env.REQUEST_QUOTA_LEDGER))) {
    throw new OrcidError('ORCID_NOT_CONFIGURED', 503);
  }
  // Every route writes, so no identity cache: a token revoked a moment ago must not connect.
  const identity = await verifyFirebaseIdentity(request, env, { allowCache: false });
  const admin: Admin = options.admin || createFirestoreAdmin(env);
  const now = options.now?.() ?? Date.now();
  const link = admin.name(linkSegments(identity.uid));
  const decisions = admin.name(decisionsSegments(identity.uid));
  const userDocument = admin.name(['users', identity.uid]);
  // ORCID sends the code only to an address registered for PaperTok's client, and the exchange must name the same one.
  const redirectUri = `${origin}/orcid/callback`;

  if (pathname === '/orcid/connect') {
    const state = randomState();
    const stateHash = await sha256(state);
    const quota = await reserveOrcidQuota(env, identity.uid, pathname, now, {
      budget: 'writes', globalLimit: GENERAL_DAILY_WRITE_LIMIT, globalAmount: 1,
    });
    // A whole-document write: a new connection replaces any one still pending.
    await commitFirstOrcidWrites(admin, [{ update: { name: link, fields: encodeFields({ stateHash, createdAt: now }) } }], env, quota);
    const query = new URLSearchParams({
      client_id: String(env.ORCID_CLIENT_ID),
      response_type: 'code',
      scope: '/authenticate',
      redirect_uri: redirectUri,
      state,
    });
    return { authorizeUrl: `https://${host}/oauth/authorize?${query}` };
  }

  if (pathname === '/orcid/complete') {
    const { code, state } = await readBody(request);
    await reserveOrcidQuota(env, identity.uid, pathname, now, {
      budget: 'attempts', globalLimit: GLOBAL_DAILY_COMPLETION_LIMIT, globalAmount: 1,
    });
    const pending = await admin.getDocument<LinkDocument, true>(linkSegments(identity.uid), { withMeta: true });
    const age = now - Number(pending?.data.createdAt);
    if (!pending?.updateTime || !pending.data.stateHash || pending.data.stateHash !== await sha256(state)
      || !(age >= 0 && age <= PENDING_LIFETIME_MS)) {
      throw new OrcidError('ORCID_CONNECTION_EXPIRED', 400);
    }
    const quota = await reserveOrcidQuota(env, identity.uid, pathname, now, {
      budget: 'writes', globalLimit: GENERAL_DAILY_WRITE_LIMIT, globalAmount: 3,
    });
    // Nothing is written until the commit below, so a failure before it returns the units.
    const returnWrites = async (error: unknown): Promise<never> => {
      await releaseOrcidWrites(env, quota);
      throw error;
    };
    const holder = await exchangeCode(env, host, code, redirectUri).catch(returnWrites);
    const orcid: OrcidConnection = { ...holder, host, connectedAt: new Date(now).toISOString() };
    const previous = await admin.getDocument<{ orcid?: { connectedAt?: string } }>(['users', identity.uid]).catch(returnWrites);
    // One commit, so the state cannot be used again once the iD is written,
    // and the iD starts with no decisions about its works. It deletes only the
    // version of the pending state read above: a Disconnect or a new Connect
    // while ORCID was answering changed or deleted it, and then nothing is
    // written. No existence precondition on the user document: an account
    // that has not finished onboarding may have none yet.
    try {
      await commitFirstOrcidWrites(admin, [
        mergeWrite(userDocument, { orcid }, { mustExist: false }),
        deleteWrite(link, { updateTime: pending.updateTime }),
        deleteWrite(decisions),
      ], env, quota);
    } catch (error) {
      if (error instanceof FirestoreAdminError && error.status === 409) {
        throw new OrcidError('ORCID_CONNECTION_EXPIRED', 400);
      }
      throw error;
    }
    if (previous?.orcid?.connectedAt) await revokeUploadedAuthorPortrait(identity.uid, env, admin, { onlyConnectionAt: previous.orcid.connectedAt });
    return { orcid };
  }

  if (pathname === '/orcid/disconnect') {
    const readAccount = () => admin.getDocument<{ orcid?: OrcidConnection }, true>(['users', identity.uid], { withMeta: true });
    let user = await readAccount();
    if (!user?.data.orcid) {
      // Nothing connected: only leftovers to clean up, so the account's
      // hourly attempts bound these reads and the daily limit these writes.
      await reserveOrcidQuota(env, identity.uid, pathname, now, {
        budget: 'attempts', globalLimit: GLOBAL_DAILY_COMPLETION_LIMIT, globalAmount: 0,
      });
      // Snapshot the cleanup documents before reading the account again, so
      // this cleanup cannot delete documents of a connection completed after
      // that read.
      const [pending, previousDecisions] = await Promise.all([
        admin.getDocument<LinkDocument, true>(linkSegments(identity.uid), { withMeta: true }),
        admin.getDocument(decisionsSegments(identity.uid), { withMeta: true }),
      ]);
      user = await readAccount();
      if (!user?.data.orcid) {
        await revokeUploadedAuthorPortrait(identity.uid, env, admin);
        const writes: FirestoreWrite[] = [];
        if (pending?.updateTime) writes.push(deleteWrite(link, { updateTime: pending.updateTime }));
        if (previousDecisions?.updateTime) writes.push(deleteWrite(decisions, { updateTime: previousDecisions.updateTime }));
        if (!writes.length) return { orcid: null };
        const quota = await reserveOrcidQuota(env, identity.uid, pathname, now, {
          budget: 'writes', globalLimit: GENERAL_DAILY_WRITE_LIMIT, globalAmount: writes.length,
        });
        await commitFirstOrcidWrites(admin, writes, env, quota);
        return { orcid: null };
      }
    }
    // A connected iD is removed without any quota or ledger. One commit
    // clears it with its pending state and decisions. Each write to the
    // account or the pending state is conditional on the version read: the
    // account's protects a completion committed after the read, and the
    // pending state's a new Connect. Any write to either in between makes
    // the commit fail, so both are read and the commit tried once more.
    // Only the pending state read before the first commit is deleted, and
    // never one written after it: that is a newer Connect, and it is kept.
    const readLink = () => admin.getDocument<LinkDocument, true>(linkSegments(identity.uid), { withMeta: true });
    const firstLink = user?.data.orcid ? await readLink() : null;
    let pending = firstLink;
    for (let attempt = 1; user?.data.orcid; attempt++) {
      if (!user.updateTime || (pending && !pending.updateTime)) throw new OrcidError('ORCID_FAILED', 502);
      const writes: FirestoreWrite[] = [{ ...clearFieldsWrite(userDocument, ['orcid']), currentDocument: { updateTime: user.updateTime } }];
      if (pending) writes.push(deleteWrite(link, { updateTime: pending.updateTime }));
      writes.push(deleteWrite(decisions));
      try {
        await admin.commit(writes);
        break;
      } catch (error) {
        if (attempt > 1 || !(error instanceof FirestoreAdminError && error.status === 409)) throw error;
      }
      // With no iD left, another Disconnect removed it, with its documents.
      let current;
      [user, current] = await Promise.all([readAccount(), readLink()]);
      pending = current && firstLink && current.updateTime === firstLink.updateTime ? current : null;
    }
    await revokeUploadedAuthorPortrait(identity.uid, env, admin);
    return { orcid: null };
  }

  throw new OrcidError('NOT_FOUND', 404);
}
