import './dom-environment.ts';
import { createElement, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { render } from '@testing-library/react';
import { createSessionCache } from '../../src/utils/session-cache.ts';
import type { loadEntityExplorer } from './component-modules.ts';

type ExplorerApp = Awaited<ReturnType<typeof loadEntityExplorer>>;
type ExplorerOwner = { user: { uid: string }; orcid: { id: string; host: string } };

export function explorerTree({ contexts, CustomFeedsContext }: ExplorerApp, child: ReactNode, owner?: ExplorerOwner) {
  const values = {
    AuthContext: owner ?? { user: null },
    AnalyticsContext: { trackEvent() {}, consent: 'denied' },
    LanguageContext: { language: 'en', locale: 'en-US' },
    FollowingContext: { isFollowing: () => false, isFollowPending: () => false },
    FeedContext: { likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(), interactionIdFor: (paper: { id: string }) => paper.id },
    SimilarFeedContext: { openSimilar() {} },
  };
  let tree: ReactNode = createElement(CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready' } },
    createElement(BrowserRouter, null, child));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  return tree;
}

export function renderExplorer(app: ExplorerApp, { publicMode = true, owner }: { publicMode?: boolean; owner?: ExplorerOwner } = {}) {
  const route = createElement(Route, {
    path: publicMode ? '/public/entity/:type/:id' : '/explorer/:type/:id',
    element: createElement(app.Explorer, { visits: createSessionCache(), publicMode }),
  });
  return render(explorerTree(app, createElement(Routes, null, route), owner));
}
