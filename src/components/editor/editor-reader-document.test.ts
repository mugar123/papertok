import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import temml from 'temml';
import type { EditorReaderDocument } from '../../models/latex-editor.ts';
import { plainText, type Block } from '../../utils/full-text.ts';
import { planPassages, type PassageBase, type PassageChange } from '../../utils/reader-passages.ts';
import { parseReaderBuild, UncomposedBuildError } from './editor-reader-document.ts';
import { parseFullTextAnswer } from '../../services/full-text-service.ts';
import { temmlFormulaCheck } from '../../utils/temml-loader.ts';

// The published paper as the Worker answers it (synthetic LaTeXML, not captured).
const base: PassageBase = {
  format: 'latexml', source: 'arxiv', url: 'https://arxiv.org/html/2612.00002v1',
  document: `<html lang="en"><body><article class="ltx_document">
<div class="ltx_abstract"><h6 class="ltx_title ltx_title_abstract">Abstract</h6><p class="ltx_p">We test a small model.</p></div>
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Results</h2>
<div id="S1.p1" class="ltx_para"><p class="ltx_p">The first test passed without trouble.</p></div>
<div id="S1.p2" class="ltx_para"><p class="ltx_p">The second test failed twice before passing.</p></div>
</section></article></body></html>`,
};
const BUILD = 'a'.repeat(64);
const meta = { buildId: BUILD, builtAt: '2026-12-05T10:00:00Z', sourceRevision: 'b'.repeat(64), currentSourceRevision: 'b'.repeat(64), stale: false, rootFile: 'main.tex', source: 'arxiv' as const, textAvailable: true };

function translated(): PassageChange {
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  const published = parseFullTextAnswer(base);
  assert.ok(published);
  const change = planPassages(published, {
    title: 'Traducción', markdown: 'La primera prueba pasó sin problemas.', expectedRootFile: 'main.tex', kind: 'translation',
    edits: [{ path: 'main.tex', expectedRevision: 'c'.repeat(64), oldText: 'The first test passed without trouble.', newText: 'La primera prueba pasó sin problemas.' }],
  }, { id: '0123456789abcdef', author: 'Claude Code' });
  assert.ok(change, 'the translation is planned over the published text');
  return change;
}

const paragraphs = (blocks: Block[]) => blocks.flatMap(block => (block.t === 'p' ? [plainText(block.children)] : []));

test('a build with passages reads as the published text with its accepted passage in place', t => {
  t.after(() => { Reflect.deleteProperty(globalThis, 'DOMParser'); });
  const answer: EditorReaderDocument = { ...meta, passages: { base, changes: [translated()] } };
  const urls: string[] = [];
  const doc = parseReaderBuild(answer, urls);
  assert.equal(doc.source, 'editor');
  assert.equal(doc.sourceUrl, `papertok-editor://${BUILD}`);
  assert.deepEqual(paragraphs(doc.body), ['La primera prueba pasó sin problemas.', 'The second test failed twice before passing.']);
  assert.deepEqual(paragraphs(doc.abstract), ['We test a small model.']);
  assert.ok(doc.passages, 'every block keeps the name it has in the published text');
  assert.deepEqual(urls, [], 'a composed build decodes no files');
});

test('a build whose base cannot be read, or whose record does not apply, does not compose', t => {
  t.after(() => { Reflect.deleteProperty(globalThis, 'DOMParser'); });
  const change = translated();
  const withoutSource: Record<string, unknown> = { ...base };
  delete withoutSource.source;
  const unreadable: Record<string, unknown> = {
    'a base that is no article': { base: { ...base, document: '<html><body><p>Not an arXiv article</p></body></html>' }, changes: [change] },
    'a JATS base without its id': { base: { ...base, format: 'jats' }, changes: [change] },
    'a base that does not say where it is from': { base: withoutSource, changes: [change] },
    'a licence that is no text': { base: { ...base, license: {} }, changes: [change] },
    'no accepted change': { base, changes: [] },
    'a place that reads otherwise': { base, changes: [{ ...change, operations: [{ ...change.operations[0], was: { ...change.operations[0].was, start: 'somethingelse' } }] }] },
  };
  for (const [reason, passages] of Object.entries(unreadable)) {
    // Read back from disk, the record can be anything its type does not allow.
    const answer = JSON.parse(JSON.stringify({ ...meta, passages })) as EditorReaderDocument;
    assert.throws(() => parseReaderBuild(answer, []), UncomposedBuildError, reason);
  }
});

test('a converted build that cannot be read is no composed build', t => {
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => { Reflect.deleteProperty(globalThis, 'DOMParser'); });
  let thrown: unknown;
  try { parseReaderBuild({ ...meta, html: '<html><body><p>Unclosed source', assets: [] }, []); } catch (cause) { thrown = cause; }
  assert.ok(thrown instanceof Error);
  assert.match(thrown.message, /could not be read/);
  assert.equal(thrown instanceof UncomposedBuildError, false);
});

test('parseReaderBuild on a composed build propagates mathMacros and updated footnotes to FullText', t => {
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => { Reflect.deleteProperty(globalThis, 'DOMParser'); });
  // A paragraph with a formula and a footnote (synthetic LaTeXML, not captured).
  const withNote: PassageBase = {
    ...base,
    document: `<html lang="en"><body><article class="ltx_document">
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Method</h2>
<div id="S1.p1" class="ltx_para"><p class="ltx_p">We work over <math alttext="\\mathbb{F}_p" display="inline"><mi>F</mi></math> in the whole run<span id="footnote1" class="ltx_note ltx_role_footnote"><sup class="ltx_note_mark">1</sup><span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">1</sup>Measured once.</span></span></span> with a single probe in the cold room.</p></div>
</section></article></body></html>`,
  };
  const published = parseFullTextAnswer(withNote);
  assert.ok(published);
  assert.equal(published.notes.length, 1, 'the published text shows its footnote');
  const oldText = String.raw`We work over $\Fp$ in the whole run\footnote{Measured once.} with a single probe in the cold room.`;
  const newText = String.raw`Trabajamos sobre $\Fp$ en toda la serie\footnote{Medido una vez.} con una sola sonda en la sala fría.`;
  const change = planPassages(published, {
    title: 'Traducción', markdown: newText, expectedRootFile: 'main.tex', kind: 'translation',
    edits: [{ path: 'main.tex', expectedRevision: 'c'.repeat(64), oldText, newText }],
  }, { id: '0123456789abcdef', author: 'Claude Code', macros: { Fp: { args: 0, body: '\\mathbb{F}_p' } }, checkMath: temmlFormulaCheck(temml) });
  assert.ok(change, 'the translation is planned with the paper’s macro');
  const doc = parseReaderBuild({ ...meta, passages: { base: withNote, changes: [change] } }, []);
  assert.deepEqual(doc.mathMacros, { '\\Fp': '\\mathbb{F}_p' });
  assert.equal(doc.notes.length, 1);
  assert.equal(plainText(doc.notes[0].content), 'Medido una vez.');
  assert.match(paragraphs(doc.body)[0], /^Trabajamos sobre .* con una sola sonda en la sala fría\.$/);
});

test('parseReaderBuild reads a Reader-native build directly and refuses malformed or pdf-only native payloads', () => {
  const nativeAnswer: EditorReaderDocument = {
    ...meta,
    rootFile: 'papertok-reader-text',
    source: 'reader',
    hasPdf: false,
    native: {
      source: 'editor',
      sourceUrl: `papertok-editor://${BUILD}`,
      abstract: [{ t: 'p', children: [{ t: 'text', text: 'Resumen completo.' }] }],
      body: [{ t: 'p', children: [{ t: 'text', text: 'Texto completo en el Reader.' }] }],
      references: [],
      notes: [],
      conversionErrors: 0,
    },
  };
  const urls: string[] = [];
  const doc = parseReaderBuild(nativeAnswer, urls);
  assert.equal(doc.source, 'editor');
  assert.equal(doc.sourceUrl, `papertok-editor://${BUILD}`);
  assert.deepEqual(paragraphs(doc.abstract), ['Resumen completo.']);
  assert.deepEqual(paragraphs(doc.body), ['Texto completo en el Reader.']);
  assert.deepEqual(urls, []);

  // Malformed or pdf-only native builds throw a plain Error, never UncomposedBuildError (which would fall back to PDF).
  for (const bad of [
    { body: [{ t: 'pdf-only', passages: 1 }], abstract: [], references: [], notes: [] },
    { body: [], abstract: [], references: [], notes: [] },
    'not-an-object',
  ]) {
    let thrown: unknown;
    try {
      parseReaderBuild({ ...meta, rootFile: 'papertok-reader-text', source: 'reader', hasPdf: false, native: bad }, []);
    } catch (cause) {
      thrown = cause;
    }
    assert.ok(thrown instanceof Error);
    assert.equal(thrown instanceof UncomposedBuildError, false);
    assert.equal(thrown.message.includes('LaTeX template'), false, 'Reader-native read errors must not blame LaTeX templates');
  }
});

test('parseReaderBuild hydrates persisted PDF figure data URLs on Reader-native builds into owned blob URLs', () => {
  const pdfBase64 = btoa('%PDF-1.4\n%%EOF\n');
  const nativeWithPdfFigure: EditorReaderDocument = {
    ...meta,
    rootFile: 'papertok-reader-text',
    source: 'reader',
    hasPdf: false,
    native: {
      source: 'editor',
      sourceUrl: `papertok-editor://${BUILD}`,
      abstract: [],
      body: [
        {
          t: 'figure',
          id: 'fig-pdf',
          images: [{ src: `data:application/pdf;base64,${pdfBase64}`, mimeType: 'application/pdf', alt: 'Vector plot' }],
          caption: [{ t: 'text', text: 'Vector figure caption.' }],
        },
      ],
      references: [],
      notes: [],
      conversionErrors: 0,
    },
  };
  const urls: string[] = [];
  const doc = parseReaderBuild(nativeWithPdfFigure, urls);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].startsWith('blob:'));
  const fig = doc.body[0];
  assert.equal(fig.t, 'figure');
  assert.equal(fig.images[0].src, urls[0]);
  assert.equal(fig.images[0].mimeType, 'application/pdf');
  for (const url of urls) URL.revokeObjectURL(url);
});

test('manual builds of My version display the edited title while original builds keep the published title', () => {
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  const html = '<html xmlns="http://www.w3.org/1999/xhtml"><body><div class="maketitle"><h2 class="titleHead">Edited heading</h2></div><p>Body</p></body></html>';
  const changed = parseReaderBuild({ ...meta, source: 'reader', rootFile: 'my-version.tex', html, assets: [] }, []);
  assert.equal(changed.passages?.title, true);
  assert.equal(plainText(changed.title?.children ?? []), 'Edited heading');
  const original = parseReaderBuild({ ...meta, html, assets: [] }, []);
  assert.equal(original.passages?.title, undefined);
});
