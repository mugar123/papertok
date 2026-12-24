import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopPaperNotes } from './desktop-reading-cache.ts';
import { clearUserScopedStorage } from './user-scoped-storage.ts';
import { readOwnLists } from './own-lists.ts';

test('Mac notes survive reopening, stay per account, and an oversized replacement cannot leave the old note behind', t => {
  const entries = new Map<string, string>();
  const storage = {
    get length() { return entries.size; },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
  };
  const globals = ['window', 'localStorage', 'paperTokDesktop'] as const;
  const old = globals.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  t.after(() => globals.forEach((name, i) => {
    if (old[i]) Object.defineProperty(globalThis, name, old[i]);
    else Reflect.deleteProperty(globalThis, name);
  }));
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: undefined });
  const first = { note: 'First account', tags: ['saved'] };
  desktopPaperNotes.change('a', 'paper', () => first);
  assert.equal(storage.length, 0, 'the web reader uses its existing storage');

  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  desktopPaperNotes.change('a', 'paper', () => first);
  desktopPaperNotes.change('b', 'paper', () => ({ note: 'Second account', tags: [] }));
  assert.deepEqual(desktopPaperNotes.read('a').get('paper'), first);
  clearUserScopedStorage('a', storage);
  assert.deepEqual([...desktopPaperNotes.read('a')], []);
  assert.deepEqual([...desktopPaperNotes.read('b')], [['paper', { note: 'Second account', tags: [] }]]);
  desktopPaperNotes.change('b', 'paper', () => ({ note: 'x'.repeat(300_000), tags: [] }));
  assert.deepEqual([...desktopPaperNotes.read('b')], []);

  const docs = [{ id: 'partial', data: () => ({ name: 'One local document', paperIds: [] }) }];
  for (const metadata of [{ fromCache: true }, { fromCache: false, hasPendingWrites: true }]) {
    assert.equal(readOwnLists({ metadata, forEach: visit => docs.forEach(visit) }, 'p').authoritative, false);
  }
  assert.deepEqual(readOwnLists({ empty: true, metadata: { fromCache: false }, forEach() {} }, 'p'),
    { lists: [], inLists: new Set(), authoritative: true });
});
