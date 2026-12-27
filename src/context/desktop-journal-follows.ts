import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { isDesktop, thisComputer } from '../services/desktop.ts';
import { type FollowEntity, followsEntity, journalFollowId, planFollowToggle } from '../utils/following.ts';

const journalKey = (uid: string) => `papertok_journalFollows:${encodeURIComponent(uid)}`;
const changes = new EventTarget();

// Other windows can queue a follow while this account is being deleted.
// Both operations must take their turn on the same account key.
function withJournalLock<T>(key: string, commit: () => T) {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(key, commit) : commit();
}

// Keep only the OpenAlex source id and its label. The corpus request limit
// applies to each request, not to the reader's choices on this Mac.
function decodeJournals(raw: string | null): FollowEntity[] {
  if (!raw) return [];
  let titles: unknown;
  try {
    titles = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!titles || typeof titles !== 'object' || Array.isArray(titles)) return [];
  const journals: FollowEntity[] = [];
  for (const [id, title] of Object.entries(titles)) {
    if (journalFollowId(id) !== id || typeof title !== 'string' || !title.trim()) continue;
    journals.push({ type: 'journal', canonicalId: id, displayName: title.trim(), source: 'openalex' });
  }
  return journals;
}

/** The ids a saved For you page must still match when the reader returns. */
export function desktopJournalIds(uid: string, storage: Pick<Storage, 'getItem'> = localStorage): string[] {
  return decodeJournals(storage.getItem(journalKey(uid))).map(entity => entity.canonicalId).sort();
}

export function useDesktopJournalFollows(uid: string | null) {
  const key = uid && isDesktop() ? journalKey(uid) : null;
  const subscribe = useCallback((changed: () => void) => {
    if (!key) return () => {};
    const stored = (event: StorageEvent) => {
      if (event.key === key || event.key === null) changed();
    };
    changes.addEventListener(key, changed);
    window.addEventListener('storage', stored);
    return () => {
      changes.removeEventListener(key, changed);
      window.removeEventListener('storage', stored);
    };
  }, [key]);
  const read = useCallback(() => {
    try {
      return key ? localStorage.getItem(key) : null;
    } catch {
      // An inaccessible profile should still open. A press reports the error.
      return null;
    }
  }, [key]);
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const journals = useMemo(() => decodeJournals(raw), [raw]);
  const toggleJournal = useCallback((entity: FollowEntity) => {
    if (!key || entity.type !== 'journal') return false;
    // Keep the intended action even if another window updated the list
    // before its storage event reached this one.
    const wanted = !followsEntity(journals, entity);
    const update = () => {
      const current = decodeJournals(localStorage.getItem(key));
      const { next } = planFollowToggle(current, entity, wanted);
      if (current !== next) {
        const saved = next.length
          ? JSON.stringify(Object.fromEntries(next.map(item => [item.canonicalId, item.displayName])))
          : null;
        if (saved === null) localStorage.removeItem(key);
        else localStorage.setItem(key, saved);
        if (localStorage.getItem(key) !== saved) throw new Error(`Could not save journal follows on ${thisComputer()}.`);
      }
      changes.dispatchEvent(new Event(key));
      return wanted;
    };
    return withJournalLock(key, update);
  }, [journals, key]);
  return { journals, toggleJournal };
}

/** Like the editor preferences, these survive sign-out and go away on account deletion. */
export async function forgetDesktopJournalFollows(uid: string, storage?: Pick<Storage, 'removeItem'> | null) {
  if (!uid || (storage === undefined && !isDesktop())) return;
  try {
    const key = journalKey(uid);
    await withJournalLock(key, () => {
      (storage === undefined ? localStorage : storage)?.removeItem(key);
      changes.dispatchEvent(new Event(key));
    });
  } catch (error) {
    // The account is already gone. Clearing site data removes these too.
    console.error(`The deleted account’s journal follows could not be removed from ${thisComputer()}`, error);
  }
}
