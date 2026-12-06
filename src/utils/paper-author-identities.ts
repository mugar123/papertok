import type { Paper } from '../models/paper.ts';
import { matchesAuthorName } from './author-name-match.ts';

/** Fill identities and work affiliations without rewriting the source byline. */
export function mergeAuthorIdentities(authors: Paper['authors'], incoming: Paper['authors']) {
  const candidates = incoming.map(author => typeof author === 'string' ? { name: author } : author);
  if (!candidates.some(author => author.id || author.affiliation)) return authors;
  const byPosition = authors.length === candidates.length;
  let changed = false;
  const merged = authors.map((original, index) => {
    const author = typeof original === 'string' ? { name: original } : original;
    // Equal-length bylines preserve position, including coauthors with the same initials.
    const positional = byPosition ? candidates[index] : null;
    const matches = positional?.id && matchesAuthorName(author.name, positional.name)
      ? [positional]
      : candidates.filter(candidate => candidate.id && matchesAuthorName(author.name, candidate.name));
    const id = author.id || (matches.length === 1 ? matches[0].id : author.id);
    let affiliation = author.affiliation;
    if (!affiliation) {
      // An existing id may itself have come from a positional merge.
      const affiliationMatches = candidates.filter(candidate => matchesAuthorName(author.name, candidate.name));
      const candidate = affiliationMatches.length === 1 ? affiliationMatches[0] : null;
      const unambiguous = candidate
        && (!author.id || !candidate.id || author.id === candidate.id)
        && authors.filter(existing =>
          matchesAuthorName(typeof existing === 'string' ? existing : existing.name, candidate.name)).length === 1;
      if (unambiguous) affiliation = candidate.affiliation || affiliation;
    }
    if (id === author.id && affiliation === author.affiliation) return authors[index];
    changed = true;
    return { ...author, ...(id && { id }), ...(affiliation && { affiliation }) };
  });
  return changed ? merged : authors;
}
