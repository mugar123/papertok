import { useEffect, useState } from 'react';
import './agent-state-label.css';

/** As long as the fade (agent-state-label.css), and a frame more. */
const FADE_MS = 180;

/**
 * An agent's state as a mono stamp, `CHECKING` to `READY`. When the text
 * changes, the new word fades in over the old one as it fades out (160 ms, no
 * movement). Only opacity changes, so reduced motion keeps it. The word that
 * leaves is hidden from assistive technology; the page announces results in
 * its own live region.
 */
export function AgentStateLabel({ text, className = '' }: { text: string; className?: string }) {
  const [shown, setShown] = useState({ text, previous: null as string | null, changes: 0 });
  if (shown.text !== text) setShown({ text, previous: shown.text, changes: shown.changes + 1 });

  // Cleared on a clock rather than on animationend, which never fires where
  // animations do not run.
  useEffect(() => {
    if (shown.previous === null) return undefined;
    const timer = window.setTimeout(() => setShown(current => ({ ...current, previous: null })), FADE_MS);
    return () => window.clearTimeout(timer);
  }, [shown.previous, shown.changes]);

  return (
    <span className={`agent-state ${className}`.trim()}>
      {shown.previous !== null && <span key={`out-${shown.changes}`} className="agent-state-out" aria-hidden="true">{shown.previous}</span>}
      <span key={`in-${shown.changes}`} className={shown.changes > 0 ? 'agent-state-in' : undefined}>{shown.text}</span>
    </span>
  );
}
