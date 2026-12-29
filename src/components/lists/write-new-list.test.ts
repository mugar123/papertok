import test from 'node:test';
import assert from 'node:assert/strict';
import { toast } from 'sonner';
import { forgetAccountToasts } from '../ui/toast.ts';
import { mergeCreatedLists, type OwnList } from '../../utils/own-lists.ts';
import { writeNewList } from './write-new-list.ts';

globalThis.requestAnimationFrame ??= callback => Number(setTimeout(() => callback(0), 0));
const newList = () => ({ id: 'list_1', name: 'Reading group', paperIds: [] as string[] });
const notices = () => toast.getToasts().flatMap(item => 'title' in item ? [[item.type, item.title, item.description]] : []);
test.beforeEach(() => { forgetAccountToasts('reader'); });
test.afterEach(() => { toast.dismiss(); });

test('a failed create reaches the dialog instead of ending in the console', async () => {
  const published: string[] = [];
  await assert.rejects(writeNewList(newList(), {
    isPublic: true,
    write: () => Promise.reject(new Error('permission-denied')),
    publish: () => { published.push('list_1'); return Promise.resolve({ shareId: 'share-1' }); },
    current: () => true,
  }), /permission-denied/);
  assert.deepEqual(published, [], 'a list that was never written is never published');
  assert.deepEqual(notices(), []);
});

test('a public list that fails to publish is created, stays private, and the owner is told', async t => {
  const list = newList();
  const failures: unknown[] = [];
  t.mock.method(console, 'error', (_message: string, error: unknown) => { failures.push(error); });
  const publishError = new Error('worker unreachable');
  await writeNewList(list, {
    isPublic: true,
    write: () => Promise.resolve(),
    publish: () => Promise.reject(publishError),
    current: () => true,
  });
  assert.deepEqual(failures, [publishError]);
  assert.deepEqual(notices().map(([, title]) => title), ['List created, but still private']);
  assert.deepEqual(list, { id: 'list_1', name: 'Reading group', paperIds: [] });
});

test('a public list that publishes carries its share id', async () => {
  const list: ReturnType<typeof newList> & { publicShareId?: string; publicSyncedAt?: Date } = newList();
  const written: string[] = [];
  await writeNewList(list, {
    isPublic: true,
    write: (entry) => { written.push(entry.id); return Promise.resolve(); },
    publish: () => Promise.resolve({ shareId: 'share-1' }),
    current: () => true,
  });
  assert.deepEqual(written, ['list_1']);
  assert.equal(list.publicShareId, 'share-1');
  assert.ok(list.publicSyncedAt instanceof Date);
  assert.deepEqual(notices(), [['success', 'List created', 'Reading group']]);
});

test('a read between creation and publication keeps its papers and gains the confirmed link', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const list: OwnList & { name: string } = newList();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let publishing!: () => void;
  const started = new Promise<void>(resolve => { publishing = resolve; });
  const result = writeNewList(list, {
    isPublic: true,
    current: () => true,
    write: async () => {},
    publish: async () => { publishing(); await held; return { shareId: 'live-link' }; },
  });
  await started;
  // Returning to My lists or opening Save and organize can read the first
  // write while the public document is still being published.
  const snapshot = { ...list, name: 'Renamed', paperIds: ['p1'], color: 'blue' };
  assert.equal(snapshot.publicShareId, undefined);
  release();
  assert.equal(await result, true);
  const merged = mergeCreatedLists([snapshot], [list]);
  assert.deepEqual(merged, [{ ...snapshot, publicShareId: 'live-link', publicSyncedAt: list.publicSyncedAt }]);
  assert.equal(snapshot.publicShareId, undefined);
  assert.equal(mergeCreatedLists(merged, [list]), merged);
});

test('a publish response with no share ID cannot confirm a public list', async t => {
  t.mock.method(console, 'error', () => {});
  const list = newList();
  const created = await writeNewList(list, {
    isPublic: true, current: () => true, write: async () => {}, publish: async () => ({}),
  });
  assert.equal(created, true);
  assert.deepEqual(list, newList());
  assert.deepEqual(notices().map(([, title]) => title), ['List created, but still private']);
});

test('a private list is written and never published', async () => {
  const calls: string[] = [];
  await writeNewList(newList(), {
    isPublic: false,
    write: () => { calls.push('write'); return Promise.resolve(); },
    publish: () => { calls.push('publish'); return Promise.resolve({ shareId: 'share-1' }); },
    current: () => true,
  });
  assert.deepEqual(calls, ['write']);
  assert.deepEqual(notices(), [['success', 'List created', 'Reading group']]);
  forgetAccountToasts('next-reader');
  assert.deepEqual(notices(), []);
});

test('a late private list write cannot update another reader’s library', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let uid = 'reader';
  const accepted = writeNewList(newList(), {
    isPublic: false,
    current: () => uid === 'reader',
    write: () => pending,
    publish: async () => assert.fail('A private list was published'),
  });
  uid = 'next-reader';
  forgetAccountToasts(uid);
  release();
  assert.equal(await accepted, false);
  assert.deepEqual(notices(), []);
});

test('a replaced session never publishes or adds the previous reader’s list, even after signing back in', async () => {
  const published: string[] = [];
  const accepted = await writeNewList(newList(), {
    isPublic: true,
    current: () => true,
    write: async () => { forgetAccountToasts(null); forgetAccountToasts('reader'); },
    publish: async () => { published.push('list_1'); return { shareId: 'share-1' }; },
  });
  assert.deepEqual(published, []);
  assert.equal(accepted, false);
  assert.deepEqual(notices(), []);
});

for (const fails of [false, true]) {
  test(`an account change during publication discards its ${fails ? 'error' : 'success'}`, async () => {
    let active = true;
    const list = newList();
    const accepted = await writeNewList(list, {
      isPublic: true,
      current: () => active,
      write: async () => {},
      publish: async () => {
        active = false;
        if (fails) throw new Error('offline');
        return { shareId: 'share-1' };
      },
    });
    assert.equal(accepted, false);
    assert.deepEqual(list, newList());
    assert.deepEqual(notices(), []);
  });
}
