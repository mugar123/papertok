import type { RefObject } from 'react';
import { useLayoutEffect, useRef } from 'react';

const HOSTS = '.page-transition, .paper-overlay, .similar-layer, .related-card-overlay';

/**
 * While `active`, the page or layer that renders the returned element leaves
 * the tab order. The Mac app's layers are not modal, so the title bar and the
 * sidebar stay usable, but the keyboard must not reach what they cover
 * (WCAG 2.4.11).
 */
export function useCoveredHost(active: boolean) {
  const origin = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    if (!active) return;
    // The first page in the document may belong to a paused reader. Only
    // the one containing this layer's origin is covered.
    const host = origin.current?.closest<HTMLElement>(HOSTS);
    if (!host || host.inert) return;
    host.inert = true;
    return () => { host.inert = false; };
  }, [active]);
  return origin;
}

/**
 * Leaves Escape to what is open beside or over the layer in the shell: the
 * sidebar while it lies over the page, or a menu or dialog of the title bar's,
 * which `layer` does not know as its own. Says whether it did.
 */
export function shellTakesEscape(
  details: { reason: string; event: Event; cancel: () => void; allowPropagation: () => void },
  layer: RefObject<HTMLElement | null>,
) {
  if (details.reason !== 'escape-key') return false;
  const { target } = details.event;
  const popup = target instanceof Element ? target.closest('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]') : null;
  if (document.documentElement.dataset.sidebar !== 'overlay' && (!popup || popup === layer.current)) return false;
  details.cancel();
  details.allowPropagation();
  return true;
}
