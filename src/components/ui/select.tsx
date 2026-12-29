import type { StyledProps } from './props.ts';
import type { ComponentProps } from 'react';

import { Select as SelectPrimitive } from '@base-ui/react/select';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { CaretUp } from '@phosphor-icons/react/dist/csr/CaretUp';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { cn } from '../../lib/utils.ts';

/**
 * A listbox behind a field-shaped trigger. Base UI keeps the native form
 * value (`name`), typeahead and keyboard selection; the popup opens aligned
 * on the chosen item like a native select unless `alignItemWithTrigger` is
 * off. Items are `role="option"`; the trigger is a real button.
 */
const Select = SelectPrimitive.Root;

function SelectValue({ className, ...props }: StyledProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" className={cn('flex flex-1 truncate text-left', className)} {...props} />;
}

function SelectTrigger({ className, size = 'default', children, ...props }: StyledProps<typeof SelectPrimitive.Trigger> & { size?: 'default' | 'sm' }) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        'flex w-fit min-w-0 items-center justify-between gap-2 whitespace-nowrap rounded-md border border-border bg-card px-3 text-[0.8125rem] text-foreground',
        'transition-[color,background-color,border-color,scale] duration-150 ease-[var(--ease-out)] motion-safe:enabled:active:scale-[0.97]',
        'hover:border-[var(--border-strong)] data-popup-open:border-[var(--border-ink)]',
        'data-placeholder:text-[var(--text-tertiary)] disabled:cursor-not-allowed disabled:opacity-50',
        'data-[size=default]:h-9 data-[size=sm]:h-8',
        '[&_svg]:pointer-events-none [&_svg]:shrink-0',
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon render={<CaretDown size={15} className="text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-[var(--ease-out)] [[data-popup-open]>&]:rotate-180" aria-hidden="true" />} />
    </SelectPrimitive.Trigger>
  );
}

function SelectContent({
  className,
  children,
  side = 'bottom',
  sideOffset = 4,
  align = 'start',
  alignOffset = 0,
  alignItemWithTrigger = true,
  ...props
}: StyledProps<typeof SelectPrimitive.Popup> & Pick<ComponentProps<typeof SelectPrimitive.Positioner>, 'align' | 'alignOffset' | 'side' | 'sideOffset' | 'alignItemWithTrigger'>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Positioner
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        alignItemWithTrigger={alignItemWithTrigger}
        className="isolate z-[12055]"
      >
        <SelectPrimitive.Popup
          data-slot="select-content"
          className={cn(
            'relative max-h-(--available-height) min-w-(--anchor-width) origin-(--transform-origin) overflow-y-auto overflow-x-hidden',
            'rounded-md border border-border bg-card text-[0.8125rem] text-foreground shadow-[var(--shadow-lg)] outline-none',
            'motion-safe:not-data-[instant]:not-data-[keyboard]:[transition:opacity_140ms_linear,scale_170ms_var(--ease-out),translate_170ms_var(--ease-out)]',
            'motion-reduce:not-data-[instant]:not-data-[keyboard]:[transition:opacity_120ms_linear]',
            'motion-safe:not-data-[instant]:not-data-[keyboard]:data-ending-style:[transition:opacity_110ms_linear,scale_110ms_var(--ease-out),translate_110ms_var(--ease-out)]',
            'data-starting-style:opacity-0 motion-safe:data-starting-style:scale-[0.96] data-ending-style:opacity-0 motion-safe:data-ending-style:scale-[0.98]',
            'data-[side=bottom]:motion-safe:data-starting-style:-translate-y-1 data-[side=top]:motion-safe:data-starting-style:translate-y-1',
            'data-[side=bottom]:motion-safe:data-ending-style:-translate-y-0.5 data-[side=top]:motion-safe:data-ending-style:translate-y-0.5',
            'data-[instant]:transition-none',
            className,
          )}
          {...props}
        >
          <SelectPrimitive.ScrollUpArrow className="top-0 z-10 flex w-full cursor-default items-center justify-center bg-card py-1">
            <CaretUp size={14} aria-hidden="true" />
          </SelectPrimitive.ScrollUpArrow>
          <SelectPrimitive.List className="p-1">{children}</SelectPrimitive.List>
          <SelectPrimitive.ScrollDownArrow className="bottom-0 z-10 flex w-full cursor-default items-center justify-center bg-card py-1">
            <CaretDown size={14} aria-hidden="true" />
          </SelectPrimitive.ScrollDownArrow>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}

function SelectItem({ className, children, ...props }: StyledProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        'relative flex w-full cursor-pointer select-none items-center gap-2 rounded-sm py-1.5 pl-2 pr-8 outline-none',
        'data-highlighted:bg-secondary data-highlighted:text-foreground data-selected:font-semibold',
        'data-disabled:pointer-events-none data-disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <SelectPrimitive.ItemText className="flex flex-1 items-center gap-2 whitespace-nowrap">{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator render={<span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center" />}>
        <Check size={14} aria-hidden="true" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}

export { Select, SelectContent, SelectItem, SelectTrigger, SelectValue };
