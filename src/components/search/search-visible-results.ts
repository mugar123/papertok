import type { SearchScope, SearchSection } from '../../services/entity-search-service.ts';

/**
 * What the search page shows for the scope on screen. A direct ORCID hit
 * (`cleanOrcid`) is a result under All and Authors, nowhere else.
 * `visibleResultCount` is the number the hidden live region announces, so it
 * counts exactly what `hasVisibleResults` decides to paint: a bare ORCID that
 * matches nothing else renders its card and must not be announced as "No
 * results found".
 */
export function visibleSearchResults({ scope, cleanOrcid, ...counts }: Record<SearchSection, number> & {
  scope: SearchScope;
  cleanOrcid: string | null;
}) {
  const direct = cleanOrcid ? 1 : 0;
  const total = Object.values(counts).reduce((sum, count) => sum + count, direct);
  const visibleResultCount = scope === 'all' ? total : counts[scope] + (scope === 'authors' ? direct : 0);
  return { hasResults: total > 0, hasVisibleResults: visibleResultCount > 0, visibleResultCount };
}
