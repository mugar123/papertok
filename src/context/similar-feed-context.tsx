import { DesktopOverlayTarget } from '../utils/desktop-navigation.ts';
import { useOverlayState } from '../hooks/use-overlay-history.ts';
import type { PropsWithChildren } from 'react';
import type { Paper } from '../models/paper.ts';
import type { ReaderMenu } from '../components/feed/paper-menu.tsx';

import { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import SimilarFeedLayer from '../components/feed/similar-feed-layer.tsx';
import { SimilarFeedContext, SimilarFeedStateContext } from './contexts.ts';
import { PageScope } from '../components/layout/route-pages.tsx';
import type { KeepRoute } from '../hooks/use-kept-routes.ts';
import { DesktopNavigationContext } from './desktop-navigation-context.ts';

type SimilarVisit = { anchor: Paper; origin: HTMLElement; route: string };
const similarTarget = new DesktopOverlayTarget<SimilarVisit>();

export interface SimilarFeedContextValue {
  /** Opens the Similar feed for `paper`, grown from `origin` (the pill pressed). */
  openSimilar: (paper: Paper, origin: HTMLElement) => void;
}

/**
 * The Similar feed on screen, for the Mac toolbar, which shows it as a tab of
 * its own with Return to feed (navbar.tsx). `status` is the layer's counter
 * or its wait; `closing` is true from the moment it starts folding back.
 */
export interface SimilarFeedStateValue {
  similar: { anchor: Paper; status: string; closing: boolean } | null;
  /** Folds the feed back into its card, as its X, Escape and Back do. */
  closeSimilar: () => void;
}

/**
 * One Similar layer for the whole app, so every card's pill opens the same one
 * — For You, Following, a paper page, the explorer's overlay. A pill pressed
 * inside the layer re-anchors it on that paper instead of stacking a second
 * layer, and the layer keeps the pill it first grew from: closing always
 * folds back into the card the reader left.
 */
export function SimilarFeedProvider({ children, kept, keep, onOpenPdf, onSaveToList }: PropsWithChildren<{
  kept: string[];
  keep: KeepRoute;
  onOpenPdf?: (paper: Paper, menu: ReaderMenu) => void;
  onSaveToList?: (paper: Paper) => void;
}>) {
  const [layer, setLayer, reopen] = useOverlayState(similarTarget);
  const { key: route } = useLocation();
  // Similar lives outside Routes. Keep its exact card and graph with its
  // page, even if a different page opens its own recommendations.
  const [held, retain] = useState<SimilarVisit>();
  if (held && !kept.includes(held.route)) {
    retain(undefined);
    // Replacing the reader from another page also retires its feed.
    if (held === layer && held.route !== route) setLayer(null);
  } else if (layer && kept.includes(layer.route) && layer !== held) {
    retain(layer);
  }
  const paused = held && held.route !== route ? held : undefined;
  const visible = held && held.route === route ? held : layer === paused ? null : layer;
  const desktop = useContext(DesktopNavigationContext);
  const [status, setStatus] = useState('');
  const [closing, setClosing] = useState(false);
  const closeRef = useRef<(() => void) | null>(null);
  const openSimilar = useCallback((anchor: Paper, origin: HTMLElement) => {
    desktop?.confirmCard();
    setStatus('');
    setClosing(false);
    setLayer(current => (current?.route === route ? { ...current, anchor } : { anchor, origin, route }));
  }, [desktop, setLayer, route]);
  const closed = useCallback((visit: SimilarVisit) => {
    setLayer(current => current === visit ? null : current);
  }, [setLayer]);
  const startClosing = useCallback(() => setClosing(true), []);
  const registerClose = useCallback((close: (() => void) | null) => { closeRef.current = close; }, []);
  const closeSimilar = useCallback(() => closeRef.current?.(), []);
  const value = useMemo(() => ({ openSimilar }), [openSimilar]);
  const state = useMemo(
    () => ({ similar: visible ? { anchor: visible.anchor, status, closing } : null, closeSimilar }),
    [visible, status, closing, closeSimilar],
  );
  return (
    <SimilarFeedContext.Provider value={value}>
      <SimilarFeedStateContext.Provider value={state}>
        {children}
        {[paused, visible].map(visit => visit && (
          <PageScope key={visit.route} route={visit.route} paused={visit === paused} keep={keep}>
            <SimilarFeedLayer
              anchor={visit.anchor}
              origin={visit.origin}
              retained={visit === held}
              onRestore={() => { setClosing(false); setLayer(visit); }}
              onReopen={reopen}
              onClosed={() => closed(visit)}
              onClosing={startClosing}
              onStatus={visit === paused ? undefined : setStatus}
              registerClose={visit === paused ? undefined : registerClose}
              onOpenPdf={onOpenPdf}
              onSaveToList={onSaveToList}
            />
          </PageScope>
        ))}
      </SimilarFeedStateContext.Provider>
    </SimilarFeedContext.Provider>
  );
}
