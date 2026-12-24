import { useRef } from 'react';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import type { PaperAuthor } from '../../models/paper.ts';
import type { FollowInput } from '../../utils/following.ts';
import { PaperEntityMenu } from '../feed/paper-entity-menu.tsx';

/** A profile preview can close while its menu is open. The byline link stays mounted for Back. */
export function useReaderProfileMenu(subject: { author: PaperAuthor } | { institution: FollowInput } | null) {
  const preview = useRef<{ close: () => void; unmount: () => void } | null>(null);
  const trigger = useRef<HTMLAnchorElement>(null);
  const menu = useDesktopMenu();
  const menuFor = (name: string) => subject ? menu(name, link => {
    if (trigger.current && link !== trigger.current && link.contains(document.activeElement)) {
      trigger.current.focus({ preventScroll: true });
    }
    preview.current?.close();
    return <PaperEntityMenu {...subject} name={name} open={() => (trigger.current ?? link).click()} />;
  }) : undefined;
  return { preview, trigger, menuFor };
}
