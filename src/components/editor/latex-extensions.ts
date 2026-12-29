import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, insertNewlineKeepIndent } from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { EditorState, type Extension } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { beginEnvironmentClose } from './latex-environments.ts';
import { closeFindOnEscape, createFindPanel, openFindReplace } from './latex-find-panel.ts';
import { latex } from './latex-language.ts';

/**
 * Source colours from the status tints, which keep their text contrast in both themes
 * (variables.css). The page stays one ink: commands and math take the quiet tints, prose stays ink.
 */
const latexHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.definitionKeyword], color: 'var(--tint-blue-fg)' },
  { tag: tags.heading, color: 'var(--text-primary)', fontWeight: '600' },
  { tag: tags.className, color: 'var(--tint-violet-fg)' },
  { tag: [tags.variableName, tags.processingInstruction, tags.number], color: 'var(--tint-violet-fg)' },
  { tag: tags.operator, color: 'var(--text-secondary)' },
  { tag: tags.labelName, color: 'var(--tint-green-fg)' },
  // Keep strings legible where the caret and an incoming edit's washes overlap.
  { tag: tags.quote, color: 'color-mix(in srgb, var(--tint-amber-fg) 90%, var(--text-primary))' },
  { tag: tags.string, color: 'var(--tint-green-fg)' },
  { tag: [tags.comment, tags.meta], color: 'var(--text-tertiary)', fontStyle: 'italic' },
  { tag: tags.bracket, color: 'var(--text-secondary)' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
]);

/**
 * After a `\begin{name}` Enter opens an indented body line and writes the matching `\end{name}`,
 * unless that environment is already closed (latex-environments.ts). Anywhere else it keeps the
 * line's indentation.
 */
function insertLatexNewline(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const { main } = view.state.selection;
  const line = view.state.doc.lineAt(main.from);
  const before = line.text.slice(0, main.from - line.from).replace(/[ \t]+$/, '');
  if (!main.empty || !/\\begin\{[^}]+\}$/.test(before)) return insertNewlineKeepIndent(view);
  const indent = /^\s*/.exec(line.text)?.[0] ?? '';
  const close = beginEnvironmentClose(before, view.state.doc, indent)
    ?? { insert: `\n${indent}  `, cursorOffset: indent.length + 3 };
  const from = line.from + before.length;
  view.dispatch({
    changes: { from, to: main.from, insert: close.insert },
    selection: { anchor: from + close.cursorOffset },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
}

const editorTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--bg-primary)', color: 'var(--text-primary)', fontSize: 'var(--fs-sm)' },
  // Focus belongs to the gutter, so typing does not frame the whole source with a dark box.
  '&.cm-focused': { outline: 'none' },
  '&.cm-focused .cm-gutters': { borderRightColor: 'var(--border-ink)', boxShadow: 'inset -1px 0 var(--border-ink)' },
  '& .cm-content:focus-visible': { outline: 'none', boxShadow: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.65' },
  '.cm-content': { padding: 'var(--space-4) 0', caretColor: 'var(--text-primary)' },
  '.cm-line': { padding: '0 var(--space-4)' },
  '.cm-gutters': { backgroundColor: 'var(--bg-primary)', color: 'var(--text-tertiary)', borderRight: '1px solid var(--border-subtle)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--text-primary) 4%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text-secondary)' },
  '.cm-cursor': { borderLeftColor: 'var(--text-primary)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--accent-primary) 18%, transparent)',
  },
  '.cm-matchingBracket': { backgroundColor: 'transparent', outline: '1px solid var(--border-strong)' },
  '.cm-searchMatch': { backgroundColor: 'var(--tint-amber-bg)', outline: '1px solid var(--tint-amber-line)' },
  // The match the selection is on is the one Replace acts on, so it is framed in the amber ink.
  '.cm-searchMatch.cm-searchMatch-selected': { outline: '1px solid var(--tint-amber-fg)' },
  // The find bar (latex-find-panel.tsx) is a ruled strip of the page, like the file's head above it.
  '.cm-panels': { backgroundColor: 'var(--bg-primary)', color: 'var(--text-primary)', fontFamily: 'var(--font-body)' },
  '.cm-panels-top': { borderBottom: '1px solid var(--border-subtle)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--bg-sunken)', border: '1px solid var(--border-subtle)', color: 'var(--text-secondary)' },
});

/**
 * A file can become read-only while it is open. Keep the text in the tab order
 * in both states so a keyboard reader can scroll and search it.
 */
export function readOnlyExtension(readOnly: boolean): Extension {
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({ tabindex: '0', 'aria-readonly': String(readOnly) }),
  ];
}

/** What the editor's keys do beyond typing: save and build belong to the project around it. */
export type LatexEditorCommands = { save: () => void; build: () => void };

/**
 * What every file's editor state starts with. The editor keeps one state per file, so a file's
 * undo history survives a switch to another file and back (latex-source-editor.tsx).
 */
export function latexEditorExtensions({ commands, label, reducedMotion }: {
  commands: { current: LatexEditorCommands };
  label: string;
  reducedMotion: boolean;
}): Extension[] {
  const run = (name: keyof LatexEditorCommands) => () => { commands.current[name](); return true; };
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    foldGutter(),
    history(),
    drawSelection({ cursorBlinkRate: reducedMotion ? 0 : 1200 }),
    EditorState.allowMultipleSelections.of(true),
    indentUnit.of('  '),
    bracketMatching(),
    closeBrackets(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true, createPanel: createFindPanel }),
    closeFindOnEscape,
    latex(),
    syntaxHighlighting(latexHighlightStyle),
    editorTheme,
    EditorView.lineWrapping,
    // Tab is left to the browser, so the keyboard can always leave the editor (WCAG 2.1.2).
    EditorView.contentAttributes.of({ 'aria-label': label, 'aria-multiline': 'true', spellcheck: 'true', lang: 'en' }),
    keymap.of([
      { key: 'Mod-s', run: run('save'), preventDefault: true },
      { key: 'Mod-Enter', run: run('build'), preventDefault: true },
      { key: 'Enter', run: insertLatexNewline },
      { key: 'Mod-Alt-f', run: openFindReplace, scope: 'editor search-panel', preventDefault: true },
      ...closeBracketsKeymap,
      ...searchKeymap,
      ...foldKeymap,
      ...historyKeymap,
      ...defaultKeymap,
    ]),
  ];
}
