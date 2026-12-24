import type { Paper, PaperAuthor } from '../models/paper.ts';
type AuthorInput = string | (Partial<PaperAuthor> & { openAlexId?: string }) | null | undefined;
export interface PaperReference { type: 'openalex' | 'doi' | 'pmid' | 'arxiv'; value: string; }

import { getPublicEntityPath } from './public-navigation.ts';
import { UNNAMED_SOURCE } from './open-alex-work.ts';

/**
 * Where an author on a card opens, and why it matters which door.
 *
 * A card used to send every author to `/explorer/author/<name>?arxivId=…`,
 * even when the paper came from OpenAlex and the author carried their
 * OpenAlex id. The explorer then had to find the author again from the name:
 * fetch the work by its arXiv DOI, match the authorship by name, fetch the
 * profile — three round trips in a row before the hero could paint, and for
 * a paper that is not on arXiv the first two fail before the name search even
 * starts. With the id, the explorer asks for the profile once.
 *
 * The name rides along as `?name=` so the page can paint the masthead the
 * moment it opens, while the profile is on its way.
 */
const OPENALEX_AUTHOR = /(?:^|\/)(A\d+)$/i;

export function openAlexAuthorId(author: AuthorInput) {
  const raw = typeof author === 'string' ? '' : String(author?.id || author?.openAlexId || '').trim();
  const match = raw.match(OPENALEX_AUTHOR);
  return match ? match[1].toUpperCase() : '';
}

export function authorDisplayName(author: AuthorInput) {
  return String((typeof author === 'string' ? author : author?.name) || '').trim();
}

const ORCID = /(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i;
const ARXIV_ID = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?$/i;
const OPENALEX_WORK = /^(?:openalex:|https:\/\/openalex\.org\/)?(W\d+)$/i;

export function authorOrcid(author: AuthorInput) {
  const raw = typeof author === 'string' ? '' : String(author?.orcid || '').trim();
  return raw.match(ORCID)?.[1]?.toUpperCase() || '';
}

/**
 * The paper an author was clicked from, as the explorer can look it up on
 * OpenAlex to find which author entity wrote it: its OpenAlex id, then a DOI,
 * PubMed id or arXiv id. Takes the paper, or (for older callers) its id.
 */
export function paperReferenceFor(paperOrId: Partial<Paper> | string | null | undefined): PaperReference | null {
  if (paperOrId && typeof paperOrId === 'object') {
    const openAlexId = String(paperOrId.openAlexId || paperOrId.id || '').trim().match(OPENALEX_WORK)?.[1];
    if (openAlexId) return { type: 'openalex', value: openAlexId.toUpperCase() };
    const doi = String(paperOrId.doi || '').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
    if (/^10\.\d{4,9}\/\S+$/.test(doi)) return { type: 'doi', value: doi.toLowerCase() };
    const pmid = String(paperOrId.pmid || '').trim();
    if (/^\d+$/.test(pmid)) return { type: 'pmid', value: pmid };
    const arxivId = String(paperOrId.arxivId || '').trim().replace(/^arxiv:/i, '');
    if (ARXIV_ID.test(arxivId)) return { type: 'arxiv', value: arxivId };
    return paperReferenceFor(paperOrId.id);
  }
  const raw = String(paperOrId || '').trim();
  const openAlexId = raw.match(OPENALEX_WORK)?.[1];
  if (openAlexId) return { type: 'openalex', value: openAlexId.toUpperCase() };
  const prefixed = raw.match(/^(doi|pmid|arxiv):(.+)$/i);
  if (prefixed) {
    const type = prefixed[1].toLowerCase();
    if (type === 'doi' && /^10\.\d{4,9}\/\S+$/.test(prefixed[2])) return { type, value: prefixed[2].toLowerCase() };
    if (type === 'pmid' && /^\d+$/.test(prefixed[2])) return { type, value: prefixed[2] };
    if (type === 'arxiv' && ARXIV_ID.test(prefixed[2])) return { type, value: prefixed[2] };
    return null;
  }
  return ARXIV_ID.test(raw) ? { type: 'arxiv', value: raw } : null;
}

// arXiv keeps the `?arxivId=` the explorer has always read (and old links
// carry); other identifiers ride as `?paper=openalex:…`, `doi:…` or `pmid:…`.
function paperQuery(reference: PaperReference | null) {
  if (!reference) return '';
  return reference.type === 'arxiv'
    ? `arxivId=${encodeURIComponent(reference.value)}`
    : `paper=${encodeURIComponent(`${reference.type}:${reference.value}`)}`;
}

function withQuery(path: string, query: string) {
  if (!query) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${query}`;
}

/**
 * Where a card's project chip opens when signed in: the OpenAIRE project, with
 * the paper it was opened from so the explorer can list that paper first. Each
 * value is encoded because a paper id can hold `&`, `#` or `+` (an ADS bibcode
 * such as `ads:2019A&A...623A..72B`). Unencoded, `&` would end the value and
 * add a query key, `#` would start a fragment and `+` would read back as a space.
 */
export function projectExplorerPath({ id, name, funder }: { id: string; name: string; funder: string; }, paperId: string): string {
  return `/explorer/project/${encodeURIComponent(id)}?name=${encodeURIComponent(name)}&funder=${encodeURIComponent(funder)}&arxivId=${encodeURIComponent(paperId)}`;
}

/**
 * @param {object|string} author  an author entry as the card holds it
 * @param {object|string} paper   the paper the author was clicked from (or its id)
 * @param {{ publicMode?: boolean }} options
 * @returns {string} a router path, or '' when there is nothing to open
 *
 * By identity when the author carries one (OpenAlex id, then ORCID, which the
 * route resolves), otherwise by name with the paper beside it: a name alone
 * is shared by many people ("Wei Zhang" is 11,284 OpenAlex entities), and the
 * paper is what says which one wrote it.
 */
export function authorExplorerPath(author: AuthorInput, paper: Partial<Paper> | string | null | undefined, { publicMode = false }: { publicMode?: boolean; } = {}): string {
  const name = authorDisplayName(author);
  const openAlexId = openAlexAuthorId(author);
  const identity = openAlexId || authorOrcid(author);
  // An OpenAlex id is the author entity itself. An ORCID is a person OpenAlex
  // may not have linked to any entity yet, so the paper travels with it: it
  // is what still finds them there (review of 2026-09-25).
  const reference = openAlexId ? null : paperReferenceFor(paper);
  const arxivReference = reference?.type === 'openalex'
    ? paperReferenceFor(typeof paper === 'object' && paper ? paper.arxivId || paper.id : paper)
    : null;
  const query = paperQuery(reference) + (arxivReference?.type === 'arxiv' ? `&${paperQuery(arxivReference)}` : '');
  if (publicMode) {
    const path = getPublicEntityPath('author', identity || name, { includeName: Boolean(identity), name }) || '';
    return path ? withQuery(path, query) : '';
  }
  if (identity) {
    return withQuery(`/explorer/author/${identity}${name ? `?name=${encodeURIComponent(name)}` : ''}`, query);
  }
  if (!name) return '';
  return withQuery(`/explorer/author/${encodeURIComponent(name)}`, query);
}

/**
 * The journal that published a paper, as the reader links it to the
 * journal's page in the Explorer (ENG-123): a
 * journal OpenAlex identifies (`venueId`). It is named as OpenAlex names it
 * where the paper kept that name (`sourceName`, which `PaperBuilder` keeps
 * only beside the same `venueId`: an OpenAlex lane, search or Explorer result,
 * and the corpus row built from one), else by the paper's own `journal`,
 * which can be another provider's, such as arXiv's journal reference
 * ("Phys. Rev. Lett. 130, 041801 (2023)"). So the page is opened by id
 * alone, without a `?name=` for its masthead to show before the source loads.
 */
export function journalExplorerLink(paper: Partial<Paper> | null | undefined) {
  const id = String(paper?.venueId || '').trim();
  const openAlexName = paper?.sourceName === UNNAMED_SOURCE ? '' : paper?.sourceName;
  const name = String(openAlexName || paper?.journal || '').trim();
  if (!/^S\d+$/.test(id) || !name) return null;
  return { name, path: `/explorer/source/${id}` };
}
