import type { AgentNoteLocation } from '../../models/agent-bridge.ts';
import type { PendingNoteLocation } from '../../hooks/use-editor-reader-annotations.ts';
import type { AgentPassage } from '../../models/reader-passage.ts';
import { MAX_NOTE_LENGTH } from '../../models/reader-passage.ts';
import { readerContent } from './reader-content.ts';
import { passageEditorAnchor } from '../../utils/passage-editor-anchor.ts';
import { passageClipboardText } from './passage-clipboard.ts';
import type { Paper } from '../../models/paper.ts';
import type { PassageAnnotation, PassageEditorHandle } from '../../hooks/use-passage-annotations.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { isDesktop } from '../../services/desktop.ts';
import { usePassageAnnotations } from '../../hooks/use-passage-annotations.ts';
import { buildHighlightId, FULL_TEXT_LEVEL, HIGHLIGHT_COLORS, highlightColor, normalizeUserHighlight } from '../../services/user-highlight-service.ts';
import type { PassageSelection } from './passage-range.ts';
import type { HighlightColor, UserHighlight } from '../../services/user-highlight-service.ts';
import { annotationRange, blockPassage, blockText, overlapping, passageBlock, passageFromRange, selectedPassage } from './passage-range.ts';
import { newestFirst } from './passage-order.ts';
import type { Band } from './passage-bands.ts';
import { bandPainter } from './passage-bands.ts';
import { lastKnownAIUses, refreshAIUses, subscribeAIUses } from '../../services/paper-rewrite-service.ts';
import { noteDraftsFor, type NotePassage } from '../../utils/note-drafts.ts';
import { readNotesWidth, subscribeNotesWidth } from '../../utils/reader-preferences.ts';
import { actionStart, afterOverlaysSince, toastError, toastForAccount } from '../ui/toast.ts';

const PAINT = 'viewer-passage';
const PENDING = 'viewer-passage-pending';
const ACTIVE = 'viewer-passage-active';
const HOVER = 'viewer-passage-hover';
export const SAVE_ERROR = 'Could not save. Check your connection and try again.';
const notSaved = (what: string) => `Could not ${what}. Check your connection and try again.`;

/** How a save made in the Mac app is told. */
export type SaveSteps = {
  /** What was saved is on the page, before the account answers. */
  onShown?: () => void;
  /**
   * How many saves the reader tried again at once, from a notice. Their answer is said wherever the
   * reader is by then, once for all of them.
   */
  retried?: number;
};

/** What the note's action says on a highlight: the agent's own words are not the reader's note to edit. */
export function noteActionLabel(passage: Pick<PassageAnnotation, 'note' | 'kind'>) {
  return passage.note && passage.kind !== 'agent' ? 'Edit note' : 'Add note';
}

/** The reader's own words on a highlight. */
export const ownNote = ({ kind, note }: Pick<UserHighlight, 'kind' | 'note'>) => kind === 'agent' ? '' : note ?? '';

/** Where a passage's words are, as its highlight keeps them. */
type PassageWords = Pick<PassageAnnotation, 'sectionId' | 'quote' | 'occurrence' | 'endSectionId' | 'endQuote'>;

const sameWords = (item: PassageWords, passage: PassageWords) =>
  item.sectionId === passage.sectionId && item.quote === passage.quote && (item.occurrence ?? 0) === (passage.occurrence ?? 0)
  && item.endSectionId === passage.endSectionId && item.endQuote === passage.endQuote;

export function deleteError(outcome: false | 'changed') {
  return outcome === 'changed'
    ? 'Could not delete this highlight. Check Notes for the latest version and try again.'
    : 'Could not delete. Check your connection and try again.';
}

/** The words of a passage, without their place on the page. */
export function passageWords(passage: PassageSelection): NotePassage {
  return {
    text: isDesktop() ? passageClipboardText(passage.range) : undefined,
    sectionId: passage.sectionId, paragraphIndex: 0, quote: passage.quote, occurrence: passage.occurrence, context: passage.context.slice(0, 4_000),
    ...(passage.endSectionId && passage.endQuote ? { endSectionId: passage.endSectionId, endQuote: passage.endQuote } : {}),
  };
}

export function readerSelection(passage: PassageSelection) {
  return { ...passageWords(passage), anchor: passageEditorAnchor(passage.range.startContainer, passage.anchor) };
}

export function useViewerNotes(paper: Paper, uid: string | null, aiLevel: string, visible = true) {
  const paperId = paper.id || paper.doi || paper.arxivId || '';
  const owner = JSON.stringify([uid, paperId]);
  const [savedWrite, setSavedWrite] = useState<{ owner: string; row: UserHighlight | null }>({ owner, row: null });
  // The editor owns the queue's lifetime. A save that finishes after access ends keeps
  // its note in the account but cannot hand an old location to a new editor session.
  const noteLocations = useRef<Map<string, PendingNoteLocation> | null>(null);
  // The day's AI allowance, from the store the reader and cards share.
  const [seededQuota] = useState(() => lastKnownAIUses(uid));
  const quota = useSyncExternalStore(subscribeAIUses, () => lastKnownAIUses(uid));
  useEffect(() => {
    if (!uid || isDesktop()) return undefined;
    const controller = new AbortController();
    void refreshAIUses(uid, controller.signal);
    return () => controller.abort();
  }, [uid]);
  // Until the worker has answered, a use is assumed to be there: the worker refuses if not.
  const canAsk = quota === null || quota === seededQuota || Boolean(quota.unlimited) || quota.remainingUses > 0;
  const notes = usePassageAnnotations({ uid, paper, paperId, level: FULL_TEXT_LEVEL, aiLevel, language: 'en' });
  const passages = useMemo(() => newestFirst(notes.annotations.filter(item => item.level === FULL_TEXT_LEVEL)), [notes.annotations]);
  // A parked reader can stay mounted under another paper and come back before a write finishes.
  const visit = useRef(0);
  useLayoutEffect(() => () => { visit.current++; }, [owner, visible]);
  /**
   * `retried`: how many saves are answered that the reader was told had failed. That is said wherever
   * the reader is by then, once for all that say the same.
   */
  function startNotice(retried = 0) {
    const startedAt = actionStart();
    const from = visit.current;
    return (message: string, kind: 'success' | 'error') => {
      if (!uid) return;
      const show = () => {
        if (kind === 'error') toastError(message, { startedAt });
        else if (retried > 1) toastForAccount(uid, 'Saved', { type: 'success', id: 'saved-together' });
        else toastForAccount(uid, message, { type: 'success', id: retried ? message : undefined });
      };
      if (retried) show();
      else if (visible) afterOverlaysSince(startedAt, () => { if (visit.current === from) show(); });
    };
  }
  const [origin, setOrigin] = useState<HTMLElement | null>(null);
  const passageEditor = useRef<PassageEditorHandle>(null);
  // The note and the colour of a save that failed, for the editor that reopens on its passage.
  const [failed, setFailed] = useState<{ note: string; color?: HighlightColor } | null>(null);
  // What the Mac app has not saved: notes being written, and saves that failed. Notes lists it.
  const drafts = useMemo(() => noteDraftsFor(uid ?? '', paperId), [uid, paperId]);
  // The passage the reader clicked. `active` is derived against the list, so a deleted one simply drops out.
  const [picked, setPicked] = useState<string | null>(null);
  if (savedWrite.owner !== owner) {
    setSavedWrite({ owner, row: null });
    setOrigin(null);
    setFailed(null);
    setPicked(null);
  }
  const active = passages.some(passage => passage.id === picked) ? picked : null;

  // The reader's highlights where the text on screen has them: a highlight made on another edition
  // is found by its words (`sourcePassage`).
  const shownAt = (list: PassageAnnotation[], root: Element | null | undefined) => list.map(item => {
    const range = item.sourcePassage && root ? annotationRange(root, item) : null;
    const shown = range && root ? passageFromRange(root, range) : null;
    return shown ? { ...item, sectionId: shown.sectionId, quote: shown.quote, occurrence: shown.occurrence, endSectionId: shown.endSectionId, endQuote: shown.endQuote } : item;
  });
  /** The highlight a new one of this passage is written over, and the reader's own it runs into, which it replaces. */
  const meets = (passage: PassageWords, visiblePassages: PassageAnnotation[], root: Element | null | undefined) => {
    // Only a passage inside one block replaces the highlights it overlaps there.
    const block = !passage.endSectionId && root?.querySelector(`[data-passage="${CSS.escape(passage.sectionId)}"]`);
    const located = shownAt(visiblePassages, root);
    return {
      existingId: located.find(item => item.sourcePassage && item.kind !== 'ai' && sameWords(item, passage))?.id,
      overlaps: block
        ? overlapping(blockText(block), passage, located.filter(item => item.kind === 'user' && item.sectionId === passage.sectionId && !item.endSectionId))
        : [],
    };
  };
  /** The id a highlight of this passage has once saved. One too long to save goes by its words until it is shortened. */
  const idFor = ({ sectionId, quote, occurrence, endSectionId, endQuote }: PassageWords) => {
    const row = normalizeUserHighlight({ paperId, level: FULL_TEXT_LEVEL, language: 'en', sectionId, paragraphIndex: 0, quote, occurrence, ...(endSectionId && { endSectionId, endQuote }), kind: 'user' });
    return row ? buildHighlightId(row) : quote;
  };
  /** The reader's (or their agent's) highlight of exactly these words, among those the text in `root` shows. */
  const highlightOf = (passage: PassageWords, visiblePassages: PassageAnnotation[], root: Element | null) => {
    const id = idFor(passage);
    const found = shownAt(visiblePassages, root && readerContent(root)).find(item => item.kind !== 'ai' && (item.id === id || sameWords(item, passage)));
    return found && visiblePassages.find(item => item.id === found.id);
  };

  const pickPassage = (passage: PassageSelection | null, from: HTMLElement | null) => {
    if (!passage) return;
    setFailed(null);
    setOrigin(from);
    notes.begin(readerSelection(passage));
  };
  const pick = (root: HTMLElement | null) => pickPassage(root && selectedPassage(root), root);
  const pickBlock = (block: HTMLElement) => pickPassage(blockPassage(block), block);
  // A selection over the reader's own highlights replaces them, keeping their notes.
  const save = async (note: string, color?: HighlightColor, visiblePassages = passages, direct?: PassageSelection) => {
    if (direct && (!direct.range.startContainer.isConnected || !direct.range.endContainer.isConnected || direct.range.collapsed)) return;
    const selected = direct && readerSelection(direct);
    const passage = selected ?? notes.pending;
    const source = direct ? passageBlock(direct.range.startContainer) : origin;
    const scroll = source?.closest('.ft-scroll');
    // The mark is on the page before its write is answered (use-passage-annotations.ts). The
    // selection and the focus are settled then: after the answer they could be a later passage's.
    const shown = () => {
      window.getSelection()?.removeAllRanges();
      if (direct) {
        setOrigin(source);
        setFailed(null);
      }
      source?.focus({ preventScroll: true });
    };
    const notify = startNotice();
    const edit = { ...(passage && meets(passage, visiblePassages, scroll && readerContent(scroll))), selected, onLateSave: () => {
      setFailed(null);
      passageEditor.current?.finishSave(note, color);
    } };
    const { saved, failed: why, message } = note
      ? await notes.saveNote(note, color, shown, edit)
      : await notes.highlight(color, shown, edit);
    if (saved) setSavedWrite(current => current.owner === owner ? { owner, row: saved } : current);
    if (message) { notify(message, 'error'); return; }
    if (saved) {
      notify(note ? 'Note saved' : 'Highlight saved', 'success');
      return;
    }
    // The editor is open on this passage again and says so itself; if the reader is already
    // on another passage, that editor is left alone and a notice says what was lost.
    if (why === 'reopened') setFailed({ note, color });
    else if (why === 'elsewhere') notify(SAVE_ERROR, 'error');
  };

  const dismiss = () => {
    setFailed(null);
    notes.dismiss();
  };

  /**
   * Highlights a passage in the Mac app, with a note or without one. What the account does not take
   * waits in `drafts`. `shownAs`: the passage as the version on screen has it. `quiet`: the reader
   * watched the mark land, as with the highlighter, and needs no notice of it.
   */
  const mark = async (passage: NotePassage, note: string, color: HighlightColor, { shownAs = passage, visiblePassages, root, quiet, onShown, retried }: SaveSteps & {
    shownAs?: NotePassage; visiblePassages: PassageAnnotation[]; root: Element | null; quiet?: boolean;
  }) => {
    const over = meets(shownAs, visiblePassages, root && readerContent(root));
    const id = idFor(passage);
    const row = passages.find(item => item.id === (over.existingId ?? id));
    const notify = startNotice(retried);
    // Its words go above a note already there, which they were not written over.
    const base = note || !row ? '' : ownNote(row);
    const highlight = drafts.read(id)?.highlight;
    const shown = () => {
      // A highlight alone leaves a note being written on its words to be saved.
      drafts.land(id, note, note || base);
      onShown?.();
    };
    const edit = { ...over, selected: passage, onLateSave: (landed: UserHighlight) => {
      // The reader was told that it was not saved, and can have thrown it away since.
      if (drafts.land(id, note, ownNote(landed), true)) startNotice(1)(`Your ${note ? 'note' : 'highlight'} was saved after all.`, 'success');
    } };
    const { saved, failed: why, message } = note
      ? await notes.saveNote(note, color, shown, edit)
      : await notes.highlight(color, shown, edit);
    if (saved) {
      setSavedWrite(current => current.owner === owner ? { owner, row: saved } : current);
      if (message) notify(message, 'error');
      else if (!quiet) notify(note ? 'Note saved' : 'Highlight saved', 'success');
    } else if (why) {
      drafts.fail(id, { passage, sent: note, base, message: message ?? notSaved(note ? 'save your note' : 'save your highlight'), color, highlight });
    }
  };

  /** Writes, or with '' takes off, the note of a highlight already saved (the Mac app). */
  const editNote = async (row: PassageAnnotation, passage: NotePassage, note: string, { onShown, retried }: SaveSteps) => {
    const { id } = row;
    const notify = startNotice(retried);
    const { saved, failed: why, message } = await notes.editNote(row, note, () => {
      drafts.land(id, note, note);
      onShown?.();
    }, landed => {
      if (drafts.land(id, note, ownNote(landed), true)) startNotice(1)(`Your note was ${note ? 'saved' : 'removed'} after all.`, 'success');
    });
    if (saved) {
      setSavedWrite(current => current.owner === owner ? { owner, row: saved } : current);
      notify(note ? 'Note saved' : 'Note removed', 'success');
    } else if (why) drafts.fail(id, { passage, sent: note, base: ownNote(row), message: message ?? notSaved(note ? 'save your note' : 'remove your note') });
  };

  const saveAnswer = async (passage: AgentPassage, note: string, previous: PassageAnnotation | null = null, location?: AgentNoteLocation) => {
    const notify = startNotice();
    if (!note.trim() || note.length > MAX_NOTE_LENGTH) return;
    const locations = noteLocations.current;
    const recordSave = (saved: UserHighlight) => {
      if (location) locations?.set(saved.id, { row: saved, location, replacedAt: previous?.createdAt });
      else locations?.delete(saved.id);
      setSavedWrite(current => current.owner === owner ? { owner, row: saved } : current);
    };
    const { saved, failed: why, message } = await notes.saveAnswer({ ...passage, paragraphIndex: 0 }, note.trim(), previous, recordSave);
    if (saved) {
      recordSave(saved);
      notify('Note saved', 'success');
    } else if (why) notify(message ?? SAVE_ERROR, 'error');
  };

  // In the web reader, the annotation service adds its own answer directly.
  const ask = async (question: string) => {
    window.getSelection()?.removeAllRanges();
    origin?.focus({ preventScroll: true });
    const notify = startNotice();
    const answer = await notes.ask(question);
    if (!answer) notify('Could not get an answer. Try again.', 'error');
    else if (answer.unsaved) notify('The answer is in your notes but could not be saved.', 'error');
    else notify('Answer added to the notes', 'success');
  };

  const remove = async (passage: PassageAnnotation) => {
    const notify = startNotice();
    if (noteLocations.current?.get(passage.id)?.row.note === passage.note) noteLocations.current?.delete(passage.id);
    const removed = await notes.remove(passage);
    if (removed === true) notify('Highlight deleted', 'success');
    else notify(deleteError(removed), 'error');
    return removed === true;
  };

  return { ...notes, passages, lastSave: savedWrite.owner === owner ? savedWrite.row : null, noteLocations, picked, active, origin, passageEditor, failed, drafts, pick, pickBlock, pickPassage, pickId: setPicked, idFor, highlightOf, save, mark, editNote, saveAnswer, ask, quota, canAsk, dismiss, remove };
}

/**
 * The stage's style once the reader has dragged the notes' edge: the width they
 * left it at, which viewer-notes.css reads in place of its own. Written on the
 * stage, not on the panel, because the text beside the notes is measured from it.
 */
export function useNotesWidthStyle() {
  const width = useSyncExternalStore(subscribeNotesWidth, readNotesWidth);
  return useMemo(() => (width === null ? undefined : { '--notes-user-w': `${width}px` }), [width]);
}

export function useTouchSelection(root: HTMLElement | null, revision: unknown = null) {
  const [selection, setSelection] = useState<{ root: HTMLElement; revision: unknown; passage: PassageSelection | null } | null>(null);
  useEffect(() => {
    if (!root) return undefined;
    const update = () => {
      setSelection({ root, revision, passage: selectedPassage(root) });
    };
    let timer = window.setTimeout(update);
    const read = () => {
      clearTimeout(timer);
      timer = window.setTimeout(update, 200);
    };
    document.addEventListener('selectionchange', read);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', read);
    };
  }, [root, revision]);
  return selection && selection.root === root && selection.revision === revision ? selection.passage : null;
}

type Painted = Pick<PassageAnnotation, 'sectionId' | 'quote' | 'occurrence' | 'endSectionId' | 'endQuote' | 'sourcePassage'>;

type Marked = Painted & Pick<PassageAnnotation, 'id' | 'color'>;

export function usePaintedPassages(root: HTMLElement | null, passages: Marked[], pending: Painted | null, active: string | null = null, hovered: string | null = null, document: unknown = null) {
  // The Mac app paints the marks and the selection itself (passage-bands.ts); a browser paints them as highlights.
  const banded = isDesktop();
  const painter = usePassageBands(banded ? root : null, passages, pending, active, document);
  useEffect(() => {
    if (!root || banded || typeof CSS === 'undefined' || !('highlights' in CSS)) return undefined;
    const content = readerContent(root);
    const ranges = (list: Painted[]) => list.flatMap((passage) => {
      const range = annotationRange(content, passage);
      return range ? [range] : [];
    });
    const paint = () => {
      for (const color of HIGHLIGHT_COLORS) {
        CSS.highlights.set(`${PAINT}-${color}`, new Highlight(...ranges(passages.filter(passage => highlightColor(passage) === color))));
        // The clicked passage is painted again, darker, above its colour's wash.
        const picked = new Highlight(...ranges(passages.filter(passage => passage.id === active && highlightColor(passage) === color)));
        picked.priority = 2;
        CSS.highlights.set(`${ACTIVE}-${color}`, picked);
        // The one under the pointer a shade darker too, as a click on it opens its note.
        const pointed = new Highlight(...ranges(passages.filter(passage => passage.id === hovered && passage.id !== active && highlightColor(passage) === color)));
        pointed.priority = 1;
        CSS.highlights.set(`${HOVER}-${color}`, pointed);
      }
      CSS.highlights.set(PENDING, new Highlight(...ranges(pending ? [pending] : [])));
      // A formula is drawn in boxes the painted text does not fill, so one a highlight covers takes its colour as a background.
      const covering = passages.map(passage => ({ passage, ranges: ranges([passage]) }));
      for (const formula of content.querySelectorAll<HTMLElement>('.ft-math')) {
        const over = covering.find(({ passage, ranges: found }) => passage.id === active && found.some(range => range.intersectsNode(formula)))
          ?? covering.find(({ ranges: found }) => found.some(range => range.intersectsNode(formula)));
        if (over) formula.dataset.mark = highlightColor(over.passage);
        else delete formula.dataset.mark;
        formula.toggleAttribute('data-mark-active', over?.passage.id === active);
      }
    };
    paint();
    let frame = 0;
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(paint);
    });
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const color of HIGHLIGHT_COLORS) {
        CSS.highlights.delete(`${PAINT}-${color}`);
        CSS.highlights.delete(`${ACTIVE}-${color}`);
        CSS.highlights.delete(`${HOVER}-${color}`);
      }
      CSS.highlights.delete(PENDING);
      for (const formula of content.querySelectorAll<HTMLElement>('.ft-math')) {
        delete formula.dataset.mark;
        formula.removeAttribute('data-mark-active');
      }
    };
  }, [root, banded, passages, pending, active, hovered, document]);
  return painter;
}

function usePassageBands(root: HTMLElement | null, passages: Marked[], pending: Painted | null, active: string | null, document: unknown) {
  const painter = useRef<ReturnType<typeof bandPainter> | null>(null);
  useEffect(() => {
    if (!root) return undefined;
    // Changing the scroller's selection styles makes WebKit lay out every formula again, so the
    // mark is set once and never taken off: a text that goes takes it along, and one kept under a
    // My version shown as its PDF (pdf-viewer.tsx) is painted again when Original comes back.
    root.setAttribute('data-bands', '');
    return undefined;
  }, [root]);
  // Each saved passage's range, found once while the text stays the same: a list that gains one
  // highlight (an agent's, many in a row) does not search the paper again for all the others.
  // When the text changes somewhere (a formula typeset as it comes into view), a found range is
  // kept if it still holds the words it was found on: a live range follows the edits around it,
  // and searching the paper again for every highlight cost most of the frame. The ranges belong
  // to one painted text: another root (the same paper opened again) starts the cache over.
  const ranges = useRef(new Map<string, { range: Range | null; text: string; version: number }>());
  useEffect(() => {
    if (!root) return undefined;
    ranges.current.clear();
    const created = bandPainter(root);
    painter.current = created;
    return () => {
      created.dispose();
      painter.current = null;
    };
  }, [root, document]);
  useEffect(() => {
    if (!root) return;
    const content = readerContent(root);
    painter.current?.show(() => {
      const version = painter.current?.textVersion() ?? -1;
      const cache = ranges.current;
      const bands: Band[] = [];
      const selection = pending && annotationRange(content, pending);
      if (selection) bands.push({ id: 'pending', range: selection, color: 'pending' });
      for (const passage of passages) {
        const key = [passage.id, passage.sectionId, passage.quote, passage.occurrence, passage.endSectionId, passage.endQuote, passage.sourcePassage].join('\u0000');
        let found = cache.get(key);
        if (found && found.version !== version) {
          const still = found.range && !found.range.collapsed && content.contains(found.range.startContainer) && found.range.toString() === found.text;
          found = still ? { ...found, version } : undefined;
        }
        if (!found) {
          const range = annotationRange(content, passage);
          found = { range, text: range?.toString() ?? '', version };
        }
        cache.set(key, found);
        if (found.range) bands.push({ id: passage.id, range: found.range, color: highlightColor(passage) });
      }
      return bands;
    });
  }, [root, passages, pending, document]);
  // The highlight under the pointer is the painter's own (`trackHover`).
  useEffect(() => { painter.current?.emphasize(active); }, [root, active, document]);
  return painter;
}
