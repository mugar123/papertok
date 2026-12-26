import type { ComponentProps, RefObject } from 'react';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { isDesktop } from '../../services/desktop.ts';
import { Button } from '../ui/button.tsx';
import { DrawerClose, DrawerContent, DrawerHandle } from '../ui/drawer.tsx';
import { popupFocus } from '../ui/popup-focus.ts';

type SettingsSheetProps = ComponentProps<typeof DrawerContent> & {
  desktopInitialFocus?: RefObject<HTMLElement | null>;
  showClose?: boolean;
};

/** In a narrow Mac window a sheet has the same initial focus as its wider
 * dialog and a visible close button alongside the swipe and Escape. */
export function SettingsSheet({ children, initialFocus, desktopInitialFocus, showClose = true, ...props }: SettingsSheetProps) {
  return (
    <DrawerContent initialFocus={popupFocus(initialFocus, desktopInitialFocus)} {...props}>
      <DrawerHandle />
      {showClose && isDesktop() && (
        <DrawerClose className="settings-sheet-close" aria-label="Close" render={<Button variant="ghost" size="icon-sm" />}>
          <X size={16} aria-hidden="true" />
        </DrawerClose>
      )}
      {children}
    </DrawerContent>
  );
}
