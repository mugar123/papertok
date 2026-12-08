import { parseHTML } from 'linkedom/worker';
import { isValidOrcidId } from '../src/utils/orcid-id.ts';
import { readBoundedBytes } from './bounded-body.ts';
import { callerSubject } from './caller-quota.ts';
import type { WorkerEnv } from './env.ts';
import { captureWorkerException } from './error-tracking.ts';
import { allowedOrigins, corsHeaders, json } from './http.ts';
import { cacheResponse, fetchWithDeadline } from './provider-runtime.ts';
import { reserveRequestQuota } from './request-quota-ledger.ts';
import { readPortraitDimensions } from './author-portrait-image.ts';
import { AuthorPortraitIdentityError, normalizePortraitIdentity, resolvePortraitOrcid } from './author-portrait-identity.ts';
import { authorPortraitUploadsConfigured, readUploadedAuthorPortrait } from './author-portrait-upload.ts';

type RecordValue = Record<string, unknown>;
type PortraitReason = 'no-orcid' | 'no-declared-profile' | 'identity-unverified' | 'image-unverified' | 'permission-unknown' | 'default-avatar' | 'avatar-unconfirmed' | 'source-not-allowed' | 'provider-unavailable';
export interface AuthorPortrait {
  imageUrl: string;
  source: 'author' | 'institutional' | 'personal' | 'github';
  sourceUrl: string;
  credit: string;
  licenseUrl?: string;
  usageBasis: 'author-permission' | 'explicit-license';
  checkedAt: string;
  width: number;
  height: number;
  identityEvidence: 'authenticated-orcid' | 'orcid' | 'declared-profile';
}
interface PortraitAnswer {
  portrait: AuthorPortrait | null;
  status: 'found' | 'not-found' | 'not-configured' | 'unavailable';
  reason?: PortraitReason;
}
interface Identity {
  orcid: string;
  name: string;
  urls: URL[];
  sections: Map<'employments' | 'educations' | 'works', Promise<Set<string>>>;
}
interface Configuration { mode: 'public-noncommercial' | 'member'; host: string; token?: string; hosts: Set<string> }
interface Operation { signal: AbortSignal; calls: number; config: Configuration }
interface GithubAccount { profile: string; avatar: string; defaultAvatar: boolean; blog: URL | null }

class PortraitError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfter?: string;
  constructor(code: string, status: number, retryAfter?: string) { super(code); this.code = code; this.status = status; this.retryAfter = retryAfter; }
}

function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]; }
function text(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }
function normalizedName(value: unknown) { return text(value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' '); }
function publicField(value: unknown) { const field = record(value); return field.visibility === 'public' ? field : {}; }

function httpsUrl(value: unknown, base?: string): URL | null {
  const raw = text(value);
  if (!raw || raw.length > 2048) return null;
  try {
    const url = new URL(raw, base);
    const host = url.hostname;
    if (url.protocol !== 'https:' || url.username || url.password || url.port || host.endsWith('.')
      || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || !host.includes('.')
      || /^[\d.]+$/.test(host) || /(?:^|\.)(?:localhost|local|internal|test|invalid|example|home|lan)$/.test(host)) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}

function configuration(env: WorkerEnv): Configuration | null {
  const mode = env.AUTHOR_PORTRAIT_ORCID_MODE;
  if (mode !== 'public-noncommercial' && mode !== 'member') return null;
  if (mode === 'member' && !env.AUTHOR_PORTRAIT_ORCID_TOKEN) return null;
  const hosts = new Set(String(env.AUTHOR_PORTRAIT_ALLOWED_HOSTS || '').split(',').map(host => host.trim().toLowerCase())
    .filter(host => httpsUrl(`https://${host}`)?.hostname === host).slice(0, 20));
  return { mode, hosts, host: mode === 'member' ? 'api.orcid.org' : 'pub.orcid.org', ...(mode === 'member' ? { token: env.AUTHOR_PORTRAIT_ORCID_TOKEN } : {}) };
}

function orcidId(value: unknown) {
  const raw = text(value).replace(/^https:\/\/orcid\.org\//, '');
  return isValidOrcidId(raw) ? raw : '';
}

function requestIdentity(url: URL) {
  if ([...url.searchParams.keys()].some(key => key !== 'authorId' && key !== 'orcid')
    || url.searchParams.getAll('authorId').length > 1 || url.searchParams.getAll('orcid').length > 1) return null;
  return normalizePortraitIdentity({ authorId: url.searchParams.get('authorId') || '', orcid: url.searchParams.get('orcid') || '' });
}

async function fetchBounded(url: URL, operation: Operation, kind: 'orcid' | 'github' | 'page' | 'image') {
  const expectedHost = url.hostname;
  for (let redirects = 0; redirects <= 2; redirects++) {
    operation.signal.throwIfAborted();
    if (++operation.calls > 12) throw new PortraitError('AUTHOR_PORTRAIT_UPSTREAM_LIMIT', 502);
    const response = await fetchWithDeadline(url, {
      redirect: 'manual', signal: operation.signal,
      headers: {
        accept: kind === 'page' ? 'text/html' : kind === 'image' ? 'image/png,image/jpeg,image/webp' : 'application/json',
        'user-agent': 'PaperTok/1.0 (https://papertok.app; mailto:app@papertok.io)',
        ...(kind === 'orcid' && operation.config.token ? { authorization: `Bearer ${operation.config.token}` } : {}),
      },
    }, 4000);
    if (response.status >= 300 && response.status < 400) {
      const location = httpsUrl(response.headers.get('location'), url.href);
      await response.body?.cancel();
      if (!location || location.hostname !== expectedHost || redirects === 2) throw new PortraitError('AUTHOR_PORTRAIT_UNSAFE_REDIRECT', 502);
      url = location;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      const retryAfter = response.headers.get('retry-after') || undefined;
      throw new PortraitError(response.status === 401 || response.status === 403 ? 'AUTHOR_PORTRAIT_SOURCE_REFUSED' : 'AUTHOR_PORTRAIT_UPSTREAM_UNAVAILABLE', response.status === 429 ? 429 : 502, retryAfter);
    }
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if ((kind === 'page' && type !== 'text/html') || (kind === 'image' && !['image/png', 'image/jpeg', 'image/webp'].includes(type))
      || ((kind === 'orcid' || kind === 'github') && type !== 'application/json' && !type.endsWith('+json'))) {
      await response.body?.cancel();
      throw new PortraitError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502);
    }
    const bytes = await readBoundedBytes(response, kind === 'image' ? 2_000_000 : 512_000);
    if (!bytes) throw new PortraitError('AUTHOR_PORTRAIT_SOURCE_TOO_LARGE', 502);
    return { bytes, url, type };
  }
  return null;
}

function decodeJson(bytes: Uint8Array) {
  try { return record(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))); }
  catch { throw new PortraitError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502); }
}

function ror(value: unknown) { return text(value).replace(/^https:\/\/ror\.org\//, '').toLowerCase(); }
function doi(value: unknown) { return text(value).replace(/^https:\/\/(?:dx\.)?doi\.org\//, '').toLowerCase(); }

function readIdentity(data: RecordValue, expected: string): Identity {
  if (data.path !== `/${expected}/person`) throw new PortraitError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502);
  const name = publicField(data.name);
  const urls = list(record(data['researcher-urls'])['researcher-url']).slice(0, 20)
    .map(item => httpsUrl(record(publicField(item).url).value)).filter((url): url is URL => Boolean(url));
  return { orcid: expected, name: [text(record(name['given-names']).value), text(record(name['family-name']).value)].filter(Boolean).join(' '), urls, sections: new Map() };
}

function identitySection(identity: Identity, section: 'employments' | 'educations' | 'works', operation: Operation): Promise<Set<string>> {
  const cached = identity.sections.get(section);
  if (cached) return cached;
  const pending = (async () => {
    const response = await fetchBounded(new URL(`https://${operation.config.host}/v3.0/${identity.orcid}/${section}`), operation, 'orcid');
    if (!response) return new Set<string>();
    const data = decodeJson(response.bytes);
    if (data.path !== `/${identity.orcid}/${section}`) throw new PortraitError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502);
    const identifiers = new Set<string>();
    if (section === 'works') {
      for (const group of list(data.group).slice(0, 100)) {
        for (const summary of list(record(group)['work-summary']).slice(0, 3)) {
          for (const id of list(record(publicField(summary)['external-ids'])['external-id'])) {
            const entry = record(id);
            if (entry['external-id-type'] === 'doi' && entry['external-id-relationship'] === 'self') identifiers.add(doi(entry['external-id-value']));
          }
        }
      }
    } else {
      for (const group of list(data['affiliation-group']).slice(0, 30)) {
        for (const summary of list(record(group).summaries).slice(0, 10)) {
          const entry = publicField(record(summary)[section === 'employments' ? 'employment-summary' : 'education-summary']);
          const organization = record(record(entry.organization)['disambiguated-organization']);
          if (organization['disambiguation-source'] === 'ROR') identifiers.add(ror(organization['disambiguated-organization-identifier']));
        }
      }
    }
    identifiers.delete('');
    return identifiers;
  })();
  identity.sections.set(section, pending);
  return pending;
}

function schemaNodes(html: string) {
  const document = parseHTML(html).document;
  const nodes: RecordValue[] = [];
  for (const script of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0, 12)) {
    try {
      const parsed: unknown = JSON.parse(script.textContent || '');
      for (const item of list(parsed)) {
        nodes.push(record(item));
        nodes.push(...list(record(item)['@graph']).slice(0, 100).map(record));
      }
    } catch { /* An unrelated malformed JSON-LD script supplies no identity evidence. */ }
  }
  return nodes.slice(0, 200);
}

function schemaType(value: RecordValue, expected: string) { return list(value['@type']).some(type => type === expected || type === `https://schema.org/${expected}`); }
function values(value: unknown): string[] {
  return list(value).flatMap(item => typeof item === 'string' ? [item] : [text(record(item)['@id']), text(record(item).value), text(record(item).url)]).filter(Boolean);
}

async function matchingAffiliation(affiliations: unknown[], identity: Identity, operation: Operation) {
  const identifiers = affiliations.flatMap(value => {
    const organization = record(value);
    return [...values(organization['@id']), ...values(organization.sameAs), ...values(organization.identifier)].map(ror).filter(Boolean);
  });
  if (!identifiers.length) return false;
  for (const section of ['employments', 'educations'] as const) {
    const rors = await identitySection(identity, section, operation);
    if (identifiers.some(id => rors.has(id))) return true;
  }
  return false;
}

async function identityEvidence(person: RecordValue, identity: Identity, page: URL, account: GithubAccount | null, operation: Operation): Promise<AuthorPortrait['identityEvidence'] | null> {
  const ids = [...values(person['@id']), ...values(person.sameAs), ...values(person.identifier)];
  if (ids.some(id => orcidId(id) === identity.orcid)) return 'orcid';
  if (!identity.name || normalizedName(person.name) !== normalizedName(identity.name)) return null;
  const linked = values(person.url).some(value => httpsUrl(value, page.href)?.href === page.href)
    || (account && values(person.sameAs).some(value => httpsUrl(value)?.href === account.profile));
  if (!linked) return null;
  if (await matchingAffiliation(list(person.affiliation), identity, operation)) return 'declared-profile';
  const publications = new Set(list(person.subjectOf).flatMap(work => [...values(record(work).identifier), ...values(record(work).url)]).map(doi).filter(Boolean));
  if (publications.size < 2) return null;
  const dois = await identitySection(identity, 'works', operation);
  return [...publications].filter(id => dois.has(id)).length >= 2 ? 'declared-profile' : null;
}

function licenseUrl(value: unknown) {
  const url = httpsUrl(typeof value === 'string' ? value : record(value).url);
  if (!url || url.hostname !== 'creativecommons.org' || url.search) return null;
  return /^\/(?:licenses\/by(?:-sa)?\/(?:2\.0|2\.5|3\.0|4\.0)|publicdomain\/zero\/1\.0)\/$/.test(url.pathname) ? url.href : null;
}

function githubLogin(url: URL) {
  return url.hostname === 'github.com' && /^\/[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/?$/i.test(url.pathname) && !url.search ? url.pathname.replaceAll('/', '') : '';
}

async function githubAccount(url: URL, operation: Operation): Promise<GithubAccount | null> {
  const login = githubLogin(url);
  if (!login) return null;
  const response = await fetchBounded(new URL(`https://api.github.com/users/${login}`), operation, 'github');
  if (!response) return null;
  const data = decodeJson(response.bytes);
  const profile = httpsUrl(data.html_url);
  const avatar = httpsUrl(data.avatar_url);
  if (data.type !== 'User' || !profile || githubLogin(profile).toLowerCase() !== login.toLowerCase() || !avatar
    || !['avatars.githubusercontent.com', 'github.com'].includes(avatar.hostname)) return null;
  return { profile: profile.href.replace(/\/$/, ''), avatar: avatar.href, defaultAvatar: /\/(?:identicons|default)(?:\/|\.)/i.test(avatar.pathname), blog: httpsUrl(data.blog) };
}

async function inspectProfile(page: URL, identity: Identity, account: GithubAccount | null, operation: Operation): Promise<PortraitAnswer> {
  const response = await fetchBounded(page, operation, 'page');
  if (!response) return { portrait: null, status: 'not-found', reason: 'no-declared-profile' };
  const nodes = schemaNodes(new TextDecoder().decode(response.bytes));
  let reason: PortraitReason = 'identity-unverified';
  for (const person of nodes.filter(node => schemaType(node, 'Person')).slice(0, 6)) {
    const evidence = await identityEvidence(person, identity, response.url, account, operation);
    if (!evidence) continue;
    reason = 'image-unverified';
    for (const entry of list(person.image).slice(0, 2)) {
      const raw = record(entry);
      const imageId = typeof entry === 'string' ? entry : text(raw['@id']);
      const image = (imageId && nodes.find(node => schemaType(node, 'ImageObject') && node['@id'] === imageId)) || raw;
      if (!schemaType(image, 'ImageObject')) continue;
      const url = httpsUrl(image.contentUrl || image.url, response.url.href);
      if (!url) continue;
      const isGithub = account?.avatar === url.href;
      if (!operation.config.hosts.has(url.hostname) && !isGithub) { reason = 'source-not-allowed'; continue; }
      if (isGithub && account?.defaultAvatar) { reason = 'default-avatar'; continue; }
      const caption = [image.description, image.caption, image.name].map(text).join(' ');
      const name = normalizedName(person.name);
      if (!name || !normalizedName(caption).includes(name) || !/\b(?:portrait|headshot|photograph|photo of)\b/i.test(caption)) continue;
      const license = licenseUrl(image.license);
      const credit = text(image.creditText) || text(record(image.creator).name);
      if (!license || !credit || credit.length > 300) { reason = 'permission-unknown'; continue; }
      const downloaded = await fetchBounded(url, operation, 'image');
      if (!downloaded) continue;
      const size = readPortraitDimensions(downloaded.bytes);
      if (!size || size.contentType !== downloaded.type) continue;
      const institutional = !isGithub && await matchingAffiliation(list(person.affiliation).filter(value =>
        values(record(value).url).some(value => httpsUrl(value)?.hostname === response.url.hostname)), identity, operation);
      return { status: 'found', portrait: {
        imageUrl: downloaded.url.href, source: isGithub ? 'github' : institutional ? 'institutional' : 'personal',
        sourceUrl: response.url.href, credit, licenseUrl: license, usageBasis: 'explicit-license', checkedAt: new Date().toISOString(),
        width: size.width, height: size.height, identityEvidence: evidence,
      } };
    }
  }
  return { portrait: null, status: 'not-found', reason };
}

async function resolvePortrait(orcid: string, config: Configuration, signal: AbortSignal): Promise<PortraitAnswer> {
  const operation: Operation = { signal, calls: 0, config };
  const response = await fetchBounded(new URL(`https://${config.host}/v3.0/${orcid}/person`), operation, 'orcid');
  if (!response) return { portrait: null, status: 'not-found', reason: 'no-declared-profile' };
  const identity = readIdentity(decodeJson(response.bytes), orcid);
  let failure = false;
  let rateLimit: PortraitError | undefined;
  let account: GithubAccount | null = null;
  const github = identity.urls.find(url => githubLogin(url));
  if (github) {
    try { account = await githubAccount(github, operation); } catch (error) {
      if (error instanceof PortraitError && error.status === 429) rateLimit = error;
      failure = true;
    }
  }
  const declared = [...identity.urls, ...(account?.blog ? [account.blog] : [])];
  const profiles = [...new Map(declared.filter(url => config.hosts.has(url.hostname) && !githubLogin(url)).map(url => [url.href, url])).values()].slice(0, 3);
  let answer: PortraitAnswer = { portrait: null, status: 'not-found', reason: account ? account.defaultAvatar ? 'default-avatar' : 'avatar-unconfirmed' : identity.urls.length ? 'source-not-allowed' : 'no-declared-profile' };
  for (const page of profiles) {
    try {
      const candidate = await inspectProfile(page, identity, account, operation);
      if (candidate.portrait) return candidate;
      answer = candidate;
    } catch (error) {
      if (error instanceof PortraitError && error.status === 429) throw error;
      failure = true;
    }
    if (signal.aborted) break;
  }
  if (rateLimit) throw rateLimit;
  return failure ? { portrait: null, status: 'unavailable', reason: 'provider-unavailable' } : answer;
}

/** Public metadata only. External discovery is inactive until its access mode is configured. */
export async function handleAuthorPortrait(request: Request, env: WorkerEnv, options: { timeoutMs?: number } = {}) {
  const origin = request.headers.get('origin') || '';
  const headers = { ...corsHeaders(origin, env), 'cache-control': 'no-store' };
  if (origin && !allowedOrigins(env).has(origin)) return json({ code: 'ORIGIN_NOT_ALLOWED' }, 403, headers);
  if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED' }, 405, { ...headers, allow: 'GET' });
  const input = requestIdentity(new URL(request.url));
  if (!input) return json({ code: 'INVALID_AUTHOR_PORTRAIT_REQUEST' }, 400, headers);
  const config = configuration(env);
  const uploads = authorPortraitUploadsConfigured(env);
  if (!config && !uploads) return json({ portrait: null, status: 'not-configured' }, 200, headers);
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(options.timeoutMs ?? 12000)]);
    const orcid = await resolvePortraitOrcid(request, env, input, signal);
    if (!orcid) return json({ portrait: null, status: 'not-found', reason: 'no-orcid' }, 200, headers);
    if (uploads) {
      // The edge keeps the answer for a minute, so only a miss spends the read
      // allowance and reads Firestore. A refusal or a failed read is thrown,
      // and not stored.
      let readFailed = false;
      const readUploaded = async () => {
        const now = Date.now();
        const minute = new Date(now).toISOString().slice(0, 16);
        const subject = await callerSubject(request, env, `author-portrait-read:${minute}`);
        if (!subject) throw new PortraitError('PROVIDER_QUOTA_NOT_CONFIGURED', 503);
        const quota = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
          periodKey: `author-portrait-read:${minute}`, subject, subjectLimit: 60, globalLimit: 600,
          expiresAt: (Math.floor(now / 60000) + 2) * 60000,
        });
        if (!quota.accepted) throw new PortraitError(quota.code ? 'PROVIDER_QUOTA_NOT_CONFIGURED' : 'PROVIDER_RATE_LIMITED', quota.code ? 503 : 429, quota.code ? undefined : '60');
        try { return { portrait: await readUploadedAuthorPortrait(orcid, env, { signal }) }; }
        catch (error) { readFailed = true; throw error; }
      };
      let portrait: AuthorPortrait | null = null;
      try {
        const uploaded = await cacheResponse(request, origin, env, 60, readUploaded, { canonicalParams: { orcid, kind: 'uploaded', version: 1 } });
        ({ portrait } = await uploaded.json<{ portrait: AuthorPortrait | null }>());
      } catch (error) {
        // External discovery can still answer when the Firestore read fails. Any
        // other failure, the caller leaving or the deadline ends the request.
        if (!readFailed || !config || signal.aborted) throw error;
        // The answer is a 200, so the failed read is reported here or nowhere.
        captureWorkerException(error);
        console.warn('Uploaded author portrait lookup failed', error instanceof Error ? error.name : typeof error);
      }
      if (portrait) return json({ portrait, status: 'found' }, 200, headers);
    }
    if (!config) return json({ portrait: null, status: 'not-configured' }, 200, headers);
    const response = await cacheResponse<PortraitAnswer>(request, origin, env, answer => answer.status === 'found' ? 86400 : answer.status === 'unavailable' ? 120 : 3600, async () => {
      const now = new Date().toISOString();
      const subject = await callerSubject(request, env, `author-portrait:${now.slice(0, 16)}`);
      if (!subject) throw new PortraitError('PROVIDER_QUOTA_NOT_CONFIGURED', 503);
      const quota = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
        periodKey: `author-portrait:${now.slice(0, 10)}`, subject, subjectLimit: 20, globalLimit: 1000,
        part: { subject: `minute:${now.slice(0, 16)}`, limit: 100 },
        expiresAt: Date.parse(`${now.slice(0, 10)}T00:00:00.000Z`) + 86_460_000,
      });
      if (!quota.accepted) throw new PortraitError(quota.code ? 'PROVIDER_QUOTA_NOT_CONFIGURED' : 'PROVIDER_RATE_LIMITED', quota.code ? 503 : 429, quota.code ? undefined : '60');
      return resolvePortrait(orcid, config, signal);
    }, { canonicalParams: { orcid, version: 2, mode: config.mode, hosts: [...config.hosts].sort().join(',') } });
    if (uploads) {
      const responseHeaders = new Headers(response.headers);
      responseHeaders.set('cache-control', 'no-store');
      return new Response(response.body, { status: response.status, headers: responseHeaders });
    }
    return response;
  } catch (error) {
    if (error instanceof PortraitError || error instanceof AuthorPortraitIdentityError) return json({ code: error.code }, error.status, { ...headers, ...(error.retryAfter ? { 'retry-after': error.retryAfter } : {}) });
    return json({ code: 'AUTHOR_PORTRAIT_UNAVAILABLE' }, 502, headers);
  }
}
