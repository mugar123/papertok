import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import temml from 'temml';
import { loadReaderPrint } from '../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../tests/dom/desktop.ts';
import type { Block, FullText, Inline } from '../utils/full-text.ts';
import { printReaderPdf } from './reader-print.ts';

const text = (value: string): Inline[] => [{ t: 'text', text: value }];
const paper = (...body: Block[]): FullText => ({
  source: 'editor', sourceUrl: 'papertok-editor://saved', conversionErrors: 0,
  body, abstract: [], notes: [], references: [],
});

test.before(() => {
  // jsdom does not load the packaged Reader script.
  window.temml = temml;
  test.mock.method(document.head, 'append', (script: HTMLScriptElement) => script.dispatchEvent(new window.Event('load')));
});

async function printed(doc: FullText, print = printReaderPdf) {
  let html: unknown;
  mockDesktop((name, args) => {
    assert.equal(name, 'reader_print_pdf');
    html = args.html;
    return 'JVBERi0=';
  });
  assert.equal(await print(doc, 'Original title'), 'JVBERi0=');
  assert.ok(typeof html === 'string');
  return new window.DOMParser().parseFromString(html, 'text/html');
}

test('the saved title, language, nested edits, tables, notes and references print in reading order', async () => {
  const doc = paper(
    { t: 'heading', id: 's1', level: 2, label: '1', children: text('Résultats') },
    { t: 'list', ordered: true, items: [text('Old text'), text('Second')], itemBlocks: [[
      { t: 'p', children: [{ t: 'strong', children: text('Revised') }, { t: 'break' },
        { t: 'language', lang: 'el', children: text('Συμπέρασμα') }, { t: 'ref', target: 'r1', children: text('[1]') }] },
      { t: 'list', ordered: false, items: [text('Nested')] },
    ]] },
    { t: 'table', label: 'Table 1', caption: text('Measures'), rows: [
      [{ header: true, rowSpan: 1, colSpan: 2, content: text('Values') }],
      [{ header: false, rowSpan: 2, colSpan: 1, content: text('1.23') }],
    ] },
  );
  doc.lang = 'fr';
  doc.title = { t: 'heading', level: 1, lang: 'zh', children: text('修改后的标题') };
  doc.affiliations = ['Institute of A & B'];
  doc.abstract = [{ t: 'p', children: text('Abstract text') }];
  doc.notes = [{ id: 'n1', label: 'a', content: text('Note text') }];
  doc.references = [{ id: 'r1', label: '1', authors: ['Ada Lovelace'], title: 'Water', year: '2019', text: '', url: 'https://example.org/ref' }];
  const output = await printed(doc);
  assert.equal(output.documentElement.lang, 'fr');
  assert.equal(output.title, '修改后的标题');
  assert.equal(output.querySelector('h1[lang=zh]')?.textContent, output.title);
  assert.match(output.body.textContent, /Institute of A & B.*Abstract text.*1 Résultats.*Revised.*Nested.*Second.*Measures.*Note text.*Ada Lovelace\. Water\. 2019/s);
  assert.doesNotMatch(output.body.textContent, /Old text|Original title/);
  assert.equal(output.querySelector('ol li strong + br + [lang=el]')?.textContent, 'Συμπέρασμα');
  assert.equal(output.querySelector('ol li ul li')?.textContent, 'Nested');
  assert.equal(output.querySelector('caption')?.textContent, 'Table 1 Measures');
  assert.equal(output.querySelector('th[colspan="2"]')?.textContent, 'Values');
  assert.equal(output.querySelector('td[rowspan="2"]')?.textContent, '1.23');
  const target = output.querySelector('li a')?.getAttribute('href');
  assert.ok(target && output.querySelector(target)?.textContent?.includes('Ada Lovelace'));
  assert.ok(output.querySelector('a[href="https://example.org/ref"]'));
});

test('native MathML and Reader macros remain selectable, with unsupported TeX preserved', async () => {
  const doc = paper(
    { t: 'p', children: [{ t: 'math', mathml: '<math><msup><mi>x</mi><mn>2</mn></msup></math>' }] },
    { t: 'equation', label: '(2)', tex: '\\frac{\\revised}{7}' },
    { t: 'equation', tex: '\\notARealCommand{x}', mathml: '<math><mi>α</mi></math>' },
    { t: 'equation', tex: '\\notARealCommand{y}' },
  );
  doc.mathMacros = { '\\revised': '42' };
  const output = await printed(doc);
  assert.equal(output.querySelector('math msup')?.textContent, 'x2');
  assert.equal(output.querySelector('math mfrac')?.textContent, '427');
  assert.match(output.body.textContent, /\(2\).*α/);
  assert.equal(output.querySelector('code')?.textContent, '\\notARealCommand{y}');
});

test('prose is inert, embedded images survive, and unavailable panels retain both captions', async () => {
  const data = 'data:image/png;base64,AAAA';
  const attack = '<script>alert(1)</script><img src="file:///tmp/private">';
  const doc = paper(
    { t: 'p', children: [...text(attack), { t: 'link', href: 'javascript:alert(1)', children: text('Unsafe link') }] },
    { t: 'figure', label: 'Figure 1', images: [
      { src: data, alt: 'Data plot', label: '(a)', caption: text('First panel') },
      { src: 'https://example.org/panel.svg', label: '(b)', caption: text('Remote panel') },
    ], caption: text('Joint caption') },
    { t: 'equation', image: 'file:///tmp/private' },
  );
  const output = await printed(doc);
  assert.equal(output.body.querySelector('script, [onclick], a[href]'), null);
  assert.equal(output.querySelector('p')?.textContent, attack + 'Unsafe link');
  assert.deepEqual(Array.from(output.images, img => [img.src, img.alt]), [[data, 'Data plot']]);
  assert.match(output.body.textContent, /First panel.*Figure unavailable.*Remote panel.*Joint caption.*Formula unavailable/s);
  assert.equal(output.body.textContent.match(/Remote panel/g)?.length, 1);
});

const MIB = 1024 * 1024;
/** Bytes of `Type` that report `size`, so no test has to hold a file that large. */
const sized = <T extends Blob>(blob: T, size: number) => Object.defineProperty(blob, 'size', { value: size });

test('PDF figures are read one at a time, when each is drawn, within the document’s budget', async t => {
  const { printReaderPdf: print, opened, close } = await loadReaderPrint();
  const folder = `tauri://localhost/reader-assets/${'0'.repeat(32)}/${'a'.repeat(64)}/`;
  // A version of an earlier PaperTok decodes its files into memory: only the blob's type tells the PDF.
  const files: Record<string, Blob> = {
    [`${folder}one.pdf`]: new Blob(['1']),
    [`${folder}huge.pdf`]: sized(new Blob(['too large']), 25 * MIB),
    'blob:two': new Blob(['22'], { type: 'application/pdf' }),
    [`${folder}three.pdf`]: new Blob(['333']),
  };
  const reads: [string, number][] = [];
  const contentDocument = Object.getOwnPropertyDescriptor(window.HTMLIFrameElement.prototype, 'contentDocument');
  assert.ok(contentDocument);
  Object.defineProperty(window.HTMLIFrameElement.prototype, 'contentDocument', { configurable: true, get: () => document });
  Object.defineProperty(globalThis, 'FileReader', { configurable: true, value: window.FileReader });
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: class { terminate() {} } });
  t.after(async () => {
    Object.defineProperty(window.HTMLIFrameElement.prototype, 'contentDocument', contentDocument);
    Reflect.deleteProperty(globalThis, 'FileReader');
    Reflect.deleteProperty(globalThis, 'Worker');
    await close();
  });
  // Two drawings of 10 MiB fit in the 24 MiB the document may still hold, and a third does not.
  t.mock.method(window.HTMLCanvasElement.prototype, 'toBlob', (done: (blob: Blob) => void) => {
    done(sized(new window.Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 10 * MIB));
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    reads.push([url.replace(folder, ''), opened.length]);
    return Object.assign(new Response(''), { blob: async () => files[url] });
  });
  const output = await printed(paper({ t: 'figure', images: Object.keys(files).map(src => ({ src, alt: src.replace(folder, '') })), caption: text('Results') }), print);
  assert.deepEqual(reads, [
    ['blob:two', 0], // to learn that it is a PDF
    ['one.pdf', 0], ['huge.pdf', 1], ['blob:two', 1], ['three.pdf', 2],
  ], 'no figure is read before the one ahead of it was opened');
  assert.deepEqual(opened, [1, 2, 3]);
  assert.deepEqual(Array.from(output.images, image => [image.alt, image.getAttribute('src')]), [
    ['one.pdf', 'data:image/png;base64,AQID'], ['huge.pdf', null], ['blob:two', 'data:image/png;base64,AQID'], ['three.pdf', null],
  ]);
});

test('figures the desktop app serves from disk are copied into the printed document', async t => {
  const file = (name: string) => `tauri://localhost/reader-assets/${'0'.repeat(32)}/${'a'.repeat(64)}/${name}`;
  const asked: string[] = [];
  // jsdom's FileReader reads only jsdom's own blobs.
  Object.defineProperty(globalThis, 'FileReader', { configurable: true, value: window.FileReader });
  t.after(() => { Reflect.deleteProperty(globalThis, 'FileReader'); });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url);
    if (url.endsWith('gone.png')) return new Response('', { status: 404 });
    if (url.endsWith('broken.png')) throw new Error('Unreadable');
    return Object.assign(new Response(''), { blob: async () => new window.Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }) });
  });
  const output = await printed(paper({ t: 'figure', images: ['plot.png', 'gone.png', 'broken.png'].map(name => ({ src: file(name), alt: name })), caption: text('Results') }));
  assert.deepEqual(asked, [file('plot.png'), file('gone.png'), file('broken.png')]);
  assert.deepEqual(Array.from(output.images, image => [image.alt, image.getAttribute('src')]), [
    ['plot.png', 'data:image/png;base64,AQID'], ['gone.png', null], ['broken.png', null],
  ]);
  assert.match(output.images[1].dataset.unavailable ?? '', /Figure unavailable/);
});

test('a partial figure reports its missing panel even when the remaining image is embedded', async () => {
  const doc = paper({
    t: 'figure', id: 'f1', images: [{ src: 'data:image/png;base64,AAAA' }], caption: text('Surviving caption'),
  });
  doc.readingIssues = [{ kind: 'figure', target: 'f1' }];
  const output = await printed(doc);
  assert.match(output.body.textContent, /Part of this figure is missing.*Surviving caption/s);
  assert.equal(output.images[0].alt, 'Surviving caption');
});

test('a PDF-only gap or a failed desktop print cannot become a successful PDF', async () => {
  mockDesktop(() => { throw new Error('Print cancelled'); });
  await assert.rejects(printReaderPdf(paper({ t: 'pdf-only', passages: 2 }), 'Title'), /only available/);
  await assert.rejects(printReaderPdf(paper({ t: 'p', children: text('Saved') }), 'Title'), /Print cancelled/);
});
