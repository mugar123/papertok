import { useEffect, useState } from 'react';
import type { Paper } from '../models/paper.ts';
import { askReadingMinutes, knownReadingMinutes } from '../services/reading-time.ts';
import { readingMinutes, type FullText } from '../utils/full-text.ts';

/** The reader already has the published text. Cards and standalone summaries ask for it on demand. */
export function useReadingMinutes(paper: Paper, wanted: boolean, doc?: FullText | null) {
  const [time, setTime] = useState(() => ({ id: paper.id, minutes: knownReadingMinutes(paper) }));
  const minutes = time.id === paper.id ? time.minutes : undefined;
  useEffect(() => {
    if (!wanted || typeof minutes === 'number' || doc === null) return;
    let active = true;
    const request = doc ? Promise.resolve(readingMinutes(doc)) : askReadingMinutes(paper);
    void request.then(value => {
      if (active && typeof value === 'number') setTime({ id: paper.id, minutes: value });
    });
    return () => { active = false; };
  }, [wanted, paper, doc, minutes]);
  return minutes ?? undefined;
}
