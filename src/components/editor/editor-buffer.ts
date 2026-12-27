import type { EditorFile } from '../../models/latex-editor.ts';

/**
 * A text file as the editor holds it: the text and revision last read or written (`saved`,
 * `revision`), the text in the editor now (`current`), and the reader's drafts set aside for newer
 * versions, newest first. A draft stays until the reader brings it back: saving keeps it.
 */
export type EditorBuffer = { saved: string; current: string; revision: string; asides: string[] };

/** The buffer with `text` set aside as its newest draft (none twice). */
export function setAside(buffer: EditorBuffer, text: string): string[] {
  return [text, ...buffer.asides.filter(item => item !== text)];
}

/** What the editor does with a file once native code has answered a write of `sent`. */
export type WriteOutcome =
  /** Saved as sent, or merged with no typing since: the editor shows `show` when the text changed. */
  | { kind: 'saved'; buffer: EditorBuffer; show: string | null }
  /**
   * Others' edits were merged into the write while the reader kept typing. The typing was made
   * against the text sent, so it cannot be saved over the merged revision without losing their
   * edits: the file becomes a conflict, the reader's text stays in the editor, and nothing is saved
   * until they choose (loading the merged version sets their text aside).
   */
  | { kind: 'conflict'; buffer: EditorBuffer };

/**
 * Settles a write. Live with Overleaf, native code rebases the write onto collaborators' edits, so
 * the text it returns can differ from what was sent.
 */
export function settleWrite(buffer: EditorBuffer, sent: string, written: EditorFile): WriteOutcome {
  const typedOn = buffer.current !== sent;
  const merged = written.content !== sent;
  if (typedOn && merged) {
    return { kind: 'conflict', buffer: { saved: written.content, current: buffer.current, revision: written.revision, asides: buffer.asides } };
  }
  const current = typedOn ? buffer.current : written.content;
  return {
    kind: 'saved',
    buffer: { saved: written.content, current, revision: written.revision, asides: buffer.asides },
    show: !typedOn && merged ? written.content : null,
  };
}
