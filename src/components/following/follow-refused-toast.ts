import type { ReactNode } from 'react';
import { toast } from 'sonner';
import type { FollowInput } from '../../utils/following.ts';
import { getFollowDisplayName } from '../../utils/follow-display-name.ts';
import { createFollowEntity, followActionKeys } from '../../utils/following.ts';
import { actionStart, afterOverlaysSince, sameAccount, toastError, toastForAccount, type ActionStart } from '../ui/toast.ts';

/** Use the same name as the follow saved from a search result or paper. */
export function followName(entity: FollowInput) {
  const follow = createFollowEntity(entity);
  return follow ? getFollowDisplayName(follow) : 'this';
}

/** Name the failed action even if the reader has since left the list. */
export function toastFollowRefused(error: unknown, { name, following, startedAt, onDismiss }: {
  name: string;
  following: boolean;
  startedAt: ActionStart;
  onDismiss?: () => void;
}) {
  console.error(error);
  return toastError(`Could not ${following ? 'unfollow' : 'follow'} ${name}. Try again.`, { startedAt, onDismiss });
}

type FollowControls = {
  isFollowing: (entity: FollowInput) => boolean;
  isFollowPending: (entity: FollowInput) => boolean;
  toggleFollow: (entity: FollowInput) => Promise<boolean>;
};

type Attempt = { startedAt: ActionStart; keys: string[]; pending: boolean; id?: string | number };
const attempts = new Set<Attempt>();

export function forgetFollowAttempts() {
  attempts.clear();
}

/** A retry can come from another view while the first result is still behind a dialog. */
export async function toggleFollowWithNotice(current: FollowControls, input: FollowInput, {
  name, startedAt = actionStart(), undo,
}: {
  name?: string;
  startedAt?: ActionStart;
  undo?: (claim: () => boolean) => ReactNode;
} = {}) {
  const entity = createFollowEntity(input);
  if (!entity || !sameAccount(startedAt) || current.isFollowPending(input)) return;
  const label = name || getFollowDisplayName(entity);
  const keys = followActionKeys(entity);
  const active = new Set(toast.getToasts().map(item => item.id));
  const previous: Attempt[] = [];
  for (const other of attempts) {
    if (!sameAccount(other.startedAt) || (other.id !== undefined && !active.has(other.id))) {
      attempts.delete(other);
    } else if (keys.some(key => other.keys.includes(key))) {
      if (other.pending) return;
      previous.push(other);
    }
  }
  const following = current.isFollowing(input);
  const attempt: Attempt = { startedAt, keys, pending: true };
  attempts.add(attempt);
  const latest = () => sameAccount(startedAt) && attempts.has(attempt);
  const release = () => { attempts.delete(attempt); };
  const claim = () => {
    if (!latest() || attempt.id === undefined || !toast.getToasts().some(item => item.id === attempt.id)) return false;
    toast.dismiss(attempt.id);
    release();
    return true;
  };
  let result: { nowFollowing: boolean } | { error: unknown };
  try {
    result = { nowFollowing: await current.toggleFollow(input) };
  } catch (error) {
    result = { error };
  }
  attempt.pending = false;
  if (!latest()) return;
  if ('nowFollowing' in result && following === result.nowFollowing) {
    release();
    return;
  }
  for (const other of previous) {
    attempts.delete(other);
    if (other.id !== undefined) toast.dismiss(other.id);
  }
  afterOverlaysSince(startedAt, () => {
    if (!latest()) return;
    if ('error' in result) {
      attempt.id = toastFollowRefused(result.error, { name: label, following, startedAt, onDismiss: release });
      return;
    }
    const action = !result.nowFollowing && undo ? undo(claim) : undefined;
    attempt.id = toastForAccount(startedAt, result.nowFollowing ? `Following ${label}` : `Unfollowed ${label}`, {
      type: 'success', className: 'pt-follow-result', action, onDismiss: release, onAutoClose: release,
    });
  });
}
