import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ArrowDown } from '@phosphor-icons/react/dist/csr/ArrowDown';
import { ArrowUp } from '@phosphor-icons/react/dist/csr/ArrowUp';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { SelectionAll } from '@phosphor-icons/react/dist/csr/SelectionAll';
import { X } from '@phosphor-icons/react/dist/csr/X';
import {
  closeSearchPanel, findNext, findPrevious, replaceAll, replaceNext, SearchQuery, selectMatches, setSearchQuery,
} from '@codemirror/search';
import { runScopeHandlers, type EditorView } from '@codemirror/view';
import { desktopShortcut, platformKeys, primaryModifier } from '../../services/desktop.ts';
import { Button } from '../ui/button.tsx';
import { Toggle } from '../ui/toggle.ts';
import type { FindStore } from './latex-find-panel.ts';

/**
 * The find and replace bar inside CodeMirror's panel (latex-find-panel.ts). Its query is
 * CodeMirror's: the fields write it back and every button runs CodeMirror's own command.
 */
export function FindBar({ view, store }: { view: EditorView; store: FindStore }) {
  const { query, readOnly, count, label, notice, reveal } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [replaceOpen, setReplaceOpen] = useState(() => Boolean(query.replace));
  const replaceField = useRef<HTMLInputElement | null>(null);
  const searchField = useRef<HTMLInputElement | null>(null);
  const ids = useId();
  const countId = `${ids}-count`;
  const replaceId = `${ids}-replace`;
  const showReplace = replaceOpen && !readOnly;
  // A file too long to count is searched on request: its commands stay on, and one that finds
  // nothing says so in the count's place.
  const uncounted = count.kind === 'uncounted';
  const found = uncounted || (count.kind === 'matches' && count.total > 0);
  // CodeMirror selects at most 1000 matches and refuses the rest, so past a counted 1000 it is off.
  const selectable = uncounted || (count.kind === 'matches' && count.total > 0 && !count.capped);
  const run = (command: (target: EditorView) => boolean) => { if (!command(view) && uncounted) store.reportMiss(); };

  const commit = (change: Partial<{ search: string; replace: string; caseSensitive: boolean; regexp: boolean; wholeWord: boolean }>) => {
    const next = new SearchQuery({
      search: query.search, replace: query.replace, caseSensitive: query.caseSensitive,
      regexp: query.regexp, wholeWord: query.wholeWord, literal: query.literal, ...change,
    });
    if (!next.eq(query)) view.dispatch({ effects: setSearchQuery.of(next) });
  };

  // Opened from the text, the query takes the caret once it exists (latex-find-panel.ts).
  useLayoutEffect(() => {
    if (!store.claimFocus()) return;
    searchField.current?.focus();
    searchField.current?.select();
  }, [store]);

  // Mod-Alt-f opens the row and takes the caret there; the toggle only opens it. A new panel
  // starts at no request, so one sent while it was first opening still counts.
  const seenReveal = useRef(0);
  const focusReplace = useRef(false);
  useEffect(() => {
    if (reveal === seenReveal.current) return;
    seenReveal.current = reveal;
    focusReplace.current = true;
    setReplaceOpen(true);
  }, [reveal]);
  useEffect(() => {
    if (!focusReplace.current || !showReplace) return;
    focusReplace.current = false;
    replaceField.current?.focus();
    replaceField.current?.select();
  });

  // Every match becomes a cursor, so the caret goes back to the text to type into them.
  const selectAll = () => {
    if (!selectable) return;
    if (selectMatches(view)) view.focus();
    else if (uncounted) store.reportSelectRefused();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Escape closes the bar and stops: the reader's dialog around the editor would take it too.
    if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (closeSearchPanel(view)) { event.preventDefault(); event.stopPropagation(); }
      return;
    }
    // Mod-f, Mod-g and F3 keep working from inside the bar.
    if (runScopeHandlers(view, event.nativeEvent, 'search-panel')) { event.preventDefault(); return; }
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    if (event.target === searchField.current) {
      event.preventDefault();
      if (event.altKey) selectAll();
      else run(event.shiftKey ? findPrevious : findNext);
    } else if (event.target === replaceField.current) {
      event.preventDefault();
      run(event.altKey && primaryModifier(event) ? replaceAll : replaceNext);
    }
  };

  return (
    // Enter and its modifiers act on the field the caret is in; CodeMirror's panel keys pass through.
    <div className="le-find-bar" role="search" aria-label="Find in source" onKeyDown={onKeyDown} data-replace={showReplace || undefined}>
      {!readOnly && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="le-find-reveal size-7"
          aria-label="Toggle replace"
          aria-expanded={showReplace}
          aria-controls={replaceId}
          aria-keyshortcuts={platformKeys('Meta+Alt+F')}
          title={`Toggle replace (${desktopShortcut('⌥⌘F')})`}
          onClick={() => setReplaceOpen(open => !open)}
        >
          <CaretRight size={14} weight="bold" aria-hidden="true" />
        </Button>
      )}
      <input
        ref={searchField}
        className="le-find-field le-find-search"
        type="text"
        value={query.search}
        placeholder="Find"
        aria-label="Find"
        aria-describedby={label ? countId : undefined}
        aria-invalid={count.kind === 'invalid' || undefined}
        aria-keyshortcuts="Enter Shift+Enter Alt+Enter"
        spellCheck={false}
        autoComplete="off"
        main-field="true"
        onChange={event => commit({ search: event.target.value })}
      />
      <div className="le-find-meta">
        <span id={countId} className="le-find-count" role="status" data-state={count.kind === 'invalid' ? 'invalid' : (notice || (count.kind === 'matches' && !found)) ? 'none' : found ? 'found' : undefined}>
          {label}
        </span>
        <div className="le-find-nav">
          <Button variant="ghost" size="icon-sm" className="size-7" aria-label="Previous match" title={`Previous match (${desktopShortcut('⇧↩')})`} aria-keyshortcuts="Shift+Enter"
            disabled={!found} focusableWhenDisabled onClick={() => run(findPrevious)}>
            <ArrowUp size={15} aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon-sm" className="size-7" aria-label="Next match" title={`Next match (${desktopShortcut('↩')})`} aria-keyshortcuts="Enter"
            disabled={!found} focusableWhenDisabled onClick={() => run(findNext)}>
            <ArrowDown size={15} aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon-sm" className="size-7" aria-label="Select all matches"
            title={count.kind === 'matches' && count.capped ? 'Select all works up to 1000 matches' : `Select all matches (${desktopShortcut('⌥↩')})`} aria-keyshortcuts="Alt+Enter"
            disabled={!selectable} focusableWhenDisabled onClick={selectAll}>
            <SelectionAll size={15} aria-hidden="true" />
          </Button>
        </div>
        <div className="le-find-options" role="group" aria-label="Search options">
          <Toggle variant="outline" size="icon-sm" className="le-find-option" aria-label="Match case" title="Match case"
            pressed={query.caseSensitive} onPressedChange={caseSensitive => commit({ caseSensitive })}>
            <span aria-hidden="true">Aa</span>
          </Toggle>
          <Toggle variant="outline" size="icon-sm" className="le-find-option" aria-label="Regular expression" title="Regular expression"
            pressed={query.regexp} onPressedChange={regexp => commit({ regexp })}>
            <span aria-hidden="true">.*</span>
          </Toggle>
          <Toggle variant="outline" size="icon-sm" className="le-find-option" aria-label="Whole word" title="Whole word"
            pressed={query.wholeWord} onPressedChange={wholeWord => commit({ wholeWord })}>
            <span className="le-find-word" aria-hidden="true">Word</span>
          </Toggle>
        </div>
      </div>
      <Button variant="ghost" size="icon-sm" className="le-find-close size-7" aria-label="Close find" title="Close (Esc)" aria-keyshortcuts="Escape"
        onClick={() => closeSearchPanel(view)}>
        <X size={15} aria-hidden="true" />
      </Button>
      {!readOnly && (
        <div id={replaceId} className="le-find-replace" hidden={!showReplace}>
          <input
            ref={replaceField}
            className="le-find-field"
            type="text"
            value={query.replace}
            placeholder="Replace"
            aria-label="Replace with"
            aria-keyshortcuts={platformKeys('Enter Meta+Alt+Enter')}
            spellCheck={false}
            autoComplete="off"
            onChange={event => commit({ replace: event.target.value })}
          />
          <div className="le-find-replace-actions">
            <Button variant="outline" size="sm" className="h-7" title={`Replace (${desktopShortcut('↩')})`} disabled={!found} focusableWhenDisabled onClick={() => run(replaceNext)}>
              Replace
            </Button>
            <Button variant="outline" size="sm" className="h-7" title={`Replace all (${desktopShortcut('⌥⌘↩')})`} disabled={!found} focusableWhenDisabled onClick={() => run(replaceAll)}>
              Replace all
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
