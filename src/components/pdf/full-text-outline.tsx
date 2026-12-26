import { isDesktop } from '../../services/desktop.ts';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent } from 'react';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { Button } from '../ui/button.tsx';
import type { Outline } from './use-outline.ts';
import { useOutlineIndex } from './use-outline.ts';
import { useEffect, useRef, useState } from 'react';
import './full-text-outline.css';

function useActiveInView(list: HTMLElement | null, active: number) {
  useEffect(() => {
    if (!list) return;
    const frame = requestAnimationFrame(() => {
      const link = list.querySelector<HTMLElement>('[aria-current="location"]');
      if (link && (!isDesktop() || !list.contains(document.activeElement))) list.scrollTop = link.offsetTop - list.clientHeight / 2 + link.offsetHeight / 2;
    });
    return () => cancelAnimationFrame(frame);
  }, [list, active]);
}

export function OutlineList({ onPick, ...outline }: Outline & { onPick?: () => void }) {
  const { items } = outline;
  const active = useOutlineIndex(outline);
  const jump = (event: MouseEvent, target: string) => {
    event.preventDefault();
    onPick?.();
    outline.goTo(target);
  };
  return (
    <ol className="ft-outline-list">
      {items.map((item, index) => (
        <li key={item.target} data-depth={item.depth}>
          <a href={`#${item.target}`} title={item.label ? `${item.label} ${item.title}` : item.title} aria-current={index === active ? 'location' : undefined} onClick={event => jump(event, item.target)}>
            <span className="ft-outline-title">{item.label && <><span className="ft-label">{item.label}</span>{' '}</>}{item.title}</span>
          </a>
        </li>
      ))}
    </ol>
  );
}

function moveInList(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const links = [...event.currentTarget.querySelectorAll('a')];
  const index = links.findIndex(link => link === document.activeElement);
  if (index < 0) return;
  event.preventDefault();
  event.stopPropagation();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? links.length - 1
    : index + (event.key === 'ArrowDown' ? 1 : -1);
  links[next]?.focus();
}

export function OutlineRail({ inert = false, ...outline }: Outline & { inert?: boolean }) {
  const [open, setOpen] = useState(false);
  const nav = useRef<HTMLElement | null>(null);
  const pointer = useRef('');
  const hover = useRef(0);
  if (inert && open) setOpen(false);
  useEffect(() => () => window.clearTimeout(hover.current), [inert]);
  const trigger = useRef<HTMLButtonElement>(null);
  const desktop = isDesktop();
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const active = useOutlineIndex(outline);
  useActiveInView(open ? list : null, active);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!nav.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (desktop) {
        // Escape dismisses this layer, never the reader or a running chat.
        event.preventDefault();
        event.stopPropagation();
        if (nav.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
      }
      setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, desktop);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape, desktop); };
  }, [open, desktop]);
  const focusEntry = (key: string) => {
    window.clearTimeout(hover.current);
    setOpen(true);
    requestAnimationFrame(() => {
      if (trigger.current?.getAttribute('aria-expanded') !== 'true') return;
      const links = list?.querySelectorAll('a');
      if (!links?.length) return;
      const index = key === 'Home' ? 0 : key === 'End' || key === 'ArrowUp' ? links.length - 1 : Math.max(0, active);
      links[index]?.focus();
    });
  };
  if (outline.items.length === 0) return null;
  // A long paper keeps every link. A single tick can represent several
  // adjacent headings so the active one always stays inside the viewport.
  const stride = desktop ? Math.ceil(outline.items.length / 90) : 1;
  const ticks = stride === 1 ? outline.items : outline.items.filter((_, index) => index % stride === 0);
  return (
    <nav
      ref={nav}
      className="ft-rail"
      inert={inert}
      aria-label="Contents"
      data-open={open || undefined}
      onPointerEnter={event => {
        if (event.pointerType !== 'mouse') return;
        if (!desktop) { setOpen(true); return; }
        // Crossing the rail on the way to a word, or selecting back
        // towards the margin, must not put links under the pointer.
        if (!event.buttons && !open) hover.current = window.setTimeout(() => setOpen(true), 100);
      }}
      onPointerLeave={event => {
        if (event.pointerType !== 'mouse') return;
        window.clearTimeout(hover.current);
        if (desktop && list?.contains(document.activeElement)) return;
        setOpen(false);
      }}
      onFocus={desktop ? undefined : () => setOpen(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    >
      <button
        type="button"
        className="ft-rail-ticks"
        ref={trigger}
        style={desktop ? { height: ticks.length * 12 + 14 } : undefined}
        onKeyDown={event => {
          if (!desktop || event.altKey || event.metaKey || event.ctrlKey) return;
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          focusEntry(event.key);
        }}
        aria-expanded={open}
        aria-label="Show the contents"
        onPointerDown={event => { pointer.current = event.pointerType; }}
        onClick={event => {
          window.clearTimeout(hover.current);
          if (desktop && event.detail === 0) focusEntry('current');
          else if (pointer.current !== 'mouse') setOpen(value => !value);
          else if (desktop) setOpen(true);
          pointer.current = '';
        }}
      >
        {ticks.map((item, index) => (
          <span key={item.target} className="ft-rail-tick" data-depth={item.depth} data-active={index === Math.floor(active / stride) || undefined} />
        ))}
      </button>
      <div className="ft-rail-panel ft-outline-scroll" ref={setList}
        inert={desktop && !open} onKeyDown={desktop ? moveInList : undefined}>
        {desktop && (
          <div className="ft-outline-head">
            Contents
            <Button variant="ghost" size="icon-sm" aria-label="Close contents" onClick={() => {
              trigger.current?.focus({ preventScroll: true });
              setOpen(false);
            }}>
              <X size={15} aria-hidden="true" />
            </Button>
          </div>
        )}
        <OutlineList {...outline} onPick={() => setOpen(false)} />
      </div>
    </nav>
  );
}
