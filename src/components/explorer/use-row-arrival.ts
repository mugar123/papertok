import { useLayoutEffect, useState } from 'react';

/**
 * The attributes of an Explorer list row that arrives when it mounts,
 * `arrivalStep` steps after the first row arriving with it, or stays still
 * with `null` (entity-explorer.css, "The rows arriving"). The step is read
 * once, when the row mounts, so a row that stays mounted does not arrive again.
 *
 * Mounting a page of rows can hold WebKit's next frame back for most of the
 * arrival, which then starts out of sight. The row waits at its first frame
 * (`data-arrival-held`) until it has been painted, as the Connections list's
 * rows do (related-papers-sheet.tsx).
 */
export function useRowArrival<Style extends object>(arrivalStep: number | null, style?: Style) {
  const [step] = useState(arrivalStep);
  const [held, setHeld] = useState(step !== null);
  useLayoutEffect(() => {
    if (!held) return undefined;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setHeld(false)); });
    return () => cancelAnimationFrame(frame);
  }, [held]);
  if (step === null) return { style };
  return {
    'data-arriving': '',
    'data-arrival-held': held ? '' : undefined,
    style: { ...style, '--arrival-step': step },
  };
}
