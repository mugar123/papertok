import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { closeSearchPanel, getSearchQuery, openSearchPanel, type SearchQuery } from '@codemirror/search';
import { Prec, StateEffect, type EditorState } from '@codemirror/state';
import { EditorView, type Command, type Panel, type ViewUpdate } from '@codemirror/view';
import { FindBar } from './latex-find-bar.tsx';

/** The count stops here and says "1000+"; CodeMirror's Select all refuses past the same number. */
const COUNT_LIMIT = 1000;

/**
 * Past this many characters the bar does not count. A word that is not in the file is looked for
 * through all of it, about 80ms a megabyte, and the count runs on every key; 200,000 characters
 * keeps that near a frame while holding a long paper. Find and Replace still work past it.
 */
const COUNT_DOCUMENT_LIMIT = 200_000;

/** Asks an open panel to show its replace row and move focus to it. */
const revealReplace = StateEffect.define<null>();

/** How many matches the query has, and which one the selection is on. */
type FindCount =
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 'uncounted' }
  | { kind: 'matches'; total: number; capped: boolean; current: number | null };

/**
 * What the bar draws: the query, whether the file takes edits, the count and its words. `notice`
 * is what an explicit command found in a file too long to count, until the query, the text or
 * the selection changes.
 */
export type FindSnapshot = { query: SearchQuery; readOnly: boolean; count: FindCount; label: string; notice: string | null; reveal: number };

/** The panel as the bar sees it: a store of snapshots, and whether the bar should take the caret. */
export type FindStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => FindSnapshot;
  /** True once after the panel opened from the text, so the bar's query field takes the caret. */
  claimFocus: () => boolean;
  /** A move or a replace found nothing in a file too long to count. */
  reportMiss: () => void;
  /** CodeMirror refused Select all in a file too long to count: says whether there was none or too many. */
  reportSelectRefused: () => void;
};

type Range = { from: number; to: number };

/** The fields that decide what matches; the replacement text does not. */
function searchKey(query: SearchQuery) {
  return JSON.stringify([query.search, query.caseSensitive, query.regexp, query.wholeWord, query.literal]);
}

function findMatches(state: EditorState, query: SearchQuery): { ranges: Range[]; capped: boolean } | null {
  if (!query.valid || state.doc.length > COUNT_DOCUMENT_LIMIT) return null;
  const ranges: Range[] = [];
  const cursor = query.getCursor(state);
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    if (ranges.length === COUNT_LIMIT) return { ranges, capped: true };
    ranges.push(next.value);
  }
  return { ranges, capped: false };
}

/** What the count says, in words for the screen and for a screen reader alike. */
function countLabel(count: FindCount): string {
  if (count.kind === 'empty' || count.kind === 'uncounted') return '';
  if (count.kind === 'invalid') return 'Invalid pattern';
  const total = `${count.total}${count.capped ? '+' : ''}`;
  if (count.total === 0) return 'No matches';
  if (count.current !== null) return `${count.current} of ${total}`;
  return count.total === 1 && !count.capped ? '1 match' : `${total} matches`;
}

/**
 * The editor's find and replace bar, drawn with the app's controls in place of CodeMirror's form.
 * CodeMirror keeps the query, the matches and every command; the bar shows them and writes the
 * query back, so its keys (Mod-f, Mod-g, F3, Escape) and its announcements stay CodeMirror's own.
 */
class FindPanel implements Panel, FindStore {
  readonly dom = document.createElement('div');
  readonly top = true;
  private readonly view: EditorView;
  private readonly root: Root;
  private readonly listeners = new Set<() => void>();
  private snapshot: FindSnapshot;
  private matches: { ranges: Range[]; capped: boolean } | null;
  private matchesKey: string;
  private focusWanted = false;

  constructor(view: EditorView) {
    this.view = view;
    this.dom.className = 'le-find';
    const query = getSearchQuery(view.state);
    this.matches = findMatches(view.state, query);
    this.matchesKey = searchKey(query);
    const count = this.count(view.state, query);
    this.snapshot = { query, readOnly: view.state.readOnly, count, label: countLabel(count), notice: null, reveal: 0 };
    // CodeMirror can build the panel while React commits another tree (a file swapped in with its
    // bar open), so the bar renders on React's schedule and takes the caret when it mounts.
    this.root = createRoot(this.dom);
    this.root.render(createElement(FindBar, { view, store: this }));
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly getSnapshot = () => this.snapshot;

  readonly claimFocus = () => {
    const wanted = this.focusWanted;
    this.focusWanted = false;
    return wanted;
  };

  private notify(notice: string) {
    this.snapshot = { ...this.snapshot, notice, label: notice };
    this.listeners.forEach(listener => listener());
  }

  readonly reportMiss = () => { this.notify('No matches'); };

  // Asked for, so the whole file is read once, up to one match past what CodeMirror selects.
  readonly reportSelectRefused = () => {
    const cursor = this.snapshot.query.getCursor(this.view.state);
    let found = 0;
    for (let next = cursor.next(); !next.done && found <= COUNT_LIMIT; next = cursor.next()) found++;
    this.notify(found === 0 ? 'No matches' : `Over ${COUNT_LIMIT} matches: narrow the search to select them`);
  };

  private count(state: EditorState, query: SearchQuery): FindCount {
    if (!query.search) return { kind: 'empty' };
    if (!query.valid) return { kind: 'invalid' };
    if (!this.matches) return { kind: 'uncounted' };
    const { main } = state.selection;
    const index = this.matches.ranges.findIndex(range => range.from === main.from && range.to === main.to);
    return { kind: 'matches', total: this.matches.ranges.length, capped: this.matches.capped, current: index < 0 ? null : index + 1 };
  }

  update(update: ViewUpdate) {
    const query = getSearchQuery(update.state);
    const key = searchKey(query);
    const reveal = update.transactions.some(transaction => transaction.effects.some(effect => effect.is(revealReplace)));
    const readOnly = update.state.readOnly;
    if (query.eq(this.snapshot.query) && !update.docChanged && !update.selectionSet && !reveal && readOnly === this.snapshot.readOnly) return;
    // A build or a pull can lock the file while the caret is on the replace toggle or in the
    // replace row, which then go: the caret moves to the query before it is lost to the page.
    const active = this.dom.ownerDocument.activeElement;
    if (readOnly && !this.snapshot.readOnly && active && this.dom.contains(active) && active.closest('.le-find-reveal, .le-find-replace')) {
      this.dom.querySelector<HTMLInputElement>('[main-field]')?.focus();
    }
    // Only the text and the fields that decide a match need a new search; a replacement does not.
    if (key !== this.matchesKey || update.docChanged) {
      this.matches = findMatches(update.state, query);
      this.matchesKey = key;
    }
    const count = this.count(update.state, query);
    this.snapshot = { query, readOnly, count, label: countLabel(count), notice: null, reveal: this.snapshot.reveal + (reveal ? 1 : 0) };
    this.listeners.forEach(listener => listener());
  }

  mount() {
    // Opened from the text (Mod-f), the query takes the caret; a file swapped back in with its bar
    // open leaves the caret where the reader put it.
    if (!this.view.hasFocus) return;
    const field = this.dom.querySelector<HTMLInputElement>('[main-field]');
    if (field) {
      field.focus();
      field.select();
    } else {
      this.focusWanted = true;
    }
  }

  destroy() {
    // CodeMirror removes the panel while its own close button is still handling the click.
    queueMicrotask(() => this.root.unmount());
  }
}

/** The panel CodeMirror's `search` extension builds when it opens (latex-extensions.ts). */
export function createFindPanel(view: EditorView): Panel {
  return new FindPanel(view);
}

/** Mod-Alt-f: opens the bar with its replace row showing and the caret in it. */
export const openFindReplace: Command = view => {
  if (view.state.readOnly) return openSearchPanel(view);
  openSearchPanel(view);
  view.dispatch({ effects: revealReplace.of(null) });
  return true;
};

/**
 * The editor sits in the reader's dialog, which closes on any Escape that reaches the document. An
 * Escape in the text that closes Find stops there, so the reader stays open; with Find closed the
 * key goes on as before. The bar does the same for its own fields (latex-find-bar.tsx). It is not
 * a key binding: CodeMirror merges bindings for one key, and its Escape that collapses a selection
 * would then stop the reader's Escape too.
 */
export const closeFindOnEscape = Prec.highest(EditorView.domEventHandlers({
  keydown(event, view) {
    if (event.key !== 'Escape' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    if (!closeSearchPanel(view)) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  },
}));
