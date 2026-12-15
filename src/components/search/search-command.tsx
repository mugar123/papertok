import type { ComponentProps, MouseEvent } from 'react';
import type { FollowInput } from '../../utils/following.ts';

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  ClockCounterClockwise,
  X,
  Briefcase,
  Buildings,
  Check,
  CircleNotch,
  FileText,
  Lightbulb,
  Plus,
  Users,
  WarningCircle,
} from '@phosphor-icons/react';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '../ui/command.tsx';
import { DialogClose } from '../ui/dialog.tsx';
import { Button } from '../ui/button.tsx';
import { useEntitySearch } from '../../hooks/use-entity-search.ts';
import { arxivSearchMiss, doiSearchMiss } from '../../services/paper-search-service.ts';
import { useFeed } from '../../context/feed-context.tsx';
import { useFollowing } from '../../context/following-context.tsx';
import type { FollowRefusal, RefusalLine } from '../following/follow-refused-toast.ts';
import { refusalShownTo, sayFollowRefused, toggleFollowOrRefusal } from '../following/follow-refused-toast.ts';
import { actionStart } from '../ui/toast.ts';
import { searchPaperDestination } from '../../utils/search-destinations.ts';
import { handoverFromSearchRow } from '../../utils/explorer-handover.ts';
import { getLocalizedInstitutionName } from '../../utils/institution-localization.ts';
import {
  buildSearchSectionValues,
  getSearchSectionOrder,
  paperRowNumbers,
  resolvePreferredSearchSection,
} from '../../utils/search-relevance.ts';
import './search-command.css';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import useIsPhone from '../../hooks/use-is-phone.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { authorDisplayName } from '../../utils/explorer-paths.ts';
import { readRecentSearches, updateRecentSearches } from './recent-searches.ts';
import type { RecentOwner } from './recent-search-owner.ts';
import { recentsShownTo, shouldRememberQuery } from './recent-search-owner.ts';
import { Toggle } from '../ui/toggle.ts';

const COPY = {
  en: {
    placeholder: 'Search papers, authors, topics…',
    papers: 'Papers',
    authors: 'Authors',
    institutions: 'Institutions',
    topics: 'Topics',
    projects: 'Projects',
    empty: 'No results',
    suggested: 'Suggestions',
    follow: 'Follow',
    following: 'Following',
    works: 'works',
    cancel: 'Cancel',
  },
};

const SUGGESTIONS = [
  { label: 'Cosmology', query: 'Cosmology', type: 'Topic', section: 'topics', Icon: Lightbulb },
  { label: 'MIT', query: 'Massachusetts Institute of Technology', type: 'Institution', section: 'institutions', Icon: Buildings },
  { label: 'CRISPR Cas9', query: 'CRISPR Cas9', type: 'Papers', section: 'papers', Icon: FileText },
  { label: 'Geoffrey Hinton', query: 'Geoffrey Hinton', type: 'Author', section: 'authors', Icon: Users },
  { label: 'Human Brain Project', query: 'Human Brain Project', type: 'Project', section: 'projects', Icon: Briefcase },
];

// Every section the palette can paint. Each one also has to be in
// searchRelevance's DEFAULT_SECTION_ORDER: a section the palette renders but
// the ordering module has never heard of scores 99 and sinks to the bottom of
// every search, silently.
const SECTIONS = ['papers', 'authors', 'topics', 'institutions', 'projects'] as const;

const SECTION_ICONS = {
  papers: FileText,
  authors: Users,
  institutions: Buildings,
  topics: Lightbulb,
  projects: Briefcase,
};

function lastPathSegment(value: unknown) {
  return String(value || '').split('/').pop();
}

/**
 * Search as an overlay palette rather than a page.
 *
 * Every source the full page queried is still queried, and results keep the
 * same grouping and destinations; what changes is that searching no longer
 * costs you your place in the feed.
 */
export default function SearchCommand({ open, onOpenChange, finalFocus }: { open: boolean; onOpenChange: (open: boolean) => void; finalFocus?: ComponentProps<typeof CommandDialog>['finalFocus'] }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const uid = user?.uid;
  const { papers: knownPapers } = useFeed();
  const isPhone = useIsPhone();
  const inputRef = useRef<HTMLInputElement>(null);
  const typedQuery = useRef(false);
  const selectionAllowed = useRef(true);
  const [selectedValue, setSelectedValue] = useState('');
  const [manualSelection, setManualSelection] = useState(false);
  const [activeSection, setActiveSection] = useState<'all' | typeof SECTIONS[number]>('all');
  const [recentOwner, setRecentOwner] = useState<RecentOwner>({ queries: [] });
  const recents = recentsShownTo(recentOwner, uid);

  // Whether the palette is closing because a row was picked. Picking is not
  // dismissing: the reader is being answered, not getting out of the way, so
  // the sheet and its scrim go in 100ms of opacity (`.sc-sheet--select`) and
  // the page transition is the only movement left. Measured before this:
  // sheet, scrim and feed dissolved on three clocks with two empty frames in
  // the middle. Cleared on the way in, like `reset`.
  //
  // A pick does not hand focus back to whatever opened the palette either
  // (`finalFocus` below): the destination takes it. Returned to an opener
  // that survived the navigation, it left a paper dialog that had just
  // opened and landed on the page behind it.
  const [leavingBySelect, setLeavingBySelect] = useState(false);
  const copy = COPY.en;
  const { isFollowing, isFollowPending, toggleFollow } = useFollowing();
  const {
    query, setQuery, results, totalResults,
    isPending, hasSearched, searchIssues, pendingSections, resultsTerm, reset, retry,
  } = useEntitySearch(open, knownPapers, activeSection);
  const visibleIssues = searchIssues.filter(issue => activeSection === 'all' || issue.section === activeSection);
  const [pendingEntity, setPendingEntity] = useState<string | null | undefined>(null);
  // Why the last Follow or Unfollow pressed here changed nothing. Shown in the
  // palette, not in a toast: on a phone the palette is the whole screen and a
  // toast at the top covers its first row's Follow, outside the focus trap,
  // where Escape closes the palette and leaves the toast (followRefusal).
  // Kept with the account that pressed, and hidden once another is signed in.
  const [refusalLine, setRefusalLine] = useState<RefusalLine<FollowRefusal> | null>(null);
  const refusal = refusalShownTo(refusalLine, uid);
  // A Follow can settle after the palette has closed, where its line is gone;
  // that refusal goes to a toast instead.
  const openNow = useRef(open);
  useEffect(() => {
    openNow.current = open;
  });

  const rememberQuery = useEffectEvent(() => {
    if (!shouldRememberQuery({
      uid, ownerUid: recentOwner.uid, typed: typedQuery.current, hasSearched,
      resultsTerm, query, totalResults, isPending, activeSection, results,
    })) return;
    setRecentOwner({ uid, queries: updateRecentSearches(uid, query) });
  });

  // Cleared on the way in, never on the way out. The palette stays mounted
  // between opens (app.tsx), so `open` turning false is the START of the exit,
  // not the end of the palette: a reset there repainted the sheet with the
  // empty-query view — results gone, suggestions cascading in — inside the
  // 220 ms it was fading out. A layout effect on open runs before that opening
  // is painted, so the previous answer is never on screen either way.
  // `leavingBySelect` clears here for the same reason: it must be false
  // before the next close that isn't a pick, or a stale `true` left over from
  // the last pick would give a plain Escape the picked exit instead of the
  // dismiss. Calling the setter synchronously is exactly the point — before
  // paint, same as `reset()` beside it — so the rule is off for this effect.
  /* eslint-disable react-hooks/set-state-in-effect -- the reset must land before the opening frame is painted */
  useLayoutEffect(() => {
    if (open) {
      reset();
      setRefusalLine(null);
      setLeavingBySelect(false);
      setActiveSection('all');
      setSelectedValue('');
      setManualSelection(false);
      selectionAllowed.current = !window.matchMedia('(pointer: coarse)').matches;
      typedQuery.current = false;
      setRecentOwner({ uid, queries: readRecentSearches(uid) });
    } else {
      rememberQuery();
      if (recentOwner.uid !== uid) setRecentOwner({ uid, queries: [] });
    }
  }, [open, reset, uid, recentOwner.uid]);

  // cmdk selects the first registered row, even with a controlled empty value.
  // Clear that automatic choice before paint until a coarse-pointer interaction.
  useLayoutEffect(() => {
    if (!selectionAllowed.current && selectedValue) setSelectedValue('');
  }, [selectedValue]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // The refusal line takes room above the list, which can push the Follow just
  // pressed, still focused, below the list's visible part. Bring it back
  // before that frame is painted.
  useLayoutEffect(() => {
    if (refusal && document.activeElement instanceof HTMLElement) document.activeElement.scrollIntoView({ block: 'nearest' });
  }, [refusal]);

  const go = useCallback((path: string, state: object | null = null) => {
    setLeavingBySelect(true);
    onOpenChange(false);
    // Router state, when there is any: the public paper page paints a paper
    // handed to it and treats its own fetch as an upgrade, so a row the palette
    // has already fetched opens without a second wait.
    void navigate(path, state ? { state } : undefined);
  }, [navigate, onOpenChange]);

  const follow = useCallback(async (event: MouseEvent, entity: FollowInput) => {
    event.preventDefault();
    event.stopPropagation();
    setPendingEntity(entity.id);
    setRefusalLine(null);
    // The palette's own layer is counted while it is open and leaves with it.
    const startedAt = actionStart({ leaving: 1 });
    const refused = await toggleFollowOrRefusal(entity, { isFollowing, toggleFollow });
    if (refused) sayFollowRefused(refused, { inView: () => openNow.current, inOverlay: true, showInLine: shown => setRefusalLine({ uid, refused: shown }), startedAt });
    setPendingEntity(null);
  }, [isFollowing, toggleFollow, uid]);

  // Type positions stay fixed while the result groups retain relevance ordering.
  const orderedSections = SECTIONS;
  const rankedSections = useMemo(() => {
    const preferred = resolvePreferredSearchSection({
      query,
      // Shared with the page. This block used to be written out here as well
      // and the copies had drifted: the palette left out `aliases` and
      // `acronyms`, so it alone could not match the "USAL" or "MIT" that ROR
      // had already handed it — and an acronym carries no organisation word,
      // so the exact sweep is the only way such a search can land.
      sectionValues: buildSearchSectionValues({
        papers: results.papers,
        authors: results.authors,
        institutions: results.institutions,
        topics: results.topics,
        projects: results.projects,
      }),
    });
    return [...SECTIONS]
      .sort((left, right) => getSearchSectionOrder(left, preferred) - getSearchSectionOrder(right, preferred));
  }, [query, results]);

  const changeSection = (section: typeof activeSection) => {
    setActiveSection(section);
    setSelectedValue('');
    setManualSelection(false);
  };

  const changeQuery = (value: string, typed = false) => {
    typedQuery.current = typed;
    setRefusalLine(null);
    setSelectedValue('');
    setManualSelection(false);
    selectionAllowed.current = !window.matchMedia('(pointer: coarse)').matches;
    setQuery(value);
  };

  const renderFollow = (entity: FollowInput) => {
    const following = isFollowing(entity);
    const pending = isFollowPending(entity) || pendingEntity === entity.id;
    return (
      <Toggle
        className={`sc-follow ${following ? 'is-following' : ''}`}
        onClick={(event) => { void follow(event, entity); }}
        pending={pending}
        pressed={following}
        aria-label={following ? copy.following : copy.follow}
        onKeyDown={event => { if (event.key !== 'Escape') event.stopPropagation(); }}
      >
        {pending
          ? <CircleNotch size={12} className="spinning" />
          : following ? <Check size={12} /> : <Plus size={12} />}
        <span>{following ? copy.following : copy.follow}</span>
      </Toggle>
    );
  };

  const sectionContent = {
    papers: () => results.papers.map(paper => (
      <CommandItem
        key={paper.id}
        value={`paper-${paper.id}`}
        onSelect={() => {
          // Not `/explorer/paper/…`: that route has never existed, and the id
          // ended up at the authors endpoint, which is where "Entity not found"
          // came from.
          const { path, state } = searchPaperDestination(paper, query);
          go(path, state);
        }}
      >
        <FileText size={14} className="sc-icon" />
        <span className="sc-paper-text">
          <span className="sc-label">{paper.title}</span>
          <span className="sc-paper-detail">
            <span className="sc-author">{authorDisplayName(paper.authors?.[0])}</span>
            <span className="sc-paper-numbers sc-paper-numbers--mobile">
              {paper.authors?.length && paperRowNumbers(paper) ? '· ' : ''}
              {paperRowNumbers(paper)}
            </span>
          </span>
        </span>
        <span className="sc-paper-numbers sc-paper-numbers--desktop">
          {paperRowNumbers(paper)}
        </span>
      </CommandItem>
    )),
    authors: () => results.authors.map(author => {
      const orcid = author.orcid ? String(author.orcid).replace(/^https?:\/\/orcid\.org\//, '') : '';
      const path = orcid
        ? `/explorer/author/https%3A%2F%2Forcid.org%2F${orcid}`
        : `/explorer/author/${lastPathSegment(author.id)}`;
      return (
        <CommandItem key={author.id} value={`author-${author.id}`} onSelect={() => go(path, { entity: handoverFromSearchRow('author', author), entityType: 'author' })}>
          <Users size={14} className="sc-icon" />
          <span className="sc-label">{author.display_name}</span>
          <span className="sc-meta">
            {getLocalizedInstitutionName(author.institutionData || { display_name: author.institution })}
          </span>
          {renderFollow({ type: 'author', id: author.id, name: author.display_name })}
        </CommandItem>
      );
    }),
    institutions: () => results.institutions.map(institution => (
      <CommandItem
        key={institution.id}
        value={`institution-${institution.id}`}
        onSelect={() => go(`/explorer/institution/${lastPathSegment(institution.id)}`, { entity: handoverFromSearchRow('institution', institution), entityType: 'institution' })}
      >
        <Buildings size={14} className="sc-icon" />
        <span className="sc-label">
          {getLocalizedInstitutionName(institution) || institution.display_name}
        </span>
        <span className="sc-meta">{institution.country_code || ''}</span>
        {renderFollow({
          type: 'institution',
          id: institution.id,
          name: institution.display_name,
          externalIds: { ror: institution.ror },
        })}
      </CommandItem>
    )),
    topics: () => results.topics.map(concept => (
      <CommandItem
        key={concept.id}
        value={`topic-${concept.id}`}
        onSelect={() => go(`/explorer/topic/${encodeURIComponent(lastPathSegment(concept.id)!)}`, { entity: handoverFromSearchRow('topic', concept), entityType: 'topic' })}
      >
        <Lightbulb size={14} className="sc-icon" />
        <span className="sc-label">{concept.display_name || concept.label}</span>
        <span className="sc-meta">
          {concept.works_count ? `${concept.works_count.toLocaleString()} ${copy.works}` : ''}
        </span>
        {renderFollow({
          type: 'concept',
          id: concept.id,
          name: concept.display_name || concept.label,
        })}
      </CommandItem>
    )),
    projects: () => results.projects.map(project => (
      <CommandItem
        key={project.id}
        value={`project-${project.id}`}
        onSelect={() => go(
          `/explorer/project/${encodeURIComponent(project.id!)}`
          + `?name=${encodeURIComponent((project.acronym || project.title))}`
          + `&funder=${encodeURIComponent(project.funder || '')}`,
        )}
      >
        <Briefcase size={14} className="sc-icon" />
        <span className="sc-label">{project.acronym || project.title}</span>
        <span className="sc-meta">{project.funder || ''}</span>
      </CommandItem>
    )),
  };

  let firstResultValue = '';
  // One arrival sequence runs down the whole answer (search-command.css, "The
  // answer arriving"): a section starts on the step after the last row above it.
  let arrivalStep = 0;
  const renderedSections = rankedSections.map((section) => {
    if (results[section].length === 0 || (activeSection !== 'all' && activeSection !== section)) return null;
    const SectionIcon = SECTION_ICONS[section];
    const sectionRows = sectionContent[section]();
    const visibleRows = activeSection === 'all' ? sectionRows.slice(0, 4) : sectionRows;
    const showAll = activeSection === 'all' && sectionRows.length > 4;
    if (!firstResultValue) firstResultValue = visibleRows[0]?.props.value || '';
    const arrivesAt = arrivalStep;
    arrivalStep += 1 + visibleRows.length + (showAll ? 1 : 0);
    return (
      <CommandGroup
        key={section}
        className="sc-group"
        style={{ '--sc-arrive': arrivesAt }}
        heading={
          <span className="sc-heading">
            <SectionIcon size={11} /> {copy[section]} · {results[section].length}
          </span>
        }
      >
        {visibleRows}
        {showAll && (
          <CommandItem value={`show-all-${section}`} onSelect={() => changeSection(section)} className="sc-show-all">
            <span>Show all {sectionRows.length} {copy[section].toLowerCase()} <ArrowRight size={14} /></span>
          </CommandItem>
        )}
      </CommandGroup>
    );
  });

  const hasQuery = Boolean(query.trim());
  const visibleCount = activeSection === 'all' ? totalResults : results[activeSection].length;
  const resultLabel = `${visibleCount} ${visibleCount === 1 ? 'result' : 'results'}`;
  const showEmpty = hasQuery && hasSearched && visibleCount === 0 && visibleIssues.length === 0;
  // A pasted arXiv link, id or DOI that found nothing says why, here and in
  // the status region.
  const identifierMiss = showEmpty ? arxivSearchMiss(resultsTerm, activeSection) ?? doiSearchMiss(resultsTerm, activeSection) : null;
  const loadingMessage = activeSection === 'all' ? 'Searching all categories…' : `Searching ${copy[activeSection].toLowerCase()}…`;

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} finalFocus={leavingBySelect ? false : finalFocus} title={copy.placeholder} className={`sc-sheet${manualSelection ? '' : ' sc-sheet--untouched'}${leavingBySelect ? ' sc-sheet--select' : ''}`} overlayClassName={`sc-scrim${leavingBySelect ? ' sc-scrim--select' : ''}`}
      commandProps={{
        label: copy.placeholder,
        // Enter follows the first row until the user chooses another one.
        value: hasQuery && !manualSelection && selectedValue ? firstResultValue : selectedValue,
        onValueChange: setSelectedValue,
        onPointerDownCapture: () => { selectionAllowed.current = true; setManualSelection(true); },
        onPointerMoveCapture: event => { if (event.pointerType === 'mouse') setManualSelection(true); },
        onKeyDownCapture: event => {
          if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            selectionAllowed.current = true;
            setManualSelection(true);
          }
        },
      }}
    >
      <Tabs value={activeSection} onValueChange={changeSection} className="sc-index">
        <CommandInput
          ref={inputRef}
          value={query}
          onValueChange={value => changeQuery(value, true)}
          placeholder={activeSection === 'all' ? (isPhone ? 'Search PaperTok' : copy.placeholder) : `Search ${copy[activeSection].toLowerCase()}…`}
          className="sc-input"
          wrapperClassName="sc-input-row"
          autoFocus
        >
          {hasQuery && !isPending && <span className="sc-result-count">{resultLabel}</span>}
        </CommandInput>

        <TabsList activateOnFocus variant="line" className="sc-types" aria-label="Search type"
          onKeyDown={event => { if (event.key !== 'Escape') event.stopPropagation(); }}>
          {(['all', ...orderedSections] as const).map(section => {
            const label = section === 'all' ? 'All' : copy[section];
            const pending = !hasSearched || (section === 'all' ? pendingSections.length > 0 : pendingSections.includes(section));
            const count = section === 'all' ? totalResults : results[section].length;
            const unavailable = section !== 'all' && searchIssues.some(issue => issue.section === section);
            return <TabsTrigger key={section} value={section}
              aria-label={`${label}${unavailable ? ', unavailable' : hasQuery && !pending ? `, ${count} ${count === 1 ? 'result' : 'results'}` : ''}`}>
              {/* Keyed so a count mounts afresh, and arrives, when it stops being a dash. */}
              {label}{hasQuery && <span key={pending ? 'pending' : 'settled'} className={pending ? 'sc-count' : 'sc-count sc-count--arrived'} aria-hidden="true">{unavailable ? '!' : pending ? '—' : count}</span>}
            </TabsTrigger>;
          })}
        </TabsList>

        <div className="sc-clear-slot">
          {query && <Button variant="ghost" size="icon-sm" aria-label="Clear search" className="sc-clear"
            onClick={() => { changeQuery(''); inputRef.current?.focus(); }}
            onKeyDown={event => { if (event.key !== 'Escape') event.stopPropagation(); }}><X size={16} /></Button>}
        </div>
        <div className="sc-cancel-slot">
          <DialogClose render={<Button variant="ghost" size="sm" className="sc-cancel" />}
            onKeyDown={event => { if (event.key !== 'Escape') event.stopPropagation(); }}>{copy.cancel}</DialogClose>
        </div>

        <TabsContent value={activeSection} className="sc-panel">
          {/* Above the list, so it stays in view however far the list is
              scrolled. The status span is always there, so the message put
              into it is announced. */}
          <div className={refusal ? 'sc-status sc-status--warn sc-refusal' : undefined}>
            {refusal && <WarningCircle size={14} aria-hidden="true" />}
            <span role="status">{refusal?.message}</span>
          </div>
          <CommandList className="sc-list">
            {!hasQuery && <>
              {activeSection === 'all' && recents.length > 0 && <CommandGroup heading={<span className="sc-heading">Recent</span>}>
                {recents.map(term => <CommandItem key={term} value={`recent-${term}`} onSelect={() => changeQuery(term)}>
                  <ClockCounterClockwise size={14} className="sc-icon" /><span className="sc-label">{term}</span>
                  <Button variant="ghost" size="icon-sm" aria-label={`Remove from recent: ${term}`} className="sc-remove"
                    onClick={event => { event.preventDefault(); event.stopPropagation(); setRecentOwner({ uid, queries: updateRecentSearches(uid, term, true) }); }}
                    onKeyDown={event => { if (event.key !== 'Escape') event.stopPropagation(); }}><X size={14} /></Button>
                </CommandItem>)}
              </CommandGroup>}
              <CommandGroup aria-label={copy.suggested}>
                {SUGGESTIONS.filter(item => activeSection === 'all' || item.section === activeSection).map(item => <CommandItem key={item.label} value={`suggestion-${item.label}`} onSelect={() => changeQuery(item.query)}>
                  <item.Icon size={14} className="sc-icon" /><span className="sc-label">{item.label}</span><span className="sc-suggestion-type">{item.type}</span>
                </CommandItem>)}
              </CommandGroup>
            </>}

            {isPending && (
              <div className="sc-loading" aria-hidden="true">
                <p className="sc-loading-heading"><span className="sc-heading"><CircleNotch size={11} className="spinning" />{loadingMessage}</span></p>
                {[0, 1, 2, 3, 4].map(index => <div className="sc-skeleton-row" key={index}>
                  <span className="sc-skeleton-icon" />
                  <span className="sc-skeleton-text"><span className="sc-skeleton-title" /><span className="sc-skeleton-byline" /></span>
                  <span className="sc-skeleton-meta" />
                </div>)}
              </div>
            )}
            {visibleIssues.length > 0 && hasQuery && <div className="sc-status sc-status--warn"><WarningCircle size={14} />
              {visibleIssues.map(issue => `${copy[issue.section]} ${issue.reason === 'timeout' ? 'timed out' : 'could not be loaded'}`).join('. ')}.
              <Button variant="ghost" size="sm" onClick={() => { retry(); inputRef.current?.focus(); }}
                onKeyDown={event => { if (event.key !== 'Escape') event.stopPropagation(); }}>Try again</Button>
            </div>}
            {showEmpty && <CommandEmpty>{identifierMiss ?? copy.empty}</CommandEmpty>}
            {!isPending && hasQuery && renderedSections}
            <span className="visually-hidden" role="status">{hasQuery ? (isPending ? loadingMessage : identifierMiss ?? `${resultLabel} available.${visibleIssues.length ? ` ${visibleIssues.map(issue => copy[issue.section]).join(', ')} unavailable.` : ''}`) : ''}</span>
          </CommandList>
        </TabsContent>
        <div className="sc-footer" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
          <span><kbd>↵</kbd> Open</span>
          <span><kbd>Tab</kbd> Types</span>
          <span><kbd>Esc</kbd> Close</span>
        </div>
      </Tabs>
    </CommandDialog>
  );
}
