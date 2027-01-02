import assert from 'node:assert/strict';
import test from 'node:test';
import { renderFeed, waitFor } from '../../tests/dom/render-feed.ts';
import { restorePropertiesAfterTest } from '../../tests/dom/restore-properties.ts';
import { act } from '@testing-library/react';
import type { Paper } from '../models/paper.ts';
import { createEmptyInteractionProfile, recordInteractionEvent } from '../utils/interaction-profile.ts';

test('Not interested hides the card shown under a different library ID and Undo returns it to its place', async t => {
  restorePropertiesAfterTest(t, globalThis, ['paperTokDesktop']);
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });

  // One synthetic paper arrived from two providers.
  const card: Paper = {
    id: 'doi:10.1234/paired', doi: '10.1234/paired', title: 'Two copies',
    abstract: 'Synthetic abstract.', authors: ['A. Author'], year: 2026,
    sources: { primary: 'crossref', enrichedBy: [] },
  };
  const first: Paper = { ...card, id: 'doi:10.1234/first', doi: '10.1234/first', title: 'First' };
  const stored = { id: 'openalex:W321', title: card.title, doi: card.doi };
  const profile = createEmptyInteractionProfile();
  recordInteractionEvent(profile, { kind: 'like', paperId: stored.id });
  const view = await renderFeed({
    cards: [first, card],
    profile: async () => ({ status: 'loaded', profile, reads: 1, rebuilt: false, truncated: false, drift: null }),
  });
  t.after(view.stop);
  await waitFor(() => assert.equal(view.feed().savedMarksPending, false));
  await waitFor(() => assert.deepEqual(view.feed().papers, [first, card]));
  const notes = view.feed().desktopNotes;
  assert.ok(notes);
  t.mock.method(notes, 'readLibrary', async () => ({
    fromCache: false, records: [{ id: stored.id, data: { liked: true, paper: stored } }],
  }));
  await act(() => view.feed().ensurePersonalLibrary());

  const { markNotInterested, undoNotInterested } = view.feed();
  await act(() => markNotInterested(card));
  assert.deepEqual(view.feed().papers, [first]);
  assert.deepEqual(view.feed().notInterestedIds, new Set([stored.id, card.id]));
  assert.deepEqual(view.feed().getInterestRunSignals().negativeIds, [stored.id]);

  await act(() => undoNotInterested(card, 1));
  assert.deepEqual(view.feed().papers, [first, card]);
  assert.equal(view.feed().notInterestedIds.size, 0);
  assert.deepEqual(view.feed().getInterestRunSignals().negativeIds, []);
});
