import { useEffect, useState, type RefObject } from 'react';
import type { Paper } from '../../models/paper.ts';
import { getPaperFigures, normalizeArxivFigureId, peekPaperFigures, type PaperFigure } from '../../services/paper-figure-service.ts';
import { connectionIsFrugal } from '../../utils/lazy-preload.ts';
import { createSessionCache } from '../../utils/session-cache.ts';

/** A figure whose picture is decoded. `ratio` is its width over its height. */
export interface CardFigure extends PaperFigure { ratio: number }

const FIGURE_LIMIT = 4;
// How long the decoded pictures of a paper wait for the others.
const SET_WAIT_MS = 1_500;
// A card has to stay on screen this long before it asks, so paging past a
// paper asks for nothing. The next paper asks later, and only for its turn.
const CARD_DELAY_MS = 240;
const NEXT_DELAY_MS = 600;

const NONE: CardFigure[] = [];
const decodedSets = createSessionCache<{ token: symbol; figures: CardFigure[] }>({ maxEntries: 128 });
const decoding = new Map<string, { token: symbol; promise: Promise<CardFigure[]> }>();
// Whether the last paper on screen got an answer. The next one waits for it,
// and asks for nothing in advance while the route fails.
let answered = Promise.resolve(true);

async function decodeFigure(figure: PaperFigure): Promise<CardFigure | null> {
  const image = new Image();
  image.src = figure.url;
  // A picture that refuses to decode can still have loaded.
  await image.decode().catch(() => {});
  const { naturalWidth, naturalHeight } = image;
  return naturalWidth && naturalHeight ? { ...figure, ratio: naturalWidth / naturalHeight } : null;
}

/** The pictures of a paper arrive together. One that fails stops holding the
 *  others, and one that stalls joins `decodedSets` when it comes. */
function decodeSet(id: string, listed: PaperFigure[]): Promise<CardFigure[]> {
  const known = decodedSets.get(id);
  if (known) return Promise.resolve(known.figures);
  const running = decoding.get(id);
  if (running) return running.promise;
  const token = Symbol(id);
  const owns = () => decoding.get(id)?.token === token || decodedSets.get(id)?.token === token;
  const promise = new Promise<CardFigure[]>(resolve => {
    const decoded: (CardFigure | null)[] = listed.map(() => null);
    let left = listed.length;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const publish = () => {
      clearTimeout(timer);
      timer = undefined;
      const set = decoded.filter(figure => figure !== null);
      if (owns()) {
        if (set.length) decodedSets.set(id, { token, figures: set });
        if (decoding.get(id)?.token === token) decoding.delete(id);
      }
      resolve(set);
    };
    listed.forEach((figure, index) => {
      void decodeFigure(figure).then(result => {
        decoded[index] = result;
        left -= 1;
        if (!left) publish();
        else if (result && owns()) timer ??= setTimeout(publish, SET_WAIT_MS);
      });
    });
  });
  decoding.set(id, { token, promise });
  return promise;
}

/**
 * A desktop card's figures, once their pictures can be painted, or null while
 * the paper may still have some. The paper after the one on screen is prepared
 * in advance. One mounted card must keep one paper; key it by paper to show
 * another.
 */
export function usePaperFigures(paper: Paper, card: RefObject<HTMLElement | null>, visible: boolean): CardFigure[] | null {
  const id = normalizeArxivFigureId(paper);
  const [set, setSet] = useState(() => (peekPaperFigures(paper)?.length === 0 ? NONE : null));
  const [next, setNext] = useState(false);
  // Only arXiv has them, and a paper's own page can learn later that it is there.
  const figures = id ? decodedSets.get(id)?.figures ?? set : NONE;
  const waiting = !figures;

  // The feed skips the contents of cards off screen, which hides them from an
  // observer. Their slots keep a box of their own.
  useEffect(() => {
    const slot = card.current?.closest('.feed-snap-item');
    const feed = slot?.closest('.feed-container');
    if (!waiting || !slot || !feed) return;
    const observer = new IntersectionObserver(entries => {
      setNext((entries.at(-1)?.intersectionRatio ?? 0) >= 0.5);
    }, { root: feed, rootMargin: '0px 0px 100%', threshold: 0.5 });
    observer.observe(slot);
    return () => observer.disconnect();
  }, [card, waiting]);

  useEffect(() => {
    if (!waiting || !(visible || next) || (!visible && connectionIsFrugal())) return;
    let active = true;
    const ask = async () => {
      if (!visible && !(await answered && active)) return;
      const request = getPaperFigures(paper);
      if (visible) answered = request.then(() => peekPaperFigures(paper) !== null);
      const listed = (await request).slice(0, FIGURE_LIMIT);
      if (!active) return;
      if (listed.length) setSet(await decodeSet(id, listed));
      // No answer is not a no: the paper may still have some.
      else if (peekPaperFigures(paper)) setSet(NONE);
    };
    // A paper opened on its own has nothing to page past.
    const inFeed = card.current?.closest('.feed-snap-item');
    const timer = setTimeout(() => { void ask(); }, !inFeed ? 0 : visible ? CARD_DELAY_MS : NEXT_DELAY_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [card, id, next, paper, visible, waiting]);

  return figures;
}
