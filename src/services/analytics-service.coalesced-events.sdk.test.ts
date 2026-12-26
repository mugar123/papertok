import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type * as PostHogModule from 'posthog-js';
import { analyticsBrowser } from '../../tests/dom/analytics-browser.ts';
import * as tabA from './analytics-service.ts';

test('tab B turns analytics off and on before tab A handles either storage event, and tab A does not bring back its identity', async t => {
  const { inTab, storedAnywhere } = analyticsBrowser(t);
  const tabB: typeof tabA = await import(new URL('./analytics-service.ts?tab=b', import.meta.url).href);

  assert.equal(await tabA.trackProductEvent('paper_open', { surface: 'feed' }), true);
  const { posthog } = createRequire(import.meta.url)('posthog-js') as typeof PostHogModule;
  const firstId = posthog.get_distinct_id();
  assert.ok(storedAnywhere(firstId), 'tab A stored its browser identity');

  inTab('B');
  assert.equal(await tabB.setAnalyticsConsent(tabB.ANALYTICS_CONSENT.DENIED), true);
  assert.equal(await tabB.setAnalyticsConsent(tabB.ANALYTICS_CONSENT.ENABLED), true);
  assert.equal(storedAnywhere(firstId), false, 'tab B removed the stored identity');

  // Tab A's PrivacyProvider answers both storage events with the choice stored
  // now, which is 'enabled' again.
  inTab('A');
  assert.equal(await tabA.setAnalyticsConsent(tabA.readAnalyticsConsent()), true);
  assert.equal(await tabA.setAnalyticsConsent(tabA.readAnalyticsConsent()), true);
  assert.equal(await tabA.trackProductEvent('paper_open', { surface: 'feed' }), true);
  assert.notEqual(posthog.get_distinct_id(), firstId, 'tab A starts a new browser identity');
  assert.equal(storedAnywhere(firstId), false, 'the old identity is not written back');
});
