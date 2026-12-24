import type { Paper } from '../models/paper.ts';
import { withPaperEvidenceOf } from '../models/paper-evidence.ts';
import { mergeFollowEntityMatches } from './feed-follows.ts';
import { reRankAfterReader } from './feed-notable-cards.ts';
import { joinNotablePage } from '../utils/feed-enrichment.ts';

/** Late source answers join the unread queue without moving the reader's cards. */
export function mergeDeferredSources(current: Paper[], incoming: Paper[], {
  isAvailable,
  visiblePaperId,
  rank,
  notable = [],
  notableAfter = null,
  every,
}: {
  isAvailable: (paper: Paper) => boolean;
  visiblePaperId: string | null;
  rank: (papers: Paper[], locked: Paper[]) => Paper[];
  notable?: Paper[];
  notableAfter?: string | null;
  every?: number;
}): Paper[] {
  const records = new Map([...notable, ...current].map(paper => [paper.id, paper]));
  const addedIds = new Set<string>();
  for (const paper of incoming) {
    const existing = records.get(paper.id);
    if (existing) {
      const evidence = withPaperEvidenceOf(existing, paper);
      const matches = mergeFollowEntityMatches(existing._followedEntityMatches, paper._followedEntityMatches);
      records.set(paper.id, matches.length === (existing._followedEntityMatches?.length ?? 0)
        ? evidence
        : { ...evidence, _followedEntityMatches: matches });
    } else if (isAvailable(paper)) {
      records.set(paper.id, paper);
      addedIds.add(paper.id);
    }
  }
  const merged = current.map(paper => records.get(paper.id)!);
  if (addedIds.size === 0) return merged.some((paper, index) => paper !== current[index]) ? merged : current;
  const added = [...addedIds].map(id => records.get(id)!);
  const reranked = reRankAfterReader(merged, [visiblePaperId], rank, added);
  if (!reranked) return merged;
  const next = [...reranked.locked, ...reranked.queue];
  const placed = new Set(next.map(paper => paper.id));
  const spare = notable.map(paper => records.get(paper.id)!).filter(paper => !placed.has(paper.id) && isAvailable(paper));
  return spare.length ? joinNotablePage(next, [], spare, reranked.locked.length, notableAfter, every) : next;
}
