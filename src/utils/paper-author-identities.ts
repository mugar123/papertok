import type { Paper } from '../models/paper.ts';
import { matchesAuthorName } from './author-name-match.ts';
import { isValidOrcidId } from './orcid-id.ts';

export function authorIdentity(author: string | { id?: string | null; orcid?: string | null } | undefined) {
  const id = typeof author === 'string' ? undefined
    : String(author?.id ?? '').trim().match(/^(?:https?:\/\/openalex\.org\/)?(A\d+)$/i)?.[1]?.toUpperCase();
  const orcid = typeof author === 'string' ? undefined
    : String(author?.orcid ?? '').trim().match(/^(?:https?:\/\/orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i)?.[1]?.toUpperCase();
  return { id, orcid: isValidOrcidId(orcid) ? orcid : undefined };
}

/** Fill identities and work affiliations without rewriting the source byline. */
export function mergeAuthorIdentities(authors: Paper['authors'], incoming: Paper['authors'], { affiliations = true } = {}) {
  const candidates = incoming.map(author => typeof author === 'string' ? { name: author } : author);
  let changed = false;
  const merged = authors.map((original, index) => {
    const author = typeof original === 'string' ? { name: original } : original;
    const matches = candidates.filter(candidate => matchesAuthorName(author.fullName || author.name, candidate.fullName || candidate.name));
    if (matches.length !== 1) return original;
    const candidate = matches[0];
    // Both bylines must identify one person; position cannot distinguish shared initials.
    if (authors.filter(existing => matchesAuthorName(
      typeof existing === 'string' ? existing : existing.fullName || existing.name,
      candidate.fullName || candidate.name,
    )).length !== 1) return original;
    const currentIdentity = authorIdentity(author);
    const incomingIdentity = authorIdentity(candidate);
    if ((currentIdentity.id && incomingIdentity.id && currentIdentity.id !== incomingIdentity.id)
      || (currentIdentity.orcid && incomingIdentity.orcid && currentIdentity.orcid !== incomingIdentity.orcid)) return original;
    const id = currentIdentity.id ? author.id : incomingIdentity.id ? candidate.id : author.id;
    const orcid = currentIdentity.orcid ? author.orcid : incomingIdentity.orcid || author.orcid;
    const affiliation = author.affiliation || (affiliations ? candidate.affiliation : undefined) || author.affiliation;
    if (id === author.id && orcid === author.orcid && affiliation === author.affiliation) return authors[index];
    changed = true;
    return { ...author, ...(id && { id }), ...(orcid && { orcid }), ...(affiliation && { affiliation }) };
  });
  return changed ? merged : authors;
}
