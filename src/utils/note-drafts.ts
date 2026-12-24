import type { PassageSelection } from '../hooks/use-passage-annotations.ts';
import { joinedNotes } from '../models/reader-passage.ts';
import type { HighlightColor } from '../services/user-highlight-service.ts';

/** The words a note is about. Their box and their element are the page's, and are not kept. */
export type NotePassage = Omit<PassageSelection, 'anchor'>;

type SaveFailure = {
  message: string;
  /** The colour of a highlight the account does not have. An edit of a saved one has none. */
  color?: HighlightColor;
  /** Which failure of the session this is, so that the same words failing again are said again. */
  attempt: number;
};

/** Words a note is on, and the id of the highlight they have or would have. */
type NotePlace = { id: string; passage: NotePassage };

type NoteDraft = NotePlace & {
  note: string;
  /** The note the highlight had when these words were begun. Another one there now came from elsewhere. */
  base: string;
  /** These words as they were sent and not saved, '' for a note being taken off. */
  sent?: string;
  /** The last save that failed here. */
  failed?: SaveFailure;
  /** That of the highlight by itself. It outlives the words written on it. */
  highlight?: SaveFailure;
  /** What was not saved here before these words came over it. It is back when they go. */
  under?: NoteDraft;
  /** The words as they were before they were adjusted onto others, whose note is now under theirs. */
  from?: NoteDraft;
};

/** What Notes lists of a draft. Typing changes it only when the draft starts or stops being worth keeping. */
export type UnsavedNote = Pick<NoteDraft, 'id' | 'passage' | 'failed'> & {
  /** There is something to save: words of its own, or a save that failed. */
  held: boolean;
  /** It has words of its own. Without them it is a highlight, or a note being taken off, that was not saved. */
  worded: boolean;
  /** It failed, and the reader has not been told. */
  untold?: boolean;
};

export type NoteDrafts = ReturnType<typeof createNoteDrafts>;

let attempts = 0;

/**
 * The notes and highlights of a paper that the account does not have, by the id of their highlight:
 * words still being written, and saves that failed. They are here and nowhere else, so whatever the
 * reader does next they stay in Notes until they are saved or thrown away.
 */
export function createNoteDrafts() {
  let drafts: readonly NoteDraft[] = [];
  let list: readonly UnsavedNote[] = [];
  /** The last failure the reader was told of. */
  let told = 0;
  const listeners = new Set<() => void>();
  const read = (id: string) => drafts.find(draft => draft.id === id);
  const held = (id: string) => list.some(item => item.id === id && item.held);
  const listed = (draft: NoteDraft): UnsavedNote => {
    const { id, passage, highlight } = draft;
    const words = draft.note.trim();
    const worded = words !== '' && words !== draft.base.trim();
    // Words the account has did not fail, whatever was sent before them.
    const failed = words && !worded ? highlight : draft.failed;
    const next = {
      id, passage, failed, worded,
      held: worded || Boolean(highlight) || (!words && draft.sent === ''),
      untold: failed && failed.attempt > told,
    };
    const before = list.find(item => item.id === id);
    return before && (['passage', 'failed', 'held', 'worded', 'untold'] as const).every(key => before[key] === next[key]) ? before : next;
  };
  const change = (next: readonly NoteDraft[]) => {
    drafts = next;
    const now = next.map(listed);
    if (now.length !== list.length || now.some((item, index) => item !== list[index])) list = now;
    for (const changed of listeners) changed();
  };
  /** The latest one begun goes first. */
  const put = (draft: NoteDraft) => change(read(draft.id) ? drafts.map(item => (item.id === draft.id ? draft : item)) : [draft, ...drafts]);
  const replace = (id: string, by: readonly NoteDraft[]) => change(drafts.flatMap(item => (item.id === id ? by : [item])));
  /** The note that was on the passage before the words in it now: the reader's own, or the one saved. */
  const earlier = ({ under, base }: NoteDraft) => under && under.note !== under.base ? under.note : base;
  /** Where the words were adjusted from, unless there is something else of the reader's by now. */
  const origin = ({ from }: NoteDraft) => from && !read(from.id) ? from : undefined;
  /**
   * What stays of a draft without the words in it: what was under them, or a highlight that was not
   * saved, or the note they were over, which is the reader's again also if a save given up on lands
   * in its place. `deleted`: they were not thrown away, so those that were sent and not saved are back.
   */
  const without = (kept: NoteDraft, deleted: boolean): NoteDraft[] => {
    const { base, sent, highlight, under } = kept;
    if (deleted && sent) return [{ ...kept, note: sent }];
    const here = { ...kept, from: undefined };
    const left = deleted && sent === '' ? { ...here, note: '' }
      : under ?? ((highlight || base) && { ...here, note: base, sent: undefined, failed: highlight });
    const before = origin(kept);
    return [...(left ? [left] : []), ...(before ? without(before, deleted) : [])];
  };
  /** The words are the ones the account has: there is nothing else of the reader's to save. */
  const settle = (id: string) => {
    const kept = read(id);
    if (kept) replace(id, without({ ...kept, under: undefined }, false));
  };
  const leave = (id: string) => {
    const kept = read(id);
    const words = kept?.note.trim();
    if (kept && !words) replace(id, without(kept, true));
    // Nothing was added to the note that was there.
    else if (kept && words === earlier(kept).trim()) replace(id, without({ ...kept, sent: undefined }, true));
    else if (kept && words === kept.base.trim()) settle(id);
  };
  return {
    subscribe: (changed: () => void) => {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
    read,
    list: () => list,
    /** `saved`: the highlight's note, which the field has until something is typed over it. */
    type: (id: string, note: string, passage: NotePassage, saved: string) => {
      const kept = read(id);
      put({ id, passage, ...kept, note, base: kept && kept.note !== kept.base ? kept.base : saved });
    },
    /** Its field closes. With nothing of the reader's own in it, all is as it was before. */
    leave,
    settle,
    /** Throws the words away. What they were on, or were adjusted onto, is as it was. */
    cancel: (id: string) => {
      const kept = read(id);
      if (kept) replace(id, without(kept, false));
    },
    /** The reader throws it away. Answers the way back, for a highlight the account does not let go. */
    discard: (id: string) => {
      leave(id);
      const kept = read(id);
      replace(id, []);
      return () => { if (kept && !read(id)) put(kept); };
    },
    /**
     * The words of the passage were adjusted, which gives it another id. What was already written on
     * the new ones goes under what comes with them, whether it was saved (`saved`, if they are
     * highlighted) or not, and stays there if the words move on.
     */
    move: ({ id: from, passage: begunOn }: NotePlace, { id: to, passage }: NotePlace, saved?: string) => {
      if (from === to) return;
      leave(to);
      const theirs = read(to);
      const there = theirs && (held(to) || theirs.base === saved) ? theirs : undefined;
      // A field with nothing written in it has not been here yet.
      const kept: NoteDraft = read(from) ?? { id: from, passage: begunOn, note: '', base: '' };
      put(kept);
      const { note, under, from: before, sent } = kept;
      const refused = sent ? { sent, failed: kept.failed } : undefined;
      const joined = earlier(kept);
      const mine: NoteDraft = before ? (joined && note === joinedNotes([before.note, joined]) ? before : { ...before, note, ...refused })
        : under ? { id: from, passage: kept.passage, note, base: '', ...refused } : kept;
      // A highlight that is saved did not fail, whatever became of the one these words were on.
      const unsaved = saved === undefined ? mine : undefined;
      const moved: NoteDraft = there || saved !== undefined ? {
        id: to, passage, note: joinedNotes([mine.note, there?.note ?? saved]), base: there?.base ?? saved ?? '',
        failed: there?.failed ?? unsaved?.failed, highlight: there?.highlight ?? unsaved?.highlight, under: there, from: mine,
      } : { ...mine, id: to, passage, base: '' };
      change(drafts.flatMap(item => {
        if (item.id === to) return there ? [moved] : [];
        if (item.id !== from) return [item];
        return [...(there ? [] : [moved]), ...(under ? [under] : [])];
      }));
    },
    /**
     * `sent` was not saved over `base`: a note, '' to take it off, or with a colour a highlight by
     * itself. `highlight`: the failure of the one a note was on. Words typed since stay, over it.
     */
    fail: (id: string, { passage, sent, base, highlight, ...failure }: Pick<NoteDraft, 'passage' | 'base' | 'highlight'> & Omit<SaveFailure, 'attempt'> & { sent: string }) => {
      const failed = { ...failure, attempt: ++attempts };
      const alone = failure.color && !sent;
      const after = (kept?: NoteDraft): NoteDraft => {
        const own = kept && kept.note !== kept.base;
        const next: NoteDraft = {
          id, passage, ...kept, note: own ? kept.note : alone ? base : sent, base: own && alone ? kept.base : base, failed,
          highlight: alone ? failed : kept?.highlight ?? highlight,
        };
        if (alone) return { ...next, under: kept?.under || kept?.from ? after(kept.under) : undefined };
        // Refused at once, it is still in its field. Else it goes under what was typed, or adjusted onto it, since.
        return (own ? kept.note.trim() === sent : !kept?.from) ? { ...next, sent } : { ...next, under: after(kept?.under) };
      };
      put(after(read(id)));
    },
    /**
     * `sent` is on the highlight, whose note is now `saved`, with what the account kept under it: it
     * was just sent, or it landed after it was given up on (`late`). Words written besides it stay,
     * as does the note it lands in place of if the reader had gone back to that one. Answers whether
     * the reader has written nothing else.
     */
    land: (id: string, sent: string, saved: string, late = false) => {
      const there = (words: string | undefined) => words === sent || words === saved.trim();
      const after = (kept: NoteDraft | undefined): NoteDraft | undefined => {
        if (!kept) return undefined;
        const words = kept.note.trim();
        const under = after(kept.under);
        const back = there(kept.sent) ? undefined : kept.sent;
        // A note is saved in the place of what was under it. A highlight by itself leaves the one on
        // it, which the reader can have gone back to.
        if (sent ? there(words) : !words && !(under || back)) return undefined;
        const more = words && sent ? saved.slice(sent.length) : '';
        // What was sent besides it, and not saved, is still what failed. Its highlight no longer is.
        const failed = back === undefined || (back && kept.failed === kept.highlight) ? undefined : kept.failed;
        return { ...kept, note: kept.note + more, base: sent || !saved ? saved : kept.base, sent: back, failed, highlight: undefined, under };
      };
      const kept = read(id);
      const own = list.some(item => item.id === id && item.worded);
      const left = late || own ? after(kept) : undefined;
      const before = late && kept && origin(kept);
      if (left) put(left);
      else replace(id, before ? without(before, true) : []);
      return !left || !own;
    },
    /** The reader has seen every failure there is. */
    tell: () => {
      told = attempts;
      change(drafts);
    },
  };
}

const sessions = new Map<string, Map<string, NoteDrafts>>();

/** What an account has not saved on a paper, kept while the app is open and the account signed in. */
export function noteDraftsFor(uid: string, paperId: string) {
  const papers = sessions.get(uid) ?? new Map<string, NoteDrafts>();
  const drafts = papers.get(paperId) ?? createNoteDrafts();
  sessions.set(uid, papers.set(paperId, drafts));
  return drafts;
}

export function forgetNoteDrafts(uid: string | undefined) {
  if (uid) sessions.delete(uid);
}
