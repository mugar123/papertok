import { useRef } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { SettingsSheet } from '../settings/settings-sheet.tsx';
import { Drawer, DrawerDescription, DrawerTitle } from '../ui/drawer.tsx';
import { isDesktop } from '../../services/desktop.ts';
import useIsPhone from '../../hooks/use-is-phone.ts';
import InstitutionLink from './institution-link.tsx';
import PetriStamp from '../onboarding/petri-stamp.tsx';
import '../settings/settings-sheet.css';
import './institution.css';

const TITLE = 'Your university';
const LEDE = 'Verify your university email to link your library. Papers behind a paywall often open through your library.';

/**
 * The Dialog owns focus,
 * Escape and restoration; the form lands focus on the field, the first thing
 * in it. The same window manages a linked institution (Unlink).
 *
 * On a phone it is a bottom sheet, like the other sheets Settings opens
 * (settings-sheet.css); the handle and a swipe take the place of the X. Focus
 * lands on the title there rather than the field, so opening the sheet does
 * not raise the keyboard over it before the reader asks to type.
 */
export default function InstitutionDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const isPhone = useIsPhone();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  // A linked account opens on its heading. Enter on Manage should never
  // land straight on Unlink when the email field is absent.
  const initialTarget = () => contentRef.current?.querySelector<HTMLInputElement>('.institution-link input') ?? titleRef.current ?? true;

  if (isPhone) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <SettingsSheet
          ref={contentRef}
          className="settings-sheet institution-sheet"
          overlayClassName="settings-sheet-backdrop"
          initialFocus={isDesktop() ? initialTarget : titleRef}
        >
          <div className="settings-sheet-head">
            <DrawerTitle ref={titleRef} tabIndex={-1} render={<h2 />} className="institution-title"><PetriStamp />{TITLE}</DrawerTitle>
            <DrawerDescription>{LEDE}</DrawerDescription>
          </div>
          <div className="settings-sheet-body" data-base-ui-swipe-ignore="">
            <InstitutionLink idPrefix="settings-institution" />
          </div>
        </SettingsSheet>
      </Drawer>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={contentRef}
        className="institution-dialog"
        closeLabel="Close"
        initialFocus={isDesktop() ? initialTarget : undefined}
      >
        <DialogTitle className="institution-title" ref={titleRef} tabIndex={isDesktop() ? -1 : undefined}><PetriStamp />{TITLE}</DialogTitle>
        <DialogDescription className="institution-dialog-lede">{LEDE}</DialogDescription>
        <InstitutionLink idPrefix="settings-institution" />
      </DialogContent>
    </Dialog>
  );
}
