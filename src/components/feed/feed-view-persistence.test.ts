import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from '@testing-library/react';
import { renderFeed, waitFor } from '../../../tests/dom/render-feed.ts';
import { createFeedResumeMemory, FEED_RESUME_STORAGE_PREFIX, forYouScrollKey } from '../../utils/feed-resume-memory.ts';
import { readFeedSnapshot } from '../../context/feed-snapshot.ts';
import { readSeenPaperIds, saveSeenPaperIds } from '../../utils/user-scoped-storage.ts';
import type { Paper } from '../../models/paper.ts';

const paper = (id: string): Paper => ({
  id, title: `Synthetic ${id} paper`, abstract: 'Synthetic abstract.', authors: ['Test author'],
  sources: { primary: 'openalex', enrichedBy: [] }, publicationType: 'article',
});

test('a feed card persists its view while mounted without marking the queued paper viewed', async t => {
  const observations = new Map<Element, () => void>();
  const original = globalThis.IntersectionObserver;
  class Observer implements IntersectionObserver {
    root = null;
    rootMargin = '0px';
    scrollMargin = '0px';
    thresholds = [0, 0.15, 0.5];
    readonly targets = new Set<Element>();
    private callback: IntersectionObserverCallback;
    constructor(callback: IntersectionObserverCallback) { this.callback = callback; }
    observe(target: Element) {
      this.targets.add(target);
      if (!target.matches('.pc')) return;
      observations.set(target, () => this.callback([{
        target, isIntersecting: true, intersectionRatio: 1, time: performance.now(),
        boundingClientRect: target.getBoundingClientRect(),
        intersectionRect: target.getBoundingClientRect(), rootBounds: null,
      }], this));
    }
    unobserve(target: Element) { this.targets.delete(target); observations.delete(target); }
    disconnect() { for (const target of this.targets) observations.delete(target); this.targets.clear(); }
    takeRecords() { return []; }
  }
  globalThis.IntersectionObserver = Observer;
  t.after(() => { globalThis.IntersectionObserver = original; });
  const view = await renderFeed({ container: true, cards: [paper('visible'), paper('queued')] });
  t.after(async () => {
    await view.stop();
    localStorage.clear();
    sessionStorage.clear();
  });
  await waitFor(() => assert.ok([...observations.keys()].some(target => target.textContent?.includes('Synthetic visible paper'))));
  assert.deepEqual([...readSeenPaperIds('reader-1')], []);
  await act(async () => {
    for (const [target, enter] of observations) {
      if (target.textContent?.includes('Synthetic visible paper')) enter();
    }
    await Promise.resolve();
  });
  await waitFor(() => assert.deepEqual([...readSeenPaperIds('reader-1')], ['visible']));
  assert.ok(document.body.textContent?.includes('Synthetic visible paper'), 'persistence does not unmount the card');
  assert.deepEqual(view.feed().papers.map(entry => entry.id), ['visible', 'queued']);
});


test('the initial card has a session resume place before the first scroll', async t => {
  const view = await renderFeed({ container: true, cards: [paper('first'), paper('next')] });
  t.after(async () => {
    await view.stop();
    localStorage.clear();
    sessionStorage.clear();
  });
  await waitFor(() => assert.ok(document.body.textContent?.includes('Synthetic first paper')));
  assert.deepEqual(JSON.parse(sessionStorage.getItem(`${FEED_RESUME_STORAGE_PREFIX}${forYouScrollKey('reader-1')}`) || 'null'), {
    index: 0, paperId: 'first',
  });
  saveSeenPaperIds('reader-1', ['first']);
  const restored = readFeedSnapshot('reader-1', 'cs.AI', {
    storage: localStorage,
    resumeMemory: createFeedResumeMemory({ storage: sessionStorage }),
  });
  assert.deepEqual(restored?.papers.map(entry => entry.id), ['first', 'next'], 'a same-session reload keeps the current card even once viewed');
});
