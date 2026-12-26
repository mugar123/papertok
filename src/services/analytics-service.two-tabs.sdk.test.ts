import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type * as PostHogModule from 'posthog-js';
import { analyticsBrowser } from '../../tests/dom/analytics-browser.ts';
import * as tabA from './analytics-service.ts';

test('a tab where PostHog never loaded turns analytics off, and the tab where it did forgets its identity for good', async t => {
  const { inTab, storedAnywhere } = analyticsBrowser(t);
  const tabB: typeof tabA = await import(new URL('./analytics-service.ts?tab=b', import.meta.url).href);

  assert.equal(await tabA.trackProductEvent('paper_open', { surface: 'feed' }), true);
  const { posthog } = createRequire(import.meta.url)('posthog-js') as typeof PostHogModule;
  const firstId = posthog.get_distinct_id();
  assert.ok(storedAnywhere(firstId), 'tab A stored its browser identity');

  await tabA.markActivation({ now: 1000, track: async () => true });
  const returnTime = 1000 + 168 * 3_600_000;
  inTab('B');
  assert.equal(tabB.markWeekOneReturn({ now: returnTime }), true);
  inTab('A');
  assert.equal(tabA.markWeekOneReturn({ now: returnTime }), false);

  inTab('B');
  assert.equal(await tabB.setAnalyticsConsent(tabB.ANALYTICS_CONSENT.DENIED), true);
  assert.equal(storedAnywhere(firstId), false, 'tab B removed the stored identity');

  // Tab A's PrivacyProvider answers the storage event with the stored choice.
  inTab('A');
  // A loaded SDK is updated before `setAnalyticsConsent` resolves.
  assert.equal(await tabA.setAnalyticsConsent(tabA.readAnalyticsConsent()), true);
  assert.equal(posthog.is_capturing(), false);
  assert.notEqual(posthog.get_distinct_id(), firstId, 'tab A dropped the identity it held in memory');
  assert.equal(storedAnywhere(firstId), false);

  assert.equal(await tabA.setAnalyticsConsent(tabA.ANALYTICS_CONSENT.ENABLED), true);
  assert.equal(await tabA.trackProductEvent('paper_open', { surface: 'feed' }), true);
  assert.notEqual(posthog.get_distinct_id(), firstId, 'turning analytics on again starts a new browser identity');
  assert.equal(storedAnywhere(firstId), false, 'the old identity is not written back');
});
