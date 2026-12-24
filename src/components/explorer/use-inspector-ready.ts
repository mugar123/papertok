import { useEffect, useEffectEvent, useState } from 'react';
import { useAfterPageArrival } from '../../hooks/use-page-arrival.ts';
import { warmProfileMarks, type MarkSubject } from './profile-mark-record.ts';

/** The size, in CSS pixels, of the logos beside the inspector's institutions. */
export const INSPECTOR_MARK_SIZE = 32;
// A large ORCID record took 2.3 to 3.5 s on 2026-12-24. Past this the panel
// opens with what it has, and the rest joins it (desktop-explorer.css, "Late facts").
const FACTS_WAIT_MS = 5_000;
// Logos are decoration: they fade in on their own when they miss the panel.
const MARKS_WAIT_MS = 1_500;

/** What the inspector still waits for: the entity, what is looked up from it, or nothing but its logos. */
export type InspectorStep = 'entity' | 'details' | 'settled';

/**
 * Whether the inspector can replace its skeleton. Its facts come from several
 * providers, and showing each as it answered grew the panel a card at a time
 * under the reader, so it opens once with all of them. The entity has no wait
 * of its own here: without it there is nothing to open, and its request already
 * ends by itself. `complete` skips the wait: a visit that already showed its
 * panel, or an entity with none to load.
 */
export function useInspectorReady({ loadKey, complete, step, marks }: {
  loadKey: string;
  complete: boolean;
  step: InspectorStep;
  marks: MarkSubject[];
}) {
  const afterPageArrival = useAfterPageArrival();
  const [shownFor, setShownFor] = useState<string | null>(null);
  // Not before its facts are settled: until then a returned visit shows what it
  // kept, which a new visit to the same address clears and loads again.
  if (complete && step === 'settled' && shownFor !== loadKey) setShownFor(loadKey);
  const ready = complete || shownFor === loadKey;
  const warmMarks = useEffectEvent(() => warmProfileMarks(marks, INSPECTOR_MARK_SIZE));

  useEffect(() => {
    if (ready || step === 'entity') return undefined;
    let isCurrent = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = step === 'settled';
    // The logos already known load alongside the other facts.
    if (step === 'details') void warmMarks();
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(resolve, settled ? MARKS_WAIT_MS : FACTS_WAIT_MS);
    });
    async function open() {
      await (settled ? Promise.race([warmMarks(), deadline]) : deadline);
      await afterPageArrival();
      if (isCurrent) setShownFor(loadKey);
    }
    void open();
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [ready, step, loadKey, afterPageArrival]);

  return ready;
}
