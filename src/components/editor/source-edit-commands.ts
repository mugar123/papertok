import { redo, redoDepth, selectAll, undo, undoDepth } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';

/** CodeMirror owns LaTeX history and selections beyond the lines currently mounted. */
export function sourceEditCommands(field: HTMLElement) {
  const editor = EditorView.findFromDOM(field);
  if (!editor) return null;
  const { state } = editor;
  return {
    undo: { enabled: !state.readOnly && undoDepth(state) > 0, run: () => undo(editor) },
    redo: { enabled: !state.readOnly && redoDepth(state) > 0, run: () => redo(editor) },
    selectAll: { enabled: state.doc.length > 0, run: () => selectAll(editor) },
  };
}
