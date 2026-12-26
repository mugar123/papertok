import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type * as PostHogModule from 'posthog-js';
import { analyticsBrowser } from '../../tests/dom/analytics-browser.ts';
import * as tabA from './analytics-service.ts';

test('an error PostHog captures on its own after another tab turned analytics off and on unseen does not carry the old identity', async t => {
  const { local, inTab, storedAnywhere } = analyticsBrowser(t);
  const tabB: typeof tabA = await import(new URL('./analytics-service.ts?tab=b', import.meta.url).href);

  assert.equal(await tabA.trackProductEvent('paper_open', { surface: 'feed' }), true);
  const { posthog } = createRequire(import.meta.url)('posthog-js') as typeof PostHogModule;
  const firstId = posthog.get_distinct_id();
  const captured: { event: string; id: unknown }[] = [];
  posthog.on('eventCaptured', (event: { event: string; properties: Record<string, unknown> }) => {
    captured.push({ event: event.event, id: event.properties.distinct_id });
  });

  // Tab B turns analytics off and on again; tab A handles neither storage event.
  inTab('B');
  assert.equal(await tabB.setAnalyticsConsent(tabB.ANALYTICS_CONSENT.DENIED), true);
  assert.equal(await tabB.setAnalyticsConsent(tabB.ANALYTICS_CONSENT.ENABLED), true);
  assert.equal(storedAnywhere(firstId), false, 'tab B removed the stored identity');
  // What tab B's own loaded SDK writes when it opts in again.
  local.setItem('__ph_opt_in_out_phc_BNGdTudnBx4BoLJFLChGGbCzsBtNLagJJ5vgiVNha9yy', '1');

  inTab('A');
  // The path PostHog's exception autocapture takes for an uncaught error.
  posthog.captureException(new Error('boom'));
  await new Promise<void>(resolve => { queueMicrotask(resolve); });

  assert.deepEqual(captured.filter(({ id }) => id === firstId), [], 'nothing leaves under the old identity');
  assert.notEqual(posthog.get_distinct_id(), firstId, 'tab A dropped the identity it held in memory');
  assert.equal(storedAnywhere(firstId), false, 'the old identity is not written back');

  // The choice is applied once: the next error is sent, under the new identity.
  posthog.captureException(new Error('again'));
  assert.deepEqual(captured.map(({ event }) => event), ['$exception']);
  assert.notEqual(captured[0].id, firstId);
});
