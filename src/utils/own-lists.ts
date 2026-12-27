export interface OwnList {
  id: string; name?: string; emoji?: string | null; icon?: string; color?: string | null; paperIds?: string[];
  publicShareId?: string | null; description?: string; updatedAt?: unknown; publicSyncedAt?: unknown; createdAt?: unknown;
}
export interface ListSnapshot {
  empty?: boolean; size?: number; metadata?: { fromCache?: boolean; hasPendingWrites?: boolean };
  forEach(callback: (item: { id: string; data(): Omit<OwnList, 'id'> }) => void): void;
}

/**
 * Reading an account's own `lists` collection.
 *
 * Two screens read this collection — the save-and-organize modal and the lists
 * page — and both used to draw the same wrong conclusion from the same
 * snapshot, so the mapping lives here once instead of twice. The rule about
 * *whether the snapshot is worth believing* lives in `cache-authority.ts`,
 * because three other screens need the same rule.
 */
import type { Paper } from '../models/paper.ts';
import { isDesktop } from '../services/desktop.ts';
import { paperIdentities, storedIdentityKeys } from './interaction-aliases.ts';
import { queryIsAuthoritative } from './cache-authority.ts';

export function snapshotIsAuthoritative(snapshot: Pick<ListSnapshot, 'metadata' | 'size' | 'empty'> | null | undefined) {
  // Firestore memory can hold a single list from a write. It cannot replace the Mac's saved page.
  return isDesktop() ? snapshot?.metadata?.fromCache === false && !snapshot.metadata.hasPendingWrites
    : queryIsAuthoritative(snapshot);
}

/**
 * The ceiling for every read of an account's own `lists` collection: the lists
 * page, the save-and-organize modal and the sign-in warm-up. A bounded page,
 * never the whole collection: an account with thousands of lists must not turn
 * opening a screen into an unbounded read.
 */
export const OWN_LISTS_PAGE_SIZE = 60;

export function listPaperIdsFor(paper: Paper, interactionId: string, known: (Partial<Paper> | string | undefined)[] = []) {
  const ids = [paper.id, ...paperIdentities(paper)];
  for (const item of [interactionId, ...known]) {
    if (typeof item === 'string') ids.push(item, ...paperIdentities({ id: item }));
    else if (item) ids.push(...paperIdentities(item));
  }
  return storedIdentityKeys(ids);
}

export function storedPaperIds(list: OwnList, candidates: string[]) {
  return Array.isArray(list?.paperIds) ? list.paperIds.filter(id => candidates.includes(id)) : [];
}

/**
 * Turns a lists snapshot into the two things both screens need: the lists
 * themselves, and which of them already hold this paper.
 *
 * `authoritative: false` means "we could not find out" and must never be
 * rendered as an empty account — that is what made the modal tell an account
 * with four lists that it had none and offer to create one.
 */
export function readOwnLists(snapshot: ListSnapshot | null | undefined, paperId: string | string[]) {
  if (!snapshotIsAuthoritative(snapshot)) {
    return { lists: [], inLists: new Set<string>(), authoritative: false };
  }

  const lists: OwnList[] = [];
  snapshot!.forEach((item) => {
    lists.push({ id: item.id, ...item.data() });
  });

  return { lists, inLists: listsHolding(lists, paperId), authoritative: true };
}

/**
 * Which of these lists already hold this paper.
 *
 * Split out of `readOwnLists` because the same question has to be answered
 * about lists that never came from a snapshot: the save modal now paints from
 * a session cache, and membership is per paper while the cached lists are not.
 */
export function listsHolding(lists: OwnList[] | null | undefined, paperId: string | string[]) {
  const inLists = new Set<string>();
  if (!paperId || !Array.isArray(lists)) return inLists;
  const candidates = Array.isArray(paperId) ? paperId : [paperId];
  lists.forEach(list => {
    if (storedPaperIds(list, candidates).length) inLists.add(list.id);
  });
  return inLists;
}

/**
 * The lists as they stand after a save, without re-reading them.
 *
 * The save modal paints from a shared session cache, so the cache has to learn
 * what the save just wrote — otherwise reopening the modal on the same paper
 * shows the checkbox it had *before* the save, which is a worse lie than the
 * spinner the cache exists to remove. This mirrors, in memory, exactly what
 * `handleSave` sends to Firestore: `arrayUnion` for `added`, `arrayRemove` for
 * `removed`, both idempotent, so replaying it is always safe.
 *
 * Pure, and it copies rather than mutates: the cached array is shared with
 * whatever is already on screen.
 */
export function withPaperMembership(lists: OwnList[], paperId: string, { added = [], removed = [], index }: { added?: string[]; removed?: string[]; index?: number } = {}) {
  if (!Array.isArray(lists) || !paperId) return lists;
  const toAdd = new Set(added);
  const toRemove = new Set(removed);
  if (toAdd.size === 0 && toRemove.size === 0) return lists;

  return lists.map((list) => {
    const paperIds = Array.isArray(list?.paperIds) ? list.paperIds : [];
    if (toAdd.has(list?.id) && !paperIds.includes(paperId)) {
      return { ...list, paperIds: paperIds.toSpliced(index ?? paperIds.length, 0, paperId) };
    }
    if (toRemove.has(list?.id) && paperIds.includes(paperId)) {
      return { ...list, paperIds: paperIds.filter((id) => id !== paperId) };
    }
    return list;
  });
}

// A new entry uses the card's ID. A removal and its Undo use the IDs
// each list held before the edit, even when a retry reads a newer cache.
export function listMembershipChange(lists: OwnList[], candidates: string[], added: boolean, index?: number) {
  const entries = lists.map(list => {
    const held = storedPaperIds(list, candidates);
    return { list, ids: held.length ? held : [candidates[0]] };
  });
  const apply = (current: OwnList[]) => {
    let next = current;
    for (const { list, ids } of entries) {
      for (const id of ids) {
        next = withPaperMembership(next, id, added ? { added: [list.id], index } : { removed: [list.id] });
      }
    }
    return next;
  };
  return { entries, apply, added };
}

/**
 * The lists a read found, plus the ones created since it was issued.
 *
 * "Create a new list" is on screen from the first frame, before the lists have
 * landed. The document is written the moment the button is pressed, but the
 * `getDocs` already on the wire was issued BEFORE it existed and its snapshot
 * cannot contain it — and neither can a late answer delivered minutes later by
 * `patientRead`'s healing loop. Applying that snapshot wholesale took the list
 * the user had just made off the screen and out of the shared session cache,
 * which `rememberOwnLists` then stamped fresh: for the next thirty seconds
 * every screen in the app agreed the list did not exist.
 *
 * The snapshot owns names and membership. A desktop read can catch the
 * private write before publication finishes, so keep the confirmed link and
 * its sync time when missing. A different link belongs to a later publication.
 * Return the same array when the snapshot has already caught up.
 */
export function mergeCreatedLists(fetched: OwnList[], created: OwnList[]) {
  if (!Array.isArray(fetched) || !Array.isArray(created) || created.length === 0) return fetched;
  const missing = new Map(created.filter(list => list?.id).map(list => [list.id, list]));
  let merged = fetched;
  for (const [index, current] of fetched.entries()) {
    const confirmed = missing.get(current?.id);
    if (!confirmed) continue;
    missing.delete(current.id);
    if (!isDesktop() || !confirmed.publicShareId || confirmed.publicSyncedAt == null) continue;
    if (current.publicShareId && (current.publicShareId !== confirmed.publicShareId || current.publicSyncedAt != null)) continue;
    if (merged === fetched) merged = fetched.slice();
    merged[index] = {
      ...current,
      publicShareId: confirmed.publicShareId,
      publicSyncedAt: current.publicSyncedAt ?? confirmed.publicSyncedAt,
    };
  }
  return missing.size ? [...merged, ...missing.values()] : merged;
}
