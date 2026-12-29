import { isDesktop } from '../services/desktop.ts';
import type { OwnList } from './own-lists.ts';
import type { Paper } from '../models/paper.ts';
import type { EditorOverleafAccount, EditorOverleafProject } from '../models/latex-editor.ts';
import type { ZoteroStatus } from '../services/zotero-service.ts';

import { mergeListPaperCopies } from './list-paper-copies.ts';
import { readStoredListPapers, saveStoredListPapers } from './user-scoped-storage.ts';
import { createSessionCache } from './session-cache.ts';

/**
 * The session caches the account's own screens share.
 *
 * They live here rather than inside one component because several screens read
 * the same documents: the lists page and the save modal read the lists. With a
 * cache per component each crossing paid for the same read again and sat on a
 * spinner while it happened.
 *
 * Keys carry the uid so no account can ever be served another account's entry.
 * Paper metadata also survives reloads in bounded, account-scoped device storage.
 */
// The sidebar stays mounted across account warm-up, reorders and Undo.
export const libraryChanges = new EventTarget();
export const ownListsCache = createSessionCache<OwnList[]>({ maxEntries: 4 });
/**
 * Paper metadata the lists screen has already paid for, keyed by uid.
 *
 * `savedPapers` on that screen is plain component state, so leaving a list to
 * read a paper and coming back re-fetched every document the tab had in its
 * hands seconds earlier — and Firestore's own cache cannot cover it, because
 * `firebase.js` deliberately keeps the in-memory one with no persistence.
 *
 * One entry per account rather than per paper: the value is the whole
 * `{ [paperId]: paper }` map, which is what the screen seeds its state from, and
 * an LRU over individual papers would evict the middle of a list.
 */
export const listPapersCache = createSessionCache<Record<string, Partial<Paper>>>({ maxEntries: 2 });

/**
 * How long a lists read stays good enough to reuse without asking again.
 *
 * Saving papers in a burst is the case this exists for: the save modal opens
 * once per paper, and every open used to re-read all sixty list documents.
 * Fifty saves meant fifty full re-reads on a channel already carrying a write
 * per save to the same document, and that is what saturated into an endless
 * skeleton. Inside this window the modal trusts what it has.
 *
 * Correctness comes from write-through, not from luck: `handleSave` folds its
 * own edit into the cached lists before the window expires, and the lists page
 * stamps the cache from its own authoritative read. What is left is a list
 * renamed on ANOTHER device going unnoticed for at most this long — a price
 * worth one thirtieth of the reads.
 */
export const OWN_LISTS_FRESH_MS = 30_000;

const ownListsReadAt = new Map<string, number>();

/** Caches a lists read and stamps it fresh. Both readers of the collection use it. */
export function rememberOwnLists(uid: string | undefined, lists: OwnList[]) {
  if (!uid || !Array.isArray(lists)) return;
  ownListsCache.set(uid, lists);
  if (isDesktop()) libraryChanges.dispatchEvent(new Event(uid));
  ownListsReadAt.set(uid, Date.now());
}

/** Updates the cached lists in place, without claiming they were re-read. */
export function reviseOwnLists(uid: string | undefined, lists: OwnList[]) {
  if (!uid || !Array.isArray(lists)) return;
  ownListsCache.set(uid, lists);
  if (isDesktop()) libraryChanges.dispatchEvent(new Event(uid));
}

/**
 * True when the cached lists are recent enough to skip the read entirely.
 * Pure but for the clock, which is injectable so the tests never wait.
 */
export function ownListsAreFresh(uid: string, now = Date.now(), ttlMs = OWN_LISTS_FRESH_MS) {
  if (!uid || !ownListsCache.get(uid)) return false;
  const readAt = ownListsReadAt.get(uid);
  return typeof readAt === 'number' && now - readAt < ttlMs;
}

export function forgetOwnLists(uid: string | undefined) {
  if (!uid) return;
  ownListsCache.delete(uid);
  if (isDesktop()) libraryChanges.dispatchEvent(new Event(uid));
  ownListsReadAt.delete(uid);
}

/** The papers this account's lists screen has already resolved. */
export function readListPapers(uid: string, storage?: Parameters<typeof readStoredListPapers>[1]) {
  if (!uid) return undefined;
  let papers = listPapersCache.get(uid);
  if (!papers) {
    papers = readStoredListPapers(uid, storage);
    listPapersCache.set(uid, papers);
  }
  return papers;
}

/**
 * Folds newly resolved papers into what the account already had.
 *
 * Merged rather than replaced: a list is opened one at a time, and replacing
 * would throw away the previous list's papers on every visit — which is the
 * re-fetching this cache exists to stop. Each copy is merged by the rule the
 * screen's own state uses (`mergeListPaperCopies`), so the next visit is
 * seeded with the copy the screen showed, not the one that arrived last.
 */
export function rememberListPapers(uid: string, papers: Record<string, Partial<Paper>>, source: 'saved' | 'interaction', storage?: Parameters<typeof saveStoredListPapers>[2]) {
  if (!uid || !papers || typeof papers !== 'object') return;
  const merged = mergeListPaperCopies(readListPapers(uid, storage) ?? {}, papers, source);
  // Move received entries to the end so the bounded device copy keeps them first.
  const next = { ...merged };
  for (const id of Object.keys(papers)) {
    delete next[id];
    next[id] = merged[id];
  }
  listPapersCache.set(uid, next);
  saveStoredListPapers(uid, next, storage);
}

/**
 * The papers whose `savedPapers` read has answered this session, keyed by
 * uid: the document came back, or the server confirmed there is none. Until
 * it has, a paper the lists hold no field or date for is read again
 * (`listPaperNeedsRead`), so a failed read stays retryable.
 */
const listSavedAnswers = createSessionCache<Set<string>>({ maxEntries: 2 });
const savedAnswerListeners = new Set<() => void>();

export function rememberSavedAnswers(uid: string, paperIds: string[]) {
  if (!uid || paperIds.length === 0) return;
  listSavedAnswers.set(uid, new Set([...(listSavedAnswers.get(uid) ?? []), ...paperIds]));
  savedAnswerListeners.forEach(listener => listener());
}

export function savedAnswered(uid: string | undefined, paperId: string) {
  return Boolean(uid && listSavedAnswers.get(uid)?.has(paperId));
}

/**
 * The account's answered papers for `useSyncExternalStore`: a new set after
 * each change and the same set otherwise. A screen that subscribes renders
 * again when an answer changes nothing else it holds, such as a confirmed
 * absence that arrives after its row stopped waiting.
 */
export function savedAnswersOf(uid: string | undefined): ReadonlySet<string> | undefined {
  return uid ? listSavedAnswers.get(uid) : undefined;
}

/** Calls `listener` after the answered papers change; returns the unsubscribe. */
export function subscribeSavedAnswers(listener: () => void) {
  savedAnswerListeners.add(listener);
  return () => {
    savedAnswerListeners.delete(listener);
  };
}

/**
 * The papers the lists asked a provider the field of this session
 * (`readPaperFields`) and got an answer for, keyed by uid, so a paper the
 * provider does not name is not asked on every visit to its list. A paper
 * whose request failed is left out and asked again.
 */
const listFieldAnswers = createSessionCache<Set<string>>({ maxEntries: 2 });

export function rememberFieldAnswers(uid: string, paperIds: string[]) {
  if (!uid || paperIds.length === 0) return;
  listFieldAnswers.set(uid, new Set([...(listFieldAnswers.get(uid) ?? []), ...paperIds]));
}

export function fieldAnswered(uid: string | undefined, paperId: string) {
  return Boolean(uid && listFieldAnswers.get(uid)?.has(paperId));
}

/** End the account's paper session, including the answers that suppress reads. */
export function forgetListPapers(uid: string | undefined) {
  if (!uid) return;
  listPapersCache.delete(uid);
  listSavedAnswers.delete(uid);
  listFieldAnswers.delete(uid);
  savedAnswerListeners.forEach(listener => listener());
}

/** Bumped when an account signs out, so nothing begun in its old session lands in a new one. */
const settingsSessions = new Map<string, number>();

/**
 * `flag` and `restore` keep one boolean of the answer in the Mac app's storage, so the next window
 * opens with it. Without them the answer lives in this window's memory only.
 */
function settingsAnswer<T>(name: string, flag?: (value: T) => boolean, restore?: (flag: boolean) => T) {
  const cache = createSessionCache<{ value: T; checkedAt: number }>({ maxEntries: 2 });
  const pending = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  const key = (uid: string) => `papertok_desktop_${name}_v1:${encodeURIComponent(uid)}`;
  const session = (uid: string) => settingsSessions.get(uid) ?? 0;

  function entry(uid: string) {
    const known = cache.get(uid);
    if (known || !restore || !isDesktop()) return known;
    try {
      const raw = window.localStorage.getItem(key(uid));
      if (!raw) return;
      const stored: unknown = JSON.parse(raw);
      if (!Array.isArray(stored) || typeof stored[0] !== 'boolean' || !Number.isSafeInteger(stored[1])) return;
      const found = { value: restore(stored[0]), checkedAt: Number(stored[1]) };
      cache.set(uid, found);
      return found;
    } catch {
      return undefined;
    }
  }

  function remember(uid: string, value: T) {
    const checkedAt = Date.now();
    cache.set(uid, { value, checkedAt });
    if (flag && isDesktop()) {
      try {
        window.localStorage.setItem(key(uid), JSON.stringify([flag(value), checkedAt]));
      } catch { /* The current window still has the answer. */ }
    }
    listeners.forEach(notify => notify());
  }

  return {
    get: (uid: string) => entry(uid)?.value,
    /** When the answer was last read, in epoch milliseconds. */
    checkedAt: (uid: string) => entry(uid)?.checkedAt,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    refresh(uid: string, read: () => Promise<T>) {
      const running = pending.get(uid);
      if (running) return running;
      const known = entry(uid);
      const age = known && Date.now() - known.checkedAt;
      if (isDesktop() && age !== undefined && age >= 0 && age < 60_000) return Promise.resolve();
      const request = read().then(value => {
        if (pending.get(uid) === request) remember(uid, value);
      }).finally(() => {
        if (pending.get(uid) === request) pending.delete(uid);
      });
      pending.set(uid, request);
      return request;
    },
    startChange(uid: string) {
      const begun = session(uid);
      return (value: T) => {
        if (session(uid) !== begun) return false;
        pending.delete(uid);
        remember(uid, value);
        return true;
      };
    },
    forget(uid: string) {
      pending.delete(uid);
      cache.delete(uid);
      if (flag && isDesktop()) {
        try { window.localStorage.removeItem(key(uid)); } catch { /* Storage is unavailable. */ }
      }
      listeners.forEach(notify => notify());
    },
  };
}

export const zoteroAnswer = settingsAnswer<ZoteroStatus>('zotero', status => status.connected,
  connected => ({ connected, username: null, sentAt: null }));
export const authorMetricsAnswer = settingsAnswer<boolean>('author_metrics', enabled => enabled, enabled => enabled);
/** Who is signed in to Overleaf in the Mac app (services/overleaf-account.ts). Like Zotero's, only the flag outlives the window. */
export const overleafAnswer = settingsAnswer<EditorOverleafAccount>('overleaf', account => account.connected,
  connected => ({ connected, name: null, email: null }));

/**
 * The account's Overleaf projects as last listed in this window (services/overleaf-account.ts), so
 * the editor's dialog lists them as it opens. Never stored: their names are the reader's own.
 */
export const overleafProjectsAnswer = settingsAnswer<EditorOverleafProject[]>('overleaf_projects');

export function forgetSettingsAnswers(uid: string | undefined) {
  if (!uid) return;
  settingsSessions.set(uid, (settingsSessions.get(uid) ?? 0) + 1);
  zoteroAnswer.forget(uid);
  authorMetricsAnswer.forget(uid);
  overleafAnswer.forget(uid);
  overleafProjectsAnswer.forget(uid);
}
