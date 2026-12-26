import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type SyntheticEvent } from 'react';
import { Sigma } from '@phosphor-icons/react/dist/csr/Sigma';
import { desktopShortcut, platformKeys } from '../../services/desktop.ts';
import { MAX_NOTE_LENGTH } from '../../services/user-highlight-service.ts';
import { getKatex, loadKatex } from '../../utils/katex-loader.ts';
import { splitLatexText } from '../../utils/latex.ts';
import type { NoteDrafts, NotePassage } from '../../utils/note-drafts.ts';
import ScientificText from '../scientific-text.ts';
import { Button } from '../ui/button.tsx';
import { Textarea } from '../ui/textarea.tsx';
import { formulaError, insertFormula, mathKey, toggleMath, type NoteEdit } from './note-math.ts';
import type { PassageFormula } from './passage-clipboard.ts';

/** How long a note rests before a broken formula in it is said: half-typed ones are not errors yet. */
const FORMULA_PAUSE_MS = 600;
/** The counter shows once the note nears the limit its field stops at. */
const COUNT_FROM = MAX_NOTE_LENGTH - 200;

/**
 * The note on a passage, written in its card in Notes. ⌘↩ saves, Escape closes and keeps what was
 * typed (`drafts`), and math typed between `$` signs is shown as it will look.
 */
export function NoteComposer({ drafts, id, passage, savedNote, busy = false, tooLong = false, formulas, onWriting, onSave, onClose }: {
  drafts: NoteDrafts;
  /** The highlight the note is on, saved or to be. */
  id: string;
  passage: NotePassage;
  /** The note the highlight has now, '' for none. Emptying it takes it off. */
  savedNote: string;
  /** The last save has not been answered. */
  busy?: boolean;
  tooLong?: boolean;
  /** The passage's formulas, offered to write into the note. */
  formulas: readonly PassageFormula[];
  /** The focus came into the field, or left it. */
  onWriting: (writing: boolean) => void;
  onSave: (note: string) => void;
  onClose: () => void;
}) {
  const kept = useSyncExternalStore(drafts.subscribe, () => drafts.read(id));
  // With nothing of the reader's in it, the field has the note the account has, also as that changes.
  const draft = kept && kept.note !== kept.base ? kept.note : savedNote;
  const note = draft.trim();
  const messageId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const hasMath = useMemo(() => splitLatexText(draft, 'note').some(chunk => chunk.type !== 'text'), [draft]);
  const [katex, setKatex] = useState(getKatex);
  useEffect(() => {
    if (katex) return undefined;
    let current = true;
    void loadKatex().then(loaded => { if (current && loaded) setKatex(() => loaded); });
    return () => { current = false; };
  }, [katex]);
  const [rested, setRested] = useState(draft);
  useEffect(() => {
    const timer = window.setTimeout(() => setRested(draft), FORMULA_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [draft]);
  const chips = useMemo(() => !katex ? [] : formulas.flatMap(formula => {
    try {
      return [{ ...formula, html: katex.renderToString(formula.tex, { displayMode: formula.display, throwOnError: true, strict: 'ignore', trust: false }) }];
    } catch {
      // A formula the note cannot show (one of the paper's own macros) is not offered.
      return [];
    }
  }).slice(0, 6), [katex, formulas]);
  const broken = katex && rested === draft ? formulaError(katex, draft) : null;
  const same = note === savedNote.trim();
  const changed = savedNote && kept && kept.base !== savedNote && !same;
  // Emptied, the field takes off the note it was opened on, if that is still the one there. The field
  // of a highlight that was not saved tries the highlight again.
  const removes = !note && savedNote !== '' && !changed;
  const marks = !note && !removes && Boolean(kept?.highlight);
  // The note the account has did not fail, whatever was sent before it was typed again.
  const failed = marks || (note && same) ? kept?.highlight : kept?.failed;
  // Words can meet in one note as its passage is adjusted: the field only stops the ones typed.
  const over = note.length > MAX_NOTE_LENGTH;
  const message = [
    tooLong ? 'This selection is too long to save. Shorten it to highlight or add a note.'
      : over ? `Shorten the note to ${MAX_NOTE_LENGTH} characters to save it.`
        : !changed ? failed?.message
          : `${kept.base ? 'This note changed' : 'This passage got a note'} on another device.${note && ' Saving adds yours to it.'}`,
    broken && `Check the formula: ${broken}`,
  ].filter(Boolean).join(' ');
  const disabled = busy || tooLong || over || (!note && !removes && !marks);
  const change = (value: string) => drafts.type(id, value, passage, savedNote);
  const apply = ({ from, to, text, start, end }: NoteEdit) => {
    const node = field.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(from, to);
    // `execCommand` is the only scripted edit a field's undo history keeps.
    if (text || from !== to) {
      const typed = text ? document.execCommand?.('insertText', false, text) : document.execCommand?.('delete');
      if (!typed) {
        node.setRangeText(text, from, to, 'end');
        change(node.value);
      }
    }
    node.setSelectionRange(start, end);
  };
  const submit = (event?: SyntheticEvent) => {
    event?.preventDefault();
    if (!disabled) onSave(note);
  };
  const keys = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    // AltGr reports Control on Windows and must not save.
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.getModifierState('AltGraph')) {
      submit(event);
      return;
    }
    // Alt stays in: a Spanish or German keyboard types `{` with it.
    const node = field.current;
    if (!node || event.target !== node || event.metaKey || event.ctrlKey) return;
    const edit = mathKey(event.key, node.value, node.selectionStart, node.selectionEnd);
    if (!edit) return;
    event.preventDefault();
    apply(edit);
  };
  useEffect(() => () => onWriting(false), [onWriting]);
  return (
    <form className="vn-compose" onSubmit={submit} onKeyDown={keys} onFocus={() => onWriting(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onWriting(false); }}>
      <Textarea
        ref={field}
        rows={3}
        className="vn-compose-field"
        aria-label="Note"
        aria-describedby={message ? messageId : undefined}
        placeholder="Write a note. Put math between $ signs."
        maxLength={MAX_NOTE_LENGTH}
        value={draft}
        onChange={event => change(event.target.value)}
      />
      {/* What goes into the text: math of the reader's own, then the passage's formulas. */}
      <div className="vn-compose-insert">
        <Button type="button" variant="outline" size="sm" title="Write math: $…$"
          onClick={() => {
            const node = field.current;
            if (node) apply(toggleMath(node.value, node.selectionStart, node.selectionEnd));
          }}>
          <Sigma size={14} aria-hidden="true" />Math
        </Button>
        {chips.length > 0 && (
          <div className="vn-formulas" role="group" aria-label="Formulas in the passage">
            {chips.map(chip => (
              <Button key={chip.tex} type="button" variant="outline" size="sm" className="vn-formula" aria-label={`Insert ${chip.tex}`} title="Insert into the note"
                onClick={() => {
                  const node = field.current;
                  if (node) apply(insertFormula(node.value, node.selectionStart, node.selectionEnd, chip));
                }}>
                <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: chip.html }} />
              </Button>
            ))}
          </div>
        )}
      </div>
      {hasMath && (
        <div className="vn-compose-preview">
          <p className="vn-compose-label">Preview</p>
          <ScientificText source="note">{draft}</ScientificText>
        </div>
      )}
      {/* Here before it has anything to say, so that what it says is announced. */}
      <p id={messageId} className="vn-pop-error" role="status">{message}</p>
      <div className="vn-compose-bar">
        {draft.length >= COUNT_FROM && <span className="vn-compose-count">{draft.length}/{MAX_NOTE_LENGTH}</span>}
        <Button type="button" variant="ghost" size="sm" onClick={() => { drafts.cancel(id); onClose(); }}>Cancel</Button>
        <Button type="submit" size="sm" disabled={disabled} aria-keyshortcuts={platformKeys('Meta+Enter')} title={`Save (${desktopShortcut('⌘↩')})`}>
          {removes ? 'Remove note' : marks ? 'Highlight' : savedNote ? 'Save' : 'Save note'}
          <kbd aria-hidden="true">{desktopShortcut('⌘↩')}</kbd>
        </Button>
      </div>
    </form>
  );
}
