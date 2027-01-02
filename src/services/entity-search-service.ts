import type { Paper } from '../models/paper.ts';
import type { OpenAlexAuthor, OpenAlexInstitution, OpenAlexJournal, OpenAlexTopic } from './adapters/open-alex-types.ts';
import type { Project } from './open-aire-service.ts';
import { searchProjects } from './open-aire-service.ts';
import { parseArxivSearch, searchPapersAcrossSources } from './paper-search-service.ts';
import { searchAuthors, searchConcepts, searchInstitutions, searchJournals, enrichAuthorInstitutionLocalization } from './open-alex-service.ts';
import { isDesktop } from './desktop.ts';
import { authorProminenceWeight, authorSearchValues, filterRelevantSearchResults, isOrganisationAuthorRecord } from '../utils/search-relevance.ts';
import { PaperBuilder } from './paper-builder.ts';
import { rankPaperSearchResults, scorePaperSearchMatch } from '../utils/search-relevance.ts';
import { withEnforcedDeadline } from '../utils/request-deadline.ts';
import { preferAffiliatedAuthorPapers, preferAffiliatedAuthors } from './affiliated-author-search.ts';

export interface SearchResults { papers: Paper[]; authors: OpenAlexAuthor[]; institutions: OpenAlexInstitution[]; topics: OpenAlexTopic[]; journals: OpenAlexJournal[]; projects: Project[] }
export type SearchSection = keyof SearchResults;
export type SearchScope = 'all' | SearchSection;
// `error` is the failure itself, for what a reason cannot carry: the wait a
// rate limit named, which the OpenAlex client parsed out of `Retry-After`.
// That wait counts from `failedAtMs`, when the section failed.
export interface SearchIssue { section: SearchSection; reason: 'timeout' | 'error'; error?: unknown; failedAtMs: number }
export interface SearchSnapshot { results: SearchResults; pending: SearchSection[]; issues: SearchIssue[] }
export type SearchProviders = { [K in SearchSection]: (query: string, signal: AbortSignal) => Promise<SearchResults[K]> };
const WEB_SECTIONS: SearchSection[] = ['papers', 'authors', 'institutions', 'topics', 'projects'];
const DESKTOP_SECTIONS: SearchSection[] = [...WEB_SECTIONS, 'journals'];
/** What a search asks for. Journals are the Mac app's, where a journal can also be followed. */
export const searchSections = () => isDesktop() ? DESKTOP_SECTIONS : WEB_SECTIONS;
export const EMPTY_SEARCH: SearchSnapshot = { results: { papers: [], authors: [], institutions: [], topics: [], journals: [], projects: [] }, pending: [], issues: [] };

// The sections that ask OpenAlex a question of their own: the author search
// is billed as ten list calls per request (up to two), the institution ranking
// and the topic and journal autocompletes as one each (worker/provider-runtime.ts). A query
// ending with an institution's name costs more (worker/README.md).
const ENTITY_SECTIONS: SearchSection[] = ['authors', 'institutions', 'topics', 'journals'];

// These include the services' own deadlines and enrichment. Expiry cancels
// the underlying request as well as releasing the UI; late replies stay out.
const SECTION_TIMEOUTS = { papers: 6000, authors: 9000, institutions: 9000, topics: 4500, journals: 4500, projects: 6000 };
const providers: SearchProviders = {
  // A person named with an institution ("Luis lopez USAL") leads with that
  // person's papers and profile (affiliated-author-search.ts).
  papers: (query, signal) => preferAffiliatedAuthorPapers(query, signal, () => searchPapersAcrossSources(query, { signal })),
  authors: (query, signal) => preferAffiliatedAuthors(query, signal, () => searchAuthors(query, { signal, throwOnError: true, typeahead: true })
    .then(items => filterRelevantSearchResults(query, items.filter(author => !isOrganisationAuthorRecord(author)),
      authorSearchValues, { getWeight: authorProminenceWeight })))
    .then(items => Promise.all(items.map(author => enrichAuthorInstitutionLocalization(author, { timeoutMs: 1500 })))),
  institutions: (query, signal) => searchInstitutions(query, { signal, throwOnError: true }),
  topics: (query, signal) => searchConcepts(query, { signal, limit: 8, throwOnError: true }),
  journals: (query, signal) => searchJournals(query, { signal, throwOnError: true }),
  projects: (query, signal) => searchProjects(query, 1, { signal, throwOnError: true }).then(result => result.projects),
};

function sectionsShown(scope: SearchScope): SearchSection[] {
  return scope === 'all' ? searchSections() : [scope];
}

/** One query's search. A scope is asked for when it is shown, and each section runs once. */
export interface EntitySearch {
  /** Runs whatever `scope` shows that has not run yet; resolves once all of it has settled. */
  ask(scope: SearchScope): Promise<SearchSnapshot>;
  /** Whether everything `scope` shows has settled. */
  settled(scope: SearchScope): boolean;
  /** What the search has now: for a settled scope, what `ask` would resolve with. */
  snapshot(): SearchSnapshot;
}

/**
 * Each section settles independently; display priority never gates another
 * source. Under All the papers go first and the entity sections follow once
 * the papers have settled: every debounced term is a papers search, but a
 * term abandoned before its papers answer is never searched for authors,
 * which can cost up to two more searches. The exception is a term that ends
 * with an institution's name: its papers wait for the search for that person
 * at that institution (affiliated-author-search.ts), and the authors section
 * then reads the answers from the client's cache. Projects come from OpenAIRE
 * and run beside the papers.
 */
export function searchEntities(query: string, {
  signal, onUpdate, previous, knownPapers = [], sources = providers, timeouts = SECTION_TIMEOUTS,
}: { signal: AbortSignal; knownPapers?: Paper[]; onUpdate: (snapshot: SearchSnapshot) => void; previous?: SearchSnapshot; sources?: SearchProviders; timeouts?: typeof SECTION_TIMEOUTS }): EntitySearch {
  // A pasted arXiv link or `arXiv:` id names one paper: the search's answer is
  // the whole answer, a confirmed miss included, so no loaded paper that only
  // cites it is suggested.
  const arxivSearch = parseArxivSearch(query);
  const localPapers = arxivSearch?.explicit
    ? []
    : rankPaperSearchResults(query, knownPapers.filter(paper => scorePaperSearchMatch(query, paper) >= 80)).slice(0, 10);
  let snapshot: SearchSnapshot = previous ? {
    results: previous.results,
    pending: [...previous.pending, ...previous.issues.map(issue => issue.section)],
    issues: [],
  } : { results: { ...EMPTY_SEARCH.results, papers: localPapers }, pending: [...searchSections()], issues: [] };
  const publish = () => { if (!signal.aborted) onUpdate(snapshot); };
  publish();

  const search = <K extends SearchSection>(section: K) => new Promise<{ section: K; items: SearchResults[K]; issue?: SearchIssue }>(resolve => {
    const deadline = withEnforcedDeadline({ signal }, timeouts[section]).signal;
    let settled = false;
    function finish(items: SearchResults[K], issue?: SearchIssue) {
      if (settled) return;
      settled = true;
      deadline.removeEventListener('abort', abort);
      resolve({ section, items, issue });
    }
    function abort() {
      finish(EMPTY_SEARCH.results[section], { section, reason: deadline.reason?.name === 'TimeoutError' ? 'timeout' : 'error', failedAtMs: Date.now() });
    }
    if (deadline.aborted) { abort(); return; }
    deadline.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => sources[section](query, deadline)).then(
      items => finish(items),
      error => {
        const timedOut = error?.name === 'TimeoutError' || (error?.code === 'aborted' && error.cause?.name === 'TimeoutError');
        finish(EMPTY_SEARCH.results[section], { section, reason: timedOut ? 'timeout' : 'error', error, failedAtMs: Date.now() });
      },
    );
  });
  const reveal = (outcome: Awaited<ReturnType<typeof search>>) => {
    snapshot = {
      results: { ...snapshot.results, [outcome.section]: outcome.section === 'papers' && localPapers.length > 0
        // A bare arXiv id leads with its paper; ranking by title would put
        // loaded papers that only mention the id above it.
        ? (arxivSearch
          ? PaperBuilder.deduplicate([...outcome.items as Paper[], ...localPapers])
          : rankPaperSearchResults(query, PaperBuilder.deduplicate([...localPapers, ...outcome.items as Paper[]]))).slice(0, 10)
        : outcome.items },
      pending: snapshot.pending.filter(section => section !== outcome.section),
      issues: [...snapshot.issues, ...(outcome.issue ? [outcome.issue] : [])],
    };
    publish();
  };
  const runs = new Map<SearchSection, Promise<void>>();
  const run = (section: SearchSection) => {
    if (!snapshot.pending.includes(section)) return Promise.resolve();
    let running = runs.get(section);
    if (!running) {
      running = search(section).then(reveal);
      runs.set(section, running);
    }
    return running;
  };

  return {
    settled: scope => sectionsShown(scope).every(section => !snapshot.pending.includes(section)),
    snapshot: () => snapshot,
    async ask(scope) {
      if (scope === 'all') {
        await Promise.all([
          run('papers').then(() => (signal.aborted ? undefined : Promise.all(ENTITY_SECTIONS.map(run)))),
          run('projects'),
        ]);
      } else {
        await run(scope);
      }
      return snapshot;
    },
  };
}
