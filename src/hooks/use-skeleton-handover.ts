import { useEffect, useState } from 'react';

/**
 * The last part has arrived by then (citation-index.css, "The papers arriving"; desktop-explorer.css,
 * "The page arriving"), even after a slow first frame.
 */
const HANDOVER_MS = 1000;
/** Rows past these are below the fold or under the skeleton's last step. */
const ROWS = 16;

/**
 * The moment a skeleton gives way to the papers it stood for: `null` while it
 * waits and once it is over, and in between each row's place in the cascade.
 * The places are read once, so a page landing meanwhile moves no row's turn.
 * With no rows to place, as in an Explorer page, it only says that moment is on.
 *
 * Papers nobody waited for have no handover. Neither has a `visit` that changed
 * (a filter, a view, another centre) or one that is `instant`.
 */
export function useSkeletonHandover(visit: unknown, waiting: boolean, instant: boolean, rows: () => readonly string[]) {
  const [state, setState] = useState<{ visit: unknown; waiting: boolean; places: ReadonlyMap<string, number> | null }>(
    { visit, waiting, places: null },
  );
  if (state.visit !== visit || state.waiting !== waiting || (state.places && instant)) {
    const answered = state.visit === visit && state.waiting && !waiting && !instant;
    setState({ visit, waiting, places: answered ? new Map(rows().slice(0, ROWS).map((key, index) => [key, index])) : null });
  }
  const { places } = state;
  useEffect(() => {
    if (!places) return undefined;
    const timer = setTimeout(() => setState(current => (current.places === places ? { ...current, places: null } : current)), HANDOVER_MS);
    return () => clearTimeout(timer);
  }, [places]);
  return places;
}
