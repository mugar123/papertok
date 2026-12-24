import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { loadPaperCard } from '../../../tests/dom/component-modules.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';

test('a card puts its authors\' names in the document when they are first unfolded, and keeps them', async t => {
  const { PaperCard, AuthContext, FollowingContext, AnalyticsContext, SimilarFeedContext, LanguageProvider, close } = await loadPaperCard();
  const worker = stubWorker();
  t.after(async () => { cleanup(); worker.stop(); await close(); });
  const paper = paperLegacyAdapter({
    id: '2407.21783',
    title: 'A paper written by three hundred people',
    authors: Array.from({ length: 300 }, (_, index) => ({ name: `Author ${index + 1}` })),
  });
  render(createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: null, institution: null } },
      createElement(FollowingContext.Provider, { value: { followedByType: {}, isFollowing: () => false, isFollowPending: () => false, loading: false } },
        createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
          createElement(LanguageProvider, null,
            createElement(SimilarFeedContext.Provider, { value: { openSimilar: () => {} } },
              createElement(PaperCard, { paper, analyticsSurface: 'search' }))))))));
  const names = () => document.querySelectorAll('.pc-authors-list li').length;
  const toggle = document.querySelector<HTMLButtonElement>('[aria-controls][aria-label="+297 authors, show all 300 authors"]')!;
  assert.ok(toggle, 'the card offers every author');
  assert.equal(names(), 0, 'folded, none of the 300 names is in the document');
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(names(), 300);
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(names(), 300, 'folded again, they wait for the next unfolding');
});
