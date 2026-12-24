import type { OpenAlexAuthor } from '../../services/adapters/open-alex-types.ts';

const hIndex = (author: OpenAlexAuthor) => author.h_index ?? author.summary_stats?.h_index ?? -1;
const citations = (author: OpenAlexAuthor) => author.cited_by_count ?? -1;

export function directoryOrder(
  authors: OpenAlexAuthor[],
  requested: string,
  locale: string,
  paginated: boolean,
  sourceOrder: 'citations' | 'journal-papers' = 'citations',
) {
  if (!authors.length) {
    return { rows: authors, value: 'empty', items: [{ value: 'empty', label: 'Sort authors' }] };
  }

  // OpenAlex entity pages arrive by citations, except journals which arrive
  // ordered by papers published in that journal. Crossref returns one page
  // ranked by matching publications. Keep each provider's primary order intact.
  const crossref = authors[0].source === 'crossref';
  const journalPapers = !crossref && sourceOrder === 'journal-papers';
  const primary = crossref
    ? { value: 'matches', label: 'Matching publications' }
    : journalPapers
      ? { value: 'publications', label: 'Most papers in this journal' }
      : { value: 'citations', label: 'Most cited' };
  const scope = paginated ? ` (${authors.length.toLocaleString(locale)} loaded)` : '';
  const items = [primary];
  if (journalPapers && authors.some(author => citations(author) >= 0)) {
    items.push({ value: 'citations', label: `Most cited${scope}` });
  }
  if (!crossref && authors.some(author => hIndex(author) >= 0)) {
    items.push({ value: 'index', label: `H-index${scope}` });
  }
  items.push({ value: 'name', label: `Name${scope}` });

  // A restored choice can belong to a different provider or search.
  const value = items.some(item => item.value === requested) ? requested : primary.value;
  const rows = value === 'name' ? [...authors].sort((a, b) => a.display_name.localeCompare(b.display_name, locale))
    : value === 'index' ? [...authors].sort((a, b) => hIndex(b) - hIndex(a))
      : value === 'citations' && journalPapers ? [...authors].sort((a, b) => citations(b) - citations(a))
        : authors;
  return { rows, value, items };
}
