import type { StyledProps } from './props.ts';
import { useCallback, useRef, type ComponentProps, type ReactNode } from 'react';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { LinkSimple } from '@phosphor-icons/react/dist/csr/LinkSimple';
import { copyText } from '../../utils/clipboard.ts';
import { confirmCopy, toastError } from './toast.ts';
import { isDesktop, platformKeys } from '../../services/desktop.ts';

import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu';
import { menuShortcut } from './handle-menu-shortcut.ts';
import { MenuShortcut } from './menu-shortcut.tsx';
import { cn } from '../../lib/utils.ts';
import './context-menu.css';

/**
 * The menu a right click opens on its trigger: the same `role="menu"`, arrow
 * keys and typeahead as DropdownMenu, the same frame and rows. The browser
 * also sends the right click's event for the keyboard's menu key and
 * Shift+F10 where the platform has them; a trigger that must open from the
 * keyboard everywhere controls `open` itself. A context menu is never the
 * only way to an action (design.md): the same commands live in a visible
 * control elsewhere.
 */
function ContextMenu(props: ComponentProps<typeof ContextMenuPrimitive.Root>) {
  return <ContextMenuPrimitive.Root data-slot="context-menu" {...props} />;
}

function ContextMenuTrigger(props: ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  return <ContextMenuPrimitive.Trigger data-slot="context-menu-trigger" {...props} />;
}

// The primitive records the return target during layout. A desktop menu
// can hide the focused link a frame before it receives focus itself.
function focusMenu(popup: HTMLDivElement | null) {
  if (!popup || !isDesktop()) return;
  queueMicrotask(() => {
    if (popup.isConnected && !popup.closest('[inert], [hidden], [data-closed]')
      && popup.ownerDocument.activeElement?.closest('[inert], [aria-hidden=true]')) {
      popup.focus({ preventScroll: true });
    }
  });
}

/**
 * Opens at the pointer unless given an `anchor`. It arrives on opacity alone:
 * a scale entrance would carry its row icons a pixel (design.md, Traps).
 */
function ContextMenuContent({ ref, container, anchor, align = 'start', alignOffset, side, sideOffset, className, ...props }: StyledProps<typeof ContextMenuPrimitive.Popup> & Pick<ComponentProps<typeof ContextMenuPrimitive.Portal>, 'container'> & Pick<ComponentProps<typeof ContextMenuPrimitive.Positioner>, 'anchor' | 'align' | 'alignOffset' | 'side' | 'sideOffset'>) {
  const secondaryPress = useRef<HTMLDivElement | null>(null);
  const mount = useCallback((popup: HTMLDivElement | null) => {
    focusMenu(popup);
    if (typeof ref === 'function') return ref(popup);
    if (ref) ref.current = popup;
  }, [ref]);
  return (
    <ContextMenuPrimitive.Portal container={container}>
      <ContextMenuPrimitive.Positioner
        className="isolate z-[12055] outline-none"
        anchor={anchor}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
      >
        <ContextMenuPrimitive.Popup
          ref={mount}
          data-slot="context-menu-content"
          onKeyDownCapture={menuShortcut}
          {...(isDesktop() && {
            onContextMenu: event => { event.preventDefault(); event.stopPropagation(); },
            onMouseDownCapture: event => {
              secondaryPress.current = event.button === 2 || event.ctrlKey ? event.currentTarget : null;
            },
            onMouseUpCapture: event => {
              // Only a drag from the opening press should activate a row on secondary release.
              if (secondaryPress.current === event.currentTarget) event.stopPropagation();
              if (event.button !== 0) secondaryPress.current = null;
            },
            onClickCapture: event => {
              // WKWebView sends a primary click after a Control-click's mouseup.
              if (secondaryPress.current === event.currentTarget && event.detail > 0) {
                event.preventDefault();
                event.stopPropagation();
              }
              secondaryPress.current = null;
            },
          })}
          className={cn(
            'max-h-(--available-height) min-w-40 overflow-y-auto overflow-x-hidden',
            'rounded-lg border border-border bg-card p-1 text-[0.8125rem] text-foreground shadow-[var(--shadow-lg)] outline-none',
            'motion-safe:transition-opacity motion-safe:duration-150 motion-safe:ease-[var(--ease-out-expo)]',
            'data-starting-style:opacity-0 data-ending-style:opacity-0',
            className,
          )}
          {...props}
        />
      </ContextMenuPrimitive.Positioner>
    </ContextMenuPrimitive.Portal>
  );
}

function ContextMenuItem({ className, children, ...props }: StyledProps<typeof ContextMenuPrimitive.Item>) {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      className={cn(
        'flex min-h-9 cursor-pointer select-none items-center gap-2 rounded-md px-2.5 text-[0.8125rem] font-medium text-foreground outline-none',
        'data-highlighted:bg-secondary [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
        'data-disabled:cursor-default data-disabled:text-muted-foreground',
        className,
      )}
      {...props}
      aria-keyshortcuts={platformKeys(props['aria-keyshortcuts'])}
    >
      {children}
      <MenuShortcut keys={props['aria-keyshortcuts']} />
    </ContextMenuPrimitive.Item>
  );
}

function ContextMenuCopy({ value, link, children, shortcut = link ? 'Shift+Meta+C' : 'Meta+C' }: {
  value: string; link?: boolean; children: ReactNode; shortcut?: string;
}) {
  const Icon = link ? LinkSimple : Copy;
  return (
    <ContextMenuItem aria-keyshortcuts={shortcut} onClick={() => {
      copyText(value).then(() => confirmCopy()).catch(() => toastError('Could not copy to the clipboard.'));
    }}>
      <Icon size={15} />{children}
    </ContextMenuItem>
  );
}

export {
  ContextMenu,
  ContextMenuCopy,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
};
