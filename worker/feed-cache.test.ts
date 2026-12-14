import assert from 'node:assert/strict';
import test from 'node:test';
import { FeedCache } from './feed-cache.ts';

test('the cache evicts least recently used entries by bytes', () => {
  const cache = new FeedCache<string, string>(10);
  cache.set('a', 'first', 3, 100);
  cache.set('b', 'second', 5, 100);
  assert.equal(cache.get('a', 0), 'first');
  cache.set('c', 'third', 7, 100);
  assert.equal(cache.get('b', 0), undefined);
  assert.equal(cache.get('a', 0), 'first');
  assert.equal(cache.get('c', 0), 'third');

  cache.set('c', 'smaller', 2, 100);
  cache.set('d', 'fourth', 5, 100);
  cache.set('e', 'over budget', 11, 100);
  assert.equal(cache.get('e', 0), undefined);
  assert.equal(cache.get('a', 0), 'first');
  assert.equal(cache.get('c', 0), 'smaller');
  assert.equal(cache.get('d', 0), 'fourth');
});

test('reading a cache entry does not extend its expiration', () => {
  const cache = new FeedCache<number, string>(10);
  cache.set(1, 'first', 10, 100);
  assert.equal(cache.get(1, 99), 'first');
  assert.equal(cache.get(1, 100), undefined);
  cache.set(2, 'second', 10, 200);
  assert.equal(cache.get(2, 100), 'second');
});
