import type { Paper } from '../models/paper.ts';
import type { OwnList } from '../utils/own-lists.ts';

import { arrayRemove, arrayUnion, collection, doc, getDocs, limit, query, runTransaction, serverTimestamp, where, writeBatch } from 'firebase/firestore';
import { isDesktop } from './desktop.ts';
import { auth, db } from './firebase.ts';
import { queuePublicListSync } from './public-list-sync.ts';
import { patientRead } from '../utils/bounded-read.ts';
import { OWN_LISTS_PAGE_SIZE, listMembershipChange, readOwnLists, snapshotIsAuthoritative, storedPaperIds, withPaperMembership } from '../utils/own-lists.ts';
import { ownListsCache, reviseOwnLists } from '../utils/profile-session-caches.ts';
import { publicListSyncKey } from '../utils/public-list-freshness.ts';
import { saveStoredLists } from '../utils/user-scoped-storage.ts';

type MembershipListener = (uid: string, update: (lists: OwnList[]) => OwnList[]) => void;
const membershipListeners = new Set<MembershipListener>();

export function subscribeListMembership(listener: MembershipListener) {
  membershipListeners.add(listener);
  return () => { membershipListeners.delete(listener); };
}

/**
 * The reader's lists that hold this paper, or null when a full page may have
 * stopped short of them. Always asked of Firestore: the session's cached lists
 * are one page of them, and a list past that page would keep the paper while
 * the card said it was gone. Read through `patientRead`: a bare `getDocs` on a
 * listen stream that died under an open tab never settled, and the unsave
 * waiting on it left Save pressed. It also waits past an empty answer served
 * from the local cache.
 */
export async function readListsHoldingPaper(uid: string, paperIds: string[]): Promise<OwnList[] | null> {
  const snapshot = await patientRead(() => getDocs(query(
    collection(db, 'users', uid, 'lists'),
    where('paperIds', 'array-contains-any', paperIds),
    limit(OWN_LISTS_PAGE_SIZE),
  )), { label: 'lists holding paper', isAnswer: snapshotIsAuthoritative });
  if (snapshot.size >= OWN_LISTS_PAGE_SIZE) return null;
  return readOwnLists(snapshot, paperIds).lists;
}

/**
 * Adds the paper to these lists, or takes it out of them: the list documents,
 * the public copy of any published list, and the session's cached lists. The
 * list documents change together or not at all, so a refused write never
 * leaves the paper in some of them.
 */
export async function writeListMembership({ uid, paper, lists, added, language, listPaperIds }: {
  listPaperIds?: string[];
  uid: string; paper: Paper; lists: OwnList[]; added: boolean; language: string;
}) {
  if (lists.length === 0) return;
  const owner = auth.currentUser;
  const batch = writeBatch(db);
  const change = listMembershipChange(lists, listPaperIds ?? [paper.id], added);
  for (const { list, ids } of change.entries) {
    batch.update(doc(db, 'users', uid, 'lists', list.id), {
      paperIds: added ? arrayUnion(...ids) : arrayRemove(...ids),
      updatedAt: serverTimestamp(),
    });
  }
  await batch.commit();
  if (isDesktop() && (owner?.uid !== uid || auth.currentUser !== owner)) return;
  reflectMembership({ uid, paper, change, language });
}

/** Only the reader who actually added a paper can undo that addition. */
export async function addToOwnList(uid: string, paper: Paper, listId: string, language: string, candidates: string[]) {
  const owner = auth.currentUser;
  const previous = ownListsCache.get(uid)?.find(list => list.id === listId);
  const ref = doc(db, 'users', uid, 'lists', listId);
  const result = await runTransaction(db, async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists()) return null;
    const list: OwnList = { ...snapshot.data(), id: snapshot.id };
    const [existing] = storedPaperIds(list, candidates);
    if (!existing) transaction.update(ref, { paperIds: arrayUnion(paper.id), updatedAt: serverTimestamp() });
    return { list, existing };
  });
  const current = owner?.uid === uid && auth.currentUser === owner;
  const cached = current ? ownListsCache.get(uid) : undefined;
  const latest = cached?.find(list => list.id === listId);
  if (!result || (previous && cached && !latest)) {
    if (!result && cached && latest && latest === previous) {
      const remaining = cached.filter(list => list.id !== listId);
      reviseOwnLists(uid, remaining);
      saveStoredLists(uid, remaining);
    }
    throw new Error('List no longer exists');
  }
  // The transaction confirms this paper. A later edit to the cached list owns
  // its other members, title and publication settings.
  const list = latest && latest !== previous ? latest : result.list;
  if (cached && latest) {
    const rows = cached.map(row => row.id === listId ? list : row);
    if (result.existing) {
      const removedSince = previous?.paperIds?.includes(result.existing) && !latest.paperIds?.includes(result.existing);
      const confirmed = removedSince ? rows : withPaperMembership(rows, result.existing, { added: [listId] });
      reviseOwnLists(uid, confirmed);
      saveStoredLists(uid, confirmed);
    } else {
      reviseOwnLists(uid, rows);
    }
  }
  if (!result.existing && current) reflectMembership({ uid, paper, change: listMembershipChange([list], [paper.id], true), language });
  return { list, added: !result.existing };
}

function reflectMembership({ uid, paper, change, language }: {
  uid: string; paper: Paper; change: ReturnType<typeof listMembershipChange>; language: string;
}) {
  const { added } = change;
  const cached = ownListsCache.get(uid);
  for (const { list: passed, ids } of change.entries) {
    // The session's own copy is newer than a list handed over from before an
    // Undo, so a published list is republished as it is now.
    const list = cached?.find(entry => entry.id === passed.id) ?? passed;
    if (!list.publicShareId) continue;
    queuePublicListSync({
      key: publicListSyncKey(uid, list.id),
      shareId: list.publicShareId,
      listId: list.id,
      title: list.name,
      description: list.description,
      language,
      paperIds: added
        ? [...new Set([...(list.paperIds || []), ...ids])]
        : (list.paperIds || []).filter(id => !ids.includes(id)),
      papers: added ? ids.map(listPaperId => ({ ...paper, listPaperId })) : [],
    });
  }
  if (cached && (!isDesktop() || auth.currentUser?.uid === uid)) {
    const next = change.apply(cached);
    reviseOwnLists(uid, next);
    saveStoredLists(uid, next);
  }
  if (isDesktop() && auth.currentUser?.uid === uid) {
    for (const listener of membershipListeners) listener(uid, change.apply);
  }
}

/** Capture the source position and destination membership in the same commit as the move. */
export async function moveListPaper(uid: string, paper: Paper, source: string, destination: string | undefined, candidates: string[]) {
  const owner = auth.currentUser;
  const from = doc(db, 'users', uid, 'lists', source);
  const to = destination ? doc(db, 'users', uid, 'lists', destination) : null;
  const current = () => owner?.uid === uid && auth.currentUser === owner;
  const move = await runTransaction(db, async tx => {
    const sourceDoc = await tx.get(from);
    const targetDoc = to && await tx.get(to);
    const origin: OwnList = { ...sourceDoc.data(), id: source };
    const target: OwnList | null = targetDoc && { ...targetDoc.data(), id: targetDoc.id };
    const index = origin.paperIds?.indexOf(paper.id) ?? -1;
    if (!current() || index < 0 || (targetDoc && !targetDoc.exists())) throw new Error('List unavailable');
    const added = target && !storedPaperIds(target, candidates).length ? target : null;
    tx.update(from, { paperIds: arrayRemove(paper.id), updatedAt: serverTimestamp() });
    if (to && added) tx.update(to, { paperIds: arrayUnion(paper.id), updatedAt: serverTimestamp() });
    return { origin, added, index };
  });
  const reflect = (restore: boolean) => {
    if (!current()) return;
    const change = listMembershipChange([move.origin], [paper.id], restore, move.index);
    reflectMembership({ uid, paper, change, language: 'en' });
    if (move.added) {
      const destination = listMembershipChange([move.added], [paper.id], !restore);
      reflectMembership({ uid, paper, change: destination, language: 'en' });
    }
  };
  reflect(false);
  return async () => {
    await runTransaction(db, async tx => {
      const original = await tx.get(from);
      const target = to && move.added && await tx.get(to);
      const ids: string[] = original.data()?.paperIds ?? [];
      if (!current() || !original.exists() || ids.includes(paper.id) ||
        (target && !target.data()?.paperIds?.includes(paper.id))) throw new Error('List membership changed');
      ids.splice(move.index, 0, paper.id);
      tx.update(from, { paperIds: ids, updatedAt: serverTimestamp() });
      if (target) tx.update(target.ref, { paperIds: arrayRemove(paper.id), updatedAt: serverTimestamp() });
    });
    reflect(true);
  };
}
