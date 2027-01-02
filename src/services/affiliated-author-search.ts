import type { OpenAlexAuthor, OpenAlexInstitution, OpenAlexPage, OpenAlexWork } from './adapters/open-alex-types.ts';
import type { Paper } from '../models/paper.ts';

import { openAlexJson } from './open-alex-client.ts';
import { searchAuthorIndex, slimWorksPage } from './open-alex-service.ts';
import { searchRorCandidates } from './ror-service.ts';
import { PaperBuilder } from './paper-builder.ts';
import { PAPER_SEARCH_LIMIT } from './paper-search-service.ts';
import { settleWithin } from '../utils/async-timing.ts';
import {
  authorProminenceWeight,
  authorSearchValues,
  institutionSearchValues,
  isOrganisationAuthorRecord,
  normalizeSearchText,
  scoreSearchMatch,
  withinOneEdit,
} from '../utils/search-relevance.ts';

/**
 * A person searched together with an institution: "Luis lopez USAL",
 * "Luiz Lopez University of salamanca", "López, Luis (USAL)".
 *
 * The author index matches every word against names, so the institution's
 * words leave nothing to match, and the name alone is shared by hundreds of
 * people. So the institution is found in the query by ROR's names for it --
 * the acronym, labels in each language and aliases -- and the rest of the
 * query is searched among the authors OpenAlex has ever affiliated with it.
 *
 * ROR is asked the whole query once (free; the institutions section asks the
 * same and shares the answer), and only a name ROR spells out at the end of
 * the query counts. OpenAlex is asked only when that leaves a name: the
 * autocomplete answers how many affiliated authors have that name and the
 * first ten of them (a list call, one unit), and the name is searched (a
 * search, ten units) only when one of those ten matches it, or there are
 * more than ten. The index takes no fuzzy operator, so when no affiliated
 * author matches, a name word may be one letter off ("Luiz" for "Luis"): the
 * autocomplete is asked for each of the two longest words, and the commoner
 * one that could hold the person is searched alone, its authors compared
 * with the name here.
 */

// The institution and at least two name words: "lopez usal" alone is as
// likely a surname plus a place as a person, and costs a search to find out.
const MIN_QUERY_WORDS = 3;
const MAX_NAME_WORDS = 5;
// A name shorter than this ("UB", "US") matches too many words of a query.
const MIN_INSTITUTION_LETTERS = 3;
// An acronym not typed in capitals must be at least this long: ROR lists
// KIM, SUN, LIN, DAS and ALI as acronyms, so "Jun Ho Kim" would end with one.
const MIN_UNCAPITALISED_ACRONYM_LETTERS = 4;
// The whole lookup, ROR included. The page gives the authors section 5 s,
// and after this wait the institution names can take 1.5 s more
// (`enrichAuthorInstitutionLocalization`).
const AFFILIATED_TIMEOUT_MS = 3_000;
const ROR_TIMEOUT_MS = 1_500;
const AFFILIATED_LIMIT = 10;
// Every word of the name, in any order, scores 70 (`scoreSearchMatch`); one
// word one letter off costs ten more. Anything that leaves a word out is lower.
const NAME_SCORE_FLOOR = 60;
const ONE_EDIT_PENALTY = 10;
const ONE_EDIT_MIN_LETTERS = 4;
// A whole query that is an author's name, or the start of one.
const WHOLE_NAME_SCORE = 94;
// The section deadlines are 6 s for papers; the author's works must leave the
// other sources time to answer.
const AUTHOR_PAPERS_TIMEOUT_MS = 5_000;
// The works of the authors whose name matched best lead the papers section,
// for a name matched in order (`affiliatedNameScore`) by at most five
// namesakes (more is not a person), and leave room for the title matches.
const AUTHOR_PAPERS_MIN_SCORE = 80;
// Namesakes tie by how the name matched, not by the exact score: a name held
// inside a longer one scores by that one's length ("maria garcia" is 92 in
// "Ana Maria Garcia" and 91.5 in "Ana Maria Garcia Lopez"), and the shorter
// would lead alone. The exact name, a name starting with it, any other in order.
const nameBand = (score: number) => (score >= 100 ? 3 : score >= WHOLE_NAME_SCORE ? 2 : 1);
const MAX_TIED_AUTHORS = 5;
const AUTHOR_PAPERS_LIMIT = 5;
// "Luis López at USAL", "Luis López de la Universidad de Salamanca".
const CONNECTORS = new Set(['at', 'from', 'of', 'in', 'de', 'del', 'la', 'el', 'en', 'the']);
// Words of a title or a topic, not of a person's name: "deep learning for
// MIT", "Quantum error correction: an introductory GUIDE" (an acronym in
// ROR). The particles of names ("de", "del", "la", "y") are left alone...
// "Al" and "An" are left alone too: "Ahmed Al Mansouri", "Wei An".
const PHRASE_WORDS = new Set([
  'and', 'or', 'of', 'for', 'the', 'in', 'on', 'with', 'to', 'by', 'via', 'using', 'from', 'at', 'is', 'are',
  'para', 'por', 'con', 'sobre', 'en', 'entre', 'un', 'una',
]);
// ...except at the start, where a name has none: "Los orígenes de la
// Universidad de Salamanca" is a title. Not "Le", "Do", "El", "Des" or "Il":
// "Le Van Thanh", "El Mehdi Benali", "Des Higgins", "Il-Doo Kim".
const ARTICLES = new Set(['la', 'los', 'las']);
// A given name that is also a phrase word, allowed as the first word only:
// "In So Kweon KAIST". A topic that starts with it ("In vivo imaging MIT")
// then costs the autocomplete and finds no one.
const GIVEN_NAME_PHRASE_WORDS = new Set(['in']);
// Typed before a name, never part of one in the author index.
const HONORIFICS = new Set(['dr', 'dra', 'prof', 'professor', 'mr', 'mrs', 'ms', 'sr', 'sra']);
// Countries, not institutions, though ROR lists USA as the acronym of the
// United States Army, the University of South Alabama and three more: "Luis
// lopez USA", or "USA" typed on the way to "USAL". ROR carries no country
// abbreviation to test against (only two-letter codes and names).
const COUNTRY_ABBREVIATIONS = new Set(['usa', 'uae', 'prc', 'roc', 'ussr']);

export interface InstitutionInQuery {
  /** The rest of the query, normalised: the name to look for. */
  name: string;
  institutions: OpenAlexInstitution[];
  /** Found by an acronym not typed in capitals ("luis lópez usal", "Luis López Usal"), which a surname can also be. */
  uncapitalisedAcronym: boolean;
}

const words = (value: unknown) => normalizeSearchText(value).split(' ').filter(Boolean);
// ROR's acronyms: "USAL", "MIT", "KiM"; not "Caltech", which is a name.
const isAcronym = (value: string) => /\p{Lu}.*\p{Lu}/u.test(value);
// What the reader typed as one: "USAL", not "Kim".
const typedAsAcronym = (value: string) => isAcronym(value) && value === value.toUpperCase();

/**
 * The institution a query ends with, by one of ROR's names for it, and the
 * name before it; null when the query is not a name plus an institution.
 * Only the end: queries starting with an acronym are mostly topics ("Earth
 * and Planetary Astrophysics" starts with EARTH University's acronym).
 * Several institutions can share the name ("USAL" is Salamanca, del Salvador
 * and a Lebanese university; for "MIT" ROR lists others before Massachusetts):
 * all of them are kept, and the author search shows which one the person
 * belongs to.
 */
export function findInstitutionInQuery(query: string, candidates: OpenAlexInstitution[]): InstitutionInQuery | null {
  const queryWords = words(query);
  if (queryWords.length < MIN_QUERY_WORDS) return null;
  const whole = queryWords.join(' ');
  const typed = query.match(/[\p{L}\p{N}]+/gu)?.at(-1) || '';
  let longest = 0;
  let institutions: OpenAlexInstitution[] = [];
  let uncapitalisedAcronym = false;
  for (const institution of candidates) {
    for (const value of institutionSearchValues(institution)) {
      const name = words(value);
      // A query that is an institution's whole name is that institution.
      if (name.join(' ') === whole) return null;
      if (name.join('').length < MIN_INSTITUTION_LETTERS) continue;
      // An acronym ends a person's query typed as one ("Luis lopez USAL"), or
      // otherwise ("luis lópez usal", "Luis López Usal") when it has four
      // letters or more, and then only when the whole query names no author
      // (`findAffiliatedAuthors`). "Jun Ho Kim" is a name, not Jun Ho at an
      // institute whose acronym is KIM.
      const acronym = name.length === 1 && isAcronym(String(value));
      if (acronym && COUNTRY_ABBREVIATIONS.has(name[0])) continue;
      if (acronym && !typedAsAcronym(typed) && name[0].length < MIN_UNCAPITALISED_ACRONYM_LETTERS) continue;
      if (name.length >= queryWords.length || name.join(' ') !== queryWords.slice(-name.length).join(' ')) continue;
      if (name.length > longest) {
        longest = name.length;
        institutions = [institution];
        uncapitalisedAcronym = acronym && !typedAsAcronym(typed);
      } else if (name.length === longest && !institutions.includes(institution)) {
        institutions.push(institution);
      }
    }
  }
  if (!longest) return null;

  let nameWords = queryWords.slice(0, -longest);
  // Down to two words, so a surname that is also a connector stays: "Abhijit De IIT Kharagpur".
  while (nameWords.length > 2 && CONNECTORS.has(nameWords.at(-1)!)) nameWords = nameWords.slice(0, -1);
  // "López, Luis (USAL)": the words before the comma are the surname.
  const before = query.includes(',') ? words(query.slice(0, query.indexOf(','))).length : 0;
  if (before > 0 && before < nameWords.length) nameWords = [...nameWords.slice(before), ...nameWords.slice(0, before)];
  // Initials go, as `authorSearchValues` drops them from display names:
  // "Luis A. López", "L. Lopez-Diaz".
  nameWords = nameWords.filter(word => word.length > 1);
  // "Dr. Luis López USAL", "Prof. Luis Lopez USAL".
  if (nameWords.length > 2 && HONORIFICS.has(nameWords[0])) nameWords = nameWords.slice(1);
  const name = nameWords.join(' ');
  if (nameWords.length < 2 || nameWords.length > MAX_NAME_WORDS
    || ARTICLES.has(nameWords[0])
    || !nameWords.every((word, index) => /^\p{L}+$/u.test(word)
      && (!PHRASE_WORDS.has(word) || (index === 0 && GIVEN_NAME_PHRASE_WORDS.has(word))))
    // "Hospital Clínico USAL" names a second organisation, not a person.
    || isOrganisationAuthorRecord({ display_name: name })) return null;
  return { name, institutions, uncapitalisedAcronym };
}

/**
 * How well an author's name answers `name` (already normalised), on the
 * scale of `scoreSearchMatch`: the exact name 100, a longer name starting
 * with it 94, every word in another order 70. One word may be one letter
 * off ("luiz" for "luis", "lopes" for "lopez"); the author is then scored as
 * if spelt like the query, ten points lower. 0 when a word is missing.
 */
export function affiliatedNameScore(name: string, author: Pick<OpenAlexAuthor, 'display_name'>) {
  const queryWords = name.split(' ');
  let best = 0;
  for (const value of authorSearchValues(author)) {
    const exact = scoreSearchMatch(name, [value]);
    if (exact >= 70) best = Math.max(best, exact);
    const valueWords = words(value);
    for (const word of queryWords) {
      if (valueWords.includes(word)) continue;
      valueWords.forEach((candidate, index) => {
        if (queryWords.includes(candidate) || !withinOneEdit(word, candidate, ONE_EDIT_MIN_LETTERS)) return;
        const respelt = valueWords.with(index, word).join(' ');
        const score = scoreSearchMatch(name, [respelt]);
        if (score >= 70) best = Math.max(best, score - ONE_EDIT_PENALTY);
      });
    }
  }
  return best;
}

type AuthorRow = Pick<OpenAlexAuthor, 'id' | 'display_name' | 'works_count' | 'cited_by_count' | 'last_known_institutions'>;

function rorIdOf(institution: Partial<OpenAlexInstitution> | undefined) {
  return String(institution?.ror || '').split('/').pop() || '';
}

const affiliatedFilter = (rorIds: string[]) => `affiliations.institution.ror:${rorIds.join('|')}`;
const requestOptions = (signal: AbortSignal | null | undefined) => ({
  timeoutMs: AFFILIATED_TIMEOUT_MS, retries: 0, cacheTtlMs: 10 * 60 * 1000, signal, priority: true,
});

async function searchAffiliatedIndex(search: string, rorIds: string[], perPage: number, signal: AbortSignal | null | undefined) {
  const url = new URL('https://api.openalex.org/authors');
  url.searchParams.set('search', search);
  url.searchParams.set('filter', affiliatedFilter(rorIds));
  url.searchParams.set('per-page', String(perPage));
  // The palette's fields (`searchAuthorIndex`): no orcid, so a row links to
  // the profile the reader chose.
  url.searchParams.set('select', 'id,display_name,works_count,cited_by_count,last_known_institutions');
  const data = await openAlexJson<OpenAlexPage<AuthorRow>>(url.toString(), requestOptions(signal));
  return (data.results || []).filter(author => author.id && author.display_name);
}

/**
 * The affiliated authors whose names start with these words: how many, and
 * the first ten (a list call). `couldMatch` says whether a search could find
 * someone called `name` among them: one of the ten matches it, or there are
 * more than the ten. "machine learning" at Stanford counts Justin Johnson and
 * Hui Lan, whose other names hold the words; no search is worth asking.
 */
async function countAffiliated(words: string, name: string, rorIds: string[], signal: AbortSignal | null | undefined) {
  const url = new URL('https://api.openalex.org/autocomplete/authors');
  url.searchParams.set('q', words);
  url.searchParams.set('filter', affiliatedFilter(rorIds));
  const data = await openAlexJson<OpenAlexPage<Pick<OpenAlexAuthor, 'display_name'>>>(url.toString(), requestOptions(signal));
  const shown = data.results || [];
  const count = data.meta?.count ?? shown.length;
  return {
    count,
    couldMatch: count > shown.length || shown.some(author => affiliatedNameScore(name, author) >= NAME_SCORE_FLOOR),
  };
}

/**
 * Name first, always. Between equal names, someone the institution still
 * lists as theirs before someone who has left it, then the more cited.
 */
function rankAffiliated(name: string, rorIds: string[], authors: AuthorRow[]) {
  const seen = new Set<string>();
  return authors
    .filter(author => !seen.has(author.id) && seen.add(author.id))
    .map((author, index) => ({
      author,
      index,
      score: affiliatedNameScore(name, author),
      current: (author.last_known_institutions || []).some(institution => rorIds.includes(rorIdOf(institution))) ? 1 : 0,
      weight: authorProminenceWeight(author),
    }))
    .filter(match => match.score >= NAME_SCORE_FLOOR)
    .sort((a, b) => (b.score - a.score) || (b.current - a.current) || (b.weight - a.weight) || (a.index - b.index));
}

export interface AffiliatedAuthors extends InstitutionInQuery {
  authors: OpenAlexAuthor[];
  /** The ids of the authors whose names match as well as the best one (`nameBand`), when it is a name matched in order. */
  leaders: string[];
}

/**
 * The authors a name-plus-institution query means, best first; null when the
 * query names no institution and a name. Rejects when ROR or OpenAlex
 * fails or is late, so callers can keep the plain search.
 */
export async function findAffiliatedAuthors(query: string, { signal }: { signal?: AbortSignal | null } = {}): Promise<AffiliatedAuthors | null> {
  if (words(query).length < MIN_QUERY_WORDS) return null;
  // The section cancels its requests on the next search. Our shorter
  // deadline bounds how long we wait for the affiliation.
  const deadlineAt = Date.now() + AFFILIATED_TIMEOUT_MS;
  const late = () => new DOMException('Affiliated author search timed out', 'TimeoutError');
  const inTime = async <T>(request: Promise<T>, waitMs = deadlineAt - Date.now()) => {
    const outcome = await settleWithin(request, Math.min(waitMs, deadlineAt - Date.now()));
    if (outcome.status === 'fulfilled') return outcome.value;
    throw outcome.status === 'rejected' ? outcome.reason : late();
  };
  // A ten-unit search is not sent once the answer could no longer be shown.
  const search = (text: string, rorIds: string[], perPage: number) => {
    if (Date.now() >= deadlineAt) throw late();
    return inTime(searchAffiliatedIndex(text, rorIds, perPage, signal));
  };
  const candidates = await inTime(searchRorCandidates(query, { signal }), ROR_TIMEOUT_MS);
  const found = findInstitutionInQuery(query, candidates);
  if (!found) return null;
  signal?.throwIfAborted();
  // "ana maria lima" ends with LIMA, the acronym of two laboratories, and is
  // also a name OpenAlex knows whole. Drop a queued check when the reader
  // leaves or our time runs out. Once sent, the check costs ten units. Let
  // it finish so Authors or the search page can reuse the answer.
  if (found.uncapitalisedAcronym) {
    if (Date.now() >= deadlineAt) throw late();
    const waiting = new AbortController();
    const check = searchAuthorIndex(query.trim(), {
      signal: signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal,
      finishOnceSent: true,
    });
    const authors = await inTime(check).finally(() => waiting.abort());
    signal?.throwIfAborted();
    if (authors.some(author => scoreSearchMatch(query, authorSearchValues(author)) >= WHOLE_NAME_SCORE)) return null;
  }

  const rorIds = found.institutions.map(rorIdOf).filter(Boolean);
  // A list call first: "deep learning MIT" or "machine learning Stanford
  // University" names no one there, and the ten-unit search is not asked.
  let ranked = (await inTime(countAffiliated(found.name, found.name, rorIds, signal))).couldMatch
    ? rankAffiliated(found.name, rorIds, await search(found.name, rorIds, 100))
    : [];
  const nameWords = found.name.split(' ');
  if (ranked.length === 0 && nameWords.some(word => word.length >= ONE_EDIT_MIN_LETTERS)) {
    // The index matches whole words only, so a word one letter off finds no
    // one. Of the two longest words, the one more people there have is the
    // one spelt right ("lopez" 597 at Salamanca, "luiz" 14), and it is asked
    // alone, up to the 200 OpenAlex allows per page (ordered by relevance and
    // citations, so a common surname at a large university can still leave
    // someone out). A word whose first ten holders are all of them and none
    // is the person costs no search; a count that fails stops here, rather
    // than reading as nobody.
    const longest = [...new Set(nameWords)].filter(word => word.length >= 3)
      .sort((a, b) => b.length - a.length).slice(0, 2);
    const counts = await Promise.all(longest.map(word => inTime(countAffiliated(word, found.name, rorIds, signal))));
    const viable = longest.filter((_, index) => counts[index].couldMatch);
    const asked = viable.sort((a, b) => counts[longest.indexOf(b)].count - counts[longest.indexOf(a)].count)[0];
    ranked = asked ? rankAffiliated(found.name, rorIds, await search(asked, rorIds, 200)) : [];
  }
  return {
    ...found,
    leaders: ranked[0]?.score >= AUTHOR_PAPERS_MIN_SCORE
      ? ranked.filter(match => match.score >= AUTHOR_PAPERS_MIN_SCORE && nameBand(match.score) === nameBand(ranked[0].score)).map(match => match.author.id)
      : [],
    authors: ranked.slice(0, AFFILIATED_LIMIT).map(({ author }) => {
      const institution = author.last_known_institutions?.[0];
      return {
        id: author.id,
        display_name: author.display_name,
        institution: institution?.display_name || null,
        institutionData: institution,
        works_count: author.works_count ?? null,
        cited_by_count: author.cited_by_count ?? null,
        affiliationQuery: query,
      };
    }),
  };
}

/**
 * The authors section: an exact name the plain search found stays first
 * (ENG-130), then the authors found with the institution, then the rest of
 * the plain search. Either search may fail alone; both failing rejects with
 * the plain search's error, which carries the rate-limit details.
 */
export async function preferAffiliatedAuthors(query: string, signal: AbortSignal, searchByName: () => Promise<OpenAlexAuthor[]>) {
  const [affiliated, named] = await Promise.allSettled([findAffiliatedAuthors(query, { signal }), searchByName()]);
  const found = affiliated.status === 'fulfilled' ? affiliated.value?.authors || [] : [];
  if (named.status === 'rejected') {
    if (found.length > 0) return found;
    throw named.reason;
  }
  if (found.length === 0) return named.value;
  const exact = named.value.filter(author => scoreSearchMatch(query, authorSearchValues(author)) === 100);
  const ids = new Set<string>();
  return [...exact, ...found, ...named.value]
    .filter(author => !ids.has(author.id) && ids.add(author.id))
    .slice(0, AFFILIATED_LIMIT);
}

/** The most cited works of up to five authors at once (a list call, one unit). */
async function worksOfAuthors(ids: string[], signal: AbortSignal) {
  const url = new URL('https://api.openalex.org/works');
  url.searchParams.set('filter', `authorships.author.id:${ids.map(id => id.split('/').pop()).join('|')}`);
  url.searchParams.set('sort', 'cited_by_count:desc');
  url.searchParams.set('per-page', String(AUTHOR_PAPERS_LIMIT));
  return slimWorksPage(await openAlexJson<OpenAlexPage<OpenAlexWork>>(url.toString(), {
    timeoutMs: AUTHOR_PAPERS_TIMEOUT_MS, retries: 0, cacheTtlMs: 10 * 60 * 1000, signal, priority: true,
  })).papers;
}

/**
 * The papers section: the five most cited works of the author the query
 * names, or of the namesakes tied on the name, five at most (four Luis
 * López-… at USAL), in one list call, ahead of the title matches. Otherwise,
 * or when the lookup fails or is late, the title matches alone, as before.
 */
export async function preferAffiliatedAuthorPapers(query: string, signal: AbortSignal, searchByTitle: () => Promise<Paper[]>) {
  const authorPapers = settleWithin(findAffiliatedAuthors(query, { signal }).then(async (affiliated) => {
    const leaders = affiliated?.leaders || [];
    return leaders.length > 0 && leaders.length <= MAX_TIED_AUTHORS ? worksOfAuthors(leaders, signal) : [];
  }), AUTHOR_PAPERS_TIMEOUT_MS);
  const [byAuthor, byTitle] = await Promise.all([authorPapers, searchByTitle().then(
    papers => ({ papers }),
    (error: unknown) => ({ error }),
  )]);
  const works = byAuthor.status === 'fulfilled' ? byAuthor.value : [];
  if ('error' in byTitle) {
    if (works.length > 0) return works;
    throw byTitle.error;
  }
  return works.length > 0 ? PaperBuilder.deduplicate([...works, ...byTitle.papers]).slice(0, PAPER_SEARCH_LIMIT) : byTitle.papers;
}
