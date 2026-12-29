import type { OwnList, ListSnapshot } from '../utils/own-lists.ts';

/**
 * Warm the signed-in account's own lists so the first open of the lists page
 * or the save-to-list modal is not a cold Firestore handshake.
 *
 * Session caches die on reload. localStorage already remembers the lists; this
 * module hydrates the session cache from that, then revalidates in the
 * background. The first paint of those screens can then use data this device
 * already had, instead of waiting for a channel that has not opened yet.
 */

import { isDesktop } from './desktop.ts';
import { DEFAULT_READ_TIMEOUT_MS } from '../utils/bounded-read.ts';
import { collection, getDocs, limit, query } from 'firebase/firestore';
import { auth, db } from './firebase.ts';
import { OWN_LISTS_PAGE_SIZE, snapshotIsAuthoritative } from '../utils/own-lists.ts';
import { ownListsCache, rememberOwnLists, reviseOwnLists } from '../utils/profile-session-caches.ts';
import { readStoredLists, saveStoredLists } from '../utils/user-scoped-storage.ts';

type ReadOptions = {
  storage?: Parameters<typeof readStoredLists>[1];
  readLists?: (uid: string) => Promise<ListSnapshot>;
  currentUid?: () => string | null | undefined;
};

const warmed = new Set<string>();
const reading = new Map<string, { result: Promise<ListSnapshot>; replacement: { result?: Promise<ListSnapshot> }; started: number; lists?: OwnList[] }>();

export function resetAccountWarmup(uid?: string) {
  if (uid) {
    warmed.delete(uid);
    reading.delete(uid);
  } else {
    warmed.clear();
    reading.clear();
  }
}

/**
 * Synchronous: copy last-known lists into the session cache.
 * Call this before the first screen that needs them renders.
 */
export function hydrateAccountCaches(uid: string, { storage }: { storage?: Parameters<typeof readStoredLists>[1] } = {}) {
  if (!uid || ownListsCache.get(uid)) return;
  const lists = readStoredLists(uid, storage);
  if (lists) reviseOwnLists(uid, lists);
}

function queryLists(uid: string) {
  return getDocs(query(collection(db, 'users', uid, 'lists'), limit(OWN_LISTS_PAGE_SIZE)));
}

export function readAccountLists(uid: string, options?: ReadOptions): Promise<ListSnapshot> {
  if (!isDesktop() && !options) return queryLists(uid);
  const lists = ownListsCache.get(uid);
  const started = performance.now();
  const pending = reading.get(uid);
  if (pending && pending.lists === lists && started - pending.started < DEFAULT_READ_TIMEOUT_MS) return pending.result;

  const owner = auth.currentUser;
  const { storage, readLists = queryLists, currentUid = () => auth.currentUser === owner ? owner?.uid : undefined } = options ?? {};
  const replacement: { result?: Promise<ListSnapshot> } = {};
  const result: Promise<ListSnapshot> = readLists(uid).then((snapshot): ListSnapshot | Promise<ListSnapshot> => {
    const latest = reading.get(uid);
    if (currentUid() !== uid || (!replacement.result && !latest)) throw new DOMException('Account changed', 'AbortError');
    if (replacement.result) return replacement.result;
    if (latest && latest.replacement !== replacement) return latest.result;
    // A local rename, deletion or membership change supersedes a query already on the wire.
    if (isDesktop() && ownListsCache.get(uid) !== lists) return readAccountLists(uid, options);
    if (snapshotIsAuthoritative(snapshot)) {
      const next: OwnList[] = [];
      snapshot.forEach(item => next.push({ id: item.id, ...item.data() }));
      rememberOwnLists(uid, next);
      saveStoredLists(uid, next, storage);
    }
    return snapshot;
  }, error => {
    if (replacement.result && currentUid() === uid) return replacement.result;
    throw error;
  }).finally(() => {
    if (reading.get(uid)?.replacement === replacement) reading.delete(uid);
  });
  if (pending) pending.replacement.result = result;
  reading.set(uid, { result, replacement, started, lists });
  return result;
}

export async function warmAccountCaches(uid: string, options: ReadOptions = {}) {
  if (!uid || warmed.has(uid)) return;
  warmed.add(uid);
  hydrateAccountCaches(uid, options);
  await readAccountLists(uid, options).catch(() => {});
}
