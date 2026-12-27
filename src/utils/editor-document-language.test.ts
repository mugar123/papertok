import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom/worker';
import { enrichEditorDocumentLanguages } from './editor-document-language.ts';
import { parseEditorHtml, plainText, type Block, type FullText, type Inline } from './full-text.ts';

const paragraph = (text: string): Block => ({ t: 'p', children: [{ t: 'text', text }] });
const document = (body: Block[]): FullText => ({ source: 'editor', sourceUrl: 'papertok-editor://build', abstract: [], body, references: [], notes: [], conversionErrors: 0 });
const all = (content: Inline[]): Inline[] => content.flatMap(item => [item, ...('children' in item ? all(item.children) : [])]);

test('detects the actual parsed heading, paragraph and nested list text independently', async () => {
  const doc = parseEditorHtml(`<html><body><h3 class="sectionHead">Resultados</h3><p>The experiment compares two methods. <math><mi>x</mi></math></p><p>El experimento compara dos métodos.</p><ul><li><p>First premise.</p><ol><li>La segunda premisa.</li></ol></li><li lang="fr">La conclusion.</li></ul></body></html>`, 'papertok-editor://build', new Map(), source => parseHTML(source).document);
  assert.ok(doc);
  const requests: string[][] = [];
  await enrichEditorDocumentLanguages(doc, async texts => {
    requests.push(texts);
    return ['es', 'en', 'es', 'en', 'es'];
  });
  assert.deepEqual(requests, [['Resultados', 'The experiment compares two methods.', 'El experimento compara dos métodos.', 'First premise.', 'La segunda premisa.']]);
  assert.equal(doc.lang, undefined);
  assert.deepEqual(doc.body.slice(0, 3).map(block => block.lang), ['es', 'en', 'es']);
  const list = doc.body[3];
  assert.ok(list.t === 'list');
  assert.deepEqual(list.itemBlocks?.[0].map(block => block.lang), ['en', undefined]);
  assert.deepEqual(all(list.items[0]).filter(item => item.t === 'language').map(item => item.lang), ['en', 'es']);
  assert.equal(plainText(list.items[0]), 'First premise.\nLa segunda premisa.');
  assert.equal(list.items[1][0].t === 'language' && list.items[1][0].lang, 'fr');
});

test('keeps explicit languages and detects only unmarked text around an explicit inline language', async () => {
  const doc = document([
    { ...paragraph('Always French.'), lang: 'fr' },
    { t: 'p', children: [
      { t: 'text', text: 'Original words. ' },
      { t: 'language', lang: 'es', children: [{ t: 'text', text: 'Palabras traducidas.' }] },
      { t: 'ref', target: 'reference', cites: true, children: [{ t: 'text', text: 'Citation title.' }] },
      { t: 'code', children: [{ t: 'text', text: 'source_code' }] },
    ] },
    { t: 'p', children: [{ t: 'language', lang: 'de', children: [{ t: 'text', text: 'Deutsche Wörter.' }] }] },
  ]);
  await enrichEditorDocumentLanguages(doc, async texts => {
    assert.deepEqual(texts, ['Original words.']);
    return ['en'];
  });
  assert.deepEqual(doc.body.map(block => block.lang), ['fr', 'en', undefined]);
  const mixed = doc.body[1];
  assert.ok(mixed.t === 'p');
  assert.equal(mixed.children[1].t === 'language' && mixed.children[1].lang, 'es');
  const explicit = { ...document([paragraph('Document language is explicit.')]), lang: 'nl' };
  let called = false;
  await enrichEditorDocumentLanguages(explicit, async () => { called = true; return ['en']; });
  assert.equal(called, false);
  assert.equal(explicit.lang, 'nl');
  assert.equal(explicit.body[0].lang, undefined);
});

test('batches at most 64 passages and samples at most 2500 Unicode code points without cutting a surrogate pair', async () => {
  const doc = document(Array.from({ length: 130 }, (_, index) => paragraph(index === 0 ? `${'𐐀'.repeat(2_501)} tail` : `Paragraph ${index}.`)));
  const sizes: number[] = [];
  await enrichEditorDocumentLanguages(doc, async texts => {
    sizes.push(texts.length);
    assert.ok(texts.every(text => [...text].length <= 2_500));
    assert.ok(texts.every(text => Buffer.from(text, 'utf8').toString('utf8') === text));
    if (sizes.length === 1) assert.equal(texts[0], '𐐀'.repeat(2_500));
    return texts.map(() => 'en');
  });
  assert.deepEqual(sizes, [64, 64, 2]);
  assert.ok(doc.body.every(block => block.lang === 'en'));
});

test('ignores unknown or invalid results and keeps the readable document when recognition fails', async () => {
  const doc = document([paragraph('Unknown.'), paragraph('Unrecognized.'), paragraph('Invalid.'), paragraph('Known.')]);
  await enrichEditorDocumentLanguages(doc, async () => [null, 'und', 'javascript:unsafe', 'es']);
  assert.deepEqual(doc.body.map(block => block.lang), [undefined, undefined, undefined, 'es']);
  const unavailable = document([paragraph('Readable text.')]);
  await enrichEditorDocumentLanguages(unavailable, () => Promise.reject(new Error('Local recognition unavailable.')));
  assert.equal(unavailable.body[0].lang, undefined);
  assert.equal(unavailable.lang, undefined);
  const block = unavailable.body[0];
  assert.ok(block.t === 'p');
  assert.equal(plainText(block.children), 'Readable text.');
  await enrichEditorDocumentLanguages(unavailable, async () => []);
  assert.equal(unavailable.body[0].lang, undefined);
});

test('a stale language request cannot mutate its document or start another batch', async () => {
  const doc = document(Array.from({ length: 65 }, () => paragraph('A pending paragraph.')));
  let current = true;
  let calls = 0;
  let finish: (languages: (string | null)[]) => void = () => { throw new Error('Detection has not started.'); };
  const pending = enrichEditorDocumentLanguages(doc, () => {
    calls += 1;
    return new Promise(resolve => { finish = resolve; });
  }, () => current);
  current = false;
  finish(Array<string>(64).fill('es'));
  await pending;
  assert.equal(calls, 1);
  assert.ok(doc.body.every(block => block.lang === undefined));
});
