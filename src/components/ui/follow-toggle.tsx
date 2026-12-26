import type { StyledProps } from './props.ts';

import { useRef } from 'react';
import { useReducedMotion } from 'framer-motion';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { UserCircleMinus } from '@phosphor-icons/react/dist/csr/UserCircleMinus';
import { UserCirclePlus } from '@phosphor-icons/react/dist/csr/UserCirclePlus';
import { isDesktop } from '../../services/desktop.ts';
import { useUnfollowHover } from '../following/use-unfollow-hover.ts';
import { cn } from '../../lib/utils.ts';
import { pulseIcon } from '../../utils/motion-curves.ts';
import { Toggle } from './toggle.ts';
import './follow-toggle.css';

type FollowToggleProps = StyledProps<typeof Toggle> & { showLabel?: boolean; subject?: string; followLabel: string; followingLabel: string };

/**
 * The one Follow control: authors, institutions, projects and topics in the
 * Explorer. An on/off state, so a Toggle (`aria-pressed`). Pressing it again
 * unfollows.
 *
 * The labels come from the caller, which owns the language.
 */
export function FollowToggle({ pressed, followLabel, followingLabel, showLabel, subject, className, onClick, ...props }: FollowToggleProps) {
  const desktop = isDesktop();
  const hover = useUnfollowHover();
  const { preview, events, resetPreview } = hover(subject ?? followingLabel, desktop && Boolean(pressed) && !props.pending && !props.disabled);
  const label = preview ? 'Unfollow' : pressed ? followingLabel : followLabel;
  const accessible = showLabel || preview ? label : followLabel;
  const iconRef = useRef<HTMLSpanElement | null>(null);
  const reducedMotion = useReducedMotion();
  const handleClick: NonNullable<FollowToggleProps['onClick']> = (event) => {
    if (desktop) resetPreview();
    if (!reducedMotion) pulseIcon(iconRef.current, !pressed);
    onClick?.(event);
  };
  return (
    <Toggle
      variant="outline"
      className={cn('follow-toggle', className)}
      pressed={pressed}
      aria-label={subject ? `${accessible} ${subject}` : accessible}
      title={subject ? `${label} ${subject}` : label}
      {...(desktop && events)}
      onClick={handleClick}
      {...props}
    >
      <span className="follow-toggle-icon" ref={iconRef}>
        {desktop && pressed && !preview
          ? <Check size={20} aria-hidden="true" />
          : pressed
            ? <UserCircleMinus size={20} weight={desktop ? 'regular' : 'fill'} aria-hidden="true" />
            : <UserCirclePlus size={20} aria-hidden="true" />}
      </span>
      {showLabel && label}
    </Toggle>
  );
}
