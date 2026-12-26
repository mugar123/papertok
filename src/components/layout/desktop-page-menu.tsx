import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type PropsWithChildren } from 'react';
import type { DesktopEditMenu } from '../../types/desktop.d.ts';
import { invoke, isDesktop, listen } from '../../services/desktop.ts';
import { activateDesktopLink } from '../../services/desktop-links.ts';
import { editItems, editTarget } from './desktop-edit-menu.tsx';
import { DesktopNavigationContext } from '../../context/desktop-navigation-context.ts';
import { DesktopMenuContext, type DesktopActions } from '../../context/desktop-menu-context.ts';
import { routeFromLegacyHash } from '../../utils/legacy-hash-route.ts';
import { DEFAULT_PUBLIC_ORIGIN, isPublicRoutePath } from '../../utils/public-navigation.ts';
import { ArrowClockwise } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { ContextMenu, ContextMenuContent, ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { menuSelection, observeDesktopTextSelection, type MenuSelection } from './desktop-text-selection.ts';

function restoreSelection({ range, backward }: MenuSelection) {
  if (!range.commonAncestorContainer.isConnected) return;
  const { startContainer, startOffset, endContainer, endOffset } = range;
  const selection = window.getSelection();
  if (backward) selection?.setBaseAndExtent(endContainer, endOffset, startContainer, startOffset);
  else selection?.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset);
}

interface PageMenu {
  anchor: { getBoundingClientRect: () => DOMRect };
  dialog: HTMLElement | null;
  focus: HTMLElement | null;
  selected: MenuSelection | null;
  link: HTMLAnchorElement | null;
  address: string;
  text: string;
  actions?: DesktopActions;
  page: boolean;
  editField?: HTMLElement | null;
}

/** A private destination can open in the app. Only share addresses a guest can visit. */
function linkActions(link: HTMLAnchorElement | null) {
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) return null;
  if (link.matches('[data-reader-target]')) return { link, address: '' };
  if (link.getAttribute('href')?.startsWith('#') || !URL.canParse(link.href)) return null;
  const url = new URL(link.href);
  const internal = url.protocol === window.location.protocol && url.host === window.location.host;
  if (internal || url.origin === DEFAULT_PUBLIC_ORIGIN) {
    const route = routeFromLegacyHash(url) ?? url.pathname + url.search + url.hash;
    const path = route.split(/[?#]/, 1)[0];
    const shareable = isPublicRoutePath(path) || path === '/' || path === '/help' ||
      path === '/privacy.html' || path.startsWith('/licenses/');
    return { link, address: shareable ? DEFAULT_PUBLIC_ORIGIN + route : '' };
  }
  return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? { link, address: url.href } : null;
}

// Base UI mounts nested portals beside the dialog popup, inside the dialog's portal.
const readerSurface = '.pdf-overlay, .rd';
const readerPortal = '[data-slot="dialog-portal"]:has(> .pdf-overlay, > .rd)';
const ownMenu = '.vn-pop-positioner, .vn-sheet-viewport, .vn-sheet-backdrop, [data-slot="context-menu-trigger"], [role="menu"], input, textarea, select, [contenteditable]:not([contenteditable="false"])';

function isBlankSpace(target: Element, event: MouseEvent) {
  if (target.closest('button, a, label, [role="button"], .pc-abstract, .katex') ||
      !target.matches('body, main, section, article, div, p, h1, h2, h3, h4, h5, h6')) return false;
  if (!Array.from(target.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) &&
      !target.matches('p, h1, h2, h3, h4, h5, h6')) return true;
  // WebKit targets the whole block even when the pointer is beyond the end of a line.
  const range = document.createRange();
  range.selectNodeContents(target);
  return !Array.from(range.getClientRects()).some(rect =>
    event.clientX >= rect.left && event.clientX < rect.right && event.clientY >= rect.top && event.clientY < rect.bottom);
}

export default function DesktopPageMenu({ children }: PropsWithChildren) {
  const navigation = useContext(DesktopNavigationContext)!;
  const canGoBack = useSyncExternalStore(navigation.subscribe, navigation.canGoBack);
  const canGoForward = useSyncExternalStore(navigation.subscribe, navigation.canGoForward);
  const [menu, setMenu] = useState<PageMenu | null>(null);
  const [open, setOpen] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  useEffect(observeDesktopTextSelection, []);
  useEffect(() => {
    if (!isDesktop()) return;
    let pending: ReturnType<typeof editTarget> = null;
    const capture = (event: MouseEvent | KeyboardEvent) => {
      pending = event instanceof MouseEvent || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')
        ? editTarget(event) : null;
    };
    const reset = () => { pending = null; };
    const release = listen<DesktopEditMenu>('desktop-edit-menu', ({ payload }) => {
      const target = pending;
      if (!target) return;
      const { x, y, field, focus } = target;
      let chosen: (() => void) | undefined;
      editItems(target, payload, apply => { chosen = apply; }).then(items => {
        if (target !== pending || !field.isConnected) return;
        pending = null;
        setMenu({
          anchor: { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) },
          dialog: field.closest('[role="dialog"], [role="alertdialog"], dialog[open]'),
          focus: focus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
          editField: focus, selected: null, link: null, address: '', text: '', page: false,
          actions: {
            name: focus ? 'Edit text' : 'Image actions', items,
            finish() {
              if (chosen) chosen();
              else invoke('desktop_edit', { ticket: payload.ticket, index: null }).catch(console.error);
            },
          },
        });
        setOpen(true);
      }).catch(console.error);
    });
    // The note popover stops secondary presses before they reach the document.
    window.addEventListener('contextmenu', capture, true);
    window.addEventListener('pointerdown', reset, true);
    window.addEventListener('keydown', capture, true);
    return () => {
      reset();
      window.removeEventListener('contextmenu', capture, true);
      window.removeEventListener('pointerdown', reset, true);
      window.removeEventListener('keydown', capture, true);
      release.then(stop => stop()).catch(console.error);
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (!(event.target instanceof Node) || popup.current?.contains(event.target)) return;
      // Let the browser blur the field normally if this press moves to another control.
      if (popup.current?.contains(document.activeElement)) menu?.editField?.focus({ preventScroll: true });
      setOpen(false);
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [menu, open]);

  const show = useCallback((event: MouseEvent | KeyboardEvent, actions?: DesktopActions) => {
    if (event instanceof KeyboardEvent && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const target = event.target;
    if (event.defaultPrevented || !(target instanceof Element) || target.closest(ownMenu)) return;
    if (!actions?.handlesSelection && target.closest('.vn-handle')) return;
    const reader = target.closest(readerSurface);
    const dialog = target.closest<HTMLElement>('[role="dialog"], [role="alertdialog"], dialog[open]');
    const selected = menuSelection(event);
    const link = target.closest<HTMLAnchorElement>('a[href]');
    const follow = linkActions(link);
    const dbl = event.type === 'dblclick';
    // Chromium supplies the available edits and image actions after this event.
    if (!selected && !link && !actions && target.matches('img[src]')) return;
    if (reader && !actions?.handlesSelection && document.querySelector('.vn-pop, .vn-sheet')) return;
    if (!reader && target.closest(readerPortal) && !follow && !selected && !actions) return;
    if (!selected && !dbl) {
      const trigger = target.closest<HTMLButtonElement>('button[aria-haspopup="menu"]');
      if (trigger) {
        event.preventDefault();
        if (trigger.getAttribute('aria-expanded') !== 'true' && trigger.getAttribute('aria-disabled') !== 'true') trigger.click();
        return;
      }
    }
    if (event instanceof MouseEvent && dbl) {
      // In the reader's text a double click takes its word, inside a selection as anywhere else.
      if (target.closest('.ft-scroll, a, button, label') || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
      if (!selected && !isBlankSpace(target, event)) return;
    }
    const custom = (selected ? actions?.handlesSelection : !dbl) ? actions : undefined;
    if (reader && !selected && !custom && !follow) return;
    if (reader && selected && target.closest('button:not(.vn-handle), label, [role="button"], [role="tab"]')) return;
    const page = !reader && !dialog && !custom && !selected && !link;
    const control = target.closest('button, label, [role="button"], [role="tab"], [role="switch"]');
    const text = !selected && !link && !custom && !control && !dbl
      ? target.closest<HTMLElement>('pre, code, p, h1, h2, h3, h4, h5, h6, blockquote')?.innerText?.trim() ?? ''
      : '';
    if (!text && !follow && !custom && !selected && (!page || control)) return;
    if (event instanceof MouseEvent && !selected) window.getSelection()?.removeAllRanges();
    event.preventDefault();
    const rect = target.getBoundingClientRect();
    const x = event instanceof MouseEvent ? event.clientX : rect.left;
    const y = event instanceof MouseEvent ? event.clientY : rect.bottom;
    setMenu({
      anchor: { getBoundingClientRect: () => custom?.anchor ?? new DOMRect(x, y, 0, 0) },
      dialog,
      focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      selected, link: selected ? null : follow?.link ?? null, address: follow?.address ?? '', text, actions: custom, page,
    });
    setOpen(true);
  }, []);

  useEffect(() => {
    function controlClick(event: MouseEvent) {
      if (!event.ctrlKey || !menuSelection(event) || !(event.target instanceof Element) || event.target.closest(readerSurface)) return;
      show(event);
      if (event.defaultPrevented) event.stopPropagation();
    }
    document.addEventListener('click', controlClick, true);
    document.addEventListener('contextmenu', show);
    document.addEventListener('dblclick', show);
    document.addEventListener('keydown', show);
    return () => {
      document.removeEventListener('click', controlClick, true);
      document.removeEventListener('contextmenu', show);
      document.removeEventListener('dblclick', show);
      document.removeEventListener('keydown', show);
    };
  }, [show]);

  const selected = menu?.selected;
  return (
    <>
      <DesktopMenuContext value={show}>{children}</DesktopMenuContext>
      <ContextMenu open={open} onOpenChange={setOpen} onOpenChangeComplete={isOpen => {
        if (isOpen) return;
        // Focus goes back to the element that had it, which in the feed is
        // #main-content. Base UI would move on to the first control inside an
        // element that is not tabbable, and WebKit drops the selection the menu
        // acted on when focus lands on a control that does not hold it.
        const current = document.activeElement;
        if ((!current || current === document.body || current.closest('[role="menu"]')) && menu?.focus?.isConnected) {
          menu.focus.focus({ preventScroll: true });
        }
        if (selected && (document.activeElement === menu?.focus || document.activeElement === document.body)
            && window.getSelection()?.isCollapsed) restoreSelection(selected);
        // The menu keeps focus through its exit. Restore it before editing or opening another popup.
        setMenu(null);
        menu?.actions?.finish?.();
      }}>
        {menu && (
          <ContextMenuContent ref={popup} data-edit-actions={menu.editField ? '' : undefined} data-text-actions={selected ? '' : undefined} anchor={menu.anchor} sideOffset={2} container={menu.dialog ?? undefined}
            onFocusCapture={selected ? () => restoreSelection(selected) : undefined}
            finalFocus={false} aria-label={menu.actions?.name ?? (selected ? 'Text actions' : menu.link ? 'Link actions' : 'Page actions')}>
            {menu.actions ? menu.actions.items : selected ? (
              <ContextMenuCopy value={selected.text}>Copy selected text</ContextMenuCopy>
            ) : (
              <>
                {menu.text && <ContextMenuCopy value={menu.text}>Copy text</ContextMenuCopy>}
                {menu.link && <>
                  <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => { if (menu.link?.isConnected) activateDesktopLink(menu.link); }}>
                    {menu.link.matches('[data-reader-target]') ? <><ArrowSquareOut size={15} />Go to reference</> : <><ExternalLinkIcon size={15} />Open link</>}
                  </ContextMenuItem>
                  {menu.address && <ContextMenuCopy value={menu.address} link>Copy link</ContextMenuCopy>}
                </>}
                {menu.page && <>
                  {(menu.link || menu.text) && <hr role="separator" />}
                  <ContextMenuItem aria-keyshortcuts="Meta+[" disabled={!canGoBack} onClick={() => navigation.move(-1)}><ArrowLeft size={15} />Back</ContextMenuItem>
                  <ContextMenuItem aria-keyshortcuts="Meta+]" disabled={!canGoForward} onClick={() => navigation.move(1)}><ArrowRight size={15} />Forward</ContextMenuItem>
                  <hr role="separator" />
                  <ContextMenuItem aria-keyshortcuts="Shift+Meta+R" onClick={() => window.location.reload()}><ArrowClockwise size={15} />Reload</ContextMenuItem>
                </>}
              </>
            )}
          </ContextMenuContent>
        )}
      </ContextMenu>
    </>
  );
}
