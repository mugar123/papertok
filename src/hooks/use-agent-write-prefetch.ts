import { useCallback, useEffect, useRef } from 'react';
import { useAuth } from '../context/auth-context.tsx';
import { usePrefetchCustomFeed } from '../components/custom-feeds/use-custom-feed-papers.ts';
import { prefetchOwnList } from '../services/own-list-prefetch.ts';
import { useCustomFeeds } from './use-custom-feeds.ts';

/**
 * Reads a list or a feed of the account the reader is about to open from the
 * agent's chat into the caches its page starts from, so the page paints it at
 * once: the list and its papers' saved copies, or the feed's first page. A feed
 * the account's feeds listener has not shown yet is read once it shows it.
 * `fresh`: the agent has just written it, so a list read a moment ago is read again.
 */
export function useAgentWritePrefetch(): (target: { kind: 'list' | 'feed'; id: string }, options?: { fresh?: boolean }) => void {
  const { user } = useAuth();
  const uid = user?.uid ?? null;
  const { feeds } = useCustomFeeds();
  const prefetchFeed = usePrefetchCustomFeed();
  // Feeds requested before the feed or the account profile was ready. Another account mounts the app
  // anew (app.tsx keys it by account), so these never outlive the one that asked.
  const waiting = useRef(new Set<string>());

  useEffect(() => {
    for (const id of waiting.current) {
      const feed = feeds.find(candidate => candidate.id === id);
      if (feed && prefetchFeed(feed)) waiting.current.delete(id);
    }
  }, [feeds, prefetchFeed]);

  return useCallback((target, options) => {
    if (!uid) return;
    if (target.kind === 'list') {
      void prefetchOwnList(uid, target.id, { fresh: options?.fresh });
      return;
    }
    const feed = feeds.find(candidate => candidate.id === target.id);
    if (!feed || !prefetchFeed(feed)) waiting.current.add(target.id);
  }, [feeds, prefetchFeed, uid]);
}
