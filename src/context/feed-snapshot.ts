import type { Paper } from '../models/paper.ts';
import { isDesktop } from '../services/desktop.ts';
import { applyKnownPublicationTypes } from '../services/feed-publication-service.ts';
import { isFeedPublication } from '../services/feed-publication-rules.ts';
import { keepNotablePlaces } from '../utils/feed-enrichment.ts';
import { lastVisitAfterLoad, type LastVisit } from '../utils/feed-loading-state.ts';
import { resumeIndex } from '../utils/feed-mount-window.ts';
import { feedResumeMemory, forYouScrollKey } from '../utils/feed-resume-memory.ts';
import { readSeenPaperIds } from '../utils/user-scoped-storage.ts';
import { desktopJournalIds } from './desktop-journal-follows.ts';
import { PAGE_SIZE } from './feed-pagination.ts';

// `savedAt` is set only on a snapshot read back from storage. `notableAfter`
// is the card just before a notable card the reader met and dismissed: the
// next page counts its notable place from there (notablePlaceAfterDismissal).
// `excludedIds` is the exclusion snapshot the list's pages were asked with.
export interface FeedSnapshot {
  papers: Paper[];
  page: number;
  hasMore: boolean;
  savedAt?: number;
  notableAfter?: string | null;
  excludedIds?: string[];
  /** Sorted local source ids used for this page. Older snapshots predate journal follows. */
  journalIds?: string[];
}

type SnapshotStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type ResumeMemory = Pick<typeof feedResumeMemory, 'get' | 'remember' | 'persist'>;

const FEED_SNAPSHOT_TTL_MS = 15 * 60 * 1000;
const FEED_SNAPSHOT_MAX_PAPERS = PAGE_SIZE * 2;

function feedSnapshotKey(userId: string | null | undefined, signature: string) {
  return `papertok_feed_snapshot_${encodeURIComponent(userId || 'guest')}_${encodeURIComponent(signature)}`;
}

// Check the device's current choice even on a delayed write. Another window
// may have saved a new page before its storage event reached this one.
function matchesJournals(snapshot: FeedSnapshot, userId: string, storage: Pick<Storage, 'getItem'>) {
  if (!isDesktop()) return true;
  const ids = desktopJournalIds(userId, storage);
  const saved = snapshot.journalIds ?? [];
  return Array.isArray(saved) && saved.length === ids.length && saved.every((id, i) => id === ids[i]);
}

// The card the account's For You opens on in this tab, from the place
// FeedContainer keeps across a reload (feedResumeMemory): -1 when the tab has
// none there and For You opens on the first card, and null when the reader
// left it past every card of `papers`.
function resumedCardIndex(userId: string | null | undefined, papers: Paper[], memory: Pick<ResumeMemory, 'get'>) {
  const place = memory.get(forYouScrollKey(userId));
  if (!place.paperId) return -1;
  if (place.index >= papers.length && !papers.some(paper => paper.id === place.paperId)) return null;
  return resumeIndex({ papers, savedPaperId: place.paperId, savedIndex: place.index });
}

/**
 * The card a restored snapshot puts the reader on until the feed reports one:
 * the card For You will open on, or none, the first card. Only the feed
 * reports the card the reader is on, and a reload can open another page.
 */
export function restoredReaderCardId(userId: string | null, papers: Paper[], memory: Pick<ResumeMemory, 'get'> = feedResumeMemory) {
  return papers[resumedCardIndex(userId, papers, memory) ?? -1]?.id ?? null;
}

export function readFeedSnapshot(
  userId: string | null | undefined,
  signature: string,
  { storage, resumeMemory = feedResumeMemory }: { storage?: SnapshotStorage; resumeMemory?: ResumeMemory } = {},
): (FeedSnapshot & { savedAt: number }) | null {
  if (!userId || !signature) return null;
  // With no snapshot to restore, For You loads its first page again, and the
  // place the reader left would open that new page past its first cards.
  const withoutPlace = () => {
    resumeMemory.remember(forYouScrollKey(userId));
    resumeMemory.persist(forYouScrollKey(userId));
    return null;
  };
  try {
    const target = storage ?? localStorage;
    const snapshot = JSON.parse(target.getItem(feedSnapshotKey(userId, signature)) || 'null');
    if (!snapshot || snapshot.publicationPolicy !== 3 || Date.now() - snapshot.savedAt > FEED_SNAPSHOT_TTL_MS
        || !Array.isArray(snapshot.papers) || !matchesJournals(snapshot, userId, target)) {
      return withoutPlace();
    }
    // A card can be saved before Crossref answered, or kept because the reader
    // was on it. The reader comes back to their card (resumedCardIndex), and
    // as with a late answer (dropUnreachedPublications), only a book after it
    // leaves: the next card takes its place (keepNotablePlaces). The cards
    // they met stay, books included, so their card keeps its id and index.
    const papers = applyKnownPublicationTypes(snapshot.papers);
    const reader = resumedCardIndex(userId, papers, resumeMemory);
    // The snapshot keeps the list's first cards (FEED_SNAPSHOT_MAX_PAPERS), and
    // the reader left past them: it would open on one they met. It goes, with
    // their place, and For You loads again from its first card.
    if (reader === null) {
      target.removeItem(feedSnapshotKey(userId, signature));
      return withoutPlace();
    }
    const met = reader + 1;
    // A new webview has no place to resume. Keep the unread cache available
    // immediately, but do not replay cards viewed during a previous visit.
    const viewed = reader === -1 ? readSeenPaperIds(userId, target) : new Set<string>();
    const ahead = papers.slice(met).filter(paper => isFeedPublication(paper) && !viewed.has(paper.id));
    if (met === 0 && ahead.length === 0) return withoutPlace();
    return {
      ...snapshot,
      notableAfter: typeof snapshot.notableAfter === 'string' ? snapshot.notableAfter : null,
      excludedIds: Array.isArray(snapshot.excludedIds) ? snapshot.excludedIds.filter((id: unknown) => typeof id === 'string').slice(0, 200) : [],
      papers: [
        ...papers.slice(0, met),
        ...keepNotablePlaces(papers.slice(met), ahead.filter(paper => !paper._notable), ahead.filter(paper => paper._notable)),
      ],
    };
  } catch {
    return withoutPlace();
  }
}

// How old a snapshot can be and still stand in for a first load that failed
// (lastVisitCards). Past fifteen minutes it no longer opens the feed
// (FEED_SNAPSHOT_TTL_MS), but its unseen cards are better than an error while
// the store does not answer (ENG-188).
const FEED_SNAPSHOT_FALLBACK_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * The cards of the account's last saved feed for these interests that
 * `isUnseen` accepts, shown when the first load of a feed entry fails
 * (ENG-188), with the time they were saved. Null when there is none: no
 * account, no snapshot for this account and signature, one older than
 * FEED_SNAPSHOT_FALLBACK_MAX_AGE_MS, or none of its cards unseen.
 */
export function lastVisitCards(
  userId: string | null | undefined,
  signature: string,
  isUnseen: (paper: Paper) => boolean,
  storage?: Pick<Storage, 'getItem'>,
): { papers: Paper[]; savedAt: number } | null {
  if (!userId || !signature) return null;
  try {
    const target = storage ?? localStorage;
    const snapshot = JSON.parse(target.getItem(feedSnapshotKey(userId, signature)) || 'null');
    if (!snapshot || snapshot.publicationPolicy !== 3 || !Array.isArray(snapshot.papers) || typeof snapshot.savedAt !== 'number') return null;
    if (Date.now() - snapshot.savedAt > FEED_SNAPSHOT_FALLBACK_MAX_AGE_MS || !matchesJournals(snapshot, userId, target)) return null;
    const papers = applyKnownPublicationTypes(snapshot.papers as Paper[]).filter(isUnseen);
    return papers.length > 0 ? { papers, savedAt: snapshot.savedAt } : null;
  } catch {
    return null;
  }
}

/**
 * What a load that succeeded brings over the list (ENG-188). `added`: a card
 * `joined`, the list with the page joined (joinFeedPage), has and `listed`
 * lacks. An empty answer, one of repeated ids, or a notable card the join
 * found no place for adds none. Under the
 * last visit's cards, a load that adds none keeps the date they were saved
 * (`savedAt`, from `lastVisit`), so after a reload they cannot pass for a
 * recent feed; otherwise `savedAt` is undefined and the snapshot takes the
 * time of this load.
 */
export function loadOverList({ listed, joined, lastVisit }: { listed: Paper[]; joined: Paper[]; lastVisit: LastVisit }) {
  const listedIds = new Set(listed.map(paper => paper.id));
  const added = joined.some(paper => !listedIds.has(paper.id));
  return { added, savedAt: lastVisitAfterLoad(lastVisit, added).savedAt };
}

export function writeFeedSnapshot(userId: string | null | undefined, signature: string, snapshot: FeedSnapshot, storage?: SnapshotStorage) {
  if (!userId || !signature || !snapshot?.papers?.length) return;
  try {
    const target = storage ?? localStorage;
    if (!matchesJournals(snapshot, userId, target)) return;
    const papers = snapshot.papers.slice(0, FEED_SNAPSHOT_MAX_PAPERS).map(paper => {
      const snapshotPaper = { ...paper };
      delete snapshotPaper.raw;
      return snapshotPaper;
    });
    target.setItem(feedSnapshotKey(userId, signature), JSON.stringify({
      ...snapshot,
      papers,
      publicationPolicy: 3,
      // A restored page updated by late answers keeps its expiry: the
      // fifteen minutes count from when its page was loaded.
      savedAt: snapshot.savedAt ?? Date.now(),
    }));
  } catch {
    // A full browser storage quota must never block the feed.
  }
}
