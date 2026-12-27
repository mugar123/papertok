import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArxivHtml, parseJats } from '../../utils/full-text.ts';
import { parseNativeFullText, serializeReaderNativeSnapshot } from '../../utils/reader-native-version.ts';
import { composeFigure } from './figure-image.ts';

Object.assign(globalThis, { DOMParser: window.DOMParser, XMLSerializer: window.XMLSerializer });

function flowchart() {
  const doc = parseArxivHtml(`<article class="ltx_document"><section><p class="ltx_p">Body.</p>
    <figure id="F2"><svg width="325" height="436">
      <path d="M1 1L4 5"/><foreignObject width="115" height="80"><span class="ltx_minipage">Repeat
      <object type="image/svg+xml" data="/html/2512.21046/circuit.svg" width="111" height="34">
        <img src="/html/2512.21046/backup.png">
      </object></span></foreignObject>
      <foreignObject width="28" height="17"><span class="ltx_phantom">hidden</span></foreignObject>
    </svg><figcaption>Procedure.</figcaption></figure></section></article>`, 'https://ar5iv.labs.arxiv.org/html/2512.21046');
  const figure = doc?.body.find(block => block.t === 'figure');
  assert.ok(doc && figure && figure.images.length === 1);
  return { doc, figure, image: figure.images[0] };
}

test('the native reader preserves the diagram and rejects missing, additional and untrusted inset sources on reload', () => {
  const { doc, figure, image } = flowchart();
  const buildId = 'c'.repeat(64);
  const reopened = parseNativeFullText(doc, buildId)?.body.find(block => block.t === 'figure');
  assert.ok(reopened);
  assert.deepEqual(reopened.images[0].insets, image.insets);
  assert.match(decodeURIComponent(reopened.images[0].src), /visibility:hidden/);
  const inset = image.insets?.[0];
  assert.ok(inset);
  for (const insets of [undefined, [], [inset, inset], [{ ...inset, width: 0 }], [{ ...inset, src: 'file:///local.png' }],
    [{ ...inset, fallback: 'https://other.example/x.png' }]]) {
    assert.equal(parseNativeFullText({ ...doc, body: [{ ...figure, images: [{ ...image, insets }] }] }, buildId), null);
  }
});

test('the nested graphic is rasterized in place and the whole drawing fails if neither image decodes', async t => {
  const { image } = flowchart();
  const loaded: string[] = [];
  let rejectAll = false;
  const original = Object.getOwnPropertyDescriptor(window.HTMLImageElement.prototype, 'decode');
  Object.defineProperty(window.HTMLImageElement.prototype, 'decode', { configurable: true, value: async function (this: HTMLImageElement) {
    loaded.push(this.src);
    if (rejectAll || this.src.endsWith('.svg')) throw new Error('Cannot decode');
  } });
  t.after(() => {
    if (original) Object.defineProperty(window.HTMLImageElement.prototype, 'decode', original);
    else Reflect.deleteProperty(window.HTMLImageElement.prototype, 'decode');
  });
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({ drawImage() {} }));
  t.mock.method(window.HTMLCanvasElement.prototype, 'toDataURL', () => 'data:image/png;base64,AAAA');
  const output = await composeFigure(image, new AbortController().signal);
  const xml = new DOMParser().parseFromString(decodeURIComponent(output.slice(output.indexOf(',') + 1)), 'image/svg+xml');
  const inset = xml.querySelector('foreignObject span img');
  assert.equal(inset?.getAttribute('src'), 'data:image/png;base64,AAAA');
  assert.equal(inset?.getAttribute('width'), '111');
  assert.ok(inset?.parentElement?.textContent?.includes('Repeat'));
  assert.equal(xml.querySelector('object, script, .ltx_reader_inset'), null);
  assert.equal(xml.querySelectorAll('path').length, 1);
  assert.deepEqual(loaded, ['https://ar5iv.labs.arxiv.org/html/2512.21046/circuit.svg', 'https://ar5iv.labs.arxiv.org/html/2512.21046/backup.png']);
  rejectAll = true;
  await assert.rejects(composeFigure(image, new AbortController().signal), /Cannot decode/);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(composeFigure(image, cancelled.signal), { name: 'AbortError' });
  assert.equal(loaded.length, 4);
});

test('Europe PMC alternatives share one panel, and a separate missing panel remains reported', () => {
  const doc = parseJats(`<article xmlns:xlink="http://www.w3.org/1999/xlink"><body><p>Body</p>
    <fig id="f"><label>Figure 2</label><alternatives>
    <graphic content-type="thumb" xlink:href="thumbnail.png"/><graphic xlink:href="first.png"/><graphic xlink:href="backup.jpg"/>
    </alternatives><graphic xlink:href="second.png"/><graphic/></fig></body></article>`, 'https://europepmc.org/article/PPR/PPR1', 'PPR1');
  const figure = doc?.body.find(block => block.t === 'figure');
  assert.ok(figure);
  const filename = (src?: string) => src && new URL(src).searchParams.get('fileName');
  assert.deepEqual(figure.images.map(image => [filename(image.src), filename(image.fallback)]), [['first.png', 'backup.jpg'], ['second.png', undefined]]);
  assert.deepEqual(doc?.readingIssues, [{ kind: 'figure', target: 'f', label: 'Figure 2' }]);
});

test('merging insets and refusing a panel both preserve the caption slots and saved anchors of later panels', () => {
  for (const rejected of [false, true]) {
    const doc = parseArxivHtml(`<article class="ltx_document"><section><p class="ltx_p">Body.</p>
      <figure id="F"><figure id="A"><svg width="250" height="100">${rejected ? '<use href="#unknown"></use>' : ''}
      <foreignObject><img width="80" height="40" src="2512.21046v1/a.png"><img width="80" height="40" src="2512.21046v1/b.png"></foreignObject>
      </svg><figcaption>First panel.</figcaption></figure>
      <figure id="B"><img src="2512.21046v1/c.png"><figcaption>Second panel.</figcaption></figure>
      <figcaption>Two panels.</figcaption></figure></section></article>`, 'https://arxiv.org/html/2512.21046v1');
    assert.ok(doc);
    for (const version of [doc, parseNativeFullText(doc, 'c'.repeat(64))]) {
      const figure = version?.body.find(b => b.t === 'figure');
      assert.ok(version && figure);
      assert.deepEqual(figure.images.map((image, i) => [image.id, image.panelIndex ?? i]), [['A', 1], ['B', 2]]);
      assert.equal(!!figure.images[0].src, !rejected);
      assert.equal(figure.images[1].src, 'https://arxiv.org/html/2512.21046v1/c.png');
      const snapshot = serializeReaderNativeSnapshot(version, 'Panels');
      assert.equal(snapshot.byId.get('b:1:img:1')?.text, 'First panel.');
      assert.equal(snapshot.byId.get('b:1:img:2')?.text, 'Second panel.');
    }
  }
});

test('a visible equation with a phantom keeps its diagram, and old hidden-only labels cannot invalidate a saved paper', () => {
  const drawing = (label: string) => `<svg width="200" height="100" xmlns="http://www.w3.org/2000/svg"><foreignObject width="45" height="25">${label}</foreignObject></svg>`;
  const content = drawing('<math><mrow><mi>x</mi><mphantom><mi>Y</mi></mphantom><mo>=</mo><mi>Z</mi></mrow></math>');
  const doc = parseArxivHtml(`<article class="ltx_document"><section><p class="ltx_p">Body.</p><figure>${content}</figure></section></article>`, 'https://arxiv.org/html/2512.21046v1');
  const figure = doc?.body.find(b => b.t === 'figure');
  assert.ok(doc && figure);
  assert.equal(figure.images.length, 1);
  assert.match(decodeURIComponent(figure.images[0].src), /<mi>x<\/mi><mphantom>/);
  assert.ok(parseNativeFullText(doc, 'c'.repeat(64)));
  const old = drawing('<span class="ltx_phantom" xmlns="http://www.w3.org/1999/xhtml">Old placeholder</span>');
  const stored = { ...figure, images: [{ src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(old) }] };
  const restored = parseNativeFullText({ ...doc, body: [stored] }, 'c'.repeat(64));
  const panel = restored?.body[0];
  assert.ok(panel?.t === 'figure');
  assert.match(decodeURIComponent(panel.images[0].src), /visibility:hidden/);
});
