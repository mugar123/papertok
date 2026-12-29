import type { SessionCache } from '../../utils/session-cache.ts';
import { DesktopOverlayTarget } from '../../utils/desktop-navigation.ts';
import type { MouseEvent, ReactNode } from 'react';
import type { Paper } from '../../models/paper.ts';
import type { ReaderMenu } from '../feed/paper-menu.tsx';
import type { FollowInput } from '../../utils/following.ts';
import type { SearchProviders, SearchSection, SearchScope as SearchScopeId, SearchSnapshot } from '../../services/entity-search-service.ts';
import { useState, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { useActivePage } from '../../hooks/use-active-page.ts';
import { createPortal, flushSync } from 'react-dom';
import { isDesktop } from '../../services/desktop.ts';
import { ArrowClockwise } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { Funnel } from '@phosphor-icons/react/dist/csr/Funnel';
import { Briefcase } from '@phosphor-icons/react/dist/csr/Briefcase';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Lightbulb } from '@phosphor-icons/react/dist/csr/Lightbulb';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { TrendUp } from '@phosphor-icons/react/dist/csr/TrendUp';
import { Users } from '@phosphor-icons/react/dist/csr/Users';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { InstitutionIcon } from '../ui/institution-icon.ts';
import { Navigate, type NavigationType, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  searchAuthors,
  searchInstitutions,
  searchConcepts,
  searchJournals,
  enrichAuthorInstitutionLocalization,
} from '../../services/open-alex-service.ts';
import { searchProjects } from '../../services/open-aire-service.ts';
import { searchPapersAcrossSources } from '../../services/paper-search-service.ts';
import { EMPTY_SEARCH, searchEntities, searchSections } from '../../services/entity-search-service.ts';
import { preferAffiliatedAuthorPapers, preferAffiliatedAuthors } from '../../services/affiliated-author-search.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { FollowMenuItem } from '../explorer/entity-menu-items.tsx';
import { ContextMenuCopy } from '../ui/context-menu.tsx';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../ui/tabs.tsx';
import { useAuth } from '../../context/auth-context.tsx';
import { SearchLanding } from './search-landing.tsx';
import { SearchSkeleton } from './search-skeleton.tsx';
import { updateRecentSearches } from './recent-searches.ts';
import { QueryMenuItems } from './query-menu-items.tsx';
import { useFollowing } from '../../context/following-context.tsx';
import { toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
import { useFeed } from '../../context/feed-context.tsx';
import useQuickSave from '../../hooks/use-quick-save.ts';
import { useIsPageLeaving } from '../../hooks/use-page-arrival.ts';
import { interactionMarksOf } from '../../utils/interaction-aliases.ts';
import { useLanguage } from '../../context/language-context.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { useOverlayHistory, useOverlayState } from '../../hooks/use-overlay-history.ts';
import { getOpenAlexHealth } from '../../services/open-alex-client.ts';
import {
  SECTION_SOURCES,
  SOURCE_LABELS,
  formatRetryDelay,
  joinNames,
  outageAffectsFilter,
} from '../../utils/search-outage.ts';
import { searchShortcutTarget } from '../layout/search-shortcut.ts';
import PaperCard from '../feed/paper-card.tsx';
import Petri from '../onboarding/petri.tsx';
import { ProfileMark } from '../explorer/profile-mark.tsx';
import { AuthorPortrait } from '../explorer/directory-author.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { Button } from '../ui/button.tsx';
import { ListRow, ListRowAuthors, PaperListRow } from '../lists/list-row.tsx';
import { getPaperCitationCount, hasKnownPaperCitationCount } from '../../utils/entity-explorer.ts';
import PaperOverlay from '../feed/paper-overlay.tsx';
import PDFViewer from '../pdf/pdf-viewer.tsx';
import { Input } from '../ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.tsx';
import { Drawer, DrawerClose, DrawerContent, DrawerHandle, DrawerTitle, DrawerTrigger } from '../ui/drawer.tsx';
import useIsPhone from '../../hooks/use-is-phone.ts';
import '../feed/share-panel.css';
import { FollowToggle } from '../ui/follow-toggle.tsx';
import { getLocalizedInstitutionName } from '../../utils/institution-localization.ts';
import { getProjectDisplayName } from '../../utils/entity-metadata.ts';
import { handoverFromSearchRow, type HandoverEntity } from '../../utils/explorer-handover.ts';
import {
  authorProminenceWeight,
  buildSearchSectionValues,
  filterRelevantSearchResults,
  getSearchSectionOrder,
  isOrganisationAuthorRecord,
  normalizeSearchText,
  resolvePreferredSearchSection,
} from '../../utils/search-relevance.ts';

import { openSearchScope, scopeAnswerPaints, searchPageIssue } from './search-page-run.ts';
import type { SearchRun } from './search-page-run.ts';
import { visibleSearchResults } from './search-visible-results.ts';
import { projectByline } from './project-byline.ts';
import './search-page.css';

const SEARCH_DEBOUNCE_MS = 320;
const SEARCH_MIN_LOADING_MS = 180;
// The page's deadlines, the services' own and the author enrichment included.
// The page waits for the slowest section it shows, so the sections a reader
// looks at less often get less.
const PAGE_SECTION_TIMEOUTS = { papers: 6000, authors: 5000, institutions: 4500, topics: 4500, journals: 4500, projects: 6000 };
// When OpenAlex searches come back at the latest, then why they stopped while
// OpenAlex itself still answers (PAP-88), in that order because the strip cuts
// its end on a narrow screen. The day's budget resets at 00:00 UTC; a new
// budget reading can reopen them sooner, so no countdown is given and Retry
// stays.
const OPENALEX_BUDGET_PAUSE_NOTE = "Searches resume by 00:00 UTC at the latest. PaperTok keeps the rest of the day's OpenAlex budget for opening papers and the feed.";

// What this page asks each source, where it differs from the palette's
// (entity-search-service.ts): its author rows carry the ORCID and prominence
// that OpenAlex's author entities have and work bylines do not (authors found
// with an institution come without the ORCID on both), and its topics fall
// back to the local taxonomy rather than fail.
function pageSearchSources(language: string): SearchProviders {
  return {
    // OpenAlex, arXiv and OpenReview, merged and ranked by title match
    // (paper-search-service.ts): OpenAlex alone could not answer "llama 2".
    // A person named with an institution ("Luis lopez USAL") leads with that
    // person's papers and profile (affiliated-author-search.ts).
    papers: (query, signal) => preferAffiliatedAuthorPapers(query, signal, () => searchPapersAcrossSources(query, { signal })),
    authors: (query, signal) => preferAffiliatedAuthors(query, signal, () => searchAuthors(query, { signal, throwOnError: true })
      .then(results => filterRelevantSearchResults(
        query,
        // OpenAlex answers an organisation name with institution-as-author
        // records: four of them are called "University of Salamanca". They
        // score 100 and took the top of this section from the people who
        // actually wrote something.
        results.filter(author => !isOrganisationAuthorRecord(author)),
        author => [author.display_name],
        // Several exact matches all score 100; prominence decides which of
        // them a reader was looking for.
        { getWeight: authorProminenceWeight },
      )))
      .then(results => Promise.all(
        results.map(author => enrichAuthorInstitutionLocalization(author, { timeoutMs: 1500 })),
      )),
    institutions: (query, signal) => searchInstitutions(query, { signal, throwOnError: true }),
    topics: (query, signal) => searchConcepts(query, { language, limit: 8, signal }),
    journals: (query, signal) => searchJournals(query, { signal, throwOnError: true }),
    projects: (query, signal) => searchProjects(query, 1, { signal, throwOnError: true })
      .then(result => filterRelevantSearchResults(
        query,
        result.projects || [],
        project => [project.acronym, project.title, project.funder],
      )),
  };
}

const WEB_SUGGESTIONS = [
  { label: 'Cosmology', query: 'Cosmology', section: 'topics', Icon: Lightbulb },
  { label: 'MIT', query: 'Massachusetts Institute of Technology', section: 'institutions', Icon: InstitutionIcon },
  { label: 'CRISPR Cas9', query: 'CRISPR Cas9', section: 'papers', Icon: FileText },
  { label: 'Horizon projects', query: 'Horizon', section: 'projects', Icon: Briefcase },
  { label: 'Geoffrey Hinton', query: 'Geoffrey Hinton', section: 'authors', Icon: Users },
  { label: 'Quantum computing', query: 'Quantum computing', section: 'topics', Icon: TrendUp },
] as const;

const SEARCH_FILTER_OPTIONS: ReadonlyArray<{ id: SearchScopeId; label: string; Icon: typeof MagnifyingGlass }> = [
  { id: 'all', label: 'All', Icon: MagnifyingGlass },
  { id: 'papers', label: 'Papers', Icon: FileText },
  { id: 'authors', label: 'Authors', Icon: Users },
  { id: 'topics', label: 'Topics', Icon: Lightbulb },
  { id: 'institutions', label: 'Institutions', Icon: InstitutionIcon },
  { id: 'journals', label: 'Journals', Icon: BookOpenText },
  { id: 'projects', label: 'Projects', Icon: Briefcase },
];

// The field already opens on a magnifier, so "everything" takes a funnel
// rather than looking like a second search button.
// The web has no journals section (`searchSections`).
const SCOPE_OPTIONS = SEARCH_FILTER_OPTIONS.filter(option => option.id !== 'journals').map(option => (
  option.id === 'all' ? { ...option, label: 'Everything', Icon: Funnel } : option
));

/**
 * What the query searches: a select at the end of the field on desktop. On a
 * phone the field keeps its width for the query, so the scope collapses to its
 * icon and opens a bottom drawer of thumb-sized rows.
 */
function SearchScope({ value, onChange }: { value: SearchScopeId; onChange: (id: SearchScopeId) => void }) {
  const isPhone = useIsPhone();
  const current = SCOPE_OPTIONS.find(option => option.id === value) ?? SCOPE_OPTIONS[0];
  if (isPhone) {
    return (
      <Drawer>
        <DrawerTrigger className="search-scope-icon-trigger" aria-label={`Search in: ${current.label}`}>
          <current.Icon size={18} aria-hidden="true" />
          <CaretDown size={12} aria-hidden="true" />
        </DrawerTrigger>
        <DrawerContent className="pc-share-sheet">
          <DrawerHandle />
          <DrawerTitle render={<h2 />} className="pc-share-sheet-title">{'Search in'}</DrawerTitle>
          <ul className="pc-share-list">
            {SCOPE_OPTIONS.map(({ id, label, Icon }) => (
              <li key={id}>
                <DrawerClose
                  className="pc-share-row search-scope-row"
                  aria-current={id === value ? 'true' : undefined}
                  onClick={() => onChange(id)}
                >
                  <Icon size={20} aria-hidden="true" />
                  {label}
                  {id === value && <Check size={18} aria-hidden="true" className="search-scope-row-check" />}
                </DrawerClose>
              </li>
            ))}
          </ul>
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <Select
      items={SCOPE_OPTIONS.map(({ id, label }) => ({ value: id, label }))}
      value={value}
      onValueChange={(next) => onChange(String(next) as SearchScopeId)}
    >
      <SelectTrigger size="sm" className="search-scope-trigger" aria-label={'Search in'}>
        <current.Icon size={15} aria-hidden="true" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end" alignItemWithTrigger={false}>
        {SCOPE_OPTIONS.map(({ id, label, Icon }) => (
          <SelectItem key={id} value={id}>
            <Icon size={15} aria-hidden="true" />
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const wait = (delayMs: number) => new Promise(resolve => setTimeout(resolve, delayMs));

function inResultsTransition(update: () => void) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof document.startViewTransition !== 'function') {
    update();
    return false;
  }
  const root = document.documentElement;
  root.classList.add('search-results-transition');
  const transition = document.startViewTransition(() => flushSync(update));
  const cleanup = () => root.classList.remove('search-results-transition');
  transition.finished.then(cleanup, cleanup);
  return true;
}

function SearchResultsPanel({ scope, children }: { scope: SearchScopeId | null; children: ReactNode }) {
  const className = 'search-results custom-scrollbar';
  return scope
    ? <TabsContent className={className} value={scope}>{children}</TabsContent>
    : <div className={className}>{children}</div>;
}

const pdfTarget = new DesktopOverlayTarget<{ paper: Paper; menu: ReaderMenu }>();

interface SearchPageProps {
  navigationType: NavigationType;
  onOpenPdf?: (paper: Paper, menu: ReaderMenu) => void;
  returnedPaper?: Paper;
  visits?: SessionCache<SearchSnapshot>;
  onSaveToList?: (paper: Paper) => void;
  searchSlot: HTMLElement | null;
}

export default function SearchPage(props: SearchPageProps) {
  const { navigationType } = props;
  const { key, search, state } = useLocation();
  const [visit, setVisit] = useState({ key, search, index: 0 });
  // Edits and returning to the field from the reader keep this search alive.
  // A new search from the palette and history traversal restore their own query and paper.
  if (isDesktop() && visit.key !== key) {
    const refocus = navigationType === 'PUSH' && state?.focusSearch && search === visit.search;
    const current = new URLSearchParams(search);
    const previous = new URLSearchParams(visit.search);
    const tabChange = !state?.paper && current.get('scope') !== previous.get('scope')
      && current.get('q') === previous.get('q');
    const keep = navigationType === 'REPLACE' || refocus || tabChange;
    setVisit({ key, search, index: keep ? visit.index : visit.index + 1 });
  }
  const uid = useAuth().user?.uid;
  // The router outlives the account tree, so a history entry records who
  // searched. Another account landing on it starts from its own landing.
  if (isDesktop() && state?.searchOwner && state.searchOwner !== uid) return <Navigate to="/search" replace />;
  const fromPalette = navigationType === 'PUSH' && Boolean(state?.paletteSearch) && Boolean(uid) && state.searchOwner === uid;
  return <SearchView key={visit.index} {...props} fromPalette={fromPalette} />;
}

function SearchView({ onSaveToList = () => {}, onOpenPdf, returnedPaper, searchSlot, visits, navigationType, fromPalette }: SearchPageProps & { fromPalette: boolean }) {
  const navigate = useNavigate();
  const menu = useDesktopMenu();
  const desktop = isDesktop();
  const uid = useAuth().user?.uid;
  const { language, locale } = useLanguage();
  const { trackEvent } = useAnalyticsConsent();
  const follows = useFollowing();
  const {
    likedPaperIds, savedPaperIds, readPaperIds, savedMarksPending,
    interactionIdFor, toggleLike, markNotInterested, markAsRead, unmarkAsRead, trackViewTime, trackSkip,
  } = useFeed();
  const handleSaveToList = useQuickSave(onSaveToList, 'search');
  
  // Seeded from the URL, so a search is a place you can be sent to. The
  // palette needs this for a paper with no identifier the paper page can
  // resolve: it has no public paper URL of its own, so the row hands the
  // reader to this page with the query intact rather than to a dead link, and
  // with the paper itself, which opens below.
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const leaving = useIsPageLeaving();
  const [query, setQuery] = useState(() => searchParams.get('q')?.trim() || '');
  const activeSearchFilter: SearchScopeId = searchSections().find(section => section === searchParams.get('scope')) ?? 'all';
  const visitKey = JSON.stringify([location.key, query.trim(), activeSearchFilter]);
  const [restored] = useState(() => visits?.get(visitKey));
  const restoredQuery = useRef(restored ? query : null);
  const settledSearchRef = useRef<{ term: string; snapshot: SearchSnapshot } | null>(restored ? { term: query.trim(), snapshot: restored } : null);
  const queryOwner = useRef(fromPalette && !restored ? uid : undefined);
  const [answer, setAnswer] = useState(restored ?? EMPTY_SEARCH);
  const [isSearching, setIsSearching] = useState(() => Boolean(query && !restored));
  const [hasSearched, setHasSearched] = useState(Boolean(restored));
  const [searchIntent, setSearchIntent] = useState<string | null>(null);
  const writeSearchUrl = (term: string, scope: SearchScopeId, replace = true) => {
    const next = new URLSearchParams({ ...(term && { q: term }), ...(scope !== 'all' && { scope }) });
    if (next.toString() === searchParams.toString()) return;
    // Editing a search from the reader updates this visit in place, keeping
    // its Back button and the entry that owns the parked paper.
    const state = desktop && location.state?.fromReader && location.state.focusSearch ? location.state : undefined;
    setSearchParams(next, { replace, state: desktop && term && uid ? { ...state, searchOwner: uid } : state });
  };
  const [searchIssue, setSearchIssue] = useState(() => restored ? searchPageIssue(restored.issues, getOpenAlexHealth(), Date.now()) : null);

  const { papers: paperResults, authors: authorResults, institutions: institutionResults, topics: conceptResults, journals: journalResults, projects: projectResults } = answer.results;

  useLayoutEffect(() => {
    if (hasSearched && !isSearching && (!answer.issues.length || Object.values(answer.results).some(rows => rows.length))) {
      visits?.set(visitKey, answer);
    }
  }, [answer, hasSearched, isSearching, visits, visitKey]);

  // The palette hands over a paper that has no public page of its own
  // (`searchPaperDestination`): it opens here, over the results it came from.
  const handedPaper = (location.state as { paper?: Paper } | null)?.paper;
  const [selectedPaper, setSelectedPaper] = useState<Paper | null>(() => returnedPaper ?? handedPaper ?? null);
  // A restored card opens after its retained reader closes; mounting its modal now would hide the reader.
  const [readerReturn, setReaderReturn] = useState({ paper: returnedPaper, deferred: Boolean(returnedPaper) });
  if (returnedPaper !== readerReturn.paper) {
    setReaderReturn({ paper: returnedPaper, deferred: Boolean(returnedPaper) && (readerReturn.deferred || !selectedPaper) });
    if (returnedPaper) setSelectedPaper(returnedPaper);
  }
  // Once only: left in the history entry, the paper would open again on every
  // return to this page, after the reader had closed it.
  useEffect(() => {
    if (!handedPaper) return;
    const searchOwner = (location.state as { searchOwner?: string } | null)?.searchOwner;
    void navigate({ search: location.search }, { replace: true, state: searchOwner ? { searchOwner } : null });
  }, [handedPaper, location.search, location.state, navigate]);
  const restorePdfCard = useCallback(({ paper }: { paper: Paper }) => setSelectedPaper(paper), []);
  const [pdfOpen, setPdfOpen, reopen] = useOverlayState(pdfTarget, restorePdfCard);
  const pdfPaper = pdfOpen?.paper ?? null;
  // Back closes this PDF viewer instead of leaving PaperTok: see use-overlay-history.ts.
  // Through the viewer's own close, the one the X uses — it owns `open` and
  // reports back only when its leave has played; `setPdfOpen(null)` is just
  // the fallback for the sub-frame gap before PDFViewer's own
  // `useImperativeHandle` has populated the ref — this import (above) is
  // plain, not lazy, so there is no chunk boundary to blame it on here.
  const pdfCloseRef = useRef<(() => void) | null>(null);
  const requestPdfClose = useCallback(() => {
    if (pdfCloseRef.current) pdfCloseRef.current();
    else setPdfOpen(null);
  }, [setPdfOpen]);
  useOverlayHistory(Boolean(pdfPaper), requestPdfClose, 'pdf', reopen);
  // The paper the reader came here for goes back where they chose it when it
  // closes. Left here they were shown a results list they never asked for:
  // they had picked the paper in the palette, over another page.
  const [arrivedFor] = useState<Paper | null>(() => handedPaper ?? null);
  // Once: two presses in one tick both see the paper still selected, and a
  // second step back would leave the page the reader came from.
  const wentBackRef = useRef(false);
  const closeSelectedPaper = useCallback(() => {
    if (selectedPaper && selectedPaper === arrivedFor && !wentBackRef.current) {
      wentBackRef.current = true;
      void navigate(-1);
    }
    // Cleared either way, so the overlay starts its leave at once.
    setSelectedPaper(null);
  }, [arrivedFor, navigate, selectedPaper]);

  // The paper the overlay is SHOWING, which outlives the one selected. Closing
  // sets `selectedPaper` to null to start the leave; if the card went with it,
  // the surface would spend its 200ms exit fading out over nothing. This is
  // dropped when the leave actually ends (`onExitComplete`).
  //
  // Adjusted during render rather than in an effect: a paper opened while
  // another is still leaving has to take over in the same commit, or the
  // window shows the wrong paper for a frame.
  const [shownPaper, setShownPaper] = useState<Paper | null>(null);
  if (selectedPaper && selectedPaper !== shownPaper) {
    setShownPaper(selectedPaper);
  }

  
  // The search of the current query. Aborting its controller is what ends it:
  // every path that starts another one, or clears the query, aborts it first.
  const requestRef = useRef<(SearchRun & { term: string }) | null>(null);
  const suggestedTermRef = useRef<string | null>(null);
  const getInteractionState = useCallback((paper: Paper) => interactionMarksOf(
    paper, { liked: likedPaperIds, saved: savedPaperIds, read: readPaperIds }, interactionIdFor,
  ), [interactionIdFor, likedPaperIds, readPaperIds, savedPaperIds]);
  const clearResults = useCallback(() => {
    setAnswer(EMPTY_SEARCH);
  }, []);

  const pageSources = useMemo(() => pageSearchSources(language), [language]);

  // Paints an answer: every section in one commit. Painting used to happen one
  // straggler at a time, which is what assembled the page on screen over
  // several seconds. A section the search was not asked for is empty, and the
  // notice names only sections that were asked and failed.
  const commit = useCallback((snapshot: SearchSnapshot) => {
    // Read before the paint, as the wait it names counts from the failure.
    const issue = searchPageIssue(snapshot.issues, getOpenAlexHealth(), Date.now());
    setAnswer(snapshot);
    setSearchIssue(issue);
    setIsSearching(false);
  }, []);

  const performSearch = useCallback(async (searchTerm: string, scope: SearchScopeId, previous?: SearchSnapshot) => {
    const searchStartedAt = Date.now();
    requestRef.current?.controller.abort();
    const controller = new AbortController();
    const run: SearchRun & { term: string } = {
      controller,
      scope,
      term: searchTerm,
      // The page paints once, below, so the running snapshot goes unread.
      search: searchEntities(searchTerm, {
        previous, signal: controller.signal, sources: pageSources, timeouts: PAGE_SECTION_TIMEOUTS, onUpdate: () => {},
      }),
    };
    requestRef.current = run;
    if (previous && run.search.settled(scope)) return;

    setIsSearching(!previous);
    setHasSearched(true);
    if (!previous) setSearchIssue(null);

    // One settle, for what the scope shows. Every source is bounded by its own
    // deadline, so this waits at most as long as the slowest and then commits
    // the whole page at once. The floor keeps an instant answer from flashing
    // a skeleton.
    const snapshot = await run.search.ask(scope);
    const remainingMinimumDelay = Math.max(
      0,
      SEARCH_MIN_LOADING_MS - (Date.now() - searchStartedAt),
    );
    if (!isDesktop() && remainingMinimumDelay > 0) await wait(remainingMinimumDelay);
    if (run.controller.signal.aborted) return;
    // Unless the reader has opened another scope meanwhile: its own answer
    // paints then (handleSearchFilterChange). This one, with that scope's
    // sections still pending, would paint and announce an empty page under it.
    if (scopeAnswerPaints(run, scope)) {
      const transition = suggestedTermRef.current === searchTerm;
      suggestedTermRef.current = null;
      settledSearchRef.current = { term: searchTerm, snapshot };
      if (!isDesktop() && transition) inResultsTransition(() => commit(snapshot));
      else commit(snapshot);
    }
    if (previous) return;
    const resultCount = Object.values(snapshot.results).reduce((total, list) => total + list.length, 0);

    // After the commit, never before: with the whole page behind the pending
    // gate, anything that throws on the way to `setIsSearching(false)` no
    // longer leaves a stale spinner — it leaves a blank page.
    void trackEvent('search_performed', {
      search_type: scope,
      result_count: resultCount,
      has_results: resultCount > 0,
    });
  }, [commit, pageSources, trackEvent]);

  // A page can leave and return within the slide without remounting. Only
  // defer the edit whose timer fired offscreen. A settled search stays put.
  const present = useActivePage();
  const deferredTerm = useRef<string | null>(null);
  const applyQuery = useEffectEvent((term: string, previous?: SearchSnapshot) => {
    if (desktop && (!present || leaving())) {
      deferredTerm.current = term;
      return;
    }
    deferredTerm.current = null;
    // Use the scope as it stands when the debounce fires.
    if (term) void performSearch(term, activeSearchFilter, previous);
    else {
      settledSearchRef.current = null;
      clearResults();
      setIsSearching(false);
      setHasSearched(false);
      setSearchIssue(null);
    }
    if (!previous) writeSearchUrl(term, activeSearchFilter);
  });

  useEffect(() => {
    const term = query.trim();
    requestRef.current?.controller.abort();
    const previous = term
      ? (settledSearchRef.current?.term === term
        ? settledSearchRef.current.snapshot
        : restoredQuery.current === query ? restored : undefined)
      : undefined;
    if (previous) applyQuery(term, previous);
    const immediate = !term || (desktop && suggestedTermRef.current === term);
    const timer = previous ? undefined : window.setTimeout(
      () => applyQuery(term), immediate ? 0 : SEARCH_DEBOUNCE_MS,
    );
    return () => {
      window.clearTimeout(timer);
      deferredTerm.current = null;
      requestRef.current?.controller.abort();
    };
  }, [desktop, query, restored]);

  useEffect(() => {
    if (present && deferredTerm.current !== null) applyQuery(deferredTerm.current);
  }, [present]);

  const handleToggleFollow = (e: MouseEvent, entity: FollowInput, current = follows) => {
    e.stopPropagation();
    return toggleFollowWithNotice(current, entity);
  };

  const followActions = (entity: FollowInput, name = entity.displayName) => ({
    actions: <FollowToggle showLabel={desktop} pressed={follows.isFollowing(entity)} pending={follows.isFollowPending(entity)}
      onClick={event => { void handleToggleFollow(event, entity); }} followLabel="Follow" followingLabel="Following" />,
    menuItems: (trigger: HTMLElement) => (
      <>
        {name && <ContextMenuCopy value={name}>Copy name</ContextMenuCopy>}
        <FollowMenuItem entity={entity} onClick={(event, current) => { if (trigger.isConnected) void handleToggleFollow(event, entity, current); }} />
      </>
    ),
  });

  const orcidMatch = query.match(/\b(\d{4}-\d{4}-\d{4}-\d{3}[\dX])\b/i);
  const cleanOrcid = orcidMatch ? orcidMatch[1].toUpperCase() : null;

  const counts = {
    papers: paperResults.length,
    authors: authorResults.length,
    institutions: institutionResults.length,
    topics: conceptResults.length,
    journals: journalResults.length,
    projects: projectResults.length,
    cleanOrcid,
  };
  const { hasResults, hasVisibleResults, visibleResultCount } = visibleSearchResults({ ...counts, scope: activeSearchFilter });
  const total = visibleSearchResults({ ...counts, scope: 'all' }).visibleResultCount;
  const tabCount = (scope: SearchScopeId) => {
    if (answer === EMPTY_SEARCH) return null;
    if (scope === 'all') return answer.pending.length ? null : total;
    if (answer.pending.includes(scope)) return null;
    const count = visibleSearchResults({ ...counts, scope }).visibleResultCount;
    return !count && answer.issues.some(issue => issue.section === scope) ? null : count;
  };
  const activeFilterOption = SEARCH_FILTER_OPTIONS.find(option => option.id === activeSearchFilter)
    || SEARCH_FILTER_OPTIONS[0];

  useEffect(() => {
    if (desktop && uid && uid === queryOwner.current && !isSearching && hasVisibleResults) {
      updateRecentSearches(uid, query);
      queryOwner.current = undefined;
    }
  }, [desktop, hasVisibleResults, isSearching, query, uid]);

  const searchPending = Boolean(query.trim()) && isSearching;

  // The exact copy the visible empty state renders below, shared with the
  // hidden live region so the two can never say different things.
  const emptyResultsMessage = hasResults && activeSearchFilter !== 'all'
    ? (`No ${activeFilterOption.label.toLowerCase()} found for "${query}"`)
    : (`No results found for "${query}"`);

  /**
   * The settled outcome of a search: how many results this filter is
   * showing, or that it found none. Derived fresh on every render — not
   * stored in state — so it reads '' for the entire time a search is
   * pending (`searchPending`) and only becomes real text once one lands.
   *
   * That '' in between is what lets two searches that land on the exact same
   * count still both be heard. It only works because `searchPending` flips
   * true and back to false around real network I/O (`performSearch`'s
   * `await run.search.ask(scope)`): that is a genuine elapsed period, so React
   * commits (and paints) the '' on its own before the eventual count ever
   * gets computed, rather than the two collapsing into one batched update.
   * Clearing and setting in the very same tick would not be enough on its
   * own — confirmed the hard way elsewhere in this delivery, in
   * edit-interests-modal.tsx.
   *
   * Switching filter tabs never forces a re-announcement (that would be the
   * chattiness this whole region exists to avoid), but the count alone can
   * coincidentally repeat across tabs -- 12 papers, then 12 institutions --
   * which would otherwise read as the tab switch having done nothing. The
   * active filter's own name is folded into the non-empty text for exactly
   * that reason: the string itself changes on every tab switch, with no
   * extra firing and no special-casing of "did the count change".
   */
  const resultAnnouncement = (!query.trim() || !hasSearched || searchPending)
    ? ''
    : outageAffectsFilter(searchIssue, activeSearchFilter)
      ? ''
      : visibleResultCount > 0
        ? (`${visibleResultCount} ${visibleResultCount === 1 ? 'result' : 'results'} found${activeSearchFilter !== 'all' ? ` in ${activeFilterOption.label}` : ''} for "${query}"`)
        : emptyResultsMessage;

  // Memoised so the order is recomputed only when the results themselves
  // change, not on every render. With the whole page landing in one commit,
  // that means once per search — the ordering churn that used to run 6-10 times
  // while stragglers trickled in is gone with the staggered reveal.
  // The values each section votes with come from `buildSearchSectionValues`,
  // which the palette calls too. They had drifted apart — the palette left out
  // aliases and acronyms, so it alone could not answer "USAL" or "MIT".
  const preferredSection = useMemo(() => resolvePreferredSearchSection({
    query,
    hint: searchIntent,
    sectionValues: buildSearchSectionValues({
      papers: paperResults,
      topics: conceptResults,
      journals: journalResults,
      authors: authorResults,
      institutions: institutionResults,
      projects: projectResults,
    }),
  }), [
    query, searchIntent, paperResults,
    conceptResults, authorResults, institutionResults, journalResults, projectResults,
  ]);

  // The notice outlives the search that raised it, so the countdown has to keep
  // running: `retryAtMs` is an instant, and this ticks it. Coarsely while the
  // wait is long — one repaint a second for eight hours would be 28 800 renders
  // that change nothing — and once a second in the last stretch.
  const [outageNow, setOutageNow] = useState(() => Date.now());
  const outageRetryAt = searchIssue?.retryAtMs || null;
  // `outageNow` used to sit in this effect's own dependency array, so every
  // tick's `setOutageNow` tore the interval down and rebuilt it — a fresh
  // `setInterval` every second, and one that kept firing in a background tab.
  // A self-rescheduling `setTimeout` reads the current time itself on every
  // tick instead of closing over a value that only changes when this effect
  // re-runs, so the cadence can still adapt (30s while far out, 1s in the
  // final stretch) without `outageNow` needing to be a dependency at all.
  // Hidden tabs pause it entirely — `visibilitychange` clears the pending
  // timer — and `resume()` recomputes from `Date.now()` on return, so the
  // countdown catches up instead of resuming from a stale value.
  useEffect(() => {
    if (!outageRetryAt) return undefined;
    let timer: number | null = null;

    const clearPending = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const tick = () => {
      const now = Date.now();
      setOutageNow(now);
      const remaining = outageRetryAt - now;
      if (remaining <= 0) return;
      timer = setTimeout(tick, remaining > 90_000 ? 30_000 : 1_000);
    };

    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      clearPending();
      tick();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') clearPending();
      else resume();
    };

    resume();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      clearPending();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [outageRetryAt]);
  const openAlexRetryLabel = outageRetryAt
    ? formatRetryDelay(outageRetryAt - outageNow)
    : null;

  // The notice names whoever went down.
  const outageSourceNames = joinNames(
    (searchIssue?.sources || []).map(source => SOURCE_LABELS[source]),
  );
  const outageShown = Boolean(searchIssue) && !searchPending && outageAffectsFilter(searchIssue, activeSearchFilter);
  // With nothing to show, the outage is the whole page: Petri says it in the
  // panel. With some results, it is a strip over them.
  const outageEmptied = outageShown && !hasVisibleResults;
  // No retry while OpenAlex is throttling us with a known wait: the client
  // short-circuits without touching the network, so it could only fail again.
  const canRetryOutage = !(searchIssue?.rateLimited && openAlexRetryLabel);
  // One notice, always naming the provider that actually went down. The page
  // never claims "the search is unavailable": it knows it is running.
  // Which scopes the strip's results are missing, in the words the scope
  // picker uses, so a partial page says what it lacks.
  const outageSections = joinNames(
    (searchIssue?.sections || []).map(section => SEARCH_FILTER_OPTIONS.find(option => option.id === section)?.label.toLowerCase() ?? null),
  );
  const outageDetail = [
    outageSections && `${outageSections.charAt(0).toUpperCase()}${outageSections.slice(1)} may be incomplete.`,
    searchIssue?.rateLimited && openAlexRetryLabel && `Back in about ${openAlexRetryLabel}.`,
    searchIssue?.budgetPaused && OPENALEX_BUDGET_PAUSE_NOTE,
  ].filter(Boolean).join(' ');
  const outageTitle = searchIssue?.rateLimited
    ? 'OpenAlex is temporarily unavailable'
    : searchIssue?.budgetPaused
      // Short enough for the one-line strip on a 320 px screen.
      ? 'OpenAlex searches paused'
      : `${outageSourceNames} did not respond`;
  const landing = !query.trim() && !isSearching;
  // In the desktop app the skeleton hands over to the answer it stood for. Results that
  // were never waited for (Back, or a tab already answered) are simply there, and
  // a page out of sight forgets its arrival, or coming back would play it again.
  const [handover, setHandover] = useState<{ pending: boolean; scope: SearchScopeId; phase: 'dissolving' | 'done' | null }>(
    { pending: searchPending, scope: activeSearchFilter, phase: null },
  );
  if (desktop && (handover.pending !== searchPending || handover.scope !== activeSearchFilter || (handover.phase && !present))) {
    setHandover({
      pending: searchPending,
      scope: activeSearchFilter,
      phase: present && handover.pending && !searchPending && !landing ? 'dissolving' : null,
    });
  }
  const searchInputRef = useRef<HTMLInputElement>(null);
  const paperFocus = useRef<'result' | 'query' | 'unchanged'>('result');
  // An edit keeps the field or tab in charge of focus. A search command
  // requests the field. Neither is the Back action of a paper opened by the palette.
  const showResults = (focus: 'query' | 'unchanged') => {
    if (selectedPaper) {
      paperFocus.current = focus;
      setSelectedPaper(null);
    } else if (focus === 'query') searchInputRef.current?.focus({ preventScroll: true });
  };

  const openEntity = (type: 'author' | 'institution' | 'topic', row: HandoverEntity) => {
    const id = String(row.id).split('/').pop()!;
    void navigate(`/explorer/${type}/${encodeURIComponent(id)}`, {
      state: desktop ? { entityType: type, entity: handoverFromSearchRow(type, row) } : null,
    });
  };

  const updateQuery = (nextQuery: string, intent: string | null = null, filter: SearchScopeId = activeSearchFilter) => {
    if (desktop) showResults('unchanged');
    queryOwner.current = uid;
    restoredQuery.current = null;
    settledSearchRef.current = null;
    if (!intent) suggestedTermRef.current = null;
    requestRef.current?.controller.abort();
    clearResults();
    setQuery(nextQuery);
    setSearchIntent(intent);
    if (filter !== activeSearchFilter) writeSearchUrl(searchParams.get('q') ?? '', filter);
    setSearchIssue(null);
    setHasSearched(false);
    setIsSearching(Boolean(nextQuery.trim()));
  };

  const handleSuggestedSearch = (suggestion: { query: string; section: SearchScopeId }) => {
    const animated = inResultsTransition(() => updateQuery(suggestion.query, suggestion.section, suggestion.section));
    suggestedTermRef.current = animated ? suggestion.query.trim() : null;
  };

  const handleSearchFilterChange = (filterId: SearchScopeId) => {
    if (desktop) showResults('unchanged');
    else setSearchIntent(filterId === 'all' ? null : filterId);
    writeSearchUrl(query.trim(), filterId, !desktop);
  };

  // History traversal and tab activation share the same in-flight search.
  useLayoutEffect(() => {
    const run = requestRef.current;
    if (run && run.scope !== activeSearchFilter) {
      // Leaving a tab that was still loading does not make this one waited for.
      if (run.search.settled(activeSearchFilter)) setHandover({ pending: false, scope: activeSearchFilter, phase: null });
      openSearchScope(run, activeSearchFilter, snapshot => {
        settledSearchRef.current = { term: run.term, snapshot };
        commit(snapshot);
      }, () => setIsSearching(true));
    }
  }, [activeSearchFilter, commit]);

  const clearSearch = () => {
    updateQuery('', null, 'all');
  };
  // A reader or Similar can leave the destination inert until its route commits.
  const focusedVisit = useRef<string | null>(null);
  const focusOnArrival = useEffectEvent(() => {
    // Taking the title bar away for the reader, or giving it back, moves
    // the field. Neither is another request to dismiss the selected paper.
    if (focusedVisit.current === location.key || leaving()) return;
    focusedVisit.current = location.key;
    if (!returnedPaper) showResults('query');
  });
  useEffect(() => {
    // The title bar mounts its portal after the reader gives up the slot.
    // Focusing the temporary inline input loses focus when it is replaced.
    if (!desktop || !location.state?.focusSearch || navigationType === 'REPLACE' || (location.state.fromReader && !searchSlot)) return;
    const frame = requestAnimationFrame(() => focusOnArrival());
    return () => cancelAnimationFrame(frame);
  }, [desktop, location.key, location.state, searchSlot, navigationType]);

  const focusField = useEffectEvent((event: KeyboardEvent) => {
    if (leaving()) return;
    const field = searchInputRef.current;
    const target = searchShortcutTarget(event, document, desktop, true);
    if (!field?.isConnected || !target || target === 'palette') return;
    event.preventDefault();
    if (target === 'page') showResults('query');
    else field.focus();
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => focusField(event);
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, []);
  const retrySearch = () => {
    settledSearchRef.current = null;
    void performSearch(query.trim(), activeSearchFilter);
    searchInputRef.current?.focus();
  };

  const field = (
    <div className={`search-input-wrapper ${searchPending ? 'is-searching' : ''}`}>
      <MagnifyingGlass className="search-icon" size={15} />
      <Input
        type="search"
        className="search-input"
        placeholder={'Search PaperTok...'}
        aria-label={'Search PaperTok'}
        ref={searchInputRef}
        value={query}
        onChange={(event) => updateQuery(event.target.value)}
        onKeyDown={(event) => {
          // Taken, so the same Escape does not also put away an error toast.
          if (event.key === 'Escape' && query) {
            event.preventDefault();
            clearSearch();
          }
        }}
        autoComplete="off"
        autoFocus={!desktop || !selectedPaper}
      />
      {/* Mounted with the field, so the wait is spoken; the results
          region shows it, so the field draws nothing for it. */}
      <span className="visually-hidden" role="status">{searchPending ? 'Searching' : ''}</span>
      {query && (
        <button
          type="button"
          className="search-clear-btn"
          onClick={() => { clearSearch(); searchInputRef.current?.focus(); }}
          aria-label={'Clear search'}
          title={'Clear search'}
        >
          <X size={16} aria-hidden="true" />
        </button>
      )}
      {!desktop && <>
        <span className="search-scope-rule" aria-hidden="true" />
        <SearchScope value={activeSearchFilter} onChange={handleSearchFilterChange} />
      </>}
    </div>
  );
  const suggestions = (
    <div className="search-suggestions">
      <div className="search-suggestions-grid" role="group" aria-label={'Suggested searches'}>
        {WEB_SUGGESTIONS.map(item => (
          <button
            type="button"
            key={item.label}
            {...menu('Search actions', trigger => <QueryMenuItems query={item.query} search={() => { if (trigger.isConnected) trigger.click(); }} />)}
            onClick={() => handleSuggestedSearch(item)}
            className="search-suggestion-chip"
          >
            <item.Icon size={14} />
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  );

  const renderSections = () => {
    const sections: Record<SearchSection, { title: string; rows: ReactNode[] }> = {
      institutions: { title: 'Universities and institutions', rows: institutionResults.map((inst) => (
        <ListRow
          key={inst.id}
          visual={desktop && <span className="search-visual" aria-hidden><ProfileMark type="institution" entity={inst} size={36} iconSize={19} /></span>}
          title={getLocalizedInstitutionName(inst)}
          onOpen={() => openEntity('institution', inst)}
          {...followActions({
            type: 'institution',
            id: inst.id,
            displayName: inst.display_name,
            source: inst._metadataSource || 'ror',
            externalIds: { ror: inst.ror || inst.id },
            metadata: { localizedNames: inst.localized_names },
          }, getLocalizedInstitutionName(inst))}
        >
          <p className="list-row-byline">{inst.country_code || 'Unknown country'}</p>
        </ListRow>
      )) },
      projects: { title: 'Research projects', rows: projectResults.map((project) => (
        <ListRow
          key={project.id}
          visual={desktop && <span className="search-visual" aria-hidden><Briefcase size={19} /></span>}
          title={getProjectDisplayName(project)}
          onOpen={() => { void navigate(`/explorer/project/${encodeURIComponent(project.id!)}?name=${encodeURIComponent(getProjectDisplayName(project))}&funder=${encodeURIComponent(project.funder)}`); }}
          {...followActions({ type: 'project', id: project.id, displayName: getProjectDisplayName(project), source: 'openaire', metadata: { funder: project.funder } })}
        >
          {(project.funder || project.budget !== undefined) && (
            <p className="list-row-byline">
              {desktop && project.funder ? project.funder : projectByline(project.funder, project.budget, project.currency, locale)}
            </p>
          )}
        </ListRow>
      )) },
      journals: { title: 'Journals', rows: journalResults.map((journal) => (
        <ListRow
          key={journal.id}
          visual={<span className="search-visual" aria-hidden><ProfileMark type="journal" id={journal.id} size={36} iconSize={19} /></span>}
          title={journal.display_name}
          onOpen={() => { void navigate(`/explorer/source/${journal.id.split('/').pop()}`); }}
          {...followActions({ type: 'journal', id: journal.id, displayName: journal.display_name, source: 'openalex' })}
        >
          {journal.publisher && <p className="list-row-byline">{journal.publisher}</p>}
        </ListRow>
      )) },
      topics: { title: 'Topics and areas', rows: conceptResults.map((concept) => (
        <ListRow
          key={concept.id}
          visual={desktop && <span className="search-visual" aria-hidden><Lightbulb size={19} /></span>}
          title={concept.display_name}
          onOpen={() => openEntity('topic', concept)}
          {...followActions({
            type: 'topic',
            id: concept.id,
            displayName: concept.display_name,
            source: concept._localTopic ? 'papertok' : 'openalex',
            metadata: {
              categoryIds: concept.categoryIds,
              // Persisted on the follow; the key predates the
              // English-only interface and stays for the readers.
              labelEn: concept.label,
            },
          })}
        >
          {(concept._localTopic ? concept.parent_display_name : concept.field_display_name) && (
            <p className="list-row-byline">{concept._localTopic ? concept.parent_display_name : concept.field_display_name}</p>
          )}
        </ListRow>
      )) },
      authors: { title: 'Authors', rows: authorResults.map((author) => (
        <ListRow
          key={author.id}
          visual={desktop && <AuthorPortrait author={author} />}
          title={author.display_name}
          onOpen={() => openEntity('author', author)}
          {...followActions({ type: 'author', id: author.id, displayName: author.display_name, source: 'openalex', externalIds: { orcid: author.orcid } })}
        >
          <p className="list-row-byline">
            {getLocalizedInstitutionName(author.institutionData || { display_name: author.institution }) || ('Unknown institution')}
          </p>
        </ListRow>
      )) },
      papers: { title: 'Publications', rows: paperResults.map((paper) => {
        const citations = desktop && hasKnownPaperCitationCount(paper) ? getPaperCitationCount(paper) : null;
        return (
          <PaperListRow key={paper.id} paper={paper} showField={!desktop}
            aside={citations === null ? undefined : `${citations.toLocaleString(locale)} ${citations === 1 ? 'citation' : 'citations'}`}
            onOpen={() => {
              // A result can open before the search command's focus frame runs.
              focusedVisit.current = location.key;
              setSelectedPaper(paper);
            }}
            onOrganize={() => onSaveToList(paper)}>
            {(paper.authors?.length ?? 0) > 0 && <ListRowAuthors byline={desktop} paper={paper} />}
          </PaperListRow>
        );
      }) },
    };
    const direct = cleanOrcid && (activeSearchFilter === 'all' || activeSearchFilter === 'authors') && (
      <div className="search-section">
        <h3 className="search-section-title">{'Direct ORCID search'}</h3>
        <ListRow
          meta={desktop ? [cleanOrcid] : ['ORCID', cleanOrcid]}
          title={'View ORCID profile'}
          menuItems={() => <ContextMenuCopy value={cleanOrcid}>Copy ORCID iD</ContextMenuCopy>}
          onOpen={() => { void navigate(`/explorer/author/https%3A%2F%2Forcid.org%2F${cleanOrcid}`); }}
        >
          <p className="list-row-byline">{'Explore the author and their work through a verified unique identifier'}</p>
        </ListRow>
      </div>
    );
    const keys = searchSections()
      .filter(id => activeSearchFilter === 'all' || id === activeSearchFilter)
      .sort((a, b) => getSearchSectionOrder(a, preferredSection) - getSearchSectionOrder(b, preferredSection));
    const group = (id: SearchSection, title: string, rows: ReactNode[]) => rows.length > 0 && (
      <div key={title} className="search-section" data-section={id}>
        <h3 className="search-section-title">{title}</h3>
        {rows}
      </div>
    );
    const section = (id: SearchSection) => group(id, sections[id].title, sections[id].rows);
    if (!desktop) return <>{direct}{keys.map(section)}</>;

    const normalized = normalizeSearchText(query);
    const preferred = keys.find(id => id === preferredSection && id !== 'papers');
    let best;
    if (preferred && normalized) {
      const index = preferred === 'authors'
        ? authorResults.findIndex(author => normalizeSearchText(author.display_name) === normalized)
        : answer.results[preferred].findIndex(row =>
          buildSearchSectionValues({ [preferred]: [row] })[preferred].some(value => normalizeSearchText(value) === normalized));
      if (index >= 0) best = group(preferred, 'Best match', sections[preferred].rows.splice(index, 1));
    }
    if (activeSearchFilter !== 'all') return <>{direct}{best}{keys.map(section)}</>;
    const papers = section('papers');
    const entities = keys.filter(id => id !== 'papers' && sections[id].rows.length);
    return <>
      {(best || papers) && <div className="search-column">{best}{papers}</div>}
      {(direct || entities.length > 0) && <div className="search-column">{direct}{entities.map(section)}</div>}
    </>;
  };

  const content = (
    <>
      <h1 className="visually-hidden">{'Search PaperTok'}</h1>
      {searchSlot && (!desktop || present) && createPortal(field, searchSlot)}
      {desktop && (
        <div className="search-head" data-landing={landing || undefined}>
          {!searchSlot && field}
          {landing ? (
            <SearchLanding key={uid} uid={uid} focusField={() => searchInputRef.current?.focus()}
              run={(term, scope = 'all') => {
                updateQuery(term, null, scope);
                suggestedTermRef.current = term;
                searchInputRef.current?.focus({ preventScroll: true });
              }} />
          ) : (
            <>
              <div className="search-summary">
                <h2 dir="auto">{query.trim()}</h2>
                {answer !== EMPTY_SEARCH && <span>{total} {total === 1 ? 'result' : 'results'}</span>}
              </div>
              <div className="search-tabs">
                <TabsList variant="pill" aria-label="Search results">
                  {SEARCH_FILTER_OPTIONS.map(({ id, label }) => {
                    const count = tabCount(id);
                    return <TabsTrigger key={id} value={id} disabled={id !== 'all' && count === 0}>
                      {label} <span>{count ?? '—'}</span>
                    </TabsTrigger>;
                  })}
                </TabsList>
              </div>
            </>
          )}
        </div>
      )}

      {/* Shown on the scopes the outage is actually true for. Switching to
          Papers during an OpenAlex outage keeps it — that IS the scope it
          describes. Clearing the notice on every filter change traded one
          lie for another. */}
      {outageShown && !outageEmptied && (
        <div className="search-service-state" role="status">
          <WarningCircle size={20} aria-hidden="true" />
          <p className="search-service-copy">
            <strong>{outageTitle}</strong>
            {outageDetail && <span>{outageDetail}</span>}
          </p>
          {canRetryOutage && (
            <button
              type="button"
              className="search-retry-btn"
              onClick={retrySearch}
              aria-label={'Retry search'}
              title={'Retry search'}
            >
              <ArrowClockwise size={17} />
            </button>
          )}
        </div>
      )}

      <p className="visually-hidden" role="status" aria-live="polite">{resultAnnouncement}</p>
      {(!desktop || !landing) && <SearchResultsPanel scope={desktop ? activeSearchFilter : null}>
        <div
          className="search-results-list"
          aria-busy={searchPending}
        >
            {!desktop && landing && (
              <div className="search-initial-state">
                <div className="search-initial-hero">
                  <Petri pose="compass" className="search-initial-petri" />
                  <h2>{'Explore knowledge'}</h2>
                </div>
                {suggestions}
              </div>
            )}

            {outageEmptied && (
              <EmptyState
                role="status"
                className="search-outage-state"
                art={<Petri pose="upset" className="search-outage-petri" />}
                title={outageTitle}
                actions={canRetryOutage && (
                  <Button variant="outline" onClick={retrySearch}>
                    <ArrowClockwise size={16} aria-hidden="true" />
                    {'Try again'}
                  </Button>
                )}
              >
                {[
                  activeSearchFilter === 'all'
                    ? 'No other source found anything for this search.'
                    : searchIssue?.budgetPaused && SECTION_SOURCES[activeSearchFilter] === 'openalex'
                      ? `${activeFilterOption.label} come from OpenAlex, so none can be shown while its searches are paused.`
                      : `${activeFilterOption.label} come from ${outageSourceNames}, so none can be shown until it answers.`,
                  searchIssue?.rateLimited && openAlexRetryLabel
                    ? `It should be back in about ${openAlexRetryLabel}.`
                    : searchIssue?.budgetPaused
                      ? OPENALEX_BUDGET_PAUSE_NOTE
                      : 'It usually comes back in a moment.',
                ].join(' ')}
              </EmptyState>
            )}

            {desktop && (searchPending || handover.phase === 'dissolving') && (
              <SearchSkeleton scope={activeSearchFilter}
                onGone={searchPending ? undefined : () => setHandover(current => ({ ...current, phase: 'done' }))} />
            )}
            {!desktop && searchPending && (
              // Decorative: the input's own status region above already
              // announces "Searching" for assistive technology, so this
              // skeleton does not need to repeat it as a second live region.
              <div className="search-loading-state" aria-hidden="true">
                {/* The finished row's silhouette (ListRow): meta, title, byline. */}
                {[0, 1, 2, 3].map(index => (
                  <div className="list-row search-loading-row" key={index}>
                    <span className="list-row-content search-loading-copy">
                      <span className="search-loading-line search-loading-line--meta" />
                      <span className="search-loading-line search-loading-line--title" />
                      <span className="search-loading-line search-loading-line--detail" />
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* "Nothing was found" is only sayable when the sources this view
                depends on actually answered. Under an outage that covers them,
                the page cannot know, and the notice above says so instead —
                but an outage elsewhere no longer blanks the panel, which is
                what the old blanket `!searchIssue` guard did. */}
            {!hasVisibleResults && query && hasSearched && !searchPending
              && !outageAffectsFilter(searchIssue, activeSearchFilter) && (
              desktop ? <EmptyState className="search-empty" icon as="h3" art={<MagnifyingGlass size={26} />}
                title={emptyResultsMessage} actions={<Button variant="outline" size="sm"
                  onClick={() => { clearSearch(); searchInputRef.current?.focus(); }}>Clear search</Button>}>
                {hasResults && activeSearchFilter !== 'all'
                  ? 'Try another filter or search term.'
                  : 'Try a different search term.'}
              </EmptyState> : <div className="search-empty">
                <MagnifyingGlass size={40} className="search-empty-icon" />
                <p>{emptyResultsMessage}</p>
                <span>{hasResults && activeSearchFilter !== 'all'
                  ? ('Try another filter or search term')
                  : ('Try a different search term')}</span>
              </div>
            )}

            {hasVisibleResults && !searchPending && (
              <div className="search-filtered-results" data-arriving={handover.phase ? '' : undefined}>
                {renderSections()}
              </div>
            )}
        </div>
      </SearchResultsPanel>}

      {/* Paper Card Overlay */}
      <PaperOverlay
        open={Boolean(selectedPaper) && !readerReturn.deferred}
        arriving={Boolean(shownPaper) && shownPaper === arrivedFor}
        onClose={closeSelectedPaper}
        onExitComplete={() => setShownPaper(null)}
        finalFocus={() => {
          const target = paperFocus.current;
          paperFocus.current = 'result';
          return target === 'query' ? searchInputRef.current ?? true : target === 'result';
        }}
        label={'Paper details'}
      >
        {shownPaper && (
          <PaperCard
            paper={shownPaper}
            {...getInteractionState(shownPaper)}
            marksUnknown={savedMarksPending}
            onLike={toggleLike}
            onNotInterested={(paper) => { void markNotInterested(paper); closeSelectedPaper(); }}
            onMarkAsRead={markAsRead}
            onUnmarkAsRead={unmarkAsRead}
            onOpenPdf={(paper, _surface, menu) => {
              if (isDesktop() && onOpenPdf) onOpenPdf(paper, menu);
              else setPdfOpen({ paper, menu });
            }}
            onSaveToList={handleSaveToList}
            onPickList={onSaveToList}
            getInteractionState={getInteractionState}
            trackViewTime={trackViewTime}
            trackSkip={trackSkip}
            analyticsSurface="search"
          />
        )}
      </PaperOverlay>

      {/* PDF Viewer */}
      {pdfOpen && (
        <PDFViewer paper={pdfOpen.paper} menu={pdfOpen.menu} closeRef={pdfCloseRef} onClose={() => setPdfOpen(null)} />
      )}
    </>
  );
  return desktop ? (
    <Tabs render={<main />} className="search-page-container" value={activeSearchFilter}
      onValueChange={value => {
        const option = SEARCH_FILTER_OPTIONS.find(item => item.id === value);
        if (option) handleSearchFilterChange(option.id);
      }}>
      {content}
    </Tabs>
  ) : <main className="search-page-container">{content}</main>;

}
