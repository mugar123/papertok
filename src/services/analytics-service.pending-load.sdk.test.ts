import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type * as PostHogModule from 'posthog-js';
import { analyticsBrowser } from '../../tests/dom/analytics-browser.ts';
import { ANALYTICS_CONSENT, setAnalyticsConsent, startAnalyticsClient, trackProductEvent } from './analytics-service.ts';

test('turning analytics off and on while PostHog is still loading does not bring back the earlier browser identity', async t => {
  const { storedAnywhere } = analyticsBrowser(t);
  // An earlier visit stored a browser identity.
  const { PostHog, posthog } = createRequire(import.meta.url)('posthog-js') as typeof PostHogModule;
  const earlier = new PostHog();
  startAnalyticsClient(earlier, ANALYTICS_CONSENT.ENABLED);
  earlier.capture('paper_open', { surface: 'feed' });
  const earlierId = earlier.get_distinct_id();
  assert.ok(storedAnywhere(earlierId), 'the earlier visit stored its browser identity');

  // This page's first event starts loading PostHog, and the reader turns
  // analytics off and on again before it has loaded.
  const sending = trackProductEvent('paper_open', { surface: 'feed' });
  // `__loaded` is the SDK's own flag, set when its `init` has run.
  assert.equal(posthog.__loaded, false, 'PostHog is still loading');
  assert.equal(await setAnalyticsConsent(ANALYTICS_CONSENT.DENIED), true);
  assert.equal(posthog.__loaded, false, 'PostHog is still loading when analytics is turned off');
  assert.equal(await setAnalyticsConsent(ANALYTICS_CONSENT.ENABLED), true);
  assert.equal(posthog.__loaded, false, 'PostHog is still loading when analytics is turned on again');

  assert.equal(await sending, true);
  assert.equal(posthog.__loaded, true);
  assert.notEqual(posthog.get_distinct_id(), earlierId, 'the load starts a new browser identity');
  assert.equal(storedAnywhere(earlierId), false, 'the earlier identity is not written back');
});
