import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type * as PostHogModule from 'posthog-js';
import { analyticsBrowser } from '../../tests/dom/analytics-browser.ts';
import { ANALYTICS_CONSENT, ANALYTICS_CONSENT_KEY, clearStoredIdentityWhileAnalyticsOff, setAnalyticsConsent, startAnalyticsClient } from './analytics-service.ts';

test('turning analytics off where PostHog never loaded removes the identity it stored, and the next start is a new browser', async t => {
  const { local, session, jar } = analyticsBrowser(t);
  const { PostHog } = createRequire(import.meta.url)('posthog-js') as typeof PostHogModule;
  const before = new PostHog();
  startAnalyticsClient(before, ANALYTICS_CONSENT.ENABLED);
  before.capture('paper_open', { surface: 'feed' });
  const firstId = before.get_distinct_id();

  const token = /^ph_(.+)_posthog$/.exec([...local.values.keys()].find(key => key.startsWith('ph_')) ?? '')?.[1];
  assert.ok(token, 'PostHog stored its state in local storage');
  const stored = () => [
    ...[...local.values.keys()].filter(key => key.includes(token)).map(key => `local:${key}`),
    ...[...session.values.keys()].filter(key => key.includes(token)).map(key => `session:${key}`),
    ...[...jar.cookies.values()].filter(({ name }) => name.includes(token)).map(({ name, domain }) => `cookie:${name}@${domain}`),
  ].sort();
  assert.deepEqual(stored(), [
    `cookie:ph_${token}_posthog@papertok.app`,
    `local:__ph_opt_in_out_${token}`,
    `local:ph_${token}_posthog`,
    `session:ph_${token}_posthog`,
    `session:ph_${token}_session_registered_properties`,
    `session:ph_${token}_window_id`,
  ]);
  assert.ok(jar.cookie.includes(firstId), 'the cookie carries the browser identity');

  // A new page: the module never loaded PostHog, and the reader turns analytics off.
  local.setItem('papertok_analytics_consent_changes', '1');
  local.setItem('papertok_theme', 'dark');
  assert.equal(await setAnalyticsConsent(ANALYTICS_CONSENT.DENIED), true);
  assert.deepEqual(stored(), []);
  // Only PostHog's state goes: the choice, its change count and the app's own keys stay.
  assert.equal(local.getItem(ANALYTICS_CONSENT_KEY), ANALYTICS_CONSENT.DENIED);
  assert.equal(local.getItem('papertok_analytics_consent_changes'), '2');
  assert.equal(local.getItem('papertok_theme'), 'dark');

  local.setItem(ANALYTICS_CONSENT_KEY, ANALYTICS_CONSENT.ENABLED);
  const after = new PostHog();
  startAnalyticsClient(after, ANALYTICS_CONSENT.ENABLED);
  assert.notEqual(after.get_distinct_id(), firstId);

  // Analytics was turned off under an earlier build that left the identity
  // behind; the next start removes it although no one turns analytics off again.
  assert.ok(stored().length > 0, 'the new start stored an identity again');
  // While analytics is on, the cleanup leaves the identity alone.
  const whileEnabled = stored();
  clearStoredIdentityWhileAnalyticsOff();
  assert.deepEqual(stored(), whileEnabled);
  local.setItem(ANALYTICS_CONSENT_KEY, ANALYTICS_CONSENT.DENIED);
  clearStoredIdentityWhileAnalyticsOff();
  assert.deepEqual(stored(), []);
});
