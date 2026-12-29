import '../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Block, FullText, Inline } from './full-text.ts';
import { parseArxivHtml, plainText } from './full-text.ts';
import { quoteOffsets } from '../components/pdf/passage-range.ts';
import { hasPdfOnlyBlocks, parseNativeFullText } from './reader-native-version.ts';

Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });

function sampleFullText(): FullText {
  return {
    source: 'arxiv',
    sourceUrl: 'https://arxiv.org/html/2612.00001v1',
    lang: 'en',
    title: { t: 'heading', level: 1, children: [{ t: 'text', text: 'Sparse Attention in Practice' }] },
    abstract: [
      {
        t: 'p',
        children: [
          { t: 'text', text: 'We evaluate ' },
          { t: 'math', mathml: '<math><mi>x</mi></math>', tex: 'x' },
          { t: 'text', text: ' against baseline ' },
          { t: 'ref', target: 'bib1', cites: true, children: [{ t: 'text', text: '[1]' }] },
          { t: 'text', text: '.' },
        ],
      },
    ],
    body: [
      { t: 'heading', level: 2, id: 'S1', label: '1', children: [{ t: 'text', text: 'Introduction' }] },
      {
        t: 'p',
        children: [
          { t: 'text', text: 'Models use ' },
          { t: 'strong', children: [{ t: 'text', text: 'sparse' }] },
          { t: 'text', text: ' routing' },
          { t: 'sup', children: [{ t: 'ref', target: 'fn1', children: [{ t: 'text', text: '1' }] }] },
          { t: 'text', text: ' as shown in ' },
          { t: 'ref', target: 'fig1', children: [{ t: 'text', text: 'Figure 1' }] },
          { t: 'text', text: ' and ' },
          { t: 'link', href: 'https://example.org/code', children: [{ t: 'text', text: 'our repository' }] },
          { t: 'text', text: ' with ' },
          { t: 'formula-image', src: 'https://arxiv.org/html/2612.00001v1/eq1.png' },
          { t: 'text', text: '.' },
        ],
      },
      { t: 'equation', id: 'eq1', label: '(1)', tex: 'y = W x + b' },
      {
        t: 'list',
        ordered: false,
        items: [
          [{ t: 'text', text: 'First finding with ' }, { t: 'em', children: [{ t: 'text', text: 'emphasis' }] }, { t: 'text', text: '.' }],
          [{ t: 'text', text: 'Second finding.' }],
        ],
        itemBlocks: [
          [{ t: 'p', children: [{ t: 'text', text: 'Nested detail paragraph.' }] }],
          [],
        ],
      },
      {
        t: 'figure',
        id: 'fig1',
        label: 'Figure 1',
        images: [
          {
            src: 'https://arxiv.org/html/2612.00001v1/fig1a.png',
            alt: 'Architecture diagram',
            id: 'fig1a',
            label: '(a)',
            caption: [{ t: 'text', text: 'Encoder block.' }],
          },
        ],
        caption: [{ t: 'text', text: 'Overview of the model ' }, { t: 'math', mathml: '<math><mi>M</mi></math>', tex: 'M' }, { t: 'text', text: '.' }],
      },
      {
        t: 'table',
        id: 'tab1',
        label: 'Table 1',
        caption: [{ t: 'text', text: 'Benchmark scores.' }],
        rows: [
          [
            { header: true, colSpan: 1, rowSpan: 1, content: [{ t: 'text', text: 'Method' }] },
            { header: true, colSpan: 1, rowSpan: 1, content: [{ t: 'text', text: 'Accuracy' }] },
          ],
          [
            { header: false, colSpan: 1, rowSpan: 1, content: [{ t: 'text', text: 'Our sparse method' }] },
            { header: false, colSpan: 1, rowSpan: 1, content: [{ t: 'text', text: '94.2%' }] },
          ],
        ],
      },
    ],
    references: [{ id: 'bib1', label: '1', authors: ['Ada Lovelace'], text: 'Analytical Engine Notes', url: 'https://example.org/ref' }],
    notes: [{ id: 'fn1', label: '1', content: [{ t: 'text', text: 'Measured on a single GPU.' }] }],
    conversionErrors: 0,
  };
}

test('parseNativeFullText accepts valid Reader-native documents and refuses pdf-only blocks or unsafe URLs', () => {
  const valid = sampleFullText();
  const buildId = 'a'.repeat(64);
  const parsed = parseNativeFullText(JSON.parse(JSON.stringify(valid)), buildId);
  assert.ok(parsed);
  assert.equal(parsed.source, 'editor');
  assert.equal(parsed.sourceUrl, `papertok-editor://${buildId}`);

  assert.equal(parseNativeFullText({ ...valid, body: [{ t: 'pdf-only', passages: 2 }] }, buildId), null);
  assert.equal(parseNativeFullText({ ...valid, abstract: [{ t: 'pdf-only', passages: 1 }] }, buildId), null);

  assert.equal(parseNativeFullText({ ...valid, body: [] }, buildId), null);

  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'p', children: [{ t: 'link', href: 'javascript:alert(1)', children: [{ t: 'text', text: 'x' }] }] }],
  }, buildId), null);
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'figure', images: [{ src: 'javascript:alert(1)' }], caption: [] }],
  }, buildId), null);
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'equation', image: 'file:///etc/passwd' }],
  }, buildId), null);
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'p', children: [{ t: 'highlight', token: 't1', color: 'neon', children: [{ t: 'text', text: 'x' }] }] }],
  }, buildId), null);
});

test('parseNativeFullText sanitizes MathML and SVG figure data URLs and rejects script/HTML injection', () => {
  const valid = sampleFullText();
  const buildId = 'b'.repeat(64);

  // Rejects non-MathML HTML payloads, MathML breakout tags, and trailing HTML/text siblings.
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'p', children: [{ t: 'math', mathml: '<img src=x onerror=alert(1)>', tex: 'x' }] }],
  }, buildId), null);
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'equation', mathml: '<img src=x onerror=alert(1)>', tex: 'x' }],
  }, buildId), null);
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'p', children: [{ t: 'math', mathml: '<math><mi>x</mi><img src=x onerror=alert(1)></math>', tex: 'x' }] }],
  }, buildId), null);
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'equation', mathml: '<math><mi>a</mi></math><script>alert(1)</script>' }],
  }, buildId), null);
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'equation', mathml: '<math><mi>a</mi></math>stray text' }],
  }, buildId), null);

  // Accepts multi-<math> aligned display equations produced by parseArxivHtml (`\begin{align}` / `ltx_equationgroup`).
  const alignedHtml = `<html lang="en"><body><article class="ltx_document">
    <h1 class="ltx_title ltx_title_document">Aligned Math</h1>
    <section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">1 Results</h2>
    <table id="S1.EGx1" class="ltx_equationgroup ltx_eqn_align ltx_eqn_table">
      <tr id="S1.E1" class="ltx_equation ltx_eqn_row">
        <td class="ltx_eqn_cell"><math alttext="a" display="inline"><mi>a</mi></math></td>
        <td class="ltx_eqn_cell"><math alttext="= b + c" display="inline"><mo>=</mo><mi>b</mi><mo>+</mo><mi>c</mi></math></td>
        <td class="ltx_eqn_cell ltx_eqn_eqno"><span class="ltx_tag ltx_tag_equation">(1)</span></td>
      </tr>
    </table>
    <figure id="F1" class="ltx_figure">
      <svg class="ltx_picture" width="120" height="60" viewBox="0 0 120 60">
        <rect x="0" y="0" width="120" height="60" fill="none" stroke="black"/>
        <foreignObject x="10" y="10" width="80" height="30"><span class="ltx_foreignobject_container"><span class="ltx_foreignobject_content"><math><mi>x</mi></math></span></span></foreignObject>
      </svg>
      <figcaption class="ltx_caption">Figure 1: Diagram.</figcaption>
    </figure>
    </section></article></body></html>`;
  const alignedDoc = parseArxivHtml(alignedHtml, 'https://arxiv.org/html/2612.00099v1');
  assert.ok(alignedDoc);
  const parsedAligned = parseNativeFullText(JSON.parse(JSON.stringify(alignedDoc)), buildId);
  assert.ok(parsedAligned, 'multi-<math> aligned display equations and TikZ SVG foreignObjects must round-trip');
  const eqBlock = parsedAligned.body.find(block => block.t === 'equation');
  assert.ok(eqBlock && eqBlock.t === 'equation');
  assert.ok(eqBlock.mathml?.includes('<mi>a</mi>'));
  assert.ok(eqBlock.mathml?.includes('<mi>b</mi>'));
  const svgFig = parsedAligned.body.find(block => block.t === 'figure');
  assert.ok(svgFig && svgFig.t === 'figure' && svgFig.images.length === 1);

  // Accepts empty reference url (omits it) and null figure dimensions (omits them), while still rejecting unsafe reference urls.
  const benignMetadata = parseNativeFullText({
    ...valid,
    body: [{ t: 'figure', images: [{ src: 'https://arxiv.org/html/1/a.png', width: null, height: null }], caption: [] }],
    references: [{ id: 'r1', label: '1', authors: ['Ada'], text: 'Ref', url: '' }],
    oversizedForTranslation: true,
    readingIssues: [{ kind: 'figure', label: 'Figure 2' }],
  }, buildId);
  assert.ok(benignMetadata);
  assert.equal(benignMetadata.references[0].url, undefined);
  assert.equal(benignMetadata.oversizedForTranslation, true);
  assert.deepEqual(benignMetadata.readingIssues, [{ kind: 'figure', label: 'Figure 2' }]);
  // Empty readingIssues array must stay `[]` (not collapse to `undefined`), so FullTextArticle does not fall back to front-matter conversionErrors.
  const frontMatterOnly = parseNativeFullText({
    ...valid,
    conversionErrors: 3,
    readingIssues: [],
  }, buildId);
  assert.ok(frontMatterOnly);
  assert.deepEqual(frontMatterOnly.readingIssues, []);
  assert.equal(frontMatterOnly.conversionErrors, 3);
  assert.equal(parseNativeFullText({
    ...valid,
    references: [{ id: 'r1', label: '1', authors: ['Ada'], text: 'Ref', url: 'javascript:alert(1)' }],
  }, buildId), null);

  // Strips disallowed attributes and non-allowlisted MathML elements while keeping valid MathML.
  const cleanedMath = parseNativeFullText({
    ...valid,
    body: [{ t: 'p', children: [{ t: 'math', mathml: '<math><mi onclick="alert(1)">x</mi><maction actiontype="statusline">bad</maction></math>', tex: 'x' }] }],
  }, buildId);
  assert.ok(cleanedMath);
  const mathNode = cleanedMath.body[0].t === 'p' ? cleanedMath.body[0].children[0] : null;
  assert.ok(mathNode?.t === 'math');
  assert.equal(mathNode.mathml.includes('onclick'), false);
  assert.equal(mathNode.mathml.includes('maction'), false);
  assert.ok(mathNode.mathml.includes('<mi>x</mi>'));

  // Rejects SVG data URLs with <script> or untrusted <style>, strips disallowed attributes on valid SVGs, and round-trips idempotently.
  const evilSvg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><script>alert(1)</script><rect width="20" height="20"/></svg>');
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'figure', images: [{ src: `data:image/svg+xml;charset=utf-8,${evilSvg}` }], caption: [] }],
  }, buildId), null);

  const evilStyleSvg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><style>rect{fill:url(https://evil.example/x)}</style><rect width="20" height="20"/></svg>');
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'figure', images: [{ src: `data:image/svg+xml;charset=utf-8,${evilStyleSvg}` }], caption: [] }],
  }, buildId), null);

  const dirtyValidSvg = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" onclick="alert(1)"/></svg>');
  const cleanedSvg = parseNativeFullText({
    ...valid,
    body: [{ t: 'figure', images: [{ src: `data:image/svg+xml;charset=utf-8,${dirtyValidSvg}` }], caption: [] }],
  }, buildId);
  assert.ok(cleanedSvg);
  const fig = cleanedSvg.body[0];
  assert.equal(fig.t, 'figure');
  assert.equal(decodeURIComponent(fig.images[0].src).includes('onclick'), false);
  assert.ok(decodeURIComponent(fig.images[0].src).includes('<rect'));
  // Already-sanitized SVGs (containing pictureImage's own <style>) must round-trip cleanly on reload.
  const roundTripped = parseNativeFullText(JSON.parse(JSON.stringify(cleanedSvg)), buildId);
  assert.ok(roundTripped);
  assert.equal(roundTripped.body[0].t, 'figure');
  assert.equal(roundTripped.body[0].images[0].src, fig.images[0].src);

  // Rejects malformed SVG data URLs.
  assert.equal(parseNativeFullText({
    ...valid,
    body: [{ t: 'figure', images: [{ src: 'data:image/svg+xml;charset=utf-8,%E0%A4%A' }], caption: [] }],
  }, buildId), null);
});

test('reopening an older translation joins wrapped provider prose without editing the saved document or structured lines', () => {
  const lines: Inline[] = [{ t: 'text', text: 'Una frase' }, { t: 'break' }, { t: 'text', text: 'continua.' }];
  const para: Block = { t: 'p', lang: '', children: lines };
  const doc: FullText = {
    ...sampleFullText(), source: 'editor',
    passages: { abstract: ['a0'], body: ['b0', 'e:n:explanation:0', 'b1', 'b2'] },
    abstract: [para],
    body: [para, para, { t: 'p', lang: '', children: [
      { t: 'code', children: [{ t: 'text', text: 'a' }] }, { t: 'break' },
      { t: 'code', children: [{ t: 'text', text: 'b' }] },
    ] }, { t: 'table', caption: [], rows: [[{ header: true, colSpan: 1, rowSpan: 1, content: lines }]] }],
  };
  const restored = parseNativeFullText(doc, 'saved');
  assert.ok(restored);
  assert.deepEqual(restored.abstract[0], { t: 'p', lang: '', children: [{ t: 'text', text: 'Una frase continua.' }] });
  assert.deepEqual(restored.body[0], restored.abstract[0]);
  assert.deepEqual(restored.body.slice(1), doc.body.slice(1));
  assert.equal(plainText(lines), 'Una frase\ncontinua.');
  assert.deepEqual(parseNativeFullText({ ...doc, explicitBreaks: true }, 'new')?.body, doc.body);
  const compiled = { ...doc, sourceUrl: 'papertok-editor://compiled', passages: { abstract: [], body: ['e:compiled:b0'] } };
  assert.deepEqual(parseNativeFullText(compiled, 'compiled')?.body, doc.body);
});

test('reopening a follow-up edit keeps inline code and the spaces in saved highlight quotes', () => {
  const prior: FullText = {
    ...sampleFullText(), source: 'editor', sourceUrl: 'papertok-editor://previous',
    abstract: [], passages: { abstract: [], body: ['b0', 'b1', 'b2'] },
    body: [
      { t: 'p', lang: 'en', children: [
        { t: 'text', text: 'We used ' }, { t: 'code', children: [{ t: 'text', text: 'numpy' }] },
        { t: 'text', text: ' to compute' }, { t: 'break' }, { t: 'text', text: 'our examples.' },
      ] },
      { t: 'p', lang: 'ja', children: [{ t: 'text', text: '量子' }, { t: 'break' }, { t: 'text', text: '最適化' }] },
      { t: 'p', lang: '', children: [
        { t: 'em', children: [{ t: 'text', text: 'Una frase' }] }, { t: 'break' },
        { t: 'strong', children: [{ t: 'text', text: 'continua.' }] },
      ] },
    ],
  };
  const doc = parseNativeFullText(prior, 'saved');
  assert.ok(doc);
  assert.equal(doc.body[0].t, 'p');
  assert.equal(plainText(doc.body[0].children), 'We used numpy to compute our examples.');
  assert.deepEqual(doc.body[0].children[1], { t: 'code', children: [{ t: 'text', text: 'numpy' }] });
  assert.equal(doc.body[1].t, 'p');
  const text = plainText(doc.body[1].children);
  assert.equal(text, '量子 最適化');
  assert.deepEqual(quoteOffsets(text, '量子 最適化'), [0, 6]);
  assert.equal(doc.body[2].t, 'p');
  assert.equal(plainText(doc.body[2].children), 'Una frase continua.');
});

test('a passage kept in the PDF is found in the abstract, the body and nested list items', () => {
  const doc = sampleFullText();
  const hidden: Block = { t: 'pdf-only', passages: 1 };
  assert.equal(hasPdfOnlyBlocks(doc), false);
  assert.equal(hasPdfOnlyBlocks({ ...doc, abstract: [hidden] }), true);
  assert.equal(hasPdfOnlyBlocks({ ...doc, body: [...doc.body, hidden] }), true);
  assert.equal(hasPdfOnlyBlocks({ ...doc, body: [{ t: 'list', ordered: false, items: [[]], itemBlocks: [[hidden]] }] }), true);
});
