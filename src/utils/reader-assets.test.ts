import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { isBuildAsset, type Block, type FullText } from './full-text.ts';
import { parseNativeFullText } from './reader-native-version.ts';

Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });

const build = 'a'.repeat(64);
const base = `/reader-assets/${'0'.repeat(32)}/${build}/`;
const file = 'b'.repeat(64);
const served = (extension: string) => `tauri://localhost${base}${file}.${extension}`;

const paper = (body: unknown[]) => ({ abstract: [], body, references: [], notes: [], conversionErrors: 0 });
const figure = (image: Record<string, unknown>) => ({ t: 'figure', images: [image], caption: [] });
const read = (block: unknown, assetBase?: string): Block | undefined =>
  parseNativeFullText(paper([block]), build, assetBase)?.body[0];

test('a converted build’s figure files resolve to the served folder wherever the text shows one', () => {
  for (const extension of ['png', 'jpg', 'gif', 'webp']) {
    assert.deepEqual(read(figure({ src: `papertok-asset:${file}.${extension}`, width: 640, height: 480 }), base),
      { t: 'figure', images: [{ src: served(extension), width: 640, height: 480 }], caption: [] });
  }
  assert.deepEqual(read(figure({ src: `papertok-asset:${file}.pdf`, mimeType: 'application/pdf' }), base),
    { t: 'figure', images: [{ src: served('pdf'), mimeType: 'application/pdf' }], caption: [] });
  assert.deepEqual(read({ t: 'equation', image: `papertok-asset:${file}.png` }, base), { t: 'equation', image: served('png') });

  // Inside every container that can hold a formula drawn as an image.
  const formula = { t: 'formula-image', src: `papertok-asset:${file}.png` };
  const shown = [{ t: 'em', children: [{ t: 'formula-image', src: served('png') }] }];
  const nested = [{ t: 'em', children: [formula] }];
  const doc: FullText | null = parseNativeFullText({
    ...paper([
      { t: 'p', children: nested },
      { t: 'list', ordered: false, items: [nested], itemBlocks: [[{ t: 'p', children: nested }]] },
      { t: 'table', caption: nested, rows: [[{ header: false, colSpan: 1, rowSpan: 1, content: nested }]] },
      { t: 'figure', images: [{ src: '', panelIndex: 0, caption: nested }], caption: nested },
    ]),
    title: { t: 'heading', level: 1, children: nested },
    abstract: [{ t: 'p', children: nested }],
    notes: [{ id: 'n1', label: '1', content: nested }],
  }, build, base);
  assert.deepEqual(doc?.title?.children, shown);
  assert.deepEqual(doc?.abstract, [{ t: 'p', children: shown }]);
  assert.deepEqual(doc?.notes, [{ id: 'n1', label: '1', content: shown }]);
  assert.deepEqual(doc?.body, [
    { t: 'p', children: shown },
    { t: 'list', ordered: false, items: [shown], itemBlocks: [[{ t: 'p', children: shown }]] },
    { t: 'table', caption: shown, rows: [[{ header: false, colSpan: 1, rowSpan: 1, content: shown }]] },
    { t: 'figure', images: [{ src: '', panelIndex: 0, caption: shown }], caption: shown },
  ]);
});

test('a figure reference without its folder, or naming anything but one checked file, is refused', () => {
  const good = `papertok-asset:${file}.png`;
  assert.ok(read(figure({ src: good }), base), 'with its folder the same reference is read');
  assert.equal(read(figure({ src: good })), undefined, 'a Reader-native build has no folder');
  for (const bad of [
    '', '/', base.slice(0, -1), base.slice(1), `${base}more/`, `${base}\n`, `/reader-assets/${build}/`,
    `/reader-assets/../${build}/`, `/other/${'0'.repeat(32)}/${build}/`, base.replace(build, build.toUpperCase()),
    `tauri://localhost${base}`, `https://example.test${base}`, `//example.test${base}`,
  ]) assert.equal(read(figure({ src: good }), bad), undefined, `folder ${JSON.stringify(bad)}`);

  for (const src of [
    'papertok-asset:', `papertok-asset:${file}`, `papertok-asset:${file}.svg`, `papertok-asset:${file}.jpeg`,
    `papertok-asset:${file}.html`, `papertok-asset:${file}.png.html`, `papertok-asset:${file}.PNG`,
    `papertok-asset:${file.slice(1)}.png`, `papertok-asset:../${file}.png`, `papertok-asset:/${file}.png`,
    `papertok-asset:${file}.png?x`, `papertok-asset:${file}.png\n`, ` papertok-asset:${file}.png`, `${file}.png`,
    // The document may name a file, never an address in the app.
    served('png'), 'tauri://localhost/index.html', 'tauri://other/a.png', `${base}${file}.png`,
  ]) {
    assert.equal(read(figure({ src }), base), undefined, `figure ${JSON.stringify(src)}`);
    assert.equal(read({ t: 'equation', image: src }, base), undefined, `equation ${JSON.stringify(src)}`);
    assert.equal(read({ t: 'p', children: [{ t: 'formula-image', src }] }, base), undefined, `formula ${JSON.stringify(src)}`);
  }
});

test('a PDF file is accepted only as a PDF figure, and an image only as an image', () => {
  const pdf = `papertok-asset:${file}.pdf`;
  assert.ok(read(figure({ src: pdf, mimeType: 'application/pdf' }), base), 'as a PDF figure it is read');
  assert.equal(read(figure({ src: pdf }), base), undefined);
  assert.equal(read({ t: 'equation', image: pdf }, base), undefined);
  assert.equal(read({ t: 'p', children: [{ t: 'formula-image', src: pdf }] }, base), undefined);
  assert.equal(read(figure({ src: `papertok-asset:${file}.png`, mimeType: 'application/pdf' }), base), undefined);
  assert.equal(read(figure({ src: served('pdf'), mimeType: 'application/pdf' }), base), undefined);
});

test('the Reader tells a local build’s files from a published paper’s images', () => {
  for (const src of ['blob:tauri://localhost/1', served('png'), served('pdf')]) assert.equal(isBuildAsset(src), true, src);
  for (const src of [
    'https://arxiv.org/html/2604.00966v1/x1.png', 'data:image/png;base64,AAAA', '', 'tauri://localhost/feed',
    'https://example.test/reader-assets/x.png', `papertok-asset:${file}.png`,
  ]) assert.equal(isBuildAsset(src), false, src);
});
