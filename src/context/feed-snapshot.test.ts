import test from 'node:test';
import assert from 'node:assert/strict';
import type { Paper } from '../models/paper.ts';
import { dropUnreachedPublications } from '../services/feed-publication-service.ts';
import { placeNotableCards } from '../utils/feed-enrichment.ts';
import { lastVisitAfterLoad, lastVisitOnFailedReset, type LastVisit } from '../utils/feed-loading-state.ts';
import { resumeIndex } from '../utils/feed-mount-window.ts';
import { createFeedResumeMemory, FEED_RESUME_STORAGE_PREFIX, forYouScrollKey } from '../utils/feed-resume-memory.ts';
import { saveSeenPaperIds } from '../utils/user-scoped-storage.ts';
import { joinFeedPage, notablePlaceAfterDismissal, reRankAfterReader } from './feed-notable-cards.ts';
import { lastVisitCards, loadOverList, readFeedSnapshot, restoredReaderCardId, writeFeedSnapshot } from './feed-snapshot.ts';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

// The account's For You snapshot in this browser, and `place`: the card For
// You was left on in this tab, as FeedContainer stores it for `placeAccount`.
function snapshots(place: { paperId: string; index: number } | null = null, placeAccount: string | null = 'test-user') {
  const storage = memoryStorage();
  const session = memoryStorage();
  if (place) session.setItem(`${FEED_RESUME_STORAGE_PREFIX}${forYouScrollKey(placeAccount)}`, JSON.stringify(place));
  const resumeMemory = createFeedResumeMemory({ storage: session });
  return {
    session: session.values,
    write: (papers: Paper[], page = 2, notableAfter: string | null = null) => writeFeedSnapshot('test-user', 'cs.AI', { papers, page, hasMore: true, notableAfter }, storage),
    read: () => readFeedSnapshot('test-user', 'cs.AI', { storage, resumeMemory })?.papers ?? null,
    restore: () => readFeedSnapshot('test-user', 'cs.AI', { storage, resumeMemory }),
    readerCard: (papers: Paper[]) => restoredReaderCardId('test-user', papers, resumeMemory),
  };
}

// One feed card in 15 is notable (placeNotableCards). After a reload the reader
// is back on the card they left, found by its id (resumeIndex, as FeedContainer
// restores it from the place it stored for the tab). A book in a saved
// snapshot is a card Crossref has since called one.
const card = (id: string, publicationType = 'article'): Paper => ({ id, title: `Synthetic paper ${id}`, abstract: '', authors: [], publicationType, sources: { primary: 'openalex', enrichedBy: [] } });
const notable = (id: string): Paper => ({ ...card(id), _notable: true });
const ids = (papers: Paper[]) => papers.map(paper => paper.id);
const asBooks = (papers: Paper[], books: Set<string>) => papers.map(paper => (books.has(paper.id) ? { ...paper, publicationType: 'book' } : paper));
// Where the reader meets each notable card, counted from 1.
const notableMet = (papers: Paper[]) => papers.flatMap((paper, index) => (paper._notable ? [index + 1] : []));

test('desktop resume and offline fallback require the journals that generated the saved page, including the last removal', t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const storage = memoryStorage();
  const session = memoryStorage();
  const resumeMemory = createFeedResumeMemory({ storage: session });
  const read = () => readFeedSnapshot('a/b', 'cs.AI', { storage, resumeMemory });
  const fallback = () => lastVisitCards('a/b', 'cs.AI', () => true, storage);
  const choices = 'papertok_journalFollows:a%2Fb';
  const old = { papers: [card('old')], page: 1, hasMore: true };
  writeFeedSnapshot('a/b', 'cs.AI', old, storage);
  assert.equal(read()?.papers[0].id, 'old', 'a pre-journal cache remains usable without local journals');
  storage.setItem(choices, JSON.stringify({ S22: 'Nature', S11: 'Botany' }));
  assert.equal(read(), null);
  assert.equal(fallback(), null);
  const fresh = { ...old, papers: [card('new')], journalIds: ['S11', 'S22'] };
  writeFeedSnapshot('a/b', 'cs.AI', fresh, storage);
  storage.setItem(choices, JSON.stringify({ S11: 'Renamed', S22: 'Nature' }));
  writeFeedSnapshot('a/b', 'cs.AI', old, storage);
  assert.equal(read()?.papers[0].id, 'new', 'a late merge from the old page cannot replace the new page');
  assert.equal(fallback()?.papers[0].id, 'new');
  storage.setItem(choices, JSON.stringify({ S11: 'Renamed', S33: 'Nature' }));
  assert.equal(read(), null, 'two journals with the same name have different ids');
  storage.removeItem(choices);
  assert.equal(read(), null);
  assert.equal(fallback(), null);
  writeFeedSnapshot('a/b', 'cs.AI', old, storage);
  writeFeedSnapshot('a/b', 'cs.AI', fresh, storage);
  assert.equal(read()?.papers[0].id, 'old', 'a delayed write after unfollowing cannot restore that journal');
});

test('web snapshot access stays independent of journals on the device', () => {
  const storage = memoryStorage();
  storage.setItem('papertok_journalFollows:web', JSON.stringify({ S123: 'Botany' }));
  writeFeedSnapshot('web', 'cs.AI', { papers: [card('web')], page: 1, hasMore: true }, storage);
  assert.equal(readFeedSnapshot('web', 'cs.AI', { storage })?.papers[0].id, 'web');
  assert.equal(lastVisitCards('web', 'cs.AI', () => true, storage)?.papers[0].id, 'web');
});

for (const past of [1, 2]) {
  test(`a notable card the reader passed stays behind them when cards before it are books in a restored snapshot (${past} card${past > 1 ? 's' : ''} past it)`, () => {
    const saved = placeNotableCards(Array.from({ length: 28 }, (_, index) => card(`card-${index}`)), [notable('notable-0'), notable('notable-1')]);
    assert.equal(saved[14].id, 'notable-0');
    const readerAt = 14 + past;
    const { write, read } = snapshots({ paperId: saved[readerAt].id, index: readerAt });
    // Two cards the reader passed are books.
    write(asBooks(saved, new Set(['card-3', 'card-5'])));
    const restored = read()!;
    const at = resumeIndex({ papers: restored, savedPaperId: saved[readerAt].id, savedIndex: readerAt });
    assert.ok(ids(restored).indexOf('notable-0') < at, 'the notable card the reader saw does not come again');
    assert.deepEqual(ids(restored.slice(at)), ids(saved.slice(readerAt)), 'the cards from the reader on keep their saved order');
  });
}

// The reader's own card is a book, and a card before it. Left out, their card
// was not there to come back to, and FeedContainer fell back to its saved
// index in the shorter list: a card past the next one.
for (const readerAt of [12, 13]) {
  test(`the reader comes back to their card when it and a card before it are books in a restored snapshot (card ${readerAt + 1})`, () => {
    const saved = placeNotableCards(Array.from({ length: 28 }, (_, index) => card(`card-${index}`)), [notable('notable-0'), notable('notable-1')]);
    const reader = saved[readerAt].id;
    const { write, read } = snapshots({ paperId: reader, index: readerAt });
    write(asBooks(saved, new Set(['card-5', reader])));
    const restored = read()!;
    const at = resumeIndex({ papers: restored, savedPaperId: reader, savedIndex: readerAt });
    assert.equal(restored[at]?.id, reader, 'they come back to their card');
    // The cards they met, then the restored list after their card.
    assert.deepEqual(notableMet([...saved.slice(0, readerAt + 1), ...restored.slice(at + 1)]), [15, 30]);
  });
}

// For You's place was one for the tab, whatever the account: after a sign-out
// and another sign-in, the new account's restore took the old place's card
// for its reader's, and counted the cards before it as met.
for (const placeAccount of ['another-account', null]) {
  test(`a place ${placeAccount ? 'another account' : 'a guest'} left in this tab does not move this account's restore`, () => {
    const saved = placeNotableCards(Array.from({ length: 28 }, (_, index) => card(`b-${index}`)), [notable('b-notable-0'), notable('b-notable-1')]);
    const { write, read, readerCard } = snapshots({ paperId: 'a-20', index: 20 }, placeAccount);
    // The eighth card is a book, which this reader has not reached.
    write(asBooks(saved, new Set(['b-7'])));
    const restored = read()!;
    assert.ok(!ids(restored).includes('b-7'), 'the book leaves');
    // With no place of their own, the reader opens on the first card, and the
    // next card takes the book's place. The last notable card, at the end of
    // the list, has no other card after the book's to keep its place, and leaves.
    assert.deepEqual(notableMet(restored), [15]);
    assert.equal(readerCard(restored), null, 'until the feed reports a card, the reader is on the first one');
  });
}

// A snapshot keeps the list's first thirty cards. Restored for a reader past
// them, it put the reader on its last card, a notable one they had met, and
// the next notable card came more than fifteen cards later.
test('a reader who left past the cards a snapshot keeps starts For You again from its first card, not on a card they met', () => {
  const saved = placeNotableCards(Array.from({ length: 56 }, (_, index) => card(`card-${index}`)), ['notable-0', 'notable-1', 'notable-2', 'notable-3'].map(notable));
  assert.equal(saved.length, 60);
  // The reader left For You on the forty-first card.
  const readerAt = 40;
  const { write, read, session } = snapshots({ paperId: saved[readerAt].id, index: readerAt });
  write(saved, 3);
  assert.equal(read(), null, 'the snapshot does not hold their card');
  assert.equal(read(), null, 'and is not restored on the next read either, with the reader on its first card');
  // FeedContainer then opens the new load on its first card.
  assert.equal(session.size, 0, 'their place is gone');
});

// A snapshot is restored for fifteen minutes after its page loaded. Expired,
// or dropped by another tab of the account, it left the reader's place
// behind, and For You opened its new first page at that index: a reader who
// was on a notable card landed on the new page's.
for (const state of ['expired', 'missing']) {
  test(`with its snapshot ${state}, the reader's place goes and For You opens its new first page on the first card`, (t) => {
    const saved = placeNotableCards(Array.from({ length: 28 }, (_, index) => card(`card-${index}`)), [notable('notable-0'), notable('notable-1')]);
    const { write, read, readerCard, session } = snapshots({ paperId: 'notable-0', index: 14 });
    if (state === 'expired') {
      write(saved);
      const savedAt = Date.now();
      t.mock.method(Date, 'now', () => savedAt + 16 * 60 * 1000);
    }
    assert.equal(read(), null);
    assert.equal(session.size, 0, 'their place is gone');
    const fresh = placeNotableCards(Array.from({ length: 21 }, (_, index) => card(`fresh-${index}`)), [notable('fresh-notable-0')]);
    assert.equal(readerCard(fresh), null, 'the new page opens on its first card');
  });
}

// The reader dismissed the notable card at 14, and the next one kept its place:
// the thirtieth card they meet, the list's twenty-ninth.
test('a notable card the reader has not reached stays ahead of them in a restored snapshot', () => {
  const { write, read } = snapshots({ paperId: 'card-16', index: 16 });
  const saved = [...Array.from({ length: 28 }, (_, index) => card(`card-${index}`)), notable('notable-1')];
  write(saved);
  const restored = read()!;
  const at = resumeIndex({ papers: restored, savedPaperId: 'card-16', savedIndex: 16 });
  assert.ok(ids(restored).indexOf('notable-1') > at, 'the reader still reaches it');
  assert.deepEqual(ids(restored), ids(saved), 'with no book to leave, the restore keeps the saved list');
});

// The reader dismissed the notable card they were on, the list's last one, and
// the tab reloaded. The restored list no longer held it, and the next page
// counted from the notable card before it: 2 cards after the dismissed one.
test('after a reload, the next page puts its notable card fifteen cards after a notable card the reader dismissed', () => {
  const shown = placeNotableCards(Array.from({ length: 36 }, (_, index) => card(`card-${index}`)), [notable('notable-0'), notable('notable-1')]);
  assert.equal(shown[29].id, 'notable-1');
  const notableAfter = notablePlaceAfterDismissal(shown, 'notable-1', 'notable-1', null);
  const list = shown.filter(paper => paper.id !== 'notable-1');
  // The reader is on the card after it, the thirtieth of the list.
  const { write, restore } = snapshots({ paperId: 'card-28', index: 29 });
  write(list, 3, notableAfter);
  const snapshot = restore()!;
  const page = Array.from({ length: 21 }, (_, index) => card(`page-${index}`));
  const joined = joinFeedPage(snapshot.papers, page, [notable('page-notable-0'), notable('page-notable-1')], {
    reset: false, keepThroughVisible: false, visiblePaperId: 'card-28', notableAfter: snapshot.notableAfter,
  });
  // The cards they met, the dismissed one included, then the list after their card.
  assert.deepEqual(notableMet([...shown.slice(0, 31), ...joined.slice(30)]), [15, 30, 45]);
});

// The re-rank locks the reader's card and the two after it, so a notable
// card one place early among them stayed there: the reader met it fourteenth.
test('a book known at the restore after the reader leaves its place to the next card, so the notable card is still the fifteenth they meet', () => {
  const saved = placeNotableCards(Array.from({ length: 28 }, (_, index) => card(`card-${index}`)), [notable('notable-0')]);
  assert.equal(saved[14].id, 'notable-0');
  // The reader left on the twelfth card; the fourteenth is a book.
  const readerAt = 11;
  const { write, read } = snapshots({ paperId: 'card-11', index: readerAt });
  write(asBooks(saved, new Set(['card-13'])));
  const restored = read()!;
  assert.ok(!ids(restored).includes('card-13'));
  const at = resumeIndex({ papers: restored, savedPaperId: 'card-11', savedIndex: readerAt });
  assert.equal(at, readerAt, 'they come back to their card');
  // The cards they met, then the restored list after their card.
  assert.deepEqual(notableMet([...saved.slice(0, readerAt + 1), ...restored.slice(at + 1)]), [15]);
});

// The snapshot restore runs on every page, and only the feed reports the card
// the reader is on. After a reload on another page, a late Crossref answer
// had no card: the books left and the other cards kept their order, so a
// notable card came one place early, and stayed there when it was among the
// cards the next re-rank locks (the reader's card and the two after it).
test('after a reload on another page, a late book leaves each notable card the fifteenth the reader meets, through the next re-rank', () => {
  const shown = placeNotableCards(Array.from({ length: 43 }, (_, index) => card(`card-${index}`)), ['notable-0', 'notable-1', 'notable-2'].map(notable));
  // FeedContainer stored the reader's place on For You: the twelfth card.
  const readerAt = 11;
  const reader = shown[readerAt].id;
  const { readerCard } = snapshots({ paperId: reader, index: readerAt });
  // The restore stands the card For You opens on in for the reader's.
  const visible = readerCard(shown);
  assert.equal(visible, reader);
  // Crossref answers after the restore: the fourteenth card is a book.
  const answered = dropUnreachedPublications(shown, [{ ...card('card-13'), publicationType: 'book' }], visible);
  assert.ok(!answered.some(paper => paper.id === 'card-13'), 'the book leaves');
  const met = shown.slice(0, readerAt + 1);
  const after = (papers: Paper[]) => papers.slice(papers.findIndex(paper => paper.id === reader) + 1);
  assert.deepEqual(notableMet([...met, ...after(answered)]), [15, 30, 45]);
  // The reader opens the feed, which reports their card, and a long read
  // re-ranks; the ranking stands in as the queue reversed.
  const reRanked = reRankAfterReader(answered, [reader, reader], others => [...others].reverse())!;
  assert.deepEqual(notableMet([...met, ...after([...reRanked.locked, ...reRanked.queue])]), [15, 30, 45]);
});

// The pages after a restore are asked with the exclusions the list's first
// page was asked with, so the corpus's page offsets still line up (#299).
test('a restored snapshot keeps the exclusion snapshot its pages were asked with, as at most 200 ids', () => {
  const storage = memoryStorage();
  const resumeMemory = createFeedResumeMemory({ storage: memoryStorage() });
  const seen = Array.from({ length: 205 }, (_, index) => `seen-${index}`);
  // A stored value is read back as data: an entry that is not an id is dropped.
  const stored = [7, ...seen] as unknown as string[];
  writeFeedSnapshot('test-user', 'cs.AI', { papers: [card('card-0')], page: 1, hasMore: true, excludedIds: stored }, storage);
  assert.deepEqual(readFeedSnapshot('test-user', 'cs.AI', { storage, resumeMemory })?.excludedIds, seen.slice(0, 200));
  writeFeedSnapshot('test-user', 'cs.AI', { papers: [card('card-0')], page: 1, hasMore: true }, storage);
  assert.deepEqual(readFeedSnapshot('test-user', 'cs.AI', { storage, resumeMemory })?.excludedIds, [], 'a snapshot saved without it asks with none');
});

// A stored value is read back as data: a notable place that is not a card id is dropped.
test('a restored snapshot keeps the card before a dismissed notable card only when it is an id', () => {
  const storage = memoryStorage();
  const resumeMemory = createFeedResumeMemory({ storage: memoryStorage() });
  writeFeedSnapshot('test-user', 'cs.AI', { papers: [card('card-0'), card('card-1')], page: 1, hasMore: true, notableAfter: 'card-0' }, storage);
  assert.equal(readFeedSnapshot('test-user', 'cs.AI', { storage, resumeMemory })?.notableAfter, 'card-0');
  const [[key, saved]] = storage.values;
  storage.setItem(key, JSON.stringify({ ...JSON.parse(saved), notableAfter: 7 }));
  assert.equal(readFeedSnapshot('test-user', 'cs.AI', { storage, resumeMemory })?.notableAfter, null);
});

// ENG-188: when the first load of a feed entry fails, the account's last saved
// feed stands in, even past the fifteen minutes that open the feed on it.
test('a failed first load gets the unseen cards of a saved feed too old to open on', () => {
  const storage = memoryStorage();
  const resumeMemory = createFeedResumeMemory({ storage: memoryStorage() });
  const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
  writeFeedSnapshot('test-user', 'cs.AI', { papers: [card('seen'), card('a'), card('b')], page: 1, hasMore: true, savedAt: twoDaysAgo }, storage);
  assert.equal(readFeedSnapshot('test-user', 'cs.AI', { storage, resumeMemory }), null, 'too old to open the feed on');
  const shown = lastVisitCards('test-user', 'cs.AI', paper => paper.id !== 'seen', storage);
  assert.deepEqual(shown && ids(shown.papers), ['a', 'b']);
  assert.equal(shown?.savedAt, twoDaysAgo);
});

test('the last visit\'s cards are only the account\'s own, for the same interests, and not too old', () => {
  const storage = memoryStorage();
  const unseen = () => true;
  assert.equal(lastVisitCards('test-user', 'cs.AI', unseen, storage), null, 'no saved feed keeps the error');
  writeFeedSnapshot('other-user', 'cs.AI', { papers: [card('theirs')], page: 1, hasMore: true }, storage);
  writeFeedSnapshot('test-user', 'math.CO', { papers: [card('other-interests')], page: 1, hasMore: true }, storage);
  assert.equal(lastVisitCards('test-user', 'cs.AI', unseen, storage), null);
  assert.equal(lastVisitCards(null, 'cs.AI', unseen, storage), null);
  writeFeedSnapshot('test-user', 'cs.AI', { papers: [card('old')], page: 1, hasMore: true, savedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }, storage);
  assert.equal(lastVisitCards('test-user', 'cs.AI', unseen, storage), null, 'a week-old feed is not shown');
  writeFeedSnapshot('test-user', 'cs.AI', { papers: [card('seen')], page: 1, hasMore: true }, storage);
  assert.equal(lastVisitCards('test-user', 'cs.AI', paper => paper.id !== 'seen', storage), null, 'a feed the reader has seen whole keeps the error');
});

// ENG-188: a Try again under the last visit's cards that brought no new card
// saved them again with the current time, so a reload opened on them without
// the note, even past their three days; repeated ids said "Papers updated".
// A page whose only new card is notable adds none either: with no other card
// to sit between, the join gives it no place.
test('a load with no new card keeps the last visit\'s date and note through a reload, after a failed Refresh too', t => {
  const day = 24 * 60 * 60 * 1000;
  const savedAt = Date.now() - 2 * day;
  const listed = [card('a'), card('b')];
  // The verifier's case: a Refresh that failed first empties the feed's cache,
  // where the date was read from, and the Try again after it saved today's.
  const failedRefresh = (lastVisit: LastVisit) => lastVisitOnFailedReset({ nothingShown: false, retryDue: false, lastVisit, error: 'FEED_LOAD_FAILED' }).kept;
  const joinPage = (incoming: Paper[]) => joinFeedPage(listed, incoming.filter(paper => !paper._notable), incoming.filter(paper => paper._notable), { reset: false, keepThroughVisible: false, visiblePaperId: 'b', notableAfter: null });
  const before = [['Try again', (lastVisit: LastVisit) => lastVisit], ['a failed Refresh, then Try again', failedRefresh]] as const;
  for (const [steps, beforeTryAgain] of before) {
    const answers = [['empty', []], ['repeated ids', [card('b'), card('a')]], ['only a notable card', [notable('n')]], ['repeated ids and a notable card', [card('b'), notable('n')]]] as const;
    for (const [answer, incoming] of answers) {
      const label = `${steps}, ${answer}`;
      const storage = memoryStorage();
      const resumeMemory = createFeedResumeMemory({ storage: memoryStorage() });
      const shown = beforeTryAgain({ status: 'not-updated', savedAt });
      const joined = joinPage([...incoming]);
      assert.deepEqual(ids(joined), ['a', 'b'], `${label}: the list gains no card`);
      const loaded = loadOverList({ listed, joined, lastVisit: shown });
      assert.deepEqual(lastVisitAfterLoad(shown, loaded.added), { status: 'no-new', savedAt }, `${label}: the note and date stay`);
      writeFeedSnapshot('test-user', 'cs.AI', { papers: listed, page: 1, hasMore: true, savedAt: loaded.savedAt }, storage);
      assert.equal(readFeedSnapshot('test-user', 'cs.AI', { storage, resumeMemory }), null, `${label}: a reload does not open on them as recent`);
      assert.equal(lastVisitCards('test-user', 'cs.AI', () => true, storage)?.savedAt, savedAt, `${label}: they keep their date`);
      const later = t.mock.method(Date, 'now', () => savedAt + 3 * day + 1);
      assert.equal(lastVisitCards('test-user', 'cs.AI', () => true, storage), null, `${label}: they expire three days after they were saved`);
      later.mock.restore();
    }
  }
  const fresh = loadOverList({ listed, joined: joinPage([card('a'), card('x')]), lastVisit: { status: 'not-updated', savedAt } });
  assert.deepEqual(lastVisitAfterLoad({ status: 'not-updated', savedAt }, fresh.added), { status: 'updated' });
  assert.equal(fresh.savedAt, undefined, 'a new card dates the list from this load');
  assert.equal(loadOverList({ listed, joined: listed, lastVisit: { status: null } }).savedAt, undefined, 'outside the last visit a load dates the list as before');
});

test('fresh papers join the last visit\'s cards below the card the reader is on', () => {
  const lastVisit = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => card(id));
  const fresh = ['x', 'y'].map(id => card(id));
  const joined = joinFeedPage(lastVisit, fresh, [], { reset: true, keepThroughVisible: true, visiblePaperId: 'b' });
  assert.deepEqual(ids(joined.slice(0, 4)), ['a', 'b', 'c', 'd'], 'the cards through the reader and the next ones stay in place');
  assert.deepEqual(ids(joined.slice(4)), ['x', 'y']);
});


test('a fresh visit restores unread cached cards without changing pagination or expiry', () => {
  const storage = memoryStorage();
  const resumeMemory = createFeedResumeMemory({ storage: memoryStorage() });
  const savedAt = Date.now() - 60_000;
  writeFeedSnapshot('reader', 'cs.AI', {
    papers: [card('already-viewed'), card('next'), card('later')],
    page: 2, hasMore: true, savedAt, excludedIds: ['prior-page'],
  }, storage);
  saveSeenPaperIds('reader', ['already-viewed'], storage);
  const restored = readFeedSnapshot('reader', 'cs.AI', { storage, resumeMemory });
  assert.deepEqual(restored?.papers.map(paper => paper.id), ['next', 'later']);
  assert.equal(restored?.page, 2);
  assert.equal(restored?.savedAt, savedAt);
  assert.deepEqual(restored?.excludedIds, ['prior-page']);
});

test('reloading the same visit keeps its current card even after it was recorded as viewed', () => {
  const storage = memoryStorage();
  const resumeMemory = createFeedResumeMemory({ storage: memoryStorage() });
  resumeMemory.remember(forYouScrollKey('reader'), { paperId: 'current', index: 1 });
  writeFeedSnapshot('reader', 'cs.AI', { papers: [card('before'), card('current'), card('next')], page: 1, hasMore: true }, storage);
  saveSeenPaperIds('reader', ['before', 'current'], storage);
  const restored = readFeedSnapshot('reader', 'cs.AI', { storage, resumeMemory });
  assert.deepEqual(restored?.papers.map(paper => paper.id), ['before', 'current', 'next']);
  assert.equal(restoredReaderCardId('reader', restored.papers, resumeMemory), 'current');
});

test('fresh visits exclude only their own viewed papers and fetch again when the cache is exhausted', () => {
  const storage = memoryStorage();
  const resumeMemory = createFeedResumeMemory({ storage: memoryStorage() });
  writeFeedSnapshot('reader', 'cs.AI', { papers: [card('only')], page: 1, hasMore: true }, storage);
  saveSeenPaperIds('other-reader', ['only'], storage);
  assert.deepEqual(readFeedSnapshot('reader', 'cs.AI', { storage, resumeMemory })?.papers.map(paper => paper.id), ['only']);
  saveSeenPaperIds('reader', ['only'], storage);
  assert.equal(readFeedSnapshot('reader', 'cs.AI', { storage, resumeMemory }), null);
  assert.equal(resumeMemory.get(forYouScrollKey('reader')).paperId, null);
});
