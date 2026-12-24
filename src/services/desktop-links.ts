import { invoke, isDesktop } from './desktop.ts';
import { safeExternalUrl } from '../utils/external-url.ts';
import { toast } from 'sonner';

export function openDesktopLink(href: string, onFailure?: () => void, onOpened?: () => void) {
  void invoke('open_browser_link', { href }).then(onOpened, () => {
    onFailure?.();
    toast.error('Could not open the link in your browser.');
  });
}

export function handleDesktopLinkClick(event: MouseEvent) {
  if (event.isTrusted) routeDesktopLink(event);
}

// An anchor may have its own navigation handler. Give it the same chance to
// handle or cancel Open link as a primary click, scoped to this one activation.
export function activateDesktopLink(link: HTMLAnchorElement) {
  function activate(event: MouseEvent) {
    if (event.target === link && !event.isTrusted) routeDesktopLink(event);
  }
  link.ownerDocument.addEventListener('click', activate);
  try {
    link.click();
  } finally {
    link.ownerDocument.removeEventListener('click', activate);
  }
}

function routeDesktopLink(event: MouseEvent) {
  if (event.defaultPrevented) return;
  const link = event.target instanceof Element && event.target.closest('a[href]');
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) return;
  const destination = new URL(link.href);
  if (destination.origin === location.origin || !['https:', 'http:', 'mailto:'].includes(destination.protocol)) return;
  event.preventDefault();
  openDesktopLink(destination.href);
}

export function openExternalUrl(value: unknown, onOpened?: () => void) {
  const safeUrl = safeExternalUrl(value);
  if (!safeUrl || typeof window === 'undefined') return false;
  if (isDesktop()) openDesktopLink(safeUrl, undefined, onOpened);
  else window.open(safeUrl, '_blank', 'noopener,noreferrer');
  return true;
}
