import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';
import type { AgentAnnotationAnswer } from '../../models/agent-bridge.ts';
import type { HighlightReadStatus } from '../../services/user-highlight-service.ts';
import { MAX_HIGHLIGHTS_PER_PAPER } from '../../services/user-highlight-service.ts';

// What the open paper answers the reader's agent (use-agent-annotations.ts), apart from finding
// the words (agent-passage.ts) and drawing them in (agent-arrivals.ts).

export const NOT_SIGNED_IN: AgentAnnotationAnswer = { status: 'disabled', message: 'The reader is not signed in, so nothing can be highlighted.' };

/** The highlight was shown, but the reader's account did not keep it, so it was taken off again. */
export const NOT_SAVED: AgentAnnotationAnswer = {
  status: 'not_saved',
  message: 'PaperTok could not save this highlight in the reader’s account, so it was not kept. Tell the reader; do not try again in this answer.',
};

/** The account refused the agent's highlights; every other call of the answer would be refused the same way. */
export const ACCOUNT_REFUSED: AgentAnnotationAnswer = {
  status: 'not_saved',
  message: 'The reader’s account does not accept highlights from you yet, so nothing was highlighted. Tell the reader; do not try again in this answer.',
};

/** A note for the agent's own highlight was not saved; the highlight is as it was. */
export const NOTE_NOT_SAVED: AgentAnnotationAnswer = {
  status: 'not_saved',
  message: 'PaperTok could not save this note in the reader’s account. The highlight is still there, without the note. Tell the reader; do not try again in this answer.',
};

/** On the PDF, a saved highlight whose words do not say where they are printed. */
export const PDF_UNCLEAR = 'The highlight is saved and shows in Text, but its place on the PDF page is not clear. `pdfLines` has the PDF’s lines near it, numbered. If they hold the passage, call the tool again with the same quote and with pdf_first_line and pdf_last_line, the first and last lines of the passage.';
export const PDF_READING = 'The highlight is saved and shows in Text. PaperTok is still reading the PDF and will mark the page when it has.';
export const PDF_PLACED = 'The highlight is on the PDF page now.';
export const PDF_NOT_FOUND = 'The highlight is saved and shows in Text. Its place on the PDF page was not found; tell the reader.';

/** The reader switched the paper to its PDF, before its pages can be marked. */
export const PDF_SHOWN: AgentAnnotationAnswer = {
  status: 'not_full_text',
  message: 'The reader is looking at the paper’s PDF, where nothing can be highlighted yet. Try again in a few seconds; if it still cannot be, ask them to switch to Text.',
};
export const PDF_SHOWN_UNDO = 'Switch to Text to undo highlights.';

/** Why a call cannot be answered before its words are even looked for, or null when it can. */
export function refusalBeforeLocating({ signedIn, readStatus, offline, highlights, accountRefused = false }: {
  signedIn: boolean;
  /** Whether the reader's saved highlights have been read from the server (Mac app); null elsewhere. */
  readStatus: HighlightReadStatus | null;
  offline: boolean;
  /** How many highlights the paper has already. */
  highlights: number;
  /** The account refused one of this answer's highlights already: nothing is drawn only to come off again. */
  accountRefused?: boolean;
}): AgentAnnotationAnswer | null {
  if (!signedIn) return NOT_SIGNED_IN;
  if (accountRefused) return ACCOUNT_REFUSED;
  // Until the server has said which highlights this paper has, a passage the reader highlighted
  // elsewhere could look free and be written over.
  if (readStatus && readStatus !== 'ready') {
    return { status: 'not_ready', message: 'The reader’s highlights are still loading. Try again in a few seconds.' };
  }
  if (offline) return { status: 'offline', message: 'The reader is offline, so nothing can be saved. Tell them, and try again later.' };
  if (highlights >= MAX_HIGHLIGHTS_PER_PAPER) {
    return { status: 'paper_full', message: `This paper already has ${MAX_HIGHLIGHTS_PER_PAPER} highlights, the most it can keep.` };
  }
  return null;
}

/** The answer for a passage that is already highlighted: the agent's own, or the reader's. */
export function alreadyHighlighted({ id, own, section, text }: { id: string; own: boolean; section?: string; text: string }): AgentAnnotationAnswer {
  return {
    status: 'already_highlighted', id, ...(section ? { section } : {}), text,
    message: own ? 'You already highlighted this passage. To add a note to it, call add_note with the same quote.' : 'The reader already highlighted this passage. Leave it as it is.',
  };
}

/** Those of `ids` that are still the agent's highlights; one the reader made their own stays. */
export function agentHighlightIds(passages: readonly Pick<PassageAnnotation, 'id' | 'kind'>[], ids: readonly string[]) {
  return passages.filter(passage => ids.includes(passage.id) && passage.kind === 'agent').map(passage => passage.id);
}

const STILL_LOADING = 'Your highlights in this paper are still loading. Try again in a moment.';

/** Why nothing can be undone yet, or null when it can: the account's copy is checked first, which needs it read and a connection. */
export function refusalBeforeUndo({ readStatus, offline }: { readStatus: HighlightReadStatus | null; offline: boolean }) {
  if (readStatus && readStatus !== 'ready') return STILL_LOADING;
  if (offline) return 'You are offline. Undo needs a connection to check the highlight is still the agent’s.';
  return null;
}

/**
 * What the reader is told about highlights an Undo left: not removed, not in the paper open
 * now (another paper's, or deleted from the notes), or made theirs with a note.
 */
export function keptMessage({ asked, kept, failed, missing }: { asked: number; kept: number; failed: number; missing: number }) {
  if (failed) return asked === 1 ? 'The highlight could not be removed. Try again.' : 'Some highlights could not be removed. Try again.';
  if (missing) return asked === 1 ? 'This highlight is not in the paper open now.' : 'Some of these highlights are not in the paper open now.';
  if (!kept) return undefined;
  if (asked === 1) return 'You wrote a note on this highlight, so it is yours to keep.';
  return kept === 1 ? 'You wrote a note on one of these highlights, so it is yours to keep.' : `You wrote notes on ${kept} of these highlights, so they are yours to keep.`;
}

/**
 * The highlight Go to asks for, or why there is none to go to: the paper's highlights are not
 * read yet, or this one is gone, or it is another paper's. Asked before the view changes, so a
 * paper shown as its PDF stays as it is when there is nothing to show in its text.
 */
export function revealTarget<T extends { id: string }>(passages: readonly T[], id: string, readStatus: HighlightReadStatus | null): { passage: T } | { refused: string } {
  const passage = passages.find(candidate => candidate.id === id);
  if (passage) return { passage };
  return { refused: readStatus && readStatus !== 'ready' ? STILL_LOADING : 'This highlight is no longer in the paper.' };
}
