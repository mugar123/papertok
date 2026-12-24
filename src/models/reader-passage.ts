import type { ReadingLevel } from '../utils/user-settings.ts';

/**
 * How long a note may be before it stops being a note. The rules allow 2000; the
 * rail shows this in a 320px column beside the paper, and anything past a few
 * sentences belongs in the paper, not in its margin.
 */
export const MAX_NOTE_LENGTH = 1_200;

export const MAX_QUOTE_LENGTH = 10_000;
export const MAX_SUMMARY_OCCURRENCE = 100;

/** The passage a reader sent to their agent. Multi-block anchors keep both ends.
 * The text for the agent includes everything between them and LaTeX for math. */
export interface AgentPassage {
  sectionId: string;
  quote: string;
  occurrence?: number;
  endSectionId?: string;
  endQuote?: string;
  text?: string;
  buildId: string | null;
  /** A saved summary has its own paragraphs at each reading level. */
  summary?: { level: ReadingLevel; paragraphIndex: number; endParagraphIndex?: number };
}

export const joinedNotes = (notes: readonly (string | null | undefined)[]) => [...new Set(notes.filter(Boolean))].join('\n\n');

/** A new highlight absorbs overlapping notes only when they fit. An exact
 * match shares a storage id, so saving over it must always keep its note.
 * The same note twice is one: a save given up on can have landed. */
export function replacingHighlights<T extends { id: string; note?: string | null }>(
  note: string, overlapped: readonly T[], exact?: T,
) {
  const others = exact ? overlapped.filter(row => row.id !== exact.id) : overlapped;
  const kept = joinedNotes([note, exact?.note]);
  if (kept.length > MAX_NOTE_LENGTH) return null;
  const merged = joinedNotes([note, exact?.note, ...others.map(item => item.note)]);
  return merged.length <= MAX_NOTE_LENGTH ? { note: merged, replaced: others } : { note: kept, replaced: [] };
}
