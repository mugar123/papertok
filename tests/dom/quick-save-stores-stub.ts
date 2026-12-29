/**
 * `saved-paper-store.ts` and `paper-list-membership.ts` for the Save button's
 * tests (see `loadQuickSave`). The test Firestore refuses every read and
 * write, so a save could only ever fail there. Here the saved copy, the lists
 * holding a paper and the list writes wait for the test to answer them
 * (`saveStores`); everything else is the real module's.
 */
import type { OwnList } from '../../src/utils/own-lists.ts';
import { listMembershipChange } from '../../src/utils/own-lists.ts';
import { ownListsCache, reviseOwnLists } from '../../src/utils/profile-session-caches.ts';

export * from '../../src/services/saved-paper-store.ts';
export * from '../../src/services/paper-list-membership.ts';

export const saveStores: {
  /** Answers one write: the saved copy, or the paper joining or leaving lists. */
  write: (kind: 'saved copy' | 'lists joined' | 'lists left') => Promise<void>;
  /** Answers the read of the lists holding a paper. */
  holding: (ids: string[]) => Promise<OwnList[] | null>;
  add: (listId: string) => Promise<{ list: OwnList; added: boolean }>;
  move: () => Promise<() => Promise<void>>;
} = {
  write: () => Promise.resolve(),
  holding: () => Promise.resolve([]),
  add: async () => { throw new Error('No list selected'); },
  move: async () => { throw new Error('No move requested'); },
};

export function moveListPaper() {
  return saveStores.move();
}

export function addToOwnList(_uid: string, _paper: unknown, listId: string) {
  return saveStores.add(listId);
}

export function writeSavedPaperCopy() {
  return saveStores.write('saved copy');
}

export function readListsHoldingPaper(_uid: string, ids: string[]) {
  return saveStores.holding(ids);
}

export async function writeListMembership({ uid, paper, lists, added, listPaperIds }: {
  uid: string; paper: { id: string }; lists: OwnList[]; added: boolean; listPaperIds?: string[];
}) {
  if (!lists.length) return;
  await saveStores.write(added ? 'lists joined' : 'lists left');
  const cached = ownListsCache.get(uid);
  if (cached) reviseOwnLists(uid, listMembershipChange(lists, listPaperIds ?? [paper.id], added).apply(cached));
}
