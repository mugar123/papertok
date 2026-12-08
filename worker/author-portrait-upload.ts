import type { WorkerEnv } from './env.ts';
import type { AuthorPortrait } from './author-portrait.ts';
import type { FirestoreWrite, QueryOptions } from './firestore-admin.ts';
import { clearFieldsWrite, createFirestoreAdmin, createWrite, deleteWrite, FirestoreAdminError, mergeWrite } from './firestore-admin.ts';
import { isServiceAccountConfigured } from './firebase-service-account.ts';
import { verifyFirebaseIdentity } from './firebase-auth.ts';
import { readBoundedBytes } from './bounded-body.ts';
import { readPortraitDimensions } from './author-portrait-image.ts';
import { normalizePortraitIdentity, resolvePortraitOrcid } from './author-portrait-identity.ts';
import { allowedOrigins, corsHeaders, json, RESPONSE_SECURITY_HEADERS } from './http.ts';
import { callerSubject } from './caller-quota.ts';
import { reserveRequestQuota } from './request-quota-ledger.ts';
import { fetchWithDeadline } from './provider-runtime.ts';

export const AUTHOR_PORTRAIT_UPLOAD_PATHS = new Set(['/author-portrait/photo', '/author-portrait/ownership']);
const MAX_BYTES = 262_144;
const OPERATION_MS = 15_000;
export interface PortraitAdmin {
  name(segments: string[]): string;
  getDocument<T extends object, Meta extends boolean = false>(segments: string[], options?: { withMeta?: Meta }): Promise<(Meta extends true ? { data: T; updateTime?: string } : T) | null>;
  commit(writes: FirestoreWrite[]): Promise<unknown>;
  runQuery<T extends object>(options: QueryOptions): Promise<Array<{ id: string; data: T }>>;
}
interface Connection { id?: string; host?: string; connectedAt?: string; name?: string | null }
interface User { orcid?: Connection; authorMetricsDeleting?: boolean }
interface Claim {
  ownerUid: string;
  orcid: string;
  connectionAt: string;
  active: boolean;
  version: string;
  objectKey: string;
  previousKeys: string[];
  contentType: string;
  width: number;
  height: number;
  checkedAt: string;
  credit: string;
  permission: 'author-permission';
}
interface Pointer { orcid: string }
interface PendingUpload { ownerUid?: string; orcid?: string; connectionAt?: string; objectKey: string; cleanupAfter: number; putSettled: boolean; revoked: boolean }
interface Options { admin?: PortraitAdmin; signal?: AbortSignal }

class UploadError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) { super(code); this.code = code; this.status = status; }
}

const claimPath = (orcid: string) => ['authorPortraits', orcid];
const pointerPath = (uid: string) => ['users', uid, 'orcid', 'portrait'];
const pendingPath = (version: string) => ['authorPortraitUploads', version];
const conflict = (error: unknown) => error instanceof FirestoreAdminError && error.status === 409;

async function during<T>(action: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => { reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([action(), cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

function limitedAdmin(admin: PortraitAdmin, signal: AbortSignal): PortraitAdmin {
  return {
    name: segments => admin.name(segments),
    getDocument: <T extends object, Meta extends boolean = false>(segments: string[], options?: { withMeta?: Meta }) => during(() => admin.getDocument<T, Meta>(segments, options), signal),
    commit: writes => during(() => admin.commit(writes), signal),
    runQuery: <T extends object>(options: QueryOptions) => during(() => admin.runQuery<T>(options), signal),
  };
}

function portraitAdmin(env: WorkerEnv, signal?: AbortSignal) {
  return createFirestoreAdmin(env, { fetchImpl: (input, init = {}) => fetchWithDeadline(input, {
    ...init, ...(signal ? { signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal } : {}),
  }, 8000) });
}

export function authorPortraitUploadsConfigured(env: WorkerEnv) { return Boolean(env.AUTHOR_PORTRAITS && isServiceAccountConfigured(env)); }
function connected(user: User | undefined, orcid: string, connectionAt?: string) {
  return user?.authorMetricsDeleting !== true && user?.orcid?.host === 'orcid.org' && user.orcid.id === orcid
    && Boolean(user.orcid.connectedAt) && (!connectionAt || user.orcid.connectedAt === connectionAt);
}

function metadata(claim: Claim, env: WorkerEnv): AuthorPortrait {
  const origin = (env.WORKER_PUBLIC_URL || 'https://api.papertok.app').replace(/\/$/, '');
  return {
    imageUrl: `${origin}/author-portrait/photo?orcid=${claim.orcid}&v=${claim.version}`,
    source: 'author', sourceUrl: `https://orcid.org/${claim.orcid}`, credit: claim.credit,
    usageBasis: 'author-permission', identityEvidence: 'authenticated-orcid',
    checkedAt: claim.checkedAt, width: claim.width, height: claim.height,
  };
}

async function liveClaim(orcid: string, admin: PortraitAdmin) {
  const claim = await admin.getDocument<Claim>(claimPath(orcid));
  if (!claim?.active) return null;
  const user = await admin.getDocument<User>(['users', claim.ownerUid]);
  return connected(user ?? undefined, orcid, claim.connectionAt) ? claim : null;
}

/** Public provenance excludes the private account id and storage key. */
export async function readUploadedAuthorPortrait(orcid: string, env: WorkerEnv, options: Options = {}): Promise<AuthorPortrait | null> {
  if (!authorPortraitUploadsConfigured(env)) return null;
  if (!normalizePortraitIdentity({ orcid })) return null;
  const signal = options.signal || AbortSignal.timeout(OPERATION_MS);
  const claim = await liveClaim(orcid, limitedAdmin(options.admin || portraitAdmin(env, signal), signal));
  return claim ? metadata(claim, env) : null;
}

/** Keep raster chunks and discard optional metadata, including EXIF, text and colour profiles. */
function stripMetadata(bytes: Uint8Array, contentType: string) {
  const parts: Uint8Array[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (contentType === 'image/png') {
    parts.push(bytes.subarray(0, 8));
    const retained = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'gAMA', 'cHRM', 'pHYs']);
    for (let offset = 8; offset < bytes.length;) {
      const end = offset + 12 + view.getUint32(offset);
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      if (retained.has(type)) parts.push(bytes.subarray(offset, end));
      else if (type[0] === type[0].toUpperCase()) throw new UploadError('INVALID_PORTRAIT_IMAGE', 400);
      offset = end;
    }
  } else {
    parts.push(bytes.subarray(0, 2));
    for (let offset = 2; offset < bytes.length;) {
      const start = offset++;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xd9) { parts.push(bytes.subarray(start, offset)); break; }
      const length = view.getUint16(offset);
      if ((marker === 0xc0 || marker === 0xc2) && ![1, 3].includes(bytes[offset + 7])) throw new UploadError('INVALID_PORTRAIT_IMAGE', 400);
      // Adobe's APP14 (identifier and 7 bytes of flags) says how the colour
      // components were transformed; without it some decoders show wrong colours.
      const adobe = marker === 0xee && length === 14 && String.fromCharCode(...bytes.subarray(offset + 2, offset + 7)) === 'Adobe';
      offset += length;
      if (marker === 0xda) {
        while (offset < bytes.length) {
          if (bytes[offset] !== 0xff) { offset++; continue; }
          const next = bytes[offset + 1];
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { offset += 2; continue; }
          break;
        }
      }
      if (adobe || (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe)) parts.push(bytes.subarray(start, offset));
    }
  }
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  if (!readPortraitDimensions(result)) throw new UploadError('INVALID_PORTRAIT_IMAGE', 400);
  return result;
}

async function cleanupPending(version: string, env: WorkerEnv, admin: PortraitAdmin, signal: AbortSignal, { detachOwner = true } = {}) {
  let pending = await admin.getDocument<PendingUpload, true>(pendingPath(version), { withMeta: true });
  if (!pending) return;
  if (!pending.updateTime) throw new UploadError('PORTRAIT_OWNERSHIP_UNAVAILABLE', 503);
  if (!pending.data.revoked) {
    try { await admin.commit([mergeWrite(admin.name(pendingPath(version)), { revoked: true }, { updateTime: pending.updateTime })]); }
    catch (error) { if (conflict(error)) return; throw error; }
    pending = await admin.getDocument<PendingUpload, true>(pendingPath(version), { withMeta: true });
    if (!pending?.updateTime) return;
  }
  const claim = pending.data.orcid ? await admin.getDocument<Claim>(claimPath(pending.data.orcid)) : null;
  if (detachOwner && claim?.objectKey !== pending.data.objectKey && (pending.data.ownerUid || pending.data.orcid || pending.data.connectionAt)) {
    await admin.commit([{ ...clearFieldsWrite(admin.name(pendingPath(version)), ['ownerUid', 'orcid', 'connectionAt']), currentDocument: { updateTime: pending.updateTime } }]);
    pending = await admin.getDocument<PendingUpload, true>(pendingPath(version), { withMeta: true });
    if (!pending?.updateTime) return;
  }
  if (claim?.objectKey !== pending.data.objectKey) {
    if (!env.AUTHOR_PORTRAITS) throw new UploadError('AUTHOR_PORTRAIT_NOT_CONFIGURED', 503);
    const object = await during(() => env.AUTHOR_PORTRAITS!.head(pending.data.objectKey), signal);
    // An absent object does not prove a timed-out put has finished. Keep the
    // journal until its bytes appear or the uploader confirms put completion.
    if (!object && !pending.data.putSettled) {
      await admin.commit([mergeWrite(admin.name(pendingPath(version)), { cleanupAfter: Date.now() + 86_400_000 }, { updateTime: pending.updateTime })]);
      return;
    }
    await during(() => env.AUTHOR_PORTRAITS!.delete(pending.data.objectKey), signal);
  }
  await admin.commit([deleteWrite(admin.name(pendingPath(version)), { updateTime: pending.updateTime })]);
}

/** A bounded maintenance slice; unresolved puts keep their private cleanup reference. */
export async function runAuthorPortraitCleanup(env: WorkerEnv, scheduledTime: number, options: Options = {}) {
  if (!authorPortraitUploadsConfigured(env)) return;
  const signal = options.signal || AbortSignal.timeout(OPERATION_MS);
  const admin = limitedAdmin(options.admin || portraitAdmin(env, signal), signal);
  const pending = await admin.runQuery<PendingUpload>({ collectionId: 'authorPortraitUploads',
    where: { field: 'cleanupAfter', op: 'LESS_THAN_OR_EQUAL', value: scheduledTime }, orderByField: 'cleanupAfter', orderDirection: 'ASCENDING', limit: 20 });
  let deferred = 0;
  for (const upload of pending) {
    const current = await admin.getDocument<PendingUpload, true>(pendingPath(upload.id), { withMeta: true });
    if (!current?.updateTime) continue;
    try {
      // Move a failing or stalled entry behind older work before attempting R2.
      await admin.commit([mergeWrite(admin.name(pendingPath(upload.id)), { cleanupAfter: scheduledTime + 600_000 }, { updateTime: current.updateTime })]);
      await cleanupPending(upload.id, env, admin, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!conflict(error)) deferred++;
    }
  }
  return { inspected: pending.length, deferred };
}

/**
 * Revokes the claim `uid` owns: the one its pointer names, or `orcid`'s,
 * whose pointer may be gone. The pointer is deleted only with its own claim.
 */
async function revokePublished(uid: string, env: WorkerEnv, admin: PortraitAdmin, signal: AbortSignal, { onlyConnectionAt, orcid }: { onlyConnectionAt?: string; orcid?: string } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await admin.getDocument<Pointer, true>(pointerPath(uid), { withMeta: true });
    const target = orcid ?? found?.data.orcid;
    if (!target) return;
    const pointer = found?.data.orcid === target ? found : null;
    const claim = await admin.getDocument<Claim, true>(claimPath(target), { withMeta: true });
    if (onlyConnectionAt && claim?.data.connectionAt !== onlyConnectionAt) return;
    if (!claim || claim.data.ownerUid !== uid) {
      if (pointer) await admin.commit([deleteWrite(admin.name(pointerPath(uid)), { updateTime: pointer.updateTime })]);
      return;
    }
    if (!claim.updateTime || (pointer && !pointer.updateTime)) throw new UploadError('PORTRAIT_OWNERSHIP_UNAVAILABLE', 503);
    if (claim.data.active) {
      try {
        await admin.commit([mergeWrite(admin.name(claimPath(target)), { active: false }, { updateTime: claim.updateTime })]);
      } catch (error) { if (conflict(error)) continue; throw error; }
      continue;
    }
    if (!env.AUTHOR_PORTRAITS) throw new UploadError('AUTHOR_PORTRAIT_NOT_CONFIGURED', 503);
    await during(() => env.AUTHOR_PORTRAITS!.delete([claim.data.objectKey, ...claim.data.previousKeys]), signal);
    try {
      await admin.commit([
        deleteWrite(admin.name(claimPath(target)), { updateTime: claim.updateTime }),
        ...(pointer ? [deleteWrite(admin.name(pointerPath(uid)), { updateTime: pointer.updateTime })] : []),
      ]);
    } catch (error) { if (conflict(error)) continue; throw error; }
    return;
  }
  throw new UploadError('PORTRAIT_CHANGED', 409);
}

/**
 * Another account's claim on `orcid` blocks `uid` only while its owner still
 * holds the connection it was published under; `liveClaim` hides it otherwise.
 * Two accounts can hold one verified iD, so connection alone decides.
 */
async function claimedByAnother(claim: Claim | null, orcid: string, uid: string, admin: PortraitAdmin) {
  if (!claim || claim.ownerUid === uid) return false;
  return connected((await admin.getDocument<User>(['users', claim.ownerUid])) ?? undefined, orcid, claim.connectionAt);
}

/**
 * Retires another account's stale claim with the same preconditions as any
 * revocation. Fencing it to the connection it was published under keeps a
 * claim its owner renews meanwhile.
 */
async function retireStaleClaim(claim: Claim, orcid: string, env: WorkerEnv, admin: PortraitAdmin, signal: AbortSignal) {
  await revokePublished(claim.ownerUid, env, admin, signal, { orcid, onlyConnectionAt: claim.connectionAt });
}

/** Revocation is committed before bytes are removed; failed cleanup remains retryable. */
export async function revokeUploadedAuthorPortrait(uid: string, env: WorkerEnv, originalAdmin: PortraitAdmin = portraitAdmin(env), options: { signal?: AbortSignal; onlyConnectionAt?: string } = {}) {
  const signal = options.signal || AbortSignal.timeout(OPERATION_MS);
  const admin = limitedAdmin(originalAdmin, signal);
  await revokePublished(uid, env, admin, signal, { onlyConnectionAt: options.onlyConnectionAt });
  const pending = await admin.runQuery<PendingUpload>({ collectionId: 'authorPortraitUploads', where: { field: 'ownerUid', value: uid }, limit: 20 });
  for (const upload of pending) {
    if (!options.onlyConnectionAt || upload.data.connectionAt === options.onlyConnectionAt) await cleanupPending(upload.id, env, admin, signal);
  }
}

async function upload(request: Request, env: WorkerEnv, uid: string, orcid: string, admin: PortraitAdmin, signal: AbortSignal) {
  const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'image/png' && type !== 'image/jpeg') throw new UploadError('INVALID_PORTRAIT_IMAGE', 415);
  if (Number(request.headers.get('content-length')) > MAX_BYTES) throw new UploadError('PORTRAIT_TOO_LARGE', 413);
  const bytes = await during(() => readBoundedBytes(request, MAX_BYTES, signal), signal);
  if (!bytes) throw new UploadError('PORTRAIT_TOO_LARGE', 413);
  const size = readPortraitDimensions(bytes);
  if (!size || size.contentType !== type || size.width !== size.height || size.width < 64 || size.width > 512) throw new UploadError('INVALID_PORTRAIT_IMAGE', 400);
  const image = stripMetadata(bytes, type);
  const pointer = await admin.getDocument<Pointer>(pointerPath(uid));
  if (pointer && pointer.orcid !== orcid) await revokeUploadedAuthorPortrait(uid, env, admin, { signal });
  let user = await admin.getDocument<User, true>(['users', uid], { withMeta: true });
  if (!user?.updateTime || !connected(user.data, orcid)) throw new UploadError('ORCID_NOT_CONNECTED', 403);
  let previous = await admin.getDocument<Claim, true>(claimPath(orcid), { withMeta: true });
  if (previous && previous.data.ownerUid !== uid) {
    if (await claimedByAnother(previous.data, orcid, uid, admin)) throw new UploadError('PORTRAIT_ALREADY_CLAIMED', 409);
    await retireStaleClaim(previous.data, orcid, env, admin, signal);
    previous = await admin.getDocument<Claim, true>(claimPath(orcid), { withMeta: true });
    if (previous) throw new UploadError('PORTRAIT_CHANGED', 409);
  }
  if (previous && !previous.updateTime) throw new UploadError('PORTRAIT_OWNERSHIP_UNAVAILABLE', 503);
  const bucket = env.AUTHOR_PORTRAITS!;
  if (previous?.data.previousKeys.length) await during(() => bucket.delete(previous.data.previousKeys), signal);
  const version = crypto.randomUUID();
  const claim: Claim = {
    ownerUid: uid, orcid, connectionAt: user.data.orcid!.connectedAt!, active: true,
    version, objectKey: crypto.randomUUID(), previousKeys: previous ? [previous.data.objectKey] : [],
    contentType: type, width: size.width, height: size.height, checkedAt: new Date().toISOString(),
    credit: 'Photo provided by the author', permission: 'author-permission',
  };
  const pending: PendingUpload = {
    ownerUid: uid, orcid, connectionAt: claim.connectionAt, objectKey: claim.objectKey,
    cleanupAfter: Date.now() + 60_000, putSettled: true, revoked: false,
  };
  // The key exists in private cleanup storage before R2 can receive any bytes.
  // This record survives the user's tree and any lost publication response.
  await admin.commit([
    mergeWrite(admin.name(['users', uid]), { orcid: user.data.orcid }, { updateTime: user.updateTime }),
    createWrite(admin.name(pendingPath(version)), pending),
  ]);
  let journal = await admin.getDocument<PendingUpload, true>(pendingPath(version), { withMeta: true });
  if (!journal?.updateTime || journal.data.revoked) throw new UploadError('PORTRAIT_CHANGED', 409);
  // A lost initial commit reply leaves a collectible record with no R2 put.
  // Once this transition lands, cleanup must allow for a delayed R2 outcome.
  await admin.commit([mergeWrite(admin.name(pendingPath(version)), { putSettled: false }, { updateTime: journal.updateTime })]);
  journal = await admin.getDocument<PendingUpload, true>(pendingPath(version), { withMeta: true });
  if (!journal?.updateTime || journal.data.revoked) throw new UploadError('PORTRAIT_CHANGED', 409);
  await during(() => bucket.put(claim.objectKey, image, { httpMetadata: { contentType: type, cacheControl: 'no-store' } }), signal);
  try {
    await admin.commit([mergeWrite(admin.name(pendingPath(version)), { putSettled: true }, { updateTime: journal.updateTime })]);
    journal = await admin.getDocument<PendingUpload, true>(pendingPath(version), { withMeta: true });
    user = await admin.getDocument<User, true>(['users', uid], { withMeta: true });
    if (!journal?.updateTime || journal.data.revoked || !user?.updateTime || !connected(user.data, orcid, claim.connectionAt)) throw new UploadError('PORTRAIT_CHANGED', 409);
    await admin.commit([
      mergeWrite(admin.name(['users', uid]), { orcid: user.data.orcid }, { updateTime: user.updateTime }),
      previous ? mergeWrite(admin.name(claimPath(orcid)), claim, { updateTime: previous.updateTime }) : createWrite(admin.name(claimPath(orcid)), claim),
      mergeWrite(admin.name(pointerPath(uid)), { orcid }, { mustExist: false }),
      deleteWrite(admin.name(pendingPath(version)), { updateTime: journal.updateTime }),
    ]);
  } catch (error) {
    // A lost commit response is not proof that the write failed. Keep the image
    // when the claim confirms it, and do not delete it while Firestore is unreadable.
    const observed = await admin.getDocument<Claim>(claimPath(orcid));
    if (observed?.version !== version) {
      // Fencing the journal first prevents an uncertain publication from
      // committing after its image has been removed.
      await cleanupPending(version, env, admin, signal, { detachOwner: false });
      if (conflict(error)) throw new UploadError('PORTRAIT_CHANGED', 409);
      throw error;
    }
  }
  // The committed claim retains the old key until a later replacement or removal can retry.
  if (claim.previousKeys.length) await during(() => bucket.delete(claim.previousKeys), signal);
  return metadata(claim, env);
}

export async function handleAuthorPortraitUpload(request: Request, env: WorkerEnv, options: Options = {}) {
  const signal = AbortSignal.any([request.signal, ...(options.signal ? [options.signal] : []), AbortSignal.timeout(OPERATION_MS)]);
  const origin = request.headers.get('origin') || '';
  const headers = { ...corsHeaders(origin, env), 'cache-control': 'no-store' };
  const url = new URL(request.url);
  const publicPhoto = request.method === 'GET' && url.pathname === '/author-portrait/photo';
  if ((!publicPhoto && !allowedOrigins(env).has(origin)) || (origin && !allowedOrigins(env).has(origin))) return json({ code: 'ORIGIN_NOT_ALLOWED' }, 403, headers);
  if (!AUTHOR_PORTRAIT_UPLOAD_PATHS.has(url.pathname)) return json({ code: 'NOT_FOUND' }, 404, headers);
  const ownership = url.pathname.endsWith('/ownership');
  if (ownership ? request.method !== 'GET' : !['GET', 'POST', 'DELETE'].includes(request.method)) return json({ code: 'METHOD_NOT_ALLOWED' }, 405, headers);
  const allowed = publicPhoto ? ['orcid', 'v'] : request.method === 'POST' ? ['orcid', 'authorId', 'permission'] : ['orcid', 'authorId'];
  if ([...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) return json({ code: 'INVALID_PORTRAIT_REQUEST' }, 400, headers);
  const input = normalizePortraitIdentity({ authorId: url.searchParams.get('authorId') || '', orcid: url.searchParams.get('orcid') || '' });
  if (!input?.orcid || (url.searchParams.has('v') && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(url.searchParams.get('v')!))) return json({ code: 'INVALID_PORTRAIT_REQUEST' }, 400, headers);
  if (!authorPortraitUploadsConfigured(env)) return json({ code: 'AUTHOR_PORTRAIT_NOT_CONFIGURED' }, 503, headers);
  try {
    const admin = limitedAdmin(options.admin || portraitAdmin(env, signal), signal);
    const window = new Date().toISOString().slice(0, 16);
    const scope = publicPhoto ? 'author-photo' : request.method === 'DELETE' ? 'author-photo-remove' : 'author-photo-manage';
    const subject = await during(() => callerSubject(request, env, `${scope}:${window}`), signal);
    if (!subject) throw new UploadError('PROVIDER_QUOTA_NOT_CONFIGURED', 503);
    const quota = await during(() => reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
      periodKey: `${scope}:${window}`, subject, subjectLimit: publicPhoto ? 120 : request.method === 'DELETE' ? 30 : 60,
      globalLimit: publicPhoto ? 1200 : request.method === 'DELETE' ? 300 : 600, expiresAt: Date.now() + 120_000,
    }), signal);
    if (!quota.accepted) throw new UploadError(quota.code ? 'PROVIDER_QUOTA_NOT_CONFIGURED' : 'AUTHOR_PORTRAIT_RATE_LIMITED', quota.code ? 503 : 429);
    if (publicPhoto) {
      const claim = await liveClaim(input.orcid, admin);
      if (!claim || (url.searchParams.has('v') && url.searchParams.get('v') !== claim.version)) return json({ code: 'NOT_FOUND' }, 404, headers);
      const object = await during(async () => {
        const found = await env.AUTHOR_PORTRAITS!.get(claim.objectKey);
        if (signal.aborted) { void found?.body.cancel(signal.reason).catch(() => {}); signal.throwIfAborted(); }
        return found;
      }, signal);
      if (!object) throw new UploadError('PORTRAIT_STORAGE_UNAVAILABLE', 503);
      const bytes = await during(() => readBoundedBytes(object, MAX_BYTES, signal), signal);
      if (!bytes) throw new UploadError('PORTRAIT_STORAGE_UNAVAILABLE', 503);
      return new Response(bytes, { headers: { ...RESPONSE_SECURITY_HEADERS, ...headers, 'content-type': claim.contentType, 'content-security-policy': "default-src 'none'; sandbox" } });
    }
    const identity = await during(() => verifyFirebaseIdentity(request, env, { allowCache: false }), signal);
    const user = await admin.getDocument<User>(['users', identity.uid]);
    if (!connected(user ?? undefined, input.orcid)) {
      if (ownership) return json({ eligible: false, owned: false, orcid: input.orcid, reason: user?.authorMetricsDeleting ? 'account-deleting' : 'orcid-not-connected' }, 200, headers);
      throw new UploadError('ORCID_NOT_CONNECTED', 403);
    }
    if (await during(() => resolvePortraitOrcid(request, env, input, signal), signal) !== input.orcid) throw new UploadError('AUTHOR_PORTRAIT_IDENTITY_MISMATCH', 400);
    if (ownership) {
      const claim = await admin.getDocument<Claim>(claimPath(input.orcid));
      const another = await claimedByAnother(claim, input.orcid, identity.uid, admin);
      return json({ eligible: !another, owned: claim?.ownerUid === identity.uid && claim.active && claim.connectionAt === user?.orcid?.connectedAt, orcid: input.orcid,
        ...(another ? { reason: 'already-claimed' } : {}) }, 200, headers);
    }
    if (request.method === 'DELETE') {
      const claim = await admin.getDocument<Claim>(claimPath(input.orcid));
      if (await claimedByAnother(claim, input.orcid, identity.uid, admin)) throw new UploadError('PORTRAIT_ALREADY_CLAIMED', 409);
      if (claim && claim.ownerUid !== identity.uid) await retireStaleClaim(claim, input.orcid, env, admin, signal);
      await revokeUploadedAuthorPortrait(identity.uid, env, admin, { signal });
      return json({ portrait: null, status: 'removed' }, 200, headers);
    }
    if (url.searchParams.get('permission') !== 'author-permission') throw new UploadError('PORTRAIT_PERMISSION_REQUIRED', 400);
    const now = new Date().toISOString();
    const uploadQuota = await during(() => reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
      periodKey: `author-photo-upload:${now.slice(0, 10)}`, subject: identity.uid, subjectLimit: 10, globalLimit: 1000,
      expiresAt: Date.parse(`${now.slice(0, 10)}T00:00:00.000Z`) + 86_460_000,
    }), signal);
    if (!uploadQuota.accepted) throw new UploadError(uploadQuota.code ? 'PROVIDER_QUOTA_NOT_CONFIGURED' : 'AUTHOR_PORTRAIT_RATE_LIMITED', uploadQuota.code ? 503 : 429);
    return json({ portrait: await upload(request, env, identity.uid, input.orcid, admin, signal), status: 'found' }, 200, headers);
  } catch (error) {
    if (signal.aborted) return json({ code: 'PORTRAIT_REQUEST_TIMEOUT' }, 408, headers);
    const failure = error as { code?: string; status?: number; retryAfter?: string };
    return json({ code: failure.code || 'PORTRAIT_UNAVAILABLE' }, failure.status || 503, { ...headers, ...(failure.retryAfter ? { 'retry-after': failure.retryAfter } : {}) });
  }
}
