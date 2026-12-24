import type { Location } from 'react-router-dom';
import { isDesktop } from '../../services/desktop.ts';

type Route = Pick<Location, 'pathname' | 'state'>;

/** The entry the window is on, as the router writes it into history (`usr` is its state). */
export const liveRoute = () => {
  const entry = window.history.state as { key?: unknown; usr?: unknown } | null;
  return { key: typeof entry?.key === 'string' ? entry.key : '', pathname: window.location.pathname, state: entry?.usr ?? null };
};

export function isReaderPageRoute(location: Route) {
  return isDesktop() && (location.state as { fromReader?: unknown } | null)?.fromReader === true
    && (/^\/(paper|explorer)\//.test(location.pathname)
      || (location.pathname === '/search' && location.state?.focusSearch === true)
      || (location.state?.fromAgent === true && /^\/feeds\/[^/]+\/?$/.test(location.pathname))
      || /^\/(?:lists|public\/list)\/[^/]+\/?$/.test(location.pathname)
      || /^\/public\/entity\/[^/]+\/[^/]+\/?$/.test(location.pathname));
}

/**
 * The router state of a link out of the reader. The same pathname updates its mounted page,
 * so no new route page travels over the reader.
 */
export function readerLinkState(href: string, current: string) {
  return href.split(/[?#]/)[0] === current ? undefined : { fromReader: true };
}

/** The reader owns its history entry, including a return to the page underneath. */
export function navigateFromReader(href: string, navigate: (href: string, options: { replace: boolean; state?: { fromReader: boolean } }) => void, close?: (() => void) | null) {
  const { pathname, search, hash } = window.location;
  const current = pathname + search + hash;
  if (close && sameReaderDestination(href, current)) close();
  else navigate(href, { replace: href === current, state: readerLinkState(href, pathname) });
}

/** An entity's display name is presentation; search terms and author-disambiguation queries are not. */
export function sameReaderDestination(href: string, current: string) {
  const target = new URL(href, 'https://papertok.invalid');
  const source = new URL(current, 'https://papertok.invalid');
  if (target.pathname !== source.pathname || target.hash !== source.hash) return false;
  if (target.pathname.startsWith('/explorer/')) {
    target.searchParams.delete('name');
    source.searchParams.delete('name');
  }
  target.searchParams.sort();
  source.searchParams.sort();
  return target.search === source.search;
}

/**
 * Whether a reader closing now is being covered by a page opened from it. `openedOver` is the
 * route key the reader opened over: the X, Escape and Back close it without leaving that route,
 * and only a step forwards to one of its pages moves it.
 */
export function coveredByReaderPage(location: Pick<Location, 'key' | 'pathname' | 'state'>, openedOver: string, direction: number | undefined) {
  return location.key !== openedOver && direction === 1 && isReaderPageRoute(location);
}
