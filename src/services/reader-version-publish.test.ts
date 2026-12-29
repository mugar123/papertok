import test from 'node:test';
import assert from 'node:assert/strict';
import type { EditorReaderPublished, EditorScope, EditorStagedPublication } from '../models/latex-editor.ts';
import type { FullText } from '../utils/full-text.ts';
import { addReaderVersion, readerBaseBuild } from './reader-version-publish.ts';
import { ReaderPublicationError } from './latex-editor.ts';

const scope: EditorScope = { uid: 'ada', paperKey: 'YXJ4aXY6MTcwNi4wMzc2Mg' };
const stagingId = 'c'.repeat(64);
const buildId = 'b'.repeat(64);
const built: EditorReaderPublished = { buildId, builtAt: '', sourceRevision: 'current', currentSourceRevision: 'current', rootFile: 'main.tex', source: 'arxiv', stale: false, textAvailable: true };

function fakeEditor(result: EditorReaderPublished | Error = built) {
  const calls: { scope: EditorScope; publication: EditorStagedPublication }[] = [];
  return {
    calls,
    publishReaderStaged: (received: EditorScope, publication: EditorStagedPublication) => {
      calls.push({ scope: received, publication });
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  };
}
const add = (result: EditorReaderPublished | Error) => addReaderVersion(fakeEditor(result), scope, { stagingId }, 'chat:reply');

test('an accepted version is published from its staged source under its request', async () => {
  const editor = fakeEditor();
  assert.deepEqual(await addReaderVersion(editor, scope, { stagingId }, 'chat:reply'), { buildId, pdfOnly: false, unplacedAnnotations: 0 });
  assert.deepEqual(editor.calls, [{ scope, publication: { requestId: 'chat:reply', stagingId } }]);
});

test('a refused publication reaches the caller as it came and is not sent again', async () => {
  const refusal = new ReaderPublicationError({ code: 'build_failed', message: 'It did not compile.', detail: '! Undefined control sequence.' });
  const editor = fakeEditor(refusal);
  await assert.rejects(addReaderVersion(editor, scope, { stagingId }, 'chat:reply'), (error: unknown) => error === refusal);
  assert.equal(editor.calls.length, 1);
});

test('an obsolete or unreadable build is never announced as a published version', async () => {
  for (const result of [
    { ...built, stale: true },
    { ...built, textAvailable: false },
    { ...built, readerError: 'The text could not be read.' },
  ]) await assert.rejects(add(result), (error: unknown) => error instanceof ReaderPublicationError && error.code === 'conflict');
});

test('a version without Reader text is added as a PDF, with its conversion error or without', async () => {
  for (const patch of [{}, { readerError: 'The source did not convert.' }]) {
    assert.deepEqual(await add({ ...built, ...patch, textAvailable: false, pdfOnly: true }), { buildId, pdfOnly: true, unplacedAnnotations: 0 });
  }
});

test('highlights the version leaves out are counted', async () => {
  assert.deepEqual(await add({ ...built, unplacedAnnotations: 3 }), { buildId, pdfOnly: false, unplacedAnnotations: 3 });
});

test('only a text shown from My version names its build', () => {
  const doc = (source: FullText['source'], sourceUrl: string): FullText => ({ source, sourceUrl, abstract: [], body: [], references: [], notes: [], conversionErrors: 0 });
  assert.equal(readerBaseBuild(doc('editor', `papertok-editor://${buildId}`)), buildId);
  assert.equal(readerBaseBuild(doc('editor', 'papertok-editor://main.tex')), null);
  assert.equal(readerBaseBuild(doc('arxiv', `papertok-editor://${buildId}`)), null);
});
