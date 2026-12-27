import { lazy, Suspense, useContext, useLayoutEffect, useRef, useState } from 'react';
import { desktopZoomFactor } from '../../services/desktop.ts';
import { useLocation, useNavigate } from 'react-router-dom';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { GearSix } from '@phosphor-icons/react/dist/csr/GearSix';
import { House } from '@phosphor-icons/react/dist/csr/House';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { Question } from '@phosphor-icons/react/dist/csr/Question';
import { User } from '@phosphor-icons/react/dist/csr/User';
import { useAuth } from '../../context/auth-context.tsx';
import { AgentSessionContext } from '../../context/agent-session-context.ts';
import { LanguageContext, ShellReaderContext } from '../../context/contexts.ts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import { DesktopBack } from '../ui/desktop-back.tsx';
import './desktop-titlebar.css';

const Projects = lazy(() => import('../agent/agent-projects-window.tsx'));

const destinations = [
  { to: '/feed', name: 'Home', icon: House },
  { to: '/profile', name: 'Profile', icon: User },
  { to: '/settings', name: 'Settings', icon: GearSix },
  { to: '/help', name: 'Help', icon: Question },
];

const subjects: Record<string, string> = {
  institution: 'Institution', author: 'Author', project: 'Project', topic: 'Topic',
  source: 'Journal', concept: 'Concept', category: 'Area',
};

function ChatHistory() {
  const session = useContext(AgentSessionContext);
  const language = useContext(LanguageContext);
  const navigate = useNavigate();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const available = Boolean(session?.projects.length);
  return (
    <>
      <button ref={opener} className="dt-chat" type="button" aria-label={available ? 'Projects and chats' : 'Agent settings'}
        title={available ? 'Projects and chats' : 'Agent settings'} aria-haspopup={available ? 'dialog' : undefined}
        onClick={() => { if (available) setOpen(true); else void navigate('/settings/agents'); }}>
        <ChatCircle size={16} aria-hidden />
      </button>
      {open && session && available && language && (
        <Suspense fallback={null}>
          <Projects session={session} locale={language.locale} finalFocus={opener} initialProjectId={session.projectId}
            onLeaveTo={(path, state) => { void navigate(path, { state: { ...state, fromAgent: true } }); }} onClosed={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}

export default function DesktopTitlebar({ layerSlot, openSearch, searchOpen, searchSlot, apple, backToPaper }: {
  apple: boolean;
  backToPaper: (() => void) | null;
  /** Where a layer over the page puts its Back, in place of the page's. */
  layerSlot?: (node: HTMLSpanElement | null) => void;
  openSearch: () => void;
  searchOpen: boolean;
  searchSlot?: (node: HTMLDivElement | null) => void;
}) {
  const { pathname, state } = useLocation();
  const navigate = useNavigate();
  const reader = useContext(ShellReaderContext);
  const brand = useRef<HTMLButtonElement>(null);
  const entity = pathname.match(/^\/(?:explorer|public\/entity)\/([^/]+)/)?.[1];
  const list = /^\/(?:lists|public\/list)\/[^/]+\/?$/.test(pathname);
  const { user } = useAuth();
  const paper = pathname.startsWith('/paper/');
  const fromLibrary = paper && state?.fromLibrary && state.storedBy === user?.uid;
  const citedPaper = paper && state?.fromReader === true && !state?.fromAgent;
  const fromChat = state?.fromAgent === true || Boolean(backToPaper);
  const chatSubject = list ? 'List' : pathname.startsWith('/feeds/') ? 'Feed' : null;
  const readerReturn = citedPaper || (backToPaper && pathname === '/search');
  const returnLabel = readerReturn ? 'Back to reader' : fromLibrary ? 'Back to list' : null;
  const subject = returnLabel ?? (paper ? 'Paper'
    : entity ? subjects[entity] ?? 'Explore' : fromChat && chatSubject);
  const backLabel = returnLabel ?? (backToPaper ? 'Back to the paper' : 'Back');
  const stepBack = () => {
    if (backToPaper) backToPaper();
    else if (window.history.state?.idx > 0) void navigate(-1);
    else void navigate('/feed');
  };

  // The shell keeps its minimum hit area. Native positions stay in
  // physical points as each CSS pixel grows and shrinks with zoom.
  useLayoutEffect(() => {
    if (!apple) return;
    const style = document.documentElement.style;
    const resize = () => {
      const zoom = desktopZoomFactor();
      style.setProperty('--native-window-scale', String(zoom > 0 ? 1 / zoom : 1));
    };
    resize();
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      style.removeProperty('--native-window-scale');
    };
  }, [apple]);

  return (
    <div className="dt-bar" data-caption={apple ? 'mac' : 'system'}>
      <div className="dt-left">
        <DropdownMenu>
          <DropdownMenuTrigger ref={brand} className="dt-brand">PaperTok <CaretDown size={11} aria-hidden /></DropdownMenuTrigger>
          <DropdownMenuContent>
            {destinations.map(({ to, name, icon: Icon }) => (
              <DropdownMenuItem key={to} onClick={() => { void navigate(to); }}><Icon size={16} aria-hidden />{name}</DropdownMenuItem>
            ))}
            <DropdownMenuItem onClick={() => {
              // Quick search returns focus to the control that opened it.
              // This item disappears with the menu, but its trigger stays.
              brand.current?.focus({ preventScroll: true });
              openSearch();
            }}><MagnifyingGlass size={16} aria-hidden />Quick search</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {subject && !reader && (
          <span className="dt-subject">
            <DesktopBack title={backLabel} aria-label={returnLabel ?? (paper ? 'Back from Paper' : backLabel + ' from ' + subject)} onClick={stepBack}>
              {subject}
            </DesktopBack>
          </span>
        )}
        <span className="dt-layer" ref={layerSlot} />
      </div>
      {searchSlot && !reader ? <div className="navbar-search-slot dt-field" ref={searchSlot} data-window-control="" /> : (
        <button className="dt-search" type="button" title={apple ? 'Search (⌘K)' : 'Search (Ctrl K)'}
          aria-haspopup="dialog" aria-expanded={searchOpen}
          aria-keyshortcuts={apple ? 'Meta+k' : 'Control+k'} onClick={event => {
            event.currentTarget.focus({ preventScroll: true });
            openSearch();
          }}>
          <MagnifyingGlass size={14} aria-hidden /><span>Search papers, authors and topics</span><kbd aria-hidden>{apple ? '⌘ K' : 'Ctrl K'}</kbd>
        </button>
      )}
      {!reader && <ChatHistory />}
    </div>
  );
}
