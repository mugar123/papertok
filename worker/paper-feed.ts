import type { Paper } from '../src/models/paper.ts';
import type { WorkerEnv } from './env.ts';
import type { VerifiedIdentity } from './firebase-auth.ts';
import type { FeedRequestBody, KeptRanking, RankingCache, StoreEnv } from './paper-store.ts';
import type { QuotaRequest } from './request-quota-ledger.ts';
import type { FeedTimings } from './feed-timings.ts';

import {
  FEED_LAST_PAGE, KEEP_LIKED_DAYS, PaperStoreError, database, daysFromNow, embedWorks, findWorks, parseFeedRequest, readFeedPage,
  readPapersByIds, reserveFeedRequest,
} from './paper-store.ts';
import { followedLaneJob, ingestPaperIds, paperIdLookup } from './paper-sources.ts';
import { isKeywordLane } from './keyword-lanes.ts';
import { ARXIV_PACE_MAX_WAIT_MS, ARXIV_UPSTREAM_TIMEOUT_MS } from './arxiv-api.ts';
import { readBoundedJson } from './bounded-body.ts';
import { reserveRequestQuota } from './request-quota-ledger.ts';

// The routes that read the paper corpus (paper-store.ts) for a reader.

type FeedEnv = StoreEnv & WorkerEnv;

const ENOUGH_STORED_POSITIVES = 3;
const LIKED_LOOKUP_MAX_PAPERS = 10;
// The lookup of liked papers goes on after the page has answered (More like
// this waits LIKES_WAIT_MS for it at most), so it waits as long as the arXiv
// route itself may: a seat on arXiv's beat, then arXiv, plus
// a second for the route's cache read and the beat's ledger round trips. With
// the 2 s an inline lookup has, an answer arXiv sends later spends an app-wide
// seat and files nothing.
const LIKED_LOOKUP_DEADLINE_MS = ARXIV_PACE_MAX_WAIT_MS + ARXIV_UPSTREAM_TIMEOUT_MS + 1_000;
// A known followed lane is written again only when it is asked for more than
// 7 days after its last write; every write counts in the reader's and the app's
// lanes for the day (below). Were it written again whenever asked a day after
// its last write, 4,000 lanes asked for each morning would spend the app's day
// every day, and a lane asked for after them would never be written again
// before the first nightly run more than 14 days after its last write drops
// it (paper-harvest.ts). Written once a week, lanes asked for daily spend the
// app's day only on the days they fall due, and a lane refused on its day can
// still be written by an ask in the 7 days before the drop.
const FOLLOW_REFRESH_MS = 7 * 86_400_000;
// New followed lanes a reader's runs may harvest at once a day, and the whole
// app's. Runs spend the new follows' shares of OpenAlex and Workers AI
// (paper-sources.ts, paper-store.ts), but an author known by name is searched
// on the arXiv beat the app's readers share, and a project asks OpenAIRE,
// without a share: counted by lane, since one request can bring 30 (20 follows
// and 10 journals), this is
// what bounds them in a day. Past it a new follow is still registered, and the
// nightly run harvests it.
const NEW_LANES_HARVESTED_PER_READER = 20;
const NEW_LANES_HARVESTED_PER_DAY = 2_000;
// Followed lanes a reader may write a day, new or asked for again, and the
// whole app's. Every live lane due before another reader's waits ahead of it
// in the nightly refresh (paper-harvest.ts), and a lane stays live for 14 days
// after it was last written, so this bounds the lanes one account keeps live,
// and the wait they add, to about 14 days' worth. A request reads at most 20
// follows and 10 journals (`servedFollows` in src/utils/follow-lanes.ts) and a
// lane asked for again is written once in FOLLOW_REFRESH_MS at most, so the
// follows a reader asks for again take at most 30 of their 50 on any day
// (more when they are keywords, below), and none on most days, leaving 20 for
// new ones. Past it a new
// follow is not added: of the lanes nobody follows, only an OpenAlex topic's
// holds papers (paper-store.ts `recordLanes`), so any other new follow has an
// empty lane until a later request writes it. A lane asked for again keeps its
// last write.
const LANES_WRITTEN_PER_READER = 50;
const LANES_WRITTEN_PER_DAY = 4_000;
// What a keyword lane counts of both, new or asked for again: its harvest asks
// OpenAlex for two or three searches on its first night and each week
// (paper-sources.ts `harvestKeywordLane`), where another lane's asks one
// request. Counted as one lane, an account following 40 new keywords a day
// kept another reader's lane 13 nights from its nightly refresh; counted as
// three, 5, where a followed search's one request a night had kept it 6
// (measured 2026-11-14). A reader's 50 are 16 keywords a day, and following
// 20 of them takes 60 on the day all fall due, so four are written a day late.
const KEYWORD_LANE_WRITES = 3;
const lanesWritten = (lane: string) => (isKeywordLane(lane) ? KEYWORD_LANE_WRITES : 1);

// Papers the store lacks that an account's ids may have looked up and added
// in a UTC day, and every account's together (ENG-224). Each request brings up
// to LIKED_LOOKUP_MAX_PAPERS of them and an account has 60 requests a minute,
// so without a day's allowance one account added 864,000 papers a day, each
// kept for KEEP_LIKED_DAYS in a 10 GB database, and the recent ones entered
// the lanes that rank other readers' feeds. It is counted by lookup, before
// any provider is asked, so an id no provider knows spends it too: given back
// when nothing was stored, a script of made-up ids would ask the providers
// without limit. An id no lookup serves (`paperIdLookup`) spends nothing. A
// liked paper a provider does not have, or answers too late, is asked for
// again with the next first page and spends a unit each time.
//
// What the app sends (read from src/ on 2026-11-22, not from production
// traffic): one id for each like, save or PDF opened of a paper the store
// lacks (More like this), which only search results, Explorer pages and paper
// pages can show, since the feed's own cards are stored; up to 10 once when a
// profile with no learned interests loads; and up to 10 with each first page
// of a reader with fewer than ENOUGH_STORED_POSITIVES embedded likes, which
// ends once three of them are stored and embedded. A heavy day is about 60
// (50 such likes and a seed), so an account has five times that. The app's day is 20 accounts at their allowance, or 100 heavy days:
// at most 180,000 such papers kept at once.
const PAPERS_ADDED_PER_READER = 300;
const PAPERS_ADDED_PER_DAY = 6_000;

/**
 * Looks up and stores the papers of `absent` that a lookup serves and the
 * reader's day and the app's still have room for, in order; the rest are not
 * looked up, and a later request may bring them again. Papers the store holds never come here.
 * Returns how many it stored. A ledger that is missing, answers with an error
 * or cannot be reached adds nothing: the caller serves what the store has.
 */
async function addAbsentPapers(env: FeedEnv, uid: string, absent: string[], options: { keepUntil: string; deadlineMs?: number }) {
  const served = absent.filter(id => paperIdLookup(id));
  if (served.length === 0) return 0;
  const allowed = await reserveLanes(env, {
    periodKey: `store-new-papers:day:${new Date().toISOString().slice(0, 10)}`,
    subject: `uid:${uid}`,
    subjectLimit: PAPERS_ADDED_PER_READER,
    globalLimit: PAPERS_ADDED_PER_DAY,
  }, served);
  return allowed.length ? ingestPaperIds(env, allowed, options) : 0;
}

/**
 * Liked papers the corpus cannot rank against yet, fetched and embedded: only
 * for a profile with fewer than ENOUGH_STORED_POSITIVES ranked likes, since a
 * reader with a few already gets a ranked page. Embedded within the reader's
 * own share of the day and the readers' combined share (`embedWorks`). Returns
 * whether it stored a paper or a vector, which changes the reader's ranking.
 * Failures leave the likes already stored, and count as a change: what they
 * stored is unknown.
 */
async function addMissingPositives(env: FeedEnv, uid: string, positiveIds: string[]) {
  try {
    const db = database(env);
    const workByPaperId = await findWorks(db, positiveIds);
    const workIds = [...new Set(workByPaperId.values())];
    const { results } = workIds.length
      ? await db.prepare('SELECT v.work_id FROM json_each(?) j JOIN work_vectors v ON v.work_id = j.value').bind(JSON.stringify(workIds)).all<{ work_id: number }>()
      : { results: [] };
    if (results.length >= ENOUGH_STORED_POSITIVES) return false;
    const absent = positiveIds.filter(id => !workByPaperId.has(id)).slice(0, LIKED_LOOKUP_MAX_PAPERS);
    const stored = await addAbsentPapers(env, uid, absent, { keepUntil: daysFromNow(KEEP_LIKED_DAYS), deadlineMs: LIKED_LOOKUP_DEADLINE_MS });
    const found = await findWorks(db, positiveIds.slice(0, LIKED_LOOKUP_MAX_PAPERS));
    return stored + await embedWorks(env, [...new Set(found.values())], uid) > 0;
  } catch (error) {
    console.warn('Paper store could not add liked papers', error);
    return true;
  }
}

/**
 * The order the lookup of missing examples reads them in: the reader's own
 * examples before their publications (ENG-251), since it reads the first
 * LIKED_LOOKUP_MAX_PAPERS and the request lists the examples group by group.
 * A request without publications keeps its order.
 */
export function lookupOrder({ positiveIds, seedIds }: { positiveIds: string[]; seedIds: string[] }) {
  if (seedIds.length === 0) return positiveIds;
  const seeds = new Set(seedIds);
  return [...positiveIds.filter(id => !seeds.has(id)), ...positiveIds.filter(id => seeds.has(id))];
}

interface FollowedLane { lane: string; requested_at: string; harvested: number }

/**
 * The asked lanes some reader already follows, and whether each has finished
 * its first harvest: a lane's harvest records how far it got (`lane_state`)
 * once it has filed its papers. A keyword lane's row exists from its weekly
 * listing on, with no harvest (`harvested_through` '') until the night's
 * papers are filed too.
 */
async function readFollowedLanes(env: FeedEnv, lanes: string[]): Promise<FollowedLane[]> {
  if (lanes.length === 0) return [];
  const { results } = await database(env).prepare(`SELECT f.lane, f.requested_at, COALESCE(s.harvested_through, '') != '' AS harvested FROM json_each(?) j
    JOIN followed_lanes f ON f.lane = json_extract(j.value, '$[0]')
    LEFT JOIN lane_state s ON s.source = json_extract(j.value, '$[1]') AND s.lane = f.lane`)
    .bind(JSON.stringify(lanes.map(lane => [lane, followedLaneJob(lane)?.source ?? null])))
    .all<FollowedLane>();
  return results;
}

/**
 * Reserves each lane's units (`unitsOf`, one unless told otherwise) for as
 * many of `lanes`, in order, as the allowance has left; `addAbsentPapers`
 * reserves paper ids the same way, a unit each. All of them in one
 * reservation, or, when that is refused, the lanes that fit in what the
 * refusal says is left, in a second one: a lane that does not fit is passed
 * over, and a later one that does is taken. The app sends every follow with
 * each page, so lanes refused together would come back with every request
 * that day and keep the reader's last units from being used.
 */
async function reserveLanes(env: FeedEnv, allowance: Omit<QuotaRequest, 'amount'>, lanes: string[], unitsOf: (lane: string) => number = () => 1) {
  const ledger = env.REQUEST_QUOTA_LEDGER ?? null;
  const unitsFor = (taken: string[]) => taken.reduce((units, lane) => units + unitsOf(lane), 0);
  const whole = await reserveRequestQuota(ledger, { ...allowance, amount: unitsFor(lanes) });
  if (whole.accepted) return lanes;
  if (whole.subjectUsage === undefined || whole.globalUsage === undefined) return [];
  let left = Math.min(allowance.subjectLimit - whole.subjectUsage, allowance.globalLimit - whole.globalUsage);
  const fitting = lanes.filter(lane => {
    if (unitsOf(lane) > left) return false;
    left -= unitsOf(lane);
    return true;
  });
  if (fitting.length === 0) return [];
  return (await reserveRequestQuota(ledger, { ...allowance, amount: unitsFor(fitting) })).accepted ? fitting : [];
}

/**
 * Notes the followed lanes a reader asked for, so the daily harvest keeps them
 * served, and starts a harvest of the ones nobody had asked for yet: their
 * papers arrive for the reader's next page rather than tomorrow's. Both stay
 * within the reader's lanes for the day. Returns whether one of them, whoever
 * asked for it first, has not finished its first harvest yet, or finished it
 * after the page read its candidates (`harvestedBefore` holds the lanes that
 * had finished then): its papers can still arrive, or arrived after the page
 * was ranked.
 *
 * It reads the lanes itself, after the page, rather than take the read the
 * request made before it: a reader's next page can arrive before the previous
 * page has registered a new lane, and that early read would register it
 * again, with a second unit of the allowance and a second harvest.
 */
async function registerFollowedLanes(env: FeedEnv, uid: string, lanes: string[], harvestedBefore: Set<string>, now = Date.now()) {
  if (lanes.length === 0 || !env.PAPER_STORE) return false;
  const db = env.PAPER_STORE;
  const followed = await readFollowedLanes(env, lanes);
  const known = new Map(followed.map(row => [row.lane, row.requested_at]));
  const waiting = followed.some(row => !row.harvested || !harvestedBefore.has(row.lane));
  const unwritten = lanes.filter(lane => !known.has(lane) || Date.parse(known.get(lane)!) < now - FOLLOW_REFRESH_MS);
  if (unwritten.length === 0) return waiting;
  const day = new Date(now).toISOString().slice(0, 10);
  const written = await reserveLanes(env, {
    periodKey: `followed-lanes:day:${day}`,
    subject: `uid:${uid}`,
    subjectLimit: LANES_WRITTEN_PER_READER,
    globalLimit: LANES_WRITTEN_PER_DAY,
  }, unwritten, lanesWritten);
  if (written.length === 0) return waiting;
  const at = new Date(now).toISOString();
  await db.prepare(`INSERT INTO followed_lanes (lane, requested_at, registered_at) SELECT value, ?, ? FROM json_each(?) WHERE true
    ON CONFLICT (lane) DO UPDATE SET requested_at = excluded.requested_at`).bind(at, at, JSON.stringify(written)).run();
  const fresh = written.filter(lane => !known.has(lane));
  if (fresh.length === 0) return waiting;
  // A lane whose harvest does not start now waits for the daily one.
  const harvested = env.PAPER_HARVEST ? await reserveLanes(env, {
    periodKey: `follow-run-lanes:day:${day}`,
    subject: `uid:${uid}`,
    subjectLimit: NEW_LANES_HARVESTED_PER_READER,
    globalLimit: NEW_LANES_HARVESTED_PER_DAY,
  }, fresh) : [];
  if (harvested.length) {
    try {
      await env.PAPER_HARVEST?.create({ id: `follow-${day}-${crypto.randomUUID()}`, params: { lanes: harvested } });
    } catch (error) {
      console.warn('Followed lanes harvest did not start', error);
    }
  }
  return true;
}

/**
 * The reader's ranking in this location's cache, under a key built from the
 * verified uid and the request: one reader's order is never another's. Each
 * write keeps it for the time readFeedPage gives (WALK_KEPT_MS for a walk,
 * RANKING_KEPT_MS otherwise). Nothing can list the entries by reader, so
 * deleting an account leaves them to expire (privacy.html).
 *
 * The path names the entry's shape. Workers before KeptRanking keep a plain
 * list under `store-ranking/` and slice whatever they find there, so a
 * rollback reading this shape would throw; under its own path, neither
 * version reads the other's entries, and the next page is ranked again.
 * `store-ranking-v4/` holds the shape before `walked` and `rankedBy`.
 */
function rankingCache(uid: string): RankingCache | undefined {
  if (typeof caches === 'undefined') return undefined;
  const keyFor = async (key: string) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${uid}\n${key}`));
    const hex = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return new Request(`https://papertok.internal/cache/store-ranking-v5/${hex}`);
  };
  return {
    async get(key) {
      const cached = await caches.default.match(await keyFor(key));
      return cached ? cached.json<KeptRanking>() : null;
    },
    async put(key, ranking, keptMs) {
      await caches.default.put(await keyFor(key), new Response(JSON.stringify(ranking), {
        headers: { 'content-type': 'application/json', 'cache-control': `max-age=${keptMs / 1_000}` },
      }));
    },
  };
}

// How long More like this waits for the lookup of the paper just liked. The
// app gives up on the request at 3.5 s (STORE_TIMEOUT_MS), and the page is
// ranked after the wait.
const LIKES_WAIT_MS = 1_500;

/** Whether `work` settles within `ms`. It goes on either way. */
async function settlesWithin(work: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true, () => true),
      new Promise<false>(resolve => { timer = setTimeout(resolve, ms, false); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const LOOKUP_MAX_IDS = 30;
// Older bundles send every follow as stored. Leave room above the app's
// 16,000-byte trimming target for those requests (worker/README.md).
const MAX_BODY_BYTES = 20_480;

function readBody<T>(request: Request) {
  return readBoundedJson<T>(request, MAX_BODY_BYTES, {
    tooLarge: () => new PaperStoreError('PAYLOAD_TOO_LARGE', 413),
    invalid: () => new PaperStoreError('INVALID_JSON', 400),
  });
}

// The reference count OpenAlex reported stays in the stored row; the route
// does not serve it. The papers are copies read for this answer.
function withoutReportedReferenceCount(papers: Paper[]) {
  for (const paper of papers) delete paper.openAlexReferenceCount;
  return papers;
}

/**
 * `POST /store/papers`: a page of corpus papers for the reader's categories,
 * follows and likes, or with `ids`, the corpus's copies of those papers. A
 * page asked with `seen` and `skipsSeen` says `skipsSeen`: it passed over the
 * papers the filter holds, so the app has no later page to try for unseen
 * ones. An exact page asked by number (without `skipsSeen`) says whether a
 * later page can still bring papers (`more`): its order holds ranks past it,
 * and the route serves a later page (FEED_LAST_PAGE).
 */
export async function handleCorpusFeed(
  request: Request,
  env: FeedEnv,
  identity: Pick<VerifiedIdentity, 'uid'>,
  // Work the page does not wait for; awaited when nothing can outlive the response.
  later: (work: Promise<unknown>) => void | Promise<unknown> = work => work,
  timings?: FeedTimings,
): Promise<{ papers: Paper[]; skipsSeen?: true; more?: boolean; seedsScored?: true; loading?: Array<{ type: string; canonicalId: string }> }> {
  const bodyRead = Date.now();
  const body = await readBody<FeedRequestBody & { ids?: unknown }>(request).finally(() => timings?.since('body', bodyRead));
  // The reservation, timed on its own while the follows are read beside it.
  const reserve = () => {
    const started = Date.now();
    return reserveFeedRequest(env, identity.uid).finally(() => timings?.since('quota', started));
  };
  if (Array.isArray(body?.ids)) {
    const ids = [...new Set(body.ids.map(id => String(id ?? '').trim().slice(0, 300)).filter(Boolean))].slice(0, LOOKUP_MAX_IDS);
    if (ids.length === 0) throw new PaperStoreError('IDS_REQUIRED', 400);
    await reserve();
    const started = Date.now();
    const found = await findWorks(database(env), ids);
    const absent = ids.filter(id => !found.has(id)).slice(0, LIKED_LOOKUP_MAX_PAPERS);
    await addAbsentPapers(env, identity.uid, absent, { keepUntil: daysFromNow(KEEP_LIKED_DAYS) })
      .catch(error => console.warn('Paper store could not add asked papers', error));
    const papers = await readPapersByIds(env, ids);
    timings?.since('ids', started);
    return { papers: withoutReportedReferenceCount(papers) };
  }
  const query = parseFeedRequest(body);
  if (query.categories.length === 0 && query.follows.length === 0) {
    // Follows that are all categories, or name nothing a lane serves, have no
    // papers of their own. An exact request is served nothing else, so it asks for nothing.
    if (!query.exact && Array.isArray(body?.follows) && body.follows.length > 0) return { papers: [] };
    throw new PaperStoreError('LANES_REQUIRED', 400);
  }
  // Two follows can name one lane, such as two authors known by the same name.
  const lanes = [...new Set(query.follows.map(follow => follow.lane))];
  // The followed lanes that had finished their first harvest before the page
  // read its candidates. Read after the page only, a harvest that ended while
  // it ranked would look finished, though the page was ranked without its
  // papers. Read beside the reservation, so it adds no round trip.
  const followsRead = Date.now();
  const [, followed] = await Promise.all([
    reserve(),
    lanes.length ? readFollowedLanes(env, lanes).finally(() => timings?.since('follows', followsRead)) : [],
  ]);
  const harvestedBefore = new Set(followed.filter(row => row.harvested).map(row => row.lane));
  // For a request that asks for it (`exact`), the asked follows with no papers
  // yet because their lane, asked for the first time or still in its first
  // harvest, had not finished it: named only when there are some.
  const loading = query.exact
    ? query.follows.filter(follow => !harvestedBefore.has(follow.lane)).map(({ type, canonicalId }) => ({ type, canonicalId }))
    : [];
  const loadingField = loading.length ? { loading } : {};
  const saysMore = query.exact && !query.skipsSeen;
  if (query.page > FEED_LAST_PAGE) return { papers: [], ...(saysMore ? { more: false } : {}), ...loadingField };
  // Only a first page of categories looks up liked papers: the follows asked
  // beside it, and later pages, would repeat the same lookup.
  const looksUp = query.page === 0 && query.follows.length === 0 && query.positiveIds.length > 0;
  // More like this ranks by the paper just liked, which the corpus may not
  // have embedded yet: ranked before the lookup, its page would be newest
  // first. That request is not the feed's first paint and says so
  // (`waitForLikes`), so it waits for the lookup, up to LIKES_WAIT_MS; a
  // lookup still running then goes on after the answer. A reader's first
  // page never waits, one like or many.
  const waitsForLikes = looksUp && body?.waitForLikes === true;
  const lookupIds = lookupOrder(query);
  let lookup = waitsForLikes ? addMissingPositives(env, identity.uid, lookupIds) : null;
  // Finished in time: the ranking below reads what it stored.
  const waited = Date.now();
  if (lookup && await settlesWithin(lookup, LIKES_WAIT_MS)) lookup = null;
  if (waitsForLikes) timings?.since('likesWait', waited);
  const cache = rankingCache(identity.uid);
  let kept: [string, KeptRanking, number] | null = null;
  let ranksLeft = false;
  const papers = await readFeedPage(env, query, {
    cache: cache && {
      get: key => cache.get(key),
      // The ranks served and walked past, and the notable papers walked past,
      // at once, so that a next page asked before the work below ends goes on
      // after them. Those ranks serve no page as they are (`final`, `decided`).
      put: async (key, ranking, keptMs) => {
        kept = [key, ranking, keptMs];
        await cache.put(key, {
          ...ranking,
          ranks: ranking.ranks.slice(0, Math.max(ranking.served, ranking.walked)),
          notable: ranking.notable.slice(0, ranking.notableWalked),
          final: false,
          decided: undefined,
        }, keptMs);
      },
      update: (key, ranking, keptMs) => cache.put(key, ranking, keptMs),
    },
    timings,
    ranksLeft: left => { ranksLeft = left; },
  });
  // Otherwise after the page, not before it: a lookup can take seconds
  // (arXiv's pace), and the page is ranked by the likes the corpus has now.
  if (looksUp && !waitsForLikes) lookup = addMissingPositives(env, identity.uid, lookupIds);
  // The whole order serves the next pages only if this work leaves the
  // ranking as it was: a followed lane waiting for its first harvest, or
  // finishing it after the page read its candidates, or a like stored or
  // embedded, changes it.
  await later(Promise.all([
    registerFollowedLanes(env, identity.uid, lanes, harvestedBefore),
    lookup ?? false,
  ]).then(async ([waiting, added]) => {
    if ((kept?.[1].final || kept?.[1].decided !== undefined) && cache && !waiting && !added) await cache.put(...kept);
  }).catch(error => console.warn('Paper store follow-up failed', error)));
  return {
    papers: withoutReportedReferenceCount(papers),
    ...(query.skipsSeen ? { skipsSeen: true as const } : {}),
    ...(saysMore ? { more: ranksLeft && query.page < FEED_LAST_PAGE } : {}),
    // The app trusts `_semanticFromSeed` only from a Worker that says it marks it (ENG-251).
    ...(query.seedIds.length ? { seedsScored: true as const } : {}),
    ...loadingField,
  };
}
