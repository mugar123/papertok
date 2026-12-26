import { useLayoutEffect, useRef, useState } from 'react';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { ArrowsOutLineHorizontal } from '@phosphor-icons/react/dist/csr/ArrowsOutLineHorizontal';
import { Minus } from '@phosphor-icons/react/dist/csr/Minus';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { desktopShortcut, platformKeys } from '../../services/desktop.ts';
import { Button } from '../ui/button.tsx';
import { usePdfZoomFactor, usePdfZoomSettled, type PdfZoom } from '../../hooks/use-pdf-zoom.ts';
import { PDF_ZOOM_MAX, PDF_ZOOM_MIN } from '../../utils/reader-preferences.ts';
import './pdf-zoom-controls.css';

export function PdfZoomItems({ zoom }: { zoom: PdfZoom }) {
  const factor = usePdfZoomFactor(zoom);
  return (
    <>
      <ContextMenuItem aria-keyshortcuts="Meta+=" disabled={factor >= PDF_ZOOM_MAX} onClick={() => zoom.zoomIn()}><Plus size={15} />Zoom in</ContextMenuItem>
      <ContextMenuItem aria-keyshortcuts="Meta+-" disabled={factor <= PDF_ZOOM_MIN} onClick={() => zoom.zoomOut()}><Minus size={15} />Zoom out</ContextMenuItem>
      <ContextMenuItem aria-keyshortcuts="Meta+0" disabled={factor === 1} onClick={zoom.fit}><ArrowsOutLineHorizontal size={15} />Fit to width</ContextMenuItem>
    </>
  );
}

/**
 * A drawn PDF's zoom control (use-pdf-zoom.ts): zoom out, the zoom as a percentage, which pressed
 * goes back to the width that fits, and zoom in. The figure follows a pinch at every frame; the
 * new size is said once it has settled, and a control that appears says nothing. `compact` is the
 * editor preview's head, whose buttons are 32px; the Reader's dock has 40px ones.
 *
 * The control goes when its PDF does (a switch to the text view, a build that fails), and the
 * focus it held goes to `focusAfter`, the surface's own control next to it, not to the page body.
 * The keys are the surface's: it calls `pdfZoomShortcut` from its own key handler.
 */
export function PdfZoomControls({ zoom, compact = false, focusAfter }: {
  zoom: PdfZoom;
  compact?: boolean;
  focusAfter?: () => HTMLElement | null;
}) {
  const group = useRef<HTMLDivElement>(null);
  const handoff = useRef(focusAfter);
  useLayoutEffect(() => { handoff.current = focusAfter; });
  useLayoutEffect(() => () => {
    // A layout effect's cleanup runs while the group is still in the document, so it can tell
    // whether the focus is inside; once the commit ends, the focus has fallen to the body.
    if (!group.current?.contains(document.activeElement)) return;
    const target = handoff.current;
    queueMicrotask(() => {
      const fallen = document.activeElement;
      if (fallen && fallen !== document.body && fallen.isConnected) return;
      target?.()?.focus({ preventScroll: true });
    });
  }, []);
  const factor = usePdfZoomFactor(zoom);
  const settled = usePdfZoomSettled(zoom);
  const [heard, setHeard] = useState({ settled, changed: false });
  if (heard.settled !== settled) setHeard({ settled, changed: true });
  const percent = Math.round(factor * 100);
  return (
    <div ref={group} className="pdf-zoom" role="group" aria-label="PDF zoom" data-compact={compact || undefined}>
      {/* A button that disables itself under the focus keeps it. */}
      <Button variant="ghost" size={compact ? 'icon-sm' : 'icon'} onClick={() => zoom.zoomOut()}
        disabled={factor <= PDF_ZOOM_MIN} focusableWhenDisabled aria-keyshortcuts={platformKeys('Meta+-')} aria-label="Zoom out" title={`Zoom out (${desktopShortcut('⌘−')})`}>
        <Minus size={compact ? 15 : 18} aria-hidden="true" />
      </Button>
      <Button variant="ghost" size={compact ? 'sm' : 'default'} className="pdf-zoom-value" onClick={() => zoom.fit()}
        aria-keyshortcuts={platformKeys('Meta+0')} aria-label={`${percent}%, fit to width`} title={`Fit to width (${desktopShortcut('⌘0')})`}>
        {percent}%
      </Button>
      <Button variant="ghost" size={compact ? 'icon-sm' : 'icon'} onClick={() => zoom.zoomIn()}
        disabled={factor >= PDF_ZOOM_MAX} focusableWhenDisabled aria-keyshortcuts={platformKeys('Meta+=')} aria-label="Zoom in" title={`Zoom in (${desktopShortcut('⌘+')})`}>
        <Plus size={compact ? 15 : 18} aria-hidden="true" />
      </Button>
      <span className="visually-hidden" role="status">{heard.changed ? `Zoom ${Math.round(heard.settled * 100)}%` : ''}</span>
    </div>
  );
}
