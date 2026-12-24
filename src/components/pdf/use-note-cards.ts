import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';
import { highlightColor, type HighlightColor } from '../../services/user-highlight-service.ts';
import type { NotePassage, UnsavedNote } from '../../utils/note-drafts.ts';
import { reachable } from '../agent/use-reader-agent-panel.ts';
import type { PassageSelection } from './passage-range.ts';
import { ownNote, passageWords, type SaveSteps, type useViewerNotes } from './use-viewer-notes.ts';

/** The note whose field is open, on a highlight already saved or on words that have none yet. */
type OpenNote = {
  id: string;
  passage: NotePassage;
  /** Where the focus goes when the field closes: the text it was begun in, or null for its card. */
  returnTo: HTMLElement | null;
};

/** Notes covers the text in a window this narrow. */
export const narrowWindow = () => window.matchMedia('(max-width: 719px)').matches;

const wordsOf = ({ sectionId, paragraphIndex, quote, occurrence, endSectionId, endQuote }: PassageAnnotation): NotePassage =>
  ({ sectionId, paragraphIndex, quote, occurrence, ...(endSectionId && { endSectionId, endQuote }) });

/**
 * Writing notes in their cards, in Notes (the Mac app). One field is open at a time. Its words are in
 * `notes.drafts` from the first one typed, as is a save that failed, so leaving the field, Notes or
 * the paper loses nothing: the card stays until it is saved or thrown away.
 */
export function useNoteCards({ notes, passages, inDisplayedBuild, root, ink, listOpen, showList }: {
  notes: ReturnType<typeof useViewerNotes>;
  /** The highlights as the version on screen has them. */
  passages: PassageAnnotation[];
  inDisplayedBuild: (passage: NotePassage) => NotePassage;
  root: HTMLElement | null;
  /** The colour of a new highlight. */
  ink: HighlightColor;
  listOpen: boolean;
  /** Brings the whole list on screen, for a field to open in it. */
  showList: () => void;
}) {
  const { drafts } = notes;
  const unsaved = useSyncExternalStore(drafts.subscribe, drafts.list);
  const [open, setOpen] = useState<OpenNote | null>(null);
  /** The focus is in the field. */
  const [writing, setWriting] = useState(false);
  // The field that takes the focus: one that is only back on screen does not.
  const [asked, setAsked] = useState<{ id: string } | null>(null);
  // A card stays the same one while the words of its passage are adjusted, which changes its id.
  const [keys, setKeys] = useState<ReadonlyMap<string, string>>(() => new Map());
  const keyOf = (id: string) => keys.get(id) ?? id;
  const [opened, setOpened] = useState(drafts);
  if (opened !== drafts) {
    // Another account or paper.
    setOpened(drafts);
    setOpen(null);
  } else if (open && !listOpen) setOpen(null);
  const openId = open?.id;
  // However the field closes, and before its card is painted without it.
  useLayoutEffect(() => openId === undefined ? undefined : () => drafts.leave(openId), [openId, drafts]);

  const saved = open ? passages.find(item => item.id === open.id) : undefined;
  /** The passage of a note that has no highlight yet, as the version on screen has it. */
  const composing = useMemo(() => open && !saved ? inDisplayedBuild(open.passage) : null, [open, saved, inDisplayedBuild]);
  /**
   * What has no card among the saved highlights: the note being begun, and all that was not saved.
   * Those that failed go last, where they were as saved ones, so that none pushes a field down.
   */
  const loose = useMemo(() => {
    const items: UnsavedNote[] = unsaved.filter(item => (item.held || item.id === open?.id) && !passages.some(row => row.id === item.id))
      .map(item => ({ ...item, passage: inDisplayedBuild(item.passage) }))
      .sort((a, b) => Number(Boolean(a.failed)) - Number(Boolean(b.failed)));
    if (open && composing && !items.some(item => item.id === open.id)) items.unshift({ id: open.id, passage: composing, held: false, worded: false });
    return items;
  }, [unsaved, passages, open, composing, inDisplayedBuild]);
  const colorOf = (item: UnsavedNote | undefined) => item?.failed?.color ?? ink;
  const pickedCard = loose.find(item => item.id === notes.picked && item.id !== open?.id);
  const pickedColor = colorOf(pickedCard);
  /** The words the reader went to from their card, marked as the highlight they are not yet. */
  const picked = useMemo(() => pickedCard ? { ...pickedCard.passage, id: pickedCard.id, color: pickedColor } : null, [pickedCard, pickedColor]);

  const list = () => root?.closest('.pdf-stage')?.querySelector<HTMLElement>('#viewer-notes');
  const cardOf = (id: string) => list()?.querySelector<HTMLElement>(`[data-passage-id="${CSS.escape(id)}"]:not([inert])`);
  const focusField = useEffectEvent((id: string) => {
    const field = cardOf(id)?.querySelector('textarea');
    if (!field || field === document.activeElement) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
    field.closest('.vn-item')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  useEffect(() => {
    if (!asked) return undefined;
    // After the menu or popover that asked for the note has given the focus back.
    const timer = window.setTimeout(() => focusField(asked.id));
    return () => window.clearTimeout(timer);
  }, [asked]);
  // What the reader pressed goes with the field, or with the failure tried again. The focus moves to
  // the text the note was begun in, else to its card, else to the title of Notes. A reader who is
  // somewhere else by then stays there.
  const settle = (id: string, returnTo: HTMLElement | null) => {
    flushSync(() => setOpen(current => current?.id === id ? null : current));
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && reachable(active)) return;
    if (returnTo?.isConnected && !narrowWindow()) {
      returnTo.focus({ preventScroll: true });
      return;
    }
    const button = cardOf(id)?.querySelector<HTMLElement>('.vn-card-note');
    (button ?? list()?.querySelector<HTMLElement>('.vn-side-title'))?.focus({ preventScroll: true });
    // A saved note moves its card to the top of the list: the list follows it.
    button?.closest('.vn-item')?.scrollIntoView({ block: 'nearest' });
  };

  // What was not saved can still reach the account: late, with its paper closed or from another device.
  // The rows a paper opens with can be older than that, until the account answers.
  const settleSaved = useEffectEvent((newRows: boolean) => {
    if (notes.readStatus !== 'ready') return;
    for (const { id, held, worded, failed } of unsaved) {
      const kept = held && (newRows || failed) && drafts.read(id);
      const row = kept && notes.passages.find(item => item.id === id && !item.saving);
      if (!kept || !row) continue;
      const note = ownNote(row);
      // Words are the reader's while their field is open.
      const words = worded && id !== openId && kept.note.trim() === note.trim();
      if (words || kept.highlight?.color === highlightColor(row)) drafts.land(id, words ? note.trim() : '', note || kept.base, true);
    }
  });
  useEffect(() => settleSaved(true), [notes.passages, notes.readStatus, openId]);
  // A save can fail with its row already there. What did not fail waits for new rows: the answer to a
  // save that lands late comes before its own, and the note it replaced still looks like the one saved.
  useEffect(() => settleSaved(false), [unsaved]);

  /** The words of a highlight as the account has them, for its note if the highlight goes meanwhile. */
  const storedWords = (row: PassageAnnotation) => wordsOf(notes.passages.find(item => item.id === row.id) ?? row);
  const openField = (id: string, passage: NotePassage, returnTo: HTMLElement | null) => {
    window.getSelection()?.removeAllRanges();
    // It opens on what its card shows.
    if (id !== openId) drafts.leave(id);
    setOpen({ id, passage, returnTo });
    setAsked({ id });
    showList();
  };
  /** Writes the note of a saved highlight. */
  const writeOn = (row: PassageAnnotation, returnTo: HTMLElement | null = null) => {
    notes.pickId(row.id);
    openField(row.id, storedWords(row), returnTo);
  };
  /** Writes a note on words taken in the text. Words already highlighted are written on their highlight. */
  const write = (found: PassageSelection, from: HTMLElement | null) => {
    const row = notes.highlightOf(found, passages, root);
    if (row) {
      writeOn(row, from);
      return;
    }
    const passage = passageWords(found);
    notes.pickId(null);
    openField(notes.idFor(passage), passage, from ?? root);
    // Notes takes its room from the text: the words stay in view.
    if (from && from !== root) requestAnimationFrame(() => from.scrollIntoView?.({ block: 'nearest' }));
  };
  /** Opens the field of a card in Notes, or takes the focus back to it. `returnTo`: the text it was asked for in. */
  const resume = (id: string, returnTo: HTMLElement | null = null) => {
    const row = passages.find(item => item.id === id);
    const kept = drafts.read(id);
    if (open?.id === id) {
      setAsked({ id });
      showList();
    } else if (row) writeOn(row, returnTo);
    else if (kept) {
      notes.pickId(null);
      openField(id, kept.passage, returnTo);
    }
  };
  /** The words of the note being written were stretched or shortened in the text. */
  const adjust = (found: PassageSelection) => {
    if (!open) return;
    const row = notes.highlightOf(found, passages, root);
    const passage = row ? storedWords(row) : passageWords(found);
    const id = row?.id ?? notes.idFor(passage);
    if (id === open.id) return;
    // Words with a card of their own are written on there, with what they already had.
    if (row || drafts.read(id)) setAsked({ id });
    else setKeys(current => new Map(current).set(id, keyOf(open.id)).set(open.id, keyOf(id)));
    drafts.move(open, { id, passage }, row && ownNote(row));
    setOpen({ ...open, id, passage });
    if (row) notes.pickId(id);
  };
  /** Leaves the field. What was written in it stays in its card. */
  const close = () => { if (open) settle(open.id, open.returnTo); };

  const send = (id: string, passage: NotePassage, note: string, steps: SaveSteps) => {
    const row = notes.passages.find(item => item.id === id);
    const own = row ? ownNote(row) : '';
    const kept = drafts.read(id);
    // A card with no words of the reader's stands for the note its highlight has by now, not the one it had.
    const same = note === own.trim() || kept?.note === kept?.base;
    // With no words in it, a card is first the highlight that was not saved.
    const missing = (note ? kept?.failed : kept?.highlight ?? kept?.failed)?.color;
    // The highlight has another note than the one these words were begun on: it came from another
    // device. It stays, under these words, and is not taken off in place of the one that was.
    const theirs = own !== '' && kept?.base !== own;
    if (row && !missing && (same || (theirs && !note))) {
      drafts.settle(id);
      steps.onShown?.();
    } else if (row && (own ? !same && !theirs : !missing)) {
      void notes.editNote(row, passage, note, steps);
    } else {
      void notes.mark(passage, same ? '' : note, missing ?? (row ? highlightColor(row) : ink), {
        shownAs: inDisplayedBuild(passage), visiblePassages: passages, root, ...steps,
      });
    }
  };
  const save = (note: string) => { if (open) send(open.id, open.passage, note, { onShown: close }); };
  const again = (id: string, steps: SaveSteps) => {
    // What was sent, also if its field was emptied since and is still open.
    drafts.leave(id);
    const kept = drafts.read(id);
    if (kept) send(id, kept.passage, kept.note.trim(), steps);
  };
  /** Tries a save again from its card. */
  const retry = (id: string) => again(id, { onShown: () => settle(id, null) });
  /** Throws away what was not saved. Answers the way back. */
  const discard = (id: string) => {
    if (open?.id === id) setOpen(null);
    return drafts.discard(id);
  };

  return {
    drafts, unsaved, loose, keyOf,
    openId: open?.id ?? null,
    passage: open?.passage ?? null,
    saved, composing, picked,
    /** The colour the note being begun will be saved in. */
    composingColor: composing && colorOf(loose.find(item => item.id === open?.id)),
    writing: open !== null && writing, setWriting,
    write, writeOn, resume, adjust, close, save, retry, discard,
    /** Another task takes over: the field goes, without a say on the focus. */
    leave: () => setOpen(null),
    /** A press in the text puts away a field with nothing written in it. Answers whether it did. */
    leaveIntact: () => {
      if (!open || unsaved.some(item => item.id === open.id && item.worded)) return false;
      setOpen(null);
      return true;
    },
    /** Tries again what a notice says was not saved, wherever the reader is. */
    retryAll: (failed: readonly UnsavedNote[]) => { for (const { id } of failed) again(id, { retried: failed.length }); },
  };
}
