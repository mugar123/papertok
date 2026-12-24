import { useLayoutEffect, useState, type AnimationEvent } from 'react';

/**
 * A row that has arrived drops its mark: the browser starts a node's animations
 * again when React moves it, as sorting the desktop authors list does. React
 * does not put the attribute back, since its value has not changed.
 */
function settleRow({ target, currentTarget }: AnimationEvent<HTMLElement>) {
  if (target !== currentTarget || currentTarget.getAnimations().some(animation => animation instanceof CSSAnimation)) return;
  currentTarget.removeAttribute('data-arriving');
}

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
    onAnimationEnd: settleRow,
    style: { ...style, '--arrival-step': step },
  };
}
