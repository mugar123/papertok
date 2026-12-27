import { useEffect, useEffectEvent, useState } from 'react';
import type { Paper } from '../models/paper.ts';
import { authorPortraitsPrepared, warmAuthorPortraits } from '../services/author-portrait-service.ts';
import { isDesktop } from '../services/desktop.ts';
import { READER_INSTITUTIONS_SHOWN, institutionImagesPrepared, warmInstitutionImages } from '../services/institution-image-service.ts';

// Give the visible images a head start during opening, including time spent fetching the paper.
const IMAGE_DEADLINE_MS = 300;
export const DESKTOP_READER_AUTHORS_SHOWN = 3;
const shown = { limit: READER_INSTITUTIONS_SHOWN };

// Match PaperAuthors, which skips unnamed entries before collapsing the list.
export function visibleBylineAuthors(paper: Partial<Paper>) {
  if (!isDesktop() || !paper.authors || paper.authors.length <= DESKTOP_READER_AUTHORS_SHOWN) return paper;
  const authors: Paper['authors'] = [];
  for (const author of paper.authors) {
    if (typeof author === 'string' ? author : author.name) authors.push(author);
    if (authors.length === DESKTOP_READER_AUTHORS_SHOWN) break;
  }
  return { authors };
}

/**
 * Wait for the author photos and institution logos known at opening. An institution verified
 * later can gain its logo in place. `text` is undefined while loading and null when the paper
 * has none, which nothing holds back. `identified` is false while
 * the authors can still gain an identity, and with it a portrait. An opening with everything in
 * the caches is ready on the render that brings its text; once ready, an opening stays ready.
 */
export function useBylineImages(paper: Partial<Paper>, text: object | null | undefined, identified = true) {
  const opening = paper.id ?? '';
  const known = identified && Boolean(text);
  const [gate, setGate] = useState<{ opening: string; ready: boolean } | null>(null);
  let decided = gate?.opening === opening ? gate : null;
  if (known && !decided) {
    // Decided on this render, not the next: the reader tells a text it had at once from one it awaited.
    decided = { opening, ready: institutionImagesPrepared(paper, shown) && authorPortraitsPrepared(visibleBylineAuthors(paper)) };
    setGate(decided);
  }
  const ready = decided?.ready === true;
  // On Mac a failed text request can be retried in this opening. Its deadline keeps running.
  const pending = !ready && (text !== null || isDesktop());
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setGate({ opening, ready: true }), IMAGE_DEADLINE_MS);
    return () => clearTimeout(timer);
  }, [opening, pending]);

  const waiting = known && !ready;
  const prepare = useEffectEvent(() => Promise.allSettled([warmInstitutionImages(paper, shown), warmAuthorPortraits(visibleBylineAuthors(paper))]));
  useEffect(() => {
    if (!waiting) return;
    let active = true;
    void prepare().then(() => { if (active) setGate({ opening, ready: true }); });
    return () => { active = false; };
  }, [waiting, opening]);
  return text === null || (known && ready);
}
