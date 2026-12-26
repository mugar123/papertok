import type { ComponentProps, KeyboardEvent } from 'react';
import type { FollowInput } from '../../utils/following.ts';

import { useCallback, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { Briefcase } from '@phosphor-icons/react/dist/csr/Briefcase';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Lightbulb } from '@phosphor-icons/react/dist/csr/Lightbulb';
import { Minus } from '@phosphor-icons/react/dist/csr/Minus';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { Users } from '@phosphor-icons/react/dist/csr/Users';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { InstitutionIcon } from '../ui/institution-icon.ts';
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
import { searchSections } from '../../services/entity-search-service.ts';
import { useFeed } from '../../context/feed-context.tsx';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { ProfileMark } from '../explorer/profile-mark.tsx';
import { desktopShortcut, isDesktop } from '../../services/desktop.ts';
import { saveReaderPlace } from '../pdf/reader-place.ts';
import { FollowMenuItem, OpenEntityItems } from '../explorer/entity-menu-items.tsx';
import { PaperCopyItems } from '../feed/paper-copy-items.tsx';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { QueryMenuItems } from './query-menu-items.tsx';
import { activeSearchRow, searchCommandMenuTarget } from './search-command-menu.ts';
import { useUnfollowHover } from '../following/use-unfollow-hover.ts';
import { useFollowing } from '../../context/following-context.tsx';
import { toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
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
import { SUGGESTIONS } from './search-examples.ts';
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
    journals: 'Journals',
    projects: 'Projects',
    empty: 'No results',
    suggested: 'Suggestions',
    follow: 'Follow',
    following: 'Following',
    works: 'works',
    cancel: 'Cancel',
  },
};

// Every section the palette can paint. Each one also has to be in
// searchRelevance's DEFAULT_SECTION_ORDER: a section the palette renders but
// the ordering module has never heard of scores 99 and sinks to the bottom of
// every search, silently.
const SECTIONS = ['papers', 'authors', 'topics', 'institutions', 'journals', 'projects'] as const;

const SECTION_ICONS = {
  papers: FileText,
  authors: Users,
  institutions: InstitutionIcon,
  topics: Lightbulb,
  journals: BookOpenText,
  projects: Briefcase,
};

function resultKeys(event: KeyboardEvent<HTMLInputElement>) {
  if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing) return;
  const field = event.currentTarget;
  if (event.key === 'ArrowRight' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && field.selectionEnd === field.value.length) {
    const action = activeSearchRow(field)?.querySelector('button');
    if (action) {
      event.preventDefault();
      action.focus();
    }
    return;
  }
  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
  const row = searchCommandMenuTarget(field);
  if (row && !row.dispatchEvent(new window.KeyboardEvent('keydown', event.nativeEvent))) {
    event.preventDefault();
    event.stopPropagation();
  }
}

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
export default function SearchCommand({ open, onOpenChange, finalFocus, readerPaperId }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus?: ComponentProps<typeof CommandDialog>['finalFocus'];
  readerPaperId?: string;
}) {
  const navigate = useNavigate();
  const menu = useDesktopMenu();
  const desktop = isDesktop();
  const { user } = useAuth();
  const uid = user?.uid;
  const { papers: knownPapers } = useFeed();
  const isPhone = useIsPhone();
  const inputRef = useRef<HTMLInputElement>(null);
  const typedQuery = useRef(false);
  const [selectedValue, setSelectedValue] = useState('');
  const [manualSelection, setManualSelection] = useState<'keyboard' | 'pointer' | null>(null);
  const clearSelection = () => {
    setSelectedValue('');
    setManualSelection(null);
  };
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
  const follows = useFollowing();
  const hover = useUnfollowHover();
  const {
    query, setQuery, results, totalResults,
    isPending, hasSearched, searchIssues, pendingSections, resultsTerm, reset, retry,
  } = useEntitySearch(open, knownPapers, activeSection);
  const visibleIssues = searchIssues.filter(issue => activeSection === 'all' || issue.section === activeSection);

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
      setLeavingBySelect(false);
      setActiveSection('all');
      clearSelection();
      typedQuery.current = false;
      setRecentOwner({ uid, queries: readRecentSearches(uid) });
    } else {
      rememberQuery();
      if (recentOwner.uid !== uid) setRecentOwner({ uid, queries: [] });
    }
  }, [open, reset, uid, recentOwner.uid]);

  // cmdk looks up the active ID before the first row is marked selected.
  // Clear that automatic choice so even a single match responds to ArrowDown.
  useLayoutEffect(() => {
    if (!manualSelection && selectedValue) setSelectedValue('');
  }, [manualSelection, selectedValue]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const go = useCallback((path: string, state: object | null = null) => {
    if (desktop && uid && path.startsWith('/search?')) {
      state = { ...state, searchOwner: uid, paletteSearch: true };
    }
    // The title bar stays available above a paper. Store its place on the
    // reader's own history entry before the destination is pushed.
    const reader = readerPaperId && document.querySelector('.pdf-overlay[data-shell][data-open]');
    if (reader && readerPaperId) state = { ...state, ...saveReaderPlace(reader.querySelector('.ft-scroll'), readerPaperId, -1) };
    setLeavingBySelect(true);
    onOpenChange(false);
    // Router state, when there is any: the public paper page paints a paper
    // handed to it and treats its own fetch as an upgrade, so a row the palette
    // has already fetched opens without a second wait.
    void navigate(path, state ? { state } : undefined);
  }, [desktop, navigate, onOpenChange, readerPaperId, uid]);

  // Type positions stay fixed while the result groups retain relevance ordering.
  const orderedSections = SECTIONS.filter(section => searchSections().includes(section));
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
        journals: results.journals,
        projects: results.projects,
      }),
    });
    return [...SECTIONS]
      .sort((left, right) => getSearchSectionOrder(left, preferred) - getSearchSectionOrder(right, preferred));
  }, [query, results]);

  const changeSection = (section: typeof activeSection) => {
    setActiveSection(section);
    clearSelection();
  };

  const changeQuery = (value: string, typed = false) => {
    typedQuery.current = typed;
    clearSelection();
    setQuery(value);
  };

  const keepControlKeys = (event: KeyboardEvent) => {
    if (event.key === 'Escape' || event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) return;
    event.stopPropagation();
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      inputRef.current?.focus();
    }
  };
  const removeRecent = (term: string) => {
    inputRef.current?.focus();
    clearSelection();
    setRecentOwner({ uid, queries: updateRecentSearches(uid, term, true) });
  };
  const resultMenu = (type: string, name?: string, entity?: FollowInput) => menu('Result actions', trigger => (
    <>
      <OpenEntityItems type={type} name={name} open={() => { if (trigger.isConnected) trigger.click(); }} />
      {entity && <FollowMenuItem entity={entity} onClick={(_, current) => { if (trigger.isConnected) void toggleFollowWithNotice(current, entity); }} />}
    </>
  ));

  const renderFollow = (entity: FollowInput) => {
    const following = follows.isFollowing(entity);
    const pending = follows.isFollowPending(entity);
    const { preview, events, resetPreview } = hover(`${entity.type}:${entity.id}`, desktop && following && !pending);
    const label = preview ? 'Unfollow' : following ? copy.following : copy.follow;
    return (
      <Toggle
        className={`sc-follow ${following ? 'is-following' : ''}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (desktop) resetPreview();
          void toggleFollowWithNotice(follows, entity);
        }}
        pending={pending}
        pressed={following}
        aria-label={label}
        {...(desktop && events)}
        aria-description={entity.name}
        onKeyDown={keepControlKeys}
      >
        {pending
          ? <CircleNotch size={12} className="spinning" />
          : preview ? <Minus size={12} />
            : following ? <Check size={12} /> : <Plus size={12} />}
        <span>{label}</span>
      </Toggle>
    );
  };

  const sectionContent = {
    papers: () => results.papers.map(paper => (
      <CommandItem
        {...menu('Paper actions', trigger => (
          <>
            <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => { if (trigger.isConnected) trigger.click(); }}>
              <ArrowSquareOut size={15} />Open paper
            </ContextMenuItem>
            <PaperCopyItems paper={paper} />
          </>
        ))}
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
              {!desktop && paper.authors?.length && paperRowNumbers(paper) ? '· ' : ''}
              {desktop && paper.year ? paper.year : paperRowNumbers(paper)}
            </span>
          </span>
        </span>
        <span className="sc-paper-numbers sc-paper-numbers--desktop">
          {desktop && paper.year ? paper.year : paperRowNumbers(paper)}
        </span>
      </CommandItem>
    )),
    authors: () => results.authors.map(author => {
      const entity: FollowInput = {
        type: 'author', id: author.id, name: author.display_name,
        ...(author.orcid ? { externalIds: { orcid: author.orcid } } : {}),
      };
      const orcid = author.orcid ? String(author.orcid).replace(/^https?:\/\/orcid\.org\//, '') : '';
      const path = orcid
        ? `/explorer/author/https%3A%2F%2Forcid.org%2F${orcid}`
        : `/explorer/author/${lastPathSegment(author.id)}`;
      return (
        <CommandItem {...resultMenu('author', author.display_name, entity)} key={author.id} value={`author-${author.id}`}
          action={renderFollow(entity)}
          onSelect={() => go(path, { entity: handoverFromSearchRow('author', author), entityType: 'author' })}>
          <Users size={14} className="sc-icon" />
          <span className="sc-label">{author.display_name}</span>
          <span className="sc-meta">
            {getLocalizedInstitutionName(author.institutionData || { display_name: author.institution })}
          </span>
        </CommandItem>
      );
    }),
    institutions: () => results.institutions.map(institution => {
      const name = getLocalizedInstitutionName(institution) || institution.display_name;
      const entity: FollowInput = {
        type: 'institution', id: institution.id, name: institution.display_name, externalIds: { ror: institution.ror },
      };
      return (
        <CommandItem
          {...resultMenu('institution', name, entity)}
          key={institution.id}
          value={`institution-${institution.id}`}
          action={renderFollow(entity)}
          onSelect={() => go(`/explorer/institution/${lastPathSegment(institution.id)}`, { entity: handoverFromSearchRow('institution', institution), entityType: 'institution' })}
        >
          {desktop
            ? <span className="sc-icon"><ProfileMark type="institution" entity={institution} size={18} iconSize={14} /></span>
            : <InstitutionIcon size={14} className="sc-icon" />}
          <span className="sc-label">{name}</span>
          <span className="sc-meta">{institution.country_code || ''}</span>
        </CommandItem>
      );
    }),
    topics: () => results.topics.map(concept => {
      const name = concept.display_name || concept.label;
      const entity: FollowInput = { type: 'concept', id: concept.id, name };
      return (
        <CommandItem
          {...resultMenu('topic', name, entity)}
          key={concept.id}
          value={`topic-${concept.id}`}
          action={renderFollow(entity)}
          onSelect={() => go(`/explorer/topic/${encodeURIComponent(lastPathSegment(concept.id)!)}`, { entity: handoverFromSearchRow('topic', concept), entityType: 'topic' })}
        >
          <Lightbulb size={14} className="sc-icon" />
          <span className="sc-label">{name}</span>
          <span className="sc-meta">
            {concept.works_count ? `${concept.works_count.toLocaleString()} ${copy.works}` : ''}
          </span>
        </CommandItem>
      );
    }),
    journals: () => results.journals.map(journal => {
      const entity: FollowInput = { type: 'journal', id: journal.id, name: journal.display_name };
      return (
        <CommandItem {...resultMenu('journal', journal.display_name, entity)} key={journal.id} value={`journal-${journal.id}`}
          action={renderFollow(entity)}
          onSelect={() => go(`/explorer/source/${lastPathSegment(journal.id)}`)}>
          <BookOpenText size={14} className="sc-icon" />
          <span className="sc-label">{journal.display_name}</span>
          <span className="sc-meta">{journal.publisher || ''}</span>
        </CommandItem>
      );
    }),
    projects: () => results.projects.map(project => (
      <CommandItem
        {...resultMenu('project', project.acronym || project.title)}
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

  // One arrival sequence runs down the whole answer (search-command.css, "The
  // answer arriving"): a section starts on the step after the last row above it.
  let arrivalStep = 0;
  const renderedSections = rankedSections.map((section) => {
    if (results[section].length === 0 || (activeSection !== 'all' && activeSection !== section)) return null;
    const SectionIcon = SECTION_ICONS[section];
    const sectionRows = sectionContent[section]();
    const visibleRows = activeSection === 'all' ? sectionRows.slice(0, 4) : sectionRows;
    const showAll = !desktop && activeSection === 'all' && sectionRows.length > 4;
    const arrivesAt = arrivalStep;
    arrivalStep += 1 + visibleRows.length + (showAll ? 1 : 0);
    return (
      <CommandGroup
        key={section}
        className="sc-group"
        style={{ '--sc-arrive': arrivesAt }}
        heading={
          <span className="sc-heading">
            <SectionIcon size={11} /> {copy[section]}{!desktop && ` · ${results[section].length}`}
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
  const keyboardChoice = manualSelection === 'keyboard' && Boolean(selectedValue);
  const openResults = () => {
    const term = query.trim();
    const params = new URLSearchParams({ ...(term && { q: term }), ...(activeSection !== 'all' && { scope: activeSection }) });
    go(params.size ? `/search?${params}` : '/search', { focusSearch: true });
  };
  const visibleCount = activeSection === 'all' ? totalResults : results[activeSection].length;
  const resultLabel = `${visibleCount} ${visibleCount === 1 ? 'result' : 'results'}`;
  const loadingMessage = activeSection === 'all' ? 'Searching all categories…' : `Searching ${copy[activeSection].toLowerCase()}…`;

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} finalFocus={leavingBySelect ? false : finalFocus} title={copy.placeholder} className={`sc-sheet${leavingBySelect ? ' sc-sheet--select' : ''}`} overlayClassName={`sc-scrim${leavingBySelect ? ' sc-scrim--select' : ''}`}
      commandProps={{
        label: copy.placeholder,
        value: selectedValue,
        onValueChange: setSelectedValue,
        onPointerDownCapture: event => { if ((event.target as Element).closest('[cmdk-item]')) setManualSelection('pointer'); },
        onPointerMoveCapture: event => { if (event.pointerType === 'mouse' && (event.target as Element).closest('[cmdk-item]')) setManualSelection('pointer'); },
        onKeyDown: event => {
          if (event.target !== inputRef.current || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
          // A hover or cmdk's automatic choice is not a request to open a row.
          // Enter submits the current input even before the debounced results arrive.
          if (desktop && event.key === 'Enter') {
            if (event.repeat || !open) event.preventDefault();
            else if (!keyboardChoice) {
              event.preventDefault();
              openResults();
            }
            return;
          }
          if (isPending) return;
          if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || (event.ctrlKey && ['n', 'j', 'p', 'k'].includes(event.key))) {
            setManualSelection('keyboard');
          } else if (event.key === 'Enter' && !selectedValue && !window.matchMedia('(pointer: coarse)').matches) {
            // The web palette keeps its first-match shortcut on a fine pointer.
            const first = event.currentTarget.querySelector<HTMLElement>('[cmdk-item]');
            if (first) {
              event.preventDefault();
              first.click();
            }
          }
        },
      }}
    >
      <Tabs value={activeSection} onValueChange={changeSection} className="sc-index">
        <CommandInput
          ref={inputRef}
          data-result-menu={manualSelection === 'keyboard' ? '' : undefined}
          onKeyDown={resultKeys}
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
              aria-label={`${label}${unavailable ? ', unavailable' : hasQuery && !pending ? ` ${count} ${count === 1 ? 'result' : 'results'}` : ''}`}>
              {/* Keyed so a count mounts afresh, and arrives, when it stops being a dash. */}
              {label}{' '}{hasQuery && <span key={pending ? 'pending' : 'settled'} className={pending ? 'sc-count' : 'sc-count sc-count--arrived'} aria-hidden="true">{unavailable ? '!' : pending ? '—' : count}</span>}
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
          <CommandList className="sc-list" label={hasQuery ? 'Search results' : copy.suggested} aria-busy={isPending}>
            {!hasQuery && <>
              {activeSection === 'all' && recents.length > 0 && <CommandGroup heading={<span className="sc-heading">Recent</span>}>
                {recents.map(term => <CommandItem key={term} value={`recent-${term}`} onSelect={() => changeQuery(term)}
                  action={<Button variant="ghost" size="icon-sm" aria-label={`Remove from recent: ${term}`} className="sc-remove"
                    onClick={event => { event.preventDefault(); event.stopPropagation(); removeRecent(term); }}
                    onKeyDown={keepControlKeys}><X size={14} /></Button>}
                  {...menu('Recent search actions', (_, afterClose) => (
                    <QueryMenuItems query={term}
                      search={() => afterClose(() => {
                        changeQuery(term);
                        inputRef.current?.focus();
                      })}
                      remove={() => afterClose(() => removeRecent(term))} />
                  ))}>
                  <ClockCounterClockwise size={14} className="sc-icon" /><span className="sc-label">{term}</span>
                </CommandItem>)}
              </CommandGroup>}
              <CommandGroup aria-label={copy.suggested}>
                {SUGGESTIONS.filter(item => activeSection === 'all' ? orderedSections.includes(item.section) : item.section === activeSection).map(item => <CommandItem key={item.label} value={`suggestion-${item.label}`} onSelect={() => changeQuery(item.query)}
                  {...menu('Search actions', trigger => <QueryMenuItems query={item.query} search={() => { if (trigger.isConnected) trigger.click(); }} />)}>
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
            {visibleIssues.length > 0 && hasQuery && <div role="row">
              <div role="gridcell" className="sc-status sc-status--warn"><WarningCircle size={14} />
                {visibleIssues.map(issue => `${copy[issue.section]} ${issue.reason === 'timeout' ? 'timed out' : 'could not be loaded'}`).join('. ')}.
                <Button variant="ghost" size="sm" onClick={() => { clearSelection(); retry(); inputRef.current?.focus(); }}
                  onKeyDown={keepControlKeys}>Try again</Button>
              </div>
            </div>}
            {hasQuery && hasSearched && visibleCount === 0 && visibleIssues.length === 0 && (
              <div role="row"><div role="gridcell"><CommandEmpty>{copy.empty}</CommandEmpty></div></div>
            )}
            {!isPending && hasQuery && renderedSections}
          </CommandList>
          <span className="visually-hidden" role="status">{hasQuery ? (isPending ? loadingMessage : `${resultLabel} available.${visibleIssues.length ? ` ${visibleIssues.map(issue => copy[issue.section]).join(', ')} unavailable.` : ''}`) : ''}</span>
        </TabsContent>
        <div className="sc-footer">
          <span aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
          <span aria-hidden="true"><kbd>{desktopShortcut('↵')}</kbd> {desktop && !keyboardChoice ? 'Search' : 'Open'}</span>
          <span aria-hidden="true"><kbd>Tab</kbd> Types</span>
          <span aria-hidden="true"><kbd>Esc</kbd> Close</span>
          {desktop && hasQuery && (
            <Button className="sc-more" variant="ghost" size="sm" onKeyDown={keepControlKeys} onClick={openResults}>
              More results <ArrowRight size={14} aria-hidden />
            </Button>
          )}
        </div>
      </Tabs>
    </CommandDialog>
  );
}
