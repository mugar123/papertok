import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { loadPaperCard } from '../../../tests/dom/component-modules.ts';
import { restorePropertiesAfterTest } from '../../../tests/dom/restore-properties.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';

test('a card puts its authors\' names in the document when they are first unfolded, and keeps them', async t => {
  const { PaperCard, AuthContext, FollowingContext, AnalyticsContext, SimilarFeedContext, LanguageProvider, close } = await loadPaperCard();
  const worker = stubWorker();
  restorePropertiesAfterTest(t, window, ['innerWidth']);
  window.innerWidth = 768;
  const onLike = t.mock.fn();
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
              createElement(PaperCard, { paper, analyticsSurface: 'search', onLike }))))))));
  const names = () => document.querySelectorAll('.pc-authors-list li').length;
  const toggle = document.querySelector<HTMLButtonElement>('[aria-controls][aria-label="+297 authors, show all 300 authors"]')!;
  assert.ok(toggle, 'the card offers every author');
  assert.equal(names(), 0, 'folded, none of the 300 names is in the document');
  const row = toggle.closest('.pc-authors')!;
  await act(async () => { await new Promise(requestAnimationFrame); });
  fireEvent.click(row);
  fireEvent.click(row);
  assert.ok(!document.querySelector('[role="dialog"]'), 'the inline layout has no author sheet');
  assert.equal(onLike.mock.callCount(), 0, 'tapping the author row twice does not like the paper');
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(names(), 300);
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(names(), 300, 'folded again, they wait for the next unfolding');
});
