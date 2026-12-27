import type { AuthorPortrait, AuthorPortraitIdentity } from '../models/author-portrait.ts';
import type { Paper } from '../models/paper.ts';
import { openAlexAuthorId } from '../utils/explorer-paths.ts';
import { getEntityById, peekEntity } from './open-alex-service.ts';
import { isValidOrcidId } from '../utils/orcid-id.ts';
import { loadEntityWikiInfo, orcidFromOpenAlexIds, wikidataIdFromOpenAlexIds } from './wiki-service.ts';
import { parseRetryAfter } from './open-alex-client.ts';
import { workerSourceUrl } from './worker-api-client.ts';

interface PortraitFailure { code: string; status: number; retryAfterMs: number }
export interface PortraitState {
  portrait: AuthorPortrait | null;
  status: 'idle' | 'loading' | 'ready' | 'missing' | 'unavailable';
  error?: PortraitFailure;
  refreshAt?: number;
}
type Identity = { id: string; orcid: string; qid: string };
interface Entry {
  identity: Identity;
  state: PortraitState;
  listeners: Set<() => void>;
  pending?: Promise<void>;
  controller?: AbortController;
  expires: number;
  portraitExpires: number;
  candidates: AuthorPortrait[];
  hasAffiliationHints: boolean;
  pendingWithHints: boolean;
}
export const AUTHOR_PORTRAIT_PIXELS = 48;
export const AUTHOR_PORTRAIT_LIMIT = 6;
const entries = new Map<string, Entry>();
// Authors whose profile lookup ended without a profile in this session: an opening does not wait for it again.
const unprofiled = new Set<string>();
const pendingImages = new Map<string, Promise<boolean>>();
const images = new Map<string, { status: 'ready' | 'failed'; decoded: boolean; expires: number }>();
const empty: PortraitState = { portrait: null, status: 'idle' };
const expiredUpload: PortraitState = { portrait: null, status: 'idle', refreshAt: 0 };
const sourcePriority = { author: 5, commons: 4, institutional: 3, personal: 3, github: 2, gravatar: 1 };

function identityParts(identity: AuthorPortraitIdentity): Identity | null {
  const id = identity.id?.match(/^(?:https:\/\/openalex\.org\/)?(A[1-9]\d{0,14})$/)?.[1] || '';
  const direct = orcidFromOpenAlexIds({ orcid: identity.orcid });
  const linked = orcidFromOpenAlexIds(identity.ids);
  const qid = wikidataIdFromOpenAlexIds(identity.ids);
  if ((identity.id && !id) || (identity.orcid && !isValidOrcidId(direct))
    || (identity.ids?.orcid && !isValidOrcidId(linked)) || (identity.ids?.wikidata && !qid)
    || (direct && linked && direct !== linked) || (!id && !direct && !linked)) return null;
  return { id, orcid: direct || linked, qid };
}

export function authorPortraitKey(identity: AuthorPortraitIdentity) {
  const parts = identityParts(identity);
  // Additional claims must be checked, never satisfied by a less-specific cache hit.
  return parts ? `${parts.id}:${parts.orcid}:${parts.qid}` : '';
}

function entryFor(key: string, identity: Identity) {
  let entry = entries.get(key);
  if (!entry) {
    entry = { identity, state: empty, listeners: new Set(), expires: 0, portraitExpires: 0, candidates: [], hasAffiliationHints: false, pendingWithHints: false };
    entries.set(key, entry);
    if (entries.size > 200) {
      for (const [oldKey, oldEntry] of entries) {
        if (oldKey !== key && !oldEntry.pending && !oldEntry.listeners.size) { entries.delete(oldKey); break; }
      }
    }
  }
  return entry;
}

function publish(entry: Entry, state: PortraitState) {
  entry.state = state;
  entry.listeners.forEach(listener => listener());
}

function availablePortrait(entry: Entry) {
  return entry.candidates.filter(portrait => portraitImageStatus(portrait.imageUrl) !== 'failed'
    && (portrait.source !== 'author' || entry.portraitExpires > Date.now()))
    .sort((a, b) => sourcePriority[b.source] - sourcePriority[a.source]).at(0) ?? null;
}

export function portraitSnapshot(key: string) {
  const entry = entries.get(key);
  if (entry?.state.portrait?.source === 'author' && entry.portraitExpires <= Date.now()) return expiredUpload;
  return entry?.state ?? empty;
}

export function subscribePortrait(key: string, listener: () => void) {
  if (!key) return () => {};
  const [id, orcid, qid] = key.split(':');
  const entry = entryFor(key, { id, orcid, qid });
  entry.listeners.add(listener);
  return () => { entry.listeners.delete(listener); };
}

function httpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port; }
  catch { return false; }
}

export function parseAuthorPortrait(value: unknown): AuthorPortrait | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as Record<string, unknown>;
  if (!httpsUrl(p.imageUrl) || !httpsUrl(p.sourceUrl) || typeof p.credit !== 'string' || !p.credit.trim() || p.credit.length > 1024
    || !['commons', 'institutional', 'personal', 'github', 'gravatar', 'author'].includes(String(p.source))
    || (p.licenseUrl !== undefined && p.licenseUrl !== null && !httpsUrl(p.licenseUrl))
    || typeof p.checkedAt !== 'string' || !Number.isFinite(Date.parse(p.checkedAt))) return null;
  if (p.source === 'author') {
    if (p.usageBasis !== 'author-permission' || p.identityEvidence !== 'authenticated-orcid') return null;
  } else if (p.source === 'commons' && p.usageBasis === 'public-domain') {
    if (p.identityEvidence !== 'wikidata' || (p.licenseUrl !== null && p.licenseUrl !== undefined)) return null;
  } else if (p.source === 'gravatar') {
    if (p.usageBasis !== 'declared-profile' || p.identityEvidence !== 'orcid' || (p.licenseUrl !== null && p.licenseUrl !== undefined)) return null;
  } else if (p.usageBasis === 'declared-profile' && ['github', 'institutional', 'personal'].includes(String(p.source))) {
    if ((p.licenseUrl !== null && p.licenseUrl !== undefined) || !['orcid', 'declared-profile'].includes(String(p.identityEvidence))) return null;
  } else {
    if (p.usageBasis !== 'explicit-license' || !httpsUrl(p.licenseUrl)
      || (p.source === 'commons' ? p.identityEvidence !== 'wikidata' : !['orcid', 'declared-profile'].includes(String(p.identityEvidence)))) return null;
    const license = new URL(p.licenseUrl);
    if (license.hostname !== 'creativecommons.org' || license.search || license.hash
      || !/^\/(?:licenses\/by(?:-sa)?\/(?:1\.0|2\.0|2\.5|3\.0|4\.0)|publicdomain\/(?:zero|mark)\/1\.0)(?:\/|$)/.test(license.pathname)) return null;
  }
  const dimension = (n: unknown) => n === null || (typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 20000);
  if (!dimension(p.width) || !dimension(p.height)) return null;
  return {
    imageUrl: p.imageUrl, sourceUrl: p.sourceUrl, credit: p.credit,
    source: p.source as AuthorPortrait['source'],
    licenseUrl: typeof p.licenseUrl === 'string' ? p.licenseUrl : null,
    usageBasis: p.usageBasis, checkedAt: p.checkedAt,
    width: p.width as number | null, height: p.height as number | null,
    identityEvidence: p.identityEvidence as AuthorPortrait['identityEvidence'],
  };
}

class PortraitRequestError extends Error implements PortraitFailure {
  readonly code: string;
  readonly status: number;
  readonly retryAfterMs: number;
  constructor(code: string, status = 0, retryAfterMs = 0) {
    super(code); this.code = code; this.status = status; this.retryAfterMs = retryAfterMs;
  }
}

function portraitFailure(error: unknown): PortraitFailure {
  if (error instanceof PortraitRequestError) return error;
  const status = error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : 0;
  const retryAfterMs = error instanceof Error && 'retryAfterMs' in error && typeof error.retryAfterMs === 'number'
    && Number.isFinite(error.retryAfterMs) ? Math.max(0, error.retryAfterMs) : 0;
  return { code: error instanceof Error && error.name === 'TimeoutError' ? 'PORTRAIT_TIMEOUT' : 'PORTRAIT_SOURCE_UNAVAILABLE', status, retryAfterMs };
}

async function externalPortrait(identity: Identity, cancellation: AbortSignal): Promise<AuthorPortrait | null> {
  const url = workerSourceUrl('/author-portrait', { authorId: identity.id, orcid: identity.orcid });
  if (!url) return null;
  const started = Date.now();
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(12_000)]);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { signal, headers: { accept: 'application/json' } });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        const code = body && typeof body === 'object' && 'code' in body && typeof body.code === 'string' ? body.code : 'PORTRAIT_HTTP_ERROR';
        throw new PortraitRequestError(code, response.status, parseRetryAfter(response.headers.get('retry-after')));
      }
      const data: unknown = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) throw new PortraitRequestError('INVALID_PORTRAIT_RESPONSE');
        throw error;
      });
      if (!data || typeof data !== 'object' || !('status' in data) || !('portrait' in data)) throw new PortraitRequestError('INVALID_PORTRAIT_RESPONSE');
      if (data.status === 'unavailable') throw new PortraitRequestError('PORTRAIT_SOURCE_UNAVAILABLE', 503, parseRetryAfter(response.headers.get('retry-after')));
      if ((data.status === 'not-configured' || data.status === 'not-found') && data.portrait === null) return null;
      const portrait = parseAuthorPortrait(data.portrait);
      if (data.status !== 'found' || !portrait) throw new PortraitRequestError('INVALID_PORTRAIT_RESPONSE');
      return portrait;
    } catch (error) {
      const failure = portraitFailure(error);
      const retryable = error instanceof TypeError || failure.status === 429 || failure.status >= 500;
      const delay = Math.max(200, failure.retryAfterMs);
      if (attempt || !retryable || signal.aborted || Date.now() - started + delay >= 12_000) throw error;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, delay);
        function cancel() { clearTimeout(timer); reject(signal.reason); }
        signal.addEventListener('abort', cancel, { once: true });
      });
      signal.throwIfAborted();
    }
  }
}

function loadPortraitMetadata(identity: AuthorPortraitIdentity): Promise<void> {
  const normalized = identityParts(identity);
  const key = authorPortraitKey(identity);
  if (!normalized || !key) return Promise.resolve();
  const entry = entryFor(key, normalized);
  if (entry.state.portrait?.source === 'author' && entry.portraitExpires <= Date.now()) {
    publish(entry, { portrait: null, status: entry.state.error ? 'unavailable' : 'idle',
      ...(entry.state.error && { error: entry.state.error }), ...(entry.expires > Date.now() && { refreshAt: entry.expires }) });
  }
  const hasAffiliationHints = Boolean(
    identity.display_name?.trim()
    && ((identity.last_known_institutions?.some(i => Boolean(i?.ror))) || (identity.affiliations?.some(a => Boolean(a?.institution?.ror)))),
  );
  const canUpgradeMiss = hasAffiliationHints && !entry.hasAffiliationHints && entry.state.status === 'missing';
  if (entry.pending) {
    if (hasAffiliationHints && !entry.pendingWithHints && !entry.hasAffiliationHints) {
      return entry.pending.then(() => (entry.state.status === 'missing' ? loadPortraitMetadata(identity) : undefined));
    }
    return entry.pending;
  }
  if (entry.expires > Date.now() && !canUpgradeMiss) return Promise.resolve();
  entry.pendingWithHints = hasAffiliationHints;
  const controller = new AbortController();
  entry.controller = controller;
  publish(entry, { portrait: entry.state.portrait, status: 'loading' });
  const current = () => entry.controller === controller && !controller.signal.aborted;
  entry.candidates = [];
  const wiki = loadEntityWikiInfo({
    entity: {
      id: normalized.id,
      display_name: identity.display_name,
      orcid: normalized.orcid,
      ids: { wikidata: normalized.qid },
      last_known_institutions: identity.last_known_institutions,
      affiliations: identity.affiliations,
    },
    signal: controller.signal,
  }).then(info => {
    if (!info?.thumbnail || !info.imageSourceUrl || (!info.imageLicenseUrl && !info.imagePublicDomain)) return null;
    return parseAuthorPortrait({
      imageUrl: info.thumbnail, source: 'commons', sourceUrl: info.imageSourceUrl,
      credit: info.imageCredit || '',
      licenseUrl: info.imageLicenseUrl ?? null,
      usageBasis: info.imageLicenseUrl ? 'explicit-license' : 'public-domain',
      checkedAt: new Date().toISOString(), width: null, height: null, identityEvidence: 'wikidata',
    });
  });
  const external = externalPortrait(normalized, controller.signal).then(portrait => {
    if (current()) entry.portraitExpires = portrait?.source === 'author' ? Date.now() + 60_000 : 0;
    return portrait;
  }).catch((error: unknown) => {
    const failure = portraitFailure(error);
    if (current() && failure.code === 'AUTHOR_PORTRAIT_IDENTITY_MISMATCH') {
      entry.candidates = [];
      publish(entry, { portrait: null, status: 'unavailable', error: failure });
    }
    throw error;
  });
  const request = Promise.allSettled([wiki, external]).then(results => {
    if (!current()) return;
    const failures = results.flatMap(result => result.status === 'rejected' ? [portraitFailure(result.reason)] : []);
    const mismatch = failures.find(failure => failure.code === 'AUTHOR_PORTRAIT_IDENTITY_MISMATCH');
    const error = failures.sort((a, b) => b.retryAfterMs - a.retryAfterMs)[0];
    entry.candidates = mismatch ? [] : results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
    const previous = entry.state.portrait;
    const reusable = previous && (previous.source !== 'author' || entry.portraitExpires > Date.now())
      && portraitImageStatus(previous.imageUrl) !== 'failed' ? previous : null;
    const portrait = mismatch ? null : availablePortrait(entry) ?? (error ? reusable : null);
    const status = portrait ? 'ready' : error ? 'unavailable' : 'missing';
    entry.expires = error ? Date.now() + Math.max(30_000, error.retryAfterMs)
      : portrait?.source === 'author' ? entry.portraitExpires : Date.now() + 300_000;
    const refreshAt = portrait?.source === 'author' ? entry.portraitExpires
      : error ? Math.max(entry.expires, Date.now() + 300_000) : entry.expires;
    if (hasAffiliationHints) entry.hasAffiliationHints = true;
    publish(entry, { portrait, status, refreshAt, ...(error && { error }) });
  }).finally(() => {
    if (entry.controller === controller) {
      entry.pending = undefined;
      entry.pendingWithHints = false;
    }
  });
  entry.pending = request;
  return request;
}

function decodePortraitImage(url: string, pixels: number): Promise<boolean> {
  const status = portraitImageStatus(url, true);
  if (status) return Promise.resolve(status === 'ready');
  const pending = pendingImages.get(url);
  if (pending) return pending;
  const request = new Promise<boolean>(resolve => {
    const image = new Image();
    let settled = false;
    const timeout = setTimeout(() => finish(false), 10_000);
    function finish(ready: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      image.onload = null;
      image.onerror = null;
      if (!ready) image.src = '';
      resolve(ready && image.naturalWidth > 0 && image.naturalHeight > 0);
    }
    image.width = Math.ceil(pixels);
    image.height = Math.ceil(pixels);
    image.decoding = 'async';
    image.fetchPriority = 'low';
    image.referrerPolicy = 'no-referrer';
    image.onload = () => { void image.decode().then(() => finish(true), () => finish(false)); };
    image.onerror = () => finish(false);
    image.src = url;
  }).finally(() => { pendingImages.delete(url); });
  pendingImages.set(url, request);
  return request;
}

async function preparePortraitImage(key: string, pixels: number) {
  const entry = entries.get(key);
  if (!entry || entry.state.status !== 'ready') return;
  const controller = entry.controller;
  let portrait = portraitSnapshot(key).portrait;
  while (portrait) {
    const ready = await decodePortraitImage(portrait.imageUrl, pixels);
    if (entry.controller !== controller || controller?.signal.aborted) return;
    recordPortraitImage(portrait.imageUrl, ready ? 'ready' : 'failed', ready);
    if (ready) return;
    portrait = portraitSnapshot(key).portrait;
  }
}

/** Reader callers decode the selected source; other consumers keep the metadata-only contract. */
export function loadAuthorPortrait(identity: AuthorPortraitIdentity, { pixels, cachedOnly = false }: { pixels?: number; cachedOnly?: boolean } = {}): Promise<void> {
  const key = authorPortraitKey(identity);
  const metadata = cachedOnly ? entries.get(key)?.pending ?? Promise.resolve() : loadPortraitMetadata(identity);
  return pixels === undefined ? metadata : metadata.then(() => preparePortraitImage(key, pixels));
}

/** Idle cards only decode known portraits; opening also joins the author profile lookup. */
export async function warmAuthorPortraits(paper: Partial<Paper>, { cachedOnly = false }: { cachedOnly?: boolean } = {}) {
  const authors = (paper.authors ?? []).map(author => typeof author === 'string' ? { name: author } : author).filter(author => author.name);
  await Promise.allSettled(authors.slice(0, AUTHOR_PORTRAIT_LIMIT).map(async author => {
    const id = openAlexAuthorId(author);
    if (!id && !author.orcid) return;
    const profile = id ? peekEntity('author', id) ?? (!cachedOnly ? await getEntityById('author', id).catch(() => null) : null) : null;
    // Read from the cache again: a profile served stale is one the byline will not have at its first render either.
    if (id && !cachedOnly && !peekEntity('author', id)) {
      unprofiled.add(id);
      const oldest = unprofiled.values().next().value;
      if (unprofiled.size > 200 && oldest !== undefined) unprofiled.delete(oldest);
    }
    const orcid = author.orcid || (profile && 'orcid' in profile ? profile.orcid : undefined);
    const displayName = (profile && 'display_name' in profile ? profile.display_name : undefined) || author.name;
    const lastKnownInstitutions = profile && 'last_known_institutions' in profile ? profile.last_known_institutions : undefined;
    const affiliations = profile && 'affiliations' in profile ? profile.affiliations : undefined;
    await loadAuthorPortrait({
      id, orcid, display_name: displayName, ids: profile?.ids,
      last_known_institutions: lastKnownInstitutions, affiliations,
    }, {
      pixels: AUTHOR_PORTRAIT_PIXELS * (globalThis.devicePixelRatio || 1), cachedOnly,
    });
  }));
}

/**
 * Whether the byline can show its portraits at once: each has been answered in this session and is
 * decoded, or known to be missing. An answer past its lifetime still counts. It is asked again
 * behind the text, with the portrait it gave left in place.
 */
export function authorPortraitsPrepared(paper: Partial<Paper>) {
  const authors = (paper.authors ?? []).map(author => typeof author === 'string' ? { name: author } : author).filter(author => author.name);
  return authors.slice(0, AUTHOR_PORTRAIT_LIMIT).every(author => {
    const id = openAlexAuthorId(author);
    if (!id && !author.orcid) return true;
    const profile = id ? peekEntity('author', id) : null;
    // Without a profile the byline opens with initials whatever its portrait.
    if (id && !profile) return unprofiled.has(id);
    const key = authorPortraitKey({ id, orcid: author.orcid || (profile && 'orcid' in profile ? profile.orcid : undefined), ids: profile?.ids });
    if (!key) return true;
    const entry = entries.get(key);
    if (!entry?.expires) return false;
    // An upload is withdrawn at the end of its minute until the author's permission is read again.
    if (entry.portraitExpires > 0 && entry.portraitExpires <= Date.now() && (entry.pending || entry.state.portrait?.source === 'author')) return false;
    const portrait = portraitSnapshot(key).portrait;
    return !portrait || portraitImageStatus(portrait.imageUrl, true) !== undefined;
  });
}

export function invalidateAuthorPortrait(identity: AuthorPortraitIdentity) {
  const target = identityParts(identity);
  if (!target) return;
  for (const entry of entries.values()) {
    const matches = (target.id && entry.identity.id === target.id) || (target.orcid && entry.identity.orcid === target.orcid);
    const conflicts = (target.id && entry.identity.id && target.id !== entry.identity.id)
      || (target.orcid && entry.identity.orcid && target.orcid !== entry.identity.orcid)
      || (target.qid && entry.identity.qid && target.qid !== entry.identity.qid);
    if (!matches || conflicts) continue;
    entry.controller?.abort();
    entry.controller = undefined;
    entry.pending = undefined;
    entry.pendingWithHints = false;
    entry.hasAffiliationHints = false;
    entry.expires = 0;
    entry.portraitExpires = 0;
    entry.candidates = [];
    publish(entry, empty);
    if (entry.listeners.size) void loadAuthorPortrait({ id: entry.identity.id, orcid: entry.identity.orcid, ids: { wikidata: entry.identity.qid } });
  }
}

export function portraitImageStatus(url: string, requireDecode = false) {
  const image = images.get(url);
  if (image && image.expires > Date.now()) return requireDecode && image.status === 'ready' && !image.decoded ? undefined : image.status;
  images.delete(url);
}

export function recordPortraitImage(url: string, status: 'ready' | 'failed', decoded = false) {
  const previouslyDecoded = portraitImageStatus(url, true) === 'ready';
  // Preparation, the byline and a preview can all finish the same download.
  if (status === 'ready' && previouslyDecoded) return;
  images.delete(url);
  images.set(url, { status, decoded: status === 'ready' && decoded,
    expires: Date.now() + (status === 'ready' ? 86_400_000 : 30_000) });
  const oldest = images.keys().next().value;
  if (images.size > 200 && oldest !== undefined) images.delete(oldest);
  for (const entry of entries.values()) {
    if (entry.state.portrait?.imageUrl !== url) continue;
    if (status === 'ready') { publish(entry, { ...entry.state }); continue; }
    const portrait = availablePortrait(entry);
    if (!portrait && !entry.state.error) entry.expires = Math.min(entry.expires, Date.now() + 30_000);
    publish(entry, { ...entry.state, portrait, status: portrait ? 'ready' : 'unavailable',
      ...(!portrait && { refreshAt: entry.expires }) });
  }
}
