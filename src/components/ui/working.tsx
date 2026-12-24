import './working.css';

/** How long the wave takes to cross the three dots (working.css). */
const BEAT_MS = 1300;

/** Starts the wave on a beat every such label keeps, so two that show at once move as one. */
function onBeat(dots: HTMLElement | null) {
  if (dots) dots.style.setProperty('--beat', `${-(performance.now() % BEAT_MS)}ms`);
}

/**
 * Words for work under way, such as "Adding…": the three dots of their ellipsis light up in turn
 * for as long as it lasts. The words themselves stay still and in full ink; read aloud, or with
 * reduced motion, they are the label as written.
 */
export function Working({ children }: { children: string }) {
  if (!children.endsWith('…')) return children;
  return (
    // One box, so a button that lays its children out in a row keeps the dots on the words' baseline.
    <span className="working">
      {children.slice(0, -1)}
      <span className="visually-hidden">…</span>
      <span className="working-dots" aria-hidden="true" ref={onBeat}><i /><i /><i /></span>
    </span>
  );
}
