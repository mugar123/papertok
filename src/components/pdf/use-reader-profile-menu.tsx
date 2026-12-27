import { useContext, useLayoutEffect, useRef, type ComponentProps } from 'react';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { ReaderActiveContext } from '../../context/reader-close-context.ts';
import type { PaperAuthor } from '../../models/paper.ts';
import type { FollowInput } from '../../utils/following.ts';
import { PaperEntityMenu } from '../feed/paper-entity-menu.tsx';
import type { PreviewCard } from '../ui/preview-card.tsx';
import { previewsHeld } from './reader-place.ts';

/** A profile preview can close while its menu is open. The byline link stays mounted for Back. */
export function useReaderProfileMenu(subject: { author: PaperAuthor } | { institution: FollowInput } | null, load: () => void) {
  const readerActive = useContext(ReaderActiveContext);
  const preview = useRef<{ close: () => void; unmount: () => void } | null>(null);
  const trigger = useRef<HTMLAnchorElement>(null);
  // The reader stays mounted under the profile. Its portal would paint above that page.
  useLayoutEffect(() => {
    if (!readerActive) {
      preview.current?.close();
      preview.current?.unmount();
    }
  }, [readerActive]);
  const onOpenChange: ComponentProps<typeof PreviewCard>['onOpenChange'] = (open, details) => {
    if (!open) return;
    if (!readerActive || previewsHeld(trigger.current)) details.cancel();
    else load();
  };
  const menu = useDesktopMenu();
  const menuFor = (name: string) => subject ? menu(name, link => {
    if (trigger.current && link !== trigger.current && link.contains(document.activeElement)) {
      trigger.current.focus({ preventScroll: true });
    }
    preview.current?.close();
    return <PaperEntityMenu {...subject} name={name} open={() => (trigger.current ?? link).click()} />;
  }) : undefined;
  return { preview: { actionsRef: preview, onOpenChange }, trigger, menuFor };
}
