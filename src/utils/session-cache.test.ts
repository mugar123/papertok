import test from 'node:test';
import assert from 'node:assert/strict';

import { createSessionCache } from './session-cache.ts';

test('stores and returns values by key', () => {
  const cache = createSessionCache();
  cache.set('a', 1);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('missing'), undefined);
});

test('evicts the least recently used entry past maxEntries', () => {
  const cache = createSessionCache({ maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.get('a');       // 'a' is now the fresher of the two
  cache.set('c', 3);    // evicts 'b', not 'a'
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 3);
});

test('set refreshes recency and replaces the value', () => {
  const cache = createSessionCache({ maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('a', 10);   // refreshed: 'b' is now the oldest
  cache.set('c', 3);
  assert.equal(cache.get('a'), 10);
  assert.equal(cache.get('b'), undefined);
});

test('delete and clear remove entries', () => {
  const cache = createSessionCache();
  cache.set('a', 1);
  cache.delete('a');
  assert.equal(cache.get('a'), undefined);
  cache.set('b', 2);
  cache.clear();
  assert.equal(cache.get('b'), undefined);
});

test('preserves falsy and null cached values as hits distinct from undefined misses and refreshes recency', () => {
  const cache = createSessionCache<number | boolean | null>({ maxEntries: 2 });
  cache.set('negative', null);
  cache.set('zero', 0);
  assert.equal(cache.get('negative'), null);
  cache.set('flag', false);
  assert.equal(cache.get('negative'), null);
  assert.equal(cache.get('zero'), undefined);
  assert.equal(cache.get('flag'), false);
});

test('a size budget evicts cold entries first and keeps other values when one item cannot fit', () => {
  const cache = createSessionCache<string>({ budget: { limit: 9, measure: (text, key) => text.length + key.length } });
  cache.set('a', '12');
  cache.set('b', '34');
  cache.set('c', '56');
  assert.equal(cache.get('a'), '12');
  cache.set('d', '7890');
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), undefined);
  assert.equal(cache.get('a'), '12');
  cache.set('a', 'oversized');
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('d'), '7890');
});

test('replacing, deleting and clearing budgeted values returns their space', () => {
  const cache = createSessionCache<string>({ budget: { limit: 4, measure: text => text.length } });
  cache.set('a', '1234');
  cache.set('a', '12');
  cache.set('b', '34');
  assert.equal(cache.get('a'), '12');
  cache.deleteWhere(key => key === 'a');
  cache.set('c', '56');
  assert.equal(cache.get('b'), '34');
  cache.clear();
  cache.set('d', '7890');
  assert.equal(cache.get('d'), '7890');
});
