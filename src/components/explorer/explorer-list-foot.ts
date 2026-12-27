/**
 * The foot of the Explorer's lists: the sentinel whose coming into view asks
 * for the next page.
 *
 * A visitor gets no sentinel: it IS the request for page 2, so leaving it on
 * the page would make the two-row preview a coat of paint over a list that
 * kept loading itself. Once the papers list's allowance runs out
 * (`explorerPageAllowance`) the sentinel gives way to "Keep looking".
 */
export function papersSentinelMounted({ publicMode, awaitingReader, hasMore, rowsSettled, rows, isFetchingMore, isRefreshing = false }: {
  publicMode: boolean; awaitingReader: boolean; hasMore: boolean; rowsSettled: boolean; rows: number; isFetchingMore: boolean; isRefreshing?: boolean;
}) {
  return !publicMode && !awaitingReader && !isRefreshing && hasMore && rowsSettled && (rows > 0 || isFetchingMore);
}

/**
 * Whether the papers list says that some of its publications could not be
 * loaded: whenever it is not loading more on its own, not refreshing a stale
 * cached page, and every row already fetched has mounted. A topic page often
 * comes back without one of its sources (its second arXiv request waits for
 * the first), and the error stays for the rest of the list, so shown while the
 * list kept paging it sat above "Loading more articles…" as a contradiction,
 * and shown before rows settled it sat in the middle of the viewport. Where
 * the list has ended, waits for "Keep looking" or is a visitor's preview, it
 * says so and offers Try again.
 */
export function papersPartialNoticeShown({ isLoading, isFetchingMore, isRefreshing = false, rowsSettled = true, hasError, rows, hasMore, publicMode, awaitingReader }: {
  isLoading: boolean; isFetchingMore: boolean; isRefreshing?: boolean; rowsSettled?: boolean; hasError: boolean; rows: number;
  hasMore: boolean; publicMode: boolean; awaitingReader: boolean;
}) {
  const pagingOnItsOwn = hasMore && !publicMode && !awaitingReader;
  return !isLoading && !isFetchingMore && !isRefreshing && rowsSettled && hasError && rows > 0 && !pagingOnItsOwn;
}

export function authorsSentinelMounted({ publicMode, hasMore, rows, isFetchingMore }: {
  publicMode: boolean; hasMore: boolean; rows: number; isFetchingMore: boolean;
}) {
  return !publicMode && hasMore && (rows > 0 || isFetchingMore);
}

/**
 * What the papers sentinel's report means: `left` when it went off screen
 * while no page loads (the skeleton of a new list pushes the old foot off
 * screen without the reader moving), `reader` or `list` when it asks for the
 * next page and on whose behalf, or null. A new observer reports the foot
 * where it already is, so a page that left it on screen asks again at once:
 * that request is the list's own, and the reader's only once the foot had
 * gone.
 */
export function papersFootReport({ isIntersecting, hasMore, isLoading, isFetchingMore, footHidden }: {
  isIntersecting: boolean; hasMore: boolean; isLoading: boolean; isFetchingMore: boolean; footHidden: boolean;
}): 'left' | 'reader' | 'list' | null {
  if (!isIntersecting) return !isLoading && !isFetchingMore ? 'left' : null;
  if (hasMore && !isLoading && !isFetchingMore) return footHidden ? 'reader' : 'list';
  return null;
}
