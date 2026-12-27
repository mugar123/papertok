import { Activity, type ReactElement, type ReactNode, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import { KeepPageContext, PausedRouteContext } from '../../context/contexts.ts';
import type { KeepRoute } from '../../hooks/use-kept-routes.ts';

type Props = {
  custom: unknown;
  route: string;
  /** True when `route` updates the currently visible visit in place (same page, no new kept slot). */
  sameVisit?: boolean;
  /** The visits to keep mounted (use-kept-routes.ts). */
  kept: string[];
  keep: KeepRoute;
  children: ReactElement;
};

type Page = { route: string; slot: number; page: ReactElement };
type Current = { route: string; index: number; slot: number };
type Stack = { current: Current; pages: Page[] };

const historyIndex = () => Number(window.history.state?.idx ?? 0);

export function PageScope({ route, paused, keep, children }: { route: string; paused: boolean; keep: KeepRoute; children: ReactNode }) {
  // Closing a holder in the same commit as an in-place key change must report against the new key.
  const routeRef = useRef(route);
  useLayoutEffect(() => { routeRef.current = route; }, [route]);
  const keepPage = useCallback((holder: string, open: boolean) => keep(routeRef.current, holder, open), [keep]);
  return (
    <PausedRouteContext value={paused}>
      <KeepPageContext value={keepPage}>{children}</KeepPageContext>
    </PausedRouteContext>
  );
}

// A citation map, or a paper opened over a page, belongs to that page, which
// would otherwise unmount when a link leaves it. Activity disconnects the
// effects of a kept page (including shortcuts and focus traps) until its
// history entry is current.
export default function RoutePages({ custom, route, sameVisit = false, kept, keep, children }: Props) {
  const index = historyIndex();
  const [stack, remember] = useState<Stack>(() => ({ current: { route, index, slot: 0 }, pages: [] }));
  const inPlace = route !== stack.current.route && sameVisit && !stack.pages.some(page => page.route === route);
  const renamed = inPlace
    ? stack.pages.map(page => (page.route === stack.current.route ? { ...page, route, page: children } : page))
    : stack.pages;
  const pages = renamed.filter(page => kept.includes(page.route));
  const own = pages.find(page => page.route === route);
  // Both visits can be Search. Each page keeps its slot, and with it its own
  // identity and input focus, whatever happens to the others; an in-place
  // replace or same-page navigation reuses the visible slot instead of remounting.
  const currentSlotTaken = pages.some(page => page.route !== route && page.slot === stack.current.slot);
  const active = own?.slot ?? (currentSlotTaken ? Math.max(stack.current.slot, ...pages.map(page => page.slot)) + 1 : stack.current.slot);
  if (!own && kept.includes(route)) pages.push({ route, slot: active, page: children });
  if (
    pages.length !== stack.pages.length
    || pages.some((page, i) => page !== stack.pages[i])
    || stack.current.route !== route
    || stack.current.index !== index
    || stack.current.slot !== active
  ) {
    remember({ pages, current: { route, index, slot: active } });
  }
  return (
    <AnimatePresence mode="sync" initial={false} custom={custom}>
      {pages.filter(page => page.route !== route).map(({ route: hidden, slot, page }) => (
        <Activity mode="hidden" key={`${slot}:${page.key}`}>
          <PageScope route={hidden} paused keep={keep}>{page}</PageScope>
        </Activity>
      ))}
      <Activity mode="visible" key={`${active}:${children.key}`}>
        <PageScope route={route} paused={false} keep={keep}>{children}</PageScope>
      </Activity>
    </AnimatePresence>
  );
}
