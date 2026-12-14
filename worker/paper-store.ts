import type { BloomFilter } from 'bloomfilter';
import { mergeConferenceMarks } from '../src/models/paper-evidence.ts';
import type { Paper, PaperFollowMatch } from '../src/models/paper.ts';
import type { OpenAlexWork } from '../src/services/adapters/open-alex-types.ts';
import type { WorkerEnv } from './env.ts';
import type { QuotaPart } from './request-quota-ledger.ts';
import type { FeedTimings } from './feed-timings.ts';

import { PaperBuilder, isJournalRecord } from '../src/services/paper-builder.ts';
import { isFeedPublication, isFeedPublicationType } from '../src/services/feed-publication-rules.ts';
import { hasUsableAIAbstract } from '../src/utils/ai-explanation-access.ts';
import { opensAsFrontMatter } from '../src/utils/open-alex-abstract.ts';
import { normalizeDoi } from '../src/utils/public-navigation.ts';
import { openAlexIsJournalArticle } from '../src/utils/publication-status.ts';
import { isPlaceholderPaperTitle } from '../src/utils/paper-display-title.ts';
import { getAllLeafCategories, getArxivArchiveArea } from '../src/data/category-taxonomy.ts';
import { hasSeenPaper, readFeedSeenFilter } from '../src/utils/seen-paper-filter.ts';
import { entityLane, servedFollows } from '../src/utils/follow-lanes.ts';
import { FOLLOWED_JOURNAL_WORK_TYPES } from '../src/utils/following.ts';
import { ARXIV_FEED_AREAS, givesArxivCategories, isArxivCategory } from '../src/services/arxiv-records.ts';
import { MAX_LIMIT as LEDGER_MAX_LIMIT, reserveRequestQuota } from './request-quota-ledger.ts';
import { isKeywordLane } from './keyword-lanes.ts';
import { feedCaches } from './feed-cache.ts';
import { lexicalProfile, lexicalSimilarity, lexicalTerms, lexicalWeighting, unpackLexicalTerms } from './lexical-terms.ts';
import type { LexicalVector } from './lexical-terms.ts';

// The paper corpus: every source the feed reads, harvested once a day
// (paper-harvest.ts), merged into one row per paper, enriched and embedded
// once, and served from D1 instead of one request per reader, page and source.
// Ranking compares int8 vectors in the Worker over the asked lanes' recent rows;
// Vectorize's included allowance on Workers Paid (10M stored dimensions) holds
// fewer papers than one week.

export const EMBEDDING_MODEL = '@cf/qwen/qwen3-embedding-0.6b';
export const EMBEDDING_DIMENSIONS = 1024;
// The leading dimensions kept of each vector. The model is trained so a prefix
// of its vector is an embedding of its own (Matryoshka), and a quarter of it
// is a quarter of what a page reads from D1 and compares.
export const STORED_DIMENSIONS = 256;
export type EmbeddingEnv = {
  // Optional so test doubles of the binding that only convert PDFs still type-check.
  AI?: { run?: (model: string, input: { text: string[] }) => Promise<{ data?: number[][] }> };
};

// Papers published longer ago than this leave the corpus, unless a reader's
// like keeps them (KEEP_LIKED_DAYS); the feed never ranks further back.
export const CORPUS_DAYS = 90;
// A liked paper the feed ranks by stays this long after a reader last did.
export const KEEP_LIKED_DAYS = 30;
export const FEED_CANDIDATE_LIMIT = 4_000;
// A paper filed in a lane at least this long after its date was filed late:
// one filed within a few days of its date (arXiv's weekend announcements run
// to about four) is still near the lane's top by date, where its limit does
// not reach it (`evictExpired`). arXiv's listing of a paper first submitted
// longer ago is a revision, not an arrival (`harvestArxivPage`).
export const LATE_ARRIVAL_DAYS = 7;
// A paper filed late stays in its lane past the lane's FEED_CANDIDATE_LIMIT
// newest by date for this long after it was filed: it is still on the pages
// that go day by day (`daily`) for two weeks, and then the limit takes it.
const LATE_ARRIVAL_KEPT_DAYS = 14;
// The feed's page of corpus cards (FeedContext's PAGE_SIZE), and a request's
// page when it names none.
const FEED_PAGE_SIZE = 15;
// Broad area candidates supplement the requested categories without taking
// their retrieval budget. This bounds work, not the composition of a page.
const AREA_CANDIDATE_LIMIT = 800;
const FEED_MAX_CATEGORIES = 12;
// An exact request's own categories, beside the leaves of the areas it asks
// for whole, which have no limit but the taxonomy's 14 areas.
const FEED_MAX_EXACT_CATEGORIES = 20;
const FEED_MAX_AREAS = 14;
const FEED_MAX_POSITIVES = 24;
const FEED_MAX_EXCLUDED = 200;
const DIVERSITY_POOL = 500;
const DIVERSITY_RANKS = 150;
const DIVERSITY_WEIGHT = 0.3;
const NEGATIVE_SIMILARITY_THRESHOLD = 0.75;
const NEGATIVE_WEIGHT = 0.5;
const FEED_MAX_PAGE_SIZE = 30;
// Notable papers a page adds: the app asks for one place per sampled spacing
// (sampleNotableEvery) plus two spares, and this is the most the Worker adds.
const FEED_MAX_NOTABLE = 5;
const FEED_MAX_PAGE = 100;
const DEFAULT_FEED_USER_MINUTE_LIMIT = 60;
const DEFAULT_FEED_GLOBAL_MINUTE_LIMIT = 2_000;
const EMBED_BATCH = 32;
const EMBED_TEXT_CHARS = 2_000;
// A card names a few authors; a 2,000-author collaboration paper would be
// ~150K characters of them in every row and every response.
const STORED_AUTHORS = 50;
// Workers AI gives 10,000 neurons a day; this model costs 1,075 per million
// input tokens (pricing page, 2026-10-22), so 7.5M estimated tokens keeps the
// store inside the free allocation with room for the PDF conversions.
const DEFAULT_EMBEDDING_DAILY_TOKEN_LIMIT = 7_500_000;
const EMBEDDING_TOKENS_PER_UNIT = 1_000;
// Shares of the day's limit for what readers start, so the daily run keeps the
// rest. One reader's lookups of liked papers (paper-feed.ts): seven lookups of
// ten long papers; on the harvest's subject, a review estimated that one
// account's lookups could spend a 60M-token day (the ceiling while a backlog
// is embedded) in about 143 minutes. All
// readers together: accounts are free to make, so shares of 50,000 each add up
// to the whole day without a cap of their own. A fixed number rather than a
// fraction of the day keeps the daily run its share at the 7.5M the free
// allocation gives. The runs new follows start, together: no reader
// is recorded with them, and each of the 20 new lanes a reader's runs may
// harvest a day can bring a few hundred papers; what they leave waits for the
// daily run.
const READER_EMBEDDING_DAILY_TOKENS = 50_000;
const READERS_EMBEDDING_DAILY_TOKENS = 1_500_000;
const FOLLOW_RUNS_EMBEDDING_DAILY_TOKENS = 1_500_000;
// Similarity orders the page; recency only separates near ties, so a reader
// with likes still sees this week's papers ahead of last month's lookalikes.
// Relevance order is for a reader whose views lean older: no recency at all.
// Daily order goes day by day by arrival (`rankCandidates`), and within a day
// by similarity alone, then by publication date.
const RECENCY_WEIGHT = { recent: 0.15, relevance: 0, daily: 0 } as const;
// How much of a paper's stored quality score (`work_quality.score`, at most
// 0.05) its rank score takes: at most 0.02, against the 0.15 a paper published
// now takes for recency. At the whole score the newest papers, whose authors
// OpenAlex has seldom indexed yet (23% of those under two days old had a score
// on 2026-11-24, 84% of those four to seven days old), left the first pages of
// a reader without likes: 218 of the 360 first-45 places of eight lanes changed
// paper, against 46 at this weight (ENG-239).
const QUALITY_WEIGHT = 0.4;
const RECENCY_HALF_LIFE_DAYS = 7;
const DAY_MS = 86_400_000;

export class PaperStoreError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export type StoreEnv = Pick<WorkerEnv, 'PAPER_STORE' | 'REQUEST_QUOTA_LEDGER' | 'EMBEDDING_DAILY_TOKEN_LIMIT' | 'LEXICAL_RANKING'> & EmbeddingEnv;

/**
 * The hybrid ranker prototype (worker/lexical-terms.ts), off unless set.
 * `index` stores each paper's terms with its vector and fills them in for the
 * vectors stored without them; `hybrid` does that and also ranks a page that
 * has likes by the embedding and the terms together. Both need migration 0017.
 * Any other value is off: the store then neither reads nor writes
 * `work_vectors.terms`, and ranks as it did before the prototype.
 */
export function lexicalRanking(env: Pick<StoreEnv, 'LEXICAL_RANKING'>) {
  return env.LEXICAL_RANKING === 'index' || env.LEXICAL_RANKING === 'hybrid' ? env.LEXICAL_RANKING : 'off';
}

/** A paper a source returned, and the lanes that source listed it under. */
export interface Harvested { paper: Partial<Paper>; lanes: string[] }

const text = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
export const daysFromNow = (days: number, now = Date.now()) => new Date(now + days * DAY_MS).toISOString();

export function database(env: Pick<StoreEnv, 'PAPER_STORE'>) {
  if (!env.PAPER_STORE) throw new PaperStoreError('PAPER_STORE_UNAVAILABLE', 503);
  return env.PAPER_STORE;
}

/** The vector's leading STORED_DIMENSIONS as a unit vector of int8 components scaled by 127, the stored form. */
export function quantize(values: number[]) {
  const kept = values.slice(0, STORED_DIMENSIONS);
  const norm = Math.hypot(...kept) || 1;
  return Int8Array.from(kept, value => Math.round((value / norm) * 127));
}

// A hex digit's value: `0`-`9` keep their low four bits, and `A`-`F` and
// `a`-`f` (bit 6 set) add nine to theirs.
const hexDigit = (code: number) => (code & 15) + (code >> 6) * 9;

export function readVector(value: unknown) {
  // `hex(embedding)` (`readVectors`): two characters a byte, wrapped to int8
  // by the array as the unsigned bytes below are.
  if (typeof value === 'string') {
    const vector = new Int8Array(value.length >> 1);
    for (let index = 0; index < vector.length; index += 1) {
      vector[index] = (hexDigit(value.charCodeAt(2 * index)) << 4) | hexDigit(value.charCodeAt(2 * index + 1));
    }
    return vector;
  }
  if (value instanceof ArrayBuffer) return new Int8Array(value);
  if (ArrayBuffer.isView(value)) return new Int8Array(value.buffer, value.byteOffset, value.byteLength);
  // D1 answers a BLOB as its unsigned bytes. The constructor wraps 128-255 to
  // -128 to -1, as a callback per byte would, at a twentieth of the CPU.
  return new Int8Array(value as number[]);
}

// A vector's terms read as `hex(terms)` (`LEXICAL_RANKING`): `hex(NULL)` is
// the empty string, a vector stored before its terms.
const termsOf = (value: string | undefined) => (value ? unpackLexicalTerms(readVector(value)) : null);

// Normalize once per ranking: MMR compares each candidate many times, and a
// vector cut by migration 0004 is no longer a unit vector. A loop gives the
// same quotients as `Float64Array.from` with a callback for about half the
// CPU, the largest part of ranking 4,000 candidates. The norm is Math.hypot's
// over the components given as an array-like (`Reflect.apply`, which
// TypeScript types for a typed array where `Math.hypot.apply` wants a
// number[]): the same norm, bit for bit, as spreading them, for about a third
// of the CPU. The square root of the sum of squares differs in the last bit
// for some vectors, which can swap two candidates that tie.
export function unitVector(vector: Int8Array) {
  const norm: number = Reflect.apply(Math.hypot, null, vector) || 1;
  const unit = new Float64Array(vector.length);
  for (let index = 0; index < vector.length; index += 1) unit[index] = vector[index] / norm;
  return unit;
}

export function cosine(a: Float64Array, b: Float64Array) {
  let dot = 0;
  const dimensions = Math.min(a.length, b.length);
  for (let index = 0; index < dimensions; index += 1) {
    dot += a[index] * b[index];
  }
  return Math.max(-1, Math.min(1, dot));
}

// ─── Identity ───

const ARXIV_ID = /^(?:\d{4}\.\d{4,5}|[a-z-]+\/\d{7})$/;

// An old-style id names its archive only: math.GT/0309136 is math/0309136.
export function arxivIdOf(value: unknown) {
  const id = text(value).replace(/^arxiv:/i, '').replace(/v\d+$/, '').replace(/^([a-z-]+)\.[A-Z]{2}\//, '$1/');
  return ARXIV_ID.test(id) ? id : '';
}

/**
 * The keys a paper id the app holds (a liked or saved card's) can be found by:
 * the id the corpus served it under, and the identifier inside it.
 */
export function keysForPaperId(value: unknown) {
  const id = text(value).slice(0, 300);
  if (!id) return [];
  const keys = new Set([`id:${id.toLowerCase()}`]);
  const arxivId = arxivIdOf(id);
  if (arxivId) keys.add(`arxiv:${arxivId.toLowerCase()}`);
  const openAlex = id.match(/^(?:openalex:|https:\/\/openalex\.org\/)?(W\d+)$/i)?.[1];
  if (openAlex) keys.add(`id:openalex:${openAlex.toLowerCase()}`);
  const pmid = id.match(/^pmid:(\d{1,12})$/i)?.[1];
  if (pmid) keys.add(`pmid:${pmid}`);
  const doi = id.replace(/^doi:/i, '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  if (/^10\.\d{4,9}\//.test(doi)) keys.add(doi.toLowerCase());
  return [...keys];
}

// A title key (`<title>_<surname>`, `<title>~<token>`) is stored only for a
// title long enough to name one paper on its own. Stored keys join records for
// good, and a short or non-Latin title ("2024", "Editorial") would fold
// distinct papers together. Every other key holds a `:` or a DOI's `/`.
const TITLE_KEY = /^([a-z0-9]*)[_~][^:/]*$/;
const MIN_STORED_TITLE_KEY = 30;

function workKeys(paper: Paper) {
  const keys = PaperBuilder.identityKeys(paper).filter(key => (key.match(TITLE_KEY)?.[1].length ?? MIN_STORED_TITLE_KEY) >= MIN_STORED_TITLE_KEY);
  return [...new Set([`id:${paper.id.toLowerCase()}`, ...keys])];
}

// ─── Lanes ───

const LEAVES = getAllLeafCategories();
const LEAF_IDS = new Set(LEAVES.map(leaf => leaf.id));
// The economics working-paper series (paper-sources.ts), shown to a reader of
// any economics or finance category. Asked for alongside them, never as one:
// the series say a paper is economics, not which branch.
export const WORKING_PAPERS_LANE = 'series:working-papers';
const WORKING_PAPER_AREAS = new Set(['econ', 'q-fin']);
// The most-cited papers of a category published in each of the NOTABLE_YEARS
// years before the current UTC year (paper-sources.ts), filed under
// `notable:<category>`. A page that says what the reader has seen adds the
// ones the reader has not, for the app to place among the others
// (placeNotableCards, src/utils/feed-enrichment.ts) at the spacing
// sampleNotableEvery picks (Pablo, 2026-10-23).
export const NOTABLE_LANE_PREFIX = 'notable:';
export const NOTABLE_YEARS = 10;
/** The first day of the notable window: the listing asks from it, and a page reads none older. */
export const notableSince = (now = Date.now()) => `${new Date(now).getUTCFullYear() - NOTABLE_YEARS}-01-01`;
// A notable lane holds its weekly listing of 1,000, 100 of each of those ten
// years (NOTABLE_PER_YEAR in paper-sources.ts), or 2,000 for a leaf with two
// listings (OpenAlex's and ADS's or Europe PMC's), and, for 14 days, what
// dropped out of the two listings before it (`work_lanes.listed_until`), whatever else keeps the
// paper in the corpus (a like, its date, another lane). A page reads
// NOTABLE_READ_PER_YEAR of each of the ten years of each asked lane: a slice
// that moves on by that many rows each UTC day, taken modulo the year's own
// count n, so every row of a year is read within ceil(n / 25) days: four
// disjoint slices for a year of 100, eight for 200, overlapping ones for a
// year of 40 and every day for a year of two; a paper ADS listed waits for its
// enrichment first (`readNotableCandidates`). The candidates and vectors
// ranked per request are 250 a lane at most. Numbering the years reads every
// row of the lane's window from its index (about 1,000, or 2,000), once each,
// and the read returns each work id with whether the day's slice holds it, so
// that a paper of the lane outside the slice is not ranked from the reader's
// other lanes either. How many of them a reader sees is ENG-128's.
const NOTABLE_READ_PER_YEAR = 25;
// Journal articles of a whole area (paper-sources.ts `openalex-areas`), shown
// to a reader of any of its leaves, for the areas whose leaves the feed fills
// from arXiv, and for chemistry, whose leaves no source lists (its lane also
// holds ChemRxiv's preprints, `openalex-chemrxiv`): PubMed lists journal
// articles for every leaf of medicine and biology. A paper a leaf of
// its area holds leaves the area's lane (leaf-filing.ts), so it reaches that
// leaf's readers and no other's. Not statistics while its label covers
// OpenAlex's Decision Sciences (field 18): 147 of that field's 200 newest
// articles on 2026-10-23 were operations research and information systems,
// and most of the 44 in its statistics subfield bibliometrics and
// meta-analyses.
export const AREA_LANE_AREAS: readonly string[] = [...ARXIV_FEED_AREAS.filter(area => area !== 'stat'), 'chem'];
export const areaLane = (area: string) => `area:${area}`;
const AREA_LANES = new Set(AREA_LANE_AREAS.map(areaLane));
// The entities whose lanes hold papers only while a reader follows them: a
// paper names many, readers follow few, and no page reads the rest. Their
// unfollowed lanes held about 3.4M of the corpus's 4.2M lane rows (2026-10-24).
// A paper names one journal (`source:S…`, ENG-123), and few feeds hold one.
const PRUNED_ENTITY_LANE_KINDS = ['author', 'concept', 'institution', 'source'] as const;
// A journal's lane holds only the types its own listing asks for: an editorial
// or letter that an author's lane brings stays out of it, and a row the lane
// holds leaves it once a record or the enrichment gives it another type.
const fitsJournalLane = (paper: Partial<Paper>) => FOLLOWED_JOURNAL_WORK_TYPES.includes(paper.publicationType || '');
const isJournalLane = (lane: string) => lane.startsWith('source:');

// The OpenAlex authors, institutions, topics, concepts and journal a paper names, as lanes.
function namedEntityLanes(paper: Partial<Paper>) {
  const lanes = new Set<string>();
  for (const author of paper.authors || []) {
    if (typeof author === 'object') lanes.add(entityLane(author?.id));
  }
  for (const institution of paper.institutions || []) lanes.add(entityLane(institution?.id));
  for (const subject of [paper.primaryTopic, ...(paper.topics || []), ...(paper.concepts || [])]) lanes.add(entityLane(subject?.id));
  if (fitsJournalLane(paper)) lanes.add(entityLane(paper.venueId));
  lanes.delete('');
  return [...lanes];
}
const isFollowOnlyLane = (lane: string) => PRUNED_ENTITY_LANE_KINDS.some(kind => lane.startsWith(`${kind}:`));
/** The lanes a paper names that `recordLanes` files only while followed. */
const followOnlyLanes = (paper: Partial<Paper>) => namedEntityLanes(paper).filter(isFollowOnlyLane);

/**
 * Which of `lanes` readers follow, for `recordLanes`. Each write asks only for
 * the lanes its own papers name, not for the whole table: `followed_lanes`
 * holds every lane written in the last 14 days, up to about 60k rows at the
 * app's 4,000 writes a day, and every harvest page, follow run, like lookup
 * and enrichment step files papers.
 */
async function followedLanesAmong(db: D1Database, lanes: Iterable<string>) {
  const asked = [...new Set(lanes)];
  const followed = new Set<string>();
  for (let start = 0; start < asked.length; start += 500) {
    const { results } = await db.prepare('SELECT lane FROM followed_lanes WHERE lane IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(asked.slice(start, start + 500))).all<{ lane: string }>();
    results.forEach(row => followed.add(row.lane));
  }
  return followed;
}

/**
 * The lanes a paper belongs to by its own record, whichever source listed it:
 * its arXiv categories that are categories of the app, the OpenAlex topics it
 * names, and the OpenAlex authors, institutions, concepts and journal it
 * names that are in `followed`. Every reader of them shares these lanes, so a
 * paper is filed under them only inside the corpus window: an older one a
 * reader liked, or a lane that keeps listings kept, stays in the lanes it was
 * asked for.
 */
export function recordLanes(paper: Partial<Paper>, followed: ReadonlySet<string>) {
  const lanes = new Set<string>();
  if (paper.sources?.primary === 'arxiv' || paper.arxivId) {
    for (const category of [...(paper.allCategories || []), ...(paper.categories || [])]) {
      if (LEAF_IDS.has(category)) lanes.add(category);
    }
  }
  for (const lane of namedEntityLanes(paper)) lanes.add(lane);
  return [...lanes].filter(lane => followed.has(lane) || !isFollowOnlyLane(lane));
}

// ─── Writing ───

/**
 * The date a paper is windowed and ordered by, or '' when it has none. A date
 * past tomorrow is a print issue's, not the day the paper appeared (PubMed's
 * "2026 Dec", an OSTI report dated next year): it is no date at all, or it
 * would sort first in its lanes until it came.
 */
export function publishedOf(paper: Partial<Paper>, now = Date.now()) {
  for (const value of [paper.published, paper.publishedDate, paper.publicationDate]) {
    const time = Date.parse(text(value));
    if (Number.isFinite(time) && time <= now + DAY_MS) return new Date(time).toISOString();
  }
  return '';
}

// Transient fields describe one fetch or one reader, never the paper.
// `openAlex` is enrichment's copy of OpenAlex's answer, whose fields the app
// reads are already merged into the paper;
// `summary` repeats the abstract.
function storedPaper(paper: Paper): Paper {
  const stored = Object.fromEntries(Object.entries(paper).filter(([key]) => !key.startsWith('_') && key !== 'raw' && key !== 'openAlex' && key !== 'summary')) as Paper;
  if (stored.authors?.length > STORED_AUTHORS) stored.authors = stored.authors.slice(0, STORED_AUTHORS);
  return stored;
}

// The arXiv codes among a paper's categories, as its categories, or nothing
// when it has none. MeSH terms Europe PMC added beside them stay in
// `biomedicalTerms`. The primary stays only when it is one of the codes: the
// series lane's area key `econ` passes `isArxivCategory` but is no arXiv
// category.
function arxivCategoriesOf(paper: Paper): Pick<Paper, 'primaryCategory' | 'categories' | 'allCategories'> {
  const codes = (paper.categories ?? []).filter(isArxivCategory);
  return codes.length > 0
    ? { primaryCategory: codes.find(code => code === paper.primaryCategory) ?? '', categories: codes, allCategories: codes }
    : {};
}

// Without an abstract, the title alone: the mappers' "No abstract available."
// would make every such paper alike.
const embeddingText = (paper: Partial<Paper>) => (hasUsableAIAbstract(paper.abstract)
  ? `${text(paper.title)}\n\n${text(paper.abstract)}`
  : text(paper.title)).slice(0, EMBED_TEXT_CHARS);

interface WorkRow { id: number; paper: string; kept_until: string; enriched_at: string | null }
// `arxivCategories`: the paper's categories are those of an arXiv record of
// the batch. ADS and INSPIRE put arXiv codes in their own lists, so codes
// alone do not say an eprint brought them.
interface Group { paper: Paper; lanes: Set<string>; keys: Set<string>; arxivCategories: boolean }

// The records `merge` takes categories from.

// A new row's number comes from its paper id, so two writers filing the same
// paper at once (a like looked up by two requests, a followed lane's run beside
// the daily one) meet on one row instead of making two. 48 bits: exact as a
// JavaScript number, and unique among a few million rows.
async function workIdFor(paper: Paper) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`id:${paper.id.toLowerCase()}`)));
  return digest.slice(0, 6).reduce((value, byte) => value * 256 + byte, 0);
}

// Which row keeps its id when a record shows two are one paper: the one under
// the most lasting identifier, so the id readers hold for it rarely changes.
const idRank = (paper: Paper) => (arxivIdOf(paper.id) ? 0 : /^pmid:/i.test(paper.id) ? 1 : /^openalex:/i.test(paper.id) ? 2 : 3);

// D1 counts every statement of a batch towards the invocation's query limit,
// so rows travel as one JSON parameter per chunk rather than one each.
const WRITE_CHUNK = 100;

async function lookUpKeys(db: D1Database, keys: string[]) {
  const found = new Map<string, number>();
  for (let start = 0; start < keys.length; start += 500) {
    const { results } = await db.prepare('SELECT k.key, k.work_id FROM json_each(?) j JOIN work_keys k ON k.key = j.value')
      .bind(JSON.stringify(keys.slice(start, start + 500))).all<{ key: string; work_id: number }>();
    results.forEach(row => found.set(row.key, row.work_id));
  }
  return found;
}

/**
 * Takes out of `works` the rows the feed may not show (a retraction or an
 * erratum the enrichment or a listing learned after the lane read or the kept
 * order): the walks then pass over them as over a work the corpus dropped and
 * send the next paper, rather than a page one paper short, or an empty page
 * the app takes as the end of the feed.
 */
function dropUnservable(works: Map<number, WorkRow>) {
  for (const [id, row] of works) if (!isFeedPublication(JSON.parse(row.paper) as Paper)) works.delete(id);
  return works;
}

async function readWorks(db: D1Database, ids: number[]) {
  const works = new Map<number, WorkRow>();
  for (let start = 0; start < ids.length; start += 200) {
    const { results } = await db.prepare('SELECT w.id, w.paper, w.kept_until, w.enriched_at FROM json_each(?) j JOIN works w ON w.id = j.value')
      .bind(JSON.stringify(ids.slice(start, start + 200))).all<WorkRow>();
    results.forEach(row => works.set(row.id, row));
  }
  return works;
}

// ─── Working paper to journal article (ENG-133) ───

// A working paper says it was not reviewed and its journal article says it
// was; `merge` keeps the working paper's `false` whichever record it merges, so
// the upgrade is a step of its own over stored rows, after the batch is saved
// (Pablo, 2026-10-26). Only OpenAlex's working-paper row becomes the journal's,
// and only on OpenAlex's own record of the journal article. A row another
// source started, or a journal record from another source (PubMed, Europe PMC,
// an arXiv eprint naming its journal, a repository's copy), stays as `merge`
// left it (ENG-145).
const isWorkingPaperRow = (paper: Partial<Paper>) => paper.sources?.primary === 'openalex' && paper.workingPaper === true && paper.peerReviewed === false;

// The evidence is one listed record, never a merged row: OpenAlex's own record
// typed `article` in a `journal` that `openAlexPeerReviewed` calls reviewed,
// with a publisher's DOI (`isJournalRecord`, whose topics and type `merge`
// gives the row). Without one, the reviewed row would keep the working
// paper's DOI and link to the unreviewed version.
function isJournalArticleRecord(paper: Paper, raw: unknown) {
  return paper.sources?.primary === 'openalex' && /^openalex:W\d+$/i.test(paper.id)
    && isJournalRecord(paper) && openAlexIsJournalArticle(raw as OpenAlexWork | undefined);
}

// The row as the article's record would make it with the row merged in: the
// article's DOI, landing page, title, abstract, venue and date, and what the
// row adds (the working paper's abstract fills a missing one). It keeps the id
// readers liked or saved it under and names the article's work in
// `openAlexId`, which enrichment and the row's own listing follow. Undefined
// when the row's evidence still denies review.
function asJournalRow(row: Paper, article: Paper): Paper | undefined {
  const merged = PaperBuilder.merge(article, row, row.provider || row.sources?.primary);
  if (merged.peerReviewed !== true || merged.workingPaper) return undefined;
  // The article is the merge base, so the row's own enrichments (an abstract
  // from Semantic Scholar) keep their credit only through this list.
  const enrichedBy = [...new Set([...(row.sources?.enrichedBy ?? []), ...merged.sources.enrichedBy])];
  // `merge` takes categories only from an arXiv record, so arXiv codes on this
  // OpenAlex row came from an eprint merged into it, and the article's concept
  // names (kept in `concepts`) must not replace them (ENG-205).
  return storedPaper({ ...merged, ...arxivCategoriesOf(row), id: row.id, openAlexId: article.id.slice('openalex:'.length), sources: { ...merged.sources, enrichedBy } });
}

// Resolve the mark against the row at write time. An unrelated, late enrichment
// must not restore a withdrawn mark. Conflicting concurrent corrections leave it unknown.
const incomingPaper = "j.value ->> 'paper'";
const incomingMark = `(${incomingPaper}) -> 'acceptedConference'`;
const liveMark = "works.paper -> 'acceptedConference'";
const beforeMark = "j.value -> 'beforeMark'";
const revisedPaper = `json_set(CASE
  WHEN ${liveMark} IS ${beforeMark} OR ${liveMark} IS ${incomingMark} THEN ${incomingPaper}
  ELSE json_patch(json_remove(${incomingPaper}, '$.acceptedConference'),
    json_object('acceptedConference', CASE WHEN ${incomingMark} IS ${beforeMark} THEN ${liveMark} END))
  END, '$.corpusUpdatedAt', max(CAST(? AS INTEGER), coalesce(works.paper ->> 'corpusUpdatedAt', 0) + 1,
    coalesce((${incomingPaper}) ->> 'corpusUpdatedAt', 0) + 1))`;

/**
 * Makes each stored OpenAlex working-paper row that an OpenAlex journal-article
 * record of `articles` was filed under (by the article's work id or DOI) the
 * journal's reviewed row, with its date in every lane it holds, and filed
 * under the lanes the article's record adds (`recordLanes`). It enters each
 * with the arrival `arrivalIn` gives a new paper's lane: the time of the
 * ingest unless `firstLoad` says otherwise. The row was stored, but the rule
 * that a stored paper enters a lane its listing was not asked for with an
 * arrival only when published within LATE_ARRIVAL_DAYS does not apply to it.
 * An upgraded row is no working paper, so the step applies once whatever the
 * order of the records and however often they are listed.
 * Returns how many rows changed.
 */
async function upgradeWorkingPapers(db: D1Database, articles: Paper[], now: number, arrivalIn: (lane: string, published: string) => string | null) {
  if (articles.length === 0) return 0;
  const keysOf = (article: Paper) => [`id:${article.id.toLowerCase()}`, normalizeDoi(article.doi).toLowerCase()];
  const found = await lookUpKeys(db, [...new Set(articles.flatMap(keysOf))]);
  const works = await readWorks(db, [...new Set(found.values())]);
  const upgrades: Array<{ id: number; beforeMark?: Paper['acceptedConference']; paper: string; published: string; keptUntil: string; textChanged: boolean; lanes: Array<{ lane: string; arrived: string | null }> }> = [];
  const since = daysFromNow(-CORPUS_DAYS, now);
  // In id order, so the same records upgrade a row the same way in any order.
  for (const [id, work] of [...works].sort(([a], [b]) => a - b)) {
    const row = JSON.parse(work.paper) as Paper;
    if (!isWorkingPaperRow(row)) continue;
    const upgraded = articles
      .filter(article => keysOf(article).some(key => found.get(key) === id))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(article => asJournalRow(row, article))
      .find(Boolean);
    if (!upgraded) continue;
    const published = publishedOf(upgraded, now) || publishedOf(row, now);
    upgrades.push({
      id,
      beforeMark: row.acceptedConference,
      paper: JSON.stringify(upgraded),
      published,
      keptUntil: [daysFromNow(CORPUS_DAYS, Date.parse(published)), work.kept_until].sort().at(-1)!,
      textChanged: embeddingText(upgraded) !== embeddingText(row),
      lanes: [],
    });
  }
  // The article can name entities the working paper did not (a coauthor it
  // added): the upgraded row is filed under its own record's lanes, as
  // `ingestPapers` files a merged row.
  const upgradedRows = upgrades.map(upgrade => ({ upgrade, paper: JSON.parse(upgrade.paper) as Paper }))
    .filter(({ upgrade, paper }) => upgrade.published >= since && isFeedPublication(paper));
  const followed = await followedLanesAmong(db, upgradedRows.flatMap(({ paper }) => followOnlyLanes(paper)));
  for (const { upgrade, paper } of upgradedRows) upgrade.lanes = recordLanes(paper, followed).map(lane => ({ lane, arrived: arrivalIn(lane, upgrade.published) }));
  // One batch a chunk: the row, its date in each of its lanes, its lanes,
  // keys and vector change together.
  for (let start = 0; start < upgrades.length; start += WRITE_CHUNK) {
    const slice = upgrades.slice(start, start + WRITE_CHUNK);
    const chunk = JSON.stringify(slice);
    await db.batch([
      db.prepare(`UPDATE works SET paper = ${revisedPaper}, published = j.value ->> 'published',
        kept_until = max(works.kept_until, j.value ->> 'keptUntil') FROM json_each(?) j WHERE works.id = j.value ->> 'id'`).bind(now, chunk),
      db.prepare(`UPDATE work_lanes SET published = j.value ->> 'published' FROM json_each(?) j
        WHERE work_lanes.work_id = j.value ->> 'id' AND work_lanes.published != j.value ->> 'published'`).bind(chunk),
      db.prepare(`INSERT OR IGNORE INTO work_lanes (lane, work_id, published, arrived)
        SELECT l.value ->> 'lane', j.value ->> 'id', j.value ->> 'published', l.value ->> 'arrived' FROM json_each(?) j, json_each(j.value -> 'lanes') l`).bind(chunk),
      db.prepare(`INSERT OR IGNORE INTO work_keys (key, work_id)
        SELECT k.value, j.value ->> 'id' FROM json_each(?) j, json_each(j.value -> 'keys') k`)
        .bind(JSON.stringify(slice.map(({ id, paper }) => ({ id, keys: workKeys(JSON.parse(paper) as Paper) })))),
      db.prepare(`DELETE FROM work_vectors WHERE work_id IN (SELECT value ->> 'id' FROM json_each(?) WHERE value ->> 'textChanged')`).bind(chunk),
    ]);
  }
  return upgrades.length;
}

const sourceRecordKey = (source: string | undefined, id: string) => `${source}|${id.toLowerCase()}`;

// Hugging Face lists arXiv papers with the title and abstract it copied from
// arXiv, so arXiv's listing carries a new version to a row Hugging Face
// started, and Hugging Face's copy never replaces it. An OpenAlex row that
// became its journal article keeps the working paper's id and follows the
// article's own listing (`openAlexId`), never the working paper's.
const ownListing = (row: Paper, listed: Map<string, Paper>) => (row.sources?.primary === 'huggingface' && row.arxivId
  ? listed.get(sourceRecordKey('arxiv', row.arxivId))
  : listed.get(sourceRecordKey(row.sources?.primary, row.sources?.primary === 'openalex' && row.openAlexId ? `openalex:${row.openAlexId}` : row.id)));

// A row's title and abstract are those of the source it was built from, and
// that source listing it again (a new arXiv version) replaces them, where
// `merge` only fills a gap. A listing without an abstract keeps the stored one,
// unless that opens as a funding note, thanks or a disclaimer: a row an earlier
// Worker filed with one (ENG-105) has no abstract once its source lists it.
// The source's own text credits no other source (`abstractSource`), and
// Semantic Scholar leaves the sources merged in with the text it replaces:
// a stored row takes nothing else from it (`semanticScholarAbstracts` in
// paper-enrichment.ts), so the card no longer says "With data from Semantic
// Scholar". Crossref stays, since its type can have marked the row too.
function withOwnText(row: Paper, own: Paper | undefined): Paper {
  if (!own) return row;
  return hasUsableAIAbstract(own.abstract) || opensAsFrontMatter(row.abstract)
    ? {
      ...row,
      title: own.title,
      abstract: own.abstract,
      abstractSource: undefined,
      sources: { ...row.sources, enrichedBy: row.sources.enrichedBy.filter(source => source !== 'semanticscholar') },
    }
    : { ...row, title: own.title };
}

/**
 * Files what sources returned: records of one paper merge (PaperBuilder.merge,
 * the rule the browser applied to every page) into the row any of their
 * identifiers already names, or start a new one. A record that bridges two
 * rows folds them into one (`idRank`). The row's own source listing it again
 * replaces its title and abstract (`withOwnText`). A merge that changes the
 * title or abstract drops the vector for the embedding pass. A notable lane's
 * row is kept until `keepUntil`, the listing's own keeping date
 * (`listed_until`). A row new to a lane arrives at `now` (`arrived`), or with
 * no arrival when it comes with that lane's first load (`firstLoad` names the
 * lane), which the day-by-day feeds date by its publication; the load's papers
 * arrive in their other lanes only when published within LATE_ARRIVAL_DAYS, as
 * does a stored paper in a lane its listing was not asked for.
 * `firstLoad: true` gives no arrival in any lane, for papers that are not news. Once the batch
 * is saved, OpenAlex's journal articles in it upgrade the working-paper rows
 * they were filed under (`upgradeWorkingPapers`). Returns how many rows were
 * written, by either.
 */
export async function ingestPapers(env: StoreEnv, items: Harvested[], { keepUntil = '', now = Date.now(), firstLoad }: { keepUntil?: string; now?: number; firstLoad?: true | string } = {}) {
  const db = database(env);
  // A row new to its lane arrives now, unless it comes with that lane's first
  // load; a row the lane already holds keeps its arrival. A first load reaches
  // back 90 days: in the paper's other lanes, what it brings from before the
  // last LATE_ARRIVAL_DAYS is their past, not news, and has no arrival either.
  // The same holds for a stored paper in a lane its listing was not asked for:
  // a followed author's lane lists the author's newest papers every night, and
  // would give a busy lane that trimmed one of them that paper back as news.
  const announced = daysFromNow(-LATE_ARRIVAL_DAYS, now);
  const arrivalIn = (lane: string, published: string, otherLaneOfStored = false) => (firstLoad === true || firstLoad === lane
    || ((firstLoad !== undefined || otherLaneOfStored) && published < announced)
    ? null : new Date(now).toISOString());
  const since = daysFromNow(-CORPUS_DAYS, now);
  const groups: Group[] = [];
  const groupOfKey = new Map<string, Group>();
  const listed = new Map<string, Paper>();
  const articles: Paper[] = [];
  for (const item of items) {
    // A mapper stands "Untitled" in for a title its source left out.
    if (isPlaceholderPaperTitle(item?.paper?.title, item?.paper?.id) || !item.paper.id || !isFeedPublicationType(item.paper)) continue;
    const published = publishedOf(item.paper, now);
    if (!published || (published < since && !keepUntil)) continue;
    const paper = PaperBuilder.create(item.paper);
    listed.set(sourceRecordKey(paper.sources?.primary, paper.id), paper);
    const keys = workKeys(paper);
    const joined = [...new Set(keys.map(key => groupOfKey.get(key)).filter(Boolean) as Group[])];
    let group = joined[0];
    if (!group) {
      group = { paper, lanes: new Set(), keys: new Set(), arxivCategories: givesArxivCategories(paper) };
      groups.push(group);
    } else {
      for (const other of joined.slice(1)) {
        group.paper = PaperBuilder.merge(group.paper, other.paper, other.paper.provider || other.paper.sources?.primary);
        group.arxivCategories ||= givesArxivCategories(other.paper);
        other.lanes.forEach(lane => group.lanes.add(lane));
        other.keys.forEach(key => group.keys.add(key));
        groups.splice(groups.indexOf(other), 1);
      }
      group.paper = PaperBuilder.merge(group.paper, paper, paper.provider || paper.sources?.primary);
      group.arxivCategories ||= givesArxivCategories(paper);
    }
    if (isJournalArticleRecord(paper, item.paper.raw)) articles.push(paper);
    item.lanes.forEach(lane => group.lanes.add(lane));
    keys.forEach(key => group.keys.add(key));
    group.keys.forEach(key => groupOfKey.set(key, group));
  }
  if (groups.length === 0) return 0;

  const existingByKey = await lookUpKeys(db, [...new Set(groups.flatMap(group => [...group.keys]))]);
  const works = await readWorks(db, [...new Set(existingByKey.values())]);
  const rows: Array<{ id: number; beforeMark?: Paper['acceptedConference']; paper: string; published: string; keptUntil: string }> = [];
  const keyRows: Array<{ key: string; id: number }> = [];
  const filings: Array<{ id: number; paper: Paper; published: string; lanes: Set<string>; stored: boolean }> = [];
  const laneRows: Array<{ lane: string; id: number; published: string; listedUntil: string | null; arrived: string | null }> = [];
  const staleVectors: number[] = [];
  const folded: Array<{ from: number; into: number }> = [];
  const withdrawn: number[] = [];
  // Rows stored as an article or review that the merged record types otherwise.
  const leftJournals: number[] = [];
  // The groups written as a working paper's row: only their articles can
  // upgrade one, and the step reads no other row.
  const workingPaperGroups = new Set<Group>();

  for (const group of groups) {
    const stored = [...new Set([...group.keys].map(key => existingByKey.get(key)).filter((id): id is number => id !== undefined && works.has(id)))]
      .map(id => ({ id, paper: JSON.parse(works.get(id)!.paper) as Paper }))
      .sort((a, b) => idRank(a.paper) - idRank(b.paper) || a.id - b.id);
    const ids = stored.map(work => work.id);
    let paper = group.paper;
    let id = ids[0];
    if (id === undefined) {
      id = await workIdFor(paper);
    } else {
      // The stored row is the base: its id is the one readers already hold.
      paper = withOwnText(stored[0].paper, ownListing(stored[0].paper, listed));
      let previous = paper.acceptedConference;
      for (const other of stored.slice(1)) {
        paper = PaperBuilder.merge(paper, other.paper, other.paper.provider || other.paper.sources?.primary);
        // Revision stamps order copies of one row. Each folded row supplies independent text evidence.
        previous = mergeConferenceMarks(previous, other.paper.acceptedConference, paper.openReviewVenueId);
      }
      // A fresh listing replaces its own text, including a withdrawn acceptance.
      const provider = previous?.evidence === 'openreview' ? 'openreview' : 'arxiv';
      const relisted = previous && [...group.keys].some(key => key.startsWith('id:') && listed.has(sourceRecordKey(provider, key.slice(3))));
      paper = PaperBuilder.merge(paper, group.paper, group.paper.provider || group.paper.sources?.primary);
      paper.acceptedConference = mergeConferenceMarks(relisted ? undefined : previous, group.paper.acceptedConference, group.paper.openReviewVenueId ?? paper.openReviewVenueId);
      // A batch that lists another source's record of the paper before its
      // eprint brings the eprint's categories inside that record, which
      // `merge` takes none from (ENG-206).
      if (group.arxivCategories && group.paper.sources?.primary !== 'arxiv') paper = { ...paper, ...arxivCategoriesOf(group.paper) };
      // The batch's row replaces no classification of a row a journal record
      // leads, so OpenAlex's own listing in the batch of that record's version
      // gives the row its topics and type (ENG-165).
      paper = PaperBuilder.relistJournalVersion(paper, listed.values());
      if (embeddingText(paper) !== embeddingText(stored[0].paper)) staleVectors.push(id);
      for (const other of ids.slice(1)) folded.push({ from: other, into: id });
    }
    paper = storedPaper(paper);
    // The merged record can carry another source's print date; the incoming one had a usable date.
    const published = publishedOf(paper, now) || publishedOf(group.paper, now);
    const keptUntil = [daysFromNow(CORPUS_DAYS, Date.parse(published)), keepUntil, ...ids.map(other => works.get(other)!.kept_until)].sort().at(-1)!;
    const json = JSON.stringify(paper);
    // D1 bills rows written: a paper a source lists again unchanged is not rewritten.
    const before = ids.length === 1 ? works.get(id)! : null;
    if (!before || before.paper !== json || before.kept_until < keptUntil) {
      rows.push({ id, beforeMark: stored[0]?.paper.acceptedConference, paper: json, published, keptUntil });
    }
    for (const key of new Set([...group.keys, ...workKeys(paper)])) keyRows.push({ key, id });
    // The merged row can be one the feed does not show: a retracted paper,
    // whether this record or the stored row says so. It is filed under no
    // lane, and leaves those it holds, a folded row's included.
    if (isFeedPublication(paper)) {
      filings.push({ id, paper, published, lanes: group.lanes, stored: ids.length > 0 });
      if (!fitsJournalLane(paper) && stored.some(work => fitsJournalLane(work.paper))) leftJournals.push(id);
    } else {
      withdrawn.push(id);
    }
    if (isWorkingPaperRow(paper)) workingPaperGroups.add(group);
  }
  // Asked once the records are merged: a stored row names entities, such as
  // the OpenAlex ids of arXiv's authors, that a new listing of it does not.
  const followed = await followedLanesAmong(db, filings.flatMap(({ paper, published }) => (published >= since ? followOnlyLanes(paper) : [])));
  for (const { id, paper, published, lanes, stored } of filings) {
    for (const lane of new Set([...lanes, ...(published >= since ? recordLanes(paper, followed) : [])])) {
      // A journal's listing names the type of its own record, which another record of the row can change.
      if (isJournalLane(lane) && !fitsJournalLane(paper)) continue;
      laneRows.push({ lane, id, published, listedUntil: lane.startsWith(NOTABLE_LANE_PREFIX) ? keepUntil : null, arrived: arrivalIn(lane, published, stored && !lanes.has(lane)) });
    }
  }

  const statements: D1PreparedStatement[] = [];
  for (const { from, into } of folded) {
    statements.push(
      db.prepare('UPDATE work_keys SET work_id = ? WHERE work_id = ?').bind(into, from),
      // A lane both rows are in keeps the later notable listing date, and no
      // arrival if either row has none (the paper was already in the lane),
      // else the earlier one: SQLite's scalar min() is NULL when an argument is.
      db.prepare(`INSERT INTO work_lanes (lane, work_id, published, listed_until, arrived)
        SELECT lane, ?, published, listed_until, arrived FROM work_lanes WHERE work_id = ?
        ON CONFLICT (lane, work_id) DO UPDATE SET
          listed_until = CASE WHEN excluded.listed_until > work_lanes.listed_until THEN excluded.listed_until ELSE work_lanes.listed_until END,
          arrived = min(work_lanes.arrived, excluded.arrived)
          WHERE excluded.listed_until > work_lanes.listed_until
            OR min(work_lanes.arrived, excluded.arrived) IS NOT work_lanes.arrived`).bind(into, from),
      db.prepare('DELETE FROM work_lanes WHERE work_id = ?').bind(from),
      db.prepare('DELETE FROM work_vectors WHERE work_id IN (?, ?)').bind(from, into),
      db.prepare('DELETE FROM works WHERE id = ?').bind(from),
    );
  }
  // After the folds, which bring a folded row's lanes along.
  for (let start = 0; start < leftJournals.length; start += WRITE_CHUNK) {
    statements.push(db.prepare(`DELETE FROM work_lanes WHERE work_id IN (SELECT value FROM json_each(?)) AND lane LIKE 'source:%'`)
      .bind(JSON.stringify(leftJournals.slice(start, start + WRITE_CHUNK))));
  }
  for (let start = 0; start < staleVectors.length; start += WRITE_CHUNK) {
    statements.push(db.prepare('DELETE FROM work_vectors WHERE work_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(staleVectors.slice(start, start + WRITE_CHUNK))));
  }
  for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
    statements.push(db.prepare(`INSERT INTO works (id, paper, published, kept_until)
      SELECT j.value ->> 'id', ${revisedPaper}, j.value ->> 'published', j.value ->> 'keptUntil'
      FROM json_each(?) j LEFT JOIN works ON works.id = j.value ->> 'id' WHERE true
      ON CONFLICT (id) DO UPDATE SET paper = excluded.paper, published = excluded.published,
        kept_until = max(works.kept_until, excluded.kept_until)`).bind(now, JSON.stringify(rows.slice(start, start + WRITE_CHUNK))));
  }
  // A withdrawn row leaves its lanes only after its retracted row is written:
  // the batches below are not one transaction, and a request between them
  // that still finds the paper in a lane (its notable eligibility may be
  // cached) then reads the retracted row and drops the card.
  for (let start = 0; start < withdrawn.length; start += WRITE_CHUNK) {
    statements.push(db.prepare('DELETE FROM work_lanes WHERE work_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(withdrawn.slice(start, start + WRITE_CHUNK))));
  }
  for (let start = 0; start < keyRows.length; start += WRITE_CHUNK * 4) {
    statements.push(db.prepare(`INSERT OR IGNORE INTO work_keys (key, work_id)
      SELECT value ->> 'key', value ->> 'id' FROM json_each(?)`).bind(JSON.stringify(keyRows.slice(start, start + WRITE_CHUNK * 4))));
  }
  for (let start = 0; start < laneRows.length; start += WRITE_CHUNK * 4) {
    statements.push(db.prepare(`INSERT INTO work_lanes (lane, work_id, published, listed_until, arrived)
      SELECT value ->> 'lane', value ->> 'id', value ->> 'published', value ->> 'listedUntil', value ->> 'arrived' FROM json_each(?) WHERE true
      ON CONFLICT (lane, work_id) DO UPDATE SET published = excluded.published, listed_until = excluded.listed_until
        WHERE published != excluded.published OR listed_until IS NOT excluded.listed_until`).bind(JSON.stringify(laneRows.slice(start, start + WRITE_CHUNK * 4))));
  }
  for (let start = 0; start < statements.length; start += 50) await db.batch(statements.slice(start, start + 50));
  const candidates = articles.filter(article => workingPaperGroups.has(groupOfKey.get(`id:${article.id.toLowerCase()}`)!));
  return rows.length + await upgradeWorkingPapers(db, candidates, now, arrivalIn);
}

/**
 * Rewrites stored papers after an enrichment merged into them. Same rules as
 * `ingestPapers` for the vector and the lanes; nothing else changes. A few
 * statements per chunk of papers: D1 counts each against the invocation.
 */
export async function rewriteWorks(env: StoreEnv, updates: Array<{ id: number; before: Paper; after: Paper }>, now = Date.now()) {
  const db = database(env);
  const since = daysFromNow(-CORPUS_DAYS, now);
  // Compared as stored: every OpenAlex merge adds back the payload a row drops.
  const updated = updates
    .map(({ id, before, after }) => ({ id, before, paper: storedPaper(after) }))
    .filter(({ before, paper }) => JSON.stringify(before) !== JSON.stringify(paper))
    .map(update => ({ ...update, published: publishedOf(update.paper, now) || publishedOf(update.before, now) }));
  const followed = await followedLanesAmong(db, updated.flatMap(({ paper, published }) => (published >= since ? followOnlyLanes(paper) : [])));
  const changed = updated.map(({ id, before, paper, published }) => ({
    text: { id, beforeMark: before.acceptedConference, paper: JSON.stringify(paper) },
    filing: {
      id,
      published,
      textChanged: embeddingText(paper) !== embeddingText(before),
      // A book, an erratum or another type the feed does not show, or a
      // retracted paper, leaves every lane once the enrichment reveals it.
      offered: isFeedPublication(paper),
      leftJournal: fitsJournalLane(before) && !fitsJournalLane(paper),
      keys: workKeys(paper),
      lanes: published >= since ? recordLanes(paper, followed) : [],
    },
  }));
  // A D1 call carries at most 32 MiB: each chunk is its own batch, and only
  // the first statement is sent the papers' text (2026-10-23: 500 enriched
  // papers bound five times over came to 33.6 MB).
  for (let start = 0; start < changed.length; start += WRITE_CHUNK) {
    const slice = changed.slice(start, start + WRITE_CHUNK);
    const chunk = JSON.stringify(slice.map(change => change.filing));
    await db.batch([
      db.prepare(`UPDATE works SET paper = ${revisedPaper} FROM json_each(?) j WHERE works.id = j.value ->> 'id'`)
        .bind(now, JSON.stringify(slice.map(change => change.text))),
      db.prepare(`DELETE FROM work_vectors WHERE work_id IN (SELECT value ->> 'id' FROM json_each(?) WHERE value ->> 'textChanged')`).bind(chunk),
      db.prepare(`INSERT OR IGNORE INTO work_keys (key, work_id)
        SELECT k.value, j.value ->> 'id' FROM json_each(?) j, json_each(j.value -> 'keys') k`).bind(chunk),
      // A lane the paper is new to takes the earliest arrival of the lanes it
      // holds: none (its publication date) if one holds it with none, or if
      // it is in no lane yet.
      db.prepare(`INSERT OR IGNORE INTO work_lanes (lane, work_id, published, arrived)
        SELECT l.value, j.value ->> 'id', j.value ->> 'published',
          (SELECT CASE WHEN count(*) = count(held.arrived) THEN min(held.arrived) END FROM work_lanes held WHERE held.work_id = j.value ->> 'id')
        FROM json_each(?) j, json_each(j.value -> 'lanes') l
        WHERE j.value ->> 'offered'`).bind(chunk),
      db.prepare(`DELETE FROM work_lanes WHERE work_id IN (SELECT value ->> 'id' FROM json_each(?) WHERE NOT (value ->> 'offered'))`).bind(chunk),
      // Sent only when needed: D1 counts each statement against the invocation.
      ...(slice.some(change => change.filing.leftJournal)
        ? [db.prepare(`DELETE FROM work_lanes WHERE work_id IN (SELECT value ->> 'id' FROM json_each(?) WHERE value ->> 'leftJournal')
          AND lane LIKE 'source:%'`).bind(chunk)]
        : []),
    ]);
  }
  return changed.length;
}

/**
 * What the corpus no longer needs leaves with its keys, lanes and vector:
 * - a lane keeps its newest FEED_CANDIDATE_LIMIT papers, the most a page can
 *   ever rank from an asked lane, so a busy category does not pile up papers
 *   no reader reaches. An area lane keeps as many though a page reads fewer:
 *   its older articles can still be filed under a leaf (leaf-filing.ts).
 *   Past them, it also keeps the papers filed in it LATE_ARRIVAL_DAYS or more
 *   after their date, for LATE_ARRIVAL_KEPT_DAYS: only the pages by arrival
 *   reach them;
 * - a notable lane drops a paper once its `listed_until` has passed, 14 days
 *   after the listing that last returned it: the lane holds the leaf's most
 *   cited, whatever else keeps the paper (a like, its date, another lane);
 * - a paper leaves the lane of an author, concept, institution or journal
 *   nobody follows: `recordLanes` files those for followed entities only, and
 *   the rows filed before it did go here. A later follow of that entity starts
 *   without those papers, until its own harvest lists them;
 * - a paper past its keeping date, or in no category, notable, working-paper,
 *   area or followed lane, goes, unless readers still rank their feed by it
 *   (`liked_until`). A topic lane nobody follows keeps nothing: nearly every
 *   enriched paper names a topic, so it would keep every paper its category
 *   trimmed. A retracted paper, which no lane holds, stays until its keeping
 *   date, which each listing of it renews: a later listing then finds it
 *   retracted instead of filing it again.
 */
// Each Workflow step scans at most 500 works. It reads the JSON only of a
// work no lane keeps, for its retraction.
// The cursor is a primary key, so retries and deletions do not shift a page.
export async function evictExpired(env: StoreEnv, now = Date.now(), after = 0): Promise<number | null> {
  const db = database(env);
  const cutoff = new Date(now).toISOString();
  const notableLanes = [...LEAF_IDS].map(leaf => `${NOTABLE_LANE_PREFIX}${leaf}`);
  if (after === 0) {
    await db.prepare('DELETE FROM work_lanes WHERE lane IN (SELECT value FROM json_each(?)) AND listed_until < ?')
      .bind(JSON.stringify(notableLanes), cutoff).run();
    // Past its limit, a lane keeps the rows filed late within LATE_ARRIVAL_KEPT_DAYS
    // (a date that does not parse is not late), so a lane can stay over it
    // with nothing to trim: such a lane is passed over, and a step returns to
    // trim again only while it trimmed something.
    const { results: crowded } = await db.prepare('SELECT lane FROM work_lanes GROUP BY lane HAVING COUNT(*) > ?')
      .bind(FEED_CANDIDATE_LIMIT).all<{ lane: string }>();
    const arrivedSince = daysFromNow(-LATE_ARRIVAL_KEPT_DAYS, now);
    let trimmed = 0;
    for (const { lane } of crowded) {
      if (trimmed === 10) break;
      const { meta } = await db.prepare(`DELETE FROM work_lanes WHERE lane = ? AND work_id IN (
        SELECT work_id FROM (SELECT work_id, published, arrived FROM work_lanes WHERE lane = ? ORDER BY published DESC LIMIT -1 OFFSET ?)
        WHERE NOT COALESCE(arrived >= ? AND julianday(arrived) - julianday(published) >= ?, 0) LIMIT 500)`)
        .bind(lane, lane, FEED_CANDIDATE_LIMIT, arrivedSince, LATE_ARRIVAL_DAYS).run();
      if (meta.changes) trimmed += 1;
    }
    if (trimmed) return 0;
  }
  const ahead = new Date(now + DAY_MS).toISOString();
  const keeping = JSON.stringify([...LEAF_IDS, ...notableLanes, WORKING_PAPERS_LANE, ...AREA_LANE_AREAS.map(areaLane)]);
  const { results: scanned } = await db.prepare('SELECT id FROM works WHERE id > ? ORDER BY id LIMIT 500')
    .bind(after).all<{ id: number }>();
  if (scanned.length) {
    const ids = JSON.stringify(scanned.map(row => row.id));
    // Recheck retention inside the transaction: a like or harvest can arrive
    // after the scan. Every scanned work leaves its unfollowed entity lanes;
    // other child rows go only for works actually deleted.
    await db.batch([
      db.prepare(`DELETE FROM work_lanes WHERE work_id IN (SELECT value FROM json_each(?))
        AND substr(lane, 1, instr(lane, ':') - 1) IN (SELECT value FROM json_each(?))
        AND lane NOT IN (SELECT lane FROM followed_lanes)`).bind(ids, JSON.stringify(PRUNED_ENTITY_LANE_KINDS)),
      db.prepare(`DELETE FROM works WHERE id IN (SELECT value FROM json_each(?))
        AND (liked_until IS NULL OR liked_until < ?) AND (kept_until < ? OR published > ?
          OR (NOT EXISTS (SELECT 1 FROM work_lanes l WHERE l.work_id = works.id
            AND (l.lane IN (SELECT value FROM json_each(?)) OR l.lane IN (SELECT lane FROM followed_lanes)))
            AND paper ->> '$.publicationStatus' IS NOT 'retracted'))`)
        .bind(ids, cutoff, cutoff, ahead, keeping),
      db.prepare(`DELETE FROM work_keys WHERE work_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM works WHERE id = work_keys.work_id)`).bind(ids),
      db.prepare(`DELETE FROM work_vectors WHERE work_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM works WHERE id = work_vectors.work_id)`).bind(ids),
      db.prepare(`DELETE FROM work_lanes WHERE work_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM works WHERE id = work_lanes.work_id)`).bind(ids),
    ]);
  }
  return scanned.length === 500 ? scanned.at(-1)!.id : null;
}

// A leaf with fewer papers than this published in the last LEAF_FLOOR_DAYS is
// to be proposed to the OpenAlex topic-lane gate
// (scripts/README-openalex-leaf-topics.md) (Nicolás, 2026-10-24).
const LEAF_FLOOR = 300;
const LEAF_FLOOR_DAYS = 30;

/** The leaves under LEAF_FLOOR, fewest first, for the nightly run to report. */
export async function thinLeaves(db: D1Database, now: number): Promise<Array<{ leaf: string; recent: number }>> {
  const { results } = await db.prepare(`SELECT lane, COUNT(*) AS recent FROM work_lanes
    WHERE lane IN (SELECT value FROM json_each(?)) AND published >= ? GROUP BY lane`)
    .bind(JSON.stringify([...LEAF_IDS]), daysFromNow(-LEAF_FLOOR_DAYS, now)).all<{ lane: string; recent: number }>();
  const recent = new Map(results.map(row => [row.lane, row.recent]));
  return [...LEAF_IDS].map(leaf => ({ leaf, recent: recent.get(leaf) ?? 0 }))
    .filter(entry => entry.recent < LEAF_FLOOR)
    .sort((a, b) => a.recent - b.recent || a.leaf.localeCompare(b.leaf));
}

// The Workflows API keeps a step's output cut at about 1,000 characters, ending
// in `[truncated output]`, whatever `--truncate-output-limit` is passed to
// `wrangler workflows instances describe` (2026-10-25: a list of 140 leaves
// stopped at the fortieth). So the step returns the count and the thinnest
// THIN_LEAVES_SHOWN, and the whole list goes to the Worker's log.
const THIN_LEAVES_SHOWN = 30;

/** What the `thin leaves` step logs (every leaf) and returns (what `describe` can show). */
export function thinLeavesReport(thin: Array<{ leaf: string; recent: number }>) {
  const entry = ({ leaf, recent }: { leaf: string; recent: number }) => `${leaf}:${recent}`;
  return {
    line: `${thin.length} leaves under ${LEAF_FLOOR} papers in ${LEAF_FLOOR_DAYS} days: ${thin.map(entry).join(' ')}`,
    summary: { under: thin.length, thinnest: thin.slice(0, THIN_LEAVES_SHOWN).map(entry) },
  };
}

// ─── Embedding ───

const estimatedTokens = (texts: string[]) => texts.reduce((sum, value) => sum + Math.ceil(value.length / 3), 0);

/**
 * A share of the day's embedding limit: a ledger subject, and the most it may reserve.
 * `part` is a second subject that several shares count against together, with
 * its limit in ledger units (1,000 tokens).
 */
interface EmbeddingShare { subject: string; tokens: number; part?: QuotaPart }

/**
 * Reserves the embedding tokens for today before spending them, within
 * `share` when given and the day's limit always. Workers AI bills past the
 * free allocation, so a ledger that cannot answer refuses.
 */
async function reserveEmbeddingTokens(env: StoreEnv, tokens: number, share?: EmbeddingShare) {
  const limit = Math.floor((Number(env.EMBEDDING_DAILY_TOKEN_LIMIT) || DEFAULT_EMBEDDING_DAILY_TOKEN_LIMIT) / EMBEDDING_TOKENS_PER_UNIT);
  const reservation = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER ?? null, {
    periodKey: `embedding:day:${new Date().toISOString().slice(0, 10)}`,
    subject: share?.subject ?? 'embedding:all',
    subjectLimit: share ? Math.min(limit, share.tokens / EMBEDDING_TOKENS_PER_UNIT) : limit,
    globalLimit: limit,
    amount: Math.max(1, Math.ceil(tokens / EMBEDDING_TOKENS_PER_UNIT)),
    part: share?.part,
  });
  if (reservation.code) console.error(`Embedding budget unavailable (${reservation.code}); nothing embedded`);
  return reservation.accepted === true;
}

async function embedBatch(env: StoreEnv, texts: string[]) {
  if (typeof env.AI?.run !== 'function') throw new PaperStoreError('EMBEDDINGS_UNAVAILABLE', 503);
  const { data } = await env.AI.run(EMBEDDING_MODEL, { text: texts });
  if (!Array.isArray(data) || data.length !== texts.length || data.some(vector => vector?.length !== EMBEDDING_DIMENSIONS)) {
    throw new PaperStoreError('EMBEDDINGS_INVALID', 502);
  }
  return data.map(quantize);
}

// A batch Workers AI refuses is asked again a text at a time, so one paper it
// cannot embed is left without a vector instead of holding back the others.
async function embedTexts(env: StoreEnv, texts: string[]) {
  const vectors: Array<Int8Array | null> = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH) {
    const batch = texts.slice(start, start + EMBED_BATCH);
    try {
      vectors.push(...await embedBatch(env, batch));
    } catch (error) {
      if (error instanceof PaperStoreError && error.code === 'EMBEDDINGS_UNAVAILABLE') throw error;
      for (const text of batch) vectors.push(await embedBatch(env, [text]).then(([vector]) => vector, () => null));
    }
  }
  return vectors;
}

/**
 * Embeds the rows' title and abstract within today's budget, and `share` of it
 * when given, and stores the vectors. Returns how many were embedded: 0 when
 * the budget is spent.
 */
async function embedRows(env: StoreEnv, rows: Array<{ id: number; paper: string }>, share?: EmbeddingShare) {
  if (rows.length === 0) return 0;
  const db = database(env);
  const texts = rows.map(row => embeddingText(JSON.parse(row.paper) as Paper));
  if (!(await reserveEmbeddingTokens(env, estimatedTokens(texts), share))) {
    // Not embedded: another pass, or another reader with budget left, may.
    await db.prepare('UPDATE works SET embedding_claimed_until = NULL WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(rows.map(row => row.id))).run();
    return 0;
  }
  const vectors = await embedTexts(env, texts);
  const embedded = rows.flatMap((row, index) => (vectors[index] ? [{ id: row.id, vector: vectors[index], text: texts[index] }] : []));
  const statements = [];
  if (lexicalRanking(env) === 'off') {
    // Two parameters a row, under D1's hundred per statement.
    for (let start = 0; start < embedded.length; start += 50) {
      const chunk = embedded.slice(start, start + 50);
      statements.push(db.prepare(`INSERT OR REPLACE INTO work_vectors (work_id, embedding) VALUES ${chunk.map(() => '(?, ?)').join(',')}`)
        .bind(...chunk.flatMap(row => [row.id, row.vector.buffer])));
    }
  } else {
    // The terms of the text embedded, in the same row: three parameters a row.
    for (let start = 0; start < embedded.length; start += 33) {
      const chunk = embedded.slice(start, start + 33);
      statements.push(db.prepare(`INSERT OR REPLACE INTO work_vectors (work_id, embedding, terms) VALUES ${chunk.map(() => '(?, ?, ?)').join(',')}`)
        .bind(...chunk.flatMap(row => [row.id, row.vector.buffer, lexicalTerms(row.text).buffer])));
    }
  }
  if (statements.length) await db.batch(statements);
  return embedded.length;
}

/**
 * Stores the terms (`lexicalTerms`) of up to `limit` vectors stored without
 * them, in work id order after `after`, from the title and abstract their
 * vector was made from. Returns the last work id it read, from which the next
 * call goes on, or null when none was left. Only while `LEXICAL_RANKING` is
 * set: migration 0017 must be applied.
 */
export async function fillLexicalTerms(env: StoreEnv, limit: number, after = 0) {
  if (lexicalRanking(env) === 'off') return null;
  const db = database(env);
  const { results } = await db.prepare(`SELECT v.work_id AS id, w.paper ->> 'title' AS title, w.paper ->> 'abstract' AS abstract
      FROM work_vectors v JOIN works w ON w.id = v.work_id
      WHERE v.terms IS NULL AND v.work_id > ? ORDER BY v.work_id LIMIT ?`)
    .bind(after, limit).all<{ id: number; title: string | null; abstract: string | null }>();
  if (results.length === 0) return null;
  const statements = [];
  // Two parameters a row, within D1's 100 a statement.
  for (let start = 0; start < results.length; start += 50) {
    const chunk = results.slice(start, start + 50);
    statements.push(db.prepare(`UPDATE work_vectors SET terms = t.column2 FROM (VALUES ${chunk.map(() => '(?, ?)').join(',')}) AS t
        WHERE work_vectors.work_id = t.column1 AND work_vectors.terms IS NULL`)
      .bind(...chunk.flatMap(row => [row.id, lexicalTerms(embeddingText({ title: row.title ?? undefined, abstract: row.abstract ?? undefined })).buffer])));
  }
  await db.batch(statements);
  return results.at(-1)!.id;
}

// How long a pass holds the papers it embeds: longer than the harvest step that
// runs it may take (5 minutes), so no other pass embeds them meanwhile. A pass
// that failed leaves them to the next one after this.
const EMBEDDING_CLAIM_MS = 10 * 60_000;

/** The last work a pass claimed, in claim order: the next pass starts after it. */
export interface EmbeddingCursor { published: string; id: number }

/**
 * Claims the newest works `scope` names (a condition on `w`, and its
 * parameters) that have no vector and that no other pass holds, in one
 * statement: passes that overlap, such as the daily run beside a followed
 * lanes' run or a reader's lookup, get different works. With `after`, only
 * works after that cursor in the same order (newest first, then by id), so
 * a run's next pass reads on from where the last one stopped. Without it,
 * every pass read the index from the newest work down past every work with a
 * vector: 100-270 thousand rows and up to 6.7 s of D1 a pass, from 03:00
 * to 05:00 UTC (2026-11-29 to 2026-12-05).
 */
async function claimUnembedded(db: D1Database, scope: string, params: unknown[], limit: number, after?: EmbeddingCursor, now = Date.now()) {
  const { results } = await db.prepare(`UPDATE works SET embedding_claimed_until = ? WHERE id IN (
      SELECT w.id FROM works w WHERE ${scope}
        ${after ? 'AND w.published <= ? AND NOT (w.published = ? AND w.id <= ?)' : ''}
        AND NOT EXISTS (SELECT 1 FROM work_vectors v WHERE v.work_id = w.id)
        AND (w.embedding_claimed_until IS NULL OR w.embedding_claimed_until < ?)
      ORDER BY w.published DESC, w.id LIMIT ?)
    RETURNING id, paper, published`)
    .bind(
      new Date(now + EMBEDDING_CLAIM_MS).toISOString(), ...params,
      ...(after ? [after.published, after.published, after.id] : []),
      new Date(now).toISOString(), limit,
    )
    .all<{ id: number; paper: string; published: string }>();
  return results;
}

// RETURNING gives no order, so the cursor is the claimed row that comes last.
function lastClaimed(rows: Array<{ id: number; published: string }>): EmbeddingCursor | undefined {
  let last: EmbeddingCursor | undefined;
  for (const { id, published } of rows) {
    if (!last || published < last.published || (published === last.published && id > last.id)) last = { published, id };
  }
  return last;
}

/**
 * The newest stored papers without a vector, after `after` when given,
 * embedded: how many, 0 once none are left or today's budget is spent, and
 * the cursor for the run's next pass. With `lanes`, a run for new follows:
 * only those lanes' papers, within the follow runs' share of the day.
 */
export async function embedPending(env: StoreEnv, limit: number, { lanes, after }: { lanes?: string[]; after?: EmbeddingCursor } = {}) {
  const db = database(env);
  const rows = lanes
    ? await claimUnembedded(db, 'w.id IN (SELECT work_id FROM work_lanes WHERE lane IN (SELECT value FROM json_each(?)))', [JSON.stringify(lanes)], limit, after)
    : await claimUnembedded(db, 'true', [], limit, after);
  const embedded = await embedRows(env, rows, lanes ? { subject: 'embedding:follows', tokens: FOLLOW_RUNS_EMBEDDING_DAILY_TOKENS } : undefined);
  return { embedded, after: lastClaimed(rows) };
}

/** Embed these works within the daily budget; a reader's lookup also uses that reader's share and the readers' combined one. */
export async function embedWorks(env: StoreEnv, workIds: number[], uid: string | undefined) {
  if (workIds.length === 0) return 0;
  const rows = await claimUnembedded(database(env), 'w.id IN (SELECT value FROM json_each(?))', [JSON.stringify(workIds)], workIds.length);
  return embedRows(env, rows, uid === undefined ? undefined : {
    subject: `uid:${uid}`,
    tokens: READER_EMBEDDING_DAILY_TOKENS,
    part: { subject: 'embedding:readers', limit: READERS_EMBEDDING_DAILY_TOKENS / EMBEDDING_TOKENS_PER_UNIT },
  });
}

// ─── Reading ───

// The ranking's order: the higher score first, then the newer date. A sort
// keeps the candidates' order where both are equal.
const scoreOrder = (score: number, published: string, otherScore: number, otherPublished: string) => otherScore - score || otherPublished.localeCompare(published);

/**
 * How near a copy of the closest rejected paper a unit vector is: 0 up to
 * NEGATIVE_SIMILARITY_THRESHOLD, rising linearly to 1 at an identical vector.
 */
function rejection(embedding: Float64Array | null, rejectedVectors: Float64Array[]) {
  const rejectedSimilarity = embedding
    ? rejectedVectors.reduce((best, negative) => Math.max(best, cosine(embedding, negative)), 0) : 0;
  return Math.max(0, (rejectedSimilarity - NEGATIVE_SIMILARITY_THRESHOLD) / (1 - NEGATIVE_SIMILARITY_THRESHOLD));
}

/**
 * Semantic relevance with near-copy rejection and a bounded diversity pass.
 * Papers awaiting an embedding keep their recency and any eligible quality score.
 * Rows it cannot tell apart keep their order (`readCandidates`).
 * A request ranks through `rankByUnitVectors`; this entry, which normalizes
 * every vector it is given, is the one the ranking tests call.
 */
export function rankBySimilarity<T extends { embedding: Int8Array | null; published: string }>(rows: T[], positives: Int8Array[], { now = Date.now(), order = 'recent', negatives = [] }: { now?: number; order?: keyof typeof RECENCY_WEIGHT; negatives?: Int8Array[] } = {}) {
  return rankByUnitVectors(rows, row => (row.embedding ? unitVector(row.embedding) : null), positives.map(unitVector), negatives.map(unitVector), { now, order });
}

/**
 * `rankBySimilarity` over vectors already normalized (`unitVector`), so a
 * request normalizes each candidate and like once, however many interest
 * groups rank it.
 */
function rankByUnitVectors<T extends Pick<Candidate, 'published' | 'quality'>>(rows: T[], unitOf: (row: T) => Float64Array | null, likedVectors: Float64Array[], rejectedVectors: Float64Array[], { now, order, seedVectors, lexical }: { now: number; order: keyof typeof RECENCY_WEIGHT; seedVectors?: ReadonlySet<Float64Array>; lexical?: LexicalBlend<T> }) {
  const scoreOf = scorer(likedVectors, rejectedVectors, { now, order, seedVectors });
  const similarities: number[] = [];
  const ranked = rows
    .map(row => {
      const embedding = unitOf(row);
      const { score, semanticScore, fromSeed, similarity } = scoreOf(embedding, row);
      if (lexical) similarities.push(similarity);
      return { row, embedding, score, semanticScore, fromSeed };
    });
  if (lexical && likedVectors.length) blendLexical(ranked, similarities, lexical);
  ranked.sort((a, b) => scoreOrder(a.score, a.row.published, b.score, b.row.published));
  if (!likedVectors.length && !rejectedVectors.length) return ranked;
  // Limit both the pool and selected prefix: a full 4,000 x 4,000 MMR pass
  // would dominate Worker CPU. The untouched tail remains available.
  const pool = ranked.slice(0, DIVERSITY_POOL);
  const selected = pool.every(candidate => Number.isFinite(candidate.score)) ? selectDiverse(pool) : selectDiverseEagerly(pool);
  const chosen = new Set(selected);
  return [...selected, ...ranked.filter(candidate => !chosen.has(candidate))];
}

/**
 * A candidate's score by these likes and rejections, from its unit vector
 * and its base score. Without likes, recency plus eligible quality is an
 * upper bound because a rejection can only lower the score. `fromSeed` says
 * the closest example is one of the reader's publications (`seedVectors`,
 * ENG-251), not a paper they liked, saved or read; a like wins a tie.
 */
function scorer(likedVectors: Float64Array[], rejectedVectors: Float64Array[], { now, order, seedVectors }: { now: number; order: keyof typeof RECENCY_WEIGHT; seedVectors?: ReadonlySet<Float64Array> }) {
  const weight = RECENCY_WEIGHT[order] ?? RECENCY_WEIGHT.recent;
  return (embedding: Float64Array | null, { published, quality }: Pick<Candidate, 'published' | 'quality'>) => {
    const age = Math.max(0, now - Date.parse(published)) / DAY_MS;
    const recency = weight * 0.5 ** (age / RECENCY_HALF_LIFE_DAYS);
    const bonus = QUALITY_WEIGHT * (quality ?? 0);
    // The closest like and the closest publication apart, each cosine computed once.
    let closestLike = -Infinity;
    let closestSeed = -Infinity;
    if (likedVectors.length && embedding) {
      for (const positive of likedVectors) {
        const value = cosine(embedding, positive);
        if (seedVectors?.has(positive)) closestSeed = Math.max(closestSeed, value);
        else closestLike = Math.max(closestLike, value);
      }
    }
    const similarity = likedVectors.length && embedding ? Math.max(-1, closestLike, closestSeed) : 0;
    const fromSeed = closestSeed > closestLike;
    const negative = rejection(embedding, rejectedVectors);
    // A fixed scale keeps an uninformative page from stretching its best
    // match to 100%. The client's contribution is bounded independently.
    const semanticScore = Math.max(0, Math.min(1, (similarity - 0.4) / 0.4)) - negative;
    return { score: similarity - NEGATIVE_WEIGHT * negative + recency + bonus, semanticScore, fromSeed, similarity };
  };
}

/** The share of a candidate's similarity that its terms decide in a hybrid ranking: not tuned. */
const LEXICAL_SHARE = 0.5;

/** A ranking's terms: each row's TF-IDF vector over the pool, and the mean of the examples'. */
interface LexicalBlend<T> { vectorOf: (row: T) => LexicalVector | null; profile: ReadonlyMap<number, number> }

/**
 * Blends each candidate's similarity to the likes with its terms' similarity
 * to them: (1 - LEXICAL_SHARE) of the embedding's cosine to the closest like,
 * and LEXICAL_SHARE of the terms' rank mapped onto the embedding's cosines.
 * The candidate whose terms are closest to the likes takes the highest cosine
 * any candidate has, the next one the next, and so on (tied terms share the
 * mean of their places), so the blended similarity stays within the range the
 * embedding gives and a word match cannot outweigh a rejection more than the
 * embedding's best match could. A candidate with a vector but no terms takes
 * the median cosine for its terms' part; one without a vector keeps its score.
 * Nothing changes when fewer than two candidates have terms or all their
 * terms score the same. The semantic score the app reads stays the embedding's.
 */
function blendLexical<T>(ranked: Array<{ row: T; embedding: Float64Array | null; score: number }>, similarities: number[], { vectorOf, profile }: LexicalBlend<T>) {
  const embedded: number[] = [];
  const withTerms: Array<{ index: number; lexical: number }> = [];
  ranked.forEach(({ row, embedding }, index) => {
    if (!embedding) return;
    embedded.push(index);
    const vector = vectorOf(row);
    if (vector) withTerms.push({ index, lexical: lexicalSimilarity(profile, vector) });
  });
  if (withTerms.length < 2) return;
  withTerms.sort((a, b) => a.lexical - b.lexical);
  if (withTerms[0].lexical === withTerms.at(-1)!.lexical) return;
  const cosines = Float64Array.from(embedded, index => similarities[index]).sort();
  // The cosine at quantile q, between the two closest places.
  const quantile = (q: number) => {
    const place = q * (cosines.length - 1);
    const below = Math.floor(place);
    return below + 1 < cosines.length ? cosines[below] + (place - below) * (cosines[below + 1] - cosines[below]) : cosines[below];
  };
  const rescaled = new Map<number, number>();
  for (let first = 0; first < withTerms.length;) {
    let last = first;
    while (last + 1 < withTerms.length && withTerms[last + 1].lexical === withTerms[first].lexical) last += 1;
    let sum = 0;
    for (let place = first; place <= last; place += 1) sum += quantile(place / (withTerms.length - 1));
    for (let place = first; place <= last; place += 1) rescaled.set(withTerms[place].index, sum / (last - first + 1));
    first = last + 1;
  }
  const median = quantile(0.5);
  for (const index of embedded) ranked[index].score += LEXICAL_SHARE * ((rescaled.get(index) ?? median) - similarities[index]);
}

interface DiversityCandidate { embedding: Float64Array | null; score: number }

// How much a selected paper lowers a candidate's score: none below a cosine of
// 0.75, DIVERSITY_WEIGHT at a copy, of the closest one selected.
const redundancyTo = (selected: Float64Array, candidate: Float64Array) => Math.max(0, (cosine(selected, candidate) - 0.75) / 0.25);

/**
 * The first DIVERSITY_RANKS of `pool` (in score order), one at a time: the
 * candidate whose score less DIVERSITY_WEIGHT times its redundancy is highest,
 * the earliest in `pool` on a tie. A candidate's redundancy only grows as
 * papers are selected, so the value it had when last compared is an upper
 * bound: candidates wait in a heap by that bound, and only the one on top is
 * compared with the papers selected since. When it still leads, it is the one
 * comparing every candidate with every selected paper would pick. Typically a
 * fraction of the 150 x 500 comparisons.
 */
function selectDiverse<C extends DiversityCandidate>(pool: C[]): C[] {
  interface Entry { candidate: C; position: number; redundancy: number; adjusted: number; compared: number }
  const leads = (a: Entry, b: Entry) => a.adjusted > b.adjusted || (a.adjusted === b.adjusted && a.position < b.position);
  // Sorted by score, the pool is already a heap: no redundancy yet, and a tie
  // keeps the earlier position on top.
  const heap: Entry[] = pool.map((candidate, position) => ({ candidate, position, redundancy: 0, adjusted: candidate.score, compared: 0 }));
  const siftDown = (from: number) => {
    let index = from;
    for (;;) {
      const left = 2 * index + 1;
      let top = index;
      if (left < heap.length && leads(heap[left], heap[top])) top = left;
      if (left + 1 < heap.length && leads(heap[left + 1], heap[top])) top = left + 1;
      if (top === index) return;
      [heap[index], heap[top]] = [heap[top], heap[index]];
      index = top;
    }
  };
  const take = () => {
    const first = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      siftDown(0);
    }
    return first;
  };
  const selected: C[] = [];
  // The selected papers' vectors, in the order they were selected.
  const selectedVectors: Float64Array[] = [];
  while (heap.length && selected.length < DIVERSITY_RANKS) {
    const top = heap[0];
    const embedding = top.candidate.embedding;
    if (embedding && top.compared < selectedVectors.length) {
      for (; top.compared < selectedVectors.length; top.compared += 1) {
        top.redundancy = Math.max(top.redundancy, redundancyTo(selectedVectors[top.compared], embedding));
      }
      top.adjusted = top.candidate.score - DIVERSITY_WEIGHT * top.redundancy;
      siftDown(0);
      continue;
    }
    const { candidate } = take();
    selected.push(candidate);
    if (candidate.embedding) selectedVectors.push(candidate.embedding);
  }
  return selected;
}

// What `selectDiverse` does, comparing every candidate on every turn: for a
// pool with a score that is not a number (a date that does not parse), which
// no order ranks consistently.
function selectDiverseEagerly<C extends DiversityCandidate>(candidates: C[]): C[] {
  const pool = candidates.map(candidate => ({ candidate, redundancy: 0 }));
  const selected: C[] = [];
  while (pool.length && selected.length < DIVERSITY_RANKS) {
    let best = 0;
    for (let index = 1; index < pool.length; index += 1) {
      if (pool[index].candidate.score - DIVERSITY_WEIGHT * pool[index].redundancy > pool[best].candidate.score - DIVERSITY_WEIGHT * pool[best].redundancy) best = index;
    }
    const [{ candidate }] = pool.splice(best, 1);
    selected.push(candidate);
    const embedding = candidate.embedding;
    if (embedding) {
      for (const entry of pool) {
        if (entry.candidate.embedding) entry.redundancy = Math.max(entry.redundancy, redundancyTo(embedding, entry.candidate.embedding));
      }
    }
  }
  return selected;
}

export async function reserveFeedRequest(env: StoreEnv & Pick<WorkerEnv, 'PROVIDER_USER_MINUTE_LIMIT' | 'PROVIDER_GLOBAL_MINUTE_LIMIT'>, uid: string) {
  // One ledger object holds the UTC hour, with each minute's counts as keys in
  // it. A new object takes a median of 0.49 s to answer its first call, against
  // 39 ms for one already in use (production, 2026-10-28 to 30); with an object
  // per minute, nearly every session's first page would wait for a new one.
  const now = new Date().toISOString();
  const minute = now.slice(0, 16);
  const appMinuteLimit = Math.floor(Number(env.PROVIDER_GLOBAL_MINUTE_LIMIT)) || DEFAULT_FEED_GLOBAL_MINUTE_LIMIT;
  const reservation = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER ?? null, {
    periodKey: `store-feed:hour:${now.slice(0, 13)}`,
    subject: `uid:${uid}:${minute}`,
    subjectLimit: Math.floor(Number(env.PROVIDER_USER_MINUTE_LIMIT)) || DEFAULT_FEED_USER_MINUTE_LIMIT,
    part: { subject: `minute:${minute}`, limit: appMinuteLimit },
    // The object's own count is the hour's total, which 60 full minutes reach
    // and do not pass. It stays within the ledger's maximum: a limit above it
    // makes the ledger refuse the request as malformed, which lets every page
    // through.
    globalLimit: Math.min(appMinuteLimit * 60, LEDGER_MAX_LIMIT),
  }).catch((error: unknown) => {
    // The call throws, rather than answering with a code, when the object is
    // overloaded or reset during a deploy. The error is the object's own and
    // names no reader.
    console.warn('Feed quota ledger did not answer; request let through', error);
    return null;
  });
  // The ceiling guards a D1 read, not a paid provider: a ledger that cannot
  // answer, by a code or by throwing, lets the page through rather than taking
  // the feed down with it. A paid provider's reservation lets the throw out.
  if (reservation && !reservation.accepted && !reservation.code) throw new PaperStoreError('RATE_LIMITED', 429);
}

/** Work ids of the papers these app ids name, with whether each has a vector. */
export async function findWorks(db: D1Database, paperIds: string[]) {
  const keysById = new Map(paperIds.map(id => [id, keysForPaperId(id)]));
  return worksOf(keysById, await lookUpKeys(db, [...new Set([...keysById.values()].flat())]));
}

// Each app id's work: the one its first key the corpus holds names.
function worksOf(keysById: Map<string, string[]>, found: Map<string, number>) {
  const workByPaperId = new Map<string, number>();
  for (const [id, keys] of keysById) {
    const workId = keys.map(key => found.get(key)).find(value => value !== undefined);
    if (workId !== undefined) workByPaperId.set(id, workId);
  }
  return workByPaperId;
}

/**
 * `findWorks` for a ranking, with the vectors of the works the likes and
 * rejections (`withVectors`) name, in one round trip: their keys are read
 * with each one's work's vector, the other ids' keys alone. A key costs the
 * rows the two reads it replaces did, its JSON value, its row and its work's
 * vector, and an id with two keys brings its vector twice.
 */
async function findWorksWithVectors(db: D1Database, paperIds: string[], withVectors: string[], withTerms = false) {
  const keysById = new Map(paperIds.map(id => [id, keysForPaperId(id)]));
  const vectorKeys = new Set(withVectors.flatMap(keysForPaperId));
  const otherKeys = [...new Set([...keysById.values()].flat())].filter(key => !vectorKeys.has(key));
  const statements: D1PreparedStatement[] = [];
  for (let start = 0; start < vectorKeys.size; start += 500) {
    statements.push(db.prepare(withTerms
      ? 'SELECT k.key, k.work_id, hex(v.embedding) AS embedding, hex(v.terms) AS terms FROM json_each(?) j JOIN work_keys k ON k.key = j.value LEFT JOIN work_vectors v ON v.work_id = k.work_id'
      : 'SELECT k.key, k.work_id, hex(v.embedding) AS embedding FROM json_each(?) j JOIN work_keys k ON k.key = j.value LEFT JOIN work_vectors v ON v.work_id = k.work_id')
      .bind(JSON.stringify([...vectorKeys].slice(start, start + 500))));
  }
  for (let start = 0; start < otherKeys.length; start += 500) {
    statements.push(db.prepare('SELECT k.key, k.work_id FROM json_each(?) j JOIN work_keys k ON k.key = j.value')
      .bind(JSON.stringify(otherKeys.slice(start, start + 500))));
  }
  const found = new Map<string, number>();
  const vectors = new Map<number, Int8Array>();
  const terms = new Map<number, Uint32Array | null>();
  if (statements.length) {
    for (const { results } of await db.batch<{ key: string; work_id: number; embedding?: string | null; terms?: string }>(statements)) {
      for (const row of results) {
        found.set(row.key, row.work_id);
        if (row.embedding && !vectors.has(row.work_id)) {
          vectors.set(row.work_id, readVector(row.embedding));
          if (withTerms) terms.set(row.work_id, termsOf(row.terms));
        }
      }
    }
  }
  return { works: worksOf(keysById, found), vectors, terms };
}

/** Keeps these liked works for KEEP_LIKED_DAYS, past their keeping date and outside every lane (`evictExpired`). */
export async function keepLiked(db: D1Database, workIds: number[], now = Date.now()) {
  if (workIds.length === 0) return;
  await db.prepare(`UPDATE works SET liked_until = ? FROM json_each(?) j WHERE works.id = j.value
    AND (works.liked_until IS NULL OR works.liked_until < ?)`)
    .bind(daysFromNow(KEEP_LIKED_DAYS, now), JSON.stringify(workIds), daysFromNow(KEEP_LIKED_DAYS - 1, now)).run();
}

/**
 * Records a keyword lane's weekly listing (paper-sources.ts
 * `harvestKeywordLane`): `paperIds` in the listing's order, the best match
 * first. Each of the lane's rows a listed paper names takes the paper's place
 * in the listing, from 1; a record the ingest turned away leaves a gap. The
 * lane's other rows lose their rank: the listing no longer returns them. A
 * paper the listing names twice, by two records of one work, keeps the better
 * place.
 */
export async function writeLaneRanks(env: StoreEnv, lane: string, paperIds: string[]) {
  const db = database(env);
  const works = await findWorks(db, paperIds);
  const ranks = new Map<number, number>();
  paperIds.forEach((paperId, index) => {
    const workId = works.get(paperId);
    if (workId !== undefined && !ranks.has(workId)) ranks.set(workId, index + 1);
  });
  await db.batch([
    // Named: without statistics the planner reads the whole lane by its primary key.
    db.prepare('UPDATE work_lanes INDEXED BY work_lanes_rank SET rank = NULL WHERE lane = ? AND rank IS NOT NULL').bind(lane),
    db.prepare(`UPDATE work_lanes SET rank = j.value ->> 'rank' FROM json_each(?) j
      WHERE work_lanes.lane = ? AND work_lanes.work_id = j.value ->> 'id'`)
      .bind(JSON.stringify([...ranks].map(([id, rank]) => ({ id, rank }))), lane),
  ]);
}

// `arrival`, read only for a daily page: the earliest of the candidate's
// arrivals in the asked lanes (`readCandidates`).
interface Candidate { workId: number; published: string; lanes: string[]; arrival?: string; quality?: number }
interface LaneRow { work_id: number; published: string; arrival?: string; quality?: number | null }

// One statement per lane, in one batch: D1 refuses a compound SELECT of more
// than a few terms ("too many terms in compound SELECT"), and a reader asks
// for up to a dozen categories, twenty follows and ten journals. The
// candidates come in turns across the lanes, each lane's newest first, and the ranking keeps that
// order among papers it cannot tell apart: one night's articles of two areas
// share their date, and take turns between the areas instead of following the
// order the lanes were asked in.
// Daily order reads each lane's newest arrivals instead, through `work_lanes_arrival`:
// the candidate's `arrival` is when it entered the lane, or its publication
// date when it came with the lane's first load, and `published` stays its
// publication date.
// Outside an exact request, only recent keyword papers are eligible. The
// lane also keeps its keyword's best matches of any year, which are a custom
// feed's to read and not Following's.
async function readCandidates(db: D1Database, lanes: string[], query: FeedQuery, now: number): Promise<Candidate[]> {
  const keywordSince = query.exact ? undefined : daysFromNow(-CORPUS_DAYS, now);
  const areaLanes = lanes.filter(lane => AREA_LANES.has(lane)).length;
  const share = (lane: string) => (AREA_LANES.has(lane)
    ? Math.floor(AREA_CANDIDATE_LIMIT / areaLanes)
    : Math.ceil(FEED_CANDIDATE_LIMIT / (lanes.length - areaLanes)));
  const read = (columns: string, order: string, ...columnParams: string[]) => db.batch<LaneRow>(lanes.map(lane => (keywordSince && isKeywordLane(lane)
    ? db.prepare(`SELECT ${columns} FROM work_lanes WHERE lane = ? AND published >= ? ORDER BY ${order} LIMIT ?`).bind(...columnParams, lane, keywordSince, share(lane))
    : db.prepare(`SELECT ${columns} FROM work_lanes WHERE lane = ? ORDER BY ${order} LIMIT ?`).bind(...columnParams, lane, share(lane)))));
  if (ranksWithQuality(query)) {
    // A journal lane can keep a later publication date than the work.
    const columns = `work_id, published, (SELECT q.score FROM work_quality q
      WHERE q.work_id = work_lanes.work_id AND q.published > ?) AS quality`;
    return mergeLaneRows(lanes, await read(columns, 'published DESC', daysFromNow(-CORPUS_DAYS, now)));
  }
  if (query.order !== 'daily') return mergeLaneRows(lanes, await read('work_id, published', 'published DESC'));
  // In the order of `work_lanes_arrival`, which reads only the share. One
  // ingest files its papers at one instant (a page of arXiv's harvest, or
  // every page of another source's harvest of a lane), and the share keeps
  // the later publications of papers that arrived at once.
  return mergeLaneRows(lanes, await read('work_id, COALESCE(arrived, published) AS arrival, published', 'COALESCE(arrived, published) DESC, published DESC'));
}

/**
 * The papers these keyword lanes rank, each with its rank in the lane's last
 * weekly listing (`writeLaneRanks`), read through `work_lanes_rank`, which
 * the statement names (without statistics the planner reads the whole lane):
 * at most the listing's 50 rows a lane. A paper several of the lanes rank takes its
 * best rank, in the first of those lanes on a tie.
 */
async function readKeywordRanks(db: D1Database, lanes: string[]) {
  const placed = new Map<number, { lane: string; rank: number; published: string }>();
  if (lanes.length === 0) return placed;
  const perLane = await db.batch<{ work_id: number; rank: number; published: string }>(lanes.map(lane => db.prepare(
    'SELECT work_id, rank, published FROM work_lanes INDEXED BY work_lanes_rank WHERE lane = ? AND rank IS NOT NULL',
  ).bind(lane)));
  perLane.forEach(({ results }, index) => {
    for (const row of results) {
      const held = placed.get(row.work_id);
      if (!held || row.rank < held.rank) placed.set(row.work_id, { lane: lanes[index], rank: row.rank, published: row.published });
    }
  });
  return placed;
}

/**
 * The notable lanes at `now`. The first D1 read gets `inLanes`,
 * every work the lanes hold in the window, and of each year of the window the
 * NOTABLE_READ_PER_YEAR rows of the day's slice, newest first, whose works
 * are `slice`. The second step, `offered`, looks up which of the slice the lanes
 * still offer and gives them as the candidates: a ranking runs it beside the
 * candidates' vectors, which need only `inLanes` (`rankCandidates`). A
 * notable lane keeps a paper two weeks past its last listing; from 1 January,
 * the year that left the window is not read, and a row of the current year (a
 * listing before the by-year one, a merge dated this year) is not read until
 * that year is over.
 */
export async function readNotableCandidates(db: D1Database, lanes: string[], now: number): Promise<{ inLanes: Set<number>; slice: number[]; offered: (timings?: FeedTimings) => Promise<Candidate[]> }> {
  // Each lane's window in the order of `work_lanes_recent`, whose entries end
  // with the primary key's work id, so D1 reads each row once: numbering the
  // years in SQL with window functions sorted the rows into temporary tables,
  // about eight rows read a row (ENG-150).
  const perLane = await db.batch<{ work_id: number; published: string }>(lanes.map(lane => db.prepare(
    'SELECT work_id, published FROM work_lanes WHERE lane = ? AND published >= ? AND published < ? ORDER BY published DESC, work_id',
  ).bind(lane, notableSince(now), `${new Date(now).getUTCFullYear()}-01-01`)));
  const day = Math.floor(now / DAY_MS);
  const slices = perLane.map(({ results }) => daySlice(results, day * NOTABLE_READ_PER_YEAR));
  return {
    inLanes: new Set(perLane.flatMap(({ results }) => results.map(row => row.work_id))),
    slice: [...new Set(slices.flatMap(slice => slice.map(row => row.work_id)))],
    // OpenAlex's listing leaves out what OpenAlex marks retracted and Europe
    // PMC's what PubMed types as retracted; ADS's cannot, so a paper ADS listed
    // is offered once the enrichment has looked it up in OpenAlex (`enriched_at`),
    // which is what learns a retraction (README step 5). Asked only for the day's
    // slice. The enrichment can rewrite a paper between the two round trips, and
    // a retracted paper or an erratum leaves every lane: a slice row is offered
    // only if its lane still holds it.
    async offered(timings?: FeedTimings) {
      const started = Date.now();
      const cache = feedCaches(db).notable;
      let hits = 0;
      const asked: Array<{ index: number; key: string; ids: string }> = [];
      const offered = slices.map((slice, index) => {
        if (slice.length === 0) return undefined;
        const ids = JSON.stringify(slice.map(row => row.work_id));
        const key = JSON.stringify([day, lanes[index], ids]);
        // Anything but a set is a miss, so a bad entry costs one query, not the page.
        const entry = cache.get(key, started);
        const cached = entry instanceof Set ? entry : undefined;
        if (cached) hits += 1;
        else asked.push({ index, key, ids });
        return cached;
      });
      if (asked.length) {
        const answers = await db.batch<{ id: number }>(asked.map(({ index, ids }) => db.prepare(`SELECT w.id FROM json_each(?) j JOIN works w ON w.id = j.value
          WHERE (w.enriched_at IS NOT NULL OR w.paper ->> '$.adsBibcode' IS NULL)
            AND EXISTS (SELECT 1 FROM work_lanes l WHERE l.lane = ? AND l.work_id = w.id)`)
          .bind(ids, lanes[index])));
        answers.forEach(({ results }, answer) => {
          const { index, key } = asked[answer];
          const ids = new Set(results.map(row => row.id));
          offered[index] = ids;
          cache.set(key, ids, 256 + 2 * key.length + 64 * ids.size, started + 60 * 60_000);
        });
      }
      if (hits || asked.length) timings?.since('notableCheck', started);
      if (hits) timings?.count('notableCacheHits', hits);
      return mergeLaneRows(lanes, slices.map((slice, index) => ({ results: slice.filter(row => offered[index]?.has(row.work_id)) })));
    },
  };
}

/**
 * The rows of the day's slice, in their order: the rows of each year are
 * numbered from 0 in the order given, and the slice holds those whose number
 * plus `offset`, modulo the year's count, is under NOTABLE_READ_PER_YEAR.
 */
function daySlice<T extends { published: string }>(rows: T[], offset: number) {
  const year = (row: T) => row.published.slice(0, 4);
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(year(row), (counts.get(year(row)) ?? 0) + 1);
  const numbered = new Map<string, number>();
  return rows.filter(row => {
    const number = numbered.get(year(row)) ?? 0;
    numbered.set(year(row), number + 1);
    return (number + offset) % counts.get(year(row))! < NOTABLE_READ_PER_YEAR;
  });
}

// The lanes' rows in turns, each lane's in its own order: a work listed by
// several lanes comes once, at its first turn, with every lane, its newest
// date and, read by arrival, its earliest arrival: the first day any of the
// lanes held it.
function mergeLaneRows(lanes: string[], perLane: Array<{ results: LaneRow[] }>): Candidate[] {
  const byWork = new Map<number, Omit<Candidate, 'workId'>>();
  const longest = Math.max(...perLane.map(({ results }) => results.length));
  for (let position = 0; position < longest; position += 1) {
    perLane.forEach(({ results }, index) => {
      const row = results[position];
      if (!row) return;
      const candidate = byWork.get(row.work_id);
      if (!candidate) {
        byWork.set(row.work_id, {
          published: row.published,
          lanes: [lanes[index]],
          ...(row.arrival === undefined ? {} : { arrival: row.arrival }),
          ...(row.quality == null ? {} : { quality: row.quality }),
        });
      } else {
        candidate.lanes.push(lanes[index]);
        if (row.published > candidate.published) candidate.published = row.published;
        if (row.arrival !== undefined && row.arrival < candidate.arrival!) candidate.arrival = row.arrival;
      }
    });
  }
  return [...byWork].map(([workId, candidate]) => ({ workId, ...candidate }));
}

// The works' vectors, a statement for each 2,000 of them, in one round trip.
// As hex text: D1 answers a BLOB as a JSON array of its bytes, about 840
// bytes and 256 numbers to parse for a vector of 256, where its hex is one
// string of 512 characters.
// With `withTerms` (`LEXICAL_RANKING` = `hybrid`), each vector's terms too,
// from the same row: no more rows read. A vector stored without terms gives null.
async function readVectors(db: D1Database, workIds: number[], withTerms = false) {
  const chunks: D1PreparedStatement[] = [];
  for (let start = 0; start < workIds.length; start += 2_000) {
    chunks.push(db.prepare(withTerms
      ? 'SELECT v.work_id, hex(v.embedding) AS embedding, hex(v.terms) AS terms FROM json_each(?) j JOIN work_vectors v ON v.work_id = j.value'
      : 'SELECT v.work_id, hex(v.embedding) AS embedding FROM json_each(?) j JOIN work_vectors v ON v.work_id = j.value')
      .bind(JSON.stringify(workIds.slice(start, start + 2_000))));
  }
  const vectors = new Map<number, Int8Array>();
  const terms = new Map<number, Uint32Array | null>();
  for (const { results } of await db.batch<{ work_id: number; embedding: string; terms?: string }>(chunks)) {
    results.forEach(row => {
      vectors.set(row.work_id, readVector(row.embedding));
      if (withTerms) terms.set(row.work_id, termsOf(row.terms));
    });
  }
  return { vectors, terms };
}

export interface FeedFollow { type: PaperFollowMatch['type']; canonicalId: string; displayName?: string; lane: string }

/**
 * Categories ranked apart by their own likes (ENG-137), and their share of the
 * page by weight. `exampleCategories` claim the request's likes that no group
 * names: those whose stored paper is in one of them.
 */
export interface FeedGroup { categories: string[]; exampleCategories: string[]; positiveIds: string[]; weight: number }

export interface FeedQuery {
  // Every group's, for the lanes, notable papers and `_fetchedFor`.
  categories: string[];
  follows: FeedFollow[];
  // Every group's and the likes no group names, for exclusion, lookups and notable papers.
  positiveIds: string[];
  groups: FeedGroup[];
  // Whether the request sends its interest groups (`groups`): For You's main
  // page and Most recent's. Without them it is one group of its categories.
  sendsGroups: boolean;
  negativeIds: string[];
  excludedIds: string[];
  page: number;
  pageSize: number;
  order: keyof typeof RECENCY_WEIGHT;
  // The papers the reader has seen (`feedSeenFilter`). Without it, no notable
  // papers come.
  seen: BloomFilter | null;
  // The page passes over the papers `seen` holds (PAP-103). Without it, `page`
  // names the page: apps that send `seen` only for notable papers page by number.
  skipsSeen: boolean;
  // A page that skips seen papers, asked for past the last page (`page` then
  // holds the last): when its walk finds no unseen paper, it has no papers.
  pastLastPage: boolean;
  // A first page that skips seen papers and goes on with the walk of the
  // order kept under its key, as a later page does, rather than start a new
  // one: the app asks for it after a change of follows (ENG-103).
  continues: boolean;
  // How many unseen notable papers the page adds after its own, at most.
  notable: number;
  // Whether the page also reads the area lanes of the asked categories' areas.
  // An exact request reads the area lanes of the areas it asks for whatever this says.
  areaLanes: boolean;
  // The page reads exactly the lanes the request names: its categories, the
  // leaves and area lanes of the areas it asks for whole (`areas`), and the
  // working-paper series only for an asked area that has it; no lane inferred
  // from a category's area. It removes only `excludedIds`: the liked and
  // rejected papers still rank it, and stay on it. One group holds every
  // category, and it reads no notable papers. The answer names the follows
  // still loading.
  exact: boolean;
  // The areas an exact request asks for whole; none for any other request.
  areas: string[];
  // The run a daily walk without `exact` belongs to (Most recent's): an id
  // the app draws when a run starts and sends with each of its pages, so two
  // runs of one reader, such as two tabs, keep two walks. '' on any other
  // request, and when the request names no id of the expected form.
  walk: string;
  // The reader's publications among `positiveIds` (ENG-251): they rank as
  // likes do, and a paper one of them scores best says so (`_semanticFromSeed`),
  // so the app names no like as the reason for it.
  seedIds: string[];
}

/**
 * A page of corpus papers in the asked categories and followed entities,
 * ranked by the reader's examples, recency and any eligible quality score.
 * Each paper says which asked categories it was found in
 * (`_fetchedFor`) and which follows (`_followedEntityMatches`).
 */
/**
 * A reader's ranked candidates, kept for the pages after the first. `paperId`
 * is the app's id of the paper once a page with `seen` has read it from its
 * row to check it against the filter, '' when the corpus no longer holds the
 * work: the next pages check it against theirs without reading it again.
 */
export interface RankedCandidate {
  workId: number; lanes: string[]; semanticScore?: number; paperId?: string;
  // Its `semanticScore` came from one of the reader's publications (`seedIds`,
  // ENG-251). A kept rank keeps its score and this mark together, as the
  // ranking that scored it left them; a rank of a ranking without
  // publications, before them included, was scored by examples alone.
  fromSeed?: boolean;
}
/**
 * The order a reader's pages were served from, in an entry of the reader's
 * alone, kept from the last page that changed it for WALK_KEPT_MS when its
 * pages skip seen papers, RANKING_KEPT_MS otherwise. `served`
 * counts the ranks of the pages served by their numbers, including the empty
 * ones of a page the order ran out on, which `ranks` holds as null.
 *
 * A page that skips seen papers walks the order from `walked`, the rank of the
 * first paper the last walk sent: that walk's filter held every rank before
 * it, or the corpus had dropped the work. A filter holds only the reader's
 * 2,000 most recent papers, so a walk from the top would send again the ones
 * seen before those; one that a page sent and the app never got is sent again.
 * `notable` is the asked categories' notable papers, which no rank holds,
 * walked the same way from `notableWalked`: with a liked vector, each interest
 * group's closest first (a group without one, its years in turns) and the
 * groups in turns by weight, otherwise the years in turns
 * (`notableYearsInTurns`), near copies of rejected papers last.
 *
 * A `final` order ranked less than 15 minutes ago (`rankedAt`) by the same
 * lanes in the same order, `order`, likes, rejections, interest groups and
 * version of their ranking (`rankedBy`, a digest, so the entry holds no liked
 * paper's id) serves the next pages as it is. Otherwise a next page keeps the
 * ranks served and the ones walked past, less the papers liked or rejected
 * since (an exact request's: excluded since), and the notable
 * papers walked past, and ranks the rest again; a page that skips seen papers
 * keeps of those the ones `keptPassed` keeps. With the ids the walks read
 * (`paperId`), the entry tells which ranks at the top of the reader's
 * ranking their filter held.
 *
 * Without likes, recency plus each candidate's eligible quality bounds its
 * rank score. An order that read only the deciding vectors records how many
 * ranks are exact (`decided`). Within 15 minutes, by the same inputs, it serves the
 * pages that end within those ranks as they are. Worker versions before
 * `decided` see an order that is not final, and rank again.
 */
export interface KeptRanking {
  ranks: Array<RankedCandidate | null>;
  served: number;
  final: boolean;
  decided?: number;
  notable: RankedCandidate[];
  walked: number;
  notableWalked: number;
  rankedAt: number;
  rankedBy: string;
}
/** Keeps each order for `keptMs` from its last write. */
export interface RankingCache {
  get(key: string): Promise<KeptRanking | null>;
  /** An order just ranked. */
  put(key: string, ranking: KeptRanking, keptMs: number): Promise<void>;
  /** An order read from the cache, with what its page changed: the pages served, the ids read, where the walks stopped. */
  update?(key: string, ranking: KeptRanking, keptMs: number): Promise<void>;
}

// How long an order serves the pages after the first as it was ranked
// (`rankedAt`); after that a page ranks it again after the ranks already
// passed, so papers filed since come next. An order paged by number is kept
// as long from the last page that changed it.
const RANKING_KEPT_MS = 15 * 60_000;
// How long a walk's order (pages that skip seen papers) is kept from the last
// page that changed it. A walk whose order is gone starts again from the top
// of the ranking and sends again, 15 a page, every paper the session was shown
// that the reader's filter no longer holds: past about 65 loads, for about as
// many loads as the session had. Two hours cover breaks of 20, 45 and 90
// minutes (ENG-103); privacy.html states this lifetime.
const WALK_KEPT_MS = 2 * 60 * 60_000;

// The main For You request sends groups and no follows. A followed topic can
// have no lane of its own, but its request still turns off areaLanes.
function ranksWithQuality(query: FeedQuery) {
  return query.sendsGroups && query.areaLanes && !query.exact && RECENCY_WEIGHT[query.order] > 0;
}

// How a page that sends interest groups is ranked from the same inputs: since
// 2026-11-13 its notable papers go by group, and unless it is daily a group
// without likes takes its categories in turns. A daily page that asks for no
// notable papers, which is what Most recent sends, ranks as before and names
// no version. A Worker that ranks the other pages otherwise names another
// version, so neither serves an order the other kept as its own: the next page
// ranks again after the ranks served and walked past. The groups' turns for
// the notable papers a request names, and the one group a notable paper
// belongs to (PR #520's reviews), keep the version: no deployed Worker had
// named it before them.
// Since 2026-11-24 the pages that add the quality score (`ranksWithQuality`)
// name a version of their own, and it changes with `QUALITY_WEIGHT`; the other
// pages that send groups rank as before and keep theirs.
const GROUPS_RANKING = '2026-11-24';
const GROUPS_RANKING_WITHOUT_QUALITY = '2026-11-13';

/**
 * The lanes in their order, `order`, the likes, the rejections and the
 * interest groups an order is ranked by, and for a page that sends groups,
 * other than a daily one without notable papers, the version of their
 * ranking, as a digest (`rankedBy`).
 */
async function rankingInputs(lanes: string[], query: FeedQuery, hybrid: boolean) {
  // The groups in their order, which decides the group an area's article goes to.
  const groups = query.groups.map(group => ({
    categories: [...group.categories].sort(),
    examples: [...group.exampleCategories].sort(),
    positives: [...group.positiveIds].sort(),
    weight: Math.round(group.weight * 100) / 100,
  }));
  // An exact request ranks the liked and rejected papers among its own; any
  // other request's inputs are as before it existed, but for the version of
  // the groups' ranking.
  const inputs = JSON.stringify({
    lanes, order: query.order, positives: [...query.positiveIds].sort(), negatives: [...query.negativeIds].sort(), groups,
    // Which examples are publications decides which ranks carry `fromSeed`; a request without any keeps its digest.
    ...(query.seedIds.length ? { seeds: [...query.seedIds].sort() } : {}),
    ...(query.exact ? { exact: true, areas: [...query.areas].sort() } : {}),
    ...(query.sendsGroups && (query.order !== 'daily' || query.notable > 0) ? {
      groupsRanking: ranksWithQuality(query) ? GROUPS_RANKING : GROUPS_RANKING_WITHOUT_QUALITY,
    } : {}),
    // A hybrid ranking (`LEXICAL_RANKING`) and the embedding's own keep their orders apart.
    ...(hybrid ? { lexical: LEXICAL_SHARE } : {}),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inputs));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A page of corpus papers in the asked categories and followed entities,
 * ranked by the reader's examples, recency and any eligible quality score.
 * Each paper says which asked categories it was found in
 * (`_fetchedFor`) and which follows (`_followedEntityMatches`).
 *
 * The first page ranks every candidate and leaves the order in `cache`; a
 * later page of the same request reads only its own papers from a final
 * order. Otherwise it ranks again, after the ranks already served or walked
 * past (KeptRanking): a paper that arrived since starts on this page, and
 * none served comes back. An order with nothing left to serve is not final:
 * the lanes may be about to fill. Nor is one ranked without likes from the
 * vectors that decide its first ranks alone (`readDecidingVectors`): it
 * serves the next pages that end within those ranks (`decided`), and a page
 * past them ranks again, from the vectors that decide it.
 *
 * With `skipsSeen`, the page is the first papers of the order the filter does
 * not hold, whatever `page` says, so a reload needs one request however many
 * pages the reader saw before (PAP-103); a false positive passes over a paper
 * the reader has not seen. A later page walks on from the first paper the
 * last walk sent, not from the top, and so does a first page that `continues`
 * when the reader's order is kept. When the order holds none, the page is
 * the one `page` names, papers the reader has seen, rather than none; it goes
 * on past the works the corpus has dropped, as a walk does. It still starts
 * at the rank `page` names, so it can send again the papers that the page
 * before it reached past dropped works; the app lists none twice and asks for
 * the next page. Past the last page it is none, as for a page asked by number
 * there. The paper ids the walk reads stay in the kept order, so a later page
 * reads only the ones no page has read.
 *
 * `ranksLeft` hears whether the order the page was served from holds ranks
 * past the ones the page took: a work the corpus dropped since counts, so a
 * page left short or empty by such works does not end the order.
 */
export async function readFeedPage(env: StoreEnv, query: FeedQuery, { now = Date.now(), cache, timings, ranksLeft }: {
  now?: number; cache?: RankingCache; timings?: FeedTimings; ranksLeft?: (left: boolean) => void;
} = {}) {
  const db = database(env);
  // An exact request's areas are the ones it asks for whole; another's, those of its categories.
  const areas = new Set(query.exact ? query.areas : LEAVES.filter(leaf => query.categories.includes(leaf.id)).map(leaf => leaf.area));
  const readsEconomics = [...areas].some(area => WORKING_PAPER_AREAS.has(area));
  const lanes = [...new Set([
    ...query.categories,
    ...(readsEconomics ? [WORKING_PAPERS_LANE] : []),
    ...(query.exact || query.areaLanes ? AREA_LANE_AREAS.filter(area => areas.has(area)).map(areaLane) : []),
    ...query.follows.map(follow => follow.lane),
  ])];
  if (lanes.length === 0) return [];
  timings?.count('lanes', lanes.length);
  timings?.count('groups', query.groups.length);
  // A page that skips seen papers goes on with its session's walk whatever
  // categories, interest groups and `order` it asks for: the app asks for the
  // reader's first ten categories by their interests, plans the groups again
  // with each first page, and asks for older papers past a lean toward them, all of
  // which a session changes. Those, the order of the lanes, the likes and the
  // rejections change the ranking (`rankedBy`), not the walk, so a change
  // ranks again after the ranks the session passed rather than from the top.
  // A daily walk is a feed apart from that one, and keeps a walk of its own,
  // one per run when the request names its run (`walk`).
  // Other pages keep an order per set of lanes and `order`. An exact request
  // keeps its orders apart from another's, and its walk per set of
  // categories, which are what it asks for rather than a plan the app
  // changes; any other request's key is as before it existed.
  const cacheKey = JSON.stringify({
    ...(query.skipsSeen
      ? { follows: [...new Set(query.follows.map(follow => follow.lane))].sort(), ...(query.order === 'daily' ? { order: query.order } : {}) }
      : { lanes: [...lanes].sort(), order: query.order }),
    excluded: [...query.excludedIds].sort(),
    pageSize: query.pageSize,
    notable: query.notable > 0,
    ...(query.exact ? { exact: true, areas: [...query.areas].sort() } : {}),
    ...(query.exact && query.skipsSeen ? { categories: [...query.categories].sort() } : {}),
    ...(query.walk ? { walk: query.walk } : {}),
  });
  const hybrid = lexicalRanking(env) === 'hybrid';
  const rankedBy = await rankingInputs(lanes, query, hybrid);
  const goesOn = query.page > 0 || query.continues;
  let step = Date.now();
  const kept = goesOn && cache ? await cache.get(cacheKey).catch(() => null) : null;
  if (goesOn && cache) {
    timings?.since('cacheRead', step);
    timings?.keptOrder(kept !== null);
  }
  // Counted in Workers Logs, without the reader or a paper: a page that goes
  // on with a walk (one past the first, or a first one that continues) whose
  // order this location does not hold, so the walk starts again from the top.
  // Another location answered, the cache evicted the entry early, or the
  // reader was away longer than WALK_KEPT_MS.
  if (!kept && goesOn && cache && query.skipsSeen) console.log('Feed walk has no kept order to go on with');
  const keptMs = query.skipsSeen ? WALK_KEPT_MS : RANKING_KEPT_MS;
  // A final order serves any page; one that decided its first ranks only, the pages within them.
  const rankedAgain = !kept || !(kept.final || (kept.decided !== undefined && (query.page + 1) * query.pageSize <= kept.decided))
    || kept.rankedBy !== rankedBy || now - kept.rankedAt >= RANKING_KEPT_MS;
  let ranking = kept?.ranks ?? [];
  let notable = kept?.notable ?? [];
  let walked = kept?.walked ?? 0;
  let notableWalked = kept?.notableWalked ?? 0;
  let decided: number | undefined;
  if (rankedAgain) {
    const ranked = await rankCandidates(db, lanes, query, now, timings, hybrid);
    ({ decided } = ranked);
    const passed = kept ? Math.max(Math.min(kept.served, query.page * query.pageSize), walked) : 0;
    // A page asked by number needs every rank served, empty ones included, at
    // its place. A paper liked or rejected since (excluded since, on an exact
    // request: `rankCandidates`) leaves its rank empty: a page
    // that finds nothing unseen falls back on these ranks, and would send it
    // again. A walk drops empty ranks, and the others past the limit it carries
    // (`keptPassed`), so its fallback page is counted over the ranks that remain
    // and starts further down by the ranks dropped before its first paper.
    let served = Array.from({ length: passed }, (_, index) => {
      const candidate = kept!.ranks[index] ?? null;
      return candidate && !ranked.excluded.has(candidate.workId) ? candidate : null;
    });
    if (query.skipsSeen) ({ ranks: served, walked } = keptPassed(served, walked, ranked.ranks, FEED_CANDIDATE_LIMIT + AREA_CANDIDATE_LIMIT));
    const shown = new Set(served.map(candidate => candidate?.workId));
    const notablePassed = keptPassed(notable.slice(0, notableWalked), notableWalked, ranked.notable, NOTABLE_READ_PER_YEAR * NOTABLE_YEARS * FEED_MAX_CATEGORIES);
    notableWalked = notablePassed.walked;
    const notableShown = new Set(notablePassed.ranks.map(candidate => candidate.workId));
    ranking = [...served, ...ranked.ranks.filter(candidate => !shown.has(candidate.workId))];
    notable = [...notablePassed.ranks, ...ranked.notable.filter(candidate => !notableShown.has(candidate.workId))];
  }
  const named = ranking.slice(query.page * query.pageSize, (query.page + 1) * query.pageSize).filter(candidate => candidate !== null);
  step = Date.now();
  const [own, unseen] = await Promise.all([
    query.skipsSeen && query.seen ? unseenRanks(db, ranking, query.seen, query.pageSize, { from: walked }) : null,
    // After the page's own papers, for the app to place: one it leaves out is
    // still unseen, so a later page offers it again. Read beside the walk; a
    // page that can have no paper of its own reads none.
    query.seen && query.notable > 0 && (query.skipsSeen ? ranking.some(candidate => candidate !== null) : named.length > 0)
      ? unseenRanks(db, notable, query.seen, query.notable, { from: notableWalked })
      : null,
  ]);
  // A walk with no unseen paper to send falls back on the page `page` names,
  // walked from its first rank as if the reader had seen nothing, so that page
  // too goes on past the works the corpus dropped.
  const walkNamed = () => unseenRanks(db, ranking, null, query.pageSize, { from: query.page * query.pageSize });
  let fallback = own && !own.unseen.length && !query.pastLastPage ? await walkNamed() : null;
  if (own || unseen) timings?.since('walk', step);
  step = Date.now();
  const works = dropUnservable(await readWorks(db, [...(own ? (fallback ?? own).unseen : named), ...(unseen?.unseen ?? [])].map(candidate => candidate.workId)));
  timings?.since('works', step);
  step = Date.now();
  // A walk trusts the ids pages left on the kept order, and a work the corpus
  // has dropped since (merged into another, evicted) has no row: the walk
  // goes on past it, and the order loses its id. A row the feed may no longer
  // show (retracted since) counts as dropped (`dropUnservable`).
  if (own?.unseen.length && query.seen) {
    await walkPastDropped(db, own, ranking, query.seen, query.pageSize, works);
    // Every unseen paper of the order is gone: the named page, as when it holds none.
    if (own.unseen.length === 0 && !query.pastLastPage) {
      fallback = await walkNamed();
      dropUnservable(await readWorks(db, fallback.unseen.map(candidate => candidate.workId))).forEach((row, workId) => works.set(workId, row));
    }
  }
  if (fallback?.unseen.length) await walkPastDropped(db, fallback, ranking, null, query.pageSize, works);
  if (unseen?.unseen.length && query.seen) await walkPastDropped(db, unseen, notable, query.seen, query.notable, works);
  // The walks past works the corpus dropped, which a page rarely needs.
  if (own || unseen) timings?.since('walk', step);
  const sent = fallback ?? own;
  const ranked = sent ? sent.unseen : named;
  const walks = {
    walked: own ? passedFirst(ranking, walked, own) : walked,
    notableWalked: unseen ? passedFirst(notable, notableWalked, unseen) : notableWalked,
  };
  const through = sent?.unseen.length ? sent.end : (query.page + 1) * query.pageSize;
  const left = ranking.length > through;
  ranksLeft?.(left);
  step = Date.now();
  if (rankedAgain && cache) {
    await cache.put(cacheKey, {
      ranks: ranking,
      served: (query.page + 1) * query.pageSize,
      final: decided === undefined && left,
      ...(decided !== undefined && left ? { decided } : {}),
      notable,
      ...walks,
      rankedAt: now,
      rankedBy,
    }, keptMs)
      .catch(error => console.warn('Feed ranking not cached', error));
    timings?.since('cacheWrite', step);
  } else if (kept && cache?.update) {
    const served = Math.max(kept.served, (query.page + 1) * query.pageSize);
    if (own?.read || fallback?.read || unseen?.read || served !== kept.served || walks.walked !== kept.walked || walks.notableWalked !== kept.notableWalked) {
      await cache.update(cacheKey, { ...kept, ranks: ranking, notable, served, ...walks }, keptMs)
        .catch(error => console.warn('Feed ranking not cached', error));
      timings?.since('cacheWrite', step);
    }
  }
  if (ranked.length === 0) return [];
  const notableIds = new Set(unseen?.unseen.map(candidate => candidate.workId));
  const candidates = [...ranked, ...(unseen?.unseen ?? [])];
  const categories = new Set(query.categories);
  return candidates.flatMap(candidate => {
    const row = works.get(candidate.workId);
    if (!row) return [];
    const paper = JSON.parse(row.paper) as Paper;
    // A retraction can land after the lane read or while a kept order is in use.
    if (!isFeedPublication(paper)) return [];
    // A notable lane's eligibility can be cached from before an ADS record
    // merged into the row: ADS cannot say a paper is retracted, so a notable
    // paper ADS brought waits for the enrichment, as the uncached check does.
    if (notableIds.has(candidate.workId) && paper.adsBibcode && !row.enriched_at) return [];
    const fetchedFor = candidate.lanes.filter(lane => categories.has(lane));
    const follows = query.follows.filter(follow => candidate.lanes.includes(follow.lane));
    return [{
      ...paper,
      _semanticScore: candidate.semanticScore,
      ...(candidate.fromSeed ? { _semanticFromSeed: true } : {}),
      ...(fetchedFor.length ? { _fetchedFor: fetchedFor } : {}),
      ...(follows.length ? { _followedEntityMatches: follows.map(({ type, canonicalId, displayName }) => ({ type, canonicalId, displayName: displayName || canonicalId })) } : {}),
      ...(notableIds.has(candidate.workId) ? { _notable: true } : {}),
    }];
  });
}

/**
 * Of the ranks an order passed (`ranks`, walked up to `walked`), the ones a
 * ranking again keeps ahead of its new ranks, and where its walk then starts.
 * It keeps every paper still among the `candidates`, so none comes back once
 * the filter no longer holds it. Of the others (a category the app no longer
 * asks for, a work the corpus dropped), it keeps the first `others` passed,
 * which the filter is the least likely to still hold when their category
 * comes back. It keeps no empty rank. Without this bound, a filter that holds
 * every paper, with another category on each page, would keep every earlier
 * ranking whole.
 */
function keptPassed(ranks: Array<RankedCandidate | null>, walked: number, candidates: RankedCandidate[], others: number) {
  const current = new Set(candidates.map(candidate => candidate.workId));
  let room = others;
  const keeps = ranks.map(candidate => {
    if (candidate === null) return false;
    if (current.has(candidate.workId)) return true;
    room -= 1;
    return room >= 0;
  });
  return {
    ranks: ranks.filter((candidate, index): candidate is RankedCandidate => keeps[index]),
    walked: keeps.slice(0, walked).filter(Boolean).length,
  };
}

/**
 * Moves the ranks a walk from `from` passed over ahead of the papers it found,
 * and returns where the next walk starts: past every rank the walk's filter
 * held (or that names a work the corpus dropped, or none), and at the papers
 * found, so one the app never got or did not place is found again. A later
 * filter that no longer holds the passed ones does not bring them back, and a
 * paper that a ranking after this one puts first stays ahead of the found
 * ones without holding the next walk back.
 */
function passedFirst(ranks: Array<RankedCandidate | null>, from: number, walk: Awaited<ReturnType<typeof unseenRanks>>) {
  const found = new Set(walk.unseen);
  const passed = ranks.slice(from, walk.end).filter(candidate => !candidate || !found.has(candidate));
  ranks.splice(from, walk.end - from, ...passed, ...walk.unseen);
  return from + passed.length;
}

/**
 * The first `wanted` of `ranks` from `from` whose papers the reader has not
 * seen, in order, how many ranks the walk took to find them (`end`), and
 * whether it read paper ids (`read`). The filter holds the ids the app was
 * served, so a candidate's is read from its row, unless a walk already left
 * it on the candidate (`paperId`) and the walk trusts it (not `recheck`): up
 * to rank 200, then 600, 1,400, 3,000 and so on, wherever the walk starts, so
 * a reader who has seen a few thousand papers costs a few reads, a whole
 * ranking of up to 12,600 ranks at most six, and pages that each walk on from
 * the last read each id once. Without `seen`, the reader has seen none.
 */
async function unseenRanks(db: D1Database, ranks: Array<RankedCandidate | null>, seen: BloomFilter | null, wanted: number, { from = 0, recheck = false } = {}) {
  const unseen: RankedCandidate[] = [];
  let end = from;
  let read = false;
  for (let bound = 200; end < ranks.length && unseen.length < wanted; bound = 2 * bound + 200) {
    if (bound <= end) continue;
    const chunk = ranks.slice(end, bound);
    const unread = chunk.filter((candidate): candidate is RankedCandidate => candidate !== null && (recheck ? candidate.paperId !== '' : candidate.paperId === undefined));
    if (unread.length) {
      const { results } = await db.prepare("SELECT w.id, w.paper ->> '$.id' AS paper_id FROM json_each(?) j JOIN works w ON w.id = j.value")
        .bind(JSON.stringify(unread.map(candidate => candidate.workId))).all<{ id: number; paper_id: string | null }>();
      const paperIds = new Map(results.map(row => [row.id, row.paper_id]));
      for (const candidate of unread) candidate.paperId = paperIds.get(candidate.workId) ?? '';
      read = true;
    }
    for (const candidate of chunk) {
      if (unseen.length === wanted) break;
      end += 1;
      if (candidate?.paperId && !(seen && hasSeenPaper(seen, candidate.paperId))) unseen.push(candidate);
    }
  }
  return { unseen, end, read };
}

/**
 * Takes out of `walk` the candidates whose work `works` lacks, and walks
 * `ranks` on for as many, reading their rows into `works`. A page left those
 * ids on the kept order before the corpus dropped the work; each loses its
 * id, so no later page reads it again or counts it as a paper. The ids left
 * on the ranks after them can name dropped works too, so the walk on reads
 * them again rather than trust them: one more walk however many works the
 * corpus dropped, not one per page of them. A work dropped between that walk
 * and the read of its row leaves the page one paper short.
 */
async function walkPastDropped(db: D1Database, walk: Awaited<ReturnType<typeof unseenRanks>>, ranks: Array<RankedCandidate | null>, seen: BloomFilter | null, wanted: number, works: Map<number, WorkRow>) {
  const found = walk.unseen.filter(candidate => works.has(candidate.workId));
  if (found.length === walk.unseen.length) return;
  const more = await unseenRanks(db, ranks, seen, wanted - found.length, { from: walk.end, recheck: true });
  dropUnservable(await readWorks(db, more.unseen.map(candidate => candidate.workId))).forEach((row, workId) => works.set(workId, row));
  for (const candidate of [...walk.unseen, ...more.unseen]) if (!works.has(candidate.workId)) candidate.paperId = '';
  walk.unseen = [...found, ...more.unseen.filter(candidate => works.has(candidate.workId))];
  walk.end = more.end;
  walk.read = true;
}

/**
 * The groups' ranks in one order, by smooth weighted round-robin: each turn
 * goes to the group most owed one, so a group of twice the weight takes every
 * other place of the other's, spread over the page rather than in a run. A
 * paper an earlier turn placed is passed over, and a group with no papers
 * left gives up its turns.
 */
export function interleaveByWeight(lists: RankedCandidate[][], weights: number[]) {
  const positions = lists.map(() => 0);
  const owed = lists.map(() => 0);
  const placed = new Set<number>();
  const merged: RankedCandidate[] = [];
  const next = (index: number) => {
    while (positions[index] < lists[index].length && placed.has(lists[index][positions[index]].workId)) positions[index] += 1;
    return lists[index][positions[index]];
  };
  for (;;) {
    const open = lists.flatMap((_, index) => (next(index) ? [index] : []));
    if (open.length === 0) return merged;
    open.forEach(index => { owed[index] += weights[index]; });
    const turn = open.reduce((best, index) => (owed[index] > owed[best] ? index : best));
    owed[turn] -= open.reduce((total, index) => total + weights[index], 0);
    const candidate = next(turn);
    positions[turn] += 1;
    placed.add(candidate.workId);
    merged.push(candidate);
  }
}

// The reader's likes reorder a keyword's papers only among each ten of its
// ranks, a page of the weekly listing as OpenAlex pages it: in "Best match"
// the keyword decides the order and the likes break its near-ties.
const KEYWORD_TIER = 10;

/**
 * "Best match" for a feed with keywords: `ranks`, with the papers a keyword
 * lane ranks (`placed`, `readKeywordRanks`) taken out into a queue for each
 * lane of `keywordLanes`, by rank. Within each ten ranks, the paper closest to
 * the reader's likes comes first (`semanticScore`); without likes the rank
 * alone decides, whatever the reader rejected (a rejection takes the score
 * below zero, which counts as zero). The other papers keep the order they came in. The keywords' queues
 * take turns with each other, and with those other papers when the feed has
 * another ingredient (`turnsWithRest`); a feed of keywords alone puts them
 * after every ranked paper. A queue that runs out gives up its turns.
 */
export function inKeywordTurns(ranks: RankedCandidate[], placed: ReadonlyMap<number, { lane: string; rank: number }>, keywordLanes: string[], turnsWithRest: boolean): RankedCandidate[] {
  const queues: RankedCandidate[][] = keywordLanes.map(() => []);
  const rest: RankedCandidate[] = [];
  for (const candidate of ranks) {
    const place = placed.get(candidate.workId);
    (queues[place ? keywordLanes.indexOf(place.lane) : -1] ?? rest).push(candidate);
  }
  const rankOf = (candidate: RankedCandidate) => placed.get(candidate.workId)!.rank;
  const tierOf = (candidate: RankedCandidate) => Math.floor((rankOf(candidate) - 1) / KEYWORD_TIER);
  const closeness = (candidate: RankedCandidate) => Math.max(0, candidate.semanticScore ?? 0);
  for (const queue of queues) {
    queue.sort((a, b) => tierOf(a) - tierOf(b) || closeness(b) - closeness(a) || rankOf(a) - rankOf(b));
  }
  return turnsWithRest ? inTurns([...queues, rest]) : [...inTurns(queues), ...rest];
}

const AREAS = new Set(LEAVES.map(leaf => leaf.area));
const areasOfLeaves = (categories: readonly string[]) => new Set(LEAVES.filter(leaf => categories.includes(leaf.id)).map(leaf => leaf.area));

/**
 * The groups that rank a candidate: those of the categories it was found
 * under. One found only in an area's journal lane or the working-paper series
 * goes to the group asking for most of that area's leaves (an area's group
 * rather than its new subarea's, in whichever order the app lists them; the
 * first on a tie), and one found only by a follow to the first group.
 */
function groupsOfCandidate(groups: FeedGroup[]) {
  const ownerOf = (areas: ReadonlySet<string>) => {
    const leaves = groups.map(group => LEAVES.filter(leaf => areas.has(leaf.area) && group.categories.includes(leaf.id)).length);
    const owner = leaves.reduce((best, count, index) => (count > leaves[best] ? index : best), 0);
    return leaves[owner] > 0 ? owner : undefined;
  };
  const areaOwners = new Map<string, number>();
  for (const [lane, areas] of [...[...AREAS].map(area => [areaLane(area), new Set([area])] as const), [WORKING_PAPERS_LANE, WORKING_PAPER_AREAS] as const]) {
    const owner = ownerOf(areas);
    if (owner !== undefined) areaOwners.set(lane, owner);
  }
  return (candidate: Candidate) => {
    const byCategory = groups.flatMap((group, index) => (candidate.lanes.some(lane => group.categories.includes(lane)) ? [index] : []));
    if (byCategory.length) return byCategory;
    const byArea = [...new Set(candidate.lanes.flatMap(lane => (areaOwners.has(lane) ? [areaOwners.get(lane)!] : [])))];
    return byArea.length ? byArea : [0];
  };
}

/**
 * The groups a like no group names ranks, by the first evidence of its area:
 * the app's leaves its stored paper names, matched against each group's
 * `exampleCategories`; else the area its primary category or arXiv archive
 * names, or else the areas whose journal lanes list it, matched
 * against the areas of those categories. A like of a known area no group
 * holds ranks none. In a request with such a like, the app's established
 * groups each hold their area's leaves, and the first of them those of every
 * area the reader never picked too, less the ones the reader removed: so a
 * like of an area the reader never picked ranks that group alone, and one no
 * group holds is a like of a removed subarea, or of an area the reader never
 * picked when every group is an added one. Only a like with no evidence ranks
 * every group.
 */
function groupsOfLike(groups: FeedGroup[]) {
  const exampleAreas = groups.map(group => areasOfLeaves(group.exampleCategories));
  return (paper: Partial<Paper> | undefined, laneAreas: string[]) => {
    const leaves = [paper?.primaryCategory, ...(paper?.categories ?? [])].filter((category): category is string => !!category && LEAF_IDS.has(category));
    if (leaves.length) return groups.flatMap((group, index) => (leaves.some(leaf => group.exampleCategories.includes(leaf)) ? [index] : []));
    const primaryArea = paper?.primaryCategory && AREAS.has(paper.primaryCategory)
      ? paper.primaryCategory : getArxivArchiveArea(paper?.primaryCategory);
    const areas = primaryArea ? [primaryArea] : laneAreas;
    if (areas.length) return groups.flatMap((_, index) => (areas.some(area => exampleAreas[index].has(area)) ? [index] : []));
    return groups.map((_, index) => index);
  };
}

// The areas whose journal lanes list each of these works, in one statement:
// the likes no group names, at most FEED_MAX_POSITIVES.
async function readAreaLanes(db: D1Database, workIds: number[]) {
  const areas = new Map<number, string[]>();
  if (workIds.length === 0) return areas;
  const { results } = await db.prepare("SELECT l.work_id, l.lane FROM json_each(?) j JOIN work_lanes l ON l.work_id = j.value WHERE l.lane LIKE 'area:%'")
    .bind(JSON.stringify(workIds)).all<{ work_id: number; lane: string }>();
  for (const row of results) areas.set(row.work_id, [...(areas.get(row.work_id) ?? []), row.lane.slice(areaLane('').length)]);
  return areas;
}

// Two read steps, one after the other. The first reads the works the
// request's ids name with the likes' and rejections' vectors, the candidates and their eligible quality scores,
// the notable lanes' window and the keyword lanes' ranks; the second, the
// candidates' vectors beside the notable check (D1 for cache misses) and the rows of the likes no
// group names. Of the pages that read vectors, those with a like with a
// vector, with `skipsSeen` or with order `daily` read every one beside the
// check; one with papers a keyword ranks, an exact page that reads no notable
// lane, reads every one too. A page asked by number with rejections alone,
// notable papers and an order other than `daily` waits for the check, and
// reads only the vectors that decide its ranks when it offers no notable paper
// (`readDecidingVectors`). `decided`: how many first ranks are the ones a read
// of every vector gives, when the others may not be.
async function rankCandidates(db: D1Database, lanes: string[], query: FeedQuery, now: number, timings?: FeedTimings, hybrid = false): Promise<{ ranks: RankedCandidate[]; notable: RankedCandidate[]; excluded: Set<number>; decided?: number }> {
  const started = Date.now();
  const notableLanes = query.notable > 0 ? query.categories.map(category => `${NOTABLE_LANE_PREFIX}${category}`) : [];
  // "Best match" of a custom feed follows its keywords' ranks (`inKeywordTurns`).
  const keywordLanes = query.exact && query.order === 'relevance' ? lanes.filter(isKeywordLane) : [];
  const [{ works, vectors: signals, terms: signalTerms }, dated, notableRead, placed] = await Promise.all([
    findWorksWithVectors(db, [...query.positiveIds, ...query.negativeIds, ...query.excludedIds], [...query.positiveIds, ...query.negativeIds], hybrid)
      .finally(() => timings?.since('keys', started)),
    // Each lane contributes its newest share of the candidates through its own
    // index range, which stops at the share: one query over the whole window
    // read every row of it (146k rows for five busy cs categories, 2026-10-22),
    // and D1 bills rows read. A quiet lane keeps its share instead of being
    // crowded out by a busy one; the area lanes share AREA_CANDIDATE_LIMIT.
    // The window is the corpus's own: what is past it has been evicted.
    // Only an exact request, a custom feed's, reads a keyword lane's older papers.
    readCandidates(db, lanes, query, now),
    notableLanes.length ? readNotableCandidates(db, notableLanes, now) : { inLanes: new Set<number>(), slice: [], offered: async () => [] },
    readKeywordRanks(db, keywordLanes),
  ]);
  timings?.since('wave1', started);
  // A lane's share of the candidates is its newest papers, and a keyword's
  // best matches are of any year: a ranked paper the share left out is
  // offered all the same.
  const read = new Set(dated.map(candidate => candidate.workId));
  const candidates: Candidate[] = [...dated, ...[...placed].flatMap(([workId, { lane, published }]) => (read.has(workId) ? [] : [{ workId, published, lanes: [lane] }]))];
  timings?.count('candidates', candidates.length);
  const workIdsOf = (ids: string[]) => [...new Set(ids.flatMap(id => works.has(id) ? [works.get(id)!] : []))];
  const positiveIds = workIdsOf(query.positiveIds);
  const negativeIds = workIdsOf(query.negativeIds);
  // The likes no group names: a profile stored before its examples had a category.
  const grouped = new Set(workIdsOf(query.groups.flatMap(group => group.positiveIds)));
  const ungrouped = positiveIds.filter(id => !grouped.has(id));
  const signalUnit = unitVectors(signals);
  const vectorsOf = (ids: number[]) => ids.flatMap(id => {
    const unit = signalUnit(id);
    return unit ? [unit] : [];
  });
  const likes = vectorsOf(positiveIds);
  const negatives = vectorsOf(negativeIds);
  // The reader's publications (ENG-251) that are not also one of their own
  // examples under another id. `signalUnit` gives one vector object per work,
  // so the groups' likes hold these same objects.
  const ownExampleWorks = new Set(workIdsOf(query.positiveIds.filter(id => !query.seedIds.includes(id))));
  const seedVectors = new Set(vectorsOf(workIdsOf(query.seedIds).filter(id => !ownExampleWorks.has(id))));
  // A liked paper is not offered again, and keeps its vector in the corpus. A
  // liked, rejected or excluded paper comes neither as a rank nor as a notable card.
  const excludedIds = query.excludedIds.flatMap(id => works.has(id) ? [works.get(id)!] : []);
  const excluded = new Set([...positiveIds, ...negativeIds, ...excludedIds]);
  const offeredOf = (notable: Candidate[]) => notable.filter(candidate => !excluded.has(candidate.workId));
  // An exact request ranks its liked and rejected papers among the others: of
  // its ranks, and of the ones an order kept, only the excluded ones leave.
  const unranked = query.exact ? new Set(excludedIds) : excluded;
  // A paper of the reader's notable lanes comes only as a notable card.
  const offered = candidates.filter(candidate => !unranked.has(candidate.workId) && !notableRead.inLanes.has(candidate.workId));
  const members: Candidate[][] = query.groups.map(() => []);
  const groupsOf = groupsOfCandidate(query.groups);
  for (const candidate of offered) groupsOf(candidate).forEach(index => members[index].push(candidate));
  // A page that sends groups, other than a daily one, ranks a group without
  // likes with its categories in turns (`categoriesInTurns`).
  const turnsWithoutLikes = query.sendsGroups && query.order !== 'daily';
  const vectors = new Map<number, Int8Array>();
  const candidateUnit = unitVectors(vectors);
  const unitOf = (candidate: Candidate) => candidateUnit(candidate.workId);
  // The ranks a page without likes decides: the diversity pool, and the page.
  const decidedRanks = Math.max(DIVERSITY_POOL, (query.page + 1) * query.pageSize);
  // Each D1 round trip for candidate vectors: a page without likes may need
  // several, one after the other.
  let vectorRounds = 0;
  let vectorCacheHits = 0;
  const { vectors: vectorCache, lexicalTerms: termsCache } = feedCaches(db);
  // The candidates' terms, read with their vectors when a hybrid ranking has likes to compare them with.
  const withTerms = hybrid && likes.length > 0;
  const candidateTerms = new Map<number, Uint32Array | null>();
  const readRound = async (workIds: number[]) => {
    const started = Date.now();
    const missing = workIds.filter(id => {
      const vector = vectorCache.get(id, started);
      if (!vector) return true;
      if (withTerms) {
        const terms = termsCache.get(id, started);
        if (terms === undefined) return true;
        candidateTerms.set(id, terms);
      }
      vectors.set(id, vector);
      vectorCacheHits += 1;
      return false;
    });
    if (missing.length === 0) return;
    vectorRounds += 1;
    const read = await readVectors(db, missing, withTerms);
    for (const [id, vector] of read.vectors) {
      vectors.set(id, vector);
      // A rewrite or fold can remove a vector and the next embedding pass can replace it.
      vectorCache.set(id, vector, 256 + vector.byteLength, started + 60_000);
    }
    for (const [id, terms] of read.terms) {
      candidateTerms.set(id, terms);
      termsCache.set(id, terms, 256 + (terms?.byteLength ?? 0), started + 60_000);
    }
  };
  const readEvery = (notableIds: number[]) => readRound([...offered.map(candidate => candidate.workId), ...notableIds]).then(() => true);
  let step = Date.now();
  const checked = notableRead.offered(timings);
  const [notableCandidates, everyRank, ungroupedWorks, ungroupedAreaLanes] = await Promise.all([
    checked,
    // Recency and quality are known before reading any candidate vectors.
    // With rejections alone, a page asked by number needs only the vectors
    // that decide its ranks, when it offers no notable paper; a walk past seen
    // papers can reach any rank, and so can a daily page, whose days reorder
    // the ranks the scores decide, and a feed's keywords, whose turns do. A
    // read of every vector takes those of the day's notable slice, beside the
    // check of which of them the lanes still offer: those it drops are read
    // for nothing. With a like it takes the papers the request names too,
    // which a group that shares a notable paper with another ranks to find
    // the paper's group (below); which groups share one comes from the check
    // that runs beside the read, so they are read whether or not any group
    // does. Without a like it leaves them out.
    !likes.length && !negatives.length ? true
      : likes.length || query.skipsSeen || query.order === 'daily' || placed.size
        ? readEvery(likes.length ? notableRead.slice : notableRead.slice.filter(id => !excluded.has(id)))
        : checked.then(notable => {
          const offeredNotable = offeredOf(notable);
          return offeredNotable.length
            ? readEvery(offeredNotable.map(candidate => candidate.workId))
            // With the categories in turns, a group's first ranks hold the
            // first ranks of each of its categories too.
            : readDecidingVectors(readRound, offered, turnsWithoutLikes
              ? [...members, ...members.flatMap((rows, index) => byCategory(rows, query.groups[index].categories, row => row.lanes))]
              : members, unitOf, scorer([], negatives, { now, order: query.order }), decidedRanks);
        }),
    readWorks(db, ungrouped),
    readAreaLanes(db, ungrouped),
    keepLiked(db, positiveIds, now),
  ]);
  // A page without likes scores the candidates it read between its rounds,
  // so on Workers that CPU is in this step, not in `rankCpu`.
  timings?.since('vectors', step);
  if (notableLanes.length) timings?.count('notable', notableCandidates.length);
  timings?.count('vectors', vectors.size);
  if (vectorRounds) timings?.count('vectorRounds', vectorRounds);
  if (vectorCacheHits) timings?.count('vectorCacheHits', vectorCacheHits);
  const groupedLikes = query.groups.map(group => workIdsOf(group.positiveIds));
  const likeGroups = groupsOfLike(query.groups);
  for (const id of ungrouped) {
    // A row evicted since `findWorksWithVectors` gives no evidence of its area.
    const row = ungroupedWorks.get(id);
    const paper = row ? JSON.parse(row.paper) as Partial<Paper> : undefined;
    likeGroups(paper, ungroupedAreaLanes.get(id) ?? []).forEach(index => groupedLikes[index].push(id));
  }
  const groupLikes = groupedLikes.map(vectorsOf);
  step = Date.now();
  const lexicalOf = withTerms ? lexicalBlends(offered, positiveIds, candidateTerms, signalTerms) : undefined;
  // Each group ranked by its own likes, then the page shared by weight.
  const scored = interleaveByWeight(members.map((rows, index) => {
    const ranked = rankByUnitVectors(rows, unitOf, groupLikes[index], negatives, { now, order: query.order, seedVectors, ...(lexicalOf ? { lexical: lexicalOf(groupedLikes[index]) } : {}) });
    return (turnsWithoutLikes && !groupLikes[index].length ? categoriesInTurns(ranked, query.groups[index].categories) : ranked)
      .map(({ row, semanticScore, fromSeed }) => ({ workId: row.workId, lanes: row.lanes, semanticScore, ...(fromSeed ? { fromSeed } : {}) }));
  }), query.groups.map(group => group.weight));
  const ranks = placed.size ? inKeywordTurns(scored, placed, keywordLanes, lanes.some(lane => !isKeywordLane(lane))) : scored;
  // A daily page goes day by day, the newest arrival's day first (UTC, by the
  // candidate's `arrival`); within a day, the ranks keep the order above (a
  // stable sort): with no recency, by score, then by publication date.
  if (query.order === 'daily') {
    const dayOf = new Map(offered.map(candidate => [candidate.workId, candidate.arrival!.slice(0, 10)]));
    ranks.sort((a, b) => dayOf.get(b.workId)!.localeCompare(dayOf.get(a.workId)!));
  }
  // A reader without likes gets the notable papers with the years in turns; a
  // rejection says nothing about the years they want, so it only moves near
  // copies of the rejected papers after the others, the nearest last. The
  // turns are taken before the excluded papers leave, as turns already passed:
  // on every fresh load the app excludes the latest cards it showed, notable
  // ones included, which would otherwise start the turns again from the first
  // year; the seen filter holds the ones before (ENG-166).
  const yearsInTurns = (rows: Candidate[], rowLanes: string[]) => notableYearsInTurns(rows, rowLanes)
    .map(row => ({ row, semanticScore: -rejection(unitOf(row), negatives) }))
    .sort((a, b) => b.semanticScore - a.semanticScore);
  const notableRank = ({ row, semanticScore, fromSeed }: { row: Candidate; semanticScore: number; fromSeed?: boolean }): RankedCandidate =>
    ({ workId: row.workId, lanes: row.lanes.map(lane => lane.slice(NOTABLE_LANE_PREFIX.length)), semanticScore, ...(fromSeed ? { fromSeed } : {}) });
  // With a like, as the page: each group ranks the notable papers of its
  // categories by its own likes, the closest first and without recency, since
  // they are years old by design, or with the years in turns when it has none
  // (2026-11-13), and the groups take turns by weight. A group's papers that
  // the request names (liked, rejected or excluded) take the group's first
  // turns before they leave the order, as turns already passed. Left out
  // before the turns, the cards a fresh load names would give every load's
  // first notable place to the same group (PR #520's review, 2026-11-15). A
  // paper the filter holds and the request does not name stays in the order,
  // and the walk passes over it.
  // A paper that the categories of several groups list is one group's, so the
  // turn that shows it and the turn it gives up once named are the same
  // group's (PR #520's review, 2026-11-17): the group whose ranking places it
  // highest for the ranking's length, measured as the number of papers that
  // group ranks above it divided by the number it ranks, not by how close it
  // is to the group's likes (Pablo's decisions of 2026-11-17 and 2026-11-18).
  // A tie goes to the group that asks for the first of the paper's categories
  // by id, not to the first in the request, whose order the app changes
  // between loads. A paper that two groups both rank first is such a tie,
  // whatever the number each ranks. The order decides only between two groups
  // that ask for one category, which the app does not send. Each group that
  // holds such a paper ranks every notable paper of its categories, the named
  // ones included. A group without likes ranks by its years in turns, so its
  // place for a paper says how soon its turns reach the paper's year and
  // category, not how close the paper is to anything. To find each paper's
  // group it takes its categories in id order, and to show its papers, in the
  // order the request asks them in (Pablo's decision of 2026-11-18). The app
  // orders them by affinity, which moves with skips and view times: when the
  // request's order also decided each paper's group, a swap moved papers
  // already shown to another group, and a swap on every load could pass a
  // paper over (PR #520's review, 2026-11-17). So while the likes, the
  // rejections, the day's slice and each group's categories stay the same, a
  // paper has the same group when a load shows it and when a later load names
  // it, in whatever order the request lists the groups, their categories and
  // the named papers, ties of score and date included. A like or a rejection ("Not interested") that changes the rankings can
  // move papers already shown to another group (Pablo's decision of
  // 2026-11-18): from the first load ranked so, each moved paper gives its old
  // group one extra turn and its new group one fewer. With two groups of equal
  // weight, k papers moved give the old group the next 2k cards, or 2k + 1
  // when its turn was next. A group with likes still shows its papers in the
  // order it ranks the ones the request does not name: in its ranking with
  // the named ones, the diversity pass would move their near copies down.
  const notableInGroupTurns = () => {
    const groupLanes = query.groups.map(group => group.categories.map(category => `${NOTABLE_LANE_PREFIX}${category}`));
    const ofLanes = groupLanes.map(lanes => notableCandidates.filter(candidate => candidate.lanes.some(lane => lanes.includes(lane))));
    const rank = (index: number, rows: Candidate[]): Array<{ row: Candidate; semanticScore: number; fromSeed?: boolean }> => (groupLikes[index].length
      ? rankByUnitVectors(rows, unitOf, groupLikes[index], negatives, { now, order: 'relevance', seedVectors })
      : yearsInTurns(rows, groupLanes[index]));
    // The groups whose categories list each paper.
    const holders = new Map<number, number[]>();
    ofLanes.forEach((rows, index) => rows.forEach(({ workId }) => holders.set(workId, [...holders.get(workId) ?? [], index])));
    const shares = ofLanes.map(rows => rows.some(({ workId }) => holders.get(workId)!.length > 1));
    // The order each group shows its papers in, from the order the request
    // asks. A group with likes ranks only the papers the request does not
    // name; the named papers that are its own take its first turns (below).
    const rankings = ofLanes.map((rows, index) => rank(index, groupLikes[index].length ? offeredOf(rows) : rows));
    // The rankings that find each shared paper's group, the named papers
    // included. The candidates come in the order the request lists its groups
    // and their categories in, and a ranking keeps its input's order where
    // scores and dates tie (`rankByUnitVectors`, whose diversity pass starts
    // from that order too). So a group with likes ranks them in work id order,
    // and a group without likes takes its categories in id order (above): no
    // order in the request decides a paper's group, ties included (PR #520's
    // review, 2026-11-18). A group that shares no paper decides no paper's group.
    const ownerRankings = ofLanes.map((rows, index) => (!shares[index] ? []
      : groupLikes[index].length ? rank(index, [...rows].sort((a, b) => a.workId - b.workId))
        : yearsInTurns(rows, [...groupLanes[index]].sort())));
    const places = ownerRankings.map(ranking => new Map(ranking.map(({ row }, place) => [row.workId, place])));
    const firstLane = (index: number, candidate: Candidate) => candidate.lanes.filter(lane => groupLanes[index].includes(lane)).sort()[0];
    const groupOf = (candidate: Candidate) => holders.get(candidate.workId)!.reduce((group, index) => {
      // place / length against the group's so far, multiplied out to compare whole numbers.
      const higher = places[index].get(candidate.workId)! * ownerRankings[group].length - places[group].get(candidate.workId)! * ownerRankings[index].length;
      return higher < 0 || (higher === 0 && firstLane(index, candidate) < firstLane(group, candidate)) ? index : group;
    });
    const groups = new Map(ofLanes.flat().map(candidate => [candidate.workId, groupOf(candidate)]));
    return interleaveByWeight(rankings.map((ranking, index) => {
      const passed = ofLanes[index].filter(row => excluded.has(row.workId) && groups.get(row.workId) === index).map(row => ({ row, semanticScore: 0 }));
      const shown = ranking.filter(({ row }) => !excluded.has(row.workId) && groups.get(row.workId) === index);
      return [...passed, ...shown].map(notableRank);
    }), query.groups.map(group => group.weight)).filter(candidate => !excluded.has(candidate.workId));
  };
  const notable = likes.length
    ? notableInGroupTurns()
    : yearsInTurns(notableCandidates, notableLanes).filter(({ row }) => !excluded.has(row.workId)).map(notableRank);
  timings?.since('rankCpu', step);
  return {
    ranks,
    notable,
    excluded: unranked,
    ...(everyRank ? {} : { decided: decidedRanks }),
  };
}

/**
 * The terms of a hybrid ranking (`LEXICAL_RANKING`): TF-IDF over the pool of
 * the offered candidates and the likes that have terms, and for a group's
 * likes, the blend `rankByUnitVectors` ranks it with. A group whose likes have
 * no terms ranks by the embedding alone.
 */
function lexicalBlends(offered: Candidate[], likes: number[], candidateTerms: ReadonlyMap<number, Uint32Array | null>, likeTerms: ReadonlyMap<number, Uint32Array | null>) {
  const stored = (id: number, terms: ReadonlyMap<number, Uint32Array | null>) => terms.get(id) ?? null;
  // Each paper once, whether it is offered, liked or both.
  const pool = new Map(offered.map(candidate => [candidate.workId, stored(candidate.workId, candidateTerms)]));
  for (const id of likes) if (!pool.has(id)) pool.set(id, stored(id, likeTerms));
  const weigh = lexicalWeighting([...pool.values()].filter(terms => terms !== null));
  const weighed = new Map<number, LexicalVector | null>();
  const vectorOf = (id: number, terms: ReadonlyMap<number, Uint32Array | null>) => {
    if (!weighed.has(id)) {
      const entries = stored(id, terms);
      weighed.set(id, entries ? weigh(entries) : null);
    }
    return weighed.get(id)!;
  };
  return (groupLikes: number[]): LexicalBlend<Candidate> | undefined => {
    const examples = groupLikes.flatMap(id => {
      const vector = vectorOf(id, likeTerms);
      return vector ? [vector] : [];
    });
    return examples.length ? { vectorOf: candidate => vectorOf(candidate.workId, candidateTerms), profile: lexicalProfile(examples) } : undefined;
  };
}

// How many candidates past the ranks it decides a page without likes reads
// first, for the ones a rejection moves down.
const DECIDING_MARGIN = 100;

/**
 * Reads, a round trip each `readRound`, the vectors of a ranking without likes,
 * highest possible score first, until the first `ranks` of each of `members` are
 * decided (each group's candidates and, when a group takes its categories in
 * turns, each of its categories'), and returns whether it read every
 * candidate's. Without likes its upper bound is recency plus eligible quality, what it
 * scores without a vector (`scorer`): once `ranks` candidates read come before
 * the first unread one of their list even at that one's most, no unread
 * candidate can reach those ranks, which hold the diversity pool. The ranks
 * past them place the unread candidates as if no rejection were near them.
 */
async function readDecidingVectors(
  readRound: (workIds: number[]) => Promise<unknown>,
  offered: Candidate[],
  members: Candidate[][],
  unitOf: (candidate: Candidate) => Float64Array | null,
  scoreOf: ReturnType<typeof scorer>,
  ranks: number,
) {
  const position = new Map(offered.map((candidate, index) => [candidate.workId, index]));
  const most = new Map(offered.map(candidate => [candidate.workId, scoreOf(null, candidate).score]));
  // A date that does not parse has no score to order by.
  if (![...most.values()].every(Number.isFinite)) {
    await readRound(offered.map(candidate => candidate.workId));
    return true;
  }
  // The ranking's order, and where it ties the candidates' own (a stable sort).
  const compare = (score: number, candidate: Candidate, otherScore: number, other: Candidate) => scoreOrder(score, candidate.published, otherScore, other.published)
    || position.get(candidate.workId)! - position.get(other.workId)!;
  const byUpperBound = [...offered].sort((a, b) => compare(most.get(a.workId)!, a, most.get(b.workId)!, b));
  const readAt = new Map(byUpperBound.map((candidate, index) => [candidate.workId, index]));
  const scores = new Map<number, number>();
  const scoreRead = (candidate: Candidate) => {
    let score = scores.get(candidate.workId);
    if (score === undefined) scores.set(candidate.workId, (score = scoreOf(unitOf(candidate), candidate).score));
    return score;
  };
  const decided = (group: Candidate[], read: number) => {
    // The group's first candidate not read: the others not read come after it.
    let edge: Candidate | undefined;
    for (const candidate of group) {
      if (readAt.get(candidate.workId)! >= read && (!edge || readAt.get(candidate.workId)! < readAt.get(edge.workId)!)) edge = candidate;
    }
    if (!edge) return true;
    const edgeMost = most.get(edge.workId)!;
    let before = 0;
    for (const candidate of group) {
      if (readAt.get(candidate.workId)! < read && compare(scoreRead(candidate), candidate, edgeMost, edge) < 0) before += 1;
    }
    return before >= ranks;
  };
  // Each round reads on to twice as far as the last, so a page deep in the
  // order, or a group with few high-scoring candidates, costs a few round
  // trips, not one per candidate it needs.
  for (let read = 0, upTo = ranks + DECIDING_MARGIN; ; upTo *= 2) {
    await readRound(byUpperBound.slice(read, upTo).map(candidate => candidate.workId));
    read = Math.min(upTo, byUpperBound.length);
    if (read === byUpperBound.length) return true;
    if (members.every(group => decided(group, read))) return false;
  }
}

// Each work's vector normalized the first time a ranking asks for it: a
// candidate several interest groups rank, or a like several groups rank by,
// is normalized once a request.
function unitVectors(vectors: Map<number, Int8Array>) {
  const units = new Map<number, Float64Array>();
  return (workId: number) => {
    const vector = vectors.get(workId);
    if (!vector) return null;
    let unit = units.get(workId);
    if (!unit) units.set(workId, (unit = unitVector(vector)));
    return unit;
  };
}

/**
 * The notable candidates with the years in turns, newest first, and the asked
 * lanes in turns within each year, each lane's rows newest first. A reader
 * without likes has nothing to rank them by and gets them in this order: one
 * paper of each year in turn, rather than every paper of the newest year first
 * (ENG-166); so does a group without likes beside one with likes, over its
 * own lanes. The lanes take their turns in the order the request asks them
 * in: the app sends the reader's established interests area by area, each in
 * its ranking of them, then the areas they added since and the app has not
 * learned yet, whatever their weight. The years start their turns from
 * successive lanes, so consecutive papers often come from different lanes
 * too. Not with one lane;
 * not from the last year of a round to the first of the next when the lane
 * count divides the years' count less two (2, 4 or 8 lanes over ten years);
 * and not where a year lacks papers of a lane, which shifts its turns. A
 * request that asks the lanes in another order, or a different set of lanes,
 * changes each year's first paper, so the turns can start again from the
 * newest year: a reader whose order swaps on every load moves through the
 * years at half the pace. The app's order moves with skips and view times.
 */
function notableYearsInTurns(candidates: Candidate[], lanes: string[]): Candidate[] {
  const byYear = new Map<string, Candidate[][]>();
  for (const candidate of candidates) {
    const year = candidate.published.slice(0, 4);
    if (!byYear.has(year)) byYear.set(year, lanes.map(() => []));
    // A paper listed by several lanes belongs to the first of them, in the
    // order the request asks, among the lanes whose day's slice offers it
    // (`candidate.lanes`, `readNotableCandidates`).
    byYear.get(year)![lanes.findIndex(lane => candidate.lanes.includes(lane))].push(candidate);
  }
  // A lane's rows newest first, as its read gives them (`readNotableCandidates`):
  // a paper several lanes list takes its place among its lane's rows by date,
  // not at the turn the merge of the lanes reached it.
  const newestFirst = (a: Candidate, b: Candidate) => (a.published === b.published ? a.workId - b.workId : a.published < b.published ? 1 : -1);
  const years = [...byYear.keys()].sort().reverse().map((year, index) => {
    const perLane = byYear.get(year)!.map(rows => rows.sort(newestFirst));
    return inTurns(perLane.map((_, lane) => perLane[(lane + index) % perLane.length]));
  });
  return inTurns(years);
}

// The rows found under these categories, each under the first of them that
// lists it, in their order; the others are left out.
function byCategory<T>(rows: T[], categories: string[], lanesOf: (row: T) => string[]) {
  const lists = categories.map((): T[] => []);
  for (const row of rows) {
    const index = categories.findIndex(category => lanesOf(row).includes(category));
    if (index >= 0) lists[index].push(row);
  }
  return lists;
}

/**
 * A group's ranking without likes with its categories in turns (2026-11-13):
 * the places its papers found under its categories hold go to them in turns,
 * each category's in score order, the first category of the group first; a paper
 * several of them list counts for the first. So a thin category beside busy
 * ones comes early instead of after their newer papers. A paper found only in
 * an area's journal lane, the working-paper series or a follow keeps its place.
 */
function categoriesInTurns<T extends { row: Candidate }>(ranked: T[], categories: string[]): T[] {
  const turns = inTurns(byCategory(ranked, categories, rank => rank.row.lanes));
  let next = 0;
  return ranked.map(rank => (categories.some(category => rank.row.lanes.includes(category)) ? turns[next++] : rank));
}

// The lists' items in turns: the first of each list, then the second of each.
function inTurns<T>(lists: T[][]): T[] {
  const turns: T[] = [];
  const longest = Math.max(0, ...lists.map(list => list.length));
  for (let position = 0; position < longest; position += 1) {
    for (const list of lists) if (position < list.length) turns.push(list[position]);
  }
  return turns;
}

// ─── Requests ───

const CATEGORY_ID = /^[\w.-]{1,32}$/;

export interface FeedRequestBody {
  categories?: unknown; follows?: unknown; positiveIds?: unknown; negativeIds?: unknown; excludedIds?: unknown; page?: unknown; pageSize?: unknown; order?: unknown;
  seen?: unknown; skipsSeen?: unknown; continues?: unknown; notable?: unknown; waitForLikes?: unknown; groups?: unknown;
  exact?: unknown; areas?: unknown; walk?: unknown; seedIds?: unknown;
}

// A run's id as the app draws it (crypto.randomUUID()), or another short opaque token.
const WALK_ID = /^[\w-]{8,64}$/;

const categoryIds = (value: unknown) => [...new Set((Array.isArray(value) ? value : []).map(text).filter(category => CATEGORY_ID.test(category)))];
const paperIds = (value: unknown) => [...new Set((Array.isArray(value) ? value : []).map(id => text(id).slice(0, 300)).filter(Boolean))];

// A group asks for at least one lane: no more groups than a request has lanes.
const FEED_MAX_GROUPS = FEED_MAX_CATEGORIES;
const FEED_MAX_GROUP_WEIGHT = 10;

function parseFeedGroups(value: unknown): FeedGroup[] {
  return (Array.isArray(value) ? value : []).flatMap((group: Partial<Record<keyof FeedGroup, unknown>> | null) => {
    const categories = categoryIds(group?.categories).slice(0, FEED_MAX_CATEGORIES);
    const weight = group?.weight;
    if (categories.length === 0 || typeof weight !== 'number' || !(weight > 0 && weight <= FEED_MAX_GROUP_WEIGHT)) return [];
    return [{
      categories,
      exampleCategories: categoryIds(group?.exampleCategories).slice(0, LEAF_IDS.size),
      positiveIds: paperIds(group?.positiveIds).slice(0, FEED_MAX_POSITIVES),
      weight,
    }];
  }).slice(0, FEED_MAX_GROUPS);
}

export function parseFeedRequest(body: FeedRequestBody | null): FeedQuery {
  const exact = body?.exact === true;
  // An exact request is one group, whatever groups it sends.
  const asked = exact ? [] : parseFeedGroups(body?.groups);
  // The areas an exact request asks for whole, each of the taxonomy's.
  const areas = exact ? categoryIds(body?.areas).filter(area => AREAS.has(area)).slice(0, FEED_MAX_AREAS) : [];
  // A request without groups, from a bundle published before them, is one group.
  const categories = exact
    ? [...new Set([...categoryIds(body?.categories).slice(0, FEED_MAX_EXACT_CATEGORIES), ...LEAVES.filter(leaf => areas.includes(leaf.area)).map(leaf => leaf.id)])]
    : (asked.length ? [...new Set(asked.flatMap(group => group.categories))] : categoryIds(body?.categories)).slice(0, FEED_MAX_CATEGORIES);
  // At most 10 journals on top of 20 other follows, whatever a client stored.
  const follows = servedFollows(Array.isArray(body?.follows) ? body.follows : [])
    .map(({ follow, lane }) => ({
      type: text(follow.type) as PaperFollowMatch['type'],
      canonicalId: text(follow.canonicalId).slice(0, 200),
      displayName: text(follow.displayName).slice(0, 200),
      lane,
    }));
  const positiveIds = [...new Set([...asked.flatMap(group => group.positiveIds), ...paperIds(body?.positiveIds)])].slice(0, FEED_MAX_POSITIVES);
  // Each group keeps what the union kept, and a group left without a lane goes.
  const groups = asked.length
    ? asked
      .map(group => ({ ...group, categories: group.categories.filter(category => categories.includes(category)), positiveIds: group.positiveIds.filter(id => positiveIds.includes(id)) }))
      .filter(group => group.categories.length > 0)
    : [{ categories, exampleCategories: categories, positiveIds, weight: 1 }];
  const negativeIds = [...new Set((Array.isArray(body?.negativeIds) ? body.negativeIds : []).filter((id): id is string => typeof id === 'string').map(id => id.trim().slice(0, 300)).filter(Boolean))].slice(0, FEED_MAX_POSITIVES);
  const excludedIds = [...new Set((Array.isArray(body?.excludedIds) ? body.excludedIds : []).filter((id): id is string => typeof id === 'string').map(id => id.trim().slice(0, 300)).filter(Boolean))].slice(0, FEED_MAX_EXCLUDED);
  const seen = body?.seen === undefined ? null : readFeedSeenFilter(body.seen);
  if (body?.seen !== undefined && !seen) throw new PaperStoreError('SEEN_INVALID', 400);
  const skipsSeen = seen !== null && body?.skipsSeen === true;
  const page = Math.max(0, Math.floor(Number(body?.page) || 0));
  return {
    categories,
    follows,
    positiveIds,
    groups,
    sendsGroups: asked.length > 0,
    negativeIds,
    excludedIds,
    // A page that skips seen papers walks on whatever its number, which the
    // app raises on every load; past the last page, it counts as the last.
    page: skipsSeen ? Math.min(page, FEED_MAX_PAGE) : page,
    pageSize: Math.min(Math.max(1, Math.floor(Number(body?.pageSize) || FEED_PAGE_SIZE)), FEED_MAX_PAGE_SIZE),
    order: body?.order === 'relevance' || body?.order === 'daily' ? body.order : 'recent',
    seen,
    skipsSeen,
    pastLastPage: skipsSeen && page > FEED_MAX_PAGE,
    continues: skipsSeen && body?.continues === true,
    // An exact request reads no notable lanes: one per leaf of its areas.
    notable: seen && !exact ? Math.min(Math.max(0, Math.floor(Number(body?.notable) || 0)), FEED_MAX_NOTABLE) : 0,
    // Not for the follows' request, even when no follow has a lane of its own
    // (a category topic): there the categories stand for followed topics
    // (FeedContext), matched by `_fetchedFor`, which an area-level article lacks.
    areaLanes: !(Array.isArray(body?.follows) && body.follows.length > 0),
    exact,
    areas,
    // Only a daily walk without `exact` (Most recent's) names its run. Any
    // other request, and any other value, names none and keeps its key.
    walk: skipsSeen && !exact && body?.order === 'daily' && typeof body.walk === 'string' && WALK_ID.test(body.walk) ? body.walk : '',
    seedIds: paperIds(body?.seedIds).filter(id => positiveIds.includes(id)),
  };
}

/** The stored papers these app ids name, in the order asked; ids the corpus lacks are left out. */
export async function readPapersByIds(env: StoreEnv, paperIds: string[]) {
  const db = database(env);
  const workByPaperId = await findWorks(db, paperIds);
  const works = await readWorks(db, [...new Set(workByPaperId.values())]);
  return paperIds.flatMap(id => {
    const row = works.get(workByPaperId.get(id)!);
    return row ? [JSON.parse(row.paper) as Paper] : [];
  });
}

/**
 * The most cited papers each of these leaves' lanes holds published since
 * `since`, at most `perLeaf` a leaf, the newer first among equals, with the
 * leaf that holds each. An unknown citation count sorts below a confirmed
 * zero. The weekly email of a reader who follows nothing it covers reads its
 * "From your interests" here: the corpus only, no source is asked (ENG-163).
 */
export async function readLeafHighlights(env: Pick<StoreEnv, 'PAPER_STORE'>, leaves: string[], since: string, perLeaf: number) {
  const asked = [...new Set(leaves)].filter(leaf => LEAF_IDS.has(leaf));
  if (asked.length === 0) return [];
  const db = database(env);
  const answers = await db.batch<{ lane: string; paper: string }>(asked.map(leaf => db.prepare(`SELECT l.lane, w.paper
    FROM work_lanes l JOIN works w ON w.id = l.work_id
    WHERE l.lane = ? AND l.published >= ?
    ORDER BY COALESCE(json_extract(w.paper, '$.citationCount'), -1) DESC, l.published DESC LIMIT ?`).bind(leaf, since, perLeaf)));
  return answers.flatMap(({ results }) => results.map(row => ({ leaf: row.lane, paper: JSON.parse(row.paper) as Paper })));
}

export const FEED_LAST_PAGE = FEED_MAX_PAGE;

// ─── Keeping D1 busy (ENG-116) ───

// D1 held the feed's requests 16-33 s before running anything 8 times from
// 2026-10-28 to 30, 6 of them after it had run nothing for 30 minutes or more.
// One query a minute reaches D1, to test whether idle causes the holds
// (worker/README.md, the paper store's ping).
export const PAPER_STORE_PING_CRON = '* * * * *';
// A ping is one round trip to WEUR; one past this was held, and its line says
// for how long.
const SLOW_PING_MS = 2_000;

/**
 * One row of `works`, on the primary every query of the store runs on (read
 * replication is off). SQLite answers `SELECT 1` without reading the
 * database; this reads one of its pages, at one row read a minute.
 */
export async function pingPaperStore(env: Pick<StoreEnv, 'PAPER_STORE'>) {
  const db = database(env);
  const started = Date.now();
  try {
    await db.prepare('SELECT 1 FROM works LIMIT 1').first();
  } finally {
    const totalMs = Date.now() - started;
    if (totalMs > SLOW_PING_MS) console.log(JSON.stringify({ event: 'slow_paper_store_ping', totalMs }));
  }
}
