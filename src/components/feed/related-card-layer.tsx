import type { ReactNode, RefObject } from 'react';
import { useContext, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TitlebarSlotContext } from '../../context/contexts.ts';
import { shellTakesEscape } from '../../hooks/use-shell-layer.ts';
import { DesktopBack } from '../ui/desktop-back.tsx';
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx';

/**
 * A paper opened from the Mac app's citation graph, as one more page over it:
 * under the title bar, which holds its Back, and moving as a page does
 * (page-transition.css). `covered` while a reader or another page is over it;
 * `instant` while the keyboard drives the graph.
 */
export default function RelatedCardLayer({ open, covered, instant, returnFocus, onClose, onClosed, children }: {
  open: boolean;
  covered: boolean;
  instant: boolean;
  returnFocus: RefObject<HTMLElement | null>;
  onClose: () => void;
  onClosed: () => void;
  children: ReactNode;
}) {
  const slot = useContext(TitlebarSlotContext);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  // Decided as it opens: a pointer moved later must not play the entrance.
  const [arriving, setArriving] = useState(!instant);
  if (covered && arriving) setArriving(false);
  const back = (
    <DialogClose ref={backRef} render={<DesktopBack title="Back to citations" />}>Back to citations</DialogClose>
  );
  return (
    <Dialog
      open={open && !covered}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen || (slot && shellTakesEscape(details, popupRef))) return;
        onClose();
      }}
      onOpenChangeComplete={nextOpen => { if (!nextOpen) onClosed(); }}
      {...(slot && { modal: false, disablePointerDismissal: true })}
    >
      <DialogContent
        ref={popupRef}
        className="related-card-overlay"
        overlayClassName="related-card-scrim"
        data-instant={instant || undefined}
        data-shell={slot ? '' : undefined}
        data-page-layer={covered ? undefined : open ? (arriving ? 'enter' : undefined) : instant ? undefined : 'leave'}
        data-under-reader={covered ? '' : undefined}
        aria-modal={!covered && !slot}
        inert={covered || undefined}
        asleep={covered}
        keepMounted={open}
        showClose={false}
        initialFocus={slot ? popupRef : backRef}
        finalFocus={covered ? false : returnFocus}
        aria-label="Related paper"
      >
        {!slot ? <header className="dt-bar related-paper-bar" data-window-drag={covered ? undefined : ''}>{back}</header>
          : open && !covered && createPortal(<span className="dt-subject">{back}</span>, slot)}
        {children}
      </DialogContent>
    </Dialog>
  );
}
