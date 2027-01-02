import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { createElement, type PropsWithChildren } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { loadEmailNotifications } from '../../tests/dom/component-modules.ts';
import { stubWorker } from '../../tests/dom/worker-stub.ts';
import type { Paper } from '../models/paper.ts';
import type { FollowEntity } from '../utils/following.ts';

const reader = (uid: string) => ({ uid, email: `${uid}@example.org`, getIdToken: async () => uid });
const preferences = {
  email: 'alice@example.org', enabled: true, frequency: 'weekly', language: 'en', maxPapers: 5,
  lastSentAt: null, lastTestAt: null,
};
const receipt = { ok: true, providerId: null, paperCount: 1, followCount: 1, preferences };
const author: FollowEntity = { type: 'author', canonicalId: 'A1', displayName: 'Ada' };
const journal: FollowEntity = { type: 'journal', canonicalId: 'S23254222', displayName: 'American Economic Review' };

async function notifications(t: TestContext, confirmed = false) {
  const sdk = import.meta.resolve('firebase/firestore');
  const store = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const doc = () => ({}), onSnapshot = (_ref, _options, receive) => {
      if (${confirmed}) receive({ data: () => ({}), metadata: { fromCache: false } });
      return () => {};
    };
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: store, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const worker = stubWorker();
  t.after(worker.stop);
  const {
    auth, EmailNotificationsProvider, useEmailNotifications, AuthContext, LanguageContext,
    AnalyticsContext, FollowingContext, FollowingUpdatesContext, close,
  } = await loadEmailNotifications();
  t.after(close);
  const trackEvent = t.mock.fn();
  const markActivation = t.mock.fn();
  const settleEmailDigestOptIn = t.mock.fn(() => Promise.resolve());
  const inputs = { accountFollows: [author], journals: [] as FollowEntity[], items: [] as Partial<Paper>[], pending: false, contextUser: null as typeof auth.currentUser };
  function wrapper({ children }: PropsWithChildren) {
    const followedEntities = [...inputs.accountFollows, ...inputs.journals];
    return createElement(AuthContext, { value: { user: inputs.contextUser ?? auth.currentUser, emailDigestPending: inputs.pending, settleEmailDigestOptIn } },
      createElement(LanguageContext, { value: { language: 'en' } },
        createElement(AnalyticsContext, { value: { trackEvent, markActivation } },
          createElement(FollowingContext, { value: { followedEntities, accountFollows: inputs.accountFollows, confirmed } },
            createElement(FollowingUpdatesContext, { value: { items: inputs.items } },
              createElement(EmailNotificationsProvider, null, children))))));
  }
  auth.currentUser = reader('alice');
  worker.hold('/health/email').answer({ available: true });
  worker.hold('/notifications/preferences').answer({ preferences: { ...preferences, enabled: false } });
  const view = renderHook(useEmailNotifications, { wrapper });
  t.after(view.unmount);
  await waitFor(() => assert.equal(view.result.current.loading, false));
  async function sendTestDigest() {
    const requests = t.mock.method(globalThis, 'fetch');
    worker.hold('/notifications/preferences').answer({ preferences });
    worker.hold('/notifications/test').answer(receipt);
    await act(async () => { await view.result.current.sendTest(preferences); });
    const save = requests.mock.calls.find(({ arguments: [url] }) => String(url).endsWith('/notifications/preferences'));
    assert.ok(save);
    return JSON.parse(String(save.arguments[1]?.body)) as {
      follows: FollowEntity[]; previewItems: Array<{ id: string; matches: FollowEntity[] }>;
    };
  }
  return { ...view, worker, auth, trackEvent, markActivation, inputs, settleEmailDigestOptIn, sendTestDigest };
}

test('journal picks stay out of email previews and leave room for shared and legacy papers', async t => {
  const { inputs, rerender, sendTestDigest } = await notifications(t);
  const shared = { id: 'shared', _followedEntityMatches: [journal, author] };
  inputs.journals = [journal];
  inputs.items = [
    ...Array.from({ length: 20 }, (_, i) => ({ id: `journal-${i}`, _followedEntityMatches: [journal] })),
    shared, { id: 'legacy', _followedEntityMatches: ['project-3'] }, { id: 'unattributed' },
  ];
  rerender();
  const payload = await sendTestDigest();
  assert.deepEqual(payload.follows.map(follow => follow.canonicalId), ['A1']);
  assert.deepEqual(payload.previewItems.map(item => [item.id, item.matches.map(match => match.canonicalId)]), [
    ['shared', ['A1']], ['legacy', []], ['unattributed', []],
  ]);
  assert.deepEqual(shared._followedEntityMatches, [journal, author]);
});

test('a journal cannot keep an unfollowed author in a test email while Following refreshes', async t => {
  const { inputs, rerender, sendTestDigest } = await notifications(t);
  const ben: FollowEntity = { type: 'author', canonicalId: 'A2', displayName: 'Ben' };
  inputs.accountFollows = [author, ben];
  inputs.journals = [journal];
  inputs.items = [
    { id: 'ada', _followedEntityMatches: [journal, author] },
    { id: 'same-id', _followedEntityMatches: [journal, { type: 'project', canonicalId: 'A2', displayName: 'Project A2' }] },
    { id: 'both', _followedEntityMatches: [journal, author, { ...ben, displayName: 'B. Lee' }] },
    { id: 'legacy', _followedEntityMatches: [journal, author, 'project-3'] },
  ];
  rerender();
  // The journal keeps these same cards visible until a new response arrives.
  inputs.accountFollows = [ben];
  rerender();

  const payload = await sendTestDigest();
  assert.deepEqual(payload.follows.map(follow => follow.canonicalId), ['A2']);
  assert.deepEqual(payload.previewItems.map(item => [item.id, item.matches.map(match => match.canonicalId)]), [
    ['both', ['A2']], ['legacy', []],
  ]);
});

test('a guest opt-in waits for an account follow and a refresh still detects an unsubscribe elsewhere', async t => {
  const { result, worker, inputs, rerender, settleEmailDigestOptIn } = await notifications(t);
  const requests = t.mock.method(globalThis, 'fetch');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  inputs.pending = true;
  inputs.accountFollows = [];
  inputs.journals = [journal];
  inputs.items = [{ id: 'local', _followedEntityMatches: [journal] }];
  rerender();
  await act(async () => { t.mock.timers.tick(2000); });
  await assert.rejects(result.current.savePreferences(preferences), { code: 'EMAIL_FOLLOWS_REQUIRED' });
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(settleEmailDigestOptIn.mock.callCount(), 0);

  worker.hold('/notifications/preferences').answer({ preferences });
  inputs.accountFollows = [author];
  rerender();
  await act(async () => { t.mock.timers.tick(2000); });
  assert.equal(requests.mock.callCount(), 1);
  assert.equal(settleEmailDigestOptIn.mock.callCount(), 1);
  assert.equal(result.current.preferences.enabled, true);
  await act(async () => { t.mock.timers.tick(2000); });
  const sync = JSON.parse(String(requests.mock.calls[1].arguments[1]?.body)) as { sync: boolean; previewItems: unknown[] };
  assert.equal(sync.sync, true);
  assert.deepEqual(sync.previewItems, []);

  inputs.journals = [];
  rerender();
  await act(async () => { t.mock.timers.tick(2000); });
  assert.equal(requests.mock.callCount(), 2);

  worker.hold('/notifications/preferences').answer({ preferences: { ...preferences, enabled: false } });
  inputs.items = [];
  rerender();
  await act(async () => { t.mock.timers.tick(2000); });
  assert.equal(result.current.preferences.enabled, false);
});

for (const uid of ['bob', 'alice']) {
  test(`a test email cannot continue after Alice signs out and ${uid === 'alice' ? 'back in' : 'Bob signs in'} during the save`, async t => {
    const { result, worker, auth, trackEvent, markActivation } = await notifications(t);
    const save = worker.hold('/notifications/preferences');
    worker.hold('/notifications/test').answer(receipt);
    let sending!: ReturnType<typeof result.current.sendTest>;
    await act(async () => { sending = result.current.sendTest(); await save.requested(); });
    assert.equal(result.current.testing, true);
    auth.currentUser = null;
    auth.currentUser = reader(uid);
    const requests = t.mock.method(globalThis, 'fetch');
    await act(async () => {
      save.answer({ preferences });
      await Promise.allSettled([sending]);
    });
    const tests = requests.mock.calls.flatMap(({ arguments: [url, options] }) => (
      String(url).endsWith('/notifications/test') ? [new Headers(options?.headers).get('authorization')] : []
    ));
    assert.deepEqual(tests, []);
    assert.equal(trackEvent.mock.callCount(), 0);
    assert.equal(markActivation.mock.callCount(), 0);
    assert.equal(result.current.preferences.enabled, false);
    await assert.rejects(sending, { code: 'EMAIL_AUTH_REQUIRED' });
  });
}

for (const action of ['savePreferences', 'sendTest'] as const) {
  test(`late ${action} errors cannot interrupt the next reader's request`, async t => {
    const { result, worker, auth, rerender } = await notifications(t);
    const previous = worker.hold('/notifications/preferences');
    let first!: Promise<unknown>;
    await act(async () => { first = result.current[action](preferences); await previous.requested(); });
    const busy = action === 'savePreferences' ? 'saving' : 'testing';
    assert.equal(result.current[busy], true);

    const bob = { ...preferences, email: 'bob@example.org', enabled: false };
    worker.hold('/notifications/preferences').answer({ preferences: bob });
    auth.currentUser = reader('bob');
    rerender();
    await waitFor(() => assert.deepEqual(result.current.preferences, bob));
    const initiallyBusy = result.current[busy];
    const current = worker.hold('/notifications/preferences');
    let second!: Promise<unknown>;
    await act(async () => { second = result.current[action]({ ...bob, enabled: true }); await current.requested(); });
    await act(async () => {
      previous.refuse(503, 'EMAIL_UNAVAILABLE');
      await assert.rejects(first);
    });
    assert.equal(initiallyBusy, false);
    assert.equal(result.current[busy], true);
    assert.equal(result.current.error, null);

    const updated = { ...bob, enabled: true };
    worker.hold('/notifications/test').answer({ ...receipt, preferences: updated });
    await act(async () => { current.answer({ preferences: updated }); await second; });
    assert.deepEqual(result.current.preferences, updated);
    assert.equal(result.current[busy], false);
  });
}

test('a late test receipt cannot replace the next reader’s email settings', async t => {
  const { result, worker, auth, rerender } = await notifications(t);
  worker.hold('/notifications/preferences').answer({ preferences });
  const testEmail = worker.hold('/notifications/test');
  let sending!: ReturnType<typeof result.current.sendTest>;
  await act(async () => { sending = result.current.sendTest(); await testEmail.requested(); });
  const bob = { ...preferences, enabled: false, email: 'bob@example.org' };
  worker.hold('/notifications/preferences').answer({ preferences: bob });
  auth.currentUser = reader('bob');
  rerender();
  await waitFor(() => assert.deepEqual(result.current.preferences, bob));
  await act(async () => {
    testEmail.answer(receipt);
    await assert.rejects(sending, { code: 'EMAIL_AUTH_REQUIRED' });
  });
  assert.deepEqual(result.current.preferences, bob);
  assert.equal(result.current.error, null);
});

test('a late automatic digest shutoff cannot replace the next reader’s preferences', async t => {
  const { result, worker, inputs, rerender, auth } = await notifications(t, true);
  worker.hold('/notifications/preferences').answer({ preferences });
  await act(async () => { await result.current.savePreferences(preferences); });

  const shutoff = worker.hold('/notifications/preferences');
  inputs.accountFollows = [];
  rerender();
  await shutoff.requested();

  const bob = { ...preferences, email: 'bob@example.org' };
  worker.hold('/notifications/preferences').answer({ preferences: bob });
  auth.currentUser = reader('bob');
  inputs.accountFollows = [author];
  rerender();
  await waitFor(() => assert.deepEqual(result.current.preferences, bob));

  await act(async () => { shutoff.answer({ preferences: { ...preferences, enabled: false } }); });
  assert.deepEqual(result.current.preferences, bob);

  const off = { ...bob, enabled: false };
  worker.hold('/notifications/preferences').answer({ preferences: off });
  inputs.accountFollows = [];
  rerender();
  await waitFor(() => assert.deepEqual(result.current.preferences, off));
});

test('automatic email updates cannot use the next account’s token before React receives the account change', async t => {
  const { result, worker, inputs, rerender, auth } = await notifications(t, true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  worker.hold('/notifications/preferences').answer({ preferences });
  await act(async () => { await result.current.savePreferences(preferences); });

  const requests = t.mock.method(globalThis, 'fetch');
  inputs.contextUser = auth.currentUser;
  auth.currentUser = reader('bob');
  await act(async () => { t.mock.timers.tick(2000); });
  assert.equal(requests.mock.callCount(), 0);

  inputs.accountFollows = [];
  await act(async () => { rerender(); });
  assert.equal(requests.mock.callCount(), 0);
});
