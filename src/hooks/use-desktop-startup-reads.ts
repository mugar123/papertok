import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { usePrefetchCustomFeed } from '../components/custom-feeds/use-custom-feed-papers.ts';
import { useAuth } from '../context/auth-context.tsx';
import { useFeed } from '../context/feed-context.tsx';
import { customFeedPagesCache, customFeedRunsCache, feedPagesKey } from '../utils/custom-feed-pages.ts';
import { customFeedIdFromPath } from '../utils/feed-tabs.ts';
import { useCustomFeeds } from './use-custom-feeds.ts';

/** How long a feed read ahead may wait for its first visit. The app stays open for days, and an older page would hide the day's papers. */
const UNOPENED_FEED_MS = 30 * 60_000;

function forgetPage(key: string) {
  customFeedPagesCache.delete(key);
  customFeedRunsCache.delete(key);
}

/**
 * Reads what the desktop shell already names, the Read later list and the
 * first page of each custom feed, once the account is known, so neither
 * waits for its first visit to load.
 *
 * Feeds go one at a time, none starting while For you loads, and only with
 * the reader's own examples: a profile that takes too long leaves them to
 * their visit. Each is asked once per set of ingredients, and again when the
 * network returns if it failed; the one on screen asks for itself.
 */
export function useDesktopStartupReads() {
  const { user } = useAuth();
  const uid = user?.uid ?? null;
  const { desktopNotes, ensureReadLater, readLaterStatus, interactionProfileLoaded, loading } = useFeed();
  const { feeds } = useCustomFeeds();
  const prefetchFeed = usePrefetchCustomFeed();
  const openFeedId = customFeedIdFromPath(useLocation().pathname);
  const openFeed = feeds.find(feed => feed.id === openFeedId);
  const openKey = uid && openFeed ? feedPagesKey(uid, openFeed) : null;

  useEffect(() => {
    if (desktopNotes) void ensureReadLater();
  }, [desktopNotes, ensureReadLater]);
  const readLaterReady = readLaterStatus === 'ready';
  useEffect(() => {
    if (!desktopNotes || readLaterReady) return undefined;
    // The app can open before the network does.
    const read = () => { void ensureReadLater(); };
    window.addEventListener('online', read);
    return () => window.removeEventListener('online', read);
  }, [desktopNotes, ensureReadLater, readLaterReady]);

  // Keys of `feedPagesKey`: an edited feed is another one to read, open and drop.
  const [asked] = useState(() => new Set<string>());
  const [failed] = useState(() => new Set<string>());
  const [opened] = useState(() => new Set<string>());
  const [expiries] = useState(() => new Set<number>());
  const mounted = useRef(false);
  const busy = useRef(false);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    mounted.current = true;
    const retry = () => {
      failed.forEach(key => asked.delete(key));
      failed.clear();
      setTurn(current => current + 1);
    };
    window.addEventListener('online', retry);
    return () => {
      mounted.current = false;
      window.removeEventListener('online', retry);
      expiries.forEach(expiry => window.clearTimeout(expiry));
      expiries.clear();
    };
  }, [asked, expiries, failed]);
  useEffect(() => {
    if (openKey) opened.add(openKey);
  }, [openKey, opened]);
  useEffect(() => {
    if (!uid || !interactionProfileLoaded || loading || busy.current) return;
    const feed = feeds.find(candidate => candidate.id !== openFeedId && !asked.has(feedPagesKey(uid, candidate)));
    const read = feed && prefetchFeed(feed);
    if (!read) return;
    const key = feedPagesKey(uid, feed);
    asked.add(key);
    busy.current = true;
    void read.then(() => {
      busy.current = false;
      if (!mounted.current) return;
      setTurn(current => current + 1);
      const page = customFeedPagesCache.get(key);
      if (!page) {
        failed.add(key);
        return;
      }
      if (opened.has(key)) return;
      // A follow still being gathered has more to show by the time the feed is opened.
      if (page.loading.length) {
        forgetPage(key);
        return;
      }
      const expiry = window.setTimeout(() => {
        expiries.delete(expiry);
        if (!opened.has(key)) forgetPage(key);
      }, UNOPENED_FEED_MS);
      expiries.add(expiry);
    });
  }, [asked, expiries, failed, feeds, interactionProfileLoaded, loading, openFeedId, opened, prefetchFeed, turn, uid]);
}
