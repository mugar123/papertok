import { createContext, useContext, useRef, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';

export type DesktopActions = { name: string; items: ReactNode; handlesSelection?: boolean; anchor?: DOMRect; finish?: () => void };
type Open = (event: MouseEvent | KeyboardEvent, actions: DesktopActions) => void;
type AfterClose = (action: () => void) => void;

export const DesktopMenuContext = createContext<Open | null>(null);

/** Editing commands move focus into the menu before they run on the field. */
export function enteringEditMenu(next: EventTarget | null) {
  return next instanceof Element && Boolean(next.closest('[data-edit-actions]'));
}

/** Use afterClose for commands that move focus to a field or another popup. */
export function useDesktopMenu() {
  const show = useContext(DesktopMenuContext);
  // WebKit can follow a Control-click's menu event with an unmodified primary click.
  // Remember the trigger across renders until that click or the next physical press.
  const secondary = useRef<HTMLElement | null>(null);
  return (name: string, items: (trigger: HTMLElement, afterClose: AfterClose) => ReactNode, { handlesSelection = false, anchor }: Pick<DesktopActions, 'handlesSelection' | 'anchor'> = {}) => {
    if (!show) return undefined;
    const open = (event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>) => {
      if (event.defaultPrevented || event.nativeEvent.defaultPrevented) return;
      if ('key' in event && event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return;
      const link = event.target.closest('a[href]');
      if (link && !link.contains(event.currentTarget) && !handlesSelection) return;
      const trigger = event.currentTarget;
      let chosen: (() => void) | undefined;
      show(event.nativeEvent, {
        name, handlesSelection, anchor,
        items: items(trigger, action => { chosen = action; }),
        finish() {
          const action = chosen;
          chosen = undefined;
          if (trigger.isConnected) action?.();
        },
      });
      if (event.nativeEvent.defaultPrevented) {
        if (event.type === 'contextmenu' && event.ctrlKey) secondary.current = trigger;
        event.preventDefault();
        event.stopPropagation();
      }
    };
    return {
      'data-desktop-menu': '',
      onContextMenu: open,
      onKeyDown: open,
      onMouseDownCapture() { secondary.current = null; },
      onClickCapture(event: ReactMouseEvent<HTMLElement>) {
        if (event.button !== 0 || !event.detail || !(event.target instanceof Element) ||
          event.target.closest('[data-desktop-menu]') !== event.currentTarget) return;
        if (secondary.current === event.currentTarget) {
          secondary.current = null;
          event.preventDefault();
          event.stopPropagation();
        } else if (event.ctrlKey) open(event);
      },
    };
  };
}
