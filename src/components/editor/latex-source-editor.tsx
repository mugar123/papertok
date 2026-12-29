import { useCallback, useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import { Compartment, EditorState, Transaction, type Extension } from '@codemirror/state';
import { history, historyField } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import { EditorView } from '@codemirror/view';
import { latexEditorExtensions, readOnlyExtension, type LatexEditorCommands } from './latex-extensions.ts';
import { sourceChanges } from './source-changes.ts';
import { incomingSource, sourceChangeFeedback } from './source-change-feedback.ts';

/** What the project around the editor can ask of it. */
export type LatexSourceHandle = {
  /** The selection in the open file, in UTF-16 offsets as JavaScript strings count them, or null when nothing is selected. */
  selectionRange: () => { from: number; to: number } | null;
  /** Moves the caret to a line of the open file and scrolls it into view. */
  goToLine: (line: number) => void;
  focus: () => void;
  find: () => void;
  /** Replaces a file's text with what is on disk now, dropping its undo history. */
  reload: (path: string, text: string) => void;
  /** Applies another writer's snapshot, mapping the caret and viewport through its edits. */
  receive: (path: string, text: string) => void;
};

/** Read-only follows the project (a build or a pull holding it), without rebuilding any file's state. */
const access = new Compartment();
const historyReset = new Compartment();
const emptyHistory = EditorState.create({ extensions: history() }).field(historyField);

function prefersReducedMotion() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * The CodeMirror view of one project's files. Each file keeps its own editor state for as long as
 * the project is open, so switching files keeps each one's undo history and caret.
 */
export function LatexSourceEditor({ path, text, readOnly, onChange, onSave, onBuild, handle }: {
  /** The open file's project path; a new path swaps in that file's state. */
  path: string;
  /** The file's text when first opened. Later edits stay in the editor and are reported by `onChange`. */
  text: string;
  readOnly: boolean;
  onChange: (path: string, text: string) => void;
  onSave: () => void;
  onBuild: () => void;
  handle?: Ref<LatexSourceHandle>;
}) {
  const host = useRef<HTMLDivElement | null>(null);
  // Use the host page’s nonce for CodeMirror styles when the page requires one.
  const styleNonce = document.querySelector<HTMLStyleElement>('style[nonce]')?.nonce ?? '';
  const view = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const openFile = useRef<string | null>(null);
  const commands = useRef<LatexEditorCommands>({ save: onSave, build: onBuild });
  useLayoutEffect(() => { commands.current = { save: onSave, build: onBuild }; });
  const changed = useRef(onChange);
  useLayoutEffect(() => { changed.current = onChange; });
  // `text` only seeds a file the first time it opens; from then on the editor owns its text.
  const seed = useRef(text);
  useLayoutEffect(() => { seed.current = text; });

  const createState = useCallback((file: string, doc: string, readOnlyNow: boolean) => EditorState.create({
    doc,
    extensions: [
      EditorView.cspNonce.of(styleNonce),
      latexEditorExtensions({ commands, label: `LaTeX source, ${file}`, reducedMotion: prefersReducedMotion() }),
      access.of(readOnlyExtension(readOnlyNow)),
      historyReset.of([]),
      sourceChangeFeedback,
      EditorView.updateListener.of(update => {
        if (update.docChanged && update.transactions.some(transaction => transaction.docChanged && !transaction.annotation(Transaction.remote))) {
          changed.current(file, update.state.doc.toString());
        }
      }),
    ] satisfies Extension[],
  }), [styleNonce]);
  const locked = useRef(readOnly);
  useLayoutEffect(() => { locked.current = readOnly; });

  useLayoutEffect(() => {
    const parent = host.current;
    if (!parent) return undefined;
    const editor = new EditorView({ parent, extensions: EditorView.cspNonce.of(styleNonce) });
    view.current = editor;
    const kept = states.current;
    return () => {
      editor.destroy();
      view.current = null;
      openFile.current = null;
      kept.clear();
    };
  }, [styleNonce]);

  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (openFile.current === path) {
      editor.dispatch({ effects: access.reconfigure(readOnlyExtension(readOnly)) });
      return;
    }
    if (openFile.current !== null) states.current.set(openFile.current, editor.state);
    const kept = states.current.get(path);
    if (kept) {
      editor.setState(kept);
      editor.dispatch({ effects: access.reconfigure(readOnlyExtension(readOnly)) });
    } else {
      editor.setState(createState(path, seed.current, readOnly));
    }
    openFile.current = path;
  }, [path, readOnly, createState]);

  useImperativeHandle(handle, () => ({
    selectionRange: () => {
      const main = view.current?.state.selection.main;
      return main && !main.empty ? { from: main.from, to: main.to } : null;
    },
    goToLine: (line) => {
      const editor = view.current;
      if (!editor) return;
      const target = editor.state.doc.line(Math.min(Math.max(1, line), editor.state.doc.lines));
      editor.dispatch({ selection: { anchor: target.from }, effects: EditorView.scrollIntoView(target.from, { y: 'center' }) });
      editor.focus();
    },
    focus: () => view.current?.focus(),
    find: () => {
      if (!view.current) return;
      view.current.focus();
      openSearchPanel(view.current);
    },
    reload: (file, doc) => {
      states.current.delete(file);
      const editor = view.current;
      if (editor && openFile.current === file) editor.setState(createState(file, doc, locked.current));
    },
    receive: (file, doc) => {
      const editor = openFile.current === file ? view.current : null;
      const state = editor?.state ?? states.current.get(file);
      if (!state) return;
      const changes = sourceChanges(state.doc.toString(), state.toText(doc).toString());
      if (changes.empty) return;
      const scroll = editor?.scrollSnapshot().map(changes);
      const transaction = state.update({
        changes,
        // As with an explicit reload, undo must not restore a pre-collaboration snapshot.
        effects: [historyReset.reconfigure(historyField.init(() => emptyHistory)), ...(scroll ? [scroll] : []),
          ...(editor ? [EditorView.announce.of(`Source updated in ${file}.`)] : [])],
        annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false), incomingSource.of(Boolean(editor))],
      });
      if (editor) editor.dispatch(transaction);
      else states.current.set(file, transaction.state);
    },
  }), [createState]);

  return <div ref={host} className="le-source" />;
}
