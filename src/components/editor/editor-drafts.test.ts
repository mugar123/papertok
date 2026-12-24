import assert from 'node:assert/strict';
import test from 'node:test';
import { forgetEditorDrafts, readEditorDrafts, writeEditorDrafts } from './editor-drafts.ts';

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  };
}

test('unsaved edits come back for the same account, paper and project, and for no other', () => {
  const storage = memoryStorage();
  const drafts = { 'main.tex': { revision: 'r3', text: '\\section{Draft}', asides: ['\\section{Older}'] } };
  assert.equal(writeEditorDrafts('alice', 'arxiv:1', 'p1', drafts, storage), true);
  assert.deepEqual(readEditorDrafts('alice', 'arxiv:1', 'p1', storage), drafts);
  assert.deepEqual(readEditorDrafts('bob', 'arxiv:1', 'p1', storage), {}, 'another account on this Mac');
  assert.deepEqual(readEditorDrafts('alice', 'arxiv:2', 'p1', storage), {}, 'another paper');
  assert.deepEqual(readEditorDrafts('alice', 'arxiv:1', 'p2', storage), {}, 'a project that replaced this one');
});

test('saving every file removes that paper’s kept drafts and leaves other papers’', () => {
  const storage = memoryStorage();
  writeEditorDrafts('alice', 'arxiv:1', 'p1', { 'main.tex': { revision: 'r3', text: 'x', asides: [] } }, storage);
  writeEditorDrafts('alice', 'arxiv:2', 'p9', { 'main.tex': { revision: 'r1', text: 'y', asides: [] } }, storage);
  assert.equal(writeEditorDrafts('alice', 'arxiv:1', 'p1', {}, storage), true);
  assert.deepEqual(readEditorDrafts('alice', 'arxiv:1', 'p1', storage), {});
  assert.deepEqual(readEditorDrafts('alice', 'arxiv:2', 'p9', storage), { 'main.tex': { revision: 'r1', text: 'y', asides: [] } });
  assert.equal(writeEditorDrafts('alice', 'arxiv:2', 'p9', {}, storage), true);
  assert.equal(storage.items.size, 0);
});

test('drafts that cannot be kept say so, and malformed records read as none', () => {
  const storage = memoryStorage();
  assert.equal(writeEditorDrafts('alice', 'arxiv:1', 'p1', { 'main.tex': { revision: 'r1', text: 'x'.repeat(100), asides: [] } }, storage, 50), false);
  const full = { ...memoryStorage(), setItem: () => { throw new Error('QuotaExceededError'); } };
  assert.equal(writeEditorDrafts('alice', 'arxiv:1', 'p1', { 'main.tex': { revision: 'r1', text: 'x', asides: [] } }, full), false);
  for (const [key] of storage.items) storage.items.delete(key);
  writeEditorDrafts('alice', 'arxiv:1', 'p1', { 'main.tex': { revision: 'r1', text: 'x', asides: [] } }, storage);
  const [key] = [...storage.items.keys()];
  storage.items.set(key, JSON.stringify({ 'arxiv:1': { projectId: 'p1', files: { 'main.tex': { revision: 1 }, 'ok.tex': { revision: 'r2', text: null, asides: ['y'] } } } }));
  assert.deepEqual(readEditorDrafts('alice', 'arxiv:1', 'p1', storage), { 'ok.tex': { revision: 'r2', text: null, asides: ['y'] } });
  storage.items.set(key, '{not json');
  assert.deepEqual(readEditorDrafts('alice', 'arxiv:1', 'p1', storage), {});
});

test('a deleted account’s drafts stay deleted: a write still on its way afterwards keeps nothing', () => {
  const storage = memoryStorage();
  writeEditorDrafts('carol', 'arxiv:1', 'p1', { 'main.tex': { revision: 'r1', text: 'x', asides: [] } }, storage);
  forgetEditorDrafts('carol', storage);
  assert.equal(writeEditorDrafts('carol', 'arxiv:1', 'p1', { 'main.tex': { revision: 'r1', text: 'late', asides: [] } }, storage), false);
  assert.deepEqual(readEditorDrafts('carol', 'arxiv:1', 'p1', storage), {});
  assert.equal(writeEditorDrafts('dave', 'arxiv:1', 'p1', { 'main.tex': { revision: 'r1', text: 'y', asides: [] } }, storage), true, 'other accounts keep writing');
});
