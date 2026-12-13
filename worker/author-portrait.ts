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
  source: 'author' | 'institutional' | 'personal' | 'github' | 'gravatar';
  sourceUrl: string;
  credit: string;
  licenseUrl?: string | null;
  usageBasis: 'author-permission' | 'explicit-license' | 'declared-profile';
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
  names: string[];
  urls: URL[];
  emails: string[];
}
interface Configuration { mode: 'public-noncommercial' | 'member'; host: string; token?: string; hosts: Set<string> }
interface Operation { signal: AbortSignal; calls: number; config: Configuration }
interface GithubAccount { login: string; profile: string; avatar: string; defaultAvatar: boolean; blog: URL | null }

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
function stripMiddleInitials(value: string) { return value.replace(/(?<=\p{L}{2})\s+(?:[A-Za-z]\.\s+)+/gu, ' ').replace(/\s+/g, ' ').trim(); }
function publicField(value: unknown) { const field = record(value); return field.visibility === 'public' ? field : {}; }

const BLOCKED_HOMEPAGE_HOSTS = new Set([
  'twitter.com', 'x.com', 'linkedin.com', 'facebook.com', 'instagram.com', 'bsky.app',
  'threads.net', 'tiktok.com', 'youtube.com', 'youtu.be', 'reddit.com', 'mastodon.social',
  'researchgate.net', 'academia.edu', 'orcid.org', 'ncbi.nlm.nih.gov', 'scopus.com',
  'webofscience.com', 'publons.com', 'clarivate.com', 'arxiv.org', 'doi.org', 'crossref.org',
  'dblp.org', 'semanticscholar.org', 'openreview.net', 'wikipedia.org', 'wikidata.org',
  'mendeley.com', 'figshare.com', 'zenodo.org', 'osf.io', 'medium.com', 'substack.com',
  'frontiersin.org', 'github.com', 'gitlab.com', 'bitbucket.org', 'huggingface.co', 'kaggle.com',
]);

const MULTI_TENANT_SUFFIXES = new Set([
  'github.io', 'gitlab.io', 'netlify.app', 'vercel.app', 'pages.dev', 'blogspot.com',
  'wordpress.com', 'wixsite.com', 'web.app', 'firebaseapp.com', 'herokuapp.com', 'google.com',
  'workers.dev', 'r2.dev', 'appspot.com', 'amazonaws.com', 'cloudfront.net',
  'webflow.io', 'notion.site', 'squarespace.com', 'carrd.co',
]);

const TRUSTED_IMAGE_CDNS = new Set([
  'avatars.githubusercontent.com', 'user-images.githubusercontent.com', 'raw.githubusercontent.com',
  'lh3.googleusercontent.com', 'images.squarespace-cdn.com', 'static.wixstatic.com',
  'cdn.prod.website-files.com', 'res.cloudinary.com',
  'i0.wp.com', 'i1.wp.com', 'i2.wp.com', 'i3.wp.com',
]);

const NON_PORTRAIT_URL_PATTERN = /(?:^|[/._-])(?:favicon|logo|icon|banner|hero|header|cover|og-default|placeholder|default|badge|sprite|wordmark|seal|crest|emblem|share-card|social-card)(?:[/._-]|$)|\.(?:svg|ico)$/i;
const NON_PORTRAIT_TEXT_PATTERN = /\b(?:logo|favicon|icon|banner|wordmark|seal|crest|emblem|placeholder|default avatar)\b/i;

function isBlockedHomepageHost(host: string) {
  if (host.startsWith('scholar.google.')) return true;
  for (const blocked of BLOCKED_HOMEPAGE_HOSTS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function sameSiteDomain(a: string, b: string) {
  if (a === b) return true;
  const partsA = a.split('.');
  const partsB = b.split('.');
  if (partsA.length < 2 || partsB.length < 2) return false;
  const suffixA = partsA.slice(-2).join('.');
  const suffixB = partsB.slice(-2).join('.');
  if (suffixA !== suffixB || MULTI_TENANT_SUFFIXES.has(suffixA)) return false;
  if (a.endsWith(`.${b}`) || b.endsWith(`.${a}`)) return true;
  const twoLabelPublicSuffix = /^(?:ac|edu|gov|gob|gouv|go|lg|org|or|co|com|net|ne)\.[a-z]{2}$/.test(suffixA);
  return !twoLabelPublicSuffix || (partsA.length >= 3 && partsB.length >= 3 && partsA.slice(-3).join('.') === partsB.slice(-3).join('.'));
}

function isAllowedPortraitImageHost(imageHost: string, pageHost: string, allowedHosts: Set<string>, account: GithubAccount | null) {
  return sameSiteDomain(imageHost, pageHost)
    || allowedHosts.has(imageHost)
    || TRUSTED_IMAGE_CDNS.has(imageHost)
    || Boolean(account && new URL(account.avatar).hostname === imageHost);
}

function isAcademicHost(host: string) {
  return /(?:^|\.)(?:edu|ac\.[a-z]{2}|edu\.[a-z]{2}|uni-[a-z0-9-]+\.de|ethz\.ch|epfl\.ch|mpg\.de|inria\.fr|cnrs\.fr|cern\.ch|nih\.gov|nasa\.gov)$/.test(host);
}

function isGithubIdenticonBytes(url: URL, size: { width: number; height: number; contentType: string }, bytes: Uint8Array) {
  return url.hostname === 'avatars.githubusercontent.com' && size.width === 420 && size.height === 420
    && size.contentType === 'image/png' && bytes.length < 6000;
}

function isNonPortraitImageUrl(url: URL) {
  return NON_PORTRAIT_URL_PATTERN.test(url.pathname);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsPersonName(haystack: string, target: string) {
  const normalizedHaystack = normalizedName(haystack);
  const normalizedTarget = normalizedName(target);
  if (!normalizedHaystack || !normalizedTarget || normalizedTarget.split(' ').length < 2) return false;
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(normalizedTarget)}(?:$|[^\\p{L}\\p{N}])`, 'u').test(normalizedHaystack);
}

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
      const retryAfter = kind === 'orcid' || kind === 'github' ? response.headers.get('retry-after') || undefined : undefined;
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

function readIdentity(data: RecordValue, expected: string): Identity {
  if (data.path !== `/${expected}/person`) throw new PortraitError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502);
  const nameField = publicField(data.name);
  const fullName = [text(record(nameField['given-names']).value), text(record(nameField['family-name']).value)].filter(Boolean).join(' ');
  const creditName = text(record(nameField['credit-name']).value);
  const name = fullName || creditName;
  const names = [...new Set([fullName, creditName].flatMap(value => value ? [normalizedName(value), normalizedName(stripMiddleInitials(value))] : []).filter(value => value.split(' ').length >= 2))];
  const urls = list(record(data['researcher-urls'])['researcher-url']).slice(0, 20)
    .map(item => httpsUrl(record(publicField(item).url).value)).filter((url): url is URL => Boolean(url));
  const emails = [...new Set(list(record(data.emails).email).slice(0, 10)
    .map(item => {
      const entry = publicField(item);
      if (entry.verified !== true) return '';
      const raw = text(entry.email).toLowerCase();
      return raw.length > 3 && raw.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : '';
    })
    .filter(Boolean))].slice(0, 2);
  return { orcid: expected, name, names, urls, emails };
}

/** The ROR ids of the record's public employments or educations. */
async function affiliationRors(orcid: string, section: 'employments' | 'educations', operation: Operation) {
  const response = await fetchBounded(new URL(`https://${operation.config.host}/v3.0/${orcid}/${section}`), operation, 'orcid');
  const identifiers = new Set<string>();
  if (!response) return identifiers;
  const data = decodeJson(response.bytes);
  if (data.path !== `/${orcid}/${section}`) throw new PortraitError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502);
  for (const group of list(data['affiliation-group']).slice(0, 30)) {
    for (const summary of list(record(group).summaries).slice(0, 10)) {
      const entry = publicField(record(summary)[section === 'employments' ? 'employment-summary' : 'education-summary']);
      const organization = record(record(entry.organization)['disambiguated-organization']);
      if (organization['disambiguation-source'] === 'ROR') identifiers.add(ror(organization['disambiguated-organization-identifier']));
    }
  }
  identifiers.delete('');
  return identifiers;
}

function parsePageDocument(html: string) {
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
  return { document, nodes: nodes.slice(0, 200) };
}

function schemaType(value: RecordValue, expected: string) { return list(value['@type']).some(type => type === expected || type === `https://schema.org/${expected}`); }
function values(value: unknown): string[] {
  return list(value).flatMap(item => typeof item === 'string' ? [item] : [text(record(item)['@id']), text(record(item).value), text(record(item).url)]).filter(Boolean);
}

async function matchingAffiliation(affiliations: unknown[], orcid: string, operation: Operation) {
  const identifiers = affiliations.flatMap(value => {
    const organization = record(value);
    return [...values(organization['@id']), ...values(organization.sameAs), ...values(organization.identifier)].map(ror).filter(Boolean);
  });
  if (!identifiers.length) return false;
  for (const section of ['employments', 'educations'] as const) {
    const rors = await affiliationRors(orcid, section, operation);
    if (identifiers.some(id => rors.has(id))) return true;
  }
  return false;
}

/**
 * For explicit-license JSON-LD portraits, the page must name the exact ORCID iD.
 */
function namesOrcid(person: RecordValue, orcid: string) {
  return [...values(person['@id']), ...values(person.sameAs), ...values(person.identifier)].some(id => orcidId(id) === orcid);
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
  return { login: githubLogin(profile), profile: profile.href.replace(/\/$/, ''), avatar: avatar.href, defaultAvatar: /\/(?:identicons|default)(?:\/|\.)/i.test(avatar.pathname), blog: httpsUrl(data.blog) };
}

function pageIdentityEvidence(document: ReturnType<typeof parseHTML>['document'], nodes: RecordValue[], identity: Identity): 'orcid' | 'declared-profile' | null {
  const persons = nodes.filter(node => schemaType(node, 'Person')).slice(0, 6);
  let sawOtherOrcid = false;
  for (const person of persons) {
    const ids = [...values(person['@id']), ...values(person.sameAs), ...values(person.identifier)].map(orcidId).filter(Boolean);
    if (ids.includes(identity.orcid)) return 'orcid';
    if (ids.length > 0) sawOtherOrcid = true;
  }
  if (sawOtherOrcid) return null;
  let sawMatchingOrcid = false;
  let sawMatchingMeOrcid = false;
  let sawOtherMeOrcid = false;
  for (const link of [...document.querySelectorAll('a[href], link[href]')].slice(0, 120)) {
    const href = text(link.getAttribute('href'));
    const linkedOrcid = href ? orcidId(href.replace(/\/$/, '')) : '';
    if (!linkedOrcid) continue;
    const rel = text(link.getAttribute('rel')).toLowerCase().split(/\s+/);
    const isMe = rel.includes('me');
    if (linkedOrcid === identity.orcid) {
      sawMatchingOrcid = true;
      if (isMe) sawMatchingMeOrcid = true;
    } else if (isMe) {
      sawOtherMeOrcid = true;
    }
  }
  if (sawOtherMeOrcid && !sawMatchingMeOrcid) return null;
  if (sawMatchingOrcid) return 'orcid';
  if (!identity.names.length) return null;
  const texts = [
    ...persons.map(person => text(person.name)),
    text(document.querySelector('title')?.textContent),
    text(document.querySelector('meta[property="og:title"]')?.getAttribute('content')),
    text(document.querySelector('meta[name="author"]')?.getAttribute('content')),
    ...[...document.querySelectorAll('h1')].slice(0, 3).map(node => text(node.textContent)),
  ].filter(Boolean);
  return texts.some(snippet => identity.names.some(name => containsPersonName(snippet, name))) ? 'declared-profile' : null;
}

function declaredPortraitCandidates(document: ReturnType<typeof parseHTML>['document'], nodes: RecordValue[], pageUrl: URL, identity: Identity): URL[] {
  const seen = new Set<string>();
  const rejected = new Set<string>();
  const candidates: URL[] = [];
  const rejectUrl = (raw: unknown) => {
    const url = httpsUrl(raw, pageUrl.href);
    if (url) rejected.add(url.href);
  };
  const push = (raw: unknown) => {
    const url = httpsUrl(raw, pageUrl.href);
    if (!url || seen.has(url.href) || rejected.has(url.href) || isNonPortraitImageUrl(url)) return;
    seen.add(url.href);
    candidates.push(url);
  };
  for (const person of nodes.filter(node => schemaType(node, 'Person')).slice(0, 6)) {
    const ids = [...values(person['@id']), ...values(person.sameAs), ...values(person.identifier)].map(orcidId).filter(Boolean);
    if (ids.length > 0 && !ids.includes(identity.orcid)) continue;
    const personName = text(person.name);
    const nameMatches = identity.names.length > 0 && Boolean(personName) && identity.names.some(name => containsPersonName(personName, name));
    if (!ids.includes(identity.orcid) && !nameMatches) continue;
    for (const entry of list(person.image).slice(0, 2)) {
      if (typeof entry === 'string') {
        const linked = nodes.find(node => schemaType(node, 'ImageObject') && node['@id'] === entry);
        if (linked) {
          const target = linked.contentUrl || linked.url;
          if (linked.license !== undefined && !licenseUrl(linked.license)) { rejectUrl(target); continue; }
          const caption = [linked.description, linked.caption, linked.name].map(text).join(' ');
          if (caption && NON_PORTRAIT_TEXT_PATTERN.test(caption)) { rejectUrl(target); continue; }
          push(target);
        } else {
          push(entry);
        }
        continue;
      }
      const raw = record(entry);
      const imageId = text(raw['@id']);
      const image = (imageId && nodes.find(node => schemaType(node, 'ImageObject') && node['@id'] === imageId)) || raw;
      const target = image.contentUrl || image.url;
      if (image.license !== undefined && !licenseUrl(image.license)) { rejectUrl(target); continue; }
      const caption = [image.description, image.caption, image.name].map(text).join(' ');
      if (caption && NON_PORTRAIT_TEXT_PATTERN.test(caption)) { rejectUrl(target); continue; }
      push(target);
    }
  }
  const ogAlt = text(document.querySelector('meta[property="og:image:alt"]')?.getAttribute('content'));
  const ogSecure = document.querySelector('meta[property="og:image:secure_url"]')?.getAttribute('content');
  const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute('content');
  if (ogAlt && NON_PORTRAIT_TEXT_PATTERN.test(ogAlt)) {
    rejectUrl(ogSecure);
    rejectUrl(ogImage);
  } else {
    push(ogSecure);
    push(ogImage);
  }
  const twitterAlt = text(document.querySelector('meta[name="twitter:image:alt"]')?.getAttribute('content'));
  if (!twitterAlt || !NON_PORTRAIT_TEXT_PATTERN.test(twitterAlt)) {
    push(document.querySelector('meta[name="twitter:image"]')?.getAttribute('content'));
    push(document.querySelector('meta[name="twitter:image:src"]')?.getAttribute('content'));
  }
  return candidates.slice(0, 2);
}

async function inspectProfile(page: URL, identity: Identity, account: GithubAccount | null, operation: Operation): Promise<{ answer: PortraitAnswer; declared?: AuthorPortrait; failed?: boolean }> {
  const response = await fetchBounded(page, operation, 'page');
  if (!response) return { answer: { portrait: null, status: 'not-found', reason: 'no-declared-profile' } };
  const { document, nodes } = parsePageDocument(new TextDecoder().decode(response.bytes));
  const explicitHostAllowed = operation.config.hosts.has(response.url.hostname);
  let reason: PortraitReason = 'identity-unverified';
  for (const person of nodes.filter(node => schemaType(node, 'Person')).slice(0, 6)) {
    if (!namesOrcid(person, identity.orcid)) continue;
    reason = 'image-unverified';
    for (const entry of list(person.image).slice(0, 2)) {
      const raw = record(entry);
      const imageId = typeof entry === 'string' ? entry : text(raw['@id']);
      const image = (imageId && nodes.find(node => schemaType(node, 'ImageObject') && node['@id'] === imageId)) || raw;
      if (!schemaType(image, 'ImageObject')) continue;
      const url = httpsUrl(image.contentUrl || image.url, response.url.href);
      if (!url) continue;
      const isGithub = account?.avatar === url.href;
      if (!isAllowedPortraitImageHost(url.hostname, response.url.hostname, operation.config.hosts, account)
        || (explicitHostAllowed && !operation.config.hosts.has(url.hostname) && !isGithub)) { reason = 'source-not-allowed'; continue; }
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
        values(record(value).url).some(value => httpsUrl(value)?.hostname === response.url.hostname)), identity.orcid, operation);
      return { answer: { status: 'found', portrait: {
        imageUrl: downloaded.url.href, source: isGithub ? 'github' : institutional ? 'institutional' : 'personal',
        sourceUrl: response.url.href, credit, licenseUrl: license, usageBasis: 'explicit-license', checkedAt: new Date().toISOString(),
        width: size.width, height: size.height, identityEvidence: 'orcid',
      } } };
    }
  }

  // Declared-profile fallback: the author's public ORCID record explicitly linked
  // this homepage, and the page confirms the author's ORCID or full name.
  let declared: AuthorPortrait | undefined;
  let imageFailure = false;
  const pageEvidence = pageIdentityEvidence(document, nodes, identity);
  if (pageEvidence) {
    if (reason === 'identity-unverified') reason = 'image-unverified';
    const candidates = declaredPortraitCandidates(document, nodes, response.url, identity);
    for (const url of candidates) {
      if (!isAllowedPortraitImageHost(url.hostname, response.url.hostname, operation.config.hosts, account)) continue;
      const isGithub = account?.avatar === url.href;
      if (isGithub && account?.defaultAvatar) { reason = 'default-avatar'; continue; }
      try {
        const downloaded = await fetchBounded(url, operation, 'image');
        if (!downloaded) continue;
        const size = readPortraitDimensions(downloaded.bytes);
        if (!size || size.contentType !== downloaded.type || size.width < 64 || size.height < 64) continue;
        if (isGithubIdenticonBytes(downloaded.url, size, downloaded.bytes)) { reason = 'default-avatar'; continue; }
        const ratio = size.width / size.height;
        if (ratio < 0.5 || ratio > 1.8) continue;
        const institutional = !isGithub && isAcademicHost(response.url.hostname);
        const rawCredit = identity.name ? `${identity.name} · ${response.url.hostname}` : response.url.hostname;
        declared = {
          imageUrl: downloaded.url.href,
          source: isGithub ? 'github' : institutional ? 'institutional' : 'personal',
          sourceUrl: response.url.href,
          credit: rawCredit.slice(0, 300),
          licenseUrl: null,
          usageBasis: 'declared-profile',
          checkedAt: new Date().toISOString(),
          width: size.width,
          height: size.height,
          identityEvidence: pageEvidence,
        };
        break;
      } catch (error) {
        if (operation.signal.aborted) throw error;
        if (error instanceof PortraitError && error.status === 429) throw error;
        imageFailure = true;
      }
    }
  }
  return { answer: { portrait: null, status: 'not-found', reason }, ...(declared ? { declared } : {}), ...(imageFailure && !declared ? { failed: true } : {}) };
}

async function githubAvatarPortrait(account: GithubAccount, operation: Operation): Promise<PortraitAnswer> {
  if (account.defaultAvatar) return { portrait: null, status: 'not-found', reason: 'default-avatar' };
  const avatarUrl = httpsUrl(account.avatar);
  if (!avatarUrl || !['avatars.githubusercontent.com', 'github.com'].includes(avatarUrl.hostname)) {
    return { portrait: null, status: 'not-found', reason: 'avatar-unconfirmed' };
  }
  const downloaded = await fetchBounded(avatarUrl, operation, 'image');
  if (!downloaded) return { portrait: null, status: 'not-found', reason: 'avatar-unconfirmed' };
  const size = readPortraitDimensions(downloaded.bytes);
  if (!size || size.contentType !== downloaded.type || size.width < 64 || size.height < 64) {
    return { portrait: null, status: 'not-found', reason: 'image-unverified' };
  }
  if (isGithubIdenticonBytes(downloaded.url, size, downloaded.bytes)) {
    return { portrait: null, status: 'not-found', reason: 'default-avatar' };
  }
  return {
    status: 'found',
    portrait: {
      imageUrl: downloaded.url.href,
      source: 'github',
      sourceUrl: account.profile,
      credit: `@${account.login} on GitHub`,
      licenseUrl: null,
      usageBasis: 'declared-profile',
      checkedAt: new Date().toISOString(),
      width: size.width,
      height: size.height,
      identityEvidence: 'orcid',
    },
  };
}

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function gravatarPortrait(identity: Identity, operation: Operation): Promise<AuthorPortrait | null> {
  for (const email of identity.emails) {
    if (operation.signal.aborted) break;
    const hash = await sha256Hex(email);
    const url = new URL(`https://gravatar.com/avatar/${hash}?s=256&d=404`);
    const downloaded = await fetchBounded(url, operation, 'image');
    if (!downloaded) continue;
    const size = readPortraitDimensions(downloaded.bytes);
    if (!size || size.contentType !== downloaded.type || size.width < 64 || size.height < 64) continue;
    return {
      imageUrl: downloaded.url.href,
      source: 'gravatar',
      sourceUrl: `https://orcid.org/${identity.orcid}`,
      credit: 'Gravatar',
      licenseUrl: null,
      usageBasis: 'declared-profile',
      checkedAt: new Date().toISOString(),
      width: size.width,
      height: size.height,
      identityEvidence: 'orcid',
    };
  }
  return null;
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
  const declaredUrls = [...identity.urls, ...(account?.blog ? [account.blog] : [])]
    .filter(url => !githubLogin(url) && !isBlockedHomepageHost(url.hostname));
  const prioritized = [
    ...declaredUrls.filter(url => config.hosts.has(url.hostname)),
    ...declaredUrls.filter(url => !config.hosts.has(url.hostname)),
  ];
  const profiles = [...new Map(prioritized.map(url => [url.href, url])).values()].slice(0, 3);
  let answer: PortraitAnswer = { portrait: null, status: 'not-found', reason: account ? account.defaultAvatar ? 'default-avatar' : 'avatar-unconfirmed' : identity.urls.length ? 'source-not-allowed' : 'no-declared-profile' };
  let declaredFallback: AuthorPortrait | undefined;
  for (let index = 0; index < profiles.length; index++) {
    const page = profiles[index];
    try {
      const inspected = await inspectProfile(page, identity, account, operation);
      if (inspected.answer.portrait) return inspected.answer;
      if (!declaredFallback && inspected.declared) declaredFallback = inspected.declared;
      if (inspected.failed) failure = true;
      answer = inspected.answer;
      const moreAllowlisted = profiles.slice(index + 1).some(next => config.hosts.has(next.hostname));
      if (declaredFallback && !moreAllowlisted) break;
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof PortraitError && error.status === 429) { if (!rateLimit?.retryAfter) rateLimit = error; }
      else failure = true;
    }
    if (signal.aborted) break;
  }
  if (declaredFallback) return { portrait: declaredFallback, status: 'found' };
  signal.throwIfAborted();
  if (account) {
    try {
      const githubAnswer = await githubAvatarPortrait(account, operation);
      if (githubAnswer.portrait) return githubAnswer;
      answer = githubAnswer;
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof PortraitError && error.status === 429) { if (!rateLimit?.retryAfter) rateLimit = error; }
      else failure = true;
    }
  }
  signal.throwIfAborted();
  if (identity.emails.length > 0) {
    try {
      const gravatar = await gravatarPortrait(identity, operation);
      if (gravatar) return { portrait: gravatar, status: 'found' };
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof PortraitError && error.status === 429) { if (!rateLimit?.retryAfter) rateLimit = error; }
      else failure = true;
    }
  }
  signal.throwIfAborted();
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
    }, { canonicalParams: { orcid, version: 4, mode: config.mode, hosts: [...config.hosts].sort().join(',') } });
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
