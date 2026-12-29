import { useCallback, useSyncExternalStore } from 'react';
import type { EditorScope } from '../../models/latex-editor.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { toastError } from '../ui/toast.ts';
import { editorLibrary } from '../../services/editor-library.ts';

/**
 * The account's edited papers, as the native library holds them (services/editor-library.ts):
 * newest edit first, read from the cache the account's activation already filled, so the
 * sidebar and the Editor page paint what is known on their first frame.
 */
export function useEditorProjects(uid: string) {
  const getSnapshot = useCallback(() => editorLibrary.getState(uid), [uid]);
  return useSyncExternalStore(editorLibrary.subscribe, getSnapshot);
}

export function revealEditorProject(scope: EditorScope) {
  latexEditor.reveal(scope).catch((cause: unknown) =>
    toastError(cause instanceof Error && cause.message ? cause.message : 'The paper’s folder could not be opened.'));
}
