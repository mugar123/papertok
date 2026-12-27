import assert from 'node:assert/strict';
import test from 'node:test';
import type { OpenAlexAuthor } from '../../services/adapters/open-alex-types.ts';
import { directoryOrder } from './directory-order.ts';

const authors: OpenAlexAuthor[] = [
  { id: 'A1', display_name: 'Zoe', cited_by_count: 70, h_index: 3 },
  { id: 'A2', display_name: 'Bea', cited_by_count: 50, summary_stats: { h_index: 5 } },
  { id: 'A3', display_name: 'Ada', cited_by_count: 30, h_index: 3 },
];

test('one OpenAlex page keeps the existing labels and provider order, including after a local sort', () => {
  const initial = directoryOrder(authors, 'citations', 'en', false);
  assert.deepEqual(initial.items.map(item => item.label), ['Most cited', 'H-index', 'Name']);
  assert.equal(initial.value, 'citations');
  assert.deepEqual(directoryOrder(authors, 'index', 'en', false).rows.map(a => a.id), ['A2', 'A1', 'A3']);
  assert.deepEqual(directoryOrder(authors, 'name', 'en', false).rows.map(a => a.id), ['A3', 'A2', 'A1']);
  assert.deepEqual(directoryOrder(authors, 'matches', 'en', false).rows.map(a => a.id), ['A1', 'A2', 'A3']);
});

test('Crossref preserves the most matches first even when another author has more citations', () => {
  const fallback = [
    { id: 'C1', display_name: 'Zoe', source: 'crossref', works_count: 4, cited_by_count: 10, h_index: null },
    { id: 'C2', display_name: 'Ada', source: 'crossref', works_count: 1, cited_by_count: 80, h_index: null },
  ];
  for (const previous of ['citations', 'index', 'matches']) {
    const result = directoryOrder(fallback, previous, 'en', false);
    assert.deepEqual(result.items.map(item => item.label), ['Matching publications', 'Name']);
    assert.equal(result.value, 'matches');
    assert.deepEqual(result.rows.map(a => a.id), ['C1', 'C2']);
  }
  assert.deepEqual(directoryOrder(fallback, 'name', 'en', false).rows.map(a => a.id), ['C2', 'C1']);
});

test('only local choices describe the loaded subset and include newly loaded authors in the order', () => {
  const first = directoryOrder(authors.slice(0, 2), 'name', 'en', true);
  assert.deepEqual(first.items.map(item => item.label), ['Most cited', 'H-index (2 loaded)', 'Name (2 loaded)']);
  assert.deepEqual(first.rows.map(a => a.id), ['A2', 'A1']);
  const next = directoryOrder(authors, first.value, 'en', true);
  assert.equal(next.items.find(item => item.value === next.value)?.label, 'Name (3 loaded)');
  assert.deepEqual(next.rows.map(a => a.id), ['A3', 'A2', 'A1']);
});

test('a missing index does not offer a sort, while a measured zero sorts ahead of unknown values', () => {
  const missing = { id: 'A4', display_name: 'Ben', h_index: null };
  const zero = { id: 'A5', display_name: 'Jim', h_index: 0 };
  const unknown = directoryOrder([missing], 'index', 'en', false);
  assert.deepEqual(unknown.items.map(item => item.value), ['citations', 'name']);
  assert.equal(unknown.value, 'citations');
  assert.deepEqual(directoryOrder([missing, zero], 'index', 'en', false).rows.map(a => a.id), ['A5', 'A4']);
  assert.deepEqual(directoryOrder([], 'index', 'en', false).items.map(item => item.label), ['Sort authors']);
});

test('journal authors default to most papers in the journal and scope local citation sorting to loaded rows', () => {
  const journalAuthors: OpenAlexAuthor[] = [
    { id: 'A1', display_name: 'Prolific Low-Cite', cited_by_count: 42, h_index: 3 },
    { id: 'A2', display_name: 'Less Frequent High-Cite', cited_by_count: 224_498, h_index: 150 },
    { id: 'A3', display_name: 'Unknown Cite', h_index: null },
  ];
  const initial = directoryOrder(journalAuthors, 'publications', 'en', true, 'journal-papers');
  assert.equal(initial.value, 'publications');
  assert.deepEqual(initial.items.map(item => item.label), [
    'Most papers in this journal',
    'Most cited (3 loaded)',
    'H-index (3 loaded)',
    'Name (3 loaded)',
  ]);
  assert.deepEqual(initial.rows.map(a => a.id), ['A1', 'A2', 'A3'], 'keeps journal publication-count order');
  const byCitations = directoryOrder(journalAuthors, 'citations', 'en', true, 'journal-papers');
  assert.equal(byCitations.value, 'citations');
  assert.deepEqual(byCitations.rows.map(a => a.id), ['A2', 'A1', 'A3'], 'sorts loaded rows by citations with unknown last');
});
