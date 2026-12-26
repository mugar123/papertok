import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropAtSlot, dropItems, inSavedOrder, initialListRowBatch, LIST_ROW_BATCH, filterFolders, filterPapers, initialFilter, moveItems } from './mac-library-model.ts';

test('move only the selected groups that have room, preserving their order', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(moveItems(order, new Set(['a', 'c', 'd']), -1), ['a', 'c', 'd', 'b', 'e']);
  assert.deepEqual(moveItems(order, new Set(['a', 'b', 'e']), 1), ['c', 'a', 'b', 'd', 'e']);
  assert.deepEqual(order, ['a', 'b', 'c', 'd', 'e']);
});

test('folder search includes public and private matches in list order', () => {
  const lists = [
    { id: 'a', name: 'Lab notes' },
    { id: 'b', name: 'Lab papers', publicShareId: 'published' },
    { id: 'c', name: 'Reading', publicShareId: 'shared' },
    { id: 'd', name: 'Old lab', publicShareId: null },
  ];
  assert.deepEqual(filterFolders(lists, ' LAB ').map(list => list.id), ['a', 'b', 'd']);
  assert.deepEqual(filterFolders(lists, '  '), lists);
});

test('notes, tag and text filters intersect without changing the total note count', () => {
  const result = filterPapers(['a', 'b', 'c'], () => undefined, id => ({
    tags: id === 'c' ? ['journal club'] : ['vision'], note: id === 'b' ? '  ' : 'Check training time',
  }), { ...initialFilter, notes: true, tag: 'vision', query: 'TRAINING' });
  assert.deepEqual(result.visible, ['a']);
  assert.equal(result.notes, 2);
  assert.equal(result.tags.get('vision'), 2);
});

test('unknown years stay last in both directions, list order breaks ties', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const paper = (id: string) => id === 'b' ? undefined : { year: id === 'a' ? 2017 : 2015 };
  const sorted = (sort: string) => filterPapers(ids, paper, () => undefined, { ...initialFilter, sort }).visible;
  assert.deepEqual(sorted('Oldest first'), ['c', 'd', 'a', 'b']);
  assert.deepEqual(sorted('Newest first'), ['a', 'c', 'd', 'b']);
  assert.deepEqual(sorted('List order'), ids);
});

test('drop a selection as one block in list order, regardless of click order', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  const selected = new Set(['d', 'b']);
  assert.deepEqual(dropItems(order, selected, { target: 'e', after: true }), ['a', 'c', 'e', 'b', 'd']);
  assert.deepEqual(dropItems(order, selected, { target: 'a', after: false }), ['b', 'd', 'a', 'c', 'e']);
  assert.deepEqual(dropItems(order, selected, { target: 'd', after: false }), order);
  assert.deepEqual(dropItems(order, selected, { target: 'gone', after: true }), order);
  assert.deepEqual(order, ['a', 'b', 'c', 'd', 'e']);
});

test('a saved order cannot restore deleted items or hide new ones', () => {
  const ids = ['new', 'a', 'b', 'recent'];
  assert.deepEqual(inSavedOrder(ids, ['b', 'gone', 'a'], id => id), ['b', 'a', 'new', 'recent']);
  assert.deepEqual(ids, ['new', 'a', 'b', 'recent']);
});

test('live slots place the group on the far side of the last neighbour crossed', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  const selected = new Set(['b', 'd']);
  const preview = (source: string, slot: number) => {
    const position = dropAtSlot(order, selected, source, slot);
    return position ? dropItems(order, selected, position) : order;
  };
  assert.deepEqual(preview('b', 1), order);
  assert.deepEqual(preview('d', 0), ['b', 'd', 'a', 'c', 'e']);
  assert.deepEqual(preview('b', 4), ['a', 'c', 'e', 'b', 'd']);
  assert.deepEqual(preview('d', 2), ['a', 'b', 'd', 'c', 'e']);
  assert.deepEqual(preview('b', 2), ['a', 'c', 'b', 'd', 'e']);
  assert.deepEqual(preview('b', 3), ['a', 'c', 'b', 'd', 'e']);
});

test('desktop initial list row batch covers tall viewports while keeping a safe floor', () => {
  assert.equal(initialListRowBatch(undefined), LIST_ROW_BATCH);
  assert.equal(initialListRowBatch(0), LIST_ROW_BATCH);
  assert.ok(initialListRowBatch(900) >= 18);
  assert.ok(initialListRowBatch(1440) >= 25);
});
