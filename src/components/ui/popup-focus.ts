import type { ComponentProps, RefObject } from 'react';
import type { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { isDesktop } from '../../services/desktop.ts';

type InitialFocus = ComponentProps<typeof DialogPrimitive.Popup>['initialFocus'];

// Base UI records the opener in a layout effect, resolves initialFocus in a
// microtask and applies it in the next frame. In a desktop portal the opener
// can already be hidden from the accessibility tree during that frame. Focus
// the same ref at resolution time, after the return target has been recorded.
// Respect callback policies, touch targets and the primitive’s focus trap.
export function popupFocus(initial: InitialFocus, desktop?: RefObject<HTMLElement | null>): InitialFocus {
  if (!isDesktop()) return initial;
  const focus = initial ?? desktop;
  if (typeof focus === 'boolean' || !focus) return focus;
  return interaction => {
    const target = typeof focus === 'function' ? focus(interaction) : focus.current;
    if (!target || typeof target === 'boolean') return typeof focus === 'function' ? target : true;
    if (!target.isConnected || target.matches(':disabled') || target.closest('[inert], [hidden], [data-closed]')) return true;
    if (interaction !== 'touch' && target.ownerDocument.activeElement?.closest('[inert], [aria-hidden=true]')) {
      target.focus({ preventScroll: true });
    }
    return target;
  };
}
