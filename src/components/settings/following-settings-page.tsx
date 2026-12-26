import { createFollowKey, type FollowEntity } from '../../utils/following.ts';
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { isDesktop } from '../../services/desktop.ts';
import { EASE_OUT, MOTION_FAST_S } from '../../utils/motion-curves.ts';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { Briefcase } from '@phosphor-icons/react/dist/csr/Briefcase';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { Tag } from '@phosphor-icons/react/dist/csr/Tag';
import { User } from '@phosphor-icons/react/dist/csr/User';
import { UserCirclePlus } from '@phosphor-icons/react/dist/csr/UserCirclePlus';
import { UserMinus } from '@phosphor-icons/react/dist/csr/UserMinus';
import { InstitutionIcon } from '../ui/institution-icon.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { ProfileMark } from '../explorer/profile-mark.tsx';
import { OpenEntityItems } from '../explorer/entity-menu-items.tsx';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { useAuth } from '../../context/auth-context.tsx';
import { useUnfollowHover } from '../following/use-unfollow-hover.ts';
import { useFollowing } from '../../context/following-context.tsx';
import { useLanguage } from '../../context/language-context.tsx';
import { getFollowedEntityPath } from '../../utils/following-navigation.ts';
import { fadingEdges, revealScrollLeft } from '../../utils/scroll-line.ts';
import { openingFollowType } from './opening-follow-type.ts';
import { toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
import { actionStart, type ActionStart } from '../ui/toast.ts';
import { unfollowOnLeave } from './follows-list-press.ts';
import { focusAfterUnfollow, focusLeftByQuestion } from './focus-after-unfollow.ts';
import { getFollowDisplayName } from '../../utils/follow-display-name.ts';
import { Button } from '../ui/button.tsx';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '../ui/alert-dialog.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { SettingsSheet } from './settings-sheet.tsx';
import { Drawer, DrawerClose, DrawerTitle } from '../ui/drawer.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger } from '../ui/select.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import Petri from '../onboarding/petri.tsx';
import useIsPhone from '../../hooks/use-is-phone.ts';
import './settings-sheet.css';
import './following-settings-page.css';

const FOLLOW_TABS = [
  { type: 'author', label: { en: 'Authors' }, Icon: User },
  { type: 'topic', label: { en: 'Topics' }, Icon: Tag },
  { type: 'institution', label: { en: 'Institutions' }, Icon: InstitutionIcon },
  { type: 'project', label: { en: 'Projects' }, Icon: Briefcase },
];
const DESKTOP_FOLLOW_TABS = [
  ...FOLLOW_TABS,
  { type: 'journal', label: { en: 'Journals' }, Icon: BookOpenText },
];
const JOURNAL_NOTE = 'Journal follows are saved only on this device.';

function getRowKey(entity: FollowEntity) {
  // Match a local restore to the row that came from the account snapshot.
  if (isDesktop()) return createFollowKey(entity.type, entity.canonicalId);
  return entity.followKey || `${entity.type}:${entity.canonicalId}`;
}

function getInitials(name: string) {
  return name
    .split(/[\s-]+/)
    .filter(word => /^\p{L}/u.test(word) && !/^(of|and|for|the|de|la|del)$/i.test(word))
    .slice(0, 2)
    .map(word => word[0].toUpperCase())
    .join('');
}

// How long Petri's balloon rises before the question leaves; it keeps
// drifting off while the drawer goes (petri.css, petriBalloonAway).
const RELEASE_MS = 280;

// The notification can outlive Settings. Read the current follows where
// Sonner renders the button, so Undo cannot remove a follow restored elsewhere.
function UndoUnfollow({ entity, claim }: { entity: FollowEntity; claim: () => boolean }) {
  const follows = useFollowing();
  const undo = () => {
    if (!claim() || follows.isFollowing(entity)) return;
    void toggleFollowWithNotice(follows, entity);
  };
  return (
    <button
      type="button"
      data-button
      data-action
      onClick={undo}
      title={isDesktop() ? `Undo unfollowing ${getFollowDisplayName(entity)}` : undefined}
    >
      Undo
    </button>
  );
}

function useFollowedView() {
  const uid = useAuth().user?.uid;
  // Keep the row a reader just unfollowed until this visit ends. Only the
  // account's live follows count towards the badges and recommendations.
  const [unfollowed, setUnfollowed] = useState<{ uid: string | undefined; rows: FollowEntity[] } | null>(null);
  if (unfollowed && unfollowed.uid !== uid) setUnfollowed(null);
  const { language, locale } = useLanguage();
  const following = useFollowing();
  const { followedByType, isFollowing } = following;
  const [selectedType, setSelectedType] = useState<string | null>(null);
  const [unfollowing, setUnfollowing] = useState<FollowEntity | null>(null);
  const [unfollowOpen, setUnfollowOpen] = useState(false);
  // When Unfollow was pressed in the question, which lets go of the balloon.
  const [confirmedAt, setConfirmedAt] = useState<ActionStart | null>(null);
  const released = confirmedAt !== null;
  const releaseTimer = useRef<number | undefined>(undefined);
  const reduceMotion = useReducedMotion();
  useEffect(() => () => { clearTimeout(releaseTimer.current); }, []);
  // The desktop row stays mounted. On the web the next row or the active tab
  // takes focus. In both cases respect focus moved elsewhere during dismissal.
  const unfollowFocus = useRef<{ from: string; to: string | null } | undefined>(undefined);
  const unfollowButtons = useRef(new Map<string, HTMLButtonElement>());
  const typeControl = useRef<HTMLButtonElement | null>(null);
  const question = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const handOff = unfollowFocus.current;
    if (!handOff) return;
    unfollowFocus.current = undefined;
    const { activeElement, body } = document;
    if (!focusLeftByQuestion(activeElement, { body, rowButton: unfollowButtons.current.get(handOff.from), question: question.current })) return;
    const nextRow = handOff.to === null ? undefined : unfollowButtons.current.get(handOff.to);
    (nextRow && !nextRow.disabled ? nextRow : typeControl.current)?.focus();
  });

  const tabs = isDesktop() ? DESKTOP_FOLLOW_TABS : FOLLOW_TABS;
  const activeType = selectedType || unfollowed?.rows[0]?.type || openingFollowType(tabs.map(tab => tab.type), followedByType);
  const activeTab = tabs.find(tab => tab.type === activeType) || tabs[0];
  const { visibleEntities, removedRows } = useMemo(() => {
    const rows = [...(followedByType[activeType] || [])];
    // The subscribed rows are already followed. Only the local Undo rows
    // need an identity check against the live account.
    const removedRows = new Set<FollowEntity>();
    for (const entity of unfollowed?.rows ?? []) {
      if (entity.type !== activeType || isFollowing(entity)) continue;
      removedRows.add(entity);
      rows.push(entity);
    }
    rows.sort((a, b) => getFollowDisplayName(a).localeCompare(getFollowDisplayName(b), locale));
    return { visibleEntities: rows, removedRows };
  }, [activeType, followedByType, isFollowing, locale, unfollowed]);

  const askUnfollow = (entity: FollowEntity) => {
    setUnfollowing(entity);
    setUnfollowOpen(true);
  };
  const confirmUnfollow = () => {
    if (released) return;
    // Another overlay may open between confirmation and the write.
    setConfirmedAt(actionStart({ leaving: 1 }));
    releaseTimer.current = window.setTimeout(() => setUnfollowOpen(false), reduceMotion ? 0 : RELEASE_MS);
  };
  const finishUnfollow = (isOpen: boolean) => {
    if (isOpen) return;
    const unfollow = unfollowOnLeave({ confirmedAt, unfollowing });
    if (unfollow) {
      const from = getRowKey(unfollow.entity);
      if (isDesktop()) {
        unfollowFocus.current = { from, to: from };
        if (isFollowing(unfollow.entity)) {
          setUnfollowed(current => {
            const rows = current?.rows ?? [];
            return rows.some(row => getRowKey(row) === from) ? current : { uid, rows: [...rows, unfollow.entity] };
          });
        }
      } else {
        const pendingKeys = new Set(visibleEntities.filter(entity => following.isFollowPending(entity)).map(getRowKey));
        unfollowFocus.current = { from, to: focusAfterUnfollow(visibleEntities.map(getRowKey), from, pendingKeys) };
      }
      if (isFollowing(unfollow.entity)) {
        void toggleFollowWithNotice(following, unfollow.entity, {
          startedAt: unfollow.startedAt,
          undo: claim => <UndoUnfollow entity={unfollow.entity} claim={claim} />,
        });
      }
    } else if (released && unfollowing) {
      // Confirmed, but the account changed during the leave and the row
      // stays: its own button takes focus back, which the question did not.
      const from = getRowKey(unfollowing);
      unfollowFocus.current = { from, to: from };
    }
    setConfirmedAt(null);
    setUnfollowing(null);
  };

  return {
    ...following,
    skipMotion: isDesktop() && Boolean(reduceMotion),
    language,
    tabs,
    activeType,
    activeTab,
    selectedType,
    setSelectedType,
    visibleEntities,
    removedRows,
    clearUnfollowed: () => setUnfollowed(null),
    askUnfollow,
    unfollowing,
    unfollowOpen,
    setUnfollowOpen,
    released,
    confirmUnfollow,
    finishUnfollow,
    question,
    unfollowButtons,
    typeControl,
  };
}

type FollowedView = ReturnType<typeof useFollowedView>;

function followSummary({ loading, followedEntities }: FollowedView) {
  if (loading && followedEntities.length === 0) return 'Loading what you follow...';
  return `${followedEntities.length} ${followedEntities.length === 1 ? 'follow influences' : 'follows influence'} your recommendations.`;
}

type FollowedListProps = {
  view: FollowedView;
  onExplore: () => void;
  onOpenEntity?: (path: string) => void;
};

// Only the button under the pointer rerenders when previewing Unfollow.
function FollowedButton({ rowKey, displayName, follow, pending, unfollowButtons, toggle }: {
  rowKey: string;
  displayName: string;
  follow: boolean;
  pending: boolean;
  unfollowButtons: FollowedView['unfollowButtons'];
  toggle: () => void;
}) {
  const desktop = isDesktop();
  const hover = useUnfollowHover();
  const { preview, events, resetPreview } = hover(rowKey, desktop && !follow && !pending);
  return (
    <Button
      ref={(button: HTMLButtonElement | null) => {
        if (!button) return;
        unfollowButtons.current.set(rowKey, button);
        return () => { unfollowButtons.current.delete(rowKey); };
      }}
      variant="ghost"
      size={desktop ? "sm" : "icon-sm"}
      className="following-settings-unfollow"
      disabled={pending}
      focusableWhenDisabled={desktop}
      data-follow={follow ? '' : undefined}
      {...(desktop && events)}
      aria-busy={desktop && pending || undefined}
      onClick={() => {
        if (desktop) resetPreview();
        toggle();
      }}
      aria-label={follow ? `Follow ${displayName}` : desktop ? `Following ${displayName}. Unfollow` : `Unfollow ${displayName}`}
      aria-haspopup={desktop && !follow ? 'dialog' : undefined}
      title={follow ? 'Follow' : 'Unfollow'}
    >
      {desktop ? (
        <>
          {follow && <UserCirclePlus size={16} aria-hidden="true" />}
          <span>{follow ? 'Follow' : preview ? 'Unfollow' : 'Following'}</span>
        </>
      ) : pending ? <CircleNotch size={16} aria-hidden="true" /> : <UserMinus size={16} aria-hidden="true" />}
    </Button>
  );
}

/** The follows of the type on show, or its loading or empty state. */
function FollowedList({ view, onExplore, onOpenEntity }: FollowedListProps) {
  const menu = useDesktopMenu();
  const navigate = useNavigate();
  const { activeType, activeTab, language, loading, accountFollows, visibleEntities, isFollowPending, askUnfollow, unfollowButtons } = view;
  const desktop = isDesktop();
  const localJournals = desktop && activeType === 'journal';
  const duration = view.skipMotion ? 0 : desktop ? 0.16 : 0.24;
  const enter = { duration, delay: desktop ? duration : 0.2, ease: EASE_OUT };
  const exit = desktop
    ? { opacity: 0, transition: { duration: view.skipMotion ? 0 : MOTION_FAST_S, ease: EASE_OUT } }
    : { opacity: 0, transform: 'translateX(32px)' };
  return (
    <>
      {loading && !localJournals && accountFollows.length === 0 ? (
        <div className="following-settings-loading" role="status">
          <CircleNotch size={24} />
          <span>
            {'Loading'} {activeTab.label[language].toLowerCase()}...
          </span>
        </div>
      ) : visibleEntities.length > 0 ? (
        <section
          key={activeType}
          className="following-settings-list"
          aria-label={activeTab.label[language]}
        >
          {localJournals && <p className="following-journal-note">{JOURNAL_NOTE}</p>}
          {/* Keep the same article and focus through Follow, Undo and a failed write. */}
          <AnimatePresence initial={false}>
            {visibleEntities.map((entity) => {
              const pending = isFollowPending(entity);
              const displayName = getFollowDisplayName(entity);
              const entityPath = getFollowedEntityPath(entity);
              const rowKey = getRowKey(entity);
              const follow = desktop && view.removedRows.has(entity);
              const toggle = () => {
                if (pending) return;
                if (follow) void toggleFollowWithNotice(view, entity);
                else askUnfollow(entity);
              };
              const actions = menu('Followed item actions', trigger => (
                <>
                  <OpenEntityItems name={displayName} type={entity.type} open={() => {
                    if (!trigger.isConnected) return;
                    if (onOpenEntity) onOpenEntity(entityPath);
                    else void navigate(entityPath);
                  }} />
                  <ContextMenuItem aria-keyshortcuts="Shift+Meta+F" disabled={pending}
                    onClick={() => {
                      if (!trigger.isConnected) return;
                      // An Undo can update this row while its menu is open.
                      const button = unfollowButtons.current.get(rowKey);
                      if (button && button.hasAttribute('data-follow') === follow) button.click();
                    }}>
                    {follow ? <><UserCirclePlus size={15} />Follow</> : <><UserMinus size={15} />Unfollow</>}
                  </ContextMenuItem>
                </>
              ));
              return (
                <motion.article
                  {...actions}
                  layout={!view.skipMotion}
                  key={rowKey}
                  className="following-settings-item"
                  initial={view.skipMotion ? false : { opacity: 0, transform: desktop ? 'translateX(6px)' : 'translateX(32px)' }}
                  animate={{ opacity: 1, transform: 'translateX(0px)', transition: enter }}
                  exit={exit}
                  transition={{ duration, ease: EASE_OUT }}
                >
                  <Link
                    {...actions}
                    to={entityPath}
                    className="following-settings-link"
                    onClick={onOpenEntity && ((event) => {
                      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      onOpenEntity(entityPath);
                    })}
                  >
                    <span className={`following-settings-initials is-${entity.type}`} aria-hidden="true">
                      {desktop && (entity.type === 'journal' || entity.type === 'institution')
                        ? <ProfileMark type={entity.type} id={entity.canonicalId} size={36} iconSize={20} />
                        : desktop ? <activeTab.Icon size={20} /> : getInitials(displayName)}
                    </span>
                    <span className="following-settings-entity-name">{displayName}</span>
                  </Link>
                  <FollowedButton rowKey={rowKey} displayName={displayName} follow={follow}
                    pending={pending} unfollowButtons={unfollowButtons} toggle={toggle} />
                </motion.article>
              );
            })}
          </AnimatePresence>
        </section>
      ) : (
        <section className="following-settings-empty">
          <EmptyState
            art={<Petri pose="compass" className="following-settings-empty-petri" />}
            title={'Nothing followed here yet'}
            actions={(
              <Button size="sm" onClick={onExplore}>
                {'Explore PaperTok'}
              </Button>
            )}
          >
            {localJournals
              ? `Open a journal from the Reader and choose Follow. ${JOURNAL_NOTE}`
              : 'What you follow shows up here and shapes your feed.'}
          </EmptyState>
        </section>
      )}
    </>
  );
}

/**
 * The question before an unfollow: a drawer on a phone, an alert dialog
 * wider than that. Inside the phone sheet the drawer stacks on the sheet,
 * which keeps its list and its scroll behind it.
 */
function UnfollowConfirm({ view }: { view: FollowedView }) {
  const { unfollowing, unfollowOpen, setUnfollowOpen, released, confirmUnfollow, finishUnfollow, question } = view;
  const isPhone = useIsPhone();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const unfollowName = unfollowing ? getFollowDisplayName(unfollowing) : '';
  const unfollowTitle = unfollowing ? `Unfollow "${unfollowName}"?` : 'Unfollow?';
  const unfollowDescription = `${unfollowing?.type === 'author' ? 'Their' : 'Its'} papers will stop shaping your recommendations. You can follow again at any time.`;
  const petri = (
    <Petri
      pose="farewell"
      className={`following-unfollow-petri is-${unfollowing?.type || 'author'}`}
      initials={getInitials(unfollowName)}
      released={released}
    />
  );

  return isPhone ? (
    <Drawer
      open={unfollowOpen}
      onOpenChange={setUnfollowOpen}
      onOpenChangeComplete={finishUnfollow}
    >
      <SettingsSheet ref={question} desktopInitialFocus={cancelRef} showClose={false} className="pc-share-sheet following-unfollow-drawer" finalFocus={!released}>
        <div className="following-unfollow-sheet">
          {petri}
          <DrawerTitle render={<h3 />} className="following-unfollow-title">{unfollowTitle}</DrawerTitle>
          <p className="following-unfollow-description">{unfollowDescription}</p>
          <div className="following-unfollow-actions">
            <DrawerClose ref={cancelRef} render={<Button variant="outline" />}>{'Cancel'}</DrawerClose>
            <Button onClick={confirmUnfollow}>{'Unfollow'}</Button>
          </div>
        </div>
      </SettingsSheet>
    </Drawer>
  ) : (
    <AlertDialog
      open={unfollowOpen}
      onOpenChange={setUnfollowOpen}
      onOpenChangeComplete={finishUnfollow}
    >
      <AlertDialogContent ref={question} desktopInitialFocus={cancelRef} className="following-unfollow-dialog" finalFocus={!released}>
        {petri}
        <AlertDialogTitle>{unfollowTitle}</AlertDialogTitle>
        <AlertDialogDescription>{unfollowDescription}</AlertDialogDescription>
        <div className="following-unfollow-actions">
          <AlertDialogCancel ref={cancelRef}>{'Cancel'}</AlertDialogCancel>
          <Button onClick={confirmUnfollow}>{'Unfollow'}</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// Retain the former vertical shortcuts alongside the tab list's native
// Left, Right, Home and End handling. Focus selects the tab on desktop.
function moveFollowTab(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const current = tabs.findIndex(tab => tab === event.target);
  if (current < 0) return;
  event.preventDefault();
  const step = event.key === 'ArrowDown' ? 1 : -1;
  tabs[(current + step + tabs.length) % tabs.length].focus();
}

function FollowTabs(props: FollowedListProps & { sheet?: boolean }) {
  const { language, tabs, followedByType, activeType, selectedType, setSelectedType, typeControl } = props.view;
  const desktop = isDesktop();
  const panel = useRef<HTMLDivElement>(null);
  const contents = useRef<HTMLDivElement>(null);
  const tabStrip = useRef<HTMLDivElement>(null);
  // The dialog focuses the opening tab automatically. Only an explicit choice
  // or entering its panel should keep a late account snapshot from replacing it.
  const keepActiveTab = desktop && !selectedType ? () => setSelectedType(activeType) : undefined;

  // The dialog and sheet follow the list's natural height up to the scroll limit.
  // Measure the inner list so resizing the panel never changes the reading.
  useLayoutEffect(() => {
    const box = panel.current;
    const list = contents.current;
    if (!box || !list || typeof ResizeObserver === 'undefined') return;
    const measure = () => box.style.setProperty('--follow-list-height', String(list.offsetHeight) + 'px');
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (desktop && panel.current) panel.current.scrollTop = 0;
  }, [activeType, desktop]);
  // Keep the selected tab visible when the window narrows or a count changes.
  // Scroll only the tab strip so the page behind the dialog stays in place.
  useLayoutEffect(() => {
    const tab = typeControl.current;
    const strip = tabStrip.current;
    if (!desktop || !tab || !strip) return;
    // When the opening tab changes before a choice, its initial focus must
    // move with it or the old tab can scroll out of sight while still focused.
    if (!selectedType && document.activeElement !== tab && strip.contains(document.activeElement)) {
      tab.focus({ preventScroll: true });
    }
    const edges = () => {
      const { start, end } = fadingEdges(strip.scrollLeft, strip.scrollWidth, strip.clientWidth);
      strip.toggleAttribute('data-fade-start', start);
      strip.toggleAttribute('data-fade-end', end);
    };
    const reveal = () => {
      const padding = parseFloat(getComputedStyle(strip).scrollPaddingInlineStart) || 0;
      strip.scrollLeft = revealScrollLeft(tab.offsetLeft, tab.offsetWidth, strip.scrollLeft, strip.clientWidth, padding);
      edges();
    };
    reveal();
    strip.addEventListener('scroll', edges, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reveal);
    observer?.observe(strip);
    strip.querySelectorAll('[role="tab"]').forEach(item => observer?.observe(item));
    return () => {
      strip.removeEventListener('scroll', edges);
      observer?.disconnect();
    };
  }, [activeType, desktop, selectedType, typeControl]);

  return (
    <Tabs
      value={activeType}
      onValueChange={value => setSelectedType(value as string)}
      orientation={desktop ? 'horizontal' : 'vertical'}
      className="following-dialog-body"
    >
      <TabsList
        ref={tabStrip}
        variant="pill"
        className={props.onOpenEntity ? 'following-dialog-rail' : 'following-dialog-rail following-settings-tabs'}
        aria-label="Types of followed content"
        activateOnFocus={desktop}
        onKeyDown={desktop ? moveFollowTab : undefined}
        data-base-ui-swipe-ignore={props.sheet ? '' : undefined}
      >
        {tabs.map(({ type, label, Icon }) => (
          <TabsTrigger key={type} ref={type === activeType ? typeControl : undefined} value={type} className="following-dialog-tab"
            onClick={type === activeType ? keepActiveTab : undefined}
            onFocus={!props.onOpenEntity && type === activeType ? keepActiveTab : undefined}
            aria-label={desktop ? `${label[language]} ${followedByType[type]?.length || 0}` : undefined}>
            {!desktop && <Icon size={18} weight={type === activeType ? 'fill' : 'regular'} aria-hidden="true" />}
            <span className="following-dialog-tab-label">{label[language]}</span>{desktop && ' '}
            <small>{followedByType[type]?.length || 0}</small>
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent
        ref={panel}
        value={activeType}
        className="following-dialog-panel"
        onFocusCapture={keepActiveTab}
        onPointerDownCapture={keepActiveTab}
        data-base-ui-swipe-ignore={props.sheet ? '' : undefined}
      >
        {desktop && props.onOpenEntity
          ? <div ref={contents}><FollowedList {...props} /></div>
          : <FollowedList {...props} />}
      </TabsContent>
    </Tabs>
  );
}

export default function FollowingSettingsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  // A phone reaches the page from links elsewhere (Settings opens the
  // sheet); back returns there. The fallback covers a direct URL load.
  const goBack = () => {
    if (location.key !== 'default') void navigate(-1);
    else void navigate('/settings/discovery');
  };
  const view = useFollowedView();
  const { language, followedByType, activeType, setSelectedType, typeControl } = view;

  return (
    <main className="following-settings-page">
      <div className="following-settings-shell">
        <Button
          variant="ghost"
          size="icon"
          className="following-settings-back"
          onClick={goBack}
          aria-label={'Back'}
          title={'Back'}
        >
          <ArrowLeft size={18} />
        </Button>
        <header className="following-settings-heading">
          <h1>{'Follows'}</h1>
          <p>{followSummary(view)}</p>
        </header>
        <div className="following-settings-layout">
          {isDesktop() ? (
            <FollowTabs view={view} onExplore={() => { void navigate('/search'); }} />
          ) : (
            <>
              <nav className="following-settings-tabs" aria-label={'Types of followed content'}>
                {FOLLOW_TABS.map(({ type, label, Icon }) => {
                  const count = followedByType[type]?.length || 0;
                  const active = activeType === type;
                  return (
                    <button
                      key={type}
                      ref={active ? typeControl : undefined}
                      type="button"
                      className={active ? 'is-active' : ''}
                      aria-current={active ? 'page' : undefined}
                      onClick={() => setSelectedType(type)}
                    >
                      <Icon size={18} weight={active ? 'fill' : 'regular'} aria-hidden="true" />
                      <span>{label[language]}</span>
                      <small>{count}</small>
                    </button>
                  );
                })}
              </nav>

              <div className="following-settings-content">
                <FollowedList view={view} onExplore={() => { void navigate('/search'); }} />
              </div>
            </>
          )}
        </div>
      </div>

      <UnfollowConfirm view={view} />
    </main>
  );
}

/**
 * The same follows, opened from Settings on a phone: a sheet like the
 * interests editor. SettingsPage keeps
 * it mounted and drives `open`.
 */
export function FollowingSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const view = useFollowedView();
  const { language, followedByType, activeType, activeTab, setSelectedType, unfollowOpen, unfollowing, typeControl } = view;
  const countOf = (type: string) => followedByType[type]?.length || 0;
  const returning = !unfollowOpen && unfollowing !== null;
  // A page opened from the sheet waits for the sheet to close; the sheet
  // belongs to Settings and would be cut off when Settings leaves.
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const navigateAfterClose = (path: string) => {
    setPendingPath(path);
    onOpenChange(false);
  };

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(isOpen) => {
        if (isOpen) return;
        view.clearUnfollowed();
        if (!pendingPath) return;
        setPendingPath(null);
        void navigate(pendingPath);
      }}
    >
      <SettingsSheet desktopInitialFocus={typeControl} className={`settings-sheet ${isDesktop() ? 'following-sheet' : 'is-tall'}${returning ? ' is-returning' : ''}`} overlayClassName="settings-sheet-backdrop">
        <div className="settings-sheet-head">
          <DrawerTitle render={<h2 />}>{'Follows'}</DrawerTitle>
          <p>{followSummary(view)}</p>
          {!isDesktop() && (
            <Select value={activeType} onValueChange={value => setSelectedType(value)}>
              <SelectTrigger ref={typeControl} aria-label={'Type of followed content'} className="settings-sheet-switcher">
                <span className="settings-sheet-switcher-icon"><activeTab.Icon size={18} weight="fill" aria-hidden="true" /></span>
                <span className="settings-sheet-switcher-copy">
                  <small>{'Type'}</small>
                  <strong>{`${activeTab.label[language]} · ${countOf(activeType)}`}</strong>
                </span>
              </SelectTrigger>
              <SelectContent alignItemWithTrigger={false} sideOffset={6}>
                {FOLLOW_TABS.map(({ type, label, Icon }) => (
                  <SelectItem key={type} value={type} className="settings-sheet-option">
                    <Icon size={18} weight={type === activeType ? 'fill' : 'regular'} aria-hidden="true" />
                    <span>{label[language]}</span>
                    <small>{countOf(type)}</small>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        {isDesktop() ? (
          <FollowTabs sheet view={view} onExplore={() => navigateAfterClose('/search')} onOpenEntity={navigateAfterClose} />
        ) : (
          <div className="settings-sheet-body" data-base-ui-swipe-ignore="">
            <FollowedList view={view} onExplore={() => navigateAfterClose('/search')} onOpenEntity={navigateAfterClose} />
          </div>
        )}
        <UnfollowConfirm view={view} />
      </SettingsSheet>
    </Drawer>
  );
}

/**
 * The same follows wider than a phone: a dialog over Settings, like the
 * interests editor. Desktop places the types above the list.
 * /settings/following opens it over the Discovery page, which drives `open`
 * from the route. Closing it goes back to where it was opened from, and a
 * page opened from the list waits for the dialog to leave first, as the
 * phone sheet does, rather than leave it behind over the next page.
 */
export function FollowingDialog({ open }: { open: boolean }) {
  const navigate = useNavigate();
  // Mounted open (a direct load, or Back from a followed page), Base UI
  // would show the dialog without its arrival; it opens a frame later.
  const [arrived, setArrived] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setArrived(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  // Where to go once the dialog has left: `null` back where it was opened
  // from, or a page opened from the list. Over once the route has left
  // /settings/following, so the next Edit opens it again.
  const [leaving, setLeaving] = useState<{ to: string | null } | null>(null);
  if (!open && leaving) setLeaving(null);
  const shown = open && arrived && !leaving;
  // Closing changes the route back to Discovery, and RouteAnnouncer then
  // moves focus to the page after the dialog has returned it. The control
  // that opened the dialog, noted before that announcer runs as the route
  // arrives, takes it back, unless the reader has moved focus since.
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement;
  }, [open]);
  useEffect(() => {
    const control = opener.current;
    if (open || !(control instanceof HTMLElement) || !control.isConnected) return;
    opener.current = null;
    const { activeElement, body } = document;
    if (activeElement === body || activeElement?.id === 'main-content') control.focus();
  }, [open]);
  const view = useFollowedView();
  const { typeControl, unfollowing, setUnfollowOpen, finishUnfollow } = view;

  return (
    <Dialog
      open={shown}
      onOpenChange={(nextOpen) => { if (!nextOpen) setLeaving({ to: null }); }}
      onOpenChangeComplete={(isOpen) => {
        if (isOpen) return;
        // Browser Back closes the dialog with the unfollow question still
        // open, and the question then unmounts without reporting its leave:
        // it is settled here, writing an unfollow already confirmed, so that
        // nothing of it is left for the next visit.
        if (unfollowing) {
          setUnfollowOpen(false);
          finishUnfollow(false);
        }
        view.clearUnfollowed();
        if (!leaving) return;
        if (leaving.to) void navigate(leaving.to);
        // An entry before this one in the tab's history is PaperTok's; on the
        // first, Back would leave the app or do nothing.
        else if (Number.isInteger(window.history.state?.idx) && window.history.state.idx > 0) void navigate(-1);
        else void navigate('/settings/discovery', { replace: true });
      }}
      modal
    >
      <DialogContent desktopInitialFocus={typeControl} className="following-dialog" overlayClassName="following-dialog-overlay" closeLabel={'Close'}>
        <header className="following-dialog-header">
          <DialogTitle>{'Follows'}</DialogTitle>
          <DialogDescription>{followSummary(view)}</DialogDescription>
        </header>
        <FollowTabs
          view={view}
          onExplore={() => setLeaving({ to: '/search' })}
          onOpenEntity={path => setLeaving({ to: path })}
        />
        <UnfollowConfirm view={view} />
      </DialogContent>
    </Dialog>
  );
}
