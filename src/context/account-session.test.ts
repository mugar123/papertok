import type { ListSnapshot, OwnList } from '../utils/own-lists.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { adoptOnboardedProfile, closeAccountSession, openAccountSession } from './account-session.ts';
import { resetAccountWarmup } from '../services/account-warmup.ts';
import { changeDismissed, readDismissed } from '../utils/custom-feed-dismissed.ts';
import { customFeedPagesCache, feedPagesKey } from '../utils/custom-feed-pages.ts';
import { readGuestInterests, saveGuestInterests } from '../utils/guest-interests.ts';
import { noteDraftsFor } from '../utils/note-drafts.ts';
import { authorMetricsAnswer, ownListsCache, zoteroAnswer } from '../utils/profile-session-caches.ts';
import { recentPagesCache, recentPagesKey, recentRunsCache } from '../utils/recent-feed-pages.ts';
import { readSeenPaperIds, readStoredLists, readStoredOnboarding, saveSeenPaperIds, saveStoredLists, saveStoredOnboarding } from '../utils/user-scoped-storage.ts';

function deviceStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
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

function freshSession(t: import('node:test').TestContext) {
  ownListsCache.clear();
  resetAccountWarmup();
  t.after(() => { ownListsCache.clear(); resetAccountWarmup(); });
}

test('signing in paints from what this device remembers and refreshes the lists behind it', async t => {
  freshSession(t);
  const storage = deviceStorage();
  saveStoredLists('account-a', [{ id: 'a-local', name: 'Notes', paperIds: ['p1'] }], storage);
  saveStoredOnboarding('account-a', { complete: true, preferences: ['cs.AI'] }, storage);
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });

  const paint = openAccountSession('account-a', {
    storage,
    currentUid: () => 'account-a',
    readLists: () => answered.then(() => listsSnapshot([{ id: 'a-server', name: 'Reading', paperIds: ['p2'] }])),
  });

  assert.deepEqual(paint, { complete: true, preferences: ['cs.AI'] });
  assert.deepEqual(ownListsCache.get('account-a')?.map(list => list.id), ['a-local'], 'the device\'s lists are there before the read');
  answer();
  await answered;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(ownListsCache.get('account-a')?.map(list => list.id), ['a-server']);
  assert.deepEqual(readStoredLists('account-a', storage)?.map(list => list.id), ['a-server']);
});

test('after A signs out, B signing in on the same device finds nothing of A\'s', async t => {
  freshSession(t);
  const storage = deviceStorage();
  let signedIn: string | null = 'account-a';
  saveStoredLists('account-a', [{ id: 'a-private', name: 'Private', paperIds: ['p1'] }], storage);
  saveStoredOnboarding('account-a', { complete: true, preferences: ['cs.AI'] }, storage);
  saveSeenPaperIds('account-a', ['a-viewed'], storage);
  // A guest answer A left waiting mid-onboarding.
  saveGuestInterests({ areas: ['physics'], topics: [] }, storage);
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  openAccountSession('account-a', {
    storage,
    currentUid: () => signedIn,
    readLists: () => answered.then(() => listsSnapshot([{ id: 'a-private', name: 'Private', paperIds: ['p1'] }])),
  });

  signedIn = null;
  closeAccountSession('account-a', storage);
  // A's warm-up read lands after the sign-out.
  answer();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(ownListsCache.get('account-a'), undefined, 'A\'s lists left the session');
  assert.equal(readStoredLists('account-a', storage), null, 'and the device');
  assert.equal(readStoredOnboarding('account-a', storage), null);
  assert.deepEqual([...readSeenPaperIds('account-a', storage)], []);
  assert.equal(readGuestInterests(storage), null, 'the guest answer cannot seed B');

  signedIn = 'account-b';
  const paintB = openAccountSession('account-b', {
    storage,
    currentUid: () => signedIn,
    readLists: async () => listsSnapshot([]),
  });
  assert.equal(paintB, null, 'B has no remembered onboarding');
  assert.equal(ownListsCache.get('account-b'), undefined);
});

test('a sign-out takes the pages of the account\'s custom feeds out of the session', t => {
  freshSession(t);
  const key = feedPagesKey('account-a', { id: 'abcd1234', name: 'Thesis', order: 'newest', ingredients: [{ kind: 'category', id: 'quant-ph' }] });
  customFeedPagesCache.set(key, { papers: [], page: 0, hasMore: false, loading: [] });
  closeAccountSession('account-a', deviceStorage());
  assert.equal(customFeedPagesCache.get(key), undefined);
});

test('a sign-out takes the notes that account had not saved out of the session', t => {
  freshSession(t);
  noteDraftsFor('account-a', 'p1').type('h1', 'Only mine.', { sectionId: 's1', paragraphIndex: 0, quote: 'the words' }, '');
  closeAccountSession('account-a', deviceStorage());
  assert.deepEqual(noteDraftsFor('account-a', 'p1').list(), []);
});

test('a sign-out takes the settings answers of that account, and only that account, out of the session', t => {
  freshSession(t);
  zoteroAnswer.startChange('account-a')({ connected: true, username: 'reader-a', sentAt: null });
  authorMetricsAnswer.startChange('account-a')(false);
  zoteroAnswer.startChange('account-b')({ connected: false, username: null, sentAt: null });
  authorMetricsAnswer.startChange('account-b')(true);
  t.after(() => { closeAccountSession('account-b', deviceStorage()); });

  closeAccountSession('account-a', deviceStorage());

  assert.equal(zoteroAnswer.get('account-a'), undefined, 'A\'s Zotero name left the session');
  assert.equal(authorMetricsAnswer.get('account-a'), undefined);
  assert.deepEqual(zoteroAnswer.get('account-b'), { connected: false, username: null, sentAt: null });
  assert.equal(authorMetricsAnswer.get('account-b'), true);
});

test('a sign-out takes the account\'s Most recent pages and run out of the session', t => {
  freshSession(t);
  const key = recentPagesKey('account-a', ['cs.AI']);
  recentPagesCache.set(key, { papers: [], page: 0, hasMore: false, loading: [] });
  recentRunsCache.set(key, { plan: { groups: [], unassignedPositiveIds: [], positiveIds: [], dormantCategories: [], interestProgress: {}, coldAdded: [] }, negativeIds: [], excludedIds: [], received: ['p1'], walk: 'run-1' });
  closeAccountSession('account-a', deviceStorage());
  assert.equal(recentPagesCache.get(key), undefined);
  assert.equal(recentRunsCache.get(key), undefined);
});

test('a sign-out forgets the papers removed from a custom feed that storage could not keep', t => {
  freshSession(t);
  const full = { ...deviceStorage(), setItem: () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); } };
  changeDismissed('account-a', 'abcd1234', () => ['p1'], full);
  assert.deepEqual(readDismissed('account-a', 'abcd1234', full), ['p1'], 'kept for the session');
  closeAccountSession('account-a', full);
  assert.deepEqual(readDismissed('account-a', 'abcd1234', full), [], 'the next account on this device does not get it');
});

test('signing back in after a sign-out reads the account\'s lists again', async t => {
  freshSession(t);
  const storage = deviceStorage();
  let reads = 0;
  const devices = { storage, currentUid: () => 'account-a', readLists: async () => { reads += 1; return listsSnapshot([]); } };
  openAccountSession('account-a', devices);
  await new Promise(resolve => setTimeout(resolve, 0));
  closeAccountSession('account-a', storage);
  openAccountSession('account-a', devices);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(reads, 2);
});

test('a profile that already holds its interests spends the guest answer waiting on this device', () => {
  const storage = deviceStorage();
  saveGuestInterests({ areas: ['physics'], topics: [] }, storage);

  adoptOnboardedProfile('account-a', ['cs.AI', 'cs.LG'], storage);

  assert.deepEqual(readStoredOnboarding('account-a', storage), { complete: true, preferences: ['cs.AI', 'cs.LG'] });
  assert.equal(readGuestInterests(storage), null, 'the next new account on this device is not seeded with A\'s pick');
});
