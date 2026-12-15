import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { AuthorProgress, QualityCursor } from './paper-quality.ts';
import type { AbstractRetries } from './paper-enrichment.ts';
import type { EmbeddingCursor } from './paper-store.ts';
import type { WorkerEnv } from './env.ts';
import type { LaneJob } from './paper-sources.ts';
import type { UpstreamError } from './provider-runtime.ts';

import { CORPUS_DAYS, daysFromNow, embedPending, embedWorks, evictExpired, fillLexicalTerms, lexicalRanking, thinLeaves, thinLeavesReport } from './paper-store.ts';
import { ARXIV_HARVEST_SETS, FOLLOWED_SOURCES, SOURCES, SourceRefused, backfillLane, categoryLaneJobs, followedLaneJob, harvestArxivPage, harvestLane, notableLaneJobs } from './paper-sources.ts';
import { AuthorRateLimit, computePaperQuality, loadPaperAuthorImpact, prunePaperQuality } from './paper-quality.ts';
import { enrichPending } from './paper-enrichment.ts';
import { fileAreaPapers, storeLeafCentroids } from './leaf-filing.ts';

// arXiv announces at 20:00 US Eastern; by 02:30 UTC the day's records are listed.
export const PAPER_HARVEST_CRON = '30 2 * * *';
// arXiv asks harvesters to pause between requests; a 503 carries its own wait.
const PAGE_GAP = '5 seconds';
const EMBED_STEP_PAPERS = 256;
// While `LEXICAL_RANKING` is set (paper-store.ts), a run fills in the terms of
// up to 50,000 vectors stored without them, at about 0.3 ms of CPU each
// measured in Node: some 15 s of a run whose first invocation passed 120 s on
// five of seven nights (`cpu_ms`, wrangler.toml). The about 459,000 vectors of
// December 2026 take about ten runs, two D1 calls a step.
const LEXICAL_STEP_PAPERS = 2_000;
const LEXICAL_STEPS = 25;
// 25 to 50 papers per OpenAlex call: a step of 500 is about 20 calls, and a
// run's ENRICH_STEPS about 3,000 units of the nightly run's 3,700 of the
// harvest's share of the day (provider-runtime.ts). A larger backlog drains
// over the next runs. Each step takes the new papers first, then OpenAlex's
// misses, then the retries of young papers still without an abstract, which
// are counted for at most ABSTRACT_RETRY_UNITS (300) of those units a run, a
// count the calls sent can pass, then the 14-day refresh (paper-enrichment.ts).
//
// The steps of a run execute in one Worker invocation until a wait longer than
// the Workflows engine's 5-minute grace period, so every step's subrequests
// (fetches, D1 calls, Workers AI calls, the quota ledger, the cache) count
// against the invocation's `limits.subrequests` of wrangler.toml together: the
// lane phases' before, and then each enrichment batch with its two embedding
// steps, about 100 in production on 2026-10-25. The longest enrichment phase,
// ENRICH_STEPS batches, must fit in half of that limit, leaving the other half
// to the lanes, the backfill and the eviction (paper-harvest.test.ts).
const ENRICH_STEP_PAPERS = 500;
export const ENRICH_STEPS = 150;
// Followed lanes harvested a run, the longest due first: a lane is due from
// its last harvest or, never harvested, from when it was first followed, and
// the most recently written comes first among lanes due from the same time. A
// keyword lane costs ten units a night and twenty or thirty on the nights of
// its first and weekly listings, an entity one, of the 700 a day the
// nightly refresh of followed lanes may spend (paper-sources.ts); once they
// are spent, the run's other OpenAlex followed lanes wait and keep their turn.
// A harvest that fails otherwise is the lane's turn too (`harvestFollowedLane`).
// Neither asking for a lane again nor following new ones moves a lane ahead of
// one due earlier, so lanes one account follows after another reader's lane
// was refreshed, however many, wait behind it.
const FOLLOWED_LANES_PER_RUN = 400;
// The nights a followed lane waits after its provider rejected its request
// the first, second, third and later times in a row. A lane that keeps being
// rejected, such as a search OpenAlex answers with a 400, which still spends
// its ten units, is asked less and less often: from its fourth rejection, no
// sooner than 7 nights later, then behind every lane harvested before that date.
const FAILED_TURN_NIGHTS = [1, 2, 4, 7];
// Sixty pages per lane per run, split into five-page steps so a retry replays
// only one bounded group of historical reads.
const BACKFILL_STEPS = 12;
// A followed lane no request has written in this long (paper-feed.ts) is no
// longer harvested.
const FOLLOWED_LANE_DAYS = 14;
const PAGE_STEP = { retries: { limit: 5, delay: '1 minute', backoff: 'exponential' }, timeout: '5 minutes' } as const;
// An arXiv OAI page that fails three times is an outage, not a blip (2026-10-22:
// no answer within 90 s for an hour); the run moves on instead of waiting on it.
const OAI_STEP = { retries: { limit: 3, delay: '1 minute', backoff: 'exponential' }, timeout: '5 minutes' } as const;
// arXiv's OAI asks for a pause with a 503 and its Retry-After. A pause longer
// than this, or a fourth 503 in a row, is an outage too: the set ends there
// rather than holding the run for hours, and is harvested from the same day
// next time.
const OAI_MAX_WAIT_SECONDS = 300;
const OAI_MAX_WAITS = 3;
type AuthorStepResult = AuthorProgress | null | { seconds: number; firstAuthor: string } | { failed: string };
const AUTHOR_MAX_WAITS = 3;
const AUTHOR_STEP = { ...PAGE_STEP, timeout: '10 minutes' } as const;
const LANE_STEP = { retries: { limit: 2, delay: '1 minute', backoff: 'exponential' }, timeout: '10 minutes' } as const;

/** Where a set's harvest starts: the last day it was harvested to the end, else the corpus window. */
export async function harvestStart(db: D1Database, set: string, now = Date.now()) {
  const row = await db.prepare("SELECT harvested_through FROM lane_state WHERE source = 'arxiv-oai' AND lane = ?").bind(set)
    .first<{ harvested_through: string }>();
  return (row?.harvested_through || daysFromNow(-CORPUS_DAYS, now)).slice(0, 10);
}

// From the start of the UTC day `nights` from now, so that day's nightly run finds the lane due.
const dueAfter = (nights: number) => `${daysFromNow(nights).slice(0, 10)}T00:00:00.000Z`;

// The statuses that reject a lane's own request, as OpenAlex answers a search
// it cannot parse with a 400. A followed lane's text and ids travel in the
// query of a path every lane shares, so any other 4xx answers every lane
// alike: a 401 or 403 refusing our key or client, a 404 for a path that is
// gone, a 429.
const LANE_REJECTIONS = new Set([400, 414, 422]);

function rejectsLane(error: unknown) {
  return LANE_REJECTIONS.has(Number((error as UpstreamError)?.status));
}

// D1 failures belong to the Workflow's bounded retries, not the provider's
// refusal policy. Passing them over can leave a lane's papers unprocessed.
function isD1Error(error: unknown) {
  return error instanceof Error && error.message.startsWith('D1_');
}

interface FollowedTurn { failedTurns: number | null; retryAt: string | null }

/**
 * Harvest a due followed lane. Its outcome is persisted by a separate
 * Workflow step so a failed bookkeeping write does not repeat the provider
 * request or mark an unfinished harvest as served.
 */
async function harvestFollowedLane(env: WorkerEnv, job: LaneJob, run: number): Promise<FollowedTurn | null> {
  const db = env.PAPER_STORE!;
  const turns = await db.prepare('SELECT failed_turns, retry_at FROM followed_lanes WHERE lane = ?').bind(job.lane)
    .first<{ failed_turns: number; retry_at: string | null }>();
  if (!turns) {
    await harvestLane(env, job);
    return null;
  }
  if (turns.retry_at && Date.parse(turns.retry_at) > run) return null;
  try {
    await harvestLane(env, job);
    return { failedTurns: 0, retryAt: null };
  } catch (error) {
    if (isD1Error(error)) throw error;
    console.warn(`Harvest of ${job.source} ${job.lane} failed`, error);
    if (error instanceof SourceRefused) return null;
    if (rejectsLane(error)) {
      const failed = turns.failed_turns + 1;
      return { failedTurns: failed, retryAt: dueAfter(FAILED_TURN_NIGHTS[Math.min(failed, FAILED_TURN_NIGHTS.length) - 1]) };
    }
    return { failedTurns: turns.failed_turns, retryAt: dueAfter(1) };
  }
}

async function runLaneJobs(env: WorkerEnv, step: WorkflowStep, label: string, jobs: LaneJob[], followedRun?: number) {
  // Separate replay keys: one failed lane must not repeat or discard other
  // lanes' completed work. Steps can share an invocation's CPU allowance.
  for (const [round, job] of jobs.entries()) {
    let turn: FollowedTurn | null = null;
    try {
      turn = await step.do(`${label}: lanes ${round}`, LANE_STEP, async () => {
        if (followedRun !== undefined) return harvestFollowedLane(env, job, followedRun);
        try {
          await harvestLane(env, job);
        } catch (error) {
          if (isD1Error(error)) throw error;
          console.warn(`Harvest of ${job.source} ${job.lane} failed`, error);
        }
        return null;
      });
    } catch (error) {
      console.error(`Harvest of ${job.source} ${job.lane} failed past its step retries`, error);
      // A database outage does not spend a followed lane's turn. A hard
      // stop such as a CPU limit does, after the bounded retries are spent.
      if (followedRun !== undefined && !isD1Error(error)) turn = { failedTurns: null, retryAt: dueAfter(1) };
    }
    if (turn) {
      const outcome = turn;
      await phase(`record ${label} lane ${round}`, () => step.do(`${label}: result ${round}`, PAGE_STEP, async () => {
        await env.PAPER_STORE!.prepare('UPDATE followed_lanes SET failed_turns = COALESCE(?, failed_turns), retry_at = ? WHERE lane = ?')
          .bind(outcome.failedTurns, outcome.retryAt, job.lane).run();
      }));
    }
  }
}

async function followedJobs(db: D1Database, now: number) {
  // lane_state's key starts with the source: naming the followed lanes'
  // sources lets each lane's row be read by key. A lane whose last turn
  // failed is due from when it may be asked again, behind the lanes
  // harvested before then. A keyword lane that filed its weekly listing and
  // not yet a night's papers has a row with no harvest ('').
  const { results } = await db.prepare(`SELECT f.lane FROM followed_lanes f
    LEFT JOIN lane_state s ON s.source IN (SELECT value FROM json_each(?)) AND s.lane = f.lane
    WHERE f.requested_at >= ? AND (f.retry_at IS NULL OR f.retry_at <= ?)
    ORDER BY COALESCE(f.retry_at, NULLIF(s.harvested_through, ''), f.registered_at), f.requested_at DESC LIMIT ?`)
    .bind(JSON.stringify(FOLLOWED_SOURCES), daysFromNow(-FOLLOWED_LANE_DAYS, now), new Date(now).toISOString(), FOLLOWED_LANES_PER_RUN)
    .all<{ lane: string }>();
  return results.map(row => followedLaneJob(row.lane)).filter(Boolean) as LaneJob[];
}

// Each step claims after the last one's cursor. A step a Worker before the
// cursor stored returns a number: it has no `embedded`, so the phase ends
// there and the next run embeds the rest.
async function embedAll(env: WorkerEnv, step: WorkflowStep, lanes?: string[], phaseName = 'embed') {
  let after: EmbeddingCursor | undefined;
  for (let batch = 0; ; batch += 1) {
    const page = await step.do(`${phaseName} ${batch}`, PAGE_STEP, () => embedPending(env, EMBED_STEP_PAPERS, { lanes, after }));
    if (!page.embedded) break;
    after = page.after;
  }
}

async function fillAllLexicalTerms(env: WorkerEnv, step: WorkflowStep) {
  let after = 0;
  for (let batch = 0; batch < LEXICAL_STEPS; batch += 1) {
    const last = await step.do(`lexical terms ${batch}`, PAGE_STEP, () => fillLexicalTerms(env, LEXICAL_STEP_PAPERS, after));
    if (last === null) break;
    after = last;
  }
}

/**
 * A phase that failed past its step's retries is logged and passed over: the
 * corpus is the feed's only source, so one provider's outage must not cost the
 * others their day.
 */
async function phase(name: string, work: () => Promise<unknown>) {
  try {
    await work();
    return true;
  } catch (error) {
    console.error(`Paper harvest phase failed: ${name}`, error);
    return false;
  }
}

/**
 * The lanes no request has written in FOLLOWED_LANE_DAYS leave the harvest,
 * and the corpus forgets which papers they named and how far they got: a
 * followed search's text is gone with them.
 */
async function forgetFollowedLanes(db: D1Database, now: number) {
  const before = daysFromNow(-FOLLOWED_LANE_DAYS, now);
  const dropped = 'SELECT lane FROM followed_lanes WHERE requested_at < ?';
  await db.batch([
    db.prepare(`DELETE FROM work_lanes WHERE lane IN (${dropped})`).bind(before),
    db.prepare(`DELETE FROM lane_state WHERE lane IN (${dropped})`).bind(before),
    db.prepare('DELETE FROM followed_lanes WHERE requested_at < ?').bind(before),
  ]);
}

export interface HarvestParams { lanes?: string[]; arxivConferenceBackfill?: boolean; backfillFrom?: string; backfillUntil?: string }

// A conference reload reads at most this many UTC dates of arXiv OAI updates, so
// one run's pages and CPU stay small; a longer range takes several runs.
const CONFERENCE_BACKFILL_MAX_DAYS = 60;

/**
 * The UTC dates a conference reload reads, `YYYY-MM-DD` inclusive: the payload's
 * `backfillFrom` and `backfillUntil`, by default the 30 dates ending on the run date.
 * A malformed date, a reversed range, an end after the run date or a range of more
 * than CONFERENCE_BACKFILL_MAX_DAYS dates fails the run before it asks arXiv.
 */
function conferenceBackfillRange(payload: HarvestParams | undefined, started: number) {
  const today = new Date(started).toISOString().slice(0, 10);
  const from = payload?.backfillFrom ?? daysFromNow(-29, started).slice(0, 10);
  const until = payload?.backfillUntil ?? today;
  for (const day of [from, until]) {
    const time = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
    // Date.parse rolls 2026-02-30 over to March, so the date must read back unchanged.
    if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day) throw new Error(`Invalid conference backfill date: ${String(day)}`);
  }
  if (from > until) throw new Error(`Conference backfill starts after it ends: ${from} to ${until}`);
  if (until > today) throw new Error(`Conference backfill ends after the run date ${today}: ${until}`);
  const days = (Date.parse(until) - Date.parse(from)) / 86_400_000 + 1;
  if (days > CONFERENCE_BACKFILL_MAX_DAYS) throw new Error(`Conference backfill covers ${days} days, more than ${CONFERENCE_BACKFILL_MAX_DAYS}`);
  return { from, until };
}

/**
 * One run a day, as `PaperHarvestWorkflow` (instrumentation.ts): every arXiv
 * set harvested from where it last finished, every other source's lanes, the
 * notable lanes due their weekly listing, the lanes readers follow, and
 * embeddings before historical reads or maintenance. Each enriched batch is
 * embedded before the next one; backfill has a final embedding pass within the
 * same daily budget. After eviction, the run files the areas' journal articles
 * under leaves using their vectors. The final phases prune expired quality
 * data, look up author h-indexes within their OpenAlex allowance and score
 * recent papers (paper-quality.ts).
 * A run for newly followed lanes (`payload.lanes`) harvests those within the
 * new follows' share of OpenAlex and embeds only their papers: the rest of
 * the corpus is the daily run's to embed.
 */
export async function runPaperHarvest(env: WorkerEnv, event: Readonly<WorkflowEvent<HarvestParams | undefined>>, step: WorkflowStep) {
  if (!env.PAPER_STORE) throw new Error('PAPER_STORE is not bound');
  const db = env.PAPER_STORE;
  const started = event.timestamp.getTime();

  const followed = event.payload?.lanes;
  if (followed?.length) {
    const jobs = followed.map(followedLaneJob).filter(Boolean) as LaneJob[];
    await runLaneJobs(env, step, 'followed', jobs.map(job => ({ ...job, newFollow: true })), started);
    await phase('embed', () => embedAll(env, step, followed));
    return;
  }

  // The day the run started, so a run that crosses midnight records the day it covered.
  const today = event.timestamp.toISOString();
  const backfill = event.payload?.arxivConferenceBackfill === true;
  // Without the flag, a range would start the full nightly harvest and spend its provider budgets.
  if (!backfill && (event.payload?.backfillFrom !== undefined || event.payload?.backfillUntil !== undefined)) {
    throw new Error('backfillFrom and backfillUntil need arxivConferenceBackfill: true');
  }
  const range = backfill ? conferenceBackfillRange(event.payload, started) : undefined;
  for (const set of ARXIV_HARVEST_SETS) {
    // A set that fails is harvested from the same day on the next run, and so
    // are the ones after it: arXiv is down, and each would wait out its retries.
    const harvestSet = async () => {
      const from = range ? range.from : await step.do(`${set}: start`, () => harvestStart(db, set));
      let resumptionToken = '';
      // Step names are the replay keys, so each request gets its own number.
      for (let request = 0, waits = 0, done = false; !done; request += 1) {
        const page = await step.do(`${set}: request ${request}`, OAI_STEP, () => harvestArxivPage(env, { set, from, resumptionToken, conferenceBackfillUntil: range?.until }));
        if (page.retryAfterSeconds) {
          waits += 1;
          if (waits > OAI_MAX_WAITS || page.retryAfterSeconds > OAI_MAX_WAIT_SECONDS) {
            throw new Error(`arXiv OAI asked for ${page.retryAfterSeconds} s, 503 number ${waits} in a row`);
          }
          await step.sleep(`${set}: wait ${request}`, page.retryAfterSeconds * 1000);
          continue;
        }
        waits = 0;
        resumptionToken = page.resumptionToken;
        done = !resumptionToken;
        if (!done) await step.sleep(`${set}: gap ${request}`, PAGE_GAP);
      }
      if (backfill) return;
      await step.do(`${set}: finish`, async () => {
        await db.prepare(`INSERT INTO lane_state (source, lane, harvested_through) VALUES ('arxiv-oai', ?, ?)
          ON CONFLICT (source, lane) DO UPDATE SET harvested_through = excluded.harvested_through`).bind(set, today).run();
      });
    };
    if (backfill) await harvestSet();
    else if (!await phase(`arXiv ${set}`, harvestSet)) break;
  }
  if (backfill) return;
  await phase('carry arXiv vectors', () => step.do('carry arXiv vectors', carryArxivVectors(db)));

  await phase('category lanes', () => runLaneJobs(env, step, 'categories', categoryLaneJobs()));
  // Before eviction, which drops a notable paper two weeks after its last listing.
  await phase('notable lanes', async () => runLaneJobs(env, step, 'notable', await step.do('notable lanes', () => notableLaneJobs(db, started))));
  await phase('followed lanes', async () => runLaneJobs(env, step, 'followed', await step.do('followed lanes', () => followedJobs(db, started)), started));

  await phase('enrich', async () => {
    // What the run's abstract retries may still do, from one batch to the
    // next; the first batch starts them with their whole allowance.
    let retries: AbstractRetries | undefined;
    for (let batch = 0; batch < ENRICH_STEPS; batch += 1) {
      const allowed = retries;
      const enriched = await step.do(`enrich ${batch}`, PAGE_STEP, () => enrichPending(env, ENRICH_STEP_PAPERS, Date.now(), allowed));
      retries = enriched.retries;
      for (let start = 0; start < enriched.workIds.length; start += EMBED_STEP_PAPERS) {
        const ids = enriched.workIds.slice(start, start + EMBED_STEP_PAPERS);
        await step.do(`embed enriched ${batch}:${start}`, PAGE_STEP, () => embedWorks(env, ids, undefined));
      }
      if (enriched.stop) break;
    }
  });
  await phase('embed', () => embedAll(env, step));
  if (lexicalRanking(env) !== 'off') await phase('lexical terms', () => fillAllLexicalTerms(env, step));
  // Each retry replays at most the lane's backfillPages allowance.
  for (const job of categoryLaneJobs().filter(job => SOURCES[job.source].backfillPages)) {
    for (let round = 0; round < BACKFILL_STEPS; round += 1) {
      const name = `backfill ${job.source} ${job.lane}${round ? ` ${round}` : ''}`;
      if (!await phase(name, () => step.do(name, LANE_STEP, () => backfillLane(env, job)))) break;
    }
  }
  await phase('embed backfill', () => embedAll(env, step, undefined, 'embed backfill'));
  await phase('evict', async () => {
    let after: number | null = 0;
    for (let batch = 0; after !== null; batch += 1) {
      const cursor: number = after;
      after = await step.do(`evict ${batch}`, PAGE_STEP, () => evictExpired(env, started, cursor));
    }
    await step.do('forget followed lanes', () => forgetFollowedLanes(db, started));
  });
  await phase('thin leaves', () => step.do('thin leaves', async () => {
    const report = thinLeavesReport(await thinLeaves(db, started));
    console.log(report.line);
    return report.summary;
  }));
  // Apart, so a failed recomputation still files by the last run's centroids.
  await phase('leaf centroids', () => step.do('leaf centroids', () => storeLeafCentroids(env, started)));
  await phase('file area papers', () => step.do('file area papers', () => fileAreaPapers(env)));
  await phase('prune paper quality', async () => {
    for (let batch = 0; ; batch += 1) {
      if (!await step.do(`prune paper quality ${batch}`, PAGE_STEP, () => prunePaperQuality(db, started))) break;
    }
  });
  await phase('author impact', async () => {
    let progress: AuthorProgress | null = { after: null, pending: [] };
    let lastWaitedAuthor: string | null = null;
    let waits = 0;
    for (let batch = 0; progress; batch += 1) {
      const page: AuthorProgress = progress;
      const result = await step.do(`author impact ${batch}`, AUTHOR_STEP, async (): Promise<AuthorStepResult> => {
        try {
          return await loadPaperAuthorImpact(db, env, started, page);
        } catch (error) {
          if (isD1Error(error)) throw error;
          if (error instanceof AuthorRateLimit) return { seconds: error.seconds, firstAuthor: error.firstAuthor };
          // Fail the phase outside the step so its D1 retries cannot repeat a refused provider call.
          return { failed: error instanceof Error ? error.message : String(error) };
        }
      });
      if (result && typeof result === 'object' && 'failed' in result) throw new Error(result.failed);
      if (result && typeof result === 'object' && 'seconds' in result) {
        if (waits >= AUTHOR_MAX_WAITS || lastWaitedAuthor === result.firstAuthor) {
          console.warn(`Stopping author impact for this run: HTTP 429 for ${result.firstAuthor} after ${waits} waits`);
          break;
        }
        waits++;
        lastWaitedAuthor = result.firstAuthor;
        await step.sleep(`author wait ${batch}`, result.seconds * 1000);
      } else {
        progress = result;
        lastWaitedAuthor = null;
      }
    }
  });
  await phase('paper quality', async () => {
    let after: QualityCursor | null = null;
    for (let batch = 0; ; batch += 1) {
      const page: QualityCursor | null = after;
      after = await step.do(`paper quality ${batch}`, PAGE_STEP, (): Promise<QualityCursor | null> => computePaperQuality(db, started, page));
      if (!after) break;
    }
  });
}

/**
 * The arXiv-only store of 0001 embedded its papers already: their vectors move
 * to the corpus rows the same papers now have, rather than being bought again.
 * Only while a row keeps the text that was embedded: a new version drops the
 * row's vector, and the old one must not come back. A no-op once a later
 * migration drops the old tables.
 */
export function carryArxivVectors(db: D1Database) {
  return async () => {
    try {
      const result = await db.prepare(`INSERT OR IGNORE INTO work_vectors (work_id, embedding)
        SELECT k.work_id, substr(v.embedding, 1, 256) FROM paper_vectors v
        JOIN papers p ON p.arxiv_id = v.arxiv_id
        JOIN work_keys k ON k.key = 'arxiv:' || lower(v.arxiv_id)
        JOIN works w ON w.id = k.work_id
        WHERE w.paper ->> 'title' = p.title AND w.paper ->> 'abstract' = p.abstract`).run();
      return result.meta.changes;
    } catch (error) {
      if (/no such table/i.test(String((error as Error)?.message))) return 0;
      throw error;
    }
  };
}
