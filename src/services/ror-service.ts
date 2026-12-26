import type { OpenAlexInstitution } from './adapters/open-alex-types.ts';
import { isDesktop } from './desktop.ts';

interface RorName { value?: string; lang?: string; types?: string[]; }
interface RorRecord {
  id?: string;
  names?: RorName[];
  locations?: Array<{ geonames_details?: { country_code?: string; country_name?: string; name?: string; lat?: number; lng?: number } }>;
  links?: Array<{ type?: string; value?: string }>;
  types?: string[];
  domains?: string[];
  external_ids?: Array<{ type?: string; preferred?: string | null; all?: string[] }>;
  established?: number | string;
  relationships?: Array<{ id?: string; label?: string; type?: string }>;
  status?: string;
}

import { filterRelevantSearchResults, institutionSearchValues, normalizeSearchText } from '../utils/search-relevance.ts';
import { withEnforcedDeadline } from '../utils/request-deadline.ts';
import { safeCatalogUrl } from '../utils/external-url.ts';

const API_BASE = 'https://api.ror.org/v2/organizations';
// Older desktop records omitted the current logo identity for up to 30 days.
const CACHE_PREFIX = isDesktop() ? 'papertok_ror_v4_' : 'papertok_ror_v3_';
const CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
const MEMORY_CACHE = new Map<string, { value: OpenAlexInstitution | null; timestamp: number }>();
const SEARCH_CACHE_TTL = 10 * 60 * 1000;
// Every search of three words or more now keeps a page of twenty records here
// (`searchRorCandidates`), so the oldest go past this many queries.
const SEARCH_CACHE_LIMIT = 50;
const SEARCH_CACHE = new Map<string, { value: OpenAlexInstitution[]; timestamp: number }>();
const SEARCH_REQUESTS = new Map<string, Promise<OpenAlexInstitution[]>>();

export function normalizeRorId(value: unknown) {
  const match = String(value || '').trim().match(/^(?:(?:https?:\/\/)?ror\.org\/)?(0[a-hj-km-np-tv-z0-9]{6}[0-9]{2})\/?$/i);
  return match?.[1]?.toLowerCase() || '';
}

function getPreferredName(names: RorName[] = []) {
  return names.find(name => name?.types?.includes('ror_display'))?.value
    || names.find(name => name?.types?.includes('label'))?.value
    || names.find(name => name?.value)?.value
    || '';
}

function getLocalizedNames(names: RorName[] = []) {
  return Object.fromEntries(['en'].flatMap((language) => {
    const candidates = names.filter(name => (
      name?.lang === language
      && name?.value
      && (name.types?.includes('ror_display') || name.types?.includes('label'))
    ));
    const preferred = candidates.find(name => name.types?.includes('ror_display'))
      || candidates.find(name => name.types?.includes('label'));
    return preferred ? [[language, preferred.value!]] : [];
  }));
}

function uniqueStrings(values: unknown[]) {
  return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))];
}

function currentWikidataId(record: RorRecord) {
  if (!isDesktop() || !Array.isArray(record.external_ids)) return;
  const entry = record.external_ids.find(id => id?.type === 'wikidata');
  if (!entry || !Array.isArray(entry.all)) return;
  // Mergers can leave several historical IDs. Never pick one by its array position.
  const qid = entry.preferred ?? (entry.all.length === 1 ? entry.all[0] : undefined);
  if (typeof qid === 'string' && /^Q[1-9]\d*$/.test(qid) && entry.all.includes(qid)) return qid;
}

export function normalizeRorInstitution(record: RorRecord | null): OpenAlexInstitution | null {
  const rorId = normalizeRorId(record?.id);
  if (!rorId) return null;
  const names = record!.names || [];
  const displayName = getPreferredName(names);
  if (!displayName) return null;
  const location = record!.locations?.[0]?.geonames_details || {};
  const links = record!.links || [];
  const rorUrl = `https://ror.org/${rorId}`;
  const wikidata = currentWikidataId(record!);

  return {
    id: rorUrl,
    ror: rorUrl,
    ...(wikidata && { ids: { wikidata } }),
    display_name: displayName,
    localized_names: getLocalizedNames(names),
    aliases: uniqueStrings(names.filter(name => !name.types?.includes('ror_display')).map(name => name.value)),
    acronyms: uniqueStrings(names.filter(name => name.types?.includes('acronym')).map(name => name.value)),
    country_code: location.country_code || '',
    type: record!.types?.[0] || 'other',
    types: record!.types || [],
    geo: {
      city: location.name || '',
      country: location.country_name || '',
      country_code: location.country_code || '',
      latitude: Number.isFinite(location.lat) ? location.lat! : null,
      longitude: Number.isFinite(location.lng) ? location.lng! : null,
    },
    domains: record!.domains || [],
    established: Number(record!.established) || null,
    homepage_url: safeCatalogUrl(links.find(link => link.type === 'website')?.value) || null,
    wikipedia_url: safeCatalogUrl(links.find(link => link.type === 'wikipedia')?.value) || null,
    relationships: (record!.relationships || []).map(relationship => ({
      id: relationship.id,
      rorId: normalizeRorId(relationship.id),
      label: relationship.label,
      type: relationship.type,
    })).filter(relationship => relationship.rorId && relationship.label),
    status: record!.status || 'active',
    works_count: null,
    cited_by_count: null,
    summary_stats: null,
    rorVerified: true,
    _metadataSource: 'ror',
    _rorId: rorId,
  };
}

export function mergeInstitutionWithRor(openAlexInstitution: OpenAlexInstitution | null, rorInstitution: OpenAlexInstitution | null): OpenAlexInstitution | null {
  if (!rorInstitution) return openAlexInstitution || null;
  if (!openAlexInstitution) return rorInstitution;
  const recordId = normalizeRorId(openAlexInstitution.ror);
  if (isDesktop() && recordId && recordId !== rorInstitution._rorId) return openAlexInstitution;
  const wikidata = isDesktop() && recordId ? rorInstitution.ids?.wikidata : undefined;

  return {
    ...rorInstitution,
    ...openAlexInstitution,
    ...(wikidata && { ids: { ...openAlexInstitution.ids, wikidata } }),
    id: openAlexInstitution.id || rorInstitution.id,
    ror: rorInstitution.ror,
    display_name: rorInstitution.display_name || openAlexInstitution.display_name,
    localized_names: {
      ...(openAlexInstitution.localized_names || {}),
      ...(rorInstitution.localized_names || {}),
    },
    aliases: uniqueStrings([...(openAlexInstitution.aliases || []), ...(rorInstitution.aliases || [])]),
    country_code: rorInstitution.country_code || openAlexInstitution.country_code || '',
    type: rorInstitution.type || openAlexInstitution.type,
    types: rorInstitution.types,
    geo: {
      ...(openAlexInstitution.geo || {}),
      ...(rorInstitution.geo || {}),
    },
    domains: rorInstitution.domains,
    established: rorInstitution.established,
    homepage_url: rorInstitution.homepage_url || openAlexInstitution.homepage_url,
    wikipedia_url: rorInstitution.wikipedia_url,
    relationships: rorInstitution.relationships,
    rorVerified: true,
    _metadataSource: 'openalex+ror',
    _rorId: rorInstitution._rorId,
  };
}

function readCache(rorId: string) {
  const memory = MEMORY_CACHE.get(rorId);
  if (memory && Date.now() - memory.timestamp < CACHE_TTL) return memory.value;
  if (typeof localStorage === 'undefined') return undefined;
  try {
    const stored = JSON.parse(localStorage.getItem(`${CACHE_PREFIX}${rorId}`)!) as { value: OpenAlexInstitution | null; timestamp: number } | null;
    if (stored && Date.now() - stored.timestamp < CACHE_TTL) {
      MEMORY_CACHE.set(rorId, stored);
      return stored.value;
    }
  } catch { /* Cache is optional. */ }
  return undefined;
}

function writeCache(rorId: string, value: OpenAlexInstitution | null) {
  const entry = { value, timestamp: Date.now() };
  MEMORY_CACHE.set(rorId, entry);
  if (typeof localStorage !== 'undefined') {
    try { localStorage.setItem(`${CACHE_PREFIX}${rorId}`, JSON.stringify(entry)); } catch { /* Cache is optional. */ }
  }
}

/**
 * Exported for its regression test, which needs a deadline short enough to wait
 * for: the real ones are seven seconds.
 */
export async function fetchJson<T>(url: string | URL, timeoutMs = 7000, { signal }: { signal?: AbortSignal | null } = {}): Promise<T | null> {
  const response = await fetch(url, withEnforcedDeadline({ signal }, timeoutMs));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`ROR Error: ${response.status}`);
  return response.json();
}

/** Read the registry entry without starting work on a merely preloaded card. */
export function peekRorInstitution(value: unknown) {
  const rorId = normalizeRorId(value);
  if (!rorId) return null;
  const cached = readCache(rorId);
  return isDesktop() && cached && cached._rorId !== rorId ? undefined : cached;
}

export async function getRorInstitution(value: unknown) {
  const rorId = normalizeRorId(value);
  if (!rorId) return null;
  const cached = peekRorInstitution(rorId);
  if (cached !== undefined) return cached;
  const record = await fetchJson<RorRecord>(`${API_BASE}/${encodeURIComponent(rorId)}`);
  const institution = normalizeRorInstitution(record);
  if (isDesktop() && institution && institution._rorId !== rorId) return null;
  writeCache(rorId, institution);
  return institution;
}

/**
 * ROR's whole page of twenty for a query, in ROR's order and before any
 * relevance filter. The institution search filters it; the author search
 * reads it for an institution named inside a longer query, which that filter
 * would drop. The papers, authors and institutions sections all ask with the
 * same query, so one request serves them: it runs to its own seven seconds
 * whoever stops waiting, and a caller's signal only ends that caller's wait.
 */
export async function searchRorCandidates(query: unknown, options: { signal?: AbortSignal | null } = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return [];
  const cacheKey = cleanQuery;
  const cached = SEARCH_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < SEARCH_CACHE_TTL) {
    SEARCH_CACHE.delete(cacheKey);
    SEARCH_CACHE.set(cacheKey, cached);
    return cached.value;
  }

  let request = SEARCH_REQUESTS.get(cacheKey);
  if (!request) {
    const url = new URL(API_BASE);
    url.searchParams.set('query', cleanQuery);
    request = fetchJson<{ items?: RorRecord[] }>(url, 7000).then((payload) => {
      const institutions = (payload?.items || [])
        .map(normalizeRorInstitution)
        .filter(Boolean) as OpenAlexInstitution[];
      SEARCH_CACHE.set(cacheKey, { value: institutions, timestamp: Date.now() });
      if (SEARCH_CACHE.size > SEARCH_CACHE_LIMIT) SEARCH_CACHE.delete(SEARCH_CACHE.keys().next().value!);
      return institutions;
    }).finally(() => SEARCH_REQUESTS.delete(cacheKey));
    SEARCH_REQUESTS.set(cacheKey, request);
  }
  const { signal } = options;
  if (!signal) return request;
  signal.throwIfAborted();
  return new Promise<OpenAlexInstitution[]>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * The organizations ROR's affiliation matcher proposes for one whole affiliation string, in ROR's
 * order. They are proposals only: ROR's score and its own choice are left out, and the caller
 * decides what the string itself supports.
 */
export async function matchRorAffiliation(affiliation: string) {
  const url = new URL(API_BASE);
  url.searchParams.set('affiliation', affiliation);
  const payload = await fetchJson<{ items?: Array<{ organization?: RorRecord }> }>(url, 7000);
  return (payload?.items || []).flatMap(item => normalizeRorInstitution(item?.organization ?? null) ?? []);
}

export async function searchRorInstitutions(query: unknown, limit = 8, options: { signal?: AbortSignal | null } = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return [];
  return filterRelevantSearchResults(
    cleanQuery,
    await searchRorCandidates(cleanQuery, options),
    institutionSearchValues,
  )
    .slice(0, limit);
}

export async function resolveRorInstitution({ ror, name, domain }: { ror?: string | null; name?: string; domain?: string } = {}) {
  if (ror) {
    const direct = await getRorInstitution(ror).catch(() => null);
    if (direct) return direct;
  }
  const candidates = await searchRorInstitutions(name || domain || '', 12).catch(() => []);
  if (candidates.length === 0) return null;
  const normalizedDomain = String(domain || '').toLowerCase().replace(/^www\./, '');
  if (normalizedDomain) {
    const domainMatch = candidates.find(candidate => candidate.domains!.some(candidateDomain => candidateDomain.toLowerCase().replace(/^www\./, '') === normalizedDomain));
    if (domainMatch) return domainMatch;
  }
  const normalizedName = normalizeSearchText(name);
  return candidates.find(candidate => (
    normalizeSearchText(candidate.display_name) === normalizedName
    || candidate.aliases!.some(alias => normalizeSearchText(alias) === normalizedName)
  )) || candidates[0];
}
