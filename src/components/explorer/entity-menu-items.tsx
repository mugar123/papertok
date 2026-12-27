import type { MouseEvent } from 'react';
import type { FollowInput } from '../../utils/following.ts';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { UserMinus } from '@phosphor-icons/react/dist/csr/UserMinus';
import { UserPlus } from '@phosphor-icons/react/dist/csr/UserPlus';
import { useFollowing } from '../../context/following-context.tsx';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';

export function OpenEntityItems({ name, type, open, disabled }: {
  name?: string | null; type: string; open: () => void; disabled?: boolean;
}) {
  return (
    <>
      <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={open} disabled={disabled}>
        <ArrowSquareOut size={15} />Open {type}
      </ContextMenuItem>
      {name && <ContextMenuCopy value={name}>Copy name</ContextMenuCopy>}
    </>
  );
}

// The menu can outlive a pending write. Its label and press need the same follow list.
export function FollowMenuItem({ entity, onClick }: {
  entity: FollowInput; onClick: (event: MouseEvent, current: ReturnType<typeof useFollowing>) => void;
}) {
  const current = useFollowing();
  const following = current.isFollowing(entity);
  return (
    <ContextMenuItem aria-keyshortcuts="Shift+Meta+F" disabled={current.isFollowPending(entity)} onClick={event => onClick(event, current)}>
      {following ? <UserMinus size={15} /> : <UserPlus size={15} />}
      {following ? 'Unfollow' : 'Follow'}
    </ContextMenuItem>
  );
}
