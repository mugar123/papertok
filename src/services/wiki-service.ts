import { isDesktop } from './desktop.ts';

interface WikiPage { index?: number; title?: string; extract?: string; thumbnail?: { source?: string }; fullurl?: string; pageprops?: { wikibase_item?: string; disambiguation?: unknown } }
interface WikipediaPayload { query?: { pages?: Record<string, WikiPage> } }
interface WikidataPayload { entities?: Record<string, { id?: string; sitelinks?: Record<string, { title?: string }> }> }
interface WikiIds { wikidata?: unknown; wikipedia?: unknown; orcid?: unknown }
interface WikiEntity {
  id?: string;
  display_name?: string;
  ids?: WikiIds;
  orcid?: unknown;
  last_known_institutions?: Array<{ ror?: string | null }>;
  affiliations?: Array<{ institution?: { ror?: string | null } }>;
  _queryTopic?: boolean;
  _localTopic?: boolean;
}
interface WikiIdentity { qid?: string; enwikiTitle?: string; signal?: AbortSignal; textOnly?: boolean }
interface WikiOptions { textOnly?: boolean; expectedTitle?: string; entity?: WikiEntity | null; title?: string; alternateTitle?: string; signal?: AbortSignal; strictTitleMatch?: boolean }
interface WikiArticle { source: 'wikipedia'; title: string; extract: string; thumbnail: string | null; url: string; language: string; imageSourceUrl?: string; imageCredit?: string; imageLicenseUrl?: string; imagePublicDomain?: boolean }
interface WikiImage { source: 'commons'; thumbnail: string; imageSourceUrl: string; width?: number; height?: number; incomplete?: boolean; imageCredit?: string; imageLicenseUrl?: string; imagePublicDomain?: boolean }
export type WikiInfo = WikiArticle | WikiImage;

const entityWikiCache = new Map<string, WikiInfo>();
const authorWikiCache = new Map<string, { value: WikiInfo | null; expires: number }>();
const authorWikiPending = new Map<string, Promise<WikiInfo | null>>();
const authorWikiActive = new Set<Promise<{ value: WikiInfo | null; cacheable: boolean }>>();

const TOPIC_WIKI_ALIASES = new Map([
  ['black hole', { en: 'Black hole' }],
  ['black holes', { en: 'Black hole' }],
  ['agujero negro', { en: 'Black hole' }],
  ['agujeros negros', { en: 'Black hole' }],
  ['neural networks', { en: 'Neural network' }],
  ['redes neuronales', { en: 'Neural network' }],
  ['gravitational waves', { en: 'Gravitational wave' }],
  ['ondas gravitacionales', { en: 'Gravitational wave' }],
  ['exoplanets', { en: 'Exoplanet' }],
  ['exoplanetas', { en: 'Exoplanet' }],
  ['superconductors', { en: 'Superconductivity' }],
  ['superconductores', { en: 'Superconductivity' }],
  ['large language models', { en: 'Large language model' }],
  ['modelos de lenguaje grandes', { en: 'Large language model' }],
  ['particle accelerators', { en: 'Particle accelerator' }],
  ['aceleradores de particulas', { en: 'Particle accelerator' }],
  ['quantum computers', { en: 'Quantum computing' }],
  ['ordenadores cuanticos', { en: 'Quantum computing' }],
  ['computadoras cuanticas', { en: 'Quantum computing' }],
]);

function normalizeWikiTitle(value: unknown = '') {
  return String(value).replace(/\s+/g, ' ').trim();
}

function normalizeComparableWikiTitle(value: unknown = '') {
  return normalizeWikiTitle(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()
    .toLowerCase();
}

function getTopicWikiAlias(value: string|undefined) {
  const comparable = normalizeComparableWikiTitle(value);
  return TOPIC_WIKI_ALIASES.get(comparable)?.['en'] || '';
}

export function mapWikipediaSearchResponse(data: WikipediaPayload | null, {
  expectedTitle = '',
  strictTitleMatch = false,
}: WikiOptions = {}): WikiArticle | null {
  const pages = Object.values(data?.query?.pages || {})
    .filter(page => page && !Object.hasOwn(page.pageprops || {}, 'disambiguation'))
    .sort((left, right) => (left.index ?? Number.MAX_SAFE_INTEGER) - (right.index ?? Number.MAX_SAFE_INTEGER));
  const expected = normalizeComparableWikiTitle(expectedTitle);
  const page = pages.find(candidate => {
    if (!normalizeWikiTitle(candidate.extract)) return false;
    if (!strictTitleMatch || !expected) return true;
    return normalizeComparableWikiTitle(candidate.title) === expected;
  });
  if (!page) return null;

  return {
    source: 'wikipedia',
    title: normalizeWikiTitle(page.title),
    extract: normalizeWikiTitle(page.extract),
    thumbnail: page.thumbnail?.source || null,
    url: page.fullurl || '',
    language: 'en',
  };
}

async function searchWikipedia(title: string, language: string, signal: AbortSignal | undefined, { strictTitleMatch = false } = {}) {
  const normalizedTitle = normalizeWikiTitle(title);
  if (!normalizedTitle) return null;

  const normalizedLanguage = 'en';
  const cacheKey = `${normalizedLanguage}:${strictTitleMatch ? 'strict' : 'fuzzy'}:${normalizedTitle.toLocaleLowerCase('en-US')}`;
  if (entityWikiCache.has(cacheKey)) return entityWikiCache.get(cacheKey)!;
  const url = new URL(`https://${normalizedLanguage}.wikipedia.org/w/api.php`);
  url.searchParams.set('action', 'query');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrsearch', normalizedTitle);
  url.searchParams.set('gsrnamespace', '0');
  url.searchParams.set('gsrlimit', '3');
  url.searchParams.set('prop', 'extracts|pageimages|info|pageprops');
  url.searchParams.set('exintro', '1');
  url.searchParams.set('explaintext', '1');
  url.searchParams.set('piprop', 'thumbnail');
  url.searchParams.set('pithumbsize', '480');
  url.searchParams.set('inprop', 'url');
  url.searchParams.set('redirects', '1');
  url.searchParams.set('format', 'json');
  url.searchParams.set('origin', '*');

  const response = await fetch(url, { signal });
  if (!response.ok) return null;

  const result = mapWikipediaSearchResponse(await response.json(), {
    expectedTitle: normalizedTitle,
    strictTitleMatch,
  });
  if (result) entityWikiCache.set(cacheKey, result);
  return result;
}

const WIKIDATA_ID_PATTERN = /^Q[1-9]\d*$/;
const WIKIDATA_URL_PATTERN = /^https?:\/\/(?:www\.)?wikidata\.org\/(?:wiki|entity)\/(Q[1-9]\d*)$/i;
const ENWIKI_URL_PATTERN = /^https?:\/\/en\.wikipedia\.org\/wiki\/([^?#]+)$/i;
const ORCID_PATTERN = /^(?:https?:\/\/orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i;

/** The ORCID iD behind OpenAlex's `ids.orcid`, a URL or a bare iD. */
export function orcidFromOpenAlexIds(ids: WikiIds | null | undefined) {
  return String(ids?.orcid || '').trim().match(ORCID_PATTERN)?.[1]?.toUpperCase() || '';
}

/**
 * The QID behind OpenAlex's `ids.wikidata`, which comes as a `/wiki/` URL, an
 * `/entity/` URL or a bare `Q…` depending on the entity type. Anything else is
 * no identity at all.
 */
export function wikidataIdFromOpenAlexIds(ids: WikiIds | null | undefined) {
  const raw = String(ids?.wikidata || '').trim();
  if (WIKIDATA_ID_PATTERN.test(raw)) return raw;
  return raw.match(WIKIDATA_URL_PATTERN)?.[1]?.toUpperCase() || '';
}

function enwikiTitleFromUrl(value: unknown) {
  const path = String(value || '').trim().match(ENWIKI_URL_PATTERN)?.[1];
  if (!path) return '';
  try {
    return normalizeWikiTitle(decodeURIComponent(path).replace(/_/g, ' '));
  } catch {
    return '';
  }
}

/**
 * What an OpenAlex entity says it is on Wikipedia: its Wikidata id, or for a
 * topic (which only carries an English article) that article's title. `null`
 * when the entity names neither, and then there is nothing to show: a search
 * by name is exactly what put a cancer researcher's portrait on "Tumor
 * progression" and a Shakira single on "Medicine" (audit of 2026-09-23).
 */
export function resolveEntityWikiIdentity(entity: WikiEntity | null | undefined) {
  if (!entity || typeof entity !== 'object') return null;
  const qid = wikidataIdFromOpenAlexIds(entity.ids);
  if (qid) return { qid, enwikiTitle: '' };
  const enwikiTitle = enwikiTitleFromUrl(entity.ids?.wikipedia);
  if (enwikiTitle) return { qid: '', enwikiTitle };
  return null;
}

class WikiRequestError extends Error {
  readonly status: number;
  readonly retryAfterMs: number;
  constructor(response: Response) {
    super(`Wikimedia lookup failed (${response.status})`);
    this.status = response.status;
    const value = response.headers.get('retry-after');
    const seconds = value ? Number(value) : NaN;
    this.retryAfterMs = value ? Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()) || 0 : 0;
  }
}

async function fetchJson<T>(url: URL, signal: AbortSignal | undefined, strict = false): Promise<T | null> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    if (strict) throw new WikiRequestError(response);
    return null;
  }
  return response.json();
}

async function fetchWikidataSitelinks({ qid, enwikiTitle, signal }: WikiIdentity) {
  const url = new URL('https://www.wikidata.org/w/api.php');
  url.searchParams.set('action', 'wbgetentities');
  if (qid) {
    url.searchParams.set('ids', qid);
  } else {
    url.searchParams.set('sites', 'enwiki');
    url.searchParams.set('titles', enwikiTitle!);
  }
  url.searchParams.set('props', 'sitelinks');
  url.searchParams.set('sitefilter', 'enwiki');
  url.searchParams.set('format', 'json');
  url.searchParams.set('origin', '*');

  const data = await fetchJson<WikidataPayload>(url, signal);
  const entity = Object.values(data?.entities || {})
    .find(candidate => candidate && !Object.hasOwn(candidate, 'missing') && WIKIDATA_ID_PATTERN.test(candidate.id || ''));
  if (!entity || (qid && entity.id !== qid)) return null;
  const titles = Object.fromEntries(Object.entries(entity.sitelinks || {})
    .map(([site, link]) => [site, normalizeWikiTitle(link?.title)]));
  return { qid: entity.id, titles };
}

async function fetchWikipediaPageByTitle({ title, language, qid, signal, strict = false, textOnly = false }: { title: string; language: string; qid: string | undefined; signal?: AbortSignal; strict?: boolean; textOnly?: boolean }): Promise<WikiArticle | null> {
  const url = new URL(`https://${language}.wikipedia.org/w/api.php`);
  url.searchParams.set('action', 'query');
  url.searchParams.set('titles', title);
  url.searchParams.set('prop', textOnly ? 'extracts|info|pageprops' : 'extracts|pageimages|info|pageprops');
  url.searchParams.set('exintro', '1');
  url.searchParams.set('explaintext', '1');
  if (!textOnly) {
    url.searchParams.set('piprop', 'thumbnail');
    url.searchParams.set('pithumbsize', '480');
  }
  url.searchParams.set('inprop', 'url');
  url.searchParams.set('redirects', '1');
  url.searchParams.set('format', 'json');
  url.searchParams.set('origin', '*');

  const data = await fetchJson<WikipediaPayload>(url, signal, strict);
  const page = Object.values(data?.query?.pages || {}).find(candidate => candidate && !Object.hasOwn(candidate, 'missing'));
  // The title came from the item itself, but a page can have been moved or
  // turned into a redirect since: only the item it describes today counts.
  if (!page || page.pageprops?.wikibase_item !== qid) return null;
  if (Object.hasOwn(page.pageprops || {}, 'disambiguation')) return null;
  const extract = normalizeWikiTitle(page.extract);
  if (!extract) return null;
  return {
    source: 'wikipedia',
    title: normalizeWikiTitle(page.title),
    extract,
    thumbnail: page.thumbnail?.source || null,
    url: page.fullurl || '',
    language,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const COMMONS_IMAGE_HOSTS = new Set(['upload.wikimedia.org', 'thumb.wikimedia.org']);
const MIN_AUTHOR_COMMONS_PIXELS = 128;
const MAX_COMPACT_LOGO_ASPECT = 2.2;
const MAX_EMBLEM_ASPECT = 1.8;
const MIN_EMBLEM_PIXELS = 96;

function imageAspect(image: WikiImage | null) {
  if (!image?.width || !image?.height) return 1;
  return Math.max(image.width / image.height, image.height / image.width);
}

// Wikidata can keep an earlier brand as a preferred statement. Compare
// the dates only to the precision supplied (00 month/day mean unknown).
function currentLogo(statement: Record<string, unknown>, today: string) {
  const qualifiers = statement.qualifiers;
  if (!isRecord(qualifiers)) return true;
  for (const property of ['P580', 'P582']) {
    const dates = qualifiers[property];
    if (!Array.isArray(dates)) continue;
    for (const snak of dates) {
      if (!isRecord(snak) || !isRecord(snak.datavalue) || !isRecord(snak.datavalue.value)) continue;
      const { time } = snak.datavalue.value;
      if (typeof time !== 'string') continue;
      const date = /^\+(\d{4}-\d{2}-\d{2})T/.exec(time)?.[1]?.replace(/(-00)+$/, '');
      if (!date) continue;
      const now = today.slice(0, date.length);
      if (property === 'P580' ? date > now : date < now) return false;
    }
  }
  return true;
}

async function fetchWikidataClaims(
  qid: string,
  signal: AbortSignal,
  property?: 'P18' | 'P154' | 'P94' | 'P158',
): Promise<Record<string, unknown> | null> {
  const claimsUrl = new URL('https://www.wikidata.org/w/api.php');
  const params: Record<string, string> = { action: 'wbgetclaims', entity: qid, format: 'json', origin: '*' };
  if (property) params.property = property;
  claimsUrl.search = new URLSearchParams(params).toString();
  const response = await fetch(claimsUrl, { signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new WikiRequestError(response);
  const data: unknown = await response.json();
  throwIfTransientWikidataError(data);
  if (isRecord(data) && isRecord(data.error) && data.error.code === 'no-such-entity') return null;
  if (!isRecord(data) || !isRecord(data.claims)) throw new Error('Invalid Wikidata image claims');
  return data.claims;
}

async function fetchWikidataImage(
  qid: string,
  signal?: AbortSignal,
  property: 'P18' | 'P154' | 'P94' | 'P158' = 'P18',
  { claims: preloadedClaims, authorPortrait = false }: { claims?: Record<string, unknown>; authorPortrait?: boolean } = {},
): Promise<WikiImage | null> {
  const deadline = AbortSignal.timeout(5_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const claims = preloadedClaims ?? await fetchWikidataClaims(qid, requestSignal, property);
  if (!claims) return null;
  const statements = claims[property];
  if (statements === undefined) return null;
  if (!Array.isArray(statements)) throw new Error('Invalid Wikidata image claims');
  const logoDate = property !== 'P18' && isDesktop() ? new Date().toISOString().slice(0, 10) : null;
  const images = statements.flatMap((statement: unknown) => {
    if (!isRecord(statement) || (statement.rank !== 'preferred' && statement.rank !== 'normal')) return [];
    if (logoDate && !currentLogo(statement, logoDate)) return [];
    const snak = statement.mainsnak;
    if (!isRecord(snak) || snak.snaktype !== 'value' || snak.datatype !== 'commonsMedia' || !isRecord(snak.datavalue)) return [];
    const filename = snak.datavalue.value;
    return typeof filename === 'string' && filename.trim() ? [{ rank: statement.rank, filename }] : [];
  });
  const image = images.find(statement => statement.rank === 'preferred') ?? images[0];
  if (!image) return null;
  const { filename } = image;
  if (filename.length > 512 || /[|\n\r\0]/.test(filename)) throw new Error('Invalid Commons filename');

  const fileUrl = new URL('https://commons.wikimedia.org/w/api.php');
  fileUrl.search = new URLSearchParams({ action: 'query', titles: `File:${filename}`, prop: 'imageinfo', iiprop: authorPortrait ? 'url|size|extmetadata' : 'url|size', iiurlwidth: '480', format: 'json', origin: '*' }).toString();
  const fileResponse = await fetch(fileUrl, { signal: requestSignal });
  if (fileResponse.status === 404) return null;
  if (!fileResponse.ok) throw new WikiRequestError(fileResponse);
  const file: unknown = await fileResponse.json();
  if (!isRecord(file) || !isRecord(file.query) || !isRecord(file.query.pages)) throw new Error('Invalid Commons image metadata');
  const page = Object.values(file.query.pages).find(candidate => isRecord(candidate) && !Object.hasOwn(candidate, 'missing'));
  if (!isRecord(page) || !Array.isArray(page.imageinfo) || !isRecord(page.imageinfo[0])) return null;
  if (logoDate && typeof page.title === 'string' && page.title.replace(/_/g, ' ') !== `File:${filename.replace(/_/g, ' ')}`) return null;
  const info = page.imageinfo[0];
  const thumbnail = info.thumburl;
  if (typeof thumbnail !== 'string') {
    if (authorPortrait) throw new Error('Commons omitted the author image');
    return null;
  }
  const imageUrl = new URL(thumbnail);
  if (imageUrl.protocol !== 'https:' || !COMMONS_IMAGE_HOSTS.has(imageUrl.hostname) || imageUrl.username || imageUrl.password || imageUrl.port) {
    if (authorPortrait) throw new Error('Commons returned an invalid image URL');
    return null;
  }
  const width = typeof info.thumbwidth === 'number' && info.thumbwidth > 0
    ? info.thumbwidth
    : typeof info.width === 'number' && info.width > 0 ? info.width : undefined;
  const height = typeof info.thumbheight === 'number' && info.thumbheight > 0
    ? info.thumbheight
    : typeof info.height === 'number' && info.height > 0 ? info.height : undefined;
  imageUrl.search = '';
  const result: WikiImage = {
    source: 'commons',
    thumbnail: imageUrl.href,
    imageSourceUrl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(filename)}`,
    ...(width && height ? { width, height } : {}),
  };
  if (authorPortrait) {
    if (typeof page.title !== 'string' || page.title.replace(/_/g, ' ') !== `File:${filename.replace(/_/g, ' ')}`) throw new Error('Commons returned a different image');
    if (!imageUrl.pathname.startsWith('/wikipedia/commons/')) throw new Error('Commons returned an invalid image path');
    if (width && height && Math.min(width, height) < MIN_AUTHOR_COMMONS_PIXELS) return null;
    if (!isRecord(info.extmetadata)) return null;
    const artist = commonsText(info.extmetadata.Attribution) || commonsText(info.extmetadata.Artist);
    const license = commonsText(info.extmetadata.LicenseShortName);
    if (info.extmetadata.LicenseUrl !== undefined
      && (!isRecord(info.extmetadata.LicenseUrl) || typeof info.extmetadata.LicenseUrl.value !== 'string')) return null;
    const rawLicenseUrl = isRecord(info.extmetadata.LicenseUrl) && typeof info.extmetadata.LicenseUrl.value === 'string'
      ? info.extmetadata.LicenseUrl.value.trim()
      : '';
    if (!artist || !license) return null;
    if (rawLicenseUrl) {
      let licenseUrl: URL;
      try { licenseUrl = new URL(rawLicenseUrl); } catch { return null; }
      if (!['http:', 'https:'].includes(licenseUrl.protocol) || licenseUrl.hostname !== 'creativecommons.org'
        || licenseUrl.username || licenseUrl.password || licenseUrl.port
        || !/^\/(?:licenses\/by(?:-sa)?|publicdomain\/(?:zero|mark))\/\d\.\d(?:\/|$)/.test(licenseUrl.pathname)) return null;
      licenseUrl.protocol = 'https:';
      result.imageLicenseUrl = licenseUrl.href;
    } else if (commonsText(info.extmetadata.Copyrighted) === 'False'
      && commonsText(info.extmetadata.License).toLowerCase() === 'pd'
      && license.toLowerCase() === 'public domain') {
      result.imagePublicDomain = true;
    } else {
      return null;
    }
    result.imageCredit = `${artist} · ${license} · Cropped`;
  }
  return result;
}

function commonsText(field: unknown): string {
  if (!isRecord(field) || typeof field.value !== 'string' || field.value.length > 8_192) return '';
  // Credits are display text only. Keep entity escapes readable without rendering provider HTML.
  return field.value.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#160;|&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function claimValues(claims: Record<string, unknown>, property: string): unknown[] {
  const statements = claims[property];
  if (statements === undefined) return [];
  if (!Array.isArray(statements)) throw new Error('Invalid Wikidata author claims');
  return statements.flatMap((statement: unknown) => {
    if (!isRecord(statement) || !['preferred', 'normal'].includes(String(statement.rank))) return [];
    const snak = statement.mainsnak;
    return isRecord(snak) && snak.snaktype === 'value' && isRecord(snak.datavalue) ? [snak.datavalue.value] : [];
  });
}

const ROR_ID_PATTERN = /^(?:https?:\/\/ror\.org\/)?(0[a-z0-9]{8})$/i;

function extractRorId(value: unknown) {
  return String(value || '').trim().match(ROR_ID_PATTERN)?.[1]?.toLowerCase() || '';
}

function entityInstitutionRors(entity: WikiEntity | null | undefined): string[] {
  if (!entity || typeof entity !== 'object') return [];
  const rors = new Set<string>();
  for (const institution of entity.last_known_institutions || []) {
    const ror = extractRorId(institution?.ror);
    if (ror) rors.add(ror);
  }
  for (const affiliation of entity.affiliations || []) {
    const ror = extractRorId(affiliation?.institution?.ror);
    if (ror) rors.add(ror);
  }
  return [...rors].sort().slice(0, 15);
}

function stripMiddleInitials(value: string) {
  return value.replace(/(?<=\p{L}{2})\s+(?:[A-Za-z]\.\s+)+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function throwIfTransientWikidataError(data: unknown) {
  if (isRecord(data) && isRecord(data.error) && ['cirrussearch-too-busy-error', 'maxlag', 'readonly'].includes(String(data.error.code))) {
    throw new WikiRequestError(new Response(null, { status: 503 }));
  }
}

function candidateNames(item: Record<string, unknown>): string[] {
  const names: string[] = [];
  if (isRecord(item.labels) && isRecord(item.labels.en) && typeof item.labels.en.value === 'string') {
    names.push(item.labels.en.value);
  }
  if (isRecord(item.aliases) && Array.isArray(item.aliases.en)) {
    for (const alias of item.aliases.en) {
      if (isRecord(alias) && typeof alias.value === 'string') names.push(alias.value);
    }
  }
  return names.flatMap(name => [normalizeComparableWikiTitle(name), normalizeComparableWikiTitle(stripMiddleInitials(name))]).filter(Boolean);
}

async function findAuthorItem(orcid: string, openalex: string, signal: AbortSignal): Promise<{ qid: string; ambiguous: boolean }> {
  const filters = [orcid && `P496=${orcid}`, openalex && `P10283=${openalex}`].filter(Boolean);
  const url = new URL('https://www.wikidata.org/w/api.php');
  url.search = new URLSearchParams({ action: 'query', list: 'search', srsearch: `haswbstatement:${filters.join('|')}`, srlimit: '2', srprop: '', format: 'json', origin: '*' }).toString();
  const data = await fetchJson<unknown>(url, signal, true);
  throwIfTransientWikidataError(data);
  if (!isRecord(data) || !isRecord(data.query) || !Array.isArray(data.query.search)) throw new Error('Invalid Wikidata author search');
  const hits: unknown[] = data.query.search;
  const totalHits = isRecord(data.query.searchinfo) ? Number(data.query.searchinfo.totalhits) : hits.length;
  if (hits.length > 1 || totalHits > 1) return { qid: '', ambiguous: true };
  if (hits.length !== 1) return { qid: '', ambiguous: false };
  const hit = hits[0];
  return { qid: isRecord(hit) && typeof hit.title === 'string' && WIKIDATA_ID_PATTERN.test(hit.title) ? hit.title : '', ambiguous: false };
}

function candidateOrgQids(claims: Record<string, unknown>): string[] {
  return [...new Set(
    [...claimValues(claims, 'P108'), ...claimValues(claims, 'P69'), ...claimValues(claims, 'P1416')]
      .flatMap(value => (isRecord(value) && typeof value.id === 'string' && WIKIDATA_ID_PATTERN.test(value.id) ? [value.id] : [])),
  )].slice(0, 10);
}

async function fetchMatchingOrgQids(orgQids: string[], institutionRors: string[], signal: AbortSignal): Promise<Set<string>> {
  const orgsUrl = new URL('https://www.wikidata.org/w/api.php');
  orgsUrl.search = new URLSearchParams({
    action: 'wbgetentities', ids: orgQids.join('|'), props: 'claims', format: 'json', origin: '*',
  }).toString();
  const orgsData = await fetchJson<unknown>(orgsUrl, signal, true);
  throwIfTransientWikidataError(orgsData);
  if (!isRecord(orgsData) || !isRecord(orgsData.entities)) throw new Error('Invalid Wikidata organization records');

  const rorSet = new Set(institutionRors);
  const matchingOrgQids = new Set<string>();
  for (const [orgQid, orgEntity] of Object.entries(orgsData.entities)) {
    if (!isRecord(orgEntity) || !isRecord(orgEntity.claims)) continue;
    const orgRors = claimValues(orgEntity.claims, 'P6782').map(extractRorId).filter(Boolean);
    if (orgRors.some(ror => rorSet.has(ror))) matchingOrgQids.add(orgQid);
  }
  return matchingOrgQids;
}

/**
 * Fallback identity bridge when Wikidata has no P496/P10283 for the author:
 * requires an exact normalized name/alias match on a human (Q5) item whose
 * employer/education/affiliation (P108/P69/P1416) shares a ROR id (P6782) with
 * the author's OpenAlex institutions, and accepts only a unique match.
 */
async function findAuthorItemByNameAndRor(
  displayName: string,
  institutionRors: string[],
  orcid: string,
  openalex: string,
  signal: AbortSignal,
): Promise<{ qid: string; item: Record<string, unknown> } | null> {
  const stripped = stripMiddleInitials(displayName);
  const query = stripped.split(' ').length >= 2 ? stripped : displayName;
  if (query.split(' ').length < 2 || institutionRors.length === 0) return null;

  const searchUrl = new URL('https://www.wikidata.org/w/api.php');
  searchUrl.search = new URLSearchParams({
    action: 'wbsearchentities', search: query, language: 'en', type: 'item', limit: '5', format: 'json', origin: '*',
  }).toString();
  const searchData = await fetchJson<unknown>(searchUrl, signal, true);
  throwIfTransientWikidataError(searchData);
  if (!isRecord(searchData) || !Array.isArray(searchData.search)) throw new Error('Invalid Wikidata author name search');
  const qids = searchData.search
    .flatMap(entry => (isRecord(entry) && typeof entry.id === 'string' && WIKIDATA_ID_PATTERN.test(entry.id) ? [entry.id] : []))
    .slice(0, 5);
  if (!qids.length) return null;

  const entitiesUrl = new URL('https://www.wikidata.org/w/api.php');
  entitiesUrl.search = new URLSearchParams({
    action: 'wbgetentities', ids: qids.join('|'), props: 'claims|labels|aliases|sitelinks', languages: 'en', sitefilter: 'enwiki', format: 'json', origin: '*',
  }).toString();
  const entitiesData = await fetchJson<unknown>(entitiesUrl, signal, true);
  throwIfTransientWikidataError(entitiesData);
  if (!isRecord(entitiesData) || !isRecord(entitiesData.entities)) throw new Error('Invalid Wikidata candidate records');

  const targetNames = new Set([normalizeComparableWikiTitle(displayName), normalizeComparableWikiTitle(stripped)].filter(Boolean));
  const candidates: Array<{ qid: string; item: Record<string, unknown>; orgQids: string[] }> = [];
  const allOrgQids = new Set<string>();
  for (const qid of qids) {
    const item = entitiesData.entities[qid];
    if (!isRecord(item) || Object.hasOwn(item, 'missing') || item.id !== qid || !isRecord(item.claims)) continue;
    const human = claimValues(item.claims, 'P31').some(value => isRecord(value) && value.id === 'Q5');
    if (!human) continue;
    if (!candidateNames(item).some(name => targetNames.has(name))) continue;
    const orcids = claimValues(item.claims, 'P496');
    const openalexIds = claimValues(item.claims, 'P10283');
    const conflict = (orcid && orcids.length > 0 && !orcids.includes(orcid))
      || (openalex && openalexIds.length > 0 && !openalexIds.includes(openalex));
    if (conflict) continue;
    const orgQids = candidateOrgQids(item.claims);
    if (!orgQids.length) continue;
    candidates.push({ qid, item, orgQids });
    for (const orgQid of orgQids) allOrgQids.add(orgQid);
  }
  if (!candidates.length || !allOrgQids.size) return null;

  const matchingOrgQids = await fetchMatchingOrgQids([...allOrgQids], institutionRors, signal);
  const verified = candidates.filter(candidate => candidate.orgQids.some(orgQid => matchingOrgQids.has(orgQid)));
  return verified.length === 1 ? { qid: verified[0].qid, item: verified[0].item } : null;
}

async function resolveAuthorWikiInfo(
  orcid: string,
  openalex: string,
  qid: string,
  displayName: string,
  institutionRors: string[],
  signal: AbortSignal,
): Promise<{ value: WikiInfo | null; cacheable: boolean }> {
  let item: Record<string, unknown> | null = null;
  let verifiedByRor = false;
  let ambiguous = false;
  if (!qid) {
    const found = await findAuthorItem(orcid, openalex, signal);
    qid = found.qid;
    ambiguous = found.ambiguous;
  }
  if (!qid && !ambiguous && displayName && institutionRors.length > 0) {
    const matched = await findAuthorItemByNameAndRor(displayName, institutionRors, orcid, openalex, signal);
    if (matched) {
      qid = matched.qid;
      item = matched.item;
      verifiedByRor = true;
    }
  }
  if (!qid) return { value: null, cacheable: true };
  if (!item) {
    const url = new URL('https://www.wikidata.org/w/api.php');
    url.search = new URLSearchParams({
      action: 'wbgetentities', ids: qid, props: 'claims|labels|aliases|sitelinks', languages: 'en', sitefilter: 'enwiki', format: 'json', origin: '*',
    }).toString();
    const data = await fetchJson<unknown>(url, signal, true);
    throwIfTransientWikidataError(data);
    if (!isRecord(data) || !isRecord(data.entities)) throw new Error('Invalid Wikidata author record');
    const fetched = data.entities[qid];
    if (!isRecord(fetched)) throw new Error('Invalid Wikidata author record');
    if (Object.hasOwn(fetched, 'missing')) return { value: null, cacheable: true };
    item = fetched;
  }
  if (item.id !== qid || !isRecord(item.claims)) throw new Error('Invalid Wikidata author identity');
  const orcids = claimValues(item.claims, 'P496');
  const openalexIds = claimValues(item.claims, 'P10283');
  const conflict = (orcid && orcids.length > 0 && !orcids.includes(orcid)) || (openalex && openalexIds.length > 0 && !openalexIds.includes(openalex));
  const human = claimValues(item.claims, 'P31').some(value => isRecord(value) && value.id === 'Q5');
  let matches = verifiedByRor || (orcid && orcids.includes(orcid)) || (openalex && openalexIds.includes(openalex));
  if (!matches && !conflict && human && displayName && institutionRors.length > 0) {
    const targetNames = new Set([normalizeComparableWikiTitle(displayName), normalizeComparableWikiTitle(stripMiddleInitials(displayName))].filter(Boolean));
    const orgQids = candidateOrgQids(item.claims);
    if (orgQids.length > 0 && candidateNames(item).some(name => targetNames.has(name))) {
      const matchingOrgQids = await fetchMatchingOrgQids(orgQids, institutionRors, signal);
      matches = orgQids.some(orgQid => matchingOrgQids.has(orgQid));
    }
  }
  if (!matches || conflict || !human) return { value: null, cacheable: true };
  const title = isRecord(item.sitelinks) && isRecord(item.sitelinks.enwiki) ? normalizeWikiTitle(item.sitelinks.enwiki.title) : '';
  const [biography, portrait] = await Promise.allSettled([
    title ? fetchWikipediaPageByTitle({ title, language: 'en', qid, signal, strict: true }) : Promise.resolve(null),
    fetchWikidataImage(qid, signal, 'P18', { claims: item.claims, authorPortrait: true }),
  ]);
  const article = biography.status === 'fulfilled' && biography.value ? { ...biography.value, thumbnail: null } : null;
  const image = portrait.status === 'fulfilled' ? portrait.value : null;
  if (portrait.status === 'rejected' && !article) throw portrait.reason;
  if (biography.status === 'rejected' && !image) throw biography.reason;
  return {
    value: image && article ? {
      ...article,
      thumbnail: image.thumbnail,
      imageSourceUrl: image.imageSourceUrl,
      imageCredit: image.imageCredit,
      ...(image.imageLicenseUrl && { imageLicenseUrl: image.imageLicenseUrl }),
      ...(image.imagePublicDomain && { imagePublicDomain: true }),
    } : image || article,
    cacheable: biography.status === 'fulfilled' && portrait.status === 'fulfilled',
  };
}

async function limitedAuthorWikiInfo(orcid: string, openalex: string, qid: string, displayName: string, institutionRors: string[]) {
  const started = Date.now();
  const signal = AbortSignal.timeout(10_000);
  while (authorWikiActive.size >= 3) {
    signal.throwIfAborted();
    const available = Promise.race([...authorWikiActive].map(request => request.then(() => undefined, () => undefined)));
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void available.then(() => { signal.removeEventListener('abort', abort); resolve(); });
    });
  }
  signal.throwIfAborted();
  const request = (async () => {
    try { return await resolveAuthorWikiInfo(orcid, openalex, qid, displayName, institutionRors, signal); }
    catch (error) {
      const retryable = error instanceof TypeError || (error instanceof WikiRequestError && (error.status === 429 || error.status >= 500));
      const delay = Math.max(200, error instanceof WikiRequestError ? error.retryAfterMs : 0);
      if (!retryable || signal.aborted || Date.now() - started + delay >= 10_000) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
      signal.throwIfAborted();
      return resolveAuthorWikiInfo(orcid, openalex, qid, displayName, institutionRors, signal);
    }
  })();
  authorWikiActive.add(request);
  try { return await request; } finally { authorWikiActive.delete(request); }
}

function authorWikiInfo(orcid: string, openalex: string, qid: string, displayName: string, institutionRors: string[], signal?: AbortSignal): Promise<WikiInfo | null> {
  signal?.throwIfAborted();
  const rorSuffix = displayName && institutionRors.length ? `:${normalizeComparableWikiTitle(displayName)}:${institutionRors.join(',')}` : '';
  const key = `${orcid}:${openalex}:${qid}${rorSuffix}`;
  const cached = authorWikiCache.get(key);
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached.value);
  let pending = authorWikiPending.get(key);
  if (!pending) {
    if (authorWikiPending.size >= 200) return Promise.reject(new Error('Too many author photos are loading.'));
    pending = limitedAuthorWikiInfo(orcid, openalex, qid, displayName, institutionRors).then(({ value, cacheable }) => {
      if (cacheable) {
        authorWikiCache.delete(key);
        authorWikiCache.set(key, { value, expires: Date.now() + (value?.thumbnail ? 86_400_000 : 300_000) });
        const oldest = authorWikiCache.keys().next().value;
        if (authorWikiCache.size > 200 && oldest !== undefined) authorWikiCache.delete(oldest);
      }
      return value;
    }).finally(() => authorWikiPending.delete(key));
    authorWikiPending.set(key, pending);
  }
  if (!signal) return pending;
  // One consumer leaving must not cancel the shared request for another visible author.
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void pending.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

/**
 * An item's logo (Wikidata P154) as a Commons thumbnail, or null when it has none.
 * On desktop, where profile frames are square, a missing, retired or ultra-wide
 * wordmark (`aspect > 2.2`) checks Wikidata coat of arms (`P94`) and seal (`P158`)
 * and prefers a compact emblem (`aspect <= 1.8`, `>= 96px`) when available.
 */
export async function fetchWikidataLogo(qid: string, signal?: AbortSignal): Promise<WikiImage | null> {
  if (!isDesktop()) return fetchWikidataImage(qid, signal, 'P154');
  // Fetch the item's claims once so P154, P94 and P158 share a single Wikidata call.
  const deadline = AbortSignal.timeout(5_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const claims = await fetchWikidataClaims(qid, requestSignal);
  if (!claims) return null;
  const logo = await fetchWikidataImage(qid, requestSignal, 'P154', { claims });
  if (logo && imageAspect(logo) <= MAX_COMPACT_LOGO_ASPECT) return logo;
  const emblems = await Promise.allSettled([
    fetchWikidataImage(qid, requestSignal, 'P94', { claims }),
    fetchWikidataImage(qid, requestSignal, 'P158', { claims }),
  ]);
  for (const outcome of emblems) {
    if (outcome.status !== 'fulfilled' || !outcome.value) continue;
    const emblem = outcome.value;
    if (imageAspect(emblem) <= MAX_EMBLEM_ASPECT
      && (!emblem.width || !emblem.height || Math.max(emblem.width, emblem.height) >= MIN_EMBLEM_PIXELS)) {
      return emblem;
    }
  }
  const rejected = emblems.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
  if (rejected) {
    if (logo) return { ...logo, incomplete: true };
    throw rejected.reason;
  }
  return logo;
}

/**
 * Wikimedia text and images for a verified identity. A Commons image does not
 * imply that an English Wikipedia biography exists.
 */
export async function getEntityWikiInfoByIdentity({ qid = '', enwikiTitle = '', signal, textOnly = false }: WikiIdentity = {}): Promise<WikiInfo | null> {
  const normalizedTitle = normalizeWikiTitle(enwikiTitle);
  if (!qid && !normalizedTitle) return null;

  const cacheKey = `identity:en:${qid || `enwiki:${normalizedTitle}`}${textOnly ? ':text' : ''}`;
  if (entityWikiCache.has(cacheKey)) return entityWikiCache.get(cacheKey)!;

  const item = await fetchWikidataSitelinks({ qid, enwikiTitle: normalizedTitle, signal });
  if (!item) return null;
  const title = item.titles.enwiki;
  const article = title ? await fetchWikipediaPageByTitle({ title, language: 'en', qid: item.qid, signal, textOnly }) : null;
  let result: WikiInfo | null = textOnly && article ? { ...article, thumbnail: null } : article;
  if (!textOnly && !article?.thumbnail && item.qid) {
    try {
      const image = await fetchWikidataImage(item.qid, signal);
      if (image) result = article ? { ...article, thumbnail: image.thumbnail, imageSourceUrl: image.imageSourceUrl } : image;
    } catch (error) {
      if (signal?.aborted || !article) throw error;
      // Preserve the biography, but let a later visit retry the failed photo lookup.
      return article;
    }
  }
  if (result) entityWikiCache.set(cacheKey, result);
  return result;
}

/**
 * What the Explorer's Wikipedia block loads for an entity. Topics of the
 * app's own taxonomy and free-text topics have no identity to follow and keep
 * the title search (exact-title for free text, as before); every OpenAlex
 * entity is resolved by identity (its Wikidata id or English article, or for
 * an author an item stating its ORCID or OpenAlex ID) or shows no Wikipedia block.
 */
export async function loadEntityWikiInfo({ entity, title, alternateTitle = '', signal, textOnly = false }: WikiOptions = {}) {
  // No Wikidata id to go by: a search, and only an article by that exact
  // title counts. For the taxonomy's own topics too, since their curated
  // aliases already are titles, and a first hit that is another article is a
  // guess (AGENTS.md, invariant 3; review of 2026-09-25).
  if (entity?._queryTopic || entity?._localTopic) {
    return getEntityWikiInfo({
      title,
      alternateTitle,
      signal,
      strictTitleMatch: true,
    });
  }
  const orcid = orcidFromOpenAlexIds(entity?.ids) || orcidFromOpenAlexIds({ orcid: entity?.orcid });
  const openalex = entity?.id?.match(/^(?:https:\/\/openalex\.org\/)?(A[1-9]\d*)$/)?.[1] || '';
  const displayName = normalizeWikiTitle(entity?.display_name || title);
  const rors = entityInstitutionRors(entity);
  if (orcid || openalex) return authorWikiInfo(orcid, openalex, wikidataIdFromOpenAlexIds(entity?.ids), displayName, rors, signal);
  const identity = resolveEntityWikiIdentity(entity);
  return identity ? getEntityWikiInfoByIdentity({ ...identity, signal, textOnly }) : null;
}

export async function getEntityWikiInfo({
  title,
  alternateTitle = '',
  signal,
  strictTitleMatch = false,
}: WikiOptions = {}) {
  const requestedLanguage = 'en';
  const rawCandidates = [title, alternateTitle].map(normalizeWikiTitle).filter(Boolean);
  const candidates = [...new Set([
    ...rawCandidates,
    ...rawCandidates.map(candidate => getTopicWikiAlias(candidate)).filter(Boolean),
  ])];
  for (const candidate of candidates) {
    const result = await searchWikipedia(candidate, requestedLanguage, signal, { strictTitleMatch });
    if (result) return result;
  }
  return null;
}
