import { useLayoutEffect, type RefObject } from 'react';
import { useIsPageLeaving } from '../../hooks/use-page-arrival.ts';
import { isDesktop, primaryModifier } from '../../services/desktop.ts';
import { desktopKeys } from '../ui/handle-menu-shortcut.ts';
import type { PaperDialogState } from './about-paper-dialog.tsx';
import { feedHeight } from './feed-height.ts';
import { paperShortcuts } from './paper-actions.ts';
import { copyLink, type Shared } from './share-targets.ts';

type PaperCommands = Partial<Record<'open' | 'map' | 'organize' | 'save' | 'like' | 'read' | 'about' | 'pdf' | 'text' | 'link' | 'doi' | 'bibtex' | 'ris' | 'zotero', () => void>>;

const hidden = '[hidden], [inert], [aria-hidden="true"]';

export function paperDialogShortcuts(show: (state: PaperDialogState) => void, zotero: { disabled?: boolean; onSelect: () => void } | null) {
  return {
    about: () => show({ open: true, instant: true }),
    // Let the reader choose once the check finishes. Never queue a send.
    zotero: zotero?.disabled ? () => show({ open: true, instant: true, focusZotero: true }) : zotero?.onSelect,
  };
}

export function paperLinkShortcut(url: string | null, onShared?: Shared) {
  return url ? () => { void copyLink({ url, onShared, method: 'clipboard', message: 'Link copied' }); } : undefined;
}

export function runPaperShortcut(event: KeyboardEvent, owner: HTMLElement, commands: PaperCommands) {
  const keys = desktopKeys(event);
  if (!keys || document.documentElement.dataset.sidebar === 'overlay') return;
  const command = Object.entries(commands).find(([name]) => paperShortcuts[name] === keys)?.[1];
  if (!command || window.getSelection()?.isCollapsed === false) return;
  if (event.target instanceof Element) {
    if (event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="menu"], [role="listbox"], .ds-sidebar, .ag-panel, .vn-side, .vn-pop')) return;
    if (keys === paperShortcuts.link && event.target.closest('a[href], [role="link"]')) return;
  }
  if (owner.closest(`${hidden}, [data-leave-direction], [role="dialog"][data-closed], .pdf-stage[data-covered], .feed-snap-item--leaving`)) return;
  // Similar papers covers the underlying route and any card portalled beside it.
  if (owner.closest('.paper-overlay') && document.querySelector('.similar-layer[data-open]')) return;
  for (const layer of document.querySelectorAll('[aria-modal="true"], [role="menu"][data-open], .pdf-overlay[data-open], [data-slot="popover-content"][data-open], [data-slot="popover-popup"][data-open]')) {
    if (!layer.contains(owner) && !layer.closest(hidden)) return;
  }
  // Intersection observers can see two cards during a slide. Focus can still
  // be on the one that has already scrolled away.
  const item = owner.closest('.feed-snap-item');
  const feed = item?.parentElement;
  if (feed) {
    const height = feedHeight(feed);
    if (!height || item !== feed.children[Math.round(feed.scrollTop / height)]) return;
  }
  event.preventDefault();
  if (!event.repeat) command();
}

export function usePaperShortcuts(ref: RefObject<HTMLElement | null>, active: boolean, commands: PaperCommands) {
  const isLeaving = useIsPageLeaving();
  useLayoutEffect(() => {
    if (!active || !isDesktop()) return;
    const listener = (event: KeyboardEvent) => {
      // Cards opened from a route can be portalled outside its leaving DOM subtree.
      if (primaryModifier(event) && ref.current && !isLeaving()) runPaperShortcut(event, ref.current, commands);
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [active, commands, isLeaving, ref]);
}
