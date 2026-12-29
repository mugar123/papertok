import type { CorpusPageRequest } from '../services/paper-store-service.ts';
import { MAX_FOLLOWED_JOURNALS, type FollowEntity } from '../utils/following.ts';
import type { InterestGroup, InterestMemoryInput } from '../utils/interest-memory.ts';

import { corpusPositiveIds } from '../services/paper-store-service.ts';
import { resolveWithin } from '../utils/async-timing.ts';
import { coldAddedInterests, dormantCategories, interestProgress, planInterestGroups } from '../utils/interest-memory.ts';
import { positiveExampleKinds, type InteractionProfile } from '../utils/interaction-profile.ts';
import { PAGE_SIZE } from './feed-pagination.ts';

// How many papers the followed entities add to a page.
export const FOLLOWED_PER_PAGE = 6;

/**
 * What the pages of one For You list rank by (ENG-137): the reader's interest
 * groups, every example they rank by, what the reader removed, how far the
 * app has learned each interest and which added ones it is still learning. The
 * scoring of the list's cards reads the last three, so they hold still with
 * the groups.
 */
export interface FeedPlan {
  groups: InterestGroup[];
  unassignedPositiveIds: string[];
  positiveIds: string[];
  exampleKindsById?: CorpusPageRequest['exampleKindsById'];
  dormantCategories: string[];
  interestProgress: Record<string, number>;
  coldAdded: string[];
}

type SharedRequest = Pick<CorpusPageRequest, 'page' | 'order' | 'negativeIds' | 'excludedIds' | 'seen' | 'firstScreen'>;

/**
 * The plan for a page: a new one on a list's first page, and the list's own
 * on the pages after it. The groups' weights move as the reader sees cards,
 * and the Worker's pages follow one ranking only while the groups stay the
 * same. A later page with no plan (the list came from a snapshot) plans anew.
 */
export function feedPlanFor(current: FeedPlan | null, page: number, input: InterestMemoryInput, profile?: InteractionProfile): FeedPlan {
  if (current && page > 0) return current;
  const { groups, unassignedPositiveIds } = planInterestGroups(input);
  // A publication the reader has not liked, saved or read is no reason a card
  // can name (ENG-251): it has no kind, and fetchCorpusPage tells the Worker
  // which ids are publications. It comes after the reader's own examples.
  const examples = new Set(input.examples.map(example => example.id));
  const positiveIds = corpusPositiveIds(groups, unassignedPositiveIds, id => examples.has(id));
  return {
    groups,
    unassignedPositiveIds,
    positiveIds,
    ...(profile && { exampleKindsById: positiveExampleKinds(profile, positiveIds.filter(id => examples.has(id))) }),
    dormantCategories: dormantCategories(input.selected, input.deselected),
    interestProgress: interestProgress(input),
    coldAdded: coldAddedInterests(input),
  };
}

/**
 * Whether a load's requests may wait the first screen's longer deadline
 * (`firstScreen`): a load that replaces a list with no cards shown
 * (`hasPapers` false), which is the screen the reader waits on: a cold entry,
 * an interests edit or a mode switch that emptied the list, Try again, or a
 * follow change after the error. That includes the later pages it fetches
 * while every card of its first page was seen. A load over shown cards (a
 * refresh, a follow change, an interests edit that restored a saved page,
 * their automatic retry) keeps the store's usual deadline; blocking next pages
 * use `waitsForMainPage`.
 * The automatic retry of a first screen that timed out has had its wait
 * (`retriesTimeout`, automaticRetry in feed-load-failure.ts).
 *
 * `hasPapers` is the list of the render that started the load. A caller that
 * emptied or filled the list just before, which that render does not show
 * yet, says what is on screen with `listShown`.
 */
export function waitsAsFirstScreen({ reset, hasPapers, listShown = hasPapers, retriesTimeout = false }: { reset: boolean; hasPapers: boolean; listShown?: boolean; retriesTimeout?: boolean }) {
  return reset && !listShown && !retriesTimeout;
}

/**
 * Whether the main and followed corpus requests wait the longer blocking-page
 * deadline (`FIRST_SCREEN_TIMEOUT_MS`, 10 s): a first screen
 * (`waitsAsFirstScreen`) or a next-page load (`!reset`), where the reader has
 * reached the end of the loaded cards and the Worker's 60 s auth cache or
 * 15 min ranking cache may be cold. Refreshes over shown cards and the
 * immediate retry after a 10 s first-screen timeout keep `STORE_TIMEOUT_MS`
 * (3.5 s).
 */
export function waitsForMainPage(load: Parameters<typeof waitsAsFirstScreen>[0]) {
  return waitsAsFirstScreen(load) || !load.reset;
}

/** The reader's interests, asked by group. */
export function mainCorpusRequest(plan: FeedPlan, shared: SharedRequest): CorpusPageRequest {
  return { ...shared, groups: plan.groups, positiveIds: plan.unassignedPositiveIds, exampleKindsById: plan.exampleKindsById, pageSize: PAGE_SIZE };
}

/**
 * The answers of one screen's requests, started together just before this
 * call. The main page is awaited until its own deadline; each optional source
 * (the follows, exploration) holds the screen for its budget at most, counted
 * from this call, and gives no papers when it fails or runs out. On a first
 * screen (`firstScreen`, waitsAsFirstScreen), or for a source marked
 * `waitWithMain` (follows on a blocking next page), an answer that arrived
 * after its budget but while the main page was awaited is kept, since the
 * reader waited for it anyway (ENG-116); a refresh over shown cards and
 * exploration on a next page leave it out. An optional source's failure is
 * handled from this call, so one that fails while the main page is awaited is
 * not reported as an unhandled rejection. A progressive first screen can show
 * usable main results and consume unfinished sources separately, with the same
 * deadlines.
 */
export async function awaitScreenSources<T, O>(
  main: PromiseLike<T>,
  optional: Array<{ answer: PromiseLike<O[]>; budgetMs: number; waitWithMain?: boolean }>,
  firstScreen: boolean,
  progressive?: { canShow: (main: T) => boolean; defer: (remaining: Promise<O[][]>) => void },
) {
  const startedAt = Date.now();
  const optionalAnswers = optional.map(({ answer, budgetMs, waitWithMain }) => {
    const settled: { value?: O[] } = {};
    const papers = Promise.resolve(answer).then(answered => answered, () => [] as O[]).then(value => {
      settled.value = value;
      return value;
    });
    const keepWithMain = firstScreen || Boolean(waitWithMain);
    return { papers, settled, onTime: keepWithMain ? null : resolveWithin(papers, budgetMs, [] as O[]), budgetMs };
  });
  const mainAnswer = await Promise.resolve(main).then(value => ({ value }), (error: unknown) => ({ error }));
  const waited = Date.now() - startedAt;
  if (firstScreen && progressive && 'value' in mainAnswer && progressive.canShow(mainAnswer.value)) {
    // Answers already in hand keep their first-page places. Only unfinished
    // sources join the unread queue later, within the original render budget.
    progressive.defer(Promise.all(optionalAnswers.map(({ papers, settled, budgetMs }) => (
      settled.value === undefined ? resolveWithin(papers, budgetMs - waited, [] as O[]) : Promise.resolve([] as O[])
    ))));
    return { main: mainAnswer, optional: optionalAnswers.map(({ settled }) => settled.value ?? []) };
  }
  const optionalPapers = await Promise.all(optionalAnswers.map(({ papers, onTime, budgetMs }) => onTime ?? resolveWithin(papers, budgetMs - waited, [] as O[])));
  return { main: mainAnswer, optional: optionalPapers };
}

/**
 * The reader's follows, ranked by the plan's examples: neither a follow nor
 * the memory of an area the reader left orders the rest of the page. A topic
 * follow that is one of the app's categories is asked for as those categories
 * here only, so it fills the follows' places and no others.
 */
export function followedCorpusRequest(plan: FeedPlan, followedEntities: FollowEntity[], categoryIdsOf: (follow: FollowEntity) => string[], shared: SharedRequest) {
  const categoryFollows = followedEntities
    .map(follow => ({ follow, categoryIds: follow.type === 'topic' ? categoryIdsOf(follow) : [] }))
    .filter(entry => entry.categoryIds.length > 0);
  // The corpus accepts a separate budget of journals. Put the newest
  // desktop choices first and rotate only these lanes on later pages.
  const journals = followedEntities.filter(follow => follow.type === 'journal');
  let follows = followedEntities;
  if (journals.length > MAX_FOLLOWED_JOURNALS) {
    const start = (shared.page * MAX_FOLLOWED_JOURNALS) % journals.length;
    journals.reverse();
    follows = [
      ...followedEntities.filter(follow => follow.type !== 'journal'),
      ...journals.slice(start), ...journals.slice(0, start),
    ];
  }
  const request: CorpusPageRequest = {
    ...shared,
    categories: [...new Set(categoryFollows.flatMap(entry => entry.categoryIds))],
    follows,
    positiveIds: plan.positiveIds,
    exampleKindsById: plan.exampleKindsById,
    pageSize: FOLLOWED_PER_PAGE,
  };
  return { request, categoryFollows };
}
