import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useIsPresent } from 'framer-motion';
import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { PencilSimpleLine } from '@phosphor-icons/react/dist/csr/PencilSimpleLine';
import { X } from '@phosphor-icons/react/dist/csr/X';
import type { Paper } from '../../models/paper.ts';
import { editorLibrary } from '../../services/editor-library.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { desktopShortcut, platformKeys, primaryModifier, showInFileManagerLabel, thisComputer } from '../../services/desktop.ts';
import { useLanguage } from '../../context/language-context.tsx';
import { dayKey, dayLabel } from '../../utils/day-label.ts';
import { PaperListRow } from '../lists/list-row.tsx';
import { bylineText } from '../lists/list-row-byline.ts';
import { Button } from '../ui/button.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { Input } from '../ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.tsx';
import { editorPaperTitle } from './editor-project-label.ts';
import { authorNames, visibleEditorProjects, type EditorProjectOrder } from './editor-project-order.ts';
import { revealEditorProject, useEditorProjects } from './use-editor-projects.ts';
import './editor-projects-page.css';

/** A read shorter than this shows nothing at all, so a quick one does not flash a status line. */
const LOADING_NOTICE_MS = 320;

type EditorLibraryState = ReturnType<typeof editorLibrary.getState>;

const ORDER_ITEMS: { value: EditorProjectOrder; label: string }[] = [
  { value: 'recent', label: 'Recently edited' },
  { value: 'oldest', label: 'Oldest edited' },
];

type Row = ReturnType<typeof visibleEditorProjects>[number];

/** The rows in runs that share the day they were last edited, in the order given, so a day is said once. */
function byDay(rows: Row[], now: number) {
  const days: { key: string; label: string; rows: Row[] }[] = [];
  for (const row of rows) {
    const at = new Date(row.updatedAt);
    const known = Number.isNaN(at.valueOf()) ? null : at;
    const key = known ? dayKey(known) : '';
    const last = days.at(-1);
    if (last && last.key === key) last.rows.push(row);
    else days.push({ key, label: dayLabel(known, now), rows: [row] });
  }
  return days;
}

/**
 * The Editor page's list, given the library's state: every paper the account edited on this
 * Mac, searchable by title and author and sorted by when it was last edited, under the day of
 * that edit. A row is the paper as My lists writes one, with the time of the edit; it opens the
 * paper in the reader on its Editor tab, and its folder button shows the paper's source in
 * Finder. A failed refresh keeps the rows it had and says so above them. The search and the
 * order live as long as the page; nothing stores them.
 */
export function EditorProjectsList({ state, slow, locale, onOpen, onReveal, onRetry }: {
  state: EditorLibraryState;
  slow: boolean;
  locale: string;
  onOpen: (paper: Paper) => void;
  /** Shows the folder that holds a paper's source on this Mac. */
  onReveal: (paperKey: string) => void;
  onRetry: () => void;
}) {
  const { projects, status, error } = state;
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<EditorProjectOrder>('recent');
  // Opened from the keyboard, the list appears at once, without the open transition.
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [openedAt] = useState(() => Date.now());
  const searchId = useId();
  const search = useRef<HTMLInputElement>(null);
  const present = useIsPresent();
  const clear = () => {
    setQuery('');
    search.current?.focus();
  };
  // The reader's own Find takes precedence while a paper is open over this page.
  useEffect(() => {
    if (!present) return;
    function find(event: KeyboardEvent) {
      if (!search.current || event.defaultPrevented || event.isComposing || !primaryModifier(event) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'f') return;
      if (search.current.closest('[inert], [aria-hidden="true"]') || document.querySelector('[aria-modal="true"], .pdf-overlay[data-open], [role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      search.current.focus();
      search.current.select();
    }
    document.addEventListener('keydown', find);
    return () => document.removeEventListener('keydown', find);
  }, [present]);
  const failed = status === 'error';
  const retry = <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>;
  if (projects.length === 0 && failed) {
    return (
      <EmptyState role="alert" title="Your edited papers could not be read" actions={retry}>
        {error ?? 'Try again.'}
      </EmptyState>
    );
  }
  if (projects.length === 0 && status === 'loading') {
    // Announced at once; shown only once the read is slow, so a quick one does not flash.
    return <p className={slow ? 'edp-loading' : 'visually-hidden'} role="status">Loading your edited papers</p>;
  }
  if (projects.length === 0) {
    return (
      <EmptyState icon art={<PencilSimpleLine size={28} />} title="No edited papers yet">
        {`Open a paper in Editor to edit the LaTeX source of the original or My version. Edited papers stay on ${thisComputer()}.`}
      </EmptyState>
    );
  }
  const rows = visibleEditorProjects(projects, query, order);
  const searching = query.trim() !== '';
  // Today and Yesterday are dated from when the page was opened.
  const days = byDay(rows, openedAt);
  const clock = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
  return (
    <>
      {failed && (
        <div className="edp-notice" role="alert">
          <p>{error ?? 'Your edited papers could not be refreshed.'}</p>
          {retry}
        </div>
      )}
      <div className="edp-toolbar" role="search">
        <label htmlFor={searchId} className="visually-hidden">Search edited papers</label>
        <div className="edp-field">
          <MagnifyingGlass size={15} aria-hidden="true" />
          <Input
            ref={search}
            id={searchId}
            type="search"
            className="edp-search"
            placeholder="Search titles and authors"
            aria-keyshortcuts={platformKeys('Meta+f')}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing || query === '') return;
              event.preventDefault();
              clear();
            }}
          />
          {query
            ? <Button variant="ghost" size="icon-sm" aria-label="Clear query" title="Clear query (Esc)" onClick={clear}><X size={14} aria-hidden="true" /></Button>
            : <kbd aria-hidden="true">{desktopShortcut('⌘F')}</kbd>}
        </div>
        <Select
          items={ORDER_ITEMS}
          value={order}
          onValueChange={(next) => { if (next) setOrder(next); }}
          onOpenChange={(open, details) => { if (open) setKeyboardOpen(details.event instanceof KeyboardEvent); }}
        >
          <SelectTrigger className="edp-order" aria-label="Sort by"><SelectValue /></SelectTrigger>
          <SelectContent alignItemWithTrigger={false} className={keyboardOpen ? 'motion-safe:transition-none' : undefined} data-keyboard={keyboardOpen || undefined}>
            {ORDER_ITEMS.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <p className="visually-hidden" role="status">
        {searching ? `${rows.length} of ${projects.length} edited ${projects.length === 1 ? 'paper' : 'papers'}` : ''}
      </p>
      {rows.length === 0 ? (
        <EmptyState
          title="No edited papers match your search"
          actions={<Button variant="outline" size="sm" onClick={clear}>Clear search</Button>}
        >
          {'Search looks in the titles and author names of the papers you edited.'}
        </EmptyState>
      ) : (
        days.map((day, index) => (
          <section key={`${day.key}-${index}`} className="edp-day" aria-labelledby={`${searchId}-day-${index}`}>
            <h2 id={`${searchId}-day-${index}`} className="edp-day-label">
              {day.label}
              <span className="edp-day-count" aria-hidden="true">{day.rows.length}</span>
            </h2>
            <ul className="edp-list">
              {day.rows.map(({ paperKey, paper, updatedAt }) => {
                const byline = bylineText(authorNames(paper));
                const title = editorPaperTitle(paper);
                const at = new Date(updatedAt);
                return (
                  <li key={paperKey}>
                    <PaperListRow
                      className="edp-row"
                      paper={{ ...paper, title }}
                      onOpen={event => {
                        // A click on the date or byline should return to this paper too.
                        event.currentTarget.closest('.edp-row')?.querySelector<HTMLButtonElement>('.list-row-title-btn')?.focus({ preventScroll: true });
                        onOpen(paper);
                      }}
                      onReveal={() => onReveal(paperKey)}
                      aside={!Number.isNaN(at.valueOf()) && <time className="edp-row-time" dateTime={at.toISOString()}>{`Edited ${clock.format(at)}`}</time>}
                      actions={(
                        <Button variant="ghost" size="icon-sm" aria-label={`${showInFileManagerLabel()}: ${title}`} title={showInFileManagerLabel()} onClick={(event) => { event.stopPropagation(); onReveal(paperKey); }}>
                          <FolderOpen size={16} aria-hidden="true" />
                        </Button>
                      )}
                    >
                      {byline.names && <p className="list-row-byline">{byline.names}{byline.more}</p>}
                    </PaperListRow>
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </>
  );
}

export default function EditorProjectsPage({ onOpenEditor }: { onOpenEditor: (paper: Paper) => void }) {
  const { user } = useAuth();
  const uid = user?.uid ?? '';
  const { locale } = useLanguage();
  const state = useEditorProjects(uid);
  const loading = state.status === 'loading' && state.projects.length === 0;
  // A slow read says so after a moment; `slowFor` names the account it was slow for.
  const [slowFor, setSlowFor] = useState<string | null>(null);
  useEffect(() => {
    if (!loading) return undefined;
    const timer = window.setTimeout(() => setSlowFor(uid), LOADING_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [loading, uid]);
  // The library's state carries a failure (editor-library.ts); the promise has nothing more to say.
  const refresh = useCallback(() => {
    if (uid) editorLibrary.refresh(uid).catch(() => undefined);
  }, [uid]);
  // The rows already painted are the warmed cache; this picks up edits made since.
  useEffect(refresh, [refresh]);

  return (
    <main className="edp-page">
      <header className="edp-header">
        <h1>Editor</h1>
        <p>Papers you edited on {thisComputer()}.</p>
      </header>
      <EditorProjectsList
        state={state}
        slow={loading && slowFor === uid}
        locale={locale}
        onOpen={onOpenEditor}
        onReveal={(paperKey) => revealEditorProject({ uid, paperKey })}
        onRetry={refresh}
      />
    </main>
  );
}
