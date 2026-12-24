import { useState, type ComponentProps, type ReactElement } from 'react';
import { MenuShortcut } from '../ui/menu-shortcut.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';

/** An icon control of the desktop card. `label` is its accessible name, and a
 *  tooltip shows it with the shortcut. It can be another popup's trigger. */
export function CardTool({ label, keys, render, ...props }: Omit<ComponentProps<typeof TooltipTrigger>, 'render'> & {
  label: string;
  keys?: string;
  render: ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger aria-label={label} {...props} render={render} />
      <TooltipContent side="bottom">{label}<MenuShortcut keys={keys} /></TooltipContent>
    </Tooltip>
  );
}

/** A button's label, while the button cuts it or shows only its glyph. */
export function LabelTooltip({ label, children }: { label: string; children: ReactElement }) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={(next, { trigger }) => {
      const words = [...trigger?.querySelectorAll(':scope > span') ?? []];
      setOpen(next && words.some(({ scrollWidth, clientWidth }) => scrollWidth > clientWidth));
    }}>
      <TooltipTrigger render={children} />
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
