import test from 'node:test';
import { readEditorDrafts, writeEditorDrafts } from '../components/editor/editor-drafts.ts';
import assert from 'node:assert/strict';

import {
  clearUserScopedStorage,
  getLocalHiddenStorageKey,
  getListOrderKey,
  getOnboardingStorageKey,
  getOwnListsStorageKey,
  getSeenPapersStorageKey,
  readListRows,
  saveListRows,
  readSeenPaperIds,
  readStoredCustomFeeds,
  saveStoredCustomFeeds,
  readStoredLists,
  readStoredOnboarding,
  removeLegacySeenPaperIds,
  saveSeenPaperIds,
  saveStoredLists,
  saveStoredOnboarding,
} from './user-scoped-storage.ts';

function createStorage() {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

test('seen-paper history is isolated by user id', () => {
  const storage = createStorage();

  saveSeenPaperIds('user-a', new Set(['paper-a']), storage);
  saveSeenPaperIds('user-b', new Set(['paper-b']), storage);

  assert.deepEqual([...readSeenPaperIds('user-a', storage)], ['paper-a']);
  assert.deepEqual([...readSeenPaperIds('user-b', storage)], ['paper-b']);
  assert.notEqual(getSeenPapersStorageKey('user-a'), getSeenPapersStorageKey('user-b'));
});

test('seen-paper history is capped without mixing accounts', () => {
  const storage = createStorage();

  saveSeenPaperIds('user-a', new Set(['one', 'two', 'three']), storage, 2);

  assert.deepEqual([...readSeenPaperIds('user-a', storage)], ['two', 'three']);
  assert.deepEqual([...readSeenPaperIds(null, storage)], []);
});

test('legacy shared history is removed without deleting scoped histories', () => {
  const storage = createStorage();
  storage.setItem('papertok_seenIds', JSON.stringify(['shared-paper']));
  saveSeenPaperIds('user-a', new Set(['private-paper']), storage);

  removeLegacySeenPaperIds(storage);

  assert.equal(storage.getItem('papertok_seenIds'), null);
  assert.deepEqual([...readSeenPaperIds('user-a', storage)], ['private-paper']);
});

test('sign-out forgets only this account’s folder and paper order on the Mac', () => {
  const storage = createStorage();
  storage.setItem(getListOrderKey('user-a', 'folder'), '["paper-a"]');
  storage.setItem(getListOrderKey('user-a:folder'), '["other"]');
  storage.setItem(getListOrderKey('user-b', 'folder'), '["paper-b"]');
  storage.setItem(getListOrderKey('user-a'), '["folder-a"]');
  storage.setItem(getListOrderKey('user-b'), '["folder-b"]');

  clearUserScopedStorage('user-a', storage);

  assert.equal(storage.getItem(getListOrderKey('user-a')), null);
  assert.equal(storage.getItem(getListOrderKey('user-a', 'folder')), null);
  assert.equal(storage.getItem(getListOrderKey('user-a:folder')), '["other"]');
  assert.equal(storage.getItem(getListOrderKey('user-b', 'folder')), '["paper-b"]');
  assert.equal(storage.getItem(getListOrderKey('user-b')), '["folder-b"]');
});

test('My lists restores the selected view per account across sign-out', () => {
  const storage = createStorage();
  assert.equal(readListRows('a/b', storage), false);
  saveListRows('a/b', true, storage);
  saveListRows('a%2Fb', false, storage);
  clearUserScopedStorage('a/b', storage);
  assert.equal(readListRows('a/b', storage), true);
  assert.equal(readListRows('a%2Fb', storage), false);
  saveListRows('a/b', false, storage);
  assert.equal(readListRows('a/b', storage), false);
});

test('My lists keeps its default view if the preference is unknown or unavailable', () => {
  const blocked = () => { throw new Error('Storage disabled'); };
  assert.equal(readListRows('reader', { getItem: () => 'unexpected' }), false);
  assert.equal(readListRows('reader', { getItem: blocked }), false);
  assert.doesNotThrow(() => saveListRows('reader', true, { setItem: blocked }));
});

test('sign-out retains each account’s saved Editor fold choice', () => {
  const storage = createStorage();
  storage.setItem('papertok_sidebarEditorOpen:user-a', '0');
  storage.setItem('papertok_sidebarEditorOpen:user-b', '1');

  clearUserScopedStorage('user-a', storage);

  assert.equal(storage.getItem('papertok_sidebarEditorOpen:user-a'), '0');
  assert.equal(storage.getItem('papertok_sidebarEditorOpen:user-b'), '1');
});

test('logout removes only the current user personal caches', () => {
  const storage = createStorage();
  storage.setItem('papertok_seenIds:user-a', '[]');
  storage.setItem('papertok_seenIds:user-b', '[]');
  storage.setItem('papertok_feed_snapshot_user-a_physics', '{}');
  storage.setItem('papertok_feed_snapshot_user-b_physics', '{}');
  storage.setItem('papertok_following_user-a', '[]');
  storage.setItem('papertok_following_updates_user-a', '{}');
  storage.setItem('papertok_language', 'en');

  clearUserScopedStorage('user-a', storage);

  assert.equal(storage.getItem('papertok_seenIds:user-a'), null);
  assert.equal(storage.getItem('papertok_feed_snapshot_user-a_physics'), null);
  assert.equal(storage.getItem('papertok_following_user-a'), null);
  assert.equal(storage.getItem('papertok_following_updates_user-a'), null);
  assert.equal(storage.getItem('papertok_seenIds:user-b'), '[]');
  assert.equal(storage.getItem('papertok_feed_snapshot_user-b_physics'), '{}');
  assert.equal(storage.getItem('papertok_language'), 'en');
});

/**
 * The removed profile page remembered its follow counters under
 * `papertok_followStats:{uid}`. Nothing writes that key any more, but devices
 * that stored one still lose it when that account signs out.
 */

test('signing out takes the legacy follow counters with everything else', () => {
  const storage = createStorage();

  storage.setItem('papertok_followStats:user-g', JSON.stringify({ followers: { count: 43, capped: false } }));
  storage.setItem('papertok_followStats:user-h', JSON.stringify({ followers: { count: 2, capped: false } }));
  saveSeenPaperIds('user-g', new Set(['paper-a']), storage);

  clearUserScopedStorage('user-g', storage);

  assert.equal(storage.getItem('papertok_followStats:user-g'), null);
  assert.ok(storage.getItem('papertok_followStats:user-h'), 'another account keeps its own key');
  assert.deepEqual([...readSeenPaperIds('user-g', storage)], []);
});

/**
 * The retired translation pilot remembered the reader's last language under
 * `papertok:paper-translation-language:{uid}`. Nothing writes that key any more.
 */

test('signing out takes the legacy translation language with everything else', () => {
  const storage = createStorage();

  storage.setItem('papertok:paper-translation-language:user-t', 'es');
  storage.setItem('papertok:paper-translation-language:user-u', 'ca');

  clearUserScopedStorage('user-t', storage);

  assert.equal(storage.getItem('papertok:paper-translation-language:user-t'), null);
  assert.equal(storage.getItem('papertok:paper-translation-language:user-u'), 'ca', 'another account keeps its own key');
});

/**
 * The removed public-profile editor remembered the owner's profile under
 * `papertok_ownProfile:{uid}`. Nothing writes that key any more either.
 */

test('signing out takes the legacy stored profile with everything else', () => {
  const storage = createStorage();

  storage.setItem('papertok_ownProfile:user-i', JSON.stringify({ uid: 'user-i', handle: 'alice', displayName: 'Alice' }));
  storage.setItem('papertok_ownProfile:user-j', JSON.stringify({ uid: 'user-j', handle: 'bob', displayName: 'Bob' }));

  clearUserScopedStorage('user-i', storage);

  assert.equal(storage.getItem('papertok_ownProfile:user-i'), null);
  assert.ok(storage.getItem('papertok_ownProfile:user-j'), 'another account keeps its own key');
});

/* --- The owner's lists, remembered across reloads ------------------------- */

const listStore = () => {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => map.set(key, String(value)),
    removeItem: (key: string) => map.delete(key),
    get length() { return map.size; },
    key: (index: number) => [...map.keys()][index] ?? null,
  };
};

const aList = (id: string, papers = 2) => ({
  id, name: `List ${id}`, emoji: 'Folder', color: 'teal',
  paperIds: Array.from({ length: papers }, (_, i) => `${id}_p${i}`),
  publicShareId: null,
  updatedAt: '2026-08-27T00:00:00.000Z',
  publicSyncedAt: '2026-08-26T00:00:00.000Z',
});

test('a stored list comes back whole, and nothing else comes back at all', () => {
  const storage = listStore();
  saveStoredLists('uid-l1', [aList('a'), aList('b')], storage);

  const read = readStoredLists('uid-l1', storage);
  assert.equal(read!.length, 2);
  assert.deepEqual(read![0].paperIds, ['a_p0', 'a_p1'], 'opening a seeded card must not find it empty');
  assert.equal(read![0].name, 'List a');
  assert.equal(read![0].color, 'teal');

  // The sync clocks are deliberately not stored: read back from a previous
  // session they would tell the freshness check something nobody confirmed.
  assert.equal('updatedAt' in read![0], false);
  assert.equal('publicSyncedAt' in read![0], false);
});

test('nothing stored, or nonsense stored, reads as "no answer" rather than "no lists"', () => {
  const storage = listStore();
  assert.equal(readStoredLists('uid-l2', storage), null);

  storage.setItem(getOwnListsStorageKey('uid-l2')!, 'not json at all');
  assert.equal(readStoredLists('uid-l2', storage), null);

  storage.setItem(getOwnListsStorageKey('uid-l2')!, '{"not":"an array"}');
  assert.equal(readStoredLists('uid-l2', storage), null);

  // An entry with no paper ids cannot be opened, so it is not an entry.
  storage.setItem(getOwnListsStorageKey('uid-l2')!, '[{"id":"x","name":"X"}]');
  assert.equal(readStoredLists('uid-l2', storage), null);

  assert.equal(readStoredLists(null!, storage), null);
  assert.equal(readStoredLists('uid-l2', null), null);
});

test('the budget drops whole lists, never half of one', () => {
  const storage = listStore();
  // Three lists that cannot all fit: the last is left out entirely rather than
  // stored without the ids that make it openable.
  const lists = [aList('a', 40), aList('b', 40), aList('c', 40)];
  const oneFits = JSON.stringify({
    id: 'a', name: 'List a', emoji: 'Folder', color: 'teal',
    paperIds: lists[0].paperIds, publicShareId: null,
  }).length;
  saveStoredLists('uid-l3', lists, storage, oneFits * 2 + 4);

  const read = readStoredLists('uid-l3', storage);
  assert.ok(read!.length < 3, 'the budget must actually bite');
  for (const entry of read!) {
    assert.equal(entry.paperIds!.length, 40, 'every stored list keeps all of its ids');
  }
});

test('deleting the final list clears its web seed and preserves confirmed emptiness on Mac', t => {
  const storage = listStore();
  saveStoredLists('uid-l4', [aList('a')], storage);
  assert.ok(readStoredLists('uid-l4', storage));

  // The owner deleted their last list. The seed must not resurrect it.
  saveStoredLists('uid-l4', [], storage);
  assert.equal(readStoredLists('uid-l4', storage), null);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'paperTokDesktop');
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'paperTokDesktop', previous);
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  saveStoredLists('uid-l4', [], storage);
  assert.deepEqual(readStoredLists('uid-l4', storage), []);
  saveStoredLists('uid-l4', [aList('too-big', 70)], storage, 5);
  assert.equal(readStoredLists('uid-l4', storage), null, 'a page that did not fit was never confirmed empty');
});

test('storage that throws is survivable', () => {
  const hostile = {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('full'); },
    removeItem: () => { throw new Error('blocked'); },
    length: 0,
    key: () => null,
  };
  assert.doesNotThrow(() => saveStoredLists('uid-l5', [aList('a')], hostile));
  assert.equal(readStoredLists('uid-l5', hostile), null);
});

test('signing out takes the lists with it', () => {
  const storage = listStore();
  saveStoredLists('uid-l6', [aList('a')], storage);
  assert.ok(readStoredLists('uid-l6', storage));

  clearUserScopedStorage('uid-l6', storage);
  assert.equal(readStoredLists('uid-l6', storage), null,
    'another account on this device must never be seeded with these');
});

test('onboarding completion survives a reload, per account', () => {
  const storage = listStore();
  saveStoredOnboarding('uid-o1', { complete: true, preferences: ['astro'] }, storage);
  assert.deepEqual(readStoredOnboarding('uid-o1', storage), {
    complete: true,
    preferences: ['astro'],
  });
  assert.equal(readStoredOnboarding('uid-o2', storage), null);
  assert.ok(getOnboardingStorageKey('uid-o1')!.includes('onboarding'));

  clearUserScopedStorage('uid-o1', storage);
  assert.equal(readStoredOnboarding('uid-o1', storage), null);
});

/* --- The hidden-comments list belongs to the account that hid them ---------
   It used to live under one global key, so it outlived its session on a shared
   browser: the next account inherited what the previous one had chosen not to
   see. Now the key carries the uid, and the sign-out that clears every other
   per-account cache clears this one too. */

test('clearUserScopedStorage drops the hidden-comments list', () => {
  const storage = createStorage();
  storage.setItem(getLocalHiddenStorageKey('alice')!, '["c1"]');
  storage.setItem(getLocalHiddenStorageKey('bob')!, '["c2"]');
  storage.setItem('papertok:locallyHiddenComments', '["legacy"]');

  clearUserScopedStorage('alice', storage);

  assert.equal(storage.getItem(getLocalHiddenStorageKey('alice')!), null);
  assert.equal(storage.getItem('papertok:locallyHiddenComments'), null,
    'the orphaned global key is never migrated, only swept away');
  assert.equal(storage.getItem(getLocalHiddenStorageKey('bob')!), '["c2"]',
    'and the other account on this browser keeps its own');
});

test('the hidden-comments key is namespaced by uid, and refuses to exist without one', () => {
  assert.equal(getLocalHiddenStorageKey('alice'), 'papertok:locallyHiddenComments:alice');
  assert.equal(getLocalHiddenStorageKey(''), null);
  assert.equal(getLocalHiddenStorageKey(null), null);
});

// Until the list kept only papers the reader viewed it held every paper a load
// showed, so it names cards that were never on screen. It also names every
// paper the reader viewed before, so the account's first viewed list starts
// from it once; a viewed list that already exists is not replaced.
test('the list written when it held every loaded paper starts the viewed list once, and is swept', () => {
  const storage = createStorage();
  storage.setItem('papertok_seenIds:user-a', JSON.stringify(['viewed-before-release', 'loaded-never-viewed']));
  storage.setItem('papertok_seenIds:user-b', JSON.stringify(['b-loaded']));

  assert.deepEqual([...readSeenPaperIds('user-a', storage)], [], 'the old list is not read as it is');
  removeLegacySeenPaperIds(storage, 'user-a');

  assert.deepEqual([...readSeenPaperIds('user-a', storage)], ['viewed-before-release', 'loaded-never-viewed'], 'nothing seen before the release is shown again');
  assert.equal(storage.getItem('papertok_seenIds:user-a'), null);
  assert.equal(storage.getItem('papertok_seenIds:user-b'), JSON.stringify(['b-loaded']), 'another account is left alone');
});

test('an existing viewed list is kept when an old list is swept', () => {
  const storage = createStorage();
  storage.setItem('papertok_seenIds:user-a', JSON.stringify(['loaded-never-viewed']));
  saveSeenPaperIds('user-a', new Set(['viewed']), storage);
  removeLegacySeenPaperIds(storage, 'user-a');

  assert.equal(storage.getItem('papertok_seenIds:user-a'), null);
  assert.deepEqual([...readSeenPaperIds('user-a', storage)], ['viewed'], 'the current list is not replaced or swept');
});

test('a corrupt old list is swept and starts nothing', () => {
  const storage = createStorage();
  storage.setItem('papertok_seenIds:user-a', '{not json');
  removeLegacySeenPaperIds(storage, 'user-a');

  assert.equal(storage.getItem('papertok_seenIds:user-a'), null);
  assert.deepEqual([...readSeenPaperIds('user-a', storage)], []);
});

test('paper cache is bounded, account-scoped and cleared on sign-out', async () => {
  const { saveStoredListPapers, readStoredListPapers } = await import('./user-scoped-storage.ts');
  const storage = createStorage();
  const papers = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}`, {
    id: `p${i}`, title: `Paper ${i}`, summary: 'Abstract '.repeat(50), categories: ['quant-ph'], primaryCategory: 'quant-ph',
  }]));
  saveStoredListPapers('papers-a', papers, storage, 3000);
  saveStoredListPapers('papers-b', { p: papers.p0 }, storage);
  const restored = readStoredListPapers('papers-a', storage);
  assert.ok(Object.keys(restored).length > 0 && Object.keys(restored).length < 10);
  assert.equal(restored.p9.title, 'Paper 9', 'the most recent paper fits first');
  assert.ok((storage.getItem('papertok_listPapers:papers-a')?.length || 0) * 2 <= 3000);
  clearUserScopedStorage('papers-a', storage);
  assert.deepEqual(readStoredListPapers('papers-a', storage), {});
  assert.equal(readStoredListPapers('papers-b', storage).p.title, 'Paper 0');
});

test('malformed or unavailable paper storage cannot break lists', async () => {
  const { saveStoredListPapers, readStoredListPapers } = await import('./user-scoped-storage.ts');
  const storage = createStorage();
  const key = 'papertok_listPapers:corrupt';
  for (const raw of ['{', '{}', JSON.stringify({ version: 1, papers: [{ id: 'p', title: 'T', categories: {}, authors: [] }] })]) {
    storage.setItem(key, raw);
    assert.deepEqual(readStoredListPapers('corrupt', storage), {});
  }
  const blocked = { getItem() { throw new Error('Blocked'); }, setItem() { throw new Error('Full'); }, removeItem() {} };
  assert.deepEqual(readStoredListPapers('corrupt', blocked), {});
  assert.doesNotThrow(() => saveStoredListPapers('corrupt', { p: { title: 'T' } }, blocked));
});

test('an old cached classification is checked before receiving a current version stamp', async () => {
  const { saveStoredListPapers, readStoredListPapers } = await import('./user-scoped-storage.ts');
  const storage = createStorage();
  saveStoredListPapers('legacy-cache', { p: { id: 'openalex:W1', title: 'Old requested category', primaryCategory: 'quant-ph', categories: ['quant-ph'] } }, storage);
  const key = 'papertok_listPapers:legacy-cache';
  const data = JSON.parse(storage.getItem(key)!);
  data.papers[0].classificationVersion = 0;
  storage.setItem(key, JSON.stringify(data));
  const copy = readStoredListPapers('legacy-cache', storage).p;
  assert.equal(copy.primaryCategory, undefined);
  assert.deepEqual(copy.categories, []);
});

test('paper metadata keeps its journal across device storage', async () => {
  const { saveStoredListPapers, readStoredListPapers } = await import('./user-scoped-storage.ts');
  const storage = createStorage();
  saveStoredListPapers('journal-cache', { p: { title: 'Paper', journal: 'Nature' } }, storage);
  assert.equal(readStoredListPapers('journal-cache', storage).p.journal, 'Nature');
});

test('paper cache retains work institutions and rejects malformed institution entries', async () => {
  const { saveStoredListPapers, readStoredListPapers } = await import('./user-scoped-storage.ts');
  const storage = createStorage();
  const institutions = [{ id: 'https://openalex.org/I123', displayName: 'University', ror: null }, { display_name: 'NASA' }];
  saveStoredListPapers('institutions-cache', { p: { title: 'Paper', institutions } }, storage);
  assert.deepEqual(readStoredListPapers('institutions-cache', storage).p.institutions, institutions);
  const key = 'papertok_listPapers:institutions-cache';
  const valid = JSON.parse(storage.getItem(key)!);
  for (const invalid of [null, {}, 'NASA', [null], ['NASA'], [{ id: 123 }], [{ displayName: [] }], [{ display_name: {} }], [{ ror: 123 }]]) {
    storage.setItem(key, JSON.stringify({ ...valid, papers: [{ ...valid.papers[0], institutions: invalid }] }));
    assert.deepEqual(readStoredListPapers('institutions-cache', storage), {}, `rejects ${JSON.stringify(invalid)}`);
  }
});

test('paper cache preserves canonical author identities across reload', async () => {
  const { saveStoredListPapers, readStoredListPapers } = await import('./user-scoped-storage.ts');
  const { authorExplorerPath } = await import('./explorer-paths.ts');
  const storage = createStorage();
  saveStoredListPapers('author-cache', { p: { id: 'openalex:W123', title: 'Paper', authors: [{ name: 'John Smith', id: 'https://openalex.org/A123', orcid: '0000-0002-1825-0097' }] } }, storage);
  const restored = readStoredListPapers('author-cache', storage).p;
  assert.deepEqual(restored.authors, [{ name: 'John Smith', id: 'https://openalex.org/A123', orcid: '0000-0002-1825-0097' }]);
  assert.equal(authorExplorerPath(restored.authors[0], restored), '/explorer/author/A123?name=John%20Smith');
});


test('stored custom feeds restore only their account and sign-out clears that account', () => {
  const storage = createStorage();
  saveStoredCustomFeeds('a', [{ id: 'feed0001', name: 'Physics', order: 'newest', ingredients: [] }], storage);
  saveStoredCustomFeeds('b', [{ id: 'feed0002', name: 'Biology', order: 'best', ingredients: [] }], storage);
  assert.deepEqual(readStoredCustomFeeds('a', storage)?.map(feed => feed.name), ['Physics']);
  assert.equal(readStoredCustomFeeds('unknown', storage), null);
  clearUserScopedStorage('a', storage);
  assert.equal(readStoredCustomFeeds('a', storage), null);
  assert.deepEqual(readStoredCustomFeeds('b', storage)?.map(feed => feed.name), ['Biology']);
  saveStoredCustomFeeds('b', [], storage);
  assert.deepEqual(readStoredCustomFeeds('b', storage), []);
});

test('invalid, oversized and inaccessible custom-feed snapshots wait for the real answer', () => {
  const storage = createStorage();
  for (const raw of ['{', '{}', '[{"id":"invalid"}]', ' '.repeat(140_000)]) {
    storage.setItem('papertok_customFeeds:a', raw);
    assert.equal(readStoredCustomFeeds('a', storage), null);
  }
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); }, removeItem() {} };
  assert.equal(readStoredCustomFeeds('a', blocked), null);
  assert.doesNotThrow(() => saveStoredCustomFeeds('a', [], blocked));
});

test('sign-out keeps the account’s unsaved editor drafts for when it signs in again, readable by it alone', () => {
  const storage = createStorage();
  const drafts = { 'main.tex': { revision: 'r1', text: 'unsaved', asides: [] } };
  writeEditorDrafts('user-a', 'arxiv:1', 'p1', drafts, storage);

  clearUserScopedStorage('user-a', storage);

  assert.deepEqual(readEditorDrafts('user-a', 'arxiv:1', 'p1', storage), drafts, 'signed in again, the edits are there');
  assert.deepEqual(readEditorDrafts('user-b', 'arxiv:1', 'p1', storage), {}, 'another account on this Mac reads none');
  const pending = { 'main.tex': { revision: 'r1', text: 'latest edit before closing', asides: [] } };
  const flush = () => writeEditorDrafts('user-a', 'arxiv:1', 'p1', pending, storage);
  assert.equal(flush(), true, 'the closing workspace may still keep recovery after ordinary sign-out');
  assert.deepEqual(readEditorDrafts('user-a', 'arxiv:1', 'p1', storage), pending);
});
