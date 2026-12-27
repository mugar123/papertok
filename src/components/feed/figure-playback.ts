import { useEffect, useEffectEvent, useSyncExternalStore, type RefObject } from 'react';

const PAUSED_KEY = 'papertok_figures_paused';
/** How long each figure stays before the next one. */
const FIGURE_MS = 5_000;

// Read once: every mounted card asks on each of its renders.
let paused: boolean | undefined;
const listeners = new Set<() => void>();

function readPaused() {
  if (paused === undefined) {
    try { paused = localStorage.getItem(PAUSED_KEY) === '1'; } catch { paused = false; }
  }
  return paused;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Whether the reader stopped the figures on this device. It holds for every card. */
export function useFiguresPaused() {
  return useSyncExternalStore(subscribe, readPaused);
}

export function pauseFigures(next: boolean) {
  paused = next;
  try {
    localStorage.setItem(PAUSED_KEY, next ? '1' : '0');
  } catch {
    // No storage: the choice lasts until the window closes.
  }
  listeners.forEach(listener => listener());
}

/** False while the feed is moving, or a reader, a dialog or a menu covers the figure. */
function inSight(view: HTMLElement) {
  if (document.hidden || view.closest('.feed-container--scrolling')) return false;
  const box = view.getBoundingClientRect();
  const front = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return front !== null && view.contains(front);
}

/** Calls `advance` at the end of each figure's turn while `running`. A figure
 *  out of sight at that moment keeps its place for another turn. */
export function useFigureTurns(running: boolean, view: RefObject<HTMLElement | null>, advance: () => void) {
  const next = useEffectEvent(advance);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      if (view.current && inSight(view.current)) next();
    }, FIGURE_MS);
    return () => clearInterval(timer);
  }, [running, view]);
}
