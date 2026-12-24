import type { Paper } from '../../src/models/paper.ts';

/**
 * `services/editor-library.ts` without native code: the test sets each account's state and
 * reads the refreshes the UI asked for. Entries are synthetic.
 */
type State = { projects: Array<{ paperKey: string; paper: Paper; updatedAt: string }>; status: 'loading' | 'ready' | 'error'; error: string | null };

const LOADING: State = { projects: [], status: 'loading', error: null };
const states = new Map<string, State>();
const listeners = new Set<() => void>();
export const refreshes: string[] = [];

export function setEditorLibraryState(uid: string, state: State) {
  states.set(uid, state);
  for (const listener of listeners) listener();
}

export function resetEditorLibrary() {
  states.clear();
  refreshes.length = 0;
}

export const editorLibrary = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getState: (uid: string) => states.get(uid) ?? LOADING,
  refresh(uid: string) {
    refreshes.push(uid);
    return Promise.resolve();
  },
  remember: () => Promise.resolve(),
};
