import { type ComponentProps, useLayoutEffect, useRef, useState } from 'react';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';
import { BookOpen } from '@phosphor-icons/react/dist/csr/BookOpen';
import { Headphones } from '@phosphor-icons/react/dist/csr/Headphones';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { isDesktop } from '../../services/desktop.ts';
import './reading-tabs.css';

export type ReadingView = 'paper' | 'summary' | 'listen' | 'source';

const icons = { paper: BookOpen, summary: Sparkle, listen: Headphones, source: PencilSimple };
const LABELS: Record<ReadingView, string> = { paper: 'Paper', summary: 'AI summary', listen: 'Listen', source: 'Editor' };

/** The chip's drawn width before scaling: it is scaled to each tab, so a switch moves no layout. */
const CHIP_WIDTH = 100;

/** Both switches in the reader bar use the same moving background. */
export function ReadingToggleGroup({ current, instant, children, className, ...props }: Omit<ComponentProps<typeof ToggleGroup>, 'ref' | 'value' | 'size'> & {
  current: string;
  instant: boolean;
}) {
  const group = useRef<HTMLDivElement | null>(null);
  const chip = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const track = group.current;
    const indicator = chip.current;
    const item = track?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!track || !item || !indicator) return;
    let settle = 0;
    const place = (slide: boolean) => {
      const width = item.offsetWidth;
      if (!width) return;
      const transform = `translateX(${item.offsetLeft}px) scaleX(${width / CHIP_WIDTH})`;
      if (indicator.style.transform === transform) return;
      indicator.toggleAttribute('data-instant', !slide);
      indicator.style.transform = transform;
      track.dataset.placed = '';
      if (!slide) settle = requestAnimationFrame(() => { delete indicator.dataset.instant; });
    };
    // ResizeObserver runs before paint, including when a hidden reader gets layout.
    if (track.hasAttribute('data-placed') || !isDesktop()) place(!instant && track.hasAttribute('data-placed'));
    const observer = new ResizeObserver(() => place(false));
    observer.observe(track);
    observer.observe(item);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(settle);
    };
  }, [current, instant]);
  return (
    <ToggleGroup
      ref={group}
      size="sm"
      {...props}
      className={`rd-reading-control ${className ?? ''}`}
      value={[current]}
    >
      <span ref={chip} className="rd-reading-chip" aria-hidden="true" />
      {children}
    </ToggleGroup>
  );
}

/**
 * The paper's ways to read, at the top of the viewer, in the order the viewer hands them: the
 * paper, listening to it, and its AI summary (in the Mac app, the editor of its LaTeX source). The raised chip slides to the tab
 * chosen, so the switch reads as one control moving rather than buttons swapping colour. It moves by transform
 * alone, translated and scaled to the tab, so the switch lays nothing out again. A switch made with the arrow keys
 * places it at once, and tells `onChange` so the view can arrive without motion too.
 */
export function ReadingTabs({ current, views, listenReason, onChange, warmEditor }: {
  current: ReadingView;
  views: readonly ReadingView[];
  listenReason?: string;
  warmEditor?: () => void;
  onChange?: (view: ReadingView, by: { keyboard: boolean }) => void;
}) {
  const [byKeyboard, setByKeyboard] = useState(false);
  return (
    <ReadingToggleGroup
      current={current}
      instant={byKeyboard}
      className="rd-reading-tabs"
      aria-label="How to read this paper"
      onPointerDown={() => setByKeyboard(false)}
      onKeyDown={() => setByKeyboard(true)}
      onValueChange={([next]) => { const view = views.find(item => item === next); if (view) onChange?.(view, { keyboard: byKeyboard }); }}
    >
      {views.map(view => {
        const Icon = icons[view];
        const label = isDesktop() ? <><Icon size={15} aria-hidden="true" /><span>{LABELS[view]}</span></> : LABELS[view];
        if (view === 'listen' && listenReason !== undefined) {
          return <Tooltip key={view} disabled={!listenReason}>
            <TooltipTrigger closeOnClick={false} render={<ToggleGroupItem
              value={view}
              data-view={view}
              className="rd-reading-tab"
              aria-description={listenReason || undefined}
              {...(listenReason && { 'aria-disabled': true, tabIndex: 0 })}
              onPressedChange={(_, event) => { if (listenReason) event.cancel(); }}
            />}>
              <span>{label}</span>
            </TooltipTrigger>
            {listenReason && <TooltipContent>{listenReason}</TooltipContent>}
          </Tooltip>;
        }
        return <ToggleGroupItem key={view} value={view} data-view={view} className="rd-reading-tab"
          onPointerEnter={view === 'source' ? warmEditor : undefined}
          onFocus={view === 'source' ? warmEditor : undefined}
        >{label}</ToggleGroupItem>;
      })}
    </ReadingToggleGroup>
  );
}
