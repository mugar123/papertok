import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OWN_LISTS_FRESH_MS,
  forgetOwnLists,
  ownListsAreFresh,
  ownListsCache,
  readListPapers,
  rememberListPapers,
  rememberOwnLists,
  rememberSavedAnswers,
  reviseOwnLists,
  savedAnswered,
  authorMetricsAnswer,
  forgetSettingsAnswers,
  overleafAnswer,
  zoteroAnswer,
} from './profile-session-caches.ts';

/**
 * The freshness window on the lists read. Saving fifty papers in a row opened
 * the save modal fifty times and re-read all sixty list documents each time,
 * which is what saturated into an endless skeleton.
 */

test('a lists read just taken is fresh, and an unknown account never is', () => {
  const now = 1_000_000;
  rememberOwnLists('uid-a', [{ id: 'l1', paperIds: [] }]);
  assert.equal(ownListsAreFresh('uid-a', now + 1), true);
  assert.equal(ownListsAreFresh('uid-b', now), false, 'nothing cached, nothing to trust');
  assert.equal(ownListsAreFresh(null!, now), false);
  forgetOwnLists('uid-a');
});

test('freshness expires, and the read happens again', () => {
  rememberOwnLists('uid-c', [{ id: 'l1' }]);
  const readAt = Date.now();
  assert.equal(ownListsAreFresh('uid-c', readAt + OWN_LISTS_FRESH_MS - 1), true);
  assert.equal(ownListsAreFresh('uid-c', readAt + OWN_LISTS_FRESH_MS), false, 'the window is exclusive');
  assert.equal(ownListsAreFresh('uid-c', readAt + OWN_LISTS_FRESH_MS + 5_000), false);
  forgetOwnLists('uid-c');
});

test('a write-through updates the lists WITHOUT pretending they were re-read', () => {
  // Otherwise every save would renew the window and the lists could go stale
  // for as long as somebody kept saving.
  rememberOwnLists('uid-d', [{ id: 'l1', paperIds: [] }]);
  const readAt = Date.now();
  reviseOwnLists('uid-d', [{ id: 'l1', paperIds: ['p1'] }]);

  assert.deepEqual(ownListsCache.get('uid-d'), [{ id: 'l1', paperIds: ['p1'] }]);
  assert.equal(ownListsAreFresh('uid-d', readAt + OWN_LISTS_FRESH_MS + 1), false,
    'the clock still runs from the last real read');
  forgetOwnLists('uid-d');
});

test('forgetting an account leaves nothing behind for the next one', () => {
  rememberOwnLists('uid-e', [{ id: 'l1' }]);
  forgetOwnLists('uid-e');
  assert.equal(ownListsCache.get('uid-e'), undefined);
  assert.equal(ownListsAreFresh('uid-e', Date.now()), false);
});

test('rubbish is refused rather than cached', () => {
  rememberOwnLists('uid-f', null!);
  rememberOwnLists(null!, [{ id: 'l1' }]);
  assert.equal(ownListsCache.get('uid-f'), undefined);
  assert.equal(ownListsAreFresh('uid-f', Date.now()), false);
});

// ENG-84. A list reopened in the session paints from this cache; the
// savedPapers document, which keeps no status, must not wipe the retraction
// the interaction's copy recorded.
test('a newer copy of a list paper replaces the older one but keeps its retraction', () => {
  rememberListPapers('uid-g', { 'pmid:9500320': { id: 'pmid:9500320', title: 'Old', publicationStatus: 'retracted' } }, 'interaction');
  rememberListPapers('uid-g', { 'pmid:9500320': { id: 'pmid:9500320', title: 'New', publicationStatus: 'preprint' } }, 'saved');
  assert.deepEqual(readListPapers('uid-g')?.['pmid:9500320'], { id: 'pmid:9500320', title: 'New', publicationStatus: 'retracted' });
});

// A list reopened in the same tab painted from whichever copy arrived last.
// Both collections are read at once, and the interaction's record of a paper
// saved before PAP-60 kept no field, date or abstract: landing after the
// savedPapers document, it replaced it in the cache while the screen's own
// state kept the document.
test('the cache keeps a list paper\'s savedPapers document over a later interaction copy', () => {
  const saved = { id: '2505.06123', title: 'Perfect absorption', categories: ['quant-ph'], year: 2025 };
  const interaction = { id: '2505.06123', title: 'Perfect absorption', categories: [], year: null };
  rememberListPapers('uid-h', { [saved.id]: saved }, 'saved');
  rememberListPapers('uid-h', { [saved.id]: interaction }, 'interaction');
  assert.deepEqual(readListPapers('uid-h')?.[saved.id], saved);

  rememberListPapers('uid-i', { [saved.id]: interaction }, 'interaction');
  rememberListPapers('uid-i', { [saved.id]: saved }, 'saved');
  assert.deepEqual(readListPapers('uid-i')?.[saved.id], saved, 'in either order');
});

test('a savedPapers answer is kept for the account that read it', () => {
  rememberSavedAnswers('uid-j', ['2505.06123']);
  rememberSavedAnswers('uid-j', ['2501.00001']);
  assert.equal(savedAnswered('uid-j', '2505.06123'), true);
  assert.equal(savedAnswered('uid-j', '2501.00001'), true);
  assert.equal(savedAnswered('uid-k', '2505.06123'), false, 'another account');
  assert.equal(savedAnswered('uid-j', '2509.99999'), false, 'never asked');
});

test('list and favorite fields survive reload and thin responses without another metadata read', async () => {
  const { listPapersCache } = await import('./profile-session-caches.ts');
  const { listPaper, listPaperNeedsRead, listPaperNeedsFieldRead } = await import('./list-paper-copies.ts');
  const { getPaperFieldClassification } = await import('./paper-topic-tags.ts');
  const { clearUserScopedStorage } = await import('./user-scoped-storage.ts');
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() { return data.size; },
  };
  const papers = {
    '2608.19175': { id: '2608.19175', title: 'State–Generator Geometry', primaryCategory: 'quant-ph', categories: [], classificationVersion: 1, year: 2026 },
    'openalex:W1': { id: 'openalex:W1', title: 'Biology paper', primaryTopic: { id: 'T1', field: { id: '11', display_name: 'Biology' } }, classificationVersion: 1 },
  };
  rememberListPapers('reload-account', papers, 'saved', storage);
  listPapersCache.delete('reload-account');
  const restored = readListPapers('reload-account', storage)!;
  assert.equal(getPaperFieldClassification(restored['2608.19175'])?.label, 'Quantum Physics');
  assert.equal(restored['2608.19175'].year, 2026);
  assert.equal(getPaperFieldClassification(restored['openalex:W1'])?.label, 'Biology');
  assert.deepEqual(readListPapers('other-account', storage), {});
  const thin = { id: '2608.19175', title: 'State–Generator Geometry', categories: [], year: null };
  for (const source of ['saved', 'interaction'] as const) {
    rememberListPapers('reload-account', { [thin.id]: thin }, source, storage);
    const cached = readListPapers('reload-account', storage)![thin.id];
    const row = listPaper(thin, cached, undefined)!;
    assert.equal(getPaperFieldClassification(row)?.label, 'Quantum Physics', source);
    assert.equal(row.year, 2026, source);
    assert.equal(listPaperNeedsRead([thin, cached], false), false);
    assert.equal(listPaperNeedsFieldRead([thin, cached], false), false);
  }
  clearUserScopedStorage('reload-account', storage);
  listPapersCache.delete('reload-account');
  assert.deepEqual(readListPapers('reload-account', storage), {});
});

test('ending an account session permits category recovery on signing in again', async () => {
  const { forgetListPapers, rememberFieldAnswers, fieldAnswered } = await import('./profile-session-caches.ts');
  const { listPaperNeedsFieldRead } = await import('./list-paper-copies.ts');
  const paper = { id: '2608.19175', title: 'Paper', year: 2026 };
  rememberListPapers('repeat-session', { [paper.id]: paper }, 'saved');
  rememberSavedAnswers('repeat-session', [paper.id]);
  rememberFieldAnswers('repeat-session', [paper.id]);
  forgetListPapers('repeat-session');
  assert.equal(savedAnswered('repeat-session', paper.id), false);
  assert.equal(fieldAnswered('repeat-session', paper.id), false);
  assert.equal(listPaperNeedsFieldRead([paper], savedAnswered('repeat-session', paper.id)), true);
});

test('a subscriber hears each saved-read answer, and the answered set changes only then', async () => {
  const { forgetListPapers, savedAnswersOf, subscribeSavedAnswers } = await import('./profile-session-caches.ts');
  let heard = 0;
  const unsubscribe = subscribeSavedAnswers(() => { heard += 1; });

  assert.equal(savedAnswersOf('uid-sub'), undefined);
  // A confirmed absence leaves no document anywhere: this answer is the only change.
  rememberSavedAnswers('uid-sub', ['2601.00001']);
  const first = savedAnswersOf('uid-sub');
  assert.equal(heard, 1);
  assert.deepEqual([...first!], ['2601.00001']);
  assert.equal(savedAnswersOf('uid-sub'), first, 'the same set while nothing changes');

  rememberSavedAnswers('uid-sub', []);
  assert.equal(heard, 1, 'nothing answered, nothing to hear');
  rememberSavedAnswers('uid-sub', ['2601.00002']);
  assert.equal(heard, 2);
  assert.notEqual(savedAnswersOf('uid-sub'), first);
  assert.equal(savedAnswersOf('uid-sub')!.has('2601.00002'), true);
  assert.equal(savedAnswersOf(undefined), undefined);

  forgetListPapers('uid-sub');
  assert.equal(heard, 3);
  assert.equal(savedAnswersOf('uid-sub'), undefined);

  unsubscribe();
  rememberSavedAnswers('uid-sub', ['2601.00003']);
  assert.equal(heard, 3, 'an unsubscribed listener hears nothing');
  forgetListPapers('uid-sub');
});

const connected = { connected: true, username: 'reader', sentAt: null };
const disconnected = { connected: false, username: null, sentAt: null };

test('a pending read cannot undo a disconnect or repopulate a signed-out session', async () => {
  const read = zoteroAnswer.refresh('uid-s1', () => Promise.resolve(connected));
  zoteroAnswer.startChange('uid-s1')(disconnected);
  await read;
  assert.deepEqual(zoteroAnswer.get('uid-s1'), disconnected);
  await zoteroAnswer.refresh('uid-s1', () => Promise.resolve(connected));
  assert.deepEqual(zoteroAnswer.get('uid-s1'), connected);
  forgetSettingsAnswers('uid-s1');

  const pending = authorMetricsAnswer.refresh('uid-s2', () => Promise.resolve(true));
  const save = authorMetricsAnswer.startChange('uid-s2');
  forgetSettingsAnswers('uid-s2');
  assert.equal(save(true), false);
  await pending;
  assert.equal(authorMetricsAnswer.get('uid-s2'), undefined);
  await authorMetricsAnswer.refresh('uid-s2', () => Promise.resolve(false));
  assert.equal(authorMetricsAnswer.get('uid-s2'), false);
  forgetSettingsAnswers('uid-s2');
});

test('a saved switch does not make a Zotero check stale, nor a different account’s read', async () => {
  const zoteroRead = zoteroAnswer.refresh('uid-s3', () => Promise.resolve(connected));
  const otherAccount = authorMetricsAnswer.refresh('uid-s4', () => Promise.resolve(true));
  authorMetricsAnswer.startChange('uid-s3')(false);
  await Promise.all([zoteroRead, otherAccount]);
  assert.deepEqual(zoteroAnswer.get('uid-s3'), connected);
  assert.equal(authorMetricsAnswer.get('uid-s4'), true);
  forgetSettingsAnswers('uid-s3');
  forgetSettingsAnswers('uid-s4');
});

test('desktop settings share a pending read and survive reopening for the same signed-in account', async t => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  for (const [key, value] of Object.entries({ window: { localStorage: storage }, paperTokDesktop: {} })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const uid = 'desktop-reader';
  let reads = 0;
  const read = () => { reads++; return Promise.resolve(false); };
  const first = authorMetricsAnswer.refresh(uid, read);
  const reopened = authorMetricsAnswer.refresh(uid, read);
  await Promise.all([first, reopened]);
  await authorMetricsAnswer.refresh(uid, read);
  assert.equal(reads, 1);
  assert.equal(authorMetricsAnswer.get(uid), false);
  zoteroAnswer.startChange(uid)(connected);
  overleafAnswer.startChange(uid)({ connected: true, name: 'Ada Lovelace', email: 'ada@example.org' });

  // Evict the in-memory answers, leaving only the copy available at next launch.
  for (const other of ['second', 'third']) {
    authorMetricsAnswer.startChange(other)(true);
    zoteroAnswer.startChange(other)(disconnected);
    overleafAnswer.startChange(other)({ connected: false, name: null, email: null });
  }
  assert.equal(authorMetricsAnswer.get(uid), false);
  assert.deepEqual(zoteroAnswer.get(uid), { connected: true, username: null, sentAt: null });
  assert.deepEqual(overleafAnswer.get(uid), { connected: true, name: null, email: null }, 'only the flag is kept on the Mac, not the Overleaf name or email');
  assert.equal(authorMetricsAnswer.get('stranger'), undefined);
  await authorMetricsAnswer.refresh(uid, read);
  assert.equal(reads, 1);
  t.mock.method(Date, 'now', () => new Date().getTime() + 65_000);
  await assert.rejects(authorMetricsAnswer.refresh(uid, () => Promise.reject(new Error('offline'))));
  assert.equal(authorMetricsAnswer.get(uid), false);
  await authorMetricsAnswer.refresh(uid, () => Promise.resolve(true));
  assert.equal(authorMetricsAnswer.get(uid), true);
  forgetSettingsAnswers(uid);
  assert.equal(authorMetricsAnswer.get(uid), undefined);
  assert.equal(zoteroAnswer.get(uid), undefined);
  assert.equal(overleafAnswer.get(uid), undefined);
});
