import { actionStart, sameAccount, toastError, toastForAccount } from '../ui/toast.ts';

/**
 * Writes a list the owner just created, from the lists page or the save
 * modal, and publishes it empty when it is public from the start.
 *
 * A failed write rejects: CreateListDialog owns the form, keeps itself open
 * and says it could not be created. Ending that failure in the console left
 * an unchanged screen behind. A failed publish leaves the list created but
 * private. Return false when the account changed and the caller must leave
 * the current reader's lists alone.
 */
export async function writeNewList<List extends { name: string }>(newList: List, { isPublic, write, publish, current }: {
  isPublic: boolean;
  write: (list: List) => Promise<void>;
  publish: () => Promise<{ shareId?: string }>;
  current: () => boolean;
}) {
  const startedAt = actionStart();
  const active = () => current() && sameAccount(startedAt);
  if (!active()) return false;
  try {
    await write(newList);
  } catch (error) {
    if (!active()) return false;
    throw error;
  }
  if (!active()) return false;
  if (isPublic) {
    try {
      const { shareId } = await publish();
      if (!active()) return false;
      if (!shareId) throw new Error('The publication response did not include a share ID');
      Object.assign(newList, { publicShareId: shareId, publicSyncedAt: new Date() });
    } catch (error) {
      if (!active()) return false;
      console.error('The new list could not be published', error);
      toastError('List created, but still private', { startedAt, description: 'It could not be published. Make it public from My lists.' });
      return true;
    }
  }
  toastForAccount(startedAt, 'List created', { type: 'success', description: newList.name });
  return true;
}
