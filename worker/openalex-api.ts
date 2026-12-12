import type { WorkerEnv } from './env.ts';
import type { OpenAlexBudget, OpenAlexTier, UpstreamError } from './provider-runtime.ts';

export type { OpenAlexWork } from '../src/services/adapters/open-alex-types.ts';

import { sha256 } from './ai-explanation.ts';
import { callerSubject } from './caller-quota.ts';
import { allowedOrigins, corsHeaders, json } from './http.ts';
import {
  boundedText,
  canonicalCacheKey,
  fetchJsonWithTimeout,
  fetchWithDeadline,
  numberOrNull,
  observeOpenAlexBudget,
  OPENALEX_CALLS,
  openAlexRefusal,
  reserveOpenAlexBudget,
  serveCached,
  SOURCE_UPSTREAM_TIMEOUT_MS,
} from './provider-runtime.ts';
import { reserveRequestQuota } from './request-quota-ledger.ts';

const OPENALEX_CACHE_SECONDS = 6 * 60 * 60;
// A work OpenAlex has not indexed is an answer. The author lookup in
// `src/services/open-alex-service.ts` asks for its paper's work, and for 51 of 56
// slow author links measured on 2026-09-07 that work was not indexed, so every
// click on an author of the same paper billed the same 404 again. An hour lets a
// newly indexed work show up the same day.
const OPENALEX_NOT_FOUND_CACHE_SECONDS = 60 * 60;
// The edge cache above is per data centre, so every location asks OpenAlex the
// same questions again. On launch day (2026-10-21) the day's ceiling ran out of
// units while two `/health/openalex` readings showed the key with a quarter of
// its dollars left -- the inference from them, not a measurement of the relay,
// is that the ledger refused before the money ran out (PAP-86). So an answer
// is also kept in KV, which every location reads: a day for an answer, the
// hour the edge keeps for a 404. The relay carries no identity -- an answer
// depends only on the canonical upstream parameters -- so there is nothing
// personal to keep apart. The store is NOTIFICATION_STORE under a prefix, as
// `ai-rewrite.ts` does, because no namespace of its own exists yet.
const OPENALEX_SHARED_CACHE_SECONDS = 24 * 60 * 60;
// The nightly harvest's own answers are kept two hours. Readers ask for other
// fields and page sizes than its listings and batches, and its daily listings
// name the day (`windowFilter` in paper-sources.ts), so the next night asks
// for other URLs. Two hours cover a step the Workflow retries: an author
// step's sixth attempt starts about 81 minutes after its first when each one
// times out (`AUTHOR_STEP` in paper-harvest.ts). A run a new follow starts
// keeps the day: when the follow came before that night's run reaches its
// lane, the nightly run asks for the same first page later the same UTC day.
// From 2026-11-29 to 2026-12-05, writes between 02:00
// and 05:00 UTC were 9.0 GB of the 9.35 GB written to this namespace, and the
// 7,363 reads in those hours found 313 entries. Kept a day, the night's
// writes held about 1.3 GB of the namespace's 2.5-2.8 GB; Workers Paid
// includes 1 GB.
const OPENALEX_NIGHTLY_SHARED_CACHE_SECONDS = 2 * 60 * 60;
const OPENALEX_SHARED_PREFIX = 'openalex:v1:';
// The units one caller's misses may reserve in a UTC minute: a tenth of the
// minute's ceiling (OPENALEX_GLOBAL_MINUTE_LIMIT, 3000), so one address cannot
// spend the minute for every other reader. Thirty searches, or 300 card
// batches; people behind one NAT share it.
const OPENALEX_CALLER_MINUTE_UNITS = 300;
// And in a UTC day: a tenth of the day's cap (OPENALEX_GLOBAL_DAILY_LIMIT,
// 10,000). With the minute alone, one address reserved everything the day
// has outside the harvest's part in 19 minutes of one-unit lists, and search,
// enrichment, author pages and share pages had no OpenAlex until midnight
// (ENG-225). About 45 searches from the palette (22 units each: papers,
// authors, institutions, topics) or 1,000 card batches; an active reader's
// day, counted from what the web sends, is about 180 units (five such
// searches, five Explorer pages, a refresh of ten follows). People behind one
// NAT share it, and a spent share still gets every stored answer, lookups by
// id and the feed, which the store serves. Pablo authorized the day-long
// identifier this needs on 2026-11-23 (privacy.html).
const OPENALEX_CALLER_DAILY_UNITS = 1_000;
// Lookups by id cost no unit, so they had no allowance at all: each miss is
// still a call on PaperTok's key, a KV write and a reading filed with the
// day's ledger, without limit for anyone asking for random ids (ENG-223). One
// address's misses are now counted by the minute and by the day. The web's
// worst minute is about 60 (a sweep over a long byline's author cards, one
// lookup per author; citations opened in the reader), and a heavy session's
// total is 30 to 60: five times that minute, and 50 such sessions a day for
// the people who share an address. A miss only: an answer at the edge or in
// the shared store is served before anything is counted.
const OPENALEX_CALLER_MINUTE_LOOKUPS = 300;
const OPENALEX_CALLER_DAILY_LOOKUPS = 3_000;
// OpenAlex bills per call against a daily budget, so the browser can no longer
// hold the credential. These are the entities and parameters the app actually
// asks for; the URL is rebuilt from them rather than forwarded.
const OPENALEX_ENTITIES = new Set([
  'works',
  'authors',
  'institutions',
  'sources',
  'topics',
  'concepts',
  'publishers',
  'funders',
  'keywords',
  'autocomplete',
]);
const OPENALEX_PARAMS = [
  'filter',
  'search',
  'select',
  'sort',
  'page',
  'per-page',
  'per_page',
  'cursor',
  'group_by',
  'sample',
  'seed',
  'q',
];
// The client reads these to back off for as long as OpenAlex actually asks, so
// they are relayed and, because they are not simple response headers, exposed
// to the page. Without the expose header the browser hides them and the backoff
// silently falls back to a guess.
const OPENALEX_RATE_LIMIT_HEADERS = [
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-ratelimit-limit-usd',
  'x-ratelimit-remaining-usd',
];

// What a miss resolved to, before the asking origin is put on it. Identical
// misses in flight in this isolate share one of these (see `inFlight`), and a
// shared `Response` would have one body for several readers. A waiter checks
// a stored answer against its own cache policy and makes its own reservation
// if the first request's budget refused.
type RelayedAnswer = { status: number; body: string; headers: Headers; source: 'upstream' | 'shared' | 'budget' };

// A launch burst asks the same question from many tabs within the second it
// takes OpenAlex to answer the first. Each of those used to miss the edge,
// reserve its own units and make its own call. Keyed by the canonical cache
// URL; an entry leaves when its miss settles, so a failure is not shared with
// anyone who asks after it.
const inFlight = new Map<string, Promise<RelayedAnswer>>();

export function addOpenAlexCredentials(url: URL, env: WorkerEnv) {
  url.searchParams.set('mailto', 'app@papertok.io');
  if (env.OPENALEX_API_KEY) url.searchParams.set('api_key', env.OPENALEX_API_KEY);
  return url;
}

export function openAlexCitingWorksUrl(ids: string[], env: WorkerEnv) {
  const url = addOpenAlexCredentials(new URL('https://api.openalex.org/works'), env);
  url.searchParams.set('filter', `cites:${ids.join('|')}`);
  url.searchParams.set('sort', 'publication_date:desc');
  return url;
}

// Only a refusal of the key itself is worth asking again without it: a key that
// was rejected or whose budget is spent. A 404 or an outage answers the same
// without the key, and retrying a timeout doubled the wait.
const KEY_REFUSALS = new Set([401, 403, 429]);

export async function fetchOpenAlexJsonWithFallback<T = unknown>(url: URL, env: WorkerEnv, timeoutMs: number) {
  try {
    return await fetchJsonWithTimeout<T>(url, { headers: { accept: 'application/json' } }, timeoutMs);
  } catch (error) {
    if (!KEY_REFUSALS.has(Number((error as UpstreamError)?.status)) || !env.OPENALEX_API_KEY || !url.searchParams.has('api_key')) throw error;
    const anonymousUrl = new URL(url);
    anonymousUrl.searchParams.delete('api_key');
    return fetchJsonWithTimeout<T>(anonymousUrl, { headers: { accept: 'application/json' } }, timeoutMs);
  }
}

/** The longest parameter value the relay forwards; a longer one is dropped. */
const OPENALEX_PARAM_MAX_LENGTH = 2_000;

// A longer filter is dropped by the relay. A value too long even on its own cannot be requested.
export function openAlexFilterBatches(key: string, values: string[], perFilter: number) {
  const batches: string[][] = [];
  let length = 0;
  for (const value of values) {
    const single = key.length + 1 + value.length;
    if (single > OPENALEX_PARAM_MAX_LENGTH) continue;
    const batch = batches.at(-1);
    if (batch && batch.length < perFilter && length + 1 + value.length <= OPENALEX_PARAM_MAX_LENGTH) {
      batch.push(value);
      length += 1 + value.length;
    } else {
      batches.push([value]);
      length = single;
    }
  }
  return batches;
}

// Rebuilds the upstream URL from an entity allowlist and a parameter allowlist.
// Nothing the caller sends reaches OpenAlex verbatim -- in particular an
// `api_key` in the query is dropped, so a caller cannot spend someone else's
// budget or pin a key of their own.
function openAlexTargetUrl(pathname: string, searchParams: URLSearchParams) {
  const [entity, ...idSegments] = pathname.slice('/openalex/'.length).split('/');
  if (!OPENALEX_ENTITIES.has(entity)) return null;

  const id = idSegments.join('/');
  // `works/doi:10.1016/j.x` legitimately carries a slash, so the id is matched
  // as a whole. A raw `../` never arrives -- the URL parser resolves it before
  // this route sees it -- but a percent-encoded one does, so the check runs on
  // the decoded form. A real identifier decodes to something without `..`.
  if (id) {
    if (!/^[A-Za-z0-9._:%|,\-/]{1,240}$/.test(id)) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(id);
    } catch {
      return null;
    }
    if (decoded.includes('..')) return null;
  }

  const url = new URL(`https://api.openalex.org/${entity}${id ? `/${id}` : ''}`);
  for (const name of OPENALEX_PARAMS) {
    const value = searchParams.get(name);
    if (value === null || value.length > OPENALEX_PARAM_MAX_LENGTH) continue;
    // Trimmed here, and the cache key is then read back off this URL. The two used
    // to disagree -- the key trimmed, the upstream URL did not -- so `filter=x`
    // and `filter=%20x%20` collided on one entry for six hours, and a spoofable
    // Origin let that entry be seeded from outside. An all-whitespace value is
    // dropped rather than sent empty, so it collides with sending nothing, which
    // is what it means.
    const trimmed = value.trim();
    if (trimmed) url.searchParams.set(name, trimmed);
  }
  return url;
}

// The headers every relayed answer carries, before the asking origin is known.
function relayHeaders(upstream?: Pick<Response, 'headers'>) {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  const exposed = [];
  for (const name of OPENALEX_RATE_LIMIT_HEADERS) {
    const value = upstream?.headers.get(name);
    if (value) {
      headers.set(name, value);
      exposed.push(name);
    }
  }
  if (exposed.length > 0) headers.set('access-control-expose-headers', exposed.join(', '));
  return headers;
}

function cacheControl(status: number) {
  return status === 404
    ? `public, max-age=300, s-maxage=${OPENALEX_NOT_FOUND_CACHE_SECONDS}`
    : `public, max-age=300, s-maxage=${OPENALEX_CACHE_SECONDS}, stale-while-revalidate=86400`;
}

// The one origin-dependent header, put on for whoever is asking now, the way
// `serveCached` does for an edge hit -- except that the relayed rate-limit
// headers stay exposed beside `retry-after`, which `corsHeaders` alone would
// replace.
function forOrigin(answer: RelayedAnswer, origin: string, env: WorkerEnv) {
  const headers = new Headers(answer.headers);
  const exposed = headers.get('access-control-expose-headers');
  for (const [name, value] of Object.entries(corsHeaders(origin, env))) headers.set(name, value);
  if (exposed && headers.has('access-control-allow-origin')) {
    headers.set('access-control-expose-headers', [...new Set(['retry-after', ...exposed.split(',').map(name => name.trim())])].join(', '));
  }
  return new Response(answer.body, { status: answer.status, headers });
}

function openAlexStore(env: WorkerEnv) {
  return env.NOTIFICATION_STORE?.getWithMetadata ? env.NOTIFICATION_STORE : null;
}

// A raw filter of fifty topics or forty arXiv URLs is longer than KV's
// 512-byte key limit, so the canonical URL is hashed.
async function sharedKey(cacheKey: Request) {
  return `${OPENALEX_SHARED_PREFIX}${await sha256(cacheKey.url)}`;
}

// A store that cannot be read is a miss, not an outage: the relay still has
// OpenAlex to ask.
async function readShared(env: WorkerEnv, key: string) {
  const store = openAlexStore(env);
  if (!store) return null;
  try {
    const stored = await store.getWithMetadata<{ status?: unknown }>(key, { type: 'text' });
    const status = Number(stored.metadata?.status);
    if (stored.value === null || (status !== 200 && status !== 404)) return null;
    return { status, body: stored.value };
  } catch {
    return null;
  }
}

// The edge cache is not guaranteed outside a request to the zone, as in the
// paper harvest's Workflow. A read that fails there is a miss, and a failed
// copy is one more store read later; neither is a failed answer.
async function matchAtEdge(cacheKey: Request) {
  try {
    return await caches.default.match(cacheKey);
  } catch {
    return undefined;
  }
}

async function putAtEdge(cacheKey: Request, response: Response) {
  try {
    await caches.default.put(cacheKey, response);
  } catch {
    // The shared store still has it.
  }
}

async function writeShared(env: WorkerEnv, key: string, status: number, body: string, nightly: boolean) {
  const store = openAlexStore(env);
  if (!store) return;
  try {
    await store.put(key, body, {
      expirationTtl: status === 404 ? OPENALEX_NOT_FOUND_CACHE_SECONDS
        : nightly ? OPENALEX_NIGHTLY_SHARED_CACHE_SECONDS : OPENALEX_SHARED_CACHE_SECONDS,
      metadata: { status },
    });
  } catch {
    // A missed write costs one future call.
  }
}

// The filter keys that name works by identifier. A list filtered only by them
// is a lookup of known papers, not a query.
const IDENTIFIER_FILTER_KEYS = new Set(['doi', 'openalex', 'ids.openalex', 'locations.landing_page_url']);

function filterClauses(filter: string) {
  return filter.split(',').filter(Boolean).map(clause => {
    const separator = clause.indexOf(':');
    return separator < 0
      ? { key: clause, value: '' }
      : { key: clause.slice(0, separator), value: clause.slice(separator + 1) };
  });
}

/**
 * What a miss is billed and which tier it spends, read off the URL about to be
 * sent, the same URL the cache key is read from. Billing: a search is ten list
 * calls, a list one, an entity by id or DOI nothing (`OPENALEX_CALLS`); the
 * autocomplete endpoint's second segment names a type, not an entity. Tier:
 * - essential: one work by identifier (`per-page=1`), a paper being opened;
 * - enrichment: known works by identifier, the cards already on screen;
 * - exploration: a graph expansion (`select=id,ids`), every search, and any
 *   shape not listed here, so a request the rules do not know stops early
 *   rather than spending late. The feed's lanes are among them: the paper
 *   harvest asks for those, and its misses spend `feed` (`relayMiss`).
 * No header or parameter from the client is read, so a cached bundle gets its
 * tier from what it asks for, and one URL always has one tier for a reader. A
 * scripted caller can shape a URL to look essential: the ceiling is the
 * frontier.
 */
export function openAlexCostFor(target: URL): OpenAlexBudget {
  const [entity, id] = target.pathname.slice(1).split('/');
  if (id && entity !== 'autocomplete') return { units: OPENALEX_CALLS.entity, tier: 'essential', kind: 'entity' };
  const filter = target.searchParams.get('filter') || '';
  if (target.searchParams.has('search') || /\.search[.:]/.test(filter)) {
    return { units: OPENALEX_CALLS.search, tier: 'exploration', kind: 'search' };
  }
  const list = (tier: OpenAlexTier): OpenAlexBudget => ({ units: OPENALEX_CALLS.relay, tier, kind: 'list' });
  if (entity !== 'works') return list('exploration');
  const clauses = filterClauses(filter);
  const named = (keys: Set<string>, clause: { key: string; value: string }) => (
    keys.has(clause.key) && clause.value !== '' && !clause.value.startsWith('!')
  );
  if (clauses.length > 0 && clauses.every(clause => named(IDENTIFIER_FILTER_KEYS, clause))) {
    if (target.searchParams.get('select') === 'id,ids') return list('exploration');
    const perPage = target.searchParams.get('per-page') ?? target.searchParams.get('per_page');
    return list(perPage === '1' ? 'essential' : 'enrichment');
  }
  return list('exploration');
}

// Who asks the relay, beside the harvest: a reader over the network, an AI
// client through the MCP server, or a route that has verified an account.
type Asker = 'reader' | 'agent' | 'account';

async function refused(response: Response): Promise<RelayedAnswer> {
  return { status: response.status, body: await response.text(), headers: response.headers, source: 'budget' };
}

// The caller's ledger subjects for the minute and the day of `now`, under a
// namespace, or null without a caller address or the secret.
async function callerWindows(request: Request, env: WorkerEnv, namespace: string, now: string) {
  const [minute, day] = await Promise.all([
    callerSubject(request, env, `${namespace}:${now.slice(0, 16)}`),
    callerSubject(request, env, `${namespace}:${now.slice(0, 10)}`),
  ]);
  return minute && day ? { minute, day } : null;
}

/**
 * One lookup by id of the caller's allowances, the day's as the subject and
 * the minute's as its part, in one transaction of a ledger object of the
 * lookups' own, so counting them does not queue behind, or ahead of, the
 * day's budget. The day has 16 such objects and a caller's first hex digit
 * names its own, so a flood of refused lookups from some addresses slows or
 * fails one object in sixteen rather than every reader's lookups. Only the
 * caller is counted (`globalAmount: 0`), and each object is cleared with the
 * ledger's three-day retention. Null when
 * accepted. A lookup now waits for the ledger and stops without it, as every
 * billed miss does: a ledger that throws is answered like one that cannot
 * answer.
 */
async function refuseLookup(env: WorkerEnv, now: string, caller: { minute: string; day: string }) {
  const reading = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
    periodKey: `openalex-lookups:day:${now.slice(0, 10)}:${caller.day[0]}`,
    subject: caller.day,
    subjectLimit: OPENALEX_CALLER_DAILY_LOOKUPS,
    part: { subject: caller.minute, limit: OPENALEX_CALLER_MINUTE_LOOKUPS },
    // The ledger requires a ceiling; with nothing spent against it, it is never read.
    globalLimit: OPENALEX_CALLER_DAILY_LOOKUPS,
    globalAmount: 0,
  }).catch(() => {
    // A fixed code: the ledger's error is not written to the log.
    console.warn(JSON.stringify({ route: '/openalex', code: 'LOOKUP_LEDGER_UNAVAILABLE' }));
    return { accepted: false, code: 'QUOTA_LEDGER_UNAVAILABLE', scope: undefined };
  });
  // A lookup is a paper or a profile being opened, the tier a billed one spends.
  return reading.accepted ? null : openAlexRefusal(env, '', reading, 'essential', reading.scope === 'user');
}

function acceptsList(harvest: HarvestAsk | null, status: number, body: string) {
  return status !== 200 || harvest?.canCacheList?.(body) !== false;
}

// An edge miss: the shared store first, then -- and only then -- a reservation
// and the call. Resolves without an origin so that everyone waiting on the
// same miss can put their own on.
async function relayMiss(request: Request, target: URL, cacheKey: Request, env: WorkerEnv, harvest: HarvestAsk | null, asker: Asker): Promise<RelayedAnswer> {
  const key = await sharedKey(cacheKey);
  const shared = await readShared(env, key);
  if (shared && acceptsList(harvest, shared.status, shared.body)) {
    const headers = relayHeaders();
    headers.set('cache-control', cacheControl(shared.status));
    await putAtEdge(cacheKey, new Response(shared.body, { status: shared.status, headers }));
    return { ...shared, headers, source: 'shared' };
  }

  // One instant for the reservation and the reading this answer brings, so
  // both name the same day's ledger even when the call crosses midnight.
  const now = new Date().toISOString();
  const cost = openAlexCostFor(target);
  // The harvest spends its own share of the day whatever it asks for, so the
  // shares closed by readers' searches and card batches do not stop it.
  if (harvest) {
    cost.tier = 'feed';
    cost.part = harvest.part;
    cost.newFollow = harvest.newFollow;
  } else if (asker === 'agent') {
    cost.tier = 'exploration';
  }
  const lookup = cost.kind === 'entity';
  // A lookup by id spends one of its caller's own. An account's route has
  // charged the account for its lookups and has no address to charge;
  // anything it asks that is billed needs a caller, like any billed miss.
  if (!harvest && !(lookup && asker === 'account')) {
    // A reader's miss also spends the caller's own allowances for the minute
    // and the day: a billed one in the same transaction as the shared minute
    // and day, a lookup by id in a ledger object of its own.
    const caller = await callerWindows(request, env, lookup ? 'openalex-lookups' : 'openalex', now);
    if (!caller) return refused(json({ code: 'PROVIDER_QUOTA_NOT_CONFIGURED' }, 503, { 'cache-control': 'no-store' }));
    if (lookup) {
      const refusal = await refuseLookup(env, now, caller);
      if (refusal) return refused(refusal);
    } else {
      cost.part = { subject: caller.minute, limit: OPENALEX_CALLER_MINUTE_UNITS };
      cost.secondPart = { subject: caller.day, limit: OPENALEX_CALLER_DAILY_UNITS };
    }
  }
  if (cost.units > 0) {
    // A ledger the harvest cannot reach answers it as one that cannot answer,
    // with nothing sent to OpenAlex: the harvest tells that from OpenAlex
    // failing (paper-sources.ts `askRoute`). A reader's request still fails
    // as the router answers any other throw.
    const budget = await reserveOpenAlexBudget(env, '', cost, now).catch((error: unknown) => {
      if (!harvest) throw error;
      console.warn('OpenAlex ledger unreachable for the harvest', error);
      return { error: json({ code: 'PROVIDER_QUOTA_NOT_CONFIGURED' }, 503, { 'cache-control': 'no-store' }) };
    });
    if (budget.error) return refused(budget.error);
  }

  const upstream = await fetchWithDeadline(addOpenAlexCredentials(target, env), {
    headers: { accept: 'application/json' },
  });
  const body = await upstream.text();
  const headers = relayHeaders(upstream);
  // Every answer reports the key's day, a free lookup's and a refusal's too:
  // a refusal reporting nothing left closes the ledger at once.
  const observed = observeOpenAlexBudget(env, now, upstream.headers);

  // A refusal is relayed with its own status and its own `retry-after`, because
  // flattening it into a 502 would leave the client guessing how long to wait --
  // and since February 2026 that wait can be most of a day.
  if ((!upstream.ok && upstream.status !== 404) || !acceptsList(harvest, upstream.status, body)) {
    headers.set('cache-control', 'no-store');
    await observed;
    return { status: upstream.status, body, headers, source: 'upstream' };
  }

  headers.set('cache-control', cacheControl(upstream.status));
  // The shared store first: the units are spent, and it is what saves them
  // everywhere else. The edge copy only saves this location a store read.
  await Promise.all([writeShared(env, key, upstream.status, body, harvest !== null && !harvest.newFollow), observed]);
  await putAtEdge(cacheKey, new Response(body, { status: upstream.status, headers }));
  return { status: upstream.status, body, headers, source: 'upstream' };
}

export function handleOpenAlex(request: Request, env: WorkerEnv) {
  return relayOpenAlex(request, env, null, 'reader');
}

/**
 * The relay as a route that has verified an account asks it in-process for a
 * lookup by id (the paper store's lookups of liked papers, the author metrics'
 * identifiers). The request carries no address, and the route's own allowance
 * for the account bounds what it asks, so the lookup is not counted against a
 * caller. A billed request is refused, as any request without a caller is.
 */
export function handleAccountOpenAlex(request: Request, env: WorkerEnv) {
  return relayOpenAlex(request, env, null, 'account');
}

/**
 * The relay as the MCP server asks it in-process for an AI client: a reader's
 * request, the caller's allowance included, except that a billed miss spends
 * the lowest tier, `exploration`, whatever it asks for. ENG-91 puts agents
 * there, so they stop before readers' cards and opened papers do.
 */
export function handleAgentOpenAlex(request: Request, env: WorkerEnv) {
  return relayOpenAlex(request, env, null, 'agent');
}

// What a billed harvest miss spends: the new follows' share for a run a new
// follow started, otherwise the nightly run's, and the part of it a lane names.
export type HarvestAsk = Pick<OpenAlexBudget, 'part' | 'newFollow'> & { canCacheList?: (body: string) => boolean };

/**
 * The relay as the paper harvest asks it in-process: the same validation,
 * cache keys, shared store and reading, but a billed miss reserves the
 * harvest's share of the day (`feed`, `OPENALEX_HARVEST_DAILY_UNITS`) that
 * `ask` names rather than a reader's tier.
 */
export function handleHarvestOpenAlex(request: Request, env: WorkerEnv, ask: HarvestAsk = {}) {
  return relayOpenAlex(request, env, ask, 'reader');
}

export class OpenAlexUnavailable extends Error {}

export function shortOpenAlexWait(response: Response) {
  const wait = Number(response.headers.get('retry-after'));
  return response.status === 429 && wait > 0 && wait <= 60 ? wait : 0;
}

async function relayOpenAlex(request: Request, env: WorkerEnv, harvest: HarvestAsk | null, asker: Asker) {
  const requestUrl = new URL(request.url);
  const origin = request.headers.get('origin') || '';
  if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);

  const target = openAlexTargetUrl(requestUrl.pathname, requestUrl.searchParams);
  if (!target) return json({ code: 'INVALID_OPENALEX_REQUEST' }, 400, corsHeaders(origin, env));

  // The key's path and query are both read off the rebuilt target, before the
  // credentials are added. `/openalex/works/?q` sends the same upstream URL as
  // `/openalex/works?q`; keyed by the raw path, it bought a second entry, a
  // second reservation and a second call.
  const cacheKey = canonicalCacheKey(
    { url: `https://papertok.internal/openalex${target.pathname}` },
    Object.fromEntries(target.searchParams),
  );
  const cached = await matchAtEdge(cacheKey);
  if (cached && (cached.status !== 200 || harvest?.canCacheList?.(await cached.clone().text()) !== false)) {
    return serveCached(cached, origin, env);
  }

  // A request joins a miss in flight whatever its own tier: joining spends no
  // unit. It does not take that miss's budget refusal, because one URL can be
  // asked under two tiers -- the harvest spends `feed` and an agent
  // `exploration` where a reader spends the URL's own, and two of the
  // harvest's lanes can spend two shares or parts of it -- and a reader's
  // closed tier used to end a harvest run's enrichment. Whoever waited on a
  // refused miss starts again under its own tier, one at a time, so a URL
  // still has at most one reservation and one call in flight. OpenAlex's own
  // refusal is its answer and is shared. The `finally` below removes an entry
  // before its waiters resume, so a waiter turned away finds the next miss or
  // none, never the same one again.
  for (let pending = inFlight.get(cacheKey.url); pending; pending = inFlight.get(cacheKey.url)) {
    const answer = await pending;
    if (answer.source === 'budget') continue;
    if (answer.source === 'shared' && !acceptsList(harvest, answer.status, answer.body)) continue;
    return forOrigin(answer, origin, env);
  }
  const pending = relayMiss(request, target, cacheKey, env, harvest, asker).finally(() => inFlight.delete(cacheKey.url));
  inFlight.set(cacheKey.url, pending);
  return forOrigin(await pending, origin, env);
}

// OpenAlex reports the remaining daily budget on every response. With the quota
// now denominated in money, that number is worth being able to read directly
// instead of inferring it from a feed that stopped working.
export async function checkOpenAlexHealth(env: WorkerEnv) {
  const base = { provider: 'openalex', configured: Boolean(env.OPENALEX_API_KEY) };
  try {
    const url = addOpenAlexCredentials(new URL('https://api.openalex.org/works'), env);
    url.searchParams.set('per-page', '1');
    url.searchParams.set('select', 'id');
    const response = await fetchWithDeadline(url, { headers: { accept: 'application/json' } }, SOURCE_UPSTREAM_TIMEOUT_MS);
    const budget = {
      limitUsd: numberOrNull(response.headers.get('x-ratelimit-limit-usd')),
      remainingUsd: numberOrNull(response.headers.get('x-ratelimit-remaining-usd')),
      remainingCalls: numberOrNull(response.headers.get('x-ratelimit-remaining')),
      resetSeconds: numberOrNull(response.headers.get('x-ratelimit-reset')),
    };
    if (response.ok) return { ...base, available: true, status: 200, code: '', budget };
    const payload = await response.json<{ error?: unknown; message?: unknown }>().catch(() => null);
    return {
      ...base,
      available: false,
      status: response.status,
      code: boundedText(payload?.error, 80) || `OPENALEX_HTTP_${response.status}`,
      message: boundedText(payload?.message, 200),
      budget,
    };
  } catch (error) {
    return {
      ...base,
      available: false,
      status: null,
      code: 'OPENALEX_UNREACHABLE',
      message: boundedText((error as UpstreamError)?.message, 160),
      budget: null,
    };
  }
}
