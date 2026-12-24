import type { Paper } from '../models/paper.ts';

import { canonicalArxivIdOf, canonicalDoiOf } from './paper-canonical-key.ts';

/**
 * A reader's marks — the like, the read mark, the list a paper sits in —
 * live under the id the feed gave the paper the day they made them:
 * `openalex:W…` from the OpenAlex source, `arxiv:…` from arXiv, a hash from
 * Semantic Scholar, a bare `W…` from a DOI lookup. The same paper reaches
 * the reader again under another of those ids — a shared link hydrated by
 * DOI, the feed served from another source the next day — and the mark
 * does not apply: the paper they read yesterday comes up unread.
 *
 * The stored copies the library already loads carry the paper's DOI and
 * arXiv id beside the id the mark lives under. That is the alias table:
 * every identity a copy answers to, mapped to its interaction id.
 */

const OPENALEX_ID = /^(?:openalex:|https?:\/\/openalex\.org\/)?(W\d+)$/i;
const PUBMED_ID = /^pmid:(\d+)$/i;

/** One shape for the provider ids that arrive in several: `openalex:W…`, `pmid:…`. */
export function normalizedProviderId(raw: unknown) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const openAlex = value.match(OPENALEX_ID);
  if (openAlex) return `openalex:${openAlex[1].toUpperCase()}`;
  const pubmed = value.match(PUBMED_ID);
  if (pubmed) return `pmid:${pubmed[1]}`;
  return value;
}

export type InteractionIdFor = (paper: Partial<Paper>, purpose?: 'saved' | 'saveIdentity') => string | undefined;

export function preferredSaveId(paper: Partial<Paper> | undefined, interactionId = paper?.id) {
  const doi = canonicalDoiOf(paper) ?? canonicalDoiOf(interactionId);
  if (doi) return `doi:${doi}`;
  const arxiv = canonicalArxivIdOf(paper) ?? canonicalArxivIdOf(interactionId);
  return arxiv ? `arxiv:${arxiv}` : normalizedProviderId(interactionId);
}

/** Match a DOI or arXiv card to the same queue as a provider card missing those fields. */
export function saveIdentity(paper: Partial<Paper>, interactionIdFor: InteractionIdFor) {
  const id = preferredSaveId(paper);
  return normalizedProviderId(interactionIdFor({ id }, 'saveIdentity') ?? id);
}

/**
 * Every identity a paper object answers to: its own id in normalized form,
 * `doi:` + its DOI, `arxiv:` + its arXiv id. An id that is itself a DOI or
 * an arXiv id (older copies were keyed that way) yields both forms.
 */
export function paperIdentities(paper: Partial<Paper> | null | undefined) {
  if (!paper || typeof paper !== 'object') return [];
  const identities = new Set<string>();
  const own = normalizedProviderId(paper.id);
  if (own) identities.add(own);
  const doi = canonicalDoiOf(paper) || canonicalDoiOf({ doi: paper.id });
  if (doi) identities.add(`doi:${doi}`);
  const arxivId = canonicalArxivIdOf(paper) || canonicalArxivIdOf({ arxivId: paper.id });
  if (arxivId) identities.add(`arxiv:${arxivId}`);
  return [...identities];
}

/** Firestore matches the exact spelling written by the card or its provider. */
export function storedIdentityKeys(identities: string[]) {
  const keys = new Set(identities);
  for (const key of identities) {
    if (key.startsWith('doi:') || key.startsWith('arxiv:')) {
      keys.add(key.slice(key.indexOf(':') + 1));
    } else if (/^openalex:W\d+$/.test(key)) {
      const work = key.slice('openalex:'.length);
      keys.add(work);
      keys.add(`https://openalex.org/${work}`);
      keys.add(`http://openalex.org/${work}`);
    }
  }
  return [...keys];
}

/**
 * The alias table from `[interactionId, storedCopy]` pairs. The first copy
 * to claim an identity keeps it, and an interaction id always maps to itself.
 */
export function buildInteractionAliasIndex(entries: Iterable<[string, Partial<Paper> | null | undefined]> | null | undefined) {
  const index = new Map<string, string>();
  for (const [id, copy] of entries || []) {
    if (!id) continue;
    const own = normalizedProviderId(id);
    if (own && !index.has(own)) index.set(own, id);
    const source = copy && typeof copy === 'object' ? { ...copy, id: copy.id || id } : { id };
    for (const identity of paperIdentities(source)) {
      if (!index.has(identity)) index.set(identity, id);
    }
  }
  return index;
}

/**
 * The id this reader's marks for the paper live under: the paper's own id
 * when a mark is already known under it, otherwise the interaction id any of
 * its identities is an alias of, otherwise the paper's own id — a paper the
 * reader has never touched keeps the id it arrived with.
 */
export function resolveInteractionId(paper: Partial<Paper> | null | undefined, index: Map<string, string> | null | undefined, isKnown: (id: string) => boolean = () => false) {
  const raw = paper?.id;
  if (!raw) return raw;
  if (isKnown(raw)) return raw;
  for (const identity of paperIdentities(paper)) {
    const hit = index?.get(identity);
    if (hit) return hit;
  }
  return raw;
}

/**
 * The like, save and read marks a card shows, read under the id the reader's
 * marks live under (`interactionIdFor`), the same id a toggle writes to. Read
 * under the id the paper arrived with, a paper liked under another id showed
 * its heart off, and the double tap that "liked" it wrote the unlike.
 */
export function interactionMarksOf(
  paper: Partial<Paper>,
  marks: { liked: Set<string>; saved: Set<string>; read: Set<string> },
  interactionIdFor: InteractionIdFor,
) {
  const id = interactionIdFor(paper);
  const savedId = interactionIdFor(paper, 'saved');
  return {
    saveIdentity: saveIdentity(paper, interactionIdFor),
    isLiked: Boolean(id && marks.liked.has(id)),
    isSaved: Boolean(savedId && marks.saved.has(savedId)),
    isRead: Boolean(id && marks.read.has(id)),
  };
}
