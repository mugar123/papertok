import type { Paper } from '../models/paper.ts';
import type { OwnList } from '../utils/own-lists.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { prefetchOwnList, type OwnListPrefetchDeps } from './own-list-prefetch.ts';
import { listPaperNeedsRead } from '../utils/list-paper-copies.ts';
import { ownListsCache, readListPapers, rememberOwnLists, reviseOwnLists, savedAnswered } from '../utils/profile-session-caches.ts';

const copy = (id: string, title: string): Partial<Paper> => ({ id, title, year: 2024, authors: ['Ada Lovelace'] });

function fakeDeps(uid: string, { list, copies = {}, signedIn = () => uid }: { list: OwnList | null | Error; copies?: Record<string, Partial<Paper>>; signedIn?: () => string }) {
  const asked: { lists: string[]; papers: string[][] } = { lists: [], papers: [] };
  const deps: OwnListPrefetchDeps = {
    readList: (_uid, listId) => {
      asked.lists.push(listId);
      return list instanceof Error ? Promise.reject(list) : Promise.resolve(list);
    },
    readSavedCopies: (_uid, paperIds) => {
      asked.papers.push(paperIds);
      return Promise.resolve({ papers: Object.fromEntries(paperIds.filter(id => copies[id]).map(id => [id, copies[id]])), answered: paperIds });
    },
    currentUid: signedIn,
  };
  return { deps, asked };
}

test('a recent folder goes straight to its saved papers, but an agent write still refreshes membership', async () => {
  const uid = 'prefetch-recent';
  rememberOwnLists(uid, [{ id: 'notes', paperIds: ['one'] }]);
  const { deps, asked } = fakeDeps(uid, { list: { id: 'notes', paperIds: ['two'] } });
  await prefetchOwnList(uid, 'notes', { deps });
  assert.deepEqual(asked.lists, []);
  assert.deepEqual(asked.papers, [['one']]);
  await prefetchOwnList(uid, 'notes', { deps, fresh: true });
  assert.deepEqual(asked.lists, ['notes']);
  assert.deepEqual(ownListsCache.get(uid)?.[0].paperIds, ['two']);
});

test('a prefetched list and its papers are what the lists page opens with, without another read', async () => {
  const uid = 'prefetch-u1';
  reviseOwnLists(uid, [{ id: 'old', name: 'Kept', paperIds: [] }]);
  const list: OwnList = { id: 'agent', name: 'Where attention came from', paperIds: ['arxiv:1706.03762', 'arxiv:1409.0473'] };
  const { deps, asked } = fakeDeps(uid, { list, copies: { 'arxiv:1706.03762': copy('arxiv:1706.03762', 'Attention Is All You Need'), 'arxiv:1409.0473': copy('arxiv:1409.0473', 'Neural Machine Translation') } });

  await prefetchOwnList(uid, 'agent', { deps });

  assert.deepEqual(ownListsCache.get(uid)?.map(held => held.id), ['old', 'agent']);
  assert.deepEqual(asked.papers, [['arxiv:1706.03762', 'arxiv:1409.0473']]);
  const papers = readListPapers(uid) ?? {};
  assert.equal(papers['arxiv:1706.03762']?.title, 'Attention Is All You Need');
  for (const paperId of list.paperIds!) assert.equal(listPaperNeedsRead([papers[paperId]], savedAnswered(uid, paperId)), false);
});

test('papers added to a list the session holds replace its copy, and copies already held are not read again', async () => {
  const uid = 'prefetch-u2';
  reviseOwnLists(uid, [{ id: 'reading', name: 'Reading', paperIds: ['arxiv:1706.03762'] }]);
  const first = fakeDeps(uid, { list: { id: 'reading', name: 'Reading', paperIds: ['arxiv:1706.03762'] }, copies: { 'arxiv:1706.03762': copy('arxiv:1706.03762', 'Attention Is All You Need') } });
  await prefetchOwnList(uid, 'reading', { deps: first.deps, fresh: true });

  const second = fakeDeps(uid, { list: { id: 'reading', name: 'Reading', paperIds: ['arxiv:1706.03762', 'arxiv:1810.04805'] }, copies: { 'arxiv:1810.04805': copy('arxiv:1810.04805', 'BERT') } });
  await prefetchOwnList(uid, 'reading', { deps: second.deps, fresh: true });

  assert.deepEqual(ownListsCache.get(uid)?.map(held => held.paperIds), [['arxiv:1706.03762', 'arxiv:1810.04805']]);
  assert.deepEqual(second.asked.papers, [['arxiv:1810.04805']]);
});

test('two calls for one list share its read', async () => {
  const uid = 'prefetch-u3';
  const { deps, asked } = fakeDeps(uid, { list: { id: 'l', name: 'L', paperIds: [] } });
  await Promise.all([prefetchOwnList(uid, 'l', { deps }), prefetchOwnList(uid, 'l', { deps })]);
  assert.deepEqual(asked.lists, ['l']);
});

test('a failed read, a missing list or another account leaves the caches as they were, and a later call asks again', async () => {
  const uid = 'prefetch-u4';
  reviseOwnLists(uid, [{ id: 'kept', name: 'Kept', paperIds: [] }]);
  const failed = fakeDeps(uid, { list: new Error('unavailable') });
  await prefetchOwnList(uid, 'agent', { deps: failed.deps });
  const missing = fakeDeps(uid, { list: null });
  await prefetchOwnList(uid, 'agent', { deps: missing.deps });
  const switched = fakeDeps(uid, { list: { id: 'agent', name: 'Agent', paperIds: ['arxiv:1706.03762'] }, signedIn: () => 'someone-else' });
  await prefetchOwnList(uid, 'agent', { deps: switched.deps });

  assert.deepEqual(ownListsCache.get(uid)?.map(held => held.id), ['kept']);
  assert.deepEqual([failed.asked.lists, missing.asked.lists, switched.asked.lists], [['agent'], ['agent'], ['agent']]);
  assert.deepEqual(switched.asked.papers, []);
});

test('a list read a moment ago is not read again on the next hover, and a second write reads after the read the first one started', async () => {
  const uid = 'prefetch-u5';
  let clock = 1_000;
  const now = () => clock;
  const { deps, asked } = fakeDeps(uid, { list: { id: 'l', name: 'L', paperIds: [] } });
  await prefetchOwnList(uid, 'l', { deps, now });
  clock += 5_000;
  await prefetchOwnList(uid, 'l', { deps, now });
  assert.deepEqual(asked.lists, ['l']);

  const firstWrite = prefetchOwnList(uid, 'l', { deps, now, fresh: true });
  const secondWrite = prefetchOwnList(uid, 'l', { deps, now, fresh: true });
  await Promise.all([firstWrite, secondWrite]);
  assert.deepEqual(asked.lists, ['l', 'l', 'l']);
});
