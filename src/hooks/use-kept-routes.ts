import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/** Reports that `holder` has a paper or a citation map open on the page of `route`, or has closed it. */
export type KeepRoute = (route: string, holder: string, open: boolean) => void;

export type RouteVisit = { key: string; pathname: string; search: string; pageKey: string; hasPaper?: boolean };

type Kept = { route: string; index: number; holders: string[] };

// Each one is a whole page, hidden but alive. Past these, Back mounts the page afresh.
const MAX_KEPT = 4;

const historyIndex = () => Number(window.history.state?.idx ?? 0);

/**
 * Whether `next` updates `prev` in place on the same mounted page instead of
 * starting a distinct visit or restoring an older history entry.
 */
export function isSamePageVisit(prev: RouteVisit, next: RouteVisit, navigationType: 'POP' | 'PUSH' | 'REPLACE'): boolean {
  if (prev.key === next.key || prev.pageKey !== next.pageKey) return false;
  if (navigationType === 'POP' || next.hasPaper) return false;
  if (navigationType === 'REPLACE') return true;
  if (prev.pathname !== next.pathname) return false;
  if (prev.search === next.search) return true;
  return next.pathname === '/search'
    && new URLSearchParams(prev.search).get('q') === new URLSearchParams(next.search).get('q');
}

/**
 * The visits whose page stays mounted while the reader is further on, so that
 * Back finds the paper or the map they had open there. Only visits behind the
 * current one count: going back past a page lets it go. An in-place update on
 * the same mounted page (`sameVisit`) moves the kept visit to the new key
 * instead of dropping or duplicating it.
 */
export function useKeptRoutes(route: string, sameVisit = false) {
  const [kept, setKept] = useState<Kept[]>([]);
  const [prev, setPrev] = useState<{ route: string; index: number }>(() => ({ route, index: historyIndex() }));
  const index = historyIndex();
  const inPlace = route !== prev.route && sameVisit && !kept.some(page => page.route === route);
  const reachable = kept.flatMap(page => {
    if (inPlace && page.route === prev.route) return [{ ...page, route, index }];
    if (page.route === route || page.index < index) return [page];
    return [];
  });
  const changed = reachable.length !== kept.length
    || reachable.some((page, i) => page !== kept[i]);
  if (changed) setKept(reachable);
  if (route !== prev.route || index !== prev.index) setPrev({ route, index });
  const current = useRef(route);
  useLayoutEffect(() => { current.current = route; }, [route]);
  const keep = useCallback<KeepRoute>((page, holder, open) => {
    // Hiding a page disconnects its effects, which is not closing what it shows.
    if (page !== current.current) return;
    setKept(pages => {
      const known = pages.find(entry => entry.route === page);
      const others = (known?.holders ?? []).filter(id => id !== holder);
      const holders = open ? [...others, holder] : others;
      const rest = pages.filter(entry => entry !== known);
      return holders.length ? [...rest, { route: page, index: historyIndex(), holders }].slice(-MAX_KEPT) : rest;
    });
  }, []);
  return { kept: reachable.map(page => page.route), keep };
}
