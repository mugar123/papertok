import type { Paper } from '../../models/paper.ts';
import { isMappableCitationPaper } from '../../utils/citation-map.ts';
import { authorDisplayName } from '../../utils/explorer-paths.ts';
import { buildRelatedPaperEntries } from '../../utils/related-paper-transition.ts';
import { normalizeSearchText } from '../../utils/search-relevance.ts';
import { bylineText } from '../lists/list-row-byline.ts';

export type ConnectionKind = 'reference' | 'citation';

export function relationInk(relation: ConnectionKind | null) {
  if (!relation) return 'var(--text-secondary)';
  return relation === 'reference' ? 'var(--accent-teal)' : 'var(--accent-secondary)';
}

export type ConnectionFilter = {
  query: string;
  scope: 'all' | 'references' | 'citations' | 'unmapped';
  group?: ReadonlySet<string>;
  order: 'Most cited' | 'Newest first' | 'Oldest first';
};
/** The side of the graph a scope keeps. The map leaves the other one out. */
export function scopeRelation(scope: ConnectionFilter['scope']): ConnectionKind | undefined {
  return scope === 'references' ? 'reference' : scope === 'citations' ? 'citation' : undefined;
}
export const ALL_CONNECTIONS: ConnectionFilter = { query: '', scope: 'all', order: 'Most cited' };

const authorNames = (paper: Partial<Paper>) => (paper.authors ?? []).map(authorDisplayName).filter(Boolean);

export function authorsLine(paper: Partial<Paper>) {
  const names = authorNames(paper);
  const shown = bylineText(names.slice(0, 2)).names;
  return names.length > 2 ? `${shown} et al.` : shown;
}

/** A paper can occur in both directions. Its row follows that connection across page loads. */
export function indexConnections(references: Paper[], citations: Paper[]) {
  const entries = (papers: Paper[], relation: ConnectionKind) => buildRelatedPaperEntries(papers).map(({ key, paper }) => {
    const authors = authorNames(paper).join(', ');
    return {
      key: `index:${relation}:${key}`, paper, relation, authors,
      searchable: normalizeSearchText([paper.title, authors, paper.year, paper.doi, paper.arxivId].join(' ')),
      mapped: isMappableCitationPaper(paper),
    };
  });
  return [...entries(references, 'reference'), ...entries(citations, 'citation')];
}

export type ConnectionEntry = ReturnType<typeof indexConnections>[number];

export function filterConnections(entries: ConnectionEntry[], { query, scope, order, group }: ConnectionFilter) {
  const terms = normalizeSearchText(query).split(' ').filter(Boolean);
  const hits = entries.filter(row => (!group || group.has(row.key)) && terms.every(term => row.searchable.includes(term)));
  const references = hits.filter(row => row.relation === 'reference').length;
  const rows = hits.filter(row => {
    if (scope === 'unmapped') return !row.mapped;
    return scope === 'all' || row.relation === (scope === 'references' ? 'reference' : 'citation');
  });
  const sortValue = (paper: Paper) => {
    if (order === 'Most cited') return paper.citationCountKnown ? paper.citationCount : undefined;
    return paper.year;
  };
  rows.sort((a, b) => {
    const left = sortValue(a.paper);
    const right = sortValue(b.paper);
    if (left == null || right == null) return Number(left == null) - Number(right == null);
    return order === 'Oldest first' ? left - right : right - left;
  });
  return { rows, counts: { all: hits.length, references, citations: hits.length - references } };
}
