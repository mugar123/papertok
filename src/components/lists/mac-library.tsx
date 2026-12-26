import { Children, createElement, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { motion, useReducedMotion } from 'framer-motion';
import { useActivePage } from '../../hooks/use-active-page.ts';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { CheckSquare } from '@phosphor-icons/react/dist/csr/CheckSquare';
import { Clock } from '@phosphor-icons/react/dist/csr/Clock';
import { DotsThree } from '@phosphor-icons/react/dist/csr/DotsThree';
import { GlobeHemisphereWest } from '@phosphor-icons/react/dist/csr/GlobeHemisphereWest';
import { List } from '@phosphor-icons/react/dist/csr/List';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { Palette } from '@phosphor-icons/react/dist/csr/Palette';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { SortAscending } from '@phosphor-icons/react/dist/csr/SortAscending';
import { SquaresFour } from '@phosphor-icons/react/dist/csr/SquaresFour';
import { Tag } from '@phosphor-icons/react/dist/csr/Tag';
import { Trash } from '@phosphor-icons/react/dist/csr/Trash';
import { X } from '@phosphor-icons/react/dist/csr/X';
import useIsPhone from '../../hooks/use-is-phone.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { desktopShortcut, platformKeys, primaryModifier } from '../../services/desktop.ts';
import { ToolbarSlotContext } from '../../context/contexts.ts';
import { useLanguage } from '../../context/language-context.tsx';
import { getIcon } from '../../utils/icons.ts';
import { LIST_COLORS, resolveListColor } from '../../utils/list-colors.ts';
import { timeAgo } from '../../utils/time-ago.ts';
import { toEpochMillis } from '../../utils/public-list-freshness.ts';
import type { OwnList } from '../../utils/own-lists.ts';
import type { Paper } from '../../models/paper.ts';
import { getPaperFieldClassification } from '../../utils/paper-topic-tags.ts';
import { Button } from '../ui/button.tsx';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogTitle, AlertDialogDescription } from '../ui/alert-dialog.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import { Tabs, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import ScientificText from '../scientific-text.ts';
import ListFolderMenu, { FolderMenuItems } from './list-folder-menu.tsx';
import { useLibraryDrag } from './use-library-drag.ts';
import { filterFolders, initialFilter, type DropPosition, type PaperFilter } from './mac-library-model.ts';
import './mac-library.css';

export function LibraryToolbar({ children }: { children: ReactNode }) {
  const slot = useContext(ToolbarSlotContext);
  const narrow = useIsPhone();
  const present = useActivePage();
  const bar = <div className="ml-bar">{children}</div>;
  if (!present || !Children.toArray(children).length) return null;
  return slot && !narrow ? createPortal(bar, slot) : bar;
}

function useStickyBar() {
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = bar.current;
    const page = node?.closest<HTMLElement>('.ml-page');
    if (!node || !page) return;
    const observer = new ResizeObserver(() => {
      page.style.setProperty('--library-tools-height', node.offsetHeight + 'px');
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return bar;
}

function LibrarySearch({ label, value, change, disabled }: { disabled?: boolean; label: string; value: string; change: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const present = useActivePage();
  useEffect(() => {
    if (!present) return;
    function find(event: KeyboardEvent) {
      if (!primaryModifier(event) || event.key.toLowerCase() !== 'f' || document.querySelector('[aria-modal="true"], .pdf-overlay[data-open]')) return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    }
    document.addEventListener('keydown', find);
    return () => document.removeEventListener('keydown', find);
  }, [present]);
  return <div className="ml-search">
    <label>
      <MagnifyingGlass size={16} aria-hidden />
      <input type="search" disabled={disabled} ref={input} aria-label={label} aria-keyshortcuts={platformKeys('Meta+f')} placeholder={label}
        value={value} onChange={event => change(event.target.value)} />
      {!value && <kbd aria-hidden>{desktopShortcut('⌘F')}</kbd>}
    </label>
    {value && <Button variant="ghost" size="icon-sm" aria-label="Clear search" disabled={disabled}
      onClick={() => { change(''); input.current?.focus(); }}><X /></Button>}
  </div>;
}

export function FolderInfo({ list, showCount = true, row = false }: { list: OwnList; showCount?: boolean; row?: boolean }) {
  const { locale } = useLanguage();
  const count = list.paperIds?.length ?? 0;
  const updated = toEpochMillis(list.updatedAt);
  const age = timeAgo(updated, locale);
  if (!showCount && !age) return null;
  return <span className="ml-info">
    {showCount && <span>{count.toLocaleString(locale)} {count === 1 ? 'paper' : 'papers'}</span>}
    {age && <time className="ml-updated" dateTime={new Date(updated).toISOString()} title={new Date(updated).toLocaleDateString(locale)}>
      {row && <Clock size={14} aria-hidden />}Updated {age}
    </time>}
  </span>;
}

export function PublicMark() {
  return <span className="ml-public"><GlobeHemisphereWest size={14} aria-hidden />Public</span>;
}

export function ListGlyph({ list }: { list: OwnList }) {
  return createElement(getIcon(list.emoji || 'Folder'), {
    size: 16, 'aria-hidden': true, style: { color: resolveListColor(list) ?? 'var(--text-secondary)' },
  });
}

export function FolderArt({ list, paper, mini, children, shared = Boolean(list.publicShareId) }: {
  list: OwnList; paper?: Partial<Paper>; mini?: boolean; children?: ReactNode; shared?: boolean;
}) {
  return <div className={mini ? 'ml-art ml-mini' : 'ml-art'} style={{ '--list-accent': resolveListColor(list) ?? undefined }}>
    {!mini && <svg className="ml-back" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
      <path d="M0 3 Q0 0 3 0 H30 Q33 0 34 3 L36 7 Q37 9 40 9 H97 Q100 9 100 12 V97 Q100 100 97 100 H3 Q0 100 0 97Z" />
    </svg>}
    {!mini && !!list.paperIds?.length && <div className="ml-paper" aria-hidden>
      {paper && <><span>{getPaperFieldClassification(paper)?.label}</span>
        <div lang={paper.language} title={paper.title}><ScientificText>{paper.title}</ScientificText></div></>}
    </div>}
    <div className="ml-front">
      {!mini && <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
        <path vectorEffect="non-scaling-stroke" d="M0 7 Q0 0 3 0 H33 Q36 0 38 4 L42 10 Q44 13 47 13 H97 Q100 13 100 20 V93 Q100 100 97 100 H3 Q0 100 0 93 Z" />
      </svg>}
      <div className="ml-folder-icons">
        {createElement(getIcon(list.emoji || 'Folder'), { size: 20, 'aria-hidden': true })}
        {!mini && shared && <PublicMark />}
      </div>
      {children}
    </div>
  </div>;
}

export function LibraryIndex({ createdId, query, setQuery, rows, setRows, lists, paperFor, actions, open, create, move, apply, pending }: {
  createdId: string | null; query: string; setQuery: (value: string) => void; rows: boolean; setRows: (rows: boolean) => void;
  lists: OwnList[]; paperFor: (id: string) => Partial<Paper> | undefined;
  actions: (list: OwnList, group?: Set<string>) => React.ComponentProps<typeof ListFolderMenu>['actions'];
  open: (list: OwnList) => void; create: () => void;
  move: (ids: Set<string>, destination: DropPosition) => void;
  apply: (ids: string[], color?: string) => Promise<string[]>; pending: boolean;
}) {
  const [selection, setSelection] = useState<string[] | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const anchor = useRef('');
  const select = (ids: string[] | null) => {
    if (!ids?.includes(anchor.current)) anchor.current = '';
    setSelection(ids);
  };
  const container = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const present = useActivePage();
  const visible = filterFolders(lists, query);
  const filtering = Boolean(query.trim());
  const changeQuery = (value: string) => {
    setQuery(value);
    if (selection) select([]);
  };
  const selected = new Set(visible.filter(list => selection?.includes(list.id)).map(list => list.id));
  const all = selected.size === visible.length && visible.length > 0;
  const draggable = !busy && !filtering && present && visible.length > 1;
  const drag = useLibraryDrag(draggable ? (rows ? 'rows' : 'grid') : null, move, selected);
  const toggle = (id: string, range: boolean) => {
    if (busy) return;
    const next = new Set(selected);
    const start = visible.findIndex(list => list.id === anchor.current);
    const end = visible.findIndex(list => list.id === id);
    if (range && start >= 0) {
      for (const list of visible.slice(Math.min(start, end), Math.max(start, end) + 1)) next.add(list.id);
    } else {
      anchor.current = id;
      if (next.has(id)) next.delete(id);
      else next.add(id);
    }
    select([...next]);
  };
  const submit = async (color?: string) => {
    if (busy || !selected.size) return;
    setBusy(true);
    try {
      const failed = await apply([...selected], color);
      select(failed.length ? failed : null);
      setConfirm(false);
    } finally { setBusy(false); }
  };
  return <div className="ml-index" ref={container} onKeyDown={event => {
    if (busy || confirm || event.target instanceof HTMLInputElement || event.target instanceof Element && event.target.closest('[role="menu"]')) return;
    if (event.key === 'Escape') select(null);
    if (primaryModifier(event) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      select(visible.map(list => list.id));
    }
  }}>
    <LibraryToolbar>
      <div className="ml-toggle">
        <Button size="icon-sm" variant="ghost" aria-label="Grid view" title="Grid view" aria-pressed={!rows} onClick={() => setRows(false)}><SquaresFour /></Button>
        <Button size="icon-sm" variant="ghost" aria-label="List view" title="List view" aria-pressed={rows} onClick={() => setRows(true)}><List /></Button>
      </div>
      {selection ? <>
        <span className="ml-count" role="status">{selected.size} selected</span>
        <Button variant="ghost" size="sm" disabled={busy || !visible.length} onClick={() => select(all ? [] : visible.map(list => list.id))}>{all ? 'Deselect all' : 'Select all'}</Button>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy || !selected.size} aria-label="Change colour"><Palette /><span>Colour</span></Button>} />
          <DropdownMenuContent align="end">{LIST_COLORS.map(color => <DropdownMenuItem key={color} onClick={() => { void submit(color); }}>
            <span className="ml-swatch" style={{ background: 'var(--list-' + color + ')' }} />{color[0].toUpperCase() + color.slice(1)}
          </DropdownMenuItem>)}</DropdownMenuContent>
        </DropdownMenu>
        <Button size="sm" variant="ghost" aria-label="Delete selected lists" disabled={busy || !selected.size} onClick={() => setConfirm(true)}><Trash />Delete</Button>
      </> : null}
      <Button size="sm" variant={selection ? 'default' : 'ghost'} disabled={busy} onClick={() => select(selection ? null : [])}>
        {selection ? 'Done' : <><CheckSquare />Select</>}
      </Button>
      {!selection && <Button size="sm" onClick={create}><Plus />New list</Button>}
    </LibraryToolbar>
    <header ref={useStickyBar()} className="ml-head">
      <h1>My lists</h1>
      <LibrarySearch disabled={busy} label="Search lists" value={query} change={changeQuery} />
    </header>
    <span className="sr-only" role="status">
      {!pending && `${visible.length} ${visible.length === 1 ? 'list' : 'lists'}`}
    </span>
    <div {...drag} className={rows ? 'ml-shelf ml-rows' : 'ml-shelf'}>
      {visible.map(list => {
        const name = list.name || 'Untitled list';
        const checked = selected.has(list.id);
        const menu = busy || (selection && !checked) ? [] : actions(list, checked ? selected : undefined);
        const caption = <div className="ml-caption">
          <h2><button type="button" data-list-id={list.id} title={name} aria-pressed={selection ? checked : undefined}
            aria-keyshortcuts={platformKeys('Shift+F10 Meta+a')} disabled={busy} onKeyDown={event => {
              if (event.key === ' ' && (!selection || event.shiftKey)) { event.preventDefault(); toggle(list.id, event.shiftKey); }
              if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
              const buttons = Array.from(container.current!.querySelectorAll<HTMLButtonElement>('[data-list-id]'));
              const tiles = Array.from(container.current!.querySelectorAll<HTMLElement>('.ml-tile'));
              const columns = tiles.filter(tile => tile.offsetTop === tiles[0].offsetTop).length;
              const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' ? -columns : columns;
              event.preventDefault();
              const target = buttons[buttons.indexOf(event.currentTarget) + step];
              target?.focus();
              if (target && event.shiftKey) { if (!anchor.current) anchor.current = list.id; toggle(target.dataset.listId!, true); }
            }}>{name}</button></h2>
          <FolderInfo list={list} row={rows} />
        </div>;
        const folder = <div className="ml-folder" onClickCapture={event => {
          // On a Mac Control-click is the secondary click, so it belongs to the folder's menu.
          if (!primaryModifier(event) && (event.ctrlKey || (!selection && !event.shiftKey))) return;
          event.stopPropagation();
          if (event.detail < 2) toggle(list.id, event.shiftKey);
        }}>
          <FolderArt list={list} paper={list.paperIds?.[0] ? paperFor(list.paperIds[0]) : undefined} mini={rows}>
            {!rows && caption}
          </FolderArt>
          {rows && caption}
          {rows && list.publicShareId && <PublicMark />}
          {selection && <span className="ml-check" aria-hidden>{checked && <Check weight="bold" />}</span>}
        </div>;
        return <motion.div key={list.id} className="ml-tile" data-reorder-id={draggable ? list.id : undefined} layout={present && !reduce ? 'position' : false}
          transition={{ duration: .19, ease: [.23, 1, .32, 1] }} data-new={createdId === list.id || undefined} data-selected={checked || undefined}>
          <ListFolderMenu selecting={Boolean(selection)} folder={folder} name={name} actions={menu} onOpenList={() => open(list)} />
          {!selection && <DropdownMenu>
              <DropdownMenuTrigger render={<Button className="ml-more" variant="ghost" size="icon-sm" aria-label={'Actions for ' + name}><DotsThree weight="bold" /></Button>} />
              <DropdownMenuContent align="end"><FolderMenuItems actions={menu} /></DropdownMenuContent>
            </DropdownMenu>}
        </motion.div>;
      })}
    </div>
    {!visible.length && !pending && <div className="ml-empty"><SquaresFour size={28} aria-hidden /><h2>{filtering ? 'No matching lists' : 'No lists yet'}</h2>
      {!filtering && <p>Collect papers by project, course or topic.</p>}
      <Button variant={filtering ? 'outline' : 'default'} onClick={filtering ? () => {
        changeQuery('');
        container.current?.querySelector<HTMLInputElement>('input[type=search]')?.focus();
      } : create}>{filtering ? 'Show all lists' : 'Create your first list'}</Button></div>}
    <AlertDialog open={confirm} onOpenChange={next => { if (!busy) setConfirm(next); }}>
      <AlertDialogContent className="ml-confirm">
        <AlertDialogTitle>Delete {selected.size} {selected.size === 1 ? 'list' : 'lists'}?</AlertDialogTitle>
        <AlertDialogDescription>Saved papers, notes and tags stay in your library. Public links will stop working. Undo restores the lists privately.</AlertDialogDescription>
        <div className="ml-buttons"><AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={busy} onClick={() => { void submit(); }}>{busy ? 'Deleting…' : 'Delete'}</Button></div>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}

export function PaperTools({ filter, change, count, notes, tags, matches, loading }: {
  filter: PaperFilter; change: (filter: PaperFilter) => void; count: number | null; notes: number;
  tags: Map<string, number>; matches: number; loading: boolean;
}) {
  const clean = !filter.tag && !filter.query.trim();
  const noNotes = filter.notes && !notes && clean;
  const bar = useStickyBar();
  const { locale } = useLanguage();
  const clear = (all: boolean) => {
    change({ ...(all ? initialFilter : filter), query: '', tag: '', sort: filter.sort });
    bar.current?.querySelector<HTMLInputElement>('input[type=search]')?.focus();
  };
  return <>
    <div ref={bar} className="ml-tools">
      <Tabs value={filter.notes ? 'notes' : 'all'} onValueChange={value => change({ ...filter, notes: value === 'notes' })}>
        <TabsList activateOnFocus aria-label="Papers">
          <TabsTrigger value="all">All papers <span>{count?.toLocaleString(locale)}</span></TabsTrigger>
          <TabsTrigger value="notes">With notes <span>{count === null ? null : notes.toLocaleString(locale)}</span></TabsTrigger>
        </TabsList>
      </Tabs>
      <LibrarySearch label="Search this list" value={filter.query} change={query => change({ ...filter, query })} />
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button size="sm" variant="outline" aria-label={filter.tag ? 'Filter by tag, ' + filter.tag : 'Tags'}>
          <Tag /><span>{filter.tag || 'Tags'}</span><CaretDown /></Button>} />
        <DropdownMenuContent className="ml-tag-menu" align="end" aria-label="Filter by tag">
          <DropdownMenuItem onClick={() => change({ ...filter, tag: '' })}>All tags {!filter.tag && <Check />}</DropdownMenuItem>
          {[...tags].sort(([a],[b]) => a.localeCompare(b)).map(([tag, total]) =>
            <DropdownMenuItem key={tag} onClick={() => change({ ...filter, tag: tag === filter.tag ? '' : tag })}>
              <span>{tag}</span><span className="ml-count">{total.toLocaleString(locale)}</span>{tag === filter.tag && <Check />}
            </DropdownMenuItem>)}
          {!tags.size && <DropdownMenuItem disabled>No tags yet</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button size="sm" variant="outline" aria-label={'Sort by ' + filter.sort}>
          <SortAscending />{filter.sort === initialFilter.sort ? 'Sort' : filter.sort}<CaretDown /></Button>} />
        <DropdownMenuContent align="end" aria-label="Sort papers">
          {['List order', 'Newest first', 'Oldest first', 'Title'].map(sort =>
            <DropdownMenuItem key={sort} onClick={() => change({ ...filter, sort })}>{sort}{sort === filter.sort && <Check />}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    {!clean && <div className="ml-results"><span role="status">{count !== null && `${matches.toLocaleString(locale)} of ${count.toLocaleString(locale)} ${count === 1 ? 'paper' : 'papers'}`}</span>
      <Button variant="ghost" size="sm" onClick={() => clear(false)}><X />Clear filters</Button></div>}
    {!matches && count !== null && count > 0 && !loading && <div className="ml-empty" role="status">
      {noNotes ? <NotePencil size={32} aria-hidden /> : <MagnifyingGlass size={32} aria-hidden />}
      <h2>{noNotes ? 'No notes yet' : 'No matching papers'}</h2>
      {noNotes && <p>Open a paper’s menu and choose Edit note and tags.</p>}
      <Button variant="outline" onClick={() => clear(true)}>Show all papers</Button>
    </div>}
  </>;
}

export function PaperAnnotation({ note, tags, filter, change, edit }: {
  note?: string; tags?: string[]; filter: PaperFilter; change: (filter: PaperFilter) => void; edit: () => void;
}) {
  const menu = useDesktopMenu();
  const editItem = (afterClose: (action: () => void) => void) => (
    <ContextMenuItem aria-keyshortcuts="Meta+E" onClick={() => afterClose(edit)}>
      <NotePencil size={15} />Edit note and tags
    </ContextMenuItem>
  );
  return <>
    {note && <div className={filter.notes ? 'ml-note ml-full' : 'ml-note'} {...menu('Note actions', (_, afterClose) => (
      <>
        {editItem(afterClose)}
        <ContextMenuCopy value={note}>Copy note</ContextMenuCopy>
      </>
    ))}>
      <Button variant="ghost" size="icon-sm" aria-label="Edit private note" title="Edit note and tags"
        onClick={event => { event.stopPropagation(); edit(); }}>
        <NotePencil size={15} aria-hidden />
      </Button>
      <p><span className="sr-only">Private note</span><ScientificText source="note">{note}</ScientificText></p>
    </div>}
    {!!tags?.length && <div className="ml-tags"><Tag size={14} aria-hidden />
      {tags.map(tag => <button key={tag} type="button" aria-pressed={filter.tag === tag}
        {...menu('Tag actions', (trigger, afterClose) => (
          <>
            <ContextMenuItem aria-keyshortcuts="Meta+F" onClick={() => trigger.click()}>
              <Tag size={15} />{filter.tag === tag ? 'Clear tag filter' : 'Filter by tag'}
            </ContextMenuItem>
            {editItem(afterClose)}
            <ContextMenuCopy value={tag}>Copy tag</ContextMenuCopy>
          </>
        ))}
        onClick={event => { event.stopPropagation(); change({ ...filter, tag: filter.tag === tag ? '' : tag }); }}>{tag}</button>)}
    </div>}
  </>;
}
