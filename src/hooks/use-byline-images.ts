import { useEffect, useEffectEvent, useState } from 'react';
import type { Paper } from '../models/paper.ts';
import { authorPortraitsPrepared, warmAuthorPortraits } from '../services/author-portrait-service.ts';
import { isDesktop } from '../services/desktop.ts';
import { READER_INSTITUTIONS_SHOWN, institutionImagesPrepared, warmInstitutionImages } from '../services/institution-image-service.ts';
import { resolveWithin } from '../utils/async-timing.ts';

// Late images replace their placeholders after the text opens.
const IMAGE_DEADLINE_MS = 4000;
export const DESKTOP_READER_AUTHORS_SHOWN = 3;
const shown = { limit: READER_INSTITUTIONS_SHOWN };

// PaperAuthors skips unnamed entries. Portraits behind "All authors" can keep loading in the background.
function visibleAuthors(paper: Partial<Paper>) {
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
    decided = { opening, ready: institutionImagesPrepared(paper, shown) && authorPortraitsPrepared(visibleAuthors(paper)) };
    setGate(decided);
  }
  const waiting = known && decided?.ready === false;
  const prepare = useEffectEvent(() => Promise.allSettled([warmInstitutionImages(paper, shown), warmAuthorPortraits(visibleAuthors(paper))]));
  useEffect(() => {
    if (!waiting) return;
    let active = true;
    void resolveWithin(prepare(), IMAGE_DEADLINE_MS, undefined).then(() => { if (active) setGate({ opening, ready: true }); });
    return () => { active = false; };
  }, [waiting, opening]);
  return text === null || decided?.ready === true;
}
