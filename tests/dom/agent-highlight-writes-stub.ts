/**
 * `user-highlight-service.ts` for the passage-annotation tests (see `component-modules.ts`):
 * the reader's own writes go to the real service, which the Firebase stub refuses, while
 * each write and take-back of the agent's waits for the test to answer it.
 */
import type { HighlightInput, HighlightReadStatus, UserHighlight } from '../../src/services/user-highlight-service.ts';

export {
  buildHighlightId,
  listUserHighlights,
  MAX_HIGHLIGHTS_PER_PAPER,
  normalizeUserHighlight,
  recolorUserHighlight,
  removeUserHighlight,
  saveAnswerHighlight,
  saveUserHighlight,
} from '../../src/services/user-highlight-service.ts';

export const highlightWatches: Array<{ uid: string; paperId: string; receive: (rows: UserHighlight[], status: HighlightReadStatus) => void; active: boolean }> = [];

export function watchDesktopHighlights(uid: string, paperId: string, receive: (rows: UserHighlight[], status: HighlightReadStatus) => void) {
  const watch = { uid, paperId, receive, active: true };
  highlightWatches.push(watch);
  receive([], 'checking');
  return () => { watch.active = false; };
}

type AgentSave = { saved: UserHighlight; refused?: never } | { saved: null; refused: boolean };

/** The agent's writes in the order they were made, each with the function that answers it. */
export const agentSaves: Array<{ input: HighlightInput; answer: (outcome: AgentSave) => void }> = [];
/** What was taken back from the account, and what was written back in its place. */
export const agentRemovals: Array<{ id: string; restore?: HighlightInput }> = [];

export function saveAgentHighlight(_uid: string, input: HighlightInput) {
  return new Promise<AgentSave>((resolve) => { agentSaves.push({ input, answer: resolve }); });
}

export function removeAgentHighlight(_uid: string, id: string, _paperId: string, { restore }: { restore?: HighlightInput } = {}) {
  agentRemovals.push({ id, ...(restore ? { restore } : {}) });
  return Promise.resolve('removed' as const);
}
