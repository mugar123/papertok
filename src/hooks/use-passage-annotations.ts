import type { PassageEditorAnchor } from '../utils/passage-editor-anchor.ts';
import type { Paper } from '../models/paper.ts';
import type { HighlightColor, SavedReaderAnnotations, UserHighlight } from '../services/user-highlight-service.ts';
import type { ProductAnalyticsEvent } from '../services/analytics-service.ts';
export interface PassageSelection { sectionId: string; paragraphIndex: number; quote: string; endParagraphIndex?: number; endQuote?: string; endSectionId?: string; text?: string; context?: string; quoteStart?: number; quoteEnd?: number; occurrence?: number; anchor?: PassageEditorAnchor }
/** `saving` identifies this draft even when another save uses the same words. */
export type PassageAnnotation = Omit<UserHighlight, 'paperTitle'> & { paperTitle?: string; fresh?: boolean; saving?: UserHighlight; unsaved?: boolean; sourcePassage?: string };

export type PassageEditorHandle = {
  focus: () => void;
  save: () => void;
  finishSave: (note: string, color?: HighlightColor) => void;
};

interface AnnotationOptions {
  uid?: string | null; paper?: Partial<Paper> | null; paperId: string; level: string; language: string;
  /** The reading level the AI writes at, when the stored level is not one (the full text's). */
  aiLevel?: string;
  trackEvent?: (name: ProductAnalyticsEvent, params: Record<string, unknown>) => unknown;
}

import { MAX_NOTE_LENGTH, replacingHighlights } from '../models/reader-passage.ts';
import { isDesktop } from '../services/desktop.ts';
import { Timestamp } from 'firebase/firestore';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  buildHighlightId,
  listUserHighlights,
  MAX_HIGHLIGHTS_PER_PAPER,
  normalizeUserHighlight,
  recolorUserHighlight,
  removeAgentHighlight,
  removeUserHighlight,
  saveAgentHighlight,
  saveAnswerHighlight,
  saveUserHighlight,
  watchDesktopHighlights,
} from '../services/user-highlight-service.ts';
import { annotatePassage, PaperAnnotationError } from '../services/paper-annotation-service.ts';
import { noteAIUsesLeft } from '../services/paper-rewrite-service.ts';
import { isOffline } from '../utils/bounded-read.ts';

/**
 * Everything a passage can become.
 *
 * A selection in the reader is a fork with three ends: a bare mark, a mark with
 * your words on it, or a mark with the model's. All three are one document in
 * the same collection, so they are one state machine rather than three, and it
 * lives here rather than in the reader — the reader is already the longest file
 * in the tree and none of this is about laying out a document.
 *
 * `pending` is the fork itself: the selection, captured whole (quote, anchor,
 * the paragraph around it, and where it sits on screen) at the moment the
 * selection is decided on mouse-up. Capturing it up front is what lets the
 * reader clear the browser's own selection immediately — it paints its own mark
 * on the passage instead, so the highlight you are about to make is the
 * highlight you can already see.
 */

const IDLE = 'idle';

/**
 * How long a highlight's write may go unanswered before its mark is taken back.
 * A healthy write answers within two seconds, a dead stream never does
 * (services/firebase.ts), and a mark left on the page until then would read
 * as saved when closing the app loses it.
 */
const SAVE_ANSWER_MS = 10_000;

/** The write's answer, or undefined once `SAVE_ANSWER_MS` passed without one. */
async function withinPatience<T>(answer: Promise<T>): Promise<T | undefined> {
  let patience = 0;
  const settled = await Promise.race([
    answer,
    new Promise<undefined>((resolve) => { patience = window.setTimeout(resolve, SAVE_ANSWER_MS); }),
  ]);
  window.clearTimeout(patience);
  return settled;
}

/** What became of a save: the stored highlight, or why there is none (`store`, below). */
type SelectionEdit = { existingId?: string; selected?: PassageSelection; overlaps?: readonly PassageAnnotation[]; onLateSave?: (saved: UserHighlight) => void };
type SaveOutcome = { saved: UserHighlight | null; failed?: 'reopened' | 'elsewhere'; message?: string };

const ANSWER_CHANGED = 'The AI note on this passage changed. Check Notes before saving again.';
const PAPER_LIMIT = `This paper has reached the limit of ${MAX_HIGHLIGHTS_PER_PAPER} notes and highlights. Delete one to add another.`;

// An absent row may still be on its way. Null records that a confirmed row disappeared.
type AnnotationWrite = {
  draft: UserHighlight | null;
  confirmed?: PassageAnnotation | null;
  timedOutAnswer?: { draft: UserHighlight; expected?: UserHighlight | null; answer: ReturnType<typeof saveAnswerHighlight> };
};

function sameAnnotation(row: PassageAnnotation | null | undefined, passage: PassageAnnotation | null | undefined) {
  if (!row || !passage) return row === passage;
  const { createdAt } = row;
  return row.id === passage.id && row.note === passage.note && row.kind === passage.kind && row.color === passage.color
    && (createdAt === passage.createdAt || (createdAt instanceof Timestamp && passage.createdAt instanceof Timestamp && createdAt.isEqual(passage.createdAt)));
}

// A second transaction would see the first save as a conflicting edit. The same words over the
// same revision, tried again, wait for the answer that is still to come.
function awaitedAnswer(write: AnnotationWrite | undefined, draft: UserHighlight, expected: UserHighlight | null | undefined) {
  const retry = write?.confirmed === null ? undefined : write?.timedOutAnswer;
  return retry && sameAnnotation(draft, retry.draft) && sameAnnotation(expected, retry.expected) ? retry.answer : null;
}

// A second edit can start before the first reaches the account. Its rollback must use
// the last confirmed row, even if that confirmation arrives while the edit is pending.
function beginWrite(writes: Map<string, AnnotationWrite>, id: string, draft: UserHighlight | null, previous?: PassageAnnotation) {
  const pending = writes.get(id);
  const write: AnnotationWrite = pending?.draft && (draft || previous?.saving) ? pending : { draft, confirmed: previous?.saving ? undefined : previous };
  write.draft = draft;
  writes.set(id, write);
  return (saved: UserHighlight | null | undefined) => {
    if (writes.get(id) !== write) return null;
    if (write.draft !== draft) {
      if (saved) write.confirmed = saved;
      return null;
    }
    // A timed-out save can still answer until another edit or deletion replaces it.
    if (saved === undefined) write.draft = null;
    else writes.delete(id);
    return write;
  };
}

/**
 * How long a newly created annotation keeps its `fresh` flag.
 *
 * The flag is one switch holding two animations: the pen stroke laying colour
 * on the passage (`rdPenDown`, 420ms) and an AI note writing itself in the rail
 * (`rdWriteIn`, 620ms). Taking it off does not end them, it *cancels* them
 * wherever they happen to be — the CSS rules that draw them are keyed on the
 * attribute, so the element drops to its resting state mid-sweep.
 *
 * It used to come off when the rail's own card had finished arriving, at 220ms:
 * the stroke was cut at 52% of its travel and the note at 35%, which is why
 * both read as not animating at all (measured 2026-09-12). This is the longer
 * of the two with a couple of frames to spare, so whichever is running gets to
 * finish — and it no longer depends on the rail being open to be correct.
 */
export const FRESH_SETTLE_MS = 700;
/** One frozen empty list, so "nothing to show" is a stable identity. */
const EMPTY: readonly PassageAnnotation[] = Object.freeze([]);

/** Where a passage ends when it runs past where it starts: a later paragraph of the rewrite, or a later block of the paper's text. */
function passageEnd({ endParagraphIndex, endSectionId, endQuote }: PassageSelection) {
  if (endSectionId !== undefined) return { endSectionId, endQuote };
  return endParagraphIndex === undefined ? {} : { endParagraphIndex, endQuote };
}

export function usePassageAnnotations({
  uid,
  paper,
  paperId,
  level,
  aiLevel = level,
  language,
  trackEvent,
}: AnnotationOptions) {
  const owner = JSON.stringify([uid, paperId]);
  const [loaded, setLoadedState] = useState<{ owner: string; items: PassageAnnotation[] }>({ owner, items: [] });
  const setLoaded = useCallback((update: (items: PassageAnnotation[]) => PassageAnnotation[]) => {
    setLoadedState(state => state.owner === owner ? { owner, items: update(state.items) } : state);
  }, [owner]);
  const [read, setRead] = useState<SavedReaderAnnotations | null>(null);
  const savedSnapshot = read?.uid === uid && read?.paperId === paperId ? read : null;
  const readStatus = isDesktop() && uid && paperId ? (savedSnapshot?.status ?? 'checking') : null;
  const [pending, setPending] = useState<PassageSelection | null>(null);
  // The fork as a write that answers later finds it, and the writes still out, by the id they save.
  const fork = useRef<PassageSelection | null>(null);
  const selectionVersion = useRef(0);
  const writes = useRef(new Map<string, AnnotationWrite>());
  // A listener can deliver the previous revision even after a successful
  // delete. Keep it out of the rail until the account catches up. The full
  // snapshot still drives the editor and the per-paper limit.
  const leaving = useRef(new Map<string, PassageAnnotation>());
  const changeFork = useCallback((next: PassageSelection | null) => {
    selectionVersion.current++;
    fork.current = next;
    setPending(next);
  }, []);
  const [busy, setBusy] = useState(IDLE);
  const [error, setError] = useState<string | null | undefined>(null);
  // Where the last "explain this" was asked: the margin keeps the card that
  // waits for the answer — and the one that says it failed — in the place the
  // answer is filed, not at the top of a list that may be scrolled elsewhere.
  const [askedAt, setAskedAt] = useState<Pick<PassageSelection, 'sectionId' | 'paragraphIndex'> | null>(null);
  const askAbortRef = useRef<AbortController | null>(null);
  if (loaded.owner !== owner) {
    setLoadedState({ owner, items: [] });
    setPending(null);
    setAskedAt(null);
    setError(null);
    setBusy(IDLE);
    setRead(null);
  }
  useLayoutEffect(() => {
    fork.current = null;
    writes.current.clear();
    leaving.current.clear();
    return () => askAbortRef.current?.abort();
  }, [owner]);
  useLayoutEffect(() => () => { selectionVersion.current++; }, [level]);

  // Derived rather than cleared: without a reader or a paper there is nothing to
  // show, and writing that emptiness into state from an effect would cost a
  // cascading render — and leave whatever was there on screen until it landed.
  const annotations = uid && paperId && loaded.owner === owner ? loaded.items : EMPTY;
  // The query includes every summary level and the paper itself. A pending removal
  // frees its slot only when the account confirms it.
  const occupied = useMemo(() => {
    if (!savedSnapshot) return null;
    const ids = new Set(savedSnapshot.annotations.map(row => row.id));
    for (const row of annotations) if (!row.unsaved) ids.add(row.id);
    return ids;
  }, [annotations, savedSnapshot]);

  // Each `resubscribe` asks the account again with a new watcher. The watcher retries a slow or
  // failed listener itself for a bounded time; this is the reader's way to start over after that.
  const [watch, setWatch] = useState(0);
  useEffect(() => {
    if (!uid || !paperId) return undefined;
    if (isDesktop()) return watchDesktopHighlights(uid, paperId, (stored, status, problem) => {
      // A watcher that has heard nothing yet says so with no rows: the rows already shown stay.
      if (status === 'checking' && stored.length === 0) {
        setRead(current => (current?.uid === uid && current.paperId === paperId ? { uid, paperId, status, annotations: current.annotations } : { uid, paperId, status, annotations: stored }));
        return;
      }
      setRead({ uid, paperId, status, annotations: stored, ...(problem ? { problem } : {}) });
      const superseded = new Set<UserHighlight>();
      if (status === 'ready') {
        for (const [id, removed] of leaving.current) {
          if (!sameAnnotation(stored.find(row => row.id === id), removed)) leaving.current.delete(id);
        }
        for (const [id, write] of writes.current) {
          const row = stored.find(row => row.id === id);
          if (row && leaving.current.has(id)) continue;
          // A new revision or the disappearance of a known row overtakes the
          // draft, even when the listener never delivered the save in between.
          const changed = row
            ? row.createdAt instanceof Timestamp && (!write.confirmed || !sameAnnotation(row, write.confirmed))
            : Boolean(write.confirmed);
          if (write.draft && changed) superseded.add(write.draft);
          if (row || write.confirmed !== undefined) write.confirmed = row ?? null;
        }
      }
      const visible = leaving.current.size ? stored.filter(row => !sameAnnotation(row, leaving.current.get(row.id))) : stored;
      setLoaded(current => [
        ...visible.map(row => {
          const shown = current.find(item => item.id === row.id);
          if (shown?.saving && !superseded.has(shown.saving)) return shown;
          return shown?.fresh ? { ...row, fresh: true } : row;
        }),
        ...current.filter(item => item.unsaved || (item.saving && !superseded.has(item.saving) && !visible.some(row => row.id === item.id))),
      ]);
    });
    let active = true;
    void listUserHighlights(uid, paperId).then(stored => {
      if (!active) return;
      setLoaded(current => [...stored, ...current.filter(item => !stored.some(entry => entry.id === item.id))]);
    });
    return () => { active = false; };
  }, [owner, paperId, setLoaded, uid, watch]);

  /**
   * The Mac app's way back from highlights that could not be loaded. The saved rows stay; the
   * status is checking until the new watcher answers: ready, or unavailable again.
   */
  const resubscribe = useCallback(() => {
    if (!isDesktop() || !uid || !paperId) return;
    setRead(current => (current?.uid === uid && current.paperId === paperId ? { uid, paperId, status: 'checking', annotations: current.annotations } : current));
    setWatch(count => count + 1);
  }, [paperId, uid]);

  const dismiss = useCallback(() => {
    // Returning focus to the passage after Save can dismiss the old popover
    // again. That focus change must not cancel the retry or a newer selection.
    if (pending && fork.current !== pending) return;
    changeFork(null);
    setError(null);
  }, [changeFork, pending]);

  const begin = useCallback((selection: PassageSelection) => {
    setError(null);
    changeFork(selection);
  }, [changeFork]);

  // The menu can close after another selection has opened. Save only its own draft.
  const highlightPending = (passage: PassageSelection, save?: () => void) => {
    if (!save || fork.current !== passage || !passage.anchor?.contextElement.isConnected) return;
    save();
  };

  /**
   * One writer for all three outcomes: they differ by `kind` and by whether
   * they carry words, and nothing else. Returns the stored annotation so the
   * caller can decide what to do next.
   */
  /** Takes the one-shot `fresh` flag back off once its animation has run. */
  const settle = useCallback((annotationId: string) => {
    setLoaded(current => current.map(item => (
      item.id === annotationId && item.fresh ? { ...item, fresh: false } : item
    )));
  }, [setLoaded]);

  /* One timer per annotation, because two can be created inside the same
     window — ask for an explanation, mark another passage while it writes —
     and a single timer would settle the first one's flag on the second one's
     clock. */
  const freshTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const scheduleSettle = useCallback((annotationId: string) => {
    if (!annotationId) return;
    const timers = freshTimers.current;
    clearTimeout(timers.get(annotationId));
    timers.set(annotationId, setTimeout(() => {
      timers.delete(annotationId);
      settle(annotationId);
    }, FRESH_SETTLE_MS));
  }, [settle]);
  useEffect(() => {
    const timers = freshTimers.current;
    return () => {
      timers.forEach(timerId => clearTimeout(timerId));
      timers.clear();
    };
  }, []);

  /**
   * The mark goes on the page at the press, as a removal comes off it at once
   * (`remove`, below). The write waits for the server, about a second on a
   * connection that has been idle, and an editor left open until it answered
   * read as a press that did not land: the button was pressed again and again,
   * each press one more write (measured 2026-11-26). `onShown` runs at that
   * same moment, for the caller to settle the selection and the focus.
   *
   * A write that is refused, or still unanswered after `SAVE_ANSWER_MS`, takes
   * the mark back and reopens the fork it came from (`failed: 'reopened'`). If
   * the reader has begun another passage by then, that one is left alone
   * (`'elsewhere'`), and a mark the reader deleted or saved again meanwhile is
   * no longer this write's to undo (no `failed`). Offline the write would only
   * queue in memory, so nothing is shown and the fork stays open.
   */
  const store = useCallback(async (
    { kind, note, color, expected }: { kind: 'user' | 'ai'; note?: string; color?: HighlightColor; expected?: UserHighlight | null },
    onShown?: () => void,
    { existingId, selected, overlaps = EMPTY, onLateSave }: SelectionEdit = {},
  ): Promise<SaveOutcome> => {
    const passage = selected ?? pending;
    const direct = kind === 'user' && selected !== undefined;
    const checkStored = kind === 'user' && isDesktop();
    const target = direct ? selected.anchor?.contextElement : null;
    if (direct && (fork.current || (target && !target.isConnected))) return { saved: null };
    // Without its place on the page no editor can open on it again: its caller keeps what was not saved.
    const unattended = kind === 'ai' || (direct && !target);
    const refused: SaveOutcome = { saved: null, failed: selected ? 'elsewhere' : 'reopened' };
    if (!uid || !passage || isOffline() || (checkStored && readStatus !== 'ready')) return refused;
    const anchor = existingId ? annotations.find(item => item.id === existingId) : passage;
    if (!anchor) return refused;
    const input = {
      paperId,
      paperTitle: paper?.title,
      level,
      language,
      sectionId: anchor.sectionId,
      paragraphIndex: anchor.paragraphIndex,
      quote: anchor.quote,
      ...passageEnd(anchor),
      occurrence: anchor.occurrence,
      kind,
      note,
      color,
    };
    const normalized = normalizeUserHighlight(input);
    if (!normalized) return refused;
    const draft = { ...normalized, id: buildHighlightId(normalized) };
    // The canonical id also distinguishes repeated words and both ends of a
    // multi-paragraph selection, where merging by visible overlap is unsafe.
    const outstanding = writes.current.get(draft.id);
    const prior = outstanding?.draft ?? annotations.find(item => item.id === draft.id);
    // Both the editor and its menu can outlive a remote edit. A ready snapshot
    // supplies the exact revision the transaction must still find on the server.
    const confirmed = checkStored ? savedSnapshot?.annotations.find(item => item.id === draft.id) ?? null : undefined;
    if (checkStored && (outstanding?.draft || prior?.id !== confirmed?.id || prior?.note !== confirmed?.note)) return refused;
    if (occupied && !confirmed && !expected) {
      // Another selection can be saved before React paints its new row.
      let count = occupied.size;
      for (const [id, write] of writes.current) if (write.draft && !occupied.has(id)) count++;
      if (count >= MAX_HIGHLIGHTS_PER_PAPER) return { ...refused, message: PAPER_LIMIT };
    }
    const agentNote = prior?.kind === 'agent' ? prior.note : undefined;
    const recolor = kind === 'user' && !note && agentNote;
    let replaced: readonly PassageAnnotation[] = EMPTY;
    if (recolor) {
      draft.kind = 'agent';
      draft.note = agentNote;
    } else if (kind === 'user') {
      // Adding personal words makes this the reader's note. Keep the agent's
      // words attributed when moving them out of the AI tab.
      const exact = prior && agentNote ? { ...prior, note: 'From your agent\n' + agentNote } : prior;
      // Two pending saves must never absorb each other. Use the original anchors,
      // since the reader can show a saved mark on a different edition.
      const originals = overlaps.length > MAX_HIGHLIGHTS_PER_PAPER ? [] : overlaps.flatMap(({ id }) => {
        const row = annotations.find(item => item.id === id);
        return row && !row.saving && !writes.current.has(id) ? [row] : [];
      });
      const merged = replacingHighlights(note ?? '', originals, exact);
      if (!merged) return { saved: null, failed: 'reopened', message: 'Shorten your note to keep the existing note on this passage.' };
      if (merged.note) {
        input.note = merged.note;
        draft.note = merged.note;
      }
      replaced = merged.replaced;
    }
    const against = checkStored ? confirmed : expected;
    const shared = awaitedAnswer(outstanding, draft, against);
    if (checkStored && outstanding && !shared) return refused;
    const finish = beginWrite(writes.current, draft.id, draft, prior);
    setLoaded(current => [
      ...current.filter(item => item.id !== draft.id),
      // `fresh` is not stored: it exists for the length of one animation, so the
      // pen can be seen laying the colour down on the passage that just got it.
      { ...draft, fresh: true, saving: draft },
    ]);
    scheduleSettle(draft.id);
    if (kind === 'user') changeFork(null);
    const submitted = selectionVersion.current;
    onShown?.();

    const answer = shared ?? (kind === 'ai'
      ? saveAnswerHighlight(uid, input, expected ?? null)
      : recolor
        ? recolorUserHighlight(uid, draft.id, color ?? 'yellow').then(() => draft, () => null)
        : saveUserHighlight(uid, input, confirmed));
    const outcome = await withinPatience(answer);
    const saved = outcome === 'changed' ? null : outcome;
    const write = finish(saved);
    if (!write) return { saved: null };
    if (saved) {
      if (write.confirmed === null) return { saved: null };
      setLoaded(current => current.map(item => item.saving === draft ? { ...saved, fresh: item.fresh } : item));
      if (!replaced.length) return { saved };
      const removed = await Promise.all(replaced.map(async row => {
        if (writes.current.has(row.id)) return true;
        const expected = { ...row, paperTitle: row.paperTitle ?? '' };
        delete expected.fresh;
        // The listener can receive the server timestamp before the save promise resolves.
        const confirmed = savedSnapshot?.annotations.find(item => item.id === row.id);
        if (confirmed?.createdAt && !expected.createdAt) expected.createdAt = confirmed.createdAt;
        const ok = await removeUserHighlight(uid, row.id, paperId, expected);
        if (ok === true) setLoaded(current => current.filter(item => item !== row));
        return ok === true;
      }));
      return removed.every(Boolean) ? { saved } : { saved, message: 'Saved. Check Notes for overlapping highlights.' };
    }
    const before = write.confirmed;
    setLoaded(current => [...current.filter(item => item.id !== draft.id), ...(before ? [before] : [])]);
    if (outcome === 'changed') return { saved: null, failed: 'elsewhere', message: ANSWER_CHANGED };
    // The retry editor may already contain a new note when the menu's highlight succeeds.
    if (saved === undefined) {
      write.timedOutAnswer = { draft, expected: against, answer };
      void answer.then((late) => {
        if (writes.current.get(draft.id) !== write) return;
        writes.current.delete(draft.id);
        if (!late || late === 'changed') return;
        const latest = write.confirmed;
        if (kind === 'ai' && latest && !sameAnnotation(latest, expected)
          && (latest.kind !== late.kind || latest.note !== late.note)) return;
        setLoaded(current => {
          // A refused delete can restore the exact revision this answer
          // replaced. A later listener revision must still win.
          if (isDesktop()) {
            const shown = current.find(item => item.id === late.id);
            const restored = expected?.createdAt instanceof Timestamp && sameAnnotation(shown, expected);
            if (write.confirmed === null || (shown !== prior && !restored)) return current;
          }
          return [...current.filter(item => item.id !== late.id), late];
        });
        // What has no editor belongs to its original passage even after the reader selects another.
        if (unattended) {
          if (write.confirmed !== null) onLateSave?.(late);
        } else if (fork.current === passage) {
          if (checkStored) onLateSave?.(late);
          else changeFork(null);
        }
      });
    }
    // A native selection has no editor until a refused write needs a retry.
    // Never reopen it over another selection, even after that selection was dismissed.
    if (unattended || fork.current || submitted !== selectionVersion.current
      || (target && (!target.isConnected || window.getSelection()?.isCollapsed === false))) return { saved: null, failed: 'elsewhere' };
    changeFork(passage);
    return { saved: null, failed: 'reopened' };
  }, [annotations, changeFork, language, level, occupied, paper?.title, paperId, pending, readStatus, savedSnapshot, scheduleSettle, setLoaded, uid]);

  /**
   * A highlight the reader's agent made (components/pdf/agent-passage.ts, `kind: 'agent'`). It
   * goes on the page at once, as the reader's own do, but leaves the passage the reader has
   * open alone, and never replaces a highlight of the same passage (`existing`), except to give
   * one the agent made itself a note. Answers its
   * id, or null when nothing was placed (offline, signed out, a passage the model refuses), and
   * `saved`, which settles with the write: `refused` when the account's rules refused it.
   *
   * A refused or unanswered write puts back what was there before: nothing, or the agent's
   * highlight without the note. An answer that comes after the agent was told it failed is
   * taken back from the account the same way, so the page, the chat and the agent agree.
   */
  const place = useCallback((passage: Pick<PassageSelection, 'sectionId' | 'quote' | 'occurrence' | 'endSectionId' | 'endQuote'>, { note, color }: { note?: string; color?: HighlightColor }) => {
    if (!uid || isOffline()) return null;
    const input = {
      paperId,
      paperTitle: paper?.title,
      level,
      language,
      sectionId: passage.sectionId,
      paragraphIndex: 0,
      quote: passage.quote,
      ...passageEnd({ ...passage, paragraphIndex: 0 }),
      occurrence: passage.occurrence,
      kind: 'agent' as const,
      note,
      color,
    };
    const normalized = normalizeUserHighlight(input);
    if (!normalized) return null;
    const draft = { ...normalized, id: buildHighlightId(normalized) };
    // The same passage already highlighted, or on its way: the reader's own is never replaced.
    // The agent may add a note to a highlight it made itself, saved or still being saved; its
    // write follows the first one, so the stored highlight ends with the note.
    const existing = writes.current.get(draft.id)?.draft ?? annotations.find(item => item.id === draft.id);
    const own = existing?.kind === 'agent';
    const known = Boolean(existing);
    if (known && !(own && note?.trim())) return { id: draft.id, existing: true as const, own };
    if (!color && existing?.color) {
      draft.color = existing.color;
      input.color = existing.color;
    }
    const finish = beginWrite(writes.current, draft.id, draft, existing);
    setLoaded(current => [...current.filter(item => item.id !== draft.id), { ...draft, fresh: true, saving: draft }]);
    scheduleSettle(draft.id);
    const answer = saveAgentHighlight(uid, input);
    const saved = withinPatience(answer).then((outcome): 'saved' | 'failed' | 'refused' => {
      const stored = outcome?.saved;
      const write = finish(stored);
      if (stored) {
        if (write) setLoaded(current => current.map(item => (item.saving === draft ? { ...stored, fresh: item.fresh } : item)));
        return 'saved';
      }
      if (write) {
        const before = write.confirmed;
        setLoaded(current => [...current.filter(item => item.id !== draft.id), ...(before ? [before] : [])]);
        if (outcome === undefined) {
          void answer.then((late) => {
            if (writes.current.get(draft.id) !== write) return;
            writes.current.delete(draft.id);
            if (late.saved) void removeAgentHighlight(uid, draft.id, paperId, before ? { restore: before } : {});
          });
        }
      }
      return outcome?.refused ? 'refused' : 'failed';
    });
    // `replaced`: the passage was already the agent's highlight, and this write gave it a note.
    return { id: draft.id, saved, replaced: known };
  }, [annotations, language, level, paper?.title, paperId, scheduleSettle, setLoaded, uid]);

  const beginRemoval = useCallback((removed: PassageAnnotation) => {
    const { id } = removed;
    const finish = beginWrite(writes.current, id, null, removed);
    const revision = isDesktop() && removed.createdAt instanceof Timestamp && !removed.saving && !removed.unsaved ? { ...removed } : null;
    if (revision) leaving.current.set(id, revision);
    setLoaded(current => current.filter(item => item.id !== id));
    return (accepted: boolean) => {
      const write = finish(null);
      if (accepted) return;
      let before = write?.confirmed;
      if (revision && leaving.current.get(id) === revision) {
        leaving.current.delete(id);
        // A queued answer needs this revision for rollback. If it already
        // timed out, its draft is gone, so restore the row now.
        const next = writes.current.get(id);
        if (next && next.confirmed === undefined && (next.draft || next.timedOutAnswer)) {
          next.confirmed = removed;
          if (next.timedOutAnswer) before = removed;
        }
      }
      if (before) setLoaded(current => current.some(item => item.id === id) ? current : [...current, before]);
    };
  }, [setLoaded]);

  /**
   * Takes one of the agent's highlights off the page and the account, unless the account's
   * copy is the reader's by now (`kept`). Only online, once the account has been read.
   */
  const takeBack = useCallback(async (annotationId: string): Promise<'removed' | 'kept' | 'failed'> => {
    const removed = annotations.find(item => item.id === annotationId);
    if (!uid || removed?.kind !== 'agent') return 'kept';
    const finish = beginRemoval(removed);
    const outcome = await removeAgentHighlight(uid, annotationId, paperId);
    finish(outcome === 'removed');
    return outcome;
  }, [annotations, beginRemoval, paperId, uid]);

  // The desktop menu holds its command until close. A listener may have delivered
  // a note for the selected words since the menu opened.
  const activeReader = useRef<{ owner: string; level: string; store: typeof store; annotations: readonly PassageAnnotation[] } | null>(null);
  useLayoutEffect(() => {
    activeReader.current = { owner, level, store, annotations };
    return () => { activeReader.current = null; };
  }, [owner, level, store, annotations]);
  const highlight = useCallback(async (color?: HighlightColor, onShown?: () => void, edit?: SelectionEdit): Promise<SaveOutcome> => {
    const reader = activeReader.current;
    if (!reader || reader.owner !== owner || reader.level !== level) return { saved: null };
    const outcome = await reader.store({ kind: 'user', color }, onShown, edit);
    if (outcome.saved) trackEvent?.('paper_highlight', { surface: 'reader', level, paper_id: paperId });
    return outcome;
  }, [level, owner, paperId, trackEvent]);

  const saveNote = useCallback(async (text: string, color?: HighlightColor, onShown?: () => void, edit?: SelectionEdit): Promise<SaveOutcome> => {
    const note = String(text || '').trim();
    if (!note) return { saved: null, failed: 'reopened' } satisfies SaveOutcome;
    const outcome = await store({ kind: 'user', note, color }, onShown, edit);
    if (outcome.saved) trackEvent?.('paper_annotation', { surface: 'reader', level, origin: 'user', paper_id: paperId });
    return outcome;
  }, [level, paperId, store, trackEvent]);

  // The reader can move on to another selection while the agent is answering.
  const saveAnswer = useCallback(async (passage: PassageSelection, note: string, previous: PassageAnnotation | null, onLateSave?: SelectionEdit['onLateSave']): Promise<SaveOutcome> => {
    if (savedSnapshot?.status !== 'ready') return { saved: null, failed: 'elsewhere' };
    const expected = previous ? savedSnapshot.annotations.find(row => row.id === previous.id) : null;
    if (previous && (!expected || expected.note !== previous.note)) return { saved: null, failed: 'elsewhere', message: ANSWER_CHANGED };
    return store({ kind: 'ai', note, expected, color: expected?.color }, undefined, { selected: passage, onLateSave });
  }, [savedSnapshot, store]);

  /**
   * Writes the reader's note on a highlight the account holds, or takes it off with an empty one
   * (the Mac app). Its words, colour and id stay, and the write requires the revision on screen.
   * On the agent's highlight, the agent's note goes under the reader's.
   */
  const editNote = useCallback(async (passage: PassageAnnotation, text: string, onShown?: () => void, onLateSave?: SelectionEdit['onLateSave']): Promise<SaveOutcome> => {
    const refused: SaveOutcome = { saved: null, failed: 'reopened' };
    const stored = savedSnapshot?.status === 'ready' ? savedSnapshot.annotations.find(row => row.id === passage.id) : undefined;
    const shown = annotations.find(row => row.id === passage.id);
    const outstanding = writes.current.get(passage.id);
    if (!uid || !stored || !shown || stored.kind === 'ai' || isOffline() || outstanding?.draft) return refused;
    const note = text.trim();
    const agentNote = stored.kind === 'agent' ? stored.note : undefined;
    const next = agentNote && note ? `${note}\n\nFrom your agent\n${agentNote}` : note || agentNote || '';
    if (next.length > MAX_NOTE_LENGTH) return { ...refused, message: 'Shorten your note to keep your agent’s note with it.' };
    // Unchanged only when the account and the card agree: a card ahead of its listener is written.
    if (next === (stored.note ?? '') && next === (shown.note ?? '')) return { saved: stored };
    const input = { ...stored, kind: note ? 'user' as const : stored.kind, note: next };
    const normalized = normalizeUserHighlight(input);
    if (!normalized) return refused;
    const draft = { ...normalized, id: stored.id };
    const shared = awaitedAnswer(outstanding, draft, stored);
    if (outstanding && !shared) return refused;
    const finish = beginWrite(writes.current, stored.id, draft, shown);
    setLoaded(current => current.map(item => (item.id === stored.id ? { ...draft, saving: draft } : item)));
    onShown?.();
    const answer = shared ?? saveUserHighlight(uid, input, stored);
    const outcome = await withinPatience(answer);
    const saved = outcome === 'changed' ? null : outcome;
    const write = finish(saved);
    if (!write) return { saved: null };
    if (saved) {
      if (write.confirmed === null) return { saved: null };
      setLoaded(current => current.map(item => (item.saving === draft ? saved : item)));
      if (!stored.note) trackEvent?.('paper_annotation', { surface: 'reader', level, origin: 'user', paper_id: paperId });
      return { saved };
    }
    const before = write.confirmed;
    setLoaded(current => current.map(item => (item.saving === draft && before ? before : item)));
    // A write can still land after it was given up on. A later revision of the row wins over it.
    if (saved === undefined) {
      write.timedOutAnswer = { draft, expected: stored, answer };
      void answer.then(late => {
        if (writes.current.get(stored.id) !== write) return;
        writes.current.delete(stored.id);
        if (!late || late === 'changed' || write.confirmed === null) return;
        setLoaded(current => current.map(item => (sameAnnotation(item, before) ? late : item)));
        onLateSave?.(late);
      });
    }
    return refused;
  }, [annotations, level, paperId, savedSnapshot, setLoaded, trackEvent, uid]);

  const ask = useCallback(async (question = '') => {
    if (!pending) return null;
    // The passage is captured before the request goes out: the menu closes
    // immediately, and what the request is about must not depend on state the
    // reader can change while it is in flight.
    const passage = pending;
    setAskedAt({ sectionId: passage.sectionId, paragraphIndex: passage.paragraphIndex });
    askAbortRef.current?.abort();
    const controller = new AbortController();
    askAbortRef.current = controller;
    changeFork(null);
    setBusy('asking');
    setError(null);
    trackEvent?.('paper_annotation', { surface: 'reader', level, origin: 'ai', paper_id: paperId });

    try {
      const answer = await annotatePassage(paper, {
        quote: passage.text ?? passage.quote,
        context: passage.context,
        question,
        level: aiLevel,
        language,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return null;
      if (uid && typeof answer.remainingUses === 'number') noteAIUsesLeft(uid, answer.remainingUses);
      const annotation = {
        paperId,
        paperTitle: paper?.title,
        level,
        language,
        sectionId: passage.sectionId,
        paragraphIndex: passage.paragraphIndex,
        quote: passage.quote,
        occurrence: passage.occurrence,
        ...passageEnd(passage),
        kind: 'ai' as const,
        note: answer.note,
      };
      const saved = await saveUserHighlight(uid, annotation);
      if (controller.signal.aborted) return null;
      const entry: PassageAnnotation = saved
        ? { ...saved, fresh: true }
        : { ...annotation, id: `local:${buildHighlightId(annotation)}`, fresh: true, unsaved: true };
      setLoaded(current => [...current.filter(item => item.id !== entry.id), entry]);
      scheduleSettle(entry.id);
      return entry;
    } catch (caught) {
      if (controller.signal.aborted || (caught instanceof PaperAnnotationError && caught.code === 'AI_CANCELLED')) return null;
      if (caught instanceof PaperAnnotationError && caught.code === 'AI_QUOTA_EXHAUSTED') {
        trackEvent?.('ai_limit_reached', { feature: 'annotation', scope: caught.quota?.scope });
      }
      setError(caught instanceof PaperAnnotationError ? caught.code : 'AI_UNAVAILABLE');
      return null;
    } finally {
      if (!controller.signal.aborted) setBusy(IDLE);
    }
  }, [aiLevel, changeFork, language, level, paper, paperId, pending, scheduleSettle, setLoaded, trackEvent, uid]);

  const remove = useCallback(async (passage: PassageAnnotation) => {
    const reader = activeReader.current;
    const annotationId = passage.id;
    if (!reader || reader.owner !== owner || reader.level !== level || !annotationId) return false;
    const removed = reader.annotations.find(item => item.id === annotationId);
    if (!removed) return false;
    // Only the revision displayed by the listener belongs to this menu. A
    // pending save has no stamp and an identical rewrite may already exist.
    let expected: UserHighlight | undefined;
    if (isDesktop() && !passage.unsaved) {
      if (passage.saving || removed.saving || savedSnapshot?.status !== 'ready' || !sameAnnotation(removed, passage)) return 'changed' as const;
      expected = savedSnapshot.annotations.find(row => row.id === annotationId);
      if (!expected || !sameAnnotation(expected, passage)) return 'changed' as const;
    }
    // Removed from the rail first: the write is the slow part, and a card that
    // lingers after the click reads as a click that did not land. A failure
    // puts it back.
    const finish = beginRemoval(removed);
    const ok = !uid || passage.unsaved || await removeUserHighlight(uid, annotationId, paperId, expected);
    finish(ok === true);
    return ok;
  }, [beginRemoval, level, owner, paperId, savedSnapshot, uid]);

  return {
    annotations,
    savedSnapshot,
    answerLimit: occupied && occupied.size >= MAX_HIGHLIGHTS_PER_PAPER ? PAPER_LIMIT : null,
    readStatus,
    pending,
    busy,
    error,
    askedAt,
    begin,
    dismiss,
    highlightPending,
    highlight,
    saveNote,
    editNote,
    saveAnswer,
    ask,
    remove,
    place,
    takeBack,
    resubscribe,
    clearError: useCallback(() => setError(null), []),
  };
}
