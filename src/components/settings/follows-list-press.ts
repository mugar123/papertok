import type { ActionStart } from '../ui/toast.ts';
import { sameAccount } from '../ui/toast.ts';

/**
 * The unfollow to write once the question has left: the entity it asked
 * about, with the press noted when Unfollow was pressed in it. None when the
 * question was cancelled, or when the account changed during its leave: the
 * write would then unfollow in the account signed in now.
 */
export function unfollowOnLeave<Entity>({ confirmedAt, unfollowing }: { confirmedAt: ActionStart | null; unfollowing: Entity | null }) {
  if (!confirmedAt || !unfollowing || !sameAccount(confirmedAt)) return null;
  return { entity: unfollowing, startedAt: confirmedAt };
}
