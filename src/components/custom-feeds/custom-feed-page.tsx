import type { ComponentProps } from 'react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { ArrowDown } from '@phosphor-icons/react/dist/csr/ArrowDown';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { CloudSlash } from '@phosphor-icons/react/dist/csr/CloudSlash';
import { Hourglass } from '@phosphor-icons/react/dist/csr/Hourglass';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Tray } from '@phosphor-icons/react/dist/csr/Tray';
import { Button } from '../ui/button.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { toastForAccount } from '../ui/toast.ts';
import FeedContainer from '../feed/feed-container.tsx';
import { FeedRetryRefContext } from '../feed/feed-retry-context.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { FIRST_SNAPSHOT_GRACE_MS } from '../../context/following-context.tsx';
import { useCustomFeeds } from '../../hooks/use-custom-feeds.ts';
import { readOpenedWrite } from '../../utils/agent-open-seed.ts';
import { customFeedScrollKey } from '../../utils/custom-feed-pages.ts';
import { ingredientLabel } from '../../utils/custom-feeds.ts';
import { feedResumeMemory } from '../../utils/feed-resume-memory.ts';
import { customFeedPath } from '../../utils/feed-tabs.ts';
import { useCustomFeedPapers } from './use-custom-feed-papers.ts';
import { NOTHING_UNSEEN_NOTICE, customFeedPageState, feedFirstLoadPending, gatheringSentence, nextFeedOpen, nextLoadingNotice, nextRefreshEnd, placeAfterRefresh } from './custom-feed-page-state.ts';

// Before the feed is known (the account's feeds not yet answered, or failed),
// the page still needs its landmark and heading.
const UNNAMED_LANDMARK = { label: 'Papers in your feed', heading: 'Your feed' };

/**
 * Show more papers. It takes the feed's retry ref, so while the pages load
 * the focus waits on the feed's wait, then goes where Try again's does: to
 * the first card, or back to this button when they brought nothing to show.
 */
function ShowMoreButton({ onClick }: { onClick: () => void }) {
  const retryRef = useContext(FeedRetryRefContext);
  return (
    <Button ref={retryRef} size="sm" onClick={onClick}>
      <ArrowDown size={16} aria-hidden="true" />
      {'Show more papers'}
    </Button>
  );
}

/**
 * A custom feed's page, at `/feeds/:feedId`: the shared feed with the papers
 * `useCustomFeedPapers` brings. One FeedContainer from the first wait to the
 * cards, so the feeds answering does not remount it.
 */
export default function CustomFeedPage({ onOpenPdf, onSaveToList }: Pick<ComponentProps<typeof FeedContainer>, 'onOpenPdf' | 'onSaveToList'>) {
  const { feedId } = useParams();
  const { user } = useAuth();
  const { feeds, status, openFeedEditor, retry } = useCustomFeeds();
  // A feed the agent just made, opened from its chat: the listener may not have
  // brought it yet. The page waits for it, for as long as the feeds' own first
  // answer may take, under the name the tool gave it.
  const opened = readOpenedWrite(useLocation().state, 'feed', feedId);
  const [waitedFor, setWaitedFor] = useState<string | null>(null);
  const openedId = opened?.id;
  const awaited = openedId !== undefined && waitedFor !== openedId;
  useEffect(() => {
    if (openedId === undefined) return undefined;
    const timer = window.setTimeout(() => setWaitedFor(openedId), FIRST_SNAPSHOT_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [openedId]);
  const pageState = customFeedPageState(status, feeds, feedId, awaited);
  const feed = pageState.kind === 'feed' ? pageState.feed : null;
  const {
    papers, loading, error, takeFailureReport, hasMore, loadMore, refresh, isRefreshing, walksUnseen, emptyKind, loadingIngredients, dismiss, restore,
  } = useCustomFeedPapers(feed);

  const loadingNames = useMemo(() => loadingIngredients.map(ingredientLabel), [loadingIngredients]);
  // Once each time this feed starts having sources to load, not on every page.
  // The notice names the account's sources, so it leaves with the account.
  const notifiedForRef = useRef<string | null>(null);
  const shownFeedId = feed?.id ?? null;
  const uid = user?.uid ?? null;
  useEffect(() => {
    if (!shownFeedId || !uid) return;
    const { notifiedFor, notice } = nextLoadingNotice(notifiedForRef.current, shownFeedId, loadingNames);
    notifiedForRef.current = notifiedFor;
    if (notice) toastForAccount(uid, notice, { id: `custom-feed-loading:${shownFeedId}` });
  }, [shownFeedId, loadingNames, uid]);

  // As a refresh ends: the card remembered for the list it replaced is moved
  // to the new list (the next refresh and a return visit read it), and one
  // that found no unseen paper shows the feed as it was, and says why.
  const refreshWatchRef = useRef<string | null>(null);
  const hasPapers = papers.length > 0;
  const refreshFailed = Boolean(error);
  useEffect(() => {
    if (!shownFeedId || !uid) {
      // The feed went away: a refresh under way is no longer watched.
      refreshWatchRef.current = null;
      return;
    }
    const { watchedFeed, replaced, notice } = nextRefreshEnd(refreshWatchRef.current, shownFeedId, { isRefreshing, failed: refreshFailed, hasPapers, walksUnseen });
    refreshWatchRef.current = watchedFeed;
    if (replaced) {
      const scrollKey = customFeedScrollKey(shownFeedId, uid);
      const place = placeAfterRefresh(papers, feedResumeMemory.get(scrollKey));
      if (place) {
        feedResumeMemory.remember(scrollKey, place);
        feedResumeMemory.persist(scrollKey);
      }
    }
    if (notice) toastForAccount(uid, NOTHING_UNSEEN_NOTICE.title, { id: `custom-feed-nothing-unseen:${shownFeedId}`, description: NOTHING_UNSEEN_NOTICE.description });
  }, [shownFeedId, uid, isRefreshing, refreshFailed, hasPapers, walksUnseen, papers]);

  // Once per visit to a feed: not again as its papers reload or after an
  // edit, and again for another feed or when the reader comes back.
  const { trackEvent } = useAnalyticsConsent();
  const openedForRef = useRef<string | null>(null);
  const shownOrder = feed?.order ?? null;
  useEffect(() => {
    const { openedFor, event } = nextFeedOpen(openedForRef.current, shownFeedId && shownOrder ? { id: shownFeedId, order: shownOrder } : null);
    openedForRef.current = openedFor;
    if (event) void trackEvent('custom_feed_open', event);
  }, [shownFeedId, shownOrder, trackEvent]);

  const editFeed = useCallback(() => {
    if (shownFeedId) openFeedEditor({ feedId: shownFeedId });
  }, [openFeedEditor, shownFeedId]);

  const emptyState = useMemo(() => {
    if (pageState.kind === 'unavailable') {
      return (
        <EmptyState
          role="alert"
          icon
          art={<CloudSlash />}
          title={'Your feeds could not be loaded'}
          actions={(
            <Button size="sm" onClick={retry}>
              <ArrowsClockwise size={16} aria-hidden="true" />
              {'Try again'}
            </Button>
          )}
        >
          {'Check your connection and try again.'}
        </EmptyState>
      );
    }
    if (emptyKind === 'more') {
      // The pages the feed asked for by itself had no paper to show (the
      // reader took them out, they were retracted or the corpus dropped
      // them), and the feed has more.
      return (
        <EmptyState
          role="status"
          icon
          art={<Tray />}
          title={'Nothing to show yet'}
          actions={(
            <>
              <ShowMoreButton onClick={loadMore} />
              <Button size="sm" variant="outline" onClick={editFeed}>
                <PencilSimple size={16} aria-hidden="true" />
                {'Edit feed'}
              </Button>
            </>
          )}
        >
          {'None of the papers loaded so far can be shown, and this feed has more to load.'}
        </EmptyState>
      );
    }
    if (emptyKind === 'nothing') {
      return (
        <EmptyState
          role="status"
          icon
          art={<Tray />}
          title={'Nothing here yet'}
          actions={(
            <Button size="sm" onClick={editFeed}>
              <PencilSimple size={16} aria-hidden="true" />
              {'Edit feed'}
            </Button>
          )}
        >
          {'No papers from the last 90 days match this feed.'}
        </EmptyState>
      );
    }
    if (emptyKind === 'gathering') {
      return (
        <EmptyState
          role="status"
          icon
          art={<Hourglass />}
          title={'Gathering papers'}
          actions={(
            <Button size="sm" onClick={refresh}>
              <ArrowsClockwise size={16} aria-hidden="true" />
              {'Check again'}
            </Button>
          )}
        >
          {gatheringSentence(loadingNames)}
        </EmptyState>
      );
    }
    return null;
  }, [pageState.kind, emptyKind, loadingNames, editFeed, loadMore, refresh, retry]);

  const dismissal = useMemo(() => ({ hide: dismiss, restore, label: 'Removed from this feed', hint: 'Remove it from this feed' }), [dismiss, restore]);
  const source = useMemo(() => ({
    papers,
    loading: pageState.kind === 'loading' || loading,
    initialLoadPending: pageState.kind === 'loading' || feedFirstLoadPending({ status, hasPapers: papers.length > 0, emptyKind, error }),
    // Over cards too, as on Following: a failed refresh or next page is still
    // a failure the container has to know about.
    error,
    takeFailureReport,
    hasMore,
    loadMore,
    refresh,
    isRefreshing,
    emptyState,
    surface: 'custom_feed',
    dismissal,
  }), [papers, pageState.kind, status, loading, emptyKind, error, takeFailureReport, hasMore, loadMore, refresh, isRefreshing, emptyState, dismissal]);

  if (pageState.kind === 'missing') return <Navigate to="/feed" replace />;
  const feedName = feed?.name ?? opened?.name;

  return (
    <FeedContainer
      // The root of `/feeds/:feedId`, so it supplies the `<main>` and the `<h1>`.
      landmark={feedName ? { label: `Papers in ${feedName}`, heading: feedName } : UNNAMED_LANDMARK}
      onOpenPdf={onOpenPdf}
      onSaveToList={onSaveToList}
      source={source}
      scrollKey={customFeedScrollKey(feedId, user?.uid)}
      tabPath={feed ? customFeedPath(feed.id) : undefined}
    />
  );
}
