import test from 'node:test';
import assert from 'node:assert/strict';
import type { Paper, PaperFollowMatch } from '../models/paper.ts';
import { mergeDeferredSources } from './feed-deferred-sources.ts';

const paper = (id: string, fields: Partial<Paper> = {}): Paper => ({
  id, title: id, abstract: '', authors: [], sources: { primary: 'openalex', enrichedBy: [] }, ...fields,
});
const ids = (papers: Paper[]) => papers.map(paper => paper.id);
const author: PaperFollowMatch = { type: 'author', canonicalId: 'A1', displayName: 'First author' };
const topic: PaperFollowMatch = { type: 'topic', canonicalId: 'T1', displayName: 'First topic' };
const noRank = () => { throw new Error('No new paper should trigger ranking'); };

test('late papers rank with the unread queue while the visible card and lookahead stay fixed', () => {
  const current = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => paper(id));
  const merged = mergeDeferredSources(current, [paper('late')], {
    isAvailable: () => true,
    visiblePaperId: 'b',
    rank: (papers, locked) => {
      assert.deepEqual(ids(locked), ['a', 'b', 'c', 'd']);
      assert.deepEqual(ids(papers), ['late', 'e', 'f']);
      return [...papers].reverse();
    },
  });
  assert.deepEqual(ids(merged), ['a', 'b', 'c', 'd', 'f', 'e', 'late']);
  assert.equal(merged[1], current[1]);
  assert.deepEqual(ids(current), ['a', 'b', 'c', 'd', 'e', 'f']);
});

test('late duplicates merge evidence and follow provenance without replacing the main record or shuffling', () => {
  const main = paper('main', {
    title: 'Main title', abstract: 'Main abstract', citationCount: 7,
    _type: 'exploit', _semanticScore: 0.8, _followedEntityMatches: [author],
    corpusUpdatedAt: 1,
    acceptedConference: { id: 'old', label: 'Old conference', evidence: 'openreview' },
  });
  const late = paper('main', {
    title: 'Other title', abstract: 'Other abstract', citationCount: 99,
    _type: 'followed', _semanticScore: 0.1, _followedEntityMatches: [topic, author],
    corpusUpdatedAt: 2, studyType: 'meta-analysis',
  });
  const merged = mergeDeferredSources([main], [late, late], {
    isAvailable: () => false, visiblePaperId: 'main', rank: noRank,
  });
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0], paper('main', {
    title: 'Main title', abstract: 'Main abstract', citationCount: 7,
    _type: 'exploit', _semanticScore: 0.8,
    studyType: 'meta-analysis', trialRegistration: undefined,
    trialRegistrationSource: undefined, corpusUpdatedAt: 2,
    _followedEntityMatches: [author, topic],
  }));
  assert.equal(Object.hasOwn(merged[0], 'acceptedConference'), false);
});

test('new late duplicates keep their first scoring source and collect evidence once', () => {
  const incoming = [
    paper('late', { _type: 'followed', _semanticScore: 0.6, _followedEntityMatches: [author] }),
    paper('late', { _type: 'exploration', _semanticScore: 0.9, studyType: 'systematic-review', _followedEntityMatches: [topic] }),
  ];
  const merged = mergeDeferredSources([paper('main')], incoming, {
    isAvailable: () => true, visiblePaperId: 'main', rank: papers => papers,
  });
  assert.deepEqual(ids(merged), ['main', 'late']);
  assert.equal(merged[1]._type, 'followed');
  assert.equal(merged[1]._semanticScore, 0.6);
  assert.equal(merged[1].studyType, 'systematic-review');
  assert.deepEqual(merged[1]._followedEntityMatches, [author, topic]);
  assert.equal(incoming[0].studyType, undefined);
});

test('dismissed, saved or already seen incoming cards do not trigger a shuffle', () => {
  const current = [paper('main')];
  const merged = mergeDeferredSources(current, ['dismissed', 'saved', 'seen'].map(id => paper(id)), {
    isAvailable: () => false, visiblePaperId: 'main', rank: noRank,
  });
  assert.equal(merged, current);
  assert.deepEqual(ids(merged), ['main']);
});

test('late additions preserve the existing notable slots in the unread queue', () => {
  const current = ['a', 'b', 'c', 'd', 'notable', 'e'].map(id => paper(id, id === 'notable' ? { _notable: true } : {}));
  const merged = mergeDeferredSources(current, [paper('late')], {
    isAvailable: () => true, visiblePaperId: 'a',
    rank: papers => [...papers].reverse(),
  });
  assert.deepEqual(ids(merged), ['a', 'b', 'c', 'e', 'notable', 'd', 'late']);
  assert.equal(merged[4], current[4]);
});

test('an unchanged duplicate or an empty late answer keeps the original list', () => {
  const current = [paper('main')];
  for (const incoming of [[], [paper('main')]]) {
    assert.equal(mergeDeferredSources(current, incoming, {
      isAvailable: () => true, visiblePaperId: 'main', rank: noRank,
    }), current);
  }
});

test('late additions fill new notable places from the main page spares without moving existing places', () => {
  const main = Array.from({ length: 15 }, (_, i) => paper(`main-${i}`));
  const notable = Array.from({ length: 5 }, (_, i) => paper(`notable-${i}`, { _notable: true }));
  const current = [...main.slice(0, 9), notable[0], ...main.slice(9)];
  const incoming = Array.from({ length: 8 }, (_, i) => paper(`late-${i}`));
  const merged = mergeDeferredSources(current, incoming, {
    isAvailable: () => true, visiblePaperId: main[0].id,
    rank: papers => papers, notable, every: 10,
  });
  assert.equal(merged.length, 25);
  assert.deepEqual(merged.filter(p => p._notable).map(p => p.id), ['notable-0', 'notable-1']);
  assert.equal(merged[9], notable[0]);
  assert.equal(merged[19], notable[1]);
  assert.deepEqual(merged.slice(0, 3), main.slice(0, 3));
  assert.equal(new Set(merged.map(p => p.id)).size, 25);
});

test('two exploration papers retain the first page cadence when it opens another notable slot', () => {
  const main = Array.from({ length: 15 }, (_, i) => paper(`main-${i}`));
  const notable = Array.from({ length: 5 }, (_, i) => paper(`notable-${i}`, { _notable: true }));
  const current = [
    ...main.slice(0, 4), notable[0], ...main.slice(4, 8), notable[1],
    ...main.slice(8, 12), notable[2], ...main.slice(12),
  ];
  const merged = mergeDeferredSources(current, [paper('explore-a'), paper('explore-b')], {
    isAvailable: () => true, visiblePaperId: main[0].id,
    rank: papers => papers, notable, every: 5,
  });
  assert.equal(merged.length, 21);
  assert.deepEqual(merged.filter(p => p._notable).map(p => p.id), ['notable-0', 'notable-1', 'notable-2', 'notable-3']);
  for (const index of [4, 9, 14]) assert.equal(merged[index], current[index]);
  assert.equal(merged[19], notable[3]);
});

test('a follow duplicate of a spare notable cannot enter as an ordinary card', () => {
  const main = Array.from({ length: 15 }, (_, i) => paper(`main-${i}`));
  const notable = Array.from({ length: 5 }, (_, i) => paper(`notable-${i}`, { _notable: true, _type: 'exploit' }));
  const current = [...main.slice(0, 9), notable[0], ...main.slice(9)];
  const follow = paper('notable-1', { _type: 'followed', _followedEntityMatches: [author] });
  const options = { isAvailable: () => true, visiblePaperId: main[0].id, rank: (papers: Paper[]) => papers, notable, every: 10 };
  assert.equal(mergeDeferredSources(current, [follow], options), current);
  const merged = mergeDeferredSources(current, [follow, ...['a', 'b', 'c'].map(id => paper(id))], options);
  assert.equal(merged.length, 20);
  assert.equal(merged[19].id, 'notable-1');
  assert.equal(merged[19]._notable, true);
  assert.equal(merged[19]._type, 'exploit');
  assert.deepEqual(merged[19]._followedEntityMatches, [author]);
  assert.equal(merged.filter(p => p.id === 'notable-1').length, 1);
});
