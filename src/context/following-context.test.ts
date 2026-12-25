import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { createElement, type ComponentType, type Context, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { startAppModules } from '../../tests/dom/app-modules.ts';
import { clearUserScopedStorage } from '../utils/user-scoped-storage.ts';
import type { FollowEntity, FollowInput } from '../utils/following.ts';

const journal = { type: 'journal', canonicalId: 'S123', displayName: 'Botany' } as const;
const author = { type: 'author', canonicalId: 'A567', displayName: 'Ada' } as const;
const profile = 'papertok_journalFollows:uid%2Fa';

test('FollowingProvider keeps desktop journals separate from account follows', async t => {
  // Drive the real provider with Firestore snapshots, including retired records.
  const sdk = import.meta.resolve('firebase/firestore');
  const stub = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const writes = [], collection = () => ({}), doc = (...path) => path.at(-1);
    export const setDoc = async id => { writes.push(['set', id]); };
    export const deleteDoc = async id => { writes.push(['delete', id]); };
    let receive;
    export const onSnapshot = (_, options, next) => {
      receive = next;
      return () => { receive = undefined; };
    };
    export const publish = rows => {
      const docs = rows.map(row => ({ id: 'legacy_' + row.canonicalId, data: () => row }));
      receive({ metadata: { fromCache: false }, docs, size: docs.length, docChanges: () => [{}] });
    };
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: stub, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const remote: { writes: string[][]; publish: (rows: FollowEntity[]) => void } = await import(stub);
  const app = await startAppModules();
  t.after(app.close);
  const { AuthContext, AnalyticsContext } = await app.load<{
    AuthContext: Context<{ user: { uid: string } | null; followedAuthors: string[] }>;
    AnalyticsContext: Context<{ trackEvent: () => void; markActivation: () => void }>;
  }>('/src/context/contexts');
  // Like tests/dom/component-modules.ts, load the renderer through Vite.
  // Its DOM-only timer types differ from those in the Node test process.
  const { FollowingProvider, useFollowing } = await app.load<{
    FollowingProvider: ComponentType<PropsWithChildren>;
    useFollowing: () => {
      followedEntities: FollowEntity[];
      accountFollows: FollowEntity[];
      followedByType: Record<string, FollowEntity[]>;
      confirmed: boolean;
      error: unknown;
      isFollowPending: (follow: FollowInput) => boolean;
      isFollowing: (follow: FollowInput) => boolean;
      toggleFollow: (follow: FollowInput) => Promise<boolean>;
    };
  }>('/src/context/following-context');
  const { forgetDesktopJournalFollows } = await app.load<typeof import('./desktop-journal-follows.ts')>('/src/context/desktop-journal-follows');
  const events: string[] = [];
  const analytics = { trackEvent: () => events.push('track'), markActivation: () => events.push('activate') };
  function mount(uid: string | null = 'uid/a') {
    const account = { user: uid ? { uid } : null, followedAuthors: [] };
    return renderHook(useFollowing, {
      wrapper: ({ children }: PropsWithChildren) => createElement(AuthContext.Provider, { value: account },
        createElement(AnalyticsContext.Provider, { value: analytics }, createElement(FollowingProvider, {}, children))),
    });
  }
  t.beforeEach(() => {
    Object.assign(globalThis, { paperTokDesktop: {} });
    remote.writes.length = events.length = 0;
  });
  t.afterEach(() => {
    cleanup();
    localStorage.clear();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });

  await t.test('legacy journal documents neither opt the reader in nor get deleted on desktop', async () => {
    const { result } = mount();
    assert.equal(result.current.isFollowPending(author), true);
    assert.equal(result.current.isFollowPending(journal), false);
    act(() => remote.publish([author, journal]));
    assert.equal(result.current.isFollowing(journal), false);
    assert.equal(result.current.isFollowing(author), true);
    const account = result.current.accountFollows;
    assert.deepEqual(account.map(item => item.canonicalId), ['A567']);
    await act(async () => { assert.equal(await result.current.toggleFollow(journal), true); });
    assert.equal(result.current.accountFollows, account);
    assert.equal(result.current.isFollowing({ ...journal, displayName: 'New title' }), true);
    assert.equal(result.current.isFollowing({ ...journal, canonicalId: 'S456' }), false);
    act(() => remote.publish([journal]));
    assert.equal(result.current.confirmed, true);
    assert.equal(result.current.isFollowing(author), false);
    assert.deepEqual(result.current.accountFollows, []);
    assert.equal(result.current.followedByType.journal[0].canonicalId, 'S123');
    await act(async () => { assert.equal(await result.current.toggleFollow(journal), false); });
    assert.equal(localStorage.getItem(profile), null);
    assert.deepEqual(remote.writes, []);
    assert.deepEqual(events, []);
    await act(async () => { await result.current.toggleFollow(author); });
    assert.deepEqual(remote.writes, [['set', 'author_A567']]);
    assert.deepEqual(events, ['track', 'activate']);
  });

  await t.test('journal choices survive sign-out, stay scoped to the encoded uid and exceed a single corpus request', async () => {
    const first = mount();
    await act(async () => {
      for (let i = 0; i < 12; i++) {
        await first.result.current.toggleFollow({ ...journal, canonicalId: 'S' + (100 + i) });
      }
    });
    assert.equal(first.result.current.followedByType.journal.length, 12);
    first.unmount();
    clearUserScopedStorage('uid/a', localStorage);
    const guest = mount(null);
    assert.deepEqual(guest.result.current.followedEntities, []);
    assert.equal(await guest.result.current.toggleFollow(journal), false);
    guest.unmount();
    const other = mount('uid%2Fa');
    assert.deepEqual(other.result.current.followedEntities, []);
    await act(async () => { await other.result.current.toggleFollow(journal); });
    other.unmount();
    const back = mount();
    assert.equal(back.result.current.followedByType.journal.length, 12);
    await act(async () => { await forgetDesktopJournalFollows('uid/a'); });
    assert.deepEqual(back.result.current.followedEntities, []);
    back.unmount();
    assert.equal(mount('uid%2Fa').result.current.isFollowing(journal), true);
    assert.deepEqual(remote.writes, []);
  });

  function journalLockQueue(t: TestContext, tail = Promise.resolve()) {
    const acquired: string[] = [];
    const before = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
      request(key: string, commit: () => boolean | void) {
        acquired.push(key);
        const turn = tail.then(commit);
        tail = turn.then(() => {});
        return turn;
      },
    } });
    t.after(() => {
      if (before) Object.defineProperty(navigator, 'locks', before);
      else Reflect.deleteProperty(navigator, 'locks');
    });
    return acquired;
  }

  await t.test('two windows commit within the same account lock without overwriting each other', async t => {
    const acquired = journalLockQueue(t);
    const first = mount();
    const second = mount();
    await act(async () => {
      const a = first.result.current.toggleFollow(journal);
      const b = second.result.current.toggleFollow({ ...journal, canonicalId: 'S934', displayName: 'Physics' });
      assert.equal(localStorage.getItem(profile), null, 'no eager write before the lock');
      await Promise.all([a, b]);
    });
    assert.deepEqual(acquired, [profile, profile]);
    assert.deepEqual(JSON.parse(localStorage.getItem(profile)!), { S123: 'Botany', S934: 'Physics' });
    for (const window of [first, second]) assert.equal(window.result.current.followedByType.journal.length, 2);
  });

  await t.test('account deletion waits behind an earlier journal follow and clears it before sign-out', async t => {
    const { deleteConfirmedAccount } = await app.load<typeof import('../components/settings/delete-confirmed-account.ts')>(
      '/src/components/settings/delete-confirmed-account');
    let release = () => {};
    const acquired = journalLockQueue(t, new Promise<void>(resolve => { release = resolve; }));
    const other = 'papertok_journalFollows:uid%252Fa';
    const saved = JSON.stringify({ S321: 'Biology' });
    localStorage.setItem(other, saved);
    const { result } = mount();
    let signedOut = false;
    await act(async () => {
      const follow = result.current.toggleFollow(journal);
      const deletion = deleteConfirmedAccount({
        reauthenticate: async () => 'uid/a',
        onSignedIn: () => {},
        deleteAccount: async () => {},
        deleteAgentFiles: async () => {},
        onDeleted: () => { signedOut = true; },
      });
      // Let the confirmed deletion run while another window still holds the lock.
      await new Promise<void>(resolve => setImmediate(resolve));
      const earlySignOut = signedOut;
      release();
      assert.equal(await follow, true);
      await deletion;
      assert.equal(localStorage.getItem(profile), null, 'the queued follow must not restore a deleted profile');
      assert.equal(earlySignOut, false);
    });
    assert.equal(signedOut, true);
    assert.deepEqual(acquired, [profile, profile]);
    assert.deepEqual(result.current.followedEntities, []);
    assert.equal(localStorage.getItem(other), saved);
    assert.deepEqual(remote.writes, []);
  });

  await t.test('a press respects other windows even before their storage event arrives', async () => {
    const { result } = mount();
    assert.equal(await result.current.toggleFollow({ ...journal, canonicalId: 'Botany' }), false);
    assert.equal(localStorage.getItem(profile), null);
    localStorage.setItem(profile, JSON.stringify({ S321: 'Biology' }));
    await act(async () => { await result.current.toggleFollow(journal); });
    assert.deepEqual(result.current.followedEntities.map(item => item.canonicalId), ['S321', 'S123']);
    localStorage.setItem(profile, JSON.stringify({ S123: 'Botany', A5: 'Author', S9: 1, S10: ' ' }));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: profile })); });
    assert.deepEqual(result.current.followedEntities.map(item => item.canonicalId), ['S123']);
    localStorage.setItem(profile, JSON.stringify({ S321: 'Biology' }));
    await act(async () => { assert.equal(await result.current.toggleFollow(journal), false); });
    assert.deepEqual(result.current.followedEntities.map(item => item.canonicalId), ['S321']);
    localStorage.clear();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })); });
    assert.deepEqual(result.current.followedEntities, []);
  });

  await t.test('blocked writes and silent removal failures reject without changing the displayed choice', async t => {
    const { result } = mount();
    const blocked = t.mock.method(window.Storage.prototype, 'setItem', () => { throw new Error('quota'); });
    await assert.rejects(result.current.toggleFollow(journal), /quota/);
    assert.equal(result.current.isFollowing(journal), false);
    blocked.mock.restore();
    await act(async () => { await result.current.toggleFollow(journal); });
    t.mock.method(window.Storage.prototype, 'removeItem', () => {});
    await assert.rejects(result.current.toggleFollow(journal), /Could not save/);
    Object.assign(globalThis, { paperTokDesktop: { platform: 'windows' } });
    await assert.rejects(result.current.toggleFollow(journal), { message: 'Could not save journal follows on this computer.' });
    assert.equal(result.current.isFollowing(journal), true);
    assert.equal(result.current.error, null);
    assert.deepEqual(remote.writes, []);
    assert.deepEqual(events, []);
  });

  await t.test('the web ignores desktop data and still removes retired documents once by document id', async () => {
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    const saved = JSON.stringify({ S123: 'Botany' });
    localStorage.setItem(profile, saved);
    const { result } = mount();
    act(() => remote.publish([journal]));
    act(() => remote.publish([journal]));
    assert.equal(result.current.isFollowing(journal), false);
    assert.equal(await result.current.toggleFollow(journal), false);
    assert.equal(localStorage.getItem(profile), saved);
    assert.deepEqual(remote.writes, [['delete', 'legacy_S123']]);
    assert.deepEqual(events, []);
  });
});
