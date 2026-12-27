import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderFeed } from '../../tests/dom/render-feed.ts';

// The account's likes and saves are pending while their read is under way,
// and that always ends: the controls that wait on it then act again. The
// feed starts its first load at the same moment, which is how these tests
// see the end.

test('a read that fails ends the wait: the marks are no longer pending', async () => {
  // The test Firestore refuses every read.
  const view = await renderFeed();
  try {
    await view.corpus.requested();
    assert.equal(view.feed().savedMarksPending, false);
  } finally {
    await view.stop();
  }
});

test('a read that never answers ends the wait at the start budget', async () => {
  let reads = 0;
  const view = await renderFeed({ profile: () => { reads += 1; return new Promise(() => {}); } });
  try {
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(reads, 1, 'the read the wait is for has started');
    assert.equal(view.feed().savedMarksPending, true, 'a second in, the marks are still unknown');
    const started = Date.now();
    await view.corpus.requested(10_000);
    assert.equal(view.feed().savedMarksPending, false);
    assert.ok(Date.now() - started >= 3000, 'the wait ended at the budget, not before');
  } finally {
    await view.stop();
  }
});

test('a profile that cannot be applied ends the wait too', async () => {
  // A loaded profile with nothing in it: applying it throws.
  const view = await renderFeed({ profile: async () => ({ status: 'loaded', profile: null }) });
  try {
    await view.corpus.requested();
    assert.equal(view.feed().savedMarksPending, false);
  } finally {
    await view.stop();
  }
});
