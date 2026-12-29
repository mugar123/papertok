import type { Paper } from '../../models/paper.ts';
import type { FollowInput } from '../../utils/following.ts';
import type { MouseEvent } from 'react';
import { useMemo, useState } from 'react';
import { ProfileMark } from '../explorer/profile-mark.tsx';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { useAuth } from '../../context/auth-context.tsx';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { useFollowing } from '../../context/following-context.tsx';
import { Button } from '../ui/button.tsx';
import { isDesktop } from '../../services/desktop.ts';
import { FollowToggle } from '../ui/follow-toggle.tsx';
import { followName, toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
import { ABOUT_INSTITUTION_LIMIT, aboutFollowTargets } from './about-follow-targets.ts';
import { PaperEntityMenu } from './paper-entity-menu.tsx';
import './about-follows.css';

type AboutFollowsProps = {
  paper: Paper;
  // A guest's press asks for an account.
  onAuthRequired: () => void;
  // A press on an institution's name opens its page.
  onOpen: (event: MouseEvent, institution: FollowInput) => void;
};

/**
 * The Institutions section of "About this paper": each row's name opens the
 * institution's page, beside the one Follow control (ENG-123). It renders
 * nothing when the paper has no institution with a verified id.
 */
export function AboutFollows({ paper, onAuthRequired, onOpen }: AboutFollowsProps) {
  const { user } = useAuth();
  const menu = useDesktopMenu();
  const follows = useFollowing();
  const desktop = isDesktop();
  const institutions = useMemo(() => aboutFollowTargets(paper), [paper]);
  const [showAll, setShowAll] = useState(false);
  if (institutions.length === 0) return null;

  const press = (entity: FollowInput) => {
    if (!user) {
      onAuthRequired();
      return;
    }
    void toggleFollowWithNotice(follows, entity);
  };
  const row = (entity: FollowInput) => {
    const name = followName(entity);
    return (
      <li key={`${entity.type}:${entity.id}`} className="pc-follow-row">
        <button type="button" className="pc-follow-name pc-follow-open" onClick={event => onOpen(event, entity)}
          {...menu(name, trigger => (
            <PaperEntityMenu name={name} institution={entity} onAuthRequired={onAuthRequired} open={() => trigger.click()} />
          ))}>
          {desktop && <span className="pc-about-icon"><ProfileMark type="institution" id={entity.id} size={36} iconSize={19} /></span>}
          <span>{name}</span>
          {!desktop && <ArrowRight size={14} aria-hidden="true" />}
        </button>
        <FollowToggle
          pressed={follows.isFollowing(entity)}
          pending={follows.isFollowPending(entity)}
          onClick={() => press(entity)}
          showLabel={desktop}
          subject={name}
          followLabel="Follow"
          followingLabel="Following"
        />
      </li>
    );
  };
  const shown = showAll ? institutions : institutions.slice(0, ABOUT_INSTITUTION_LIMIT);
  return (
    <section className="pc-about-section">
      <h3 className="pc-about-heading">Institutions</h3>
      <ul className="pc-follow-list">{shown.map(entity => row(entity))}</ul>
      {institutions.length > ABOUT_INSTITUTION_LIMIT && (
        <Button
          variant="ghost"
          size="sm"
          className="pc-follow-more"
          aria-expanded={showAll}
          onClick={() => setShowAll(current => !current)}
        >
          {showAll ? 'Show fewer' : `Show all ${institutions.length} institutions`}
        </Button>
      )}
    </section>
  );
}
