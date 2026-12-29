import type { PropsWithChildren } from 'react';
import { useContext, useRef } from 'react';
import { useIsPresent } from 'framer-motion';
import { PausedRouteContext, ShellReaderContext, ToolbarSlotContext } from '../../context/contexts.ts';
import { useKeepPage } from '../../hooks/use-keep-page.ts';
import { shellTakesEscape, useCoveredHost, useUncoveredLayer } from '../../hooks/use-shell-layer.ts';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx';
import './paper-overlay.css';

/**
 * Search, Explorer and lists keep the selected card mounted through its exit.
 * In the desktop shell, the toolbar and sidebar stay usable alongside the card.
 * Without that shell, the dialog takes the whole window and traps focus.
 */
export default function PaperOverlay({ open, onClose, onExitComplete, label, finalFocus, arriving, fromLibrary, children }: PropsWithChildren<{ open: boolean; onClose: () => void; onExitComplete?: () => void; label?: string; finalFocus?: (overlay: HTMLElement | null) => HTMLElement | boolean; arriving?: boolean; fromLibrary?: boolean }>) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const paused = useContext(PausedRouteContext);
  const reader = useContext(ShellReaderContext);
  const inShell = Boolean(useContext(ToolbarSlotContext));
  const shown = open && !paused;
  // Only the desktop shell keeps this overlay mounted and paused across navigations.
  useKeepPage(open && inShell);
  const origin = useCoveredHost(shown && inShell);
  const uncovered = useUncoveredLayer(open);
  const present = useIsPresent();
  return (
    <Dialog
      open={shown}
      modal={!inShell}
      disablePointerDismissal={inShell}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen || (inShell && shellTakesEscape(details, popupRef))) return;
        onClose();
      }}
      onOpenChangeComplete={(nextOpen) => { if (!nextOpen && !open) onExitComplete?.(); }}
    >
      {inShell && shown && <span ref={origin} hidden />}
      <DialogContent
        className={arriving || uncovered ? 'paper-overlay paper-overlay--arriving' : 'paper-overlay'}
        data-shell={(inShell && !paused) || undefined}
        data-paused={paused || undefined}
        data-leaving={!present || undefined}
        keepMounted={open && inShell}
        inert={paused || undefined}
        asleep={paused}
        aria-modal={!inShell}
        data-library={fromLibrary || undefined}
        overlayClassName={fromLibrary ? 'paper-overlay-scrim ml-paper-scrim' : 'paper-overlay-scrim'}
        showClose={false}
        closeLabel={'Back'}
        aria-label={label || ('Publication details')}
        ref={popupRef}
        initialFocus={reader ? false : undefined}
        finalFocus={paused ? false : finalFocus && (() => finalFocus(popupRef.current))}
      >
        <div className="paper-overlay-surface">
          {/* Top-left, and an arrow rather than a cross: this is a place the
              reader came from somewhere to, not a window sitting over it. */}
          <DialogClose
            render={(
              <Button
                variant="ghost"
                size="icon"
                className="paper-overlay-back paper-back"
                aria-label={'Back'}
                title={'Back'}
              />
            )}
          >
            <ArrowLeft size={inShell ? 17 : 22} aria-hidden="true" />
            {inShell && 'Back'}
          </DialogClose>
          <div className="paper-overlay-content hide-scroll-hint">
            {children}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
