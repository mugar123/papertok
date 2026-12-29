import type { StyledProps } from './props.ts';
import type { ComponentProps } from 'react';

import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { menuShortcut } from './handle-menu-shortcut.ts';
import { MenuShortcut } from './menu-shortcut.tsx';
import { platformKeys } from '../../services/desktop.ts';
import { cn } from '../../lib/utils.ts';

/**
 * A menu of actions: `role="menu"`, arrow keys, typeahead, submenus. The
 * Explorer's sort menu and anything else that lists commands. Not for a
 * tray of settings that are not commands — that is a Popover.
 */
function DropdownMenu(props: ComponentProps<typeof MenuPrimitive.Root>) {
  return <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
}

function DropdownMenuTrigger(props: ComponentProps<typeof MenuPrimitive.Trigger>) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
}

/** `positionerClassName` lifts a menu opened from a surface above the default layer, such as the paper viewer. */
function DropdownMenuContent({ anchor, align = 'start', alignOffset = 0, side = 'bottom', sideOffset = 6, className, positionerClassName, ...props }: StyledProps<typeof MenuPrimitive.Popup> & Pick<ComponentProps<typeof MenuPrimitive.Positioner>, 'anchor' | 'align' | 'alignOffset' | 'side' | 'sideOffset'> & { positionerClassName?: string }) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        className={cn('isolate z-[12055] outline-none', positionerClassName)}
        anchor={anchor}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          onKeyDownCapture={menuShortcut}
          className={cn(
            'max-h-(--available-height) min-w-40 origin-(--transform-origin) overflow-y-auto overflow-x-hidden',
            'rounded-lg border border-border bg-card p-1 text-[0.8125rem] text-foreground shadow-[var(--shadow-lg)] outline-none',
            'motion-safe:transition-[opacity,scale] motion-safe:duration-150 motion-safe:ease-[var(--ease-out-expo)]',
            'data-starting-style:opacity-0 data-starting-style:scale-[0.97] data-ending-style:opacity-0 data-ending-style:scale-[0.98]',
            className,
          )}
          {...props}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

const ITEM = 'flex min-h-9 cursor-pointer select-none items-center gap-2 rounded-md px-2.5 text-[0.8125rem] font-medium text-foreground outline-none data-highlighted:bg-secondary data-disabled:cursor-not-allowed data-disabled:opacity-50 [&_svg]:shrink-0 [&_svg]:text-muted-foreground';

function DropdownMenuItem({ className, children, ...props }: StyledProps<typeof MenuPrimitive.Item>) {
  return (
    <MenuPrimitive.Item data-slot="dropdown-menu-item" className={cn(ITEM, className)} {...props} aria-keyshortcuts={platformKeys(props['aria-keyshortcuts'])}>
      {children}
      <MenuShortcut keys={props['aria-keyshortcuts']} />
    </MenuPrimitive.Item>
  );
}

/**
 * A menu inside the menu: its trigger row opens it on hover or click, or with
 * the arrow key towards it, and the opposite arrow or Escape closes it. Its
 * popup is a `DropdownMenuContent` placed beside the row (`side`).
 */
function DropdownMenuSub(props: ComponentProps<typeof MenuPrimitive.SubmenuRoot>) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({ className, children, ...props }: StyledProps<typeof MenuPrimitive.SubmenuTrigger>) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      className={cn(ITEM, 'data-popup-open:bg-secondary', className)}
      {...props}
    >
      {children}
      <CaretRight data-slot="dropdown-menu-sub-caret" className="ml-auto" size={12} aria-hidden="true" />
    </MenuPrimitive.SubmenuTrigger>
  );
}

/** One choice among several (`role="menuitemradio"`): the chosen row carries the check. */
function DropdownMenuRadioGroup(props: ComponentProps<typeof MenuPrimitive.RadioGroup>) {
  return <MenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;
}

function DropdownMenuRadioItem({ className, children, ...props }: StyledProps<typeof MenuPrimitive.RadioItem>) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      className={cn(
        'flex min-h-9 cursor-pointer select-none items-center gap-2 rounded-md px-2.5 text-[0.8125rem] font-medium text-foreground outline-none',
        'data-highlighted:bg-secondary data-disabled:cursor-not-allowed data-disabled:opacity-50 [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
        className,
      )}
      {...props}
    >
      {children}
      <MenuPrimitive.RadioItemIndicator data-slot="dropdown-menu-radio-indicator" className="ml-auto grid place-items-center">
        <Check size={14} aria-hidden="true" />
      </MenuPrimitive.RadioItemIndicator>
    </MenuPrimitive.RadioItem>
  );
}

/** Names the group it sits in, such as a radio group, in the mono label of the command palette's groups. */
function DropdownMenuGroupLabel({ className, ...props }: StyledProps<typeof MenuPrimitive.GroupLabel>) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-group-label"
      className={cn('flex items-center gap-2 px-2.5 pb-1 pt-2 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-muted-foreground', className)}
      {...props}
    />
  );
}

function DropdownMenuSeparator({ className, ...props }: StyledProps<'div'>) {
  return <div role="separator" data-slot="dropdown-menu-separator" className={cn('my-1 h-px bg-[var(--border-subtle)]', className)} {...props} />;
}

export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroupLabel,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
};
