import { MAX_NOTE_LENGTH, MAX_QUOTE_LENGTH, MAX_SUMMARY_OCCURRENCE } from '../models/reader-passage.ts';
export { MAX_NOTE_LENGTH, MAX_QUOTE_LENGTH } from '../models/reader-passage.ts';
export interface UserHighlight {
  id: string;
  paperId: string;
  level: string;
  language: string;
  sectionId: string;
  paragraphIndex: number;
  quote: string;
  endParagraphIndex?: number;
  endQuote?: string;
  /** In the paper's own text, the paragraph a passage ends in when it runs past the one it starts in. */
  endSectionId?: string;
  /** `agent`: made by the reader's own agent in the Mac app, at the reader's request (`components/pdf/agent-passage.ts`). */
  kind: 'ai' | 'user' | 'agent';
  note?: string;
  color?: HighlightColor;
  occurrence?: number;
  paperTitle: string;
  createdAt?: unknown;
}
export type HighlightInput = { [K in keyof Omit<UserHighlight, 'id' | 'createdAt'>]?: unknown };
type WatchQuery = (target: Query, options: SnapshotListenOptions, next: (snapshot: QuerySnapshot) => void, error: (error: FirestoreError) => void) => Unsubscribe;
type HighlightOperations = Partial<{ authentication: Pick<typeof auth, 'currentUser'>; database: typeof db; collectionRef: typeof collection; composeQuery: typeof query; matching: typeof where; cap: typeof limit; readDocuments: typeof getDocs; watch: WatchQuery; reference: typeof doc; transact: typeof runTransaction }>;

import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDocFromCache,
  getDocs,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import type { FirestoreError, Query, QuerySnapshot, SnapshotListenOptions, Unsubscribe } from 'firebase/firestore';
import { isDesktop } from './desktop.ts';
import { auth, db } from './firebase.ts';
import { DEFAULT_READ_TIMEOUT_MS, isOffline, isReadTimeout, isTransientReadError, patientRead, recoverStalledStream } from '../utils/bounded-read.ts';
import { desktopReadingCache } from '../utils/desktop-reading-cache.ts';
import { paintedQuote } from '../utils/latex.ts';
import { HIGHLIGHT_MIN_QUOTE_LENGTH, normalizeHighlightQuote } from '../utils/text-highlights.ts';

/**
 * Highlights a reader makes in a rewritten paper.
 *
 * Anchored by quote plus section and paragraph, never by character offset: the
 * rewrite is regenerated per level and per language, and offsets would not
 * survive that. A highlight whose quote no longer appears simply stops being
 * rendered rather than landing on the wrong words.
 */

export const MAX_HIGHLIGHTS_PER_PAPER = 200;

/** The paper's own text as one line: a full-text quote is stored as the page shows it, spaces collapsed. */
const oneLine = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();

function cleanText(value: unknown, maxLength: number) {
  return String(value || '').trim().slice(0, maxLength);
}

/**
 * The Firestore pieces travel as one injectable unit so the shape of the read
 * query can be asserted without a Firestore behind it, the same seam
 * `publicListService` uses for its own reads.
 */
function operations(overrides: HighlightOperations = {}) {
  return {
    authentication: overrides.authentication || auth,
    database: overrides.database || db,
    collectionRef: overrides.collectionRef || collection,
    composeQuery: overrides.composeQuery || query,
    matching: overrides.matching || where,
    cap: overrides.cap || limit,
    readDocuments: overrides.readDocuments || getDocs,
    watch: overrides.watch || onSnapshot,
    reference: overrides.reference || doc,
    transact: overrides.transact || runTransaction,
  };
}

function highlightsCollection(uid: string, api = operations()) {
  return api.collectionRef(api.database, 'users', uid, 'highlights');
}

/**
 * Filter and cap belong in the query, not in JavaScript afterwards. A reader
 * with 400 highlights spread over 50 papers was paying 400 document reads every
 * time the reader opened, to keep the handful that belong to the paper on
 * screen.
 */
export function buildHighlightsQuery(uid: string, paperId: string, overrides?: HighlightOperations) {
  const api = operations(overrides);
  return api.composeQuery(
    highlightsCollection(uid, api),
    api.matching('paperId', '==', paperId),
    api.cap(MAX_HIGHLIGHTS_PER_PAPER),
  );
}

/**
 * A deterministic id means the same selection cannot be stored twice, and it
 * makes removal possible without a lookup.
 *
 * `kind` joins the fingerprint only when it is `ai`, and that asymmetry is
 * deliberate. One passage can carry both your note and the model's answer, so
 * the two must not collide — but folding `kind` in unconditionally would move
 * the id of every highlight already stored, and a moved id is a duplicate: the
 * save-time de-duplication would stop recognising the passage and the second
 * highlight of it would land as a second document. Leaving `user` out keeps
 * every existing id exactly where it is.
 */
export function buildHighlightId({ paperId, level, language, sectionId, paragraphIndex, quote, endParagraphIndex, endQuote, endSectionId, kind, occurrence }: HighlightInput) {
  const fingerprint = [
    cleanText(paperId, 400),
    level,
    language,
    cleanText(sectionId, 40),
    paragraphIndex,
    normalizeHighlightQuote(quote),
  ]
    .concat(endParagraphIndex === undefined ? [] : [endParagraphIndex, normalizeHighlightQuote(endQuote)])
    .concat(endSectionId === undefined ? [] : [cleanText(endSectionId, 40), oneLine(endQuote)])
    .concat(kind === 'ai' ? ['ai'] : [])
    .concat(occurrence ? [`#${occurrence}`] : []).join('|');

  // FNV-1a: short, stable, and enough to separate selections within one paper.
  let hash = 0x811c9dc5;
  for (let index = 0; index < fingerprint.length; index += 1) {
    hash ^= fingerprint.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `h${hash.toString(16).padStart(8, '0')}${fingerprint.length.toString(36)}`;
}

export function exceedsQuoteLimit(quote: string, endQuote = '') {
  return quote.length > MAX_QUOTE_LENGTH || endQuote.length > MAX_QUOTE_LENGTH;
}

export const FULL_TEXT_LEVEL = 'full-text';
const LEVELS = ['beginner', 'university', 'researcher', FULL_TEXT_LEVEL];
export const HIGHLIGHT_COLORS = ['yellow', 'teal', 'sky', 'violet', 'rose'] as const;
export type HighlightColor = typeof HIGHLIGHT_COLORS[number];
export const highlightColor = (highlight: { color?: HighlightColor }): HighlightColor => highlight.color ?? 'yellow';

/** The desktop reader groups agent marks with AI answers. Saving and undoing them keep their distinct kinds. */
export function isModelHighlight(highlight: Pick<UserHighlight, 'kind'>, includeAgent: boolean) {
  return highlight.kind === 'ai' || (includeAgent && highlight.kind === 'agent');
}

export function normalizeUserHighlight(input: HighlightInput | null | undefined): Omit<UserHighlight, 'id'> | null {
  const level = LEVELS.includes(input?.level as string)
    ? input!.level as string
    : 'university';
  const quote = level === FULL_TEXT_LEVEL
    ? oneLine(input?.quote)
    : normalizeHighlightQuote(input?.quote).slice(0, MAX_QUOTE_LENGTH);
  if (quote.length < (level === FULL_TEXT_LEVEL ? 1 : HIGHLIGHT_MIN_QUOTE_LENGTH)) return null;
  const paragraphIndex = Number.parseInt(input?.paragraphIndex as string, 10);
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0 || paragraphIndex > 100) return null;
  const language = 'en';
  const sectionId = cleanText(input?.sectionId, 40);
  const paperId = cleanText(input?.paperId, 400);
  if (!sectionId || !paperId) return null;
  // A passage that runs into later paragraphs of the same section keeps where
  // it ends: the last paragraph and the words of it that were selected.
  const endParagraphIndex = Number.parseInt(input?.endParagraphIndex as string, 10);
  const endQuote = normalizeHighlightQuote(input?.endQuote);
  // In the paper's own text a passage may run into later paragraphs, named by their own ids.
  const endSectionId = level === FULL_TEXT_LEVEL ? cleanText(input?.endSectionId, 40) : '';
  const endText = oneLine(input?.endQuote);
  const crosses = Boolean(endSectionId) && endSectionId !== sectionId && endText.length > 0;
  const spans = !crosses && Number.isInteger(endParagraphIndex)
    && endParagraphIndex > paragraphIndex
    && endParagraphIndex <= 100
    && endQuote.length > 0;
  if (level === FULL_TEXT_LEVEL && exceedsQuoteLimit(quote, crosses ? endText : endQuote)) return null;

  // Three things live in this collection now, and `kind` is what tells them
  // apart: a bare highlight, a highlight with your note on it, and an answer the
  // model wrote about the passage. The first two are `user` — a note is a
  // highlight that acquired words — and only the third is `ai`. A fourth, `agent`,
  // is a highlight (with or without a note) the reader's own agent made in the
  // Mac app. It is not in the id's fingerprint, so it lands on the id the
  // reader's own highlight of the same passage has.
  const kind = input?.kind === 'ai' || input?.kind === 'agent' ? input.kind : 'user';
  const note = cleanText(input?.note, MAX_NOTE_LENGTH);
  const occurrence = Number.parseInt(input?.occurrence as string, 10);
  const later = Number.isSafeInteger(occurrence) && occurrence >= 1 && (level === FULL_TEXT_LEVEL || occurrence <= MAX_SUMMARY_OCCURRENCE);
  const picked: unknown = input?.color;
  const color = HIGHLIGHT_COLORS.some(option => option === picked) && picked !== 'yellow' ? picked as HighlightColor : null;
  // An AI annotation with no text is not an annotation: it is a mark claiming an
  // answer that does not exist, and it would render as an empty card.
  if (kind === 'ai' && !note) return null;

  return {
    paperId,
    level,
    language,
    sectionId,
    paragraphIndex,
    quote,
    ...(spans ? { endParagraphIndex, endQuote: endQuote.slice(0, MAX_QUOTE_LENGTH) } : {}),
    ...(crosses ? { endSectionId, endQuote: endText } : {}),
    kind,
    ...(note ? { note } : {}),
    ...(color ? { color } : {}),
    ...(later ? { occurrence } : {}),
    paperTitle: cleanText(input?.paperTitle, 1_000),
  };
}

const desktopHighlights = desktopReadingCache<UserHighlight[]>('highlights', (value, paperId) => {
  if (!Array.isArray(value) || value.length > MAX_HIGHLIGHTS_PER_PAPER) return null;
  const items: UserHighlight[] = [];
  for (const item of value) {
    if (!item || typeof item.id !== 'string' || !item.id || item.paperId !== paperId) return null;
    const highlight = normalizeUserHighlight(item);
    if (!highlight) return null;
    items.push({ id: item.id, ...highlight, createdAt: item.createdAt });
  }
  return items;
});

/** `checking` and `cached` include a server read still being retried; `unavailable` is one that gave up, offline or refused. */
export type HighlightReadStatus = 'checking' | 'cached' | 'unavailable' | 'ready';

/**
 * Why highlights are `unavailable`: the Mac is offline, the account gave no answer within the
 * bounded retries, a listener or read failed (with its Firestore error code when it has one), or
 * the account they belong to is not the one signed in.
 */
export type HighlightReadProblem = { kind: 'offline' } | { kind: 'no-answer' } | { kind: 'error'; code?: string } | { kind: 'signed-out' };

/** Saved account rows, separate from the reader's optimistic edits and removals. */
export interface SavedReaderAnnotations {
  uid: string;
  paperId: string;
  status: HighlightReadStatus;
  annotations: readonly UserHighlight[];
  /** Only with `unavailable`. */
  problem?: HighlightReadProblem;
}

export interface UserHighlightChanges {
  uid: string;
  paperId: string;
  changes: readonly { id: string; before: UserHighlight | null; after: UserHighlight | null }[];
}

/** Includes the server stamp so a later save of identical text is still a different write. */
function sameHighlight(stored: Record<string, unknown> | undefined, expected: UserHighlight | null) {
  if (!expected) return stored === undefined;
  if (!stored) return false;
  const keys = Object.keys(expected).filter(key => key !== 'id');
  return Object.keys(stored).length === keys.length && keys.every(key => {
    const before = stored[key];
    const after = expected[key as keyof UserHighlight];
    return before === after || (before instanceof Timestamp && after instanceof Timestamp && before.isEqual(after));
  });
}

/** Only two complete server snapshots can establish what was created, changed or deleted. */
export function readerAnnotationChanges(before: SavedReaderAnnotations | null, after: SavedReaderAnnotations | null): UserHighlightChanges | null {
  if (!before || !after || before.status !== 'ready' || after.status !== 'ready'
    || before.uid !== after.uid || before.paperId !== after.paperId
    || before.annotations.length >= MAX_HIGHLIGHTS_PER_PAPER || after.annotations.length >= MAX_HIGHLIGHTS_PER_PAPER) return null;
  const earlier = new Map(before.annotations.map(row => [row.id, row]));
  const later = new Map(after.annotations.map(row => [row.id, row]));
  if (earlier.size !== before.annotations.length || later.size !== after.annotations.length
    || [...before.annotations, ...after.annotations].some(row => !row.id || row.paperId !== after.paperId)) return null;
  const changes: UserHighlightChanges['changes'][number][] = [];
  for (const id of new Set([...earlier.keys(), ...later.keys()])) {
    const previous = earlier.get(id) ?? null;
    const next = later.get(id) ?? null;
    const fields = next ? Object.fromEntries(Object.entries(next).filter(([key]) => key !== 'id')) : undefined;
    if (!sameHighlight(fields, previous)) changes.push({ id, before: previous ? { ...previous } : null, after: next ? { ...next } : null });
  }
  return changes.length ? { uid: after.uid, paperId: after.paperId, changes } : null;
}

// A query losing its last document can have hasPendingWrites=false before the delete is acknowledged.
const pendingRemovals = new Map<string, Set<Promise<void>>>();

/** Restore an acknowledged annotation change only while every affected server row still matches it. */
export async function restoreUserHighlightChanges(receipt: UserHighlightChanges, overrides?: HighlightOperations): Promise<'restored' | 'changed' | 'failed'> {
  const api = operations(overrides);
  const user = api.authentication.currentUser;
  const { uid, paperId, changes } = receipt;
  if (!user || user.uid !== uid || !paperId || changes.length === 0 || changes.length > 2 * MAX_HIGHLIGHTS_PER_PAPER
    || new Set(changes.map(change => change.id)).size !== changes.length
    || changes.some(change => !change.id || change.id.includes('/') || change.id.length > 200
      || (!change.before && !change.after)
      || [change.before, change.after].some(row => row && (row.id !== change.id || row.paperId !== paperId)))) return 'failed';
  const key = JSON.stringify([uid, paperId]);
  const removing = pendingRemovals.get(key) ?? new Set<Promise<void>>();
  const references = changes.map(change => api.reference(highlightsCollection(uid, api), change.id));
  const write = api.transact(api.database, async transaction => {
    if (api.authentication.currentUser !== user) return 'failed' as const;
    const stored = await Promise.all(references.map(reference => transaction.get(reference)));
    if (api.authentication.currentUser !== user) return 'failed' as const;
    if (stored.some((row, index) => !sameHighlight(row.exists() ? row.data() : undefined, changes[index].after))) return 'changed' as const;
    for (const [index, change] of changes.entries()) {
      if (change.before) {
        const fields = Object.fromEntries(Object.entries(change.before).filter(([key]) => key !== 'id' && key !== 'createdAt'));
        transaction.set(references[index], { ...fields, createdAt: serverTimestamp() });
      } else transaction.delete(references[index]);
    }
    return 'restored' as const;
  });
  const settled = write.then(() => undefined, () => undefined);
  if (isDesktop()) {
    removing.add(settled);
    pendingRemovals.set(key, removing);
  }
  try {
    return await write;
  } catch (error) {
    console.warn('Could not undo annotation changes', error);
    return 'failed';
  } finally {
    removing.delete(settled);
    if (!removing.size) pendingRemovals.delete(key);
  }
}

// A code Firestore did not give, or gave as `unknown`, says nothing a reader can use.
const errorCode = (error: unknown) => (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && error.code !== 'unknown' ? error.code : undefined);
const errorProblem = (error: unknown): HighlightReadProblem => {
  const code = errorCode(error);
  return code ? { kind: 'error', code } : { kind: 'error' };
};
const rowsOf = (snapshot: QuerySnapshot) => snapshot.docs.map(entry => ({ ...entry.data() as Omit<UserHighlight, 'id'>, id: entry.id }));

/**
 * Offline, Firestore answers from its cache and never reports an error, so only a server answer
 * makes the rows `ready`. When none has come by the read deadline, or the listener ends in an error
 * that may pass, the watch asks the server again: the same query through `patientRead`, while the
 * status stays `checking` or `cached`. The first time, and only then, it also asks for the
 * Firestore stream to be rebuilt; a rebuild flushes every listener in the app, so it is never
 * repeated, and `patientRead`'s own stall kicks are turned off here.
 *
 * The status is `unavailable`, with its `problem`, offline, once `patientRead`'s attempts are spent
 * (about 18 s after opening: the deadline, then two read budgets), or when the account refuses.
 * The rows already delivered stay. After that verdict the live listener, the `online` event and
 * plain re-reads behind `patientRead`'s backoff (at most one every 14 s, no stream rebuild) can
 * still bring a server answer, which is `ready`. A listener that ended in an error is replaced once
 * a server answer shows the connection works; a replacement that fails before it answers is not
 * replaced again.
 */
export function watchDesktopHighlights(uid: string, paperId: string, receive: (rows: UserHighlight[], status: HighlightReadStatus, problem?: HighlightReadProblem) => void, overrides?: HighlightOperations) {
  const api = operations(overrides);
  const user = api.authentication.currentUser;
  if (user?.uid !== uid) {
    receive([], 'unavailable', { kind: 'signed-out' });
    return () => {};
  }
  const key = JSON.stringify([uid, paperId]);
  const target = buildHighlightsQuery(uid, paperId, overrides);
  let known = desktopHighlights.read(uid).get(paperId);
  let revision = 0;
  let shown: UserHighlight[] = [];
  let closed = false;
  let gaveUp: HighlightReadProblem | null = null;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let recovery: AbortController | null = null;
  // `patientRead` rejected as timed out: its retries still run, but its verdict is given.
  let spent = false;
  let rebuilt = false;
  // Server snapshots the listener has delivered: a read asked before the latest one is older than it.
  let serverAnswers = 0;
  let stopListening: Unsubscribe | null = null;
  // Set before the listener is opened: Firestore may answer before `watch` returns.
  let listening = false;
  // Whether the listener replaces one that failed, and whether it has answered from the server since.
  let replacement = false;
  let answered = false;
  const current = () => !closed && api.authentication.currentUser === user;
  const stopWaiting = () => {
    clearTimeout(deadline);
    deadline = undefined;
  };
  const stopRecovery = () => {
    recovery?.abort();
    recovery = null;
    spent = false;
  };
  const noAnswer = (): HighlightReadProblem => (isOffline() ? { kind: 'offline' } : { kind: 'no-answer' });
  const giveUp = (problem: HighlightReadProblem) => {
    stopWaiting();
    const repeated = JSON.stringify(gaveUp) === JSON.stringify(problem);
    gaveUp = problem;
    if (!repeated) receive(shown, 'unavailable', problem);
  };
  const settle = (rows: UserHighlight[]) => {
    const observed = ++revision;
    const confirm = () => {
      if (revision !== observed || !current()) return;
      stopWaiting();
      stopRecovery();
      gaveUp = null;
      known = rows;
      shown = rows;
      desktopHighlights.change(uid, paperId, () => rows);
      receive(rows, 'ready');
      if (!listening) listen(true);
    };
    const removing = pendingRemovals.get(key);
    if (removing?.size) void Promise.all(removing).then(confirm, () => {});
    else confirm();
  };
  const heal = () => {
    if (recovery || !current()) return;
    const controller = new AbortController();
    recovery = controller;
    spent = false;
    if (!rebuilt && !isOffline()) {
      rebuilt = true;
      recoverStalledStream();
    }
    const answer = ({ snapshot, asked }: { snapshot: QuerySnapshot; asked: number }) => {
      if (controller.signal.aborted) return;
      recovery = null;
      spent = false;
      // The listener has answered from the server since this read was asked, and its answer stands.
      if (asked !== serverAnswers) return;
      settle(rowsOf(snapshot));
    };
    // Cache answers are not answers: the stream rebuild flushes every read waiting on it as one.
    void patientRead(() => {
      const asked = serverAnswers;
      return api.readDocuments(target).then(snapshot => ({ snapshot, asked }));
    }, {
      label: 'highlights',
      isAnswer: ({ snapshot }) => !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites,
      onStall: null,
      signal: controller.signal,
      onLateResult: answer,
    }).then(answer, (error: unknown) => {
      if (controller.signal.aborted || !current()) return;
      if (isReadTimeout(error)) {
        // The retries keep running for `onLateResult`.
        spent = true;
        giveUp(noAnswer());
        return;
      }
      recovery = null;
      giveUp(errorProblem(error));
    });
  };
  const armDeadline = () => {
    deadline ??= setTimeout(() => {
      deadline = undefined;
      if (!current()) return;
      // A verdict cleared by reconnecting is given again when the retries already ran out.
      if (spent) giveUp(noAnswer());
      else heal();
    }, DEFAULT_READ_TIMEOUT_MS);
  };
  const unconfirmed = (rows: UserHighlight[], status: 'checking' | 'cached') => {
    shown = rows;
    // Offline is a verdict only while it lasts: back online, the server gets a deadline again.
    if (gaveUp?.kind === 'offline' && !isOffline()) gaveUp = null;
    if (!gaveUp && isOffline()) {
      gaveUp = { kind: 'offline' };
      heal();
    }
    if (gaveUp) {
      stopWaiting();
      receive(rows, 'unavailable', gaveUp);
      return;
    }
    armDeadline();
    receive(rows, status);
  };
  function listen(replacing: boolean) {
    listening = true;
    replacement = replacing;
    answered = false;
    stopListening = api.watch(target, { includeMetadataChanges: true }, snapshot => {
      if (!current() || snapshot.metadata.hasPendingWrites) {
        revision++;
        return;
      }
      // A replacement is opened on a confirmed set, and its cache cannot unconfirm it.
      if (snapshot.metadata.fromCache && replacement && !answered) return;
      const rows = rowsOf(snapshot);
      if (snapshot.metadata.fromCache) {
        revision++;
        // Firestore's memory cache can hold just one document of a larger query.
        unconfirmed(known ?? rows, known || rows.length ? 'cached' : 'checking');
        return;
      }
      answered = true;
      serverAnswers++;
      settle(rows);
    }, error => {
      revision++;
      listening = false;
      if (!current()) return;
      if (!isTransientReadError(error) || (replacement && !answered)) {
        if (error.code === 'permission-denied' || error.code === 'unauthenticated') {
          known = undefined;
          desktopHighlights.change(uid, paperId, () => null);
        }
        stopRecovery();
        shown = known ?? [];
        giveUp(errorProblem(error));
        return;
      }
      if (!gaveUp) unconfirmed(known ?? shown, known || shown.length ? 'cached' : 'checking');
      heal();
    });
  }
  unconfirmed(known ?? [], known ? 'cached' : 'checking');
  listen(false);
  return () => {
    closed = true;
    revision++;
    stopWaiting();
    stopRecovery();
    stopListening?.();
  };
}

export async function listUserHighlights(uid: string | null | undefined, paperId: unknown, overrides?: HighlightOperations): Promise<UserHighlight[]> {
  if (!uid) return [];
  const target = cleanText(paperId, 400);
  // No paper, no highlights. This used to mean "hand over the whole
  // collection", which is precisely the read amplification the query above
  // exists to remove, and `normalizeUserHighlight` refuses to store a highlight
  // without a `paperId`, so an empty target can never have a legitimate match.
  if (!target) return [];
  const api = operations(overrides);
  try {
    const snapshot = await api.readDocuments(buildHighlightsQuery(uid, target, overrides));
    return snapshot.docs.map(entry => ({ id: entry.id, ...entry.data() as Omit<UserHighlight, 'id'> }));
  } catch (error) {
    console.warn('Could not load highlights', error);
    return [];
  }
}

// A transaction can still be reading when a later delete or colour change arrives.
// Keep the order through Firestore's acknowledgement, even after the reader times out.
const highlightWrites = new Map<string, Promise<boolean>>();

function writeInOrder<T extends UserHighlight | 'changed' | null | void>(uid: string, id: string, write: (confirmed: boolean) => Promise<T>) {
  const key = JSON.stringify([uid, id]);
  const previous = highlightWrites.get(key);
  const result = previous ? previous.then(write) : write(true);
  const confirmed = result.then(value => value !== null && value !== 'changed', () => false);
  highlightWrites.set(key, confirmed);
  void confirmed.then(() => {
    if (highlightWrites.get(key) === confirmed) highlightWrites.delete(key);
  });
  return result;
}

function changeStoredHighlight<T extends void | 'changed'>(uid: string, id: string, change: () => Promise<T>) {
  const user = auth.currentUser;
  return writeInOrder(uid, id, async confirmed => {
    // A refused or conflicting save may have left another device's note at this ID.
    if (!confirmed || user?.uid !== uid || auth.currentUser !== user) return 'changed' as const;
    return change();
  });
}

async function storeHighlight(uid: string, highlight: Omit<UserHighlight, 'id'>) {
  const id = buildHighlightId(highlight);
  const user = auth.currentUser;
  const saved: UserHighlight = { id, ...highlight };
  await writeInOrder(uid, id, async () => {
    if (auth.currentUser !== user) throw new Error('The active account changed.');
    const reference = doc(highlightsCollection(uid), id);
    await setDoc(reference, { ...highlight, createdAt: serverTimestamp() });
    // Desktop receives the stamp through its listener. On the web, keep the
    // acknowledged local revision for the next overlap check without a server read.
    if (isDesktop() || auth.currentUser !== user) return;
    try {
      const entry = await getDocFromCache(reference);
      const fields = entry.data();
      const createdAt = fields?.createdAt;
      if (!entry.metadata.hasPendingWrites && createdAt instanceof Timestamp && sameHighlight(fields, { ...saved, createdAt })) {
        saved.createdAt = createdAt;
      }
    } catch (error) {
      // The write succeeded. An evicted record must survive a later merge.
      if ((error as FirestoreError)?.code !== 'unavailable') console.warn('Could not confirm the cached highlight revision', error);
    }
  });
  if (auth.currentUser?.uid === uid) desktopHighlights.change(uid, highlight.paperId, current => {
    if (!current) return null;
    const others = current.filter(row => row.id !== id);
    return others.length < MAX_HIGHLIGHTS_PER_PAPER ? [...others, saved] : null;
  });
  return saved;
}

export async function saveUserHighlight(uid: string | null | undefined, input: HighlightInput, expected?: UserHighlight | null) {
  if (!uid) return null;
  const highlight = normalizeUserHighlight(input);
  if (!highlight) return null;
  if (expected !== undefined) {
    const saved = await saveCheckedHighlight(uid, highlight, expected);
    return saved === 'changed' ? null : saved;
  }
  try {
    return await storeHighlight(uid, highlight);
  } catch (error) {
    console.warn('Could not save highlight', error);
    return null;
  }
}

/** Add requires an empty slot. Replace applies only to the exact note the reader saw. */
export async function saveAnswerHighlight(uid: string, input: HighlightInput, expected: UserHighlight | null, overrides?: HighlightOperations) {
  const highlight = normalizeUserHighlight(input);
  if (highlight?.kind !== 'ai' || highlight.note !== input.note) return null;
  if (expected && expected.kind !== 'ai') return 'changed' as const;
  return saveCheckedHighlight(uid, highlight, expected, overrides);
}

async function saveCheckedHighlight(uid: string, highlight: Omit<UserHighlight, 'id'>, expected: UserHighlight | null, overrides?: HighlightOperations) {
  const api = operations(overrides);
  const user = api.authentication.currentUser;
  if (!user || user.uid !== uid) return null;
  const id = buildHighlightId(highlight);
  if (expected && (expected.id !== id || expected.paperId !== highlight.paperId)) return 'changed' as const;
  const reference = api.reference(highlightsCollection(uid, api), id);
  let sent = false;
  try {
    return await writeInOrder(uid, id, () => api.transact(api.database, async transaction => {
      if (api.authentication.currentUser !== user) return null;
      const current = await transaction.get(reference);
      if (api.authentication.currentUser !== user) return null;
      const stored = current.exists() ? current.data() : undefined;
      if (!sameHighlight(stored, expected)) {
        // Firestore runs this again when the answer to its commit is lost. The row can then be the one it wrote.
        const landed = sent && stored?.createdAt instanceof Timestamp && sameHighlight(stored, { id, ...highlight, createdAt: stored.createdAt });
        return landed ? { id, ...highlight } : 'changed' as const;
      }
      sent = true;
      transaction.set(reference, { ...highlight, createdAt: serverTimestamp() });
      return { id, ...highlight };
    }));
  } catch (error) {
    console.warn('Could not save highlight', error);
    return null;
  }
}

const refusedByRules = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'permission-denied';

/**
 * Saves a highlight the reader's agent made. When it is not saved, `refused` says whether
 * the account's rules refused it, which every later write of the agent's would be too,
 * rather than the write failing on its own.
 */
export async function saveAgentHighlight(uid: string, input: HighlightInput): Promise<{ saved: UserHighlight; refused?: never } | { saved: null; refused: boolean }> {
  const highlight = normalizeUserHighlight(input);
  if (!highlight) return { saved: null, refused: false };
  try {
    return { saved: await storeHighlight(uid, highlight) };
  } catch (error) {
    console.warn('Could not save highlight', error);
    return { saved: null, refused: refusedByRules(error) };
  }
}

export async function recolorUserHighlight(uid: string, highlightId: string, color: HighlightColor) {
  // Rules require the write timestamp even when only the colour changes.
  const outcome = await changeStoredHighlight(uid, highlightId, () => updateDoc(doc(highlightsCollection(uid), highlightId), {
    color: color === 'yellow' ? deleteField() : color,
    createdAt: serverTimestamp(),
  }));
  if (outcome === 'changed') throw new Error('The saved highlight could not be confirmed.');
}

/**
 * Takes a highlight of the reader's agent off the account, only while the server's copy is
 * still the agent's: one the reader has since given a note of their own, on any device, is
 * theirs and stays (`kept`). `restore`: the agent's earlier version of it, written back instead
 * of deleting, when what is taken back is a note the agent added. The read needs a connection,
 * so offline this fails rather than queue a delete.
 */
export async function removeAgentHighlight(uid: string, highlightId: string, paperId: string, { restore, overrides }: { restore?: HighlightInput; overrides?: HighlightOperations } = {}): Promise<'removed' | 'kept' | 'failed'> {
  const api = operations(overrides);
  const key = JSON.stringify([uid, paperId]);
  const removing = pendingRemovals.get(key) ?? new Set<Promise<void>>();
  const reference = api.reference(highlightsCollection(uid, api), cleanText(highlightId, 200));
  const earlier = restore ? normalizeUserHighlight(restore) : null;
  const write = api.transact(api.database, async (transaction) => {
    const stored = await transaction.get(reference);
    if (!stored.exists()) return 'removed' as const;
    if (stored.data().kind !== 'agent') return 'kept' as const;
    if (earlier) transaction.set(reference, { ...earlier, createdAt: serverTimestamp() });
    else transaction.delete(reference);
    return 'removed' as const;
  });
  const settled = write.then(() => undefined, () => undefined);
  if (isDesktop()) {
    removing.add(settled);
    pendingRemovals.set(key, removing);
  }
  try {
    const outcome = await write;
    if (outcome === 'removed' && auth.currentUser?.uid === uid) {
      desktopHighlights.change(uid, paperId, (current) => {
        if (!current) return null;
        return earlier ? current.map(row => (row.id === highlightId ? { id: row.id, ...earlier } : row)) : current.filter(row => row.id !== highlightId);
      });
    }
    return outcome;
  } catch (error) {
    console.warn('Could not remove highlight', error);
    return 'failed' as const;
  } finally {
    removing.delete(settled);
    if (!removing.size) pendingRemovals.delete(key);
  }
}

export async function removeUserHighlight(uid: string | null | undefined, highlightId: string, paperId: string, expected?: UserHighlight) {
  if (!uid || !highlightId || auth.currentUser?.uid !== uid) return false;
  const user = auth.currentUser;
  const key = JSON.stringify([uid, paperId]);
  const removing = pendingRemovals.get(key) ?? new Set<Promise<void>>();
  const id = cleanText(highlightId, 200);
  const write = changeStoredHighlight(uid, id, async () => {
    const reference = doc(highlightsCollection(uid), id);
    if (!expected && !isDesktop()) return deleteDoc(reference);
    if (!expected || expected.id !== id || expected.paperId !== paperId) return 'changed' as const;
    return runTransaction(db, async transaction => {
      if (auth.currentUser !== user) return 'changed' as const;
      const current = (await transaction.get(reference)).data();
      if (auth.currentUser !== user || !sameHighlight(current, expected)) return 'changed' as const;
      transaction.delete(reference);
    });
  });
  const settled = write.then(() => undefined, () => undefined);
  if (isDesktop()) {
    removing.add(settled);
    pendingRemovals.set(key, removing);
  }
  try {
    if (await write === 'changed') return 'changed' as const;
    if (auth.currentUser?.uid === uid) desktopHighlights.change(uid, paperId, current =>
      current?.filter(row => row.id !== highlightId) ?? null);
    return true;
  } catch (error) {
    console.warn('Could not remove highlight', error);
    return false;
  } finally {
    removing.delete(settled);
    if (!removing.size) pendingRemovals.delete(key);
  }
}

/**
 * Groups stored highlights by section and paragraph so a paragraph can be
 * rendered with only the anchors that belong to it.
 */
export function indexHighlightsByParagraph(
  highlights: ReadonlyArray<Pick<UserHighlight, 'id' | 'quote' | 'level' | 'language' | 'sectionId' | 'paragraphIndex' | 'endParagraphIndex' | 'endQuote' | 'kind' | 'color'>> = [],
  { level, language, paragraphText }: { level?: string; language?: string; paragraphText?: (sectionId: string, paragraphIndex: number) => string | null } = {},
) {
  const index = new Map<string, Array<Pick<UserHighlight, 'id' | 'quote'> & { kind: string; source: string; color?: HighlightColor; fresh?: boolean; pending?: boolean }>>();
  const desktop = isDesktop();
  for (const highlight of highlights) {
    if (level && highlight.level !== level) continue;
    if (language && highlight.language !== language) continue;
    const kind = isModelHighlight(highlight, desktop) ? 'ai' : 'user';
    for (const segment of passageSegments(highlight, paragraphText)) {
      const key = `${highlight.sectionId}:${segment.paragraphIndex}`;
      index.set(key, [...(index.get(key) || []), { id: highlight.id, quote: segment.quote, kind, source: kind, ...(highlight.kind !== 'ai' ? { color: highlightColor(highlight) } : {}) }]);
    }
  }
  return index;
}

/**
 * A passage as one line of text, in the words the paper paints: its start, and
 * where it ends when it spans paragraphs. Each end is read alone, because a
 * brace or command a selection cut belongs to the paragraph it was cut in.
 */
export function passageQuote({ quote, endQuote }: Pick<UserHighlight, 'quote' | 'endQuote'>) {
  return endQuote ? `${paintedQuote(quote)} … ${paintedQuote(endQuote)}` : paintedQuote(quote);
}

/**
 * The paragraphs a passage covers and the words of each: the selected end of
 * the first, every paragraph in between whole, and the selected start of the
 * last. A passage inside one paragraph is one segment.
 */
export function passageSegments(
  passage: Pick<UserHighlight, 'sectionId' | 'paragraphIndex' | 'quote' | 'endParagraphIndex' | 'endQuote'>,
  paragraphText?: (sectionId: string, paragraphIndex: number) => string | null,
) {
  const segments = [{ paragraphIndex: passage.paragraphIndex, quote: passage.quote }];
  const end = passage.endParagraphIndex;
  if (end === undefined || end <= passage.paragraphIndex || !passage.endQuote) return segments;
  for (let index = passage.paragraphIndex + 1; index < end; index += 1) {
    const text = paragraphText?.(passage.sectionId, index);
    if (text) segments.push({ paragraphIndex: index, quote: text });
  }
  segments.push({ paragraphIndex: end, quote: passage.endQuote });
  return segments;
}
