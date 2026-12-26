import { useFeed } from '../../context/feed-context.tsx';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { useCustomFeeds } from '../../hooks/use-custom-feeds.ts';
import { MAX_CUSTOM_FEEDS } from '../../utils/custom-feeds.ts';
import { customFeedIdFromPath } from '../../utils/feed-tabs.ts';
import { BookmarkSimple } from '@phosphor-icons/react/dist/csr/BookmarkSimple';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import { Heart } from '@phosphor-icons/react/dist/csr/Heart';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { Question } from '@phosphor-icons/react/dist/csr/Question';
import type { Icon } from '@phosphor-icons/react/lib';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { GearSix } from '@phosphor-icons/react/dist/csr/GearSix';
import { House } from '@phosphor-icons/react/dist/csr/House';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { Package } from '@phosphor-icons/react/dist/csr/Package';
import { SidebarSimple } from '@phosphor-icons/react/dist/csr/SidebarSimple';
import { UserCircle } from '@phosphor-icons/react/dist/csr/UserCircle';
import type { Paper } from '../../models/paper.ts';
import { EditorSidebarGroup } from '../editor-projects/editor-sidebar-group.tsx';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import SidebarLibrary from './sidebar-library.tsx';
import AccountMenu from './account-menu.tsx';
import { searchShortcutTarget } from './search-shortcut.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { useDesktopDeveloper } from '../../context/desktop-developer-context.ts';
import { updateWaiting } from '../developer/developer-releases-helpers.ts';
import { desktopPlatform, primaryModifier } from '../../services/desktop.ts';
import { prepareReaderSlide } from '../pdf/reader-panel-motion.ts';
import './desktop-sidebar.css';
import '../developer/releases-place.css';

/**
 * The Mac app's sidebar, the way a native Mac window is organised: the
 * window's controls in its first row, then the app's places. It replaces the
 * web bar's mark, search field and account button; the feed tabs stay in the
 * toolbar above the feed (navbar.tsx, `shell`).
 *
 * The first row doubles as the draggable title bar. The toggle stays
 * beside the traffic lights when the sidebar hides, as in Mail and Notes.
 */

type Section = 'home' | 'search' | 'lists' | 'editor' | 'releases' | 'profile' | 'settings';

const FEED_ROUTE = /^\/(?:feed|recent|following|feeds\/[^/]+)$/;
const COLLAPSED_KEY = 'papertok_sidebar_collapsed';
/** Below this width the sidebar would leave the card less than its reading measure. */
const NARROW_QUERY = '(max-width: 759px)';

function sectionOf(pathname: string): Section | null {
  if (FEED_ROUTE.test(pathname)) return 'home';
  if (pathname === '/search') return 'search';
  if (pathname === '/lists' || pathname.startsWith('/lists/')) return 'lists';
  if (pathname === '/editor') return 'editor';
  if (pathname === '/developer/releases') return 'releases';
  if (pathname === '/profile') return 'profile';
  if (pathname.startsWith('/settings') || pathname === '/help') return 'settings';
  return null;
}

// The feed Home goes back to, per account: the one it was last on this session.
const lastFeedPaths = new Map<string, string>();

function readCollapsed() {
  try {
    const stored = localStorage.getItem(COLLAPSED_KEY);
    return stored === null ? window.innerWidth < 1200 : stored !== '0';
  } catch {
    return true;
  }
}

function writeCollapsed(collapsed: boolean) {
  try {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    // No storage: the choice lasts until the window closes.
  }
}

function useNarrowWindow() {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(NARROW_QUERY);
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    },
    () => window.matchMedia(NARROW_QUERY).matches,
  );
}

type Command = { label: string; icon: Icon; shortcut?: string; disabled?: boolean; run: () => void };

function Place({ to, label, icon: PlaceIcon, active, count, news, commands }: {
  count?: number;
  /** What is waiting there: the word drawn beside the name, and how it is read out. */
  news?: { text: string; spoken: string };
  to: string; label: string; icon: Icon; active: boolean; commands?: Command[];
}) {
  const menu = useDesktopMenu();
  return (
    <li>
      <Link to={to} className="ds-place"
        {...menu(`${label} actions`, (trigger, afterClose) => <>
          <ContextMenuItem aria-keyshortcuts={to === '/search' && !active ? 'Meta+K' : 'Meta+O'} onClick={() => afterClose(() => trigger.click())}>
            <PlaceIcon size={15} />Open {label}
          </ContextMenuItem>
          {commands?.map(({ icon: Icon, label, shortcut, disabled, run }) => (
            <ContextMenuItem key={label} aria-keyshortcuts={shortcut} disabled={disabled}
              onClick={() => afterClose(() => { trigger.focus({ preventScroll: true }); run(); })}>
              <Icon size={15} />{label}
            </ContextMenuItem>
          ))}
        </>)}
        aria-label={news ? `${label}, ${news.spoken}` : count === undefined ? label : `${label}, ${count} ${count === 1 ? 'paper' : 'papers'}`}
        aria-current={active ? 'page' : undefined} draggable={false}>
        <PlaceIcon size={15} weight="regular" aria-hidden="true" />
        <span>{label}</span>{count !== undefined && <span className="ds-count"> {count}</span>}
        {news && <span className="ds-news">{news.text}</span>}
      </Link>
    </li>
  );
}

export default function DesktopSidebar({ onOpenEditor, onOpenSearch, onShow }: {
  onOpenEditor?: (paper: Paper) => void; onOpenSearch?: () => void; onShow?: () => void;
}) {
  const { pathname: rawPathname } = useLocation();
  const navigate = useNavigate();
  const { feeds, status, openFeedEditor } = useCustomFeeds();
  const pathname = rawPathname === '/' ? '/' : rawPathname.replace(/\/+$/, '');
  const section = sectionOf(pathname);
  const { user, loading } = useAuth();
  const developer = useDesktopDeveloper();
  const { likedPaperIds, readPaperIds, personalLibrary, readLaterStatus } = useFeed();
  const forLater = useMemo(() => {
    if (readLaterStatus !== 'ready') return undefined;
    let count = 0;
    for (const id in personalLibrary) if (personalLibrary[id].readLater) count++;
    return count;
  }, [personalLibrary, readLaterStatus]);
  const library = [
    { id: '__favorites__', label: 'Favorites', icon: Heart, count: likedPaperIds.size },
    { id: '__read_later__', label: 'Read later', icon: BookmarkSimple, count: forLater },
    { id: '__read__', label: 'Reading history', icon: ClockCounterClockwise, count: readPaperIds.size },
  ];
  const activeList = library.find(item => pathname === '/lists/' + item.id)?.id;
  const account = user?.uid ?? '';
  useEffect(() => {
    if (section === 'home') lastFeedPaths.set(account, pathname);
  }, [section, pathname, account]);
  const homePath = section === 'home' ? pathname : (lastFeedPaths.get(account) ?? '/feed');
  const homeFeedId = customFeedIdFromPath(homePath);
  const homeFeed = feeds.find(feed => feed.id === homeFeedId);
  const homeCommands: Command[] = [{
    label: 'New feed…', icon: Plus, shortcut: 'Shift+Meta+N', disabled: status !== 'ready' || feeds.length >= MAX_CUSTOM_FEEDS,
    run: () => openFeedEditor(),
  }];
  if (homeFeed) homeCommands.push({
    label: `Edit “${homeFeed.name}”…`, icon: PencilSimple, shortcut: 'Meta+E',
    run: () => openFeedEditor({ feedId: homeFeed.id }),
  });
  const destination = (to: string, label: string, icon: Icon): Command => ({ label, icon, run: () => { void navigate(to); } });

  const narrow = useNarrowWindow();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  // In a narrow window the sidebar opens over the page, for the page it was
  // opened on: going anywhere closes it.
  const [overlayAt, setOverlayAt] = useState<string | null>(null);
  const overlay = narrow && overlayAt === pathname;
  if (overlayAt !== null && !overlay) setOverlayAt(null);
  const shown = narrow ? overlay : !collapsed;
  useEffect(() => { if (shown) onShow?.(); }, [shown, onShow]);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const toggleButtonRef = useRef<HTMLButtonElement | null>(null);
  const toggle = (animate: boolean) => {
    document.documentElement.toggleAttribute('data-shell-motion', animate);
    // Hiding a sidebar that holds the focus would drop it on the page.
    if (shown && sidebarRef.current?.contains(document.activeElement)) toggleButtonRef.current?.focus();
    if (narrow) {
      setOverlayAt(current => current === pathname ? null : pathname);
    } else {
      writeCollapsed(!collapsed);
      setCollapsed(!collapsed);
    }
  };

  useLayoutEffect(() => {
    const root = document.documentElement;
    // Choosing a destination closes the narrow sidebar while its link can still have focus.
    if (!shown && sidebarRef.current?.contains(document.activeElement)) toggleButtonRef.current?.focus({ preventScroll: true });
    const stage = !narrow && root.dataset.sidebar && document.querySelector<HTMLElement>(
      '.pdf-overlay[data-open][data-shell]:not([inert], [aria-hidden="true"]) .pdf-stage',
    );
    const move = stage ? prepareReaderSlide(stage, 'sidebar') : undefined;
    root.dataset.shell = 'sidebar';
    root.dataset.sidebar = shown ? (narrow ? 'overlay' : 'open') : 'collapsed';
    move?.(shown, !root.hasAttribute('data-shell-motion'));
  }, [shown, narrow]);

  // Keep the shell's inherited sizes in place throughout a toggle.
  useLayoutEffect(() => () => {
    const { dataset } = document.documentElement;
    delete dataset.shell;
    delete dataset.sidebar;
    delete dataset.shellMotion;
  }, []);

  const mac = desktopPlatform() === 'macos';
  const toggleRef = useRef(toggle);
  useLayoutEffect(() => { toggleRef.current = toggle; });
  useEffect(() => {
    if (loading) return;
    // ⌃⌘S, the Show/Hide Sidebar of Mail, Finder and Notes. Elsewhere Ctrl+S is the editor's
    // save and Ctrl+Shift+S organizes a paper, so the sidebar takes Ctrl+B.
    const onKey = (event: KeyboardEvent) => {
      const held = mac ? event.metaKey && event.ctrlKey : primaryModifier(event);
      if (!held || event.altKey || event.shiftKey || event.key.toLowerCase() !== (mac ? 's' : 'b')) return;
      event.preventDefault();
      toggleRef.current(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [loading, mac]);

  useEffect(() => {
    if (!overlay) return undefined;
    // Escape closes it unless a menu or a field inside already used the key;
    // a press anywhere outside it closes it too.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (sidebarRef.current?.contains(document.activeElement)) toggleButtonRef.current?.focus();
      delete document.documentElement.dataset.shellMotion;
      setOverlayAt(null);
    };
    // On Search the shortcut focuses the current field without changing the route.
    // Let the page handle the key after uncovering the field.
    const onSearch = (event: KeyboardEvent) => {
      if (pathname !== '/search' || searchShortcutTarget(event, document, true, true) !== 'page') return;
      delete document.documentElement.dataset.shellMotion;
      setOverlayAt(null);
    };
    const onPress = (event: PointerEvent) => {
      const target = event.target as Node | null;
      // The sidebar's own menus render outside the aside, in a portal.
      if (target instanceof Element && target.closest('[data-slot="context-menu-content"]')) return;
      if (target && (sidebarRef.current?.contains(target) || toggleButtonRef.current?.contains(target))) return;
      document.documentElement.dataset.shellMotion = '';
      setOverlayAt(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keydown', onSearch, true);
    document.addEventListener('pointerdown', onPress);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keydown', onSearch, true);
      document.removeEventListener('pointerdown', onPress);
    };
  }, [overlay, pathname]);

  const toggleLabel = shown ? 'Hide sidebar' : 'Show sidebar';

  return (
    <>
      <button
        inert={loading}
        ref={toggleButtonRef}
        type="button"
        className="ds-toggle"
        onClick={event => toggle(event.detail > 0)}
        aria-label={toggleLabel}
        aria-expanded={shown}
        aria-controls="desktop-sidebar"
        aria-keyshortcuts={mac ? 'Control+Meta+S' : 'Control+B'}
        title={`${toggleLabel} (${mac ? '⌃⌘S' : 'Ctrl+B'})`}
      >
        <SidebarSimple size={18} aria-hidden="true" />
      </button>
      <aside id="desktop-sidebar" ref={sidebarRef} className="ds-sidebar" inert={loading || !shown} aria-label="Sidebar">
        <nav className="ds-nav" aria-label="Main navigation">
          <div className="ds-nav-scroll">
            <ul className="ds-places">
              <Place to={homePath} label="Home" icon={House} active={section === 'home'} commands={homeCommands} />
              <Place to="/search" label="Search" icon={MagnifyingGlass} active={section === 'search'}
                commands={onOpenSearch && section !== 'search' ? [{ label: 'Quick search…', icon: MagnifyingGlass, run: onOpenSearch }] : undefined} />
              {/* The editor of a paper's source is the Mac app's, for an account (pdf-viewer.tsx). */}
              {user && onOpenEditor && <EditorSidebarGroup key={user.uid} uid={user.uid} active={section === 'editor'} onOpenEditor={onOpenEditor} />}
            </ul>
            <ul className="ds-places" aria-label="Library">
              <li className="ds-library-label" aria-hidden>Library</li>
              {library.map(({ id, ...place }) => <Place key={id} {...place} to={'/lists/' + id} active={activeList === id} />)}
            </ul>
            {user && (
              <SidebarLibrary key={user.uid} uid={user.uid}>
                <Place to="/lists" label="My lists" icon={FolderOpen} active={pathname === '/lists'}
                  commands={library.map(({ id, label, icon }) => destination('/lists/' + id, label, icon))} />
              </SidebarLibrary>
            )}
          </div>
          <ul className="ds-places ds-places--foot">
            {/* Only Preview, and only for a developer allowed to manage releases (preview-access-gate.tsx). */}
            {developer?.developer.canPublishReleases && <Place to="/developer/releases" label="Releases" icon={Package} active={section === 'releases'}
              news={updateWaiting(developer.updaterState) ? { text: 'Update', spoken: 'a Preview update is waiting' } : undefined} />}
            <Place to="/profile" label="Profile" icon={UserCircle} active={section === 'profile'}
              commands={[destination('/settings/profile', 'Account settings', GearSix)]} />
            <Place to="/settings" label="Settings" icon={GearSix} active={section === 'settings'}
              commands={[destination('/help', 'Help', Question)]} />
          </ul>
        </nav>
        <div className="ds-account">
          {user && <AccountMenu variant="row" />}
        </div>
      </aside>
    </>
  );
}
