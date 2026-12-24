import type { OwnList, ListSnapshot } from '../utils/own-lists.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { hydrateAccountCaches, readAccountLists, resetAccountWarmup, warmAccountCaches } from './account-warmup.ts';
import { ownListsCache, reviseOwnLists } from '../utils/profile-session-caches.ts';
import { readStoredLists, saveStoredLists } from '../utils/user-scoped-storage.ts';

test('hydrateAccountCaches copies this device\'s lists into the session', () => {
  resetAccountWarmup();
  ownListsCache.clear();
  const storage = {
    map: new Map<string, string>(),
    getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; },
    setItem(key: string, value: string) { this.map.set(key, String(value)); },
    removeItem(key: string) { this.map.delete(key); },
    get length() { return this.map.size; },
  };
  saveStoredLists('uid-w1', [{ id: 'l1', name: 'Notes', paperIds: ['p1'] }], storage);

  hydrateAccountCaches('uid-w1', { storage });
  assert.equal(ownListsCache.get('uid-w1')?.[0]?.id, 'l1');

  ownListsCache.clear();
  resetAccountWarmup();
});

function deviceStorage() {
  return {
    map: new Map<string, string>(),
    getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; },
    setItem(key: string, value: string) { this.map.set(key, String(value)); },
    removeItem(key: string) { this.map.delete(key); },
    get length() { return this.map.size; },
  };
}

/** A lists query snapshot the server answered. */
function listsSnapshot(lists: OwnList[]): ListSnapshot {
  return {
    empty: lists.length === 0,
    size: lists.length,
    metadata: { fromCache: false },
    forEach: callback => lists.forEach(({ id, ...data }) => callback({ id, data: () => data })),
  };
}

test('a warm-up that is still current caches and stores the lists it read', async () => {
  resetAccountWarmup();
  ownListsCache.clear();
  const storage = deviceStorage();

  await warmAccountCaches('uid-w5', {
    storage,
    currentUid: () => 'uid-w5',
    readLists: async () => listsSnapshot([{ id: 'l5', name: 'Reading', paperIds: ['p5'] }]),
  });

  assert.equal(ownListsCache.get('uid-w5')?.[0]?.id, 'l5');
  assert.equal(readStoredLists('uid-w5', storage)?.[0]?.id, 'l5');

  ownListsCache.clear();
  resetAccountWarmup();
});

/* --- A warm-up outlives the session that started it ---
   The lists read is a round trip; signing out does not cancel it. What lands
   afterwards must not be cached for the next session, nor written back onto
   the device the sign-out has just cleared. */

test('a warm-up whose read lands after a sign-out writes nothing', async () => {
  resetAccountWarmup();
  ownListsCache.clear();
  const storage = deviceStorage();
  let signedIn: string | null = 'uid-w6';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });

  const pending = warmAccountCaches('uid-w6', {
    storage,
    currentUid: () => signedIn,
    readLists: () => gate.then(() => listsSnapshot([{ id: 'l6', name: 'Private', paperIds: ['p6'] }])),
  });
  signedIn = null; // Sign-out, with the lists read still in flight.
  release();
  await pending;

  assert.equal(ownListsCache.get('uid-w6'), undefined,
    'the signed-out account\'s lists were cached for whoever comes next');
  assert.equal(readStoredLists('uid-w6', storage), null, 'and nothing was written to the device either');

  ownListsCache.clear();
  resetAccountWarmup();
});

test('a warm-up the sign-out already reset writes nothing either', async () => {
  resetAccountWarmup();
  ownListsCache.clear();
  const storage = deviceStorage();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });

  const pending = warmAccountCaches('uid-w7', {
    storage,
    currentUid: () => 'uid-w7',
    readLists: () => gate.then(() => listsSnapshot([{ id: 'l7', name: 'Private', paperIds: ['p7'] }])),
  });
  resetAccountWarmup('uid-w7'); // What AuthContext does when the session ends.
  release();
  await pending;

  assert.equal(ownListsCache.get('uid-w7'), undefined);
  assert.equal(readStoredLists('uid-w7', storage), null);

  ownListsCache.clear();
  resetAccountWarmup();
});

test('warm-up and overlapping list pickers share one query and reject a snapshot older than a local edit', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'paperTokDesktop');
  Object.defineProperty(globalThis, 'paperTokDesktop', { value: {}, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'paperTokDesktop', previous);
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const uid = 'overlapping-list-readers';
  const storage = deviceStorage();
  const releases: Array<(snapshot: ListSnapshot) => void> = [];
  const options = {
    storage,
    currentUid: () => uid,
    readLists: () => new Promise<ListSnapshot>(resolve => { releases.push(resolve); }),
  };
  const initial = [{ id: 'field', name: 'Before', paperIds: [] }];
  const edited = [{ id: 'field', name: 'Renamed', paperIds: [] }];
  saveStoredLists(uid, initial, storage);
  const warmup = warmAccountCaches(uid, options);
  const firstMenu = readAccountLists(uid, options);
  const secondMenu = readAccountLists(uid, options);
  assert.equal(releases.length, 1);
  reviseOwnLists(uid, edited);
  releases[0](listsSnapshot(initial));
  await Promise.resolve();
  assert.equal(releases.length, 2);
  assert.equal(ownListsCache.get(uid)?.[0].name, 'Renamed');
  releases[1](listsSnapshot(edited));
  await Promise.all([warmup, firstMenu, secondMenu]);
  assert.equal(readStoredLists(uid, storage)?.[0].name, 'Renamed');
  resetAccountWarmup(uid);
  ownListsCache.delete(uid);
});

test('a slower picker also receives the query that completed after a rename', async () => {
  const uid = 'slow-picker-after-rename';
  const old = [{ id: 'a', name: 'Before', paperIds: [] }];
  const changed = [{ id: 'a', name: 'After', paperIds: [] }];
  const replies: Array<(snapshot: ListSnapshot) => void> = [];
  const options = {
    storage: deviceStorage(),
    currentUid: () => uid,
    readLists: () => new Promise<ListSnapshot>(resolve => { replies.push(resolve); }),
  };
  reviseOwnLists(uid, old);
  const slow = readAccountLists(uid, options);
  reviseOwnLists(uid, changed);
  const newer = readAccountLists(uid, options);
  const latest = listsSnapshot(changed);
  replies[1](latest);
  await newer;
  replies[0](listsSnapshot(old));
  assert.equal(await slow, latest);
  assert.equal(ownListsCache.get(uid)?.[0].name, 'After');
  resetAccountWarmup(uid);
  ownListsCache.delete(uid);
});
