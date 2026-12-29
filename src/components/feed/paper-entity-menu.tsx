import type { PaperAuthor } from '../../models/paper.ts';
import type { FollowInput } from '../../utils/following.ts';
import type { TopicTarget } from '../../utils/topic-navigation.ts';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { UserCircleMinus } from '@phosphor-icons/react/dist/csr/UserCircleMinus';
import { UserCirclePlus } from '@phosphor-icons/react/dist/csr/UserCirclePlus';
import { useAuth } from '../../context/auth-context.tsx';
import { useFollowing } from '../../context/following-context.tsx';
import { getLocalTopicEntity } from '../../services/open-alex-service.ts';
import { authorIdentity } from '../../utils/paper-author-identities.ts';
import { explorerFollowEntity } from '../explorer/explorer-follow-entity.ts';
import { toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import './paper-entity-menu.css';

type Props = (
  | { author: PaperAuthor | string; topic?: never; institution?: never }
  | { topic: TopicTarget; author?: never; institution?: never }
  | { institution: FollowInput; topic?: never; author?: never }
) & {
  name: string;
  open: () => void;
  publicMode?: boolean;
  onAuthRequired?: (reason: string) => void;
};

/** Read the account's current follow state while the menu is open. */
export function PaperEntityMenu({ name, author, topic, institution, open, publicMode, onAuthRequired }: Props) {
  const { user } = useAuth();
  const follows = useFollowing();
  const identity = authorIdentity(author);
  const id = topic?.id ?? identity.id ?? identity.orcid;
  const entity = topic ? (topic.reliable ? getLocalTopicEntity(topic.id) : topic) : identity;
  const follow = institution ?? (id ? explorerFollowEntity({
    type: topic?.type ?? 'author', routeId: id, entity, authorIdentityUnverified: false,
    officialName: name, displayName: name,
  }) : null);
  const signedIn = !publicMode && Boolean(user);
  const following = Boolean(signedIn && follow && follows.isFollowing(follow));
  const toggle = () => {
    if (!follow) return;
    if (!signedIn) {
      onAuthRequired?.('follow');
      return;
    }
    void toggleFollowWithNotice(follows, follow, { name });
  };
  return (
    <>
      <div className="pc-entity-menu-name" aria-hidden="true">{name}</div>
      <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={open}>
        <ArrowSquareOut size={15} />{topic ? 'Explore topic' : institution || id ? 'View profile' : 'Explore author'}
      </ContextMenuItem>
      {follow && (signedIn || onAuthRequired) && (
        <ContextMenuItem aria-keyshortcuts="Shift+Meta+F" disabled={signedIn && follows.isFollowPending(follow)} onClick={toggle}>
          {following ? <UserCircleMinus size={15} /> : <UserCirclePlus size={15} />}
          {following ? 'Unfollow' : 'Follow'}
        </ContextMenuItem>
      )}
      <ContextMenuCopy value={name}>Copy name</ContextMenuCopy>
    </>
  );
}
