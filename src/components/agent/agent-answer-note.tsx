import { useId, useRef, useState } from 'react';
import { Swap } from './swap.tsx';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import type { AgentNoteLocation } from '../../models/agent-bridge.ts';
import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';
import { MAX_NOTE_LENGTH, type AgentPassage } from '../../models/reader-passage.ts';
import type { ReadingLevel } from '../../utils/user-settings.ts';
import type { HighlightReadStatus } from '../../services/user-highlight-service.ts';
import { Button } from '../ui/button.tsx';
import { Textarea } from '../ui/textarea.tsx';

export interface AnswerNotes {
  paperKey: string;
  buildId: string | null;
  /** Read-only links to earlier builds of the same text, refreshed for annotations. */
  passageBuilds?: readonly string[];
  summaryLevel?: ReadingLevel;
  passages: readonly PassageAnnotation[];
  answerLimit: string | null;
  readStatus: HighlightReadStatus | null;
  reconnect: () => void;
  save: (passage: AgentPassage, note: string, previous: PassageAnnotation | null, location?: AgentNoteLocation) => Promise<void>;
  show: (note: PassageAnnotation) => void;
  locate?: (passage: AgentPassage, withPointer: boolean) => void;
}

export type AnswerDraft = { text: string; edit: 'editing' | 'submitted' };

export default function AgentAnswerNote({ passage, answer, author, arrived, notes, location, draft, onDraft }: {
  draft: AnswerDraft | null;
  onDraft: (next: AnswerDraft) => void;
  passage: AgentPassage; answer: string; author: string; arrived: boolean; notes: AnswerNotes; location?: AgentNoteLocation;
}) {
  const value = draft?.text ?? answer;
  const edit = draft?.edit ?? 'closed';
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const lengthId = useId();
  const heading = useId();
  const description = useId();
  const summary = passage.summary;
  const previous = notes.passages.find(item => item.kind === 'ai'
    && (!summary || (item.level === summary.level && item.paragraphIndex === summary.paragraphIndex
      && item.endParagraphIndex === summary.endParagraphIndex))
    && item.sectionId === passage.sectionId && item.quote === passage.quote
    && (item.occurrence ?? 0) === (passage.occurrence ?? 0)
    && item.endSectionId === passage.endSectionId && item.endQuote === passage.endQuote);
  const text = value.trim();
  const saved = edit !== 'editing' && previous && !previous.saving && !previous.unsaved && previous.note === text;
  const limit = previous ? null : notes.answerLimit;
  const busy = saving || Boolean(previous?.saving);
  const shorten = !saved && answer.length > MAX_NOTE_LENGTH;
  const editing = useRef<HTMLTextAreaElement>(null);
  const current = notes.buildId === passage.buildId;
  if (!current && !saved) return null;
  const open = edit !== 'closed';
  const save = async () => {
    if (!current || pending.current) return;
    if (open) onDraft({ text: value, edit: 'submitted' });
    pending.current = true;
    setSaving(true);
    try {
      await notes.save(passage, text, previous ?? null, location);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const unavailable = notes.readStatus === 'unavailable';
  const checking = notes.readStatus === 'checking' || notes.readStatus === 'cached';
  const detail = unavailable ? 'Reconnect to check the notes on this passage.'
    : checking ? 'Checking the notes on this passage…'
      : limit ?? (saved ? 'This answer is saved beside the passage.'
        : shorten && !open ? 'Shorten this answer to fit a note. The full answer stays in the chat.'
          : previous ? 'This will replace the AI note on this passage.'
            : 'Keep this answer beside the selected passage.');
  return (
    <div className="ag-item ag-note" role="group" aria-labelledby={heading} aria-busy={busy || undefined} data-new={arrived ? '' : undefined}>
      <NotePencil size={16} className="ag-item-glyph" aria-hidden="true" />
      <div className="ag-item-main">
        <span className="ag-item-name" id={heading}><Swap id={saved ? 'saved' : 'offer'}>{saved ? 'Saved as a note' : 'Keep as a note'}</Swap></span>
        <span className="ag-item-facts" id={description}>{unavailable || checking || limit || shorten || previous ? detail : `${author}, on ${summary ? 'the AI summary' : passage.buildId ? 'My version' : 'Original'}`}</span>
      </div>
      {shorten && open && (
        <>
          <Textarea ref={editing} className="ag-note-field" aria-label="Note from this answer" aria-describedby={lengthId} rows={4}
            value={value} onChange={event => onDraft({ text: event.target.value, edit: 'editing' })} />
          <p className="ag-item-text" id={lengthId} role="status">{text.length > MAX_NOTE_LENGTH
            ? `Shorten the note by ${text.length - MAX_NOTE_LENGTH} characters.`
            : `${text.length} of ${MAX_NOTE_LENGTH} characters`}</p>
        </>
      )}
      <div className="ag-item-act">
        {unavailable
          ? <Button variant="outline" size="sm" onClick={notes.reconnect}>Reconnect to notes</Button>
          : (
            <Button variant="outline" size="sm" focusableWhenDisabled
              aria-describedby={description}
              disabled={busy || checking || Boolean(limit) || !text || (open && text.length > MAX_NOTE_LENGTH)}
              onClick={() => {
                if (saved) notes.show(previous);
                else if (shorten && !open) {
                  onDraft({ text: value, edit: 'editing' });
                  requestAnimationFrame(() => editing.current?.focus());
                } else void save();
              }}>
              {busy ? 'Saving…' : saved ? 'View note' : shorten && !open ? 'Edit before adding as note' : previous ? 'Replace AI note' : 'Add note'}
            </Button>
          )}
      </div>
    </div>
  );
}
