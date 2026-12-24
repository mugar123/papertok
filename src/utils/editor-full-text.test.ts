import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { parseHTML } from 'linkedom/worker';
import { blockInlines, parseEditorHtml, plainText } from './full-text.ts';
import type { Inline } from './full-text.ts';

const sourceUrl = 'papertok-editor://paper/build';
const assets = new Map([
  ['figure.png', { src: 'blob:png', mimeType: 'image/png' }],
  ['figure-.png', { src: 'blob:pdf', mimeType: 'application/pdf' }],
]);
const parse = (html: string, manifest = assets) => parseEditorHtml(html, sourceUrl, manifest, source => parseHTML(source).document);
const all = (content: Inline[]): Inline[] => content.flatMap(item => [item, ...('children' in item ? all(item.children) : [])]);

// Captured TeX4ht markup from a local article probe; whitespace and the repeated second figure are shortened.
const captured = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Trusted conversion probe</title></head><body>
<div class="maketitle"><h2 class="titleHead">Trusted conversion probe</h2><div class="author">Test Author</div></div>
<div class="abstract"><h3 class="abstracttitle">Abstract</h3><p class="noindent">Abstract with inline
<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mi>α</mi><mo>+</mo><mi>β</mi></math>
and <span class="ecbx-0900">bold text</span>.</p></div>
<h3 class="sectionHead"><span class="titlemark">1 </span><a id="x1-10001"></a>Result</h3>
<p class="noindent">Ordinary text with <math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math>
and a citation <span class="cite">[<a href="#Xref:one">1</a>]</span>. Footnote here<span class="footnote-mark"><a href="#fn1x0" id="fn1x0-bk"><sup class="textsuperscript">1</sup></a></span>.</p>
<table class="equation"><tr><td><p class="indent"></p><math xmlns="http://www.w3.org/1998/Math/MathML" display="block" class="equation"><mstyle id="x1-1005r1" class="label"></mstyle><mfrac><mi>a</mi><mi>b</mi></mfrac><mo>=</mo><msqrt><mi>x</mi></msqrt></math></td><td class="eq-no">(1)</td></tr></table>
<p>See Equation <a href="#x1-1005r1">1</a> and Section <a href="#x1-10001">1</a>.</p>
<hr class="figure"/><div class="figure"><a id="x1-10061"></a><p><img src="figure.png" alt="PIC" width="56" height="56"/></p><div class="caption"><span class="id">Figure 1: </span><span class="content">PNG scientific figure.</span></div></div><hr class="endfigure"/>
<div class="tabular"><table id="TBL-2" class="tabular"><tr><td>Name</td><td>Value</td></tr><tr><td>alpha</td><td>42</td></tr></table></div>
<h3 class="likesectionHead"><a id="x1-2000"></a>References</h3><div class="thebibliography"><p class="bibitem"><span class="biblabel">[1]<span class="bibsp"> </span></span><a id="Xref:one"></a>A. Author. Reference title. 2026.</p></div>
<div class="footnotes"><a id="x1-1002x1"></a><p class="indent"><span class="footnote-mark"><a href="#fn1x0-bk" id="fn1x0"><sup class="textsuperscript">1</sup></a></span><span class="ecrm-0800">Original scientific footnote with </span><math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><msup><mi>x</mi><mn>2</mn></msup></math>.</p></div>
</body></html>`;

test('a link to an empty TeX4ht target before a heading reaches the visible section after a rebuild', () => {
  const doc = parse(`<html><body>
    <p>See <a href="#S1">Section 1</a> and <a href="#note">the note</a>.</p>
    <p class="indent">  <a id="S1"></a> </p><h3 class="likesectionHead"><a id="x1-1000"></a>1 Results</h3>
    <p><a id="note"></a>Note about these results.</p><h3 id="next">Conclusion</h3>
  </body></html>`);
  assert.ok(doc);
  const [prose, heading] = doc.body;
  assert.ok(prose.t === 'p' && heading.t === 'heading');
  assert.equal(heading.id, 'x1-1000');
  assert.deepEqual(prose.children.flatMap(item => item.t === 'ref' ? [item.target] : []), [heading.id, 'note']);
});

test('reads TeX4ht scientific structure and cross-references from a captured local conversion', () => {
  const doc = parse(captured);
  assert.ok(doc);
  assert.equal(doc.source, 'editor');
  assert.equal(doc.sourceUrl, sourceUrl);
  assert.equal(doc.lang, undefined);
  assert.equal(doc.license, undefined);
  assert.equal(doc.title && plainText(doc.title.children), 'Trusted conversion probe');
  assert.equal(doc.abstract.length, 1);
  assert.deepEqual(doc.body.map(block => block.t), ['heading', 'p', 'equation', 'p', 'figure', 'table']);
  const [heading, prose, equation, , figure, table] = doc.body;
  assert.equal(heading.t === 'heading' && heading.label, '1');
  assert.equal(heading.t === 'heading' && heading.id, 'x1-10001');
  assert.equal(heading.t === 'heading' && heading.level, 2);
  assert.ok(prose.t === 'p');
  assert.ok(all(prose.children).some(item => item.t === 'ref' && item.target === 'Xref:one' && item.cites));
  assert.ok(all(prose.children).some(item => item.t === 'ref' && item.target === 'fn1x0' && !item.cites));
  assert.ok(equation.t === 'equation');
  assert.equal(equation.id, 'x1-1005r1');
  assert.equal(equation.label, '(1)');
  assert.match(equation.mathml ?? '', /<mfrac>/);
  assert.ok(figure.t === 'figure');
  assert.equal(figure.label, 'Figure 1');
  assert.equal(plainText(figure.caption), 'PNG scientific figure.');
  assert.deepEqual(figure.images, [{ src: 'blob:png', mimeType: 'image/png', width: 56, height: 56 }]);
  assert.ok(table.t === 'table');
  assert.deepEqual(table.rows.map(row => row.map(cell => plainText(cell.content))), [['Name', 'Value'], ['alpha', '42']]);
  assert.equal(doc.references[0].id, 'Xref:one');
  assert.equal(doc.references[0].label, '1');
  assert.equal(doc.references[0].year, '2026');
  assert.equal(doc.references[0].text, 'A. Author. Reference title. 2026.');
  assert.equal(doc.notes[0].id, 'fn1x0');
  assert.equal(doc.notes[0].label, '1');
  assert.ok(all(doc.notes[0].content).some(item => item.t === 'math'));
  assert.deepEqual(doc.readingIssues, []);
});

test('Reader preserves independent TeX delimiter sizes in inline and displayed math', () => {
  const expression = '<mo fence="true" mathsize="1.19em">(</mo><mi>x</mi><mo fence="true" mathsize="1.61em">)</mo>';
  const display = '<mstyle mathsize="2.03em"><mrow><mo fence="true" form="prefix">[</mo><mrow></mrow><mo fence="true" form="postfix"></mo></mrow></mstyle><mi>y</mi><mo fence="true" mathsize="2.45em">]</mo>';
  const doc = parse(`<html><body><p>Inline <math>${expression}</math></p><math display="block">${display}</math></body></html>`);
  assert.ok(doc);
  const [paragraph, equation] = doc.body;
  assert.ok(paragraph.t === 'p' && equation.t === 'equation');
  const inline = paragraph.children.find(item => item.t === 'math');
  assert.ok(inline);
  for (const [markup, expected] of [[inline.mathml, ['1.19em', '1.61em']], [equation.mathml, ['2.03em', '2.45em']]] as const) {
    const { document } = parseHTML(markup);
    const sized = [...document.querySelectorAll('[mathsize]')];
    assert.deepEqual(sized.map(element => element.getAttribute('mathsize')), expected);
    assert.ok(sized.every(element => element.localName === 'mo' && element.textContent?.trim()));
  }
});

test('Reader preserves fixed-size TeX relations inside a conditional probability', () => {
  const { window } = new JSDOM();
  const xml = (source: string) => new window.DOMParser().parseFromString(source, 'application/xml');
  const sizes = ['1.19em', '1.61em', '2.03em', '2.45em'];
  // Captured TeX4ht output for the four sizes of the conditional bar, with whitespace removed.
  const formulas = sizes.map(size => `<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mi>P</mi><mo class="MathClass-open" stretchy="false">(</mo><mi>A</mi><mo fence="false" form="infix" stretchy="false" mathsize="${size}">|</mo><mi>B</mi><mo class="MathClass-close" stretchy="false">)</mo></math>`);
  const doc = parseEditorHtml(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${formulas.join('. ')}</p></body></html>`, sourceUrl, assets, xml);
  const paragraph = doc?.body[0];
  assert.ok(paragraph?.t === 'p');
  const equations = paragraph.children.filter(item => item.t === 'math');
  assert.equal(equations.length, sizes.length);
  for (const [index, equation] of equations.entries()) {
    const math = xml(equation.mathml);
    assert.equal(math.documentElement.textContent, 'P(A|B)');
    const relation = math.querySelector('mo[fence="false"][form="infix"][stretchy="false"]');
    assert.equal(relation?.textContent, '|');
    assert.equal(relation.getAttribute('mathsize'), sizes[index]);
    assert.equal(math.querySelectorAll('[mathsize]').length, 1);
  }
});

test('Reader drops inherited, unsupported or misplaced relation sizes', () => {
  const doc = parse(`<html><body><math display="block"><mstyle mathsize="2.45em"><mo form="infix" fence="false" stretchy="false">|</mo></mstyle>
    <mo form="infix" fence="false" stretchy="false" mathsize="999em">|</mo>
    <mo form="prefix" fence="false" stretchy="false" mathsize="1.19em">|</mo>
    <mo form="infix" fence="false" stretchy="true" mathsize="1.19em">|</mo>
    <mo form="infix" fence="false" stretchy="false" mathsize="1.19em"><mi>x</mi></mo>
    <mo form="infix" fence="false" stretchy="false" mathsize="1.19em"></mo></math></body></html>`);
  const equation = doc?.body[0];
  assert.ok(equation?.t === 'equation');
  const { document } = parseHTML(equation.mathml);
  assert.equal(document.querySelector('[mathsize]'), null);
  assert.equal(document.querySelector('math')?.textContent.replace(/\s/g, ''), '||||x');
});

test('Reader drops unsupported math sizes and retains their mathematical content', () => {
  const doc = parse('<html><body><math display="block"><mo fence="true" mathsize="999em">(</mo><mstyle mathsize="2.45em"><mstyle mathsize="2.45em"><mi mathsize="2.45em">x</mi></mstyle></mstyle><mo mathsize="2em 3em">+</mo><mo fence="true" mathsize="inherit">)</mo></math></body></html>');
  const equation = doc?.body[0];
  assert.ok(equation?.t === 'equation');
  const { document } = parseHTML(equation.mathml);
  assert.ok(!document.querySelector('[mathsize]'), 'font scales cannot compound around ordinary content');
  assert.equal(document.querySelector('math')?.textContent, '(x+)');
});

test('parses the captured XHTML through the default XML document path', () => {
  const { window } = new JSDOM();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  try {
    const doc = parseEditorHtml(captured, sourceUrl, assets);
    assert.ok(doc);
    assert.deepEqual(doc.body.map(block => block.t), ['heading', 'p', 'equation', 'p', 'figure', 'table']);
    assert.equal(doc.references[0].id, 'Xref:one');
    assert.equal(doc.notes[0].id, 'fn1x0');
    const equation = doc.body[2];
    assert.ok(equation.t === 'equation');
    assert.match(equation.mathml ?? '', /<mfrac>/);
    // AASTeX's column switch used to close a paragraph inside this footnote link.
    const broken = captured.replace('<sup class="textsuperscript">1</sup></a></span><span class="ecrm-0800">', '</p><p><sup class="textsuperscript">1</sup></a></span><span class="ecrm-0800">');
    assert.equal(parseEditorHtml(broken, sourceUrl, assets), null);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'DOMParser', previous);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
    window.close();
  }
});

// Captured from native conversions of the AASTeX 7-style class in reader-document.rs, with the
// title page marked and without it; whitespace, a footnote and the formulas are shortened.
const aastex = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title></title></head><body>
<div class="maketitle"><p class="noindent"><span class="cmbx-12">Synthetic AASTeX article</span><a id="Q1-1-0"></a></p>
<p class="noindent"><span class="author">Ada Author</span><sup class="textsuperscript"><span class="cmr-9">1</span></sup></p>
<p class="noindent"><span class="cmti-9">Example Institute</span>
<div class="abstractheading">ABSTRACT</div>
<div class="abstract"><span class="cmr-9">Required abstract with </span><math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><msup><mi>x</mi><mn>2</mn></msup></math><span class="cmr-9">.</span></div>
</p></div>
<p class="indent"></p>
<h3 class="sectionHead"><span class="titlemark">1.   </span> <a id="x1-10001"></a>Introducción</h3>
<p class="noindent">Texto traducido with <math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mi>E</mi></math>. See Sections <a href="#x1-20002">2</a> and <a href="#x1-30002.1">2.1</a>.</p>
<h3 class="sectionHead"><span class="titlemark">2.   </span> <a id="x1-20002"></a>Método</h3>
<h4 class="subsectionHead"><span class="titlemark">2.1.   </span> <a id="x1-30002.1"></a>Detail</h4>
<p class="noindent">Back to Section <a href="#x1-10001">1</a>.</p>
<h3 class="likesectionHead"><a id="x1-4000"></a>Acknowledgments</h3>
<p class="noindent">We thank the reviewers.</p>
</body></html>`;
const unmarkedAastex = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title></title></head><body>
<span class="cmbx-12">Synthetic AASTeX article</span><a id="Q1-1-0"></a>
<p class="noindent"><span class="cmti-9">Example Institute</span>
<div class="abstractheading">ABSTRACT</div>
<div class="abstract"><span class="cmr-9">Required abstract with </span><math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><msup><mi>x</mi><mn>2</mn></msup></math><span class="cmr-9">.</span></div>
</p>
<p class="noindent">1. INTRODUCCIÓN<a id="x1-2rdoc"></a></p>
<p class="indent">Texto traducido.</p>
</body></html>`;

test('keeps an AASTeX abstract set on the title page and leaves the title page and its abstract label out of the text', () => {
  const { window } = new JSDOM();
  const parseXml = (html: string) => parseEditorHtml(html, sourceUrl, assets, source => new window.DOMParser().parseFromString(source, 'application/xml'));
  try {
    const doc = parseXml(aastex);
    assert.ok(doc);
    assert.deepEqual(doc.abstract.flatMap(blockInlines).map(plainText), ['Required abstract with .']);
    assert.ok(all(doc.abstract.flatMap(blockInlines).flat()).some(item => item.t === 'math'));
    assert.deepEqual(doc.body.map(block => (block.t === 'heading' ? [block.level, block.label, plainText(block.children).trim()] : block.t)), [
      [2, '1.', 'Introducción'], 'p', [2, '2.', 'Método'], [3, '2.1.', 'Detail'], 'p', [2, undefined, 'Acknowledgments'], 'p',
    ]);
    const headings = doc.body.flatMap(block => (block.t === 'heading' ? [block.id] : []));
    const targets = all(doc.body.flatMap(blockInlines).flat()).flatMap(item => (item.t === 'ref' ? [item.target] : []));
    assert.deepEqual(targets, [headings[1], headings[2], headings[0]]);
    const unmarked = parseXml(unmarkedAastex);
    assert.ok(unmarked);
    assert.deepEqual(unmarked.abstract.flatMap(blockInlines).map(plainText), ['Required abstract with .']);
    assert.ok(!unmarked.body.flatMap(blockInlines).map(plainText).some(text => text.trim() === 'ABSTRACT'));
  } finally {
    window.close();
  }
});

// Captured from a native conversion of a Spanish amsart fixture; whitespace and font spans are shortened.
const spanishBibliography = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title></title></head><body>
<h4 class="subsectionHead"><a id="x1-1000"></a>Agradecimientos</h4>
<p class="noindent">AP cuenta con el apoyo <span class="cite">[<a href="#XBall">1</a>]</span>.</p>
<h3 class="sectionHead"><a id="x1-2000"></a>Referencias</h3>
<p class="noindent"></p><div class="thebibliography">
<p class="bibitem"><span class="biblabel">[1] <span class="bibsp"> </span></span><a id="XBall"></a>K. Ball, <span class="cmti-8">The plank problem for symmetric bodies</span>, Invent. Math. 104 (1991), 535–543.</p></div>
</body></html>`;

test('leaves the bibliography heading in any language to the reader and keeps a heading that opens text', () => {
  const outline = (html: string) => parse(html)?.body.map(block => (block.t === 'heading' ? plainText(block.children) : block.t));
  assert.deepEqual(outline(spanishBibliography), ['Agradecimientos', 'p']);
  assert.deepEqual(parse(spanishBibliography)?.references.map(reference => reference.id), ['XBall']);
  const introduced = spanishBibliography.replace('<p class="noindent"></p>', '<p class="noindent">Fuentes consultadas.</p>');
  assert.deepEqual(outline(introduced), ['Agradecimientos', 'p', 'Referencias', 'p']);
});

test('keeps PDF figures, table spans and nested list blocks', () => {
  const doc = parse(`<html><body><div class="figure"><a id="pdf"></a><p><img src="figure-.png" alt="Measured curve"/></p><div class="caption"><span class="id">Figure 2:</span> PDF figure.</div></div>
  <div class="table"><a id="measurements"></a><div class="caption"><span class="id">Table 1:</span> Measurements.</div><table class="tabular"><tr><th colspan="2">Group</th></tr><tr><td rowspan="2">a</td><td>1</td></tr><tr><td>2</td></tr></table></div>
  <ol><li><p>First premise.</p><ul><li>Nested evidence.</li></ul><p>Conclusion.</p></li><li>Second premise.</li></ol></body></html>`);
  assert.ok(doc);
  const [figure, table, list] = doc.body;
  assert.ok(figure.t === 'figure');
  assert.deepEqual(figure.images, [{ src: 'blob:pdf', mimeType: 'application/pdf', alt: 'Measured curve' }]);
  assert.ok(table.t === 'table');
  assert.equal(table.label, 'Table 1');
  assert.equal(table.rows[0][0].header, true);
  assert.equal(table.rows[0][0].colSpan, 2);
  assert.equal(table.rows[1][0].rowSpan, 2);
  assert.ok(list.t === 'list');
  assert.equal(list.ordered, true);
  assert.deepEqual(list.itemBlocks?.[0].map(block => block.t), ['p', 'list', 'p']);
  assert.equal(plainText(list.items[0]), 'First premise.\nNested evidence.\nConclusion.');
});

// Captured from a local TeX4ht subcaption conversion; whitespace is shortened and the final cross-reference paragraph is synthetic.
const subfigures = `<html><body><p class="noindent">Some paragraph.</p><hr class="figure"/><div class="figure">
<div class="subfigure"><p class="noindent"></p><p class="noindent"><img src="figure.png" alt="PIC" width="56" height="56"/><a id="x1-2r1"></a></p>
<div class="caption"><span class="id"><span class="cmr-9">(a) </span></span><span class="content"><span class="cmr-9">First measurement details.</span></span></div></div>
<div class="subfigure"><p class="noindent"></p><p class="noindent"><img src="figure.png" alt="PIC" width="56" height="56"/><a id="x1-3r2"></a></p>
<div class="caption"><span class="id"><span class="cmr-9">(b) </span></span><span class="content"><span class="cmr-9">Second measurement details.</span></span></div></div>
<a id="x1-4r1"></a><div class="caption"><span class="id">Figure 1: </span><span class="content">Overall comparison.</span></div>
</div><hr class="endfigure"/>
<p>See <a href="#x1-2r1">panel a</a>, <a href="#x1-3r2">panel b</a>, and <a href="#x1-4r1">Figure 1</a>.</p></body></html>`;

test('preserves both subfigure captions and targets along with the overall figure caption and target', () => {
  const doc = parse(subfigures);
  assert.ok(doc);
  const figure = doc.body.find(block => block.t === 'figure');
  assert.ok(figure);
  assert.equal(figure.id, 'x1-4r1');
  assert.equal(figure.label, 'Figure 1');
  assert.equal(plainText(figure.caption), 'Overall comparison.');
  assert.deepEqual(figure.images.map(image => ({ id: image.id, label: image.label, caption: plainText(image.caption ?? []) })), [
    { id: 'x1-2r1', label: '(a)', caption: 'First measurement details.' },
    { id: 'x1-3r2', label: '(b)', caption: 'Second measurement details.' },
  ]);
  const targets = new Set([figure.id, ...figure.images.map(image => image.id)]);
  assert.ok(all(doc.body.flatMap(blockInlines).flat()).filter(item => item.t === 'ref').every(item => targets.has(item.target)));
  assert.deepEqual(blockInlines(figure).map(plainText), ['First measurement details.', 'Second measurement details.', 'Overall comparison.']);
  assert.deepEqual(doc.readingIssues, []);
});

test('preserves a multi-image panel caption once and reports its lost grouping', () => {
  const doc = parse('<html><body><div class="figure"><a id="outer"></a><div class="subfigure"><a id="panel"></a><img src="figure.png"/><img src="figure-.png"/><div class="caption"><span class="id">(a)</span>Two-view measurement.</div></div><div class="caption"><span class="id">Figure 1:</span>Comparison.</div></div></body></html>');
  assert.ok(doc);
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  assert.equal(figure.id, 'outer');
  assert.equal(figure.images[0].id, 'panel');
  assert.deepEqual(figure.images.map(image => image.caption && plainText(image.caption)), [undefined, 'Two-view measurement.']);
  assert.equal(plainText(figure.caption), 'Comparison.');
  assert.deepEqual(doc.readingIssues, [{ kind: 'conversion', target: 'panel', label: '(a)' }]);
});

// Captured from the confined native BibLaTeX conversion; whitespace is shortened.
const biblatex = `<html><body><p class="noindent">Evidence [<a id="x1-2"></a>1].</p>
<h3 class="sectionHead"><a id="x1-1000"></a>References</h3><p class="noindent"></p>
<dl class="thebibliography"><dt id="X0-reference" class="thebibliography">[1]</dt><dd id="bib-1" class="thebibliography">
<p class="noindent">Ada Author. “Captured biblatex reference”. In: <span class="cmti-10">Example </span>(2026).</p></dd></dl>
</body></html>`;

test('reads the captured BibLaTeX definition-list bibliography as references', () => {
  const doc = parse(biblatex);
  assert.ok(doc);
  assert.equal(doc.references.length, 1);
  assert.deepEqual(doc.references[0], {
    id: 'X0-reference', label: '1', authors: [], text: 'Ada Author. “Captured biblatex reference”. In: Example (2026).',
    year: '2026', doi: undefined, arxiv: undefined, url: undefined,
  });
  assert.deepEqual(doc.body.map(block => block.t), ['p']);
  assert.deepEqual(doc.readingIssues, []);
});

test('connects citations to either BibLaTeX entry anchor without guessing from a numbered text citation', () => {
  const doc = parse(biblatex.replace('Evidence [<a id="x1-2"></a>1].', 'Evidence [<a href="#X0-reference">1</a>] and <a href="#bib-1">the entry</a>.'));
  assert.ok(doc);
  const citations = all(doc.body.flatMap(blockInlines).flat()).filter(item => item.t === 'ref');
  assert.deepEqual(citations.map(item => ({ target: item.target, cites: item.cites })), [
    { target: 'X0-reference', cites: true }, { target: 'X0-reference', cites: true },
  ]);
  const unlinked = parse(biblatex);
  assert.ok(unlinked);
  assert.equal(all(unlinked.body.flatMap(blockInlines).flat()).filter(item => item.t === 'ref').length, 0);
});

test('preserves explicit languages and only accepts native passage tokens and palette colors', () => {
  const token = 'c'.repeat(64);
  const doc = parse(`<html lang="de"><body><p>Original <span lang="es" data-papertok-passage="${token}" data-papertok-color="teal">Texto <span class="ecbx-1000">traducido</span>.</span></p><div lang="fr"><p>Texte français.</p></div><p><span data-papertok-passage="short" data-papertok-color="teal">Invalid token.</span><span data-papertok-passage="${token}" data-papertok-color="red">Invalid color.</span></p></body></html>`);
  assert.ok(doc);
  assert.equal(doc.lang, 'de');
  assert.deepEqual(doc.body.map(block => block.lang), ['de', 'fr', 'de']);
  const content = all(doc.body.flatMap(blockInlines).flat());
  const highlighted = content.filter(item => item.t === 'highlight');
  assert.equal(highlighted.length, 1);
  assert.equal(highlighted[0].token, token);
  assert.equal(highlighted[0].color, 'teal');
  assert.equal(plainText(highlighted[0].children), 'Texto traducido.');
  assert.ok(content.some(item => item.t === 'language' && item.lang === 'es'));
  assert.ok(content.some(item => item.t === 'strong' && plainText(item.children) === 'traducido'));
});

test('rebuilds safe MathML and rejects markup execution, external assets and missing build assets', () => {
  const doc = parse(`<html><body><script>alert('leak')</script><p onclick="alert(1)">Safe <a href="javascript:alert(1)">unsafe link</a> <a href="https://example.org/paper">external reference</a><math xmlns="http://www.w3.org/1998/Math/MathML" onclick="alert(1)"><mi style="background:url(https://evil.test)">x</mi><script>leak()</script></math></p>
  <div class="figure" id="external"><img src="https://evil.test/image.png"/></div><div class="figure" id="missing"><img src="missing.png"/></div><div class="figure" id="traversal"><img src="../figure.png"/></div><div class="figure" id="bad-manifest"><img src="remote.png"/></div></body></html>`, new Map([...assets, ['remote.png', { src: 'https://evil.test/image.png', mimeType: 'image/png' }]]));
  assert.ok(doc);
  const content = all(doc.body.flatMap(blockInlines).flat());
  assert.deepEqual(content.filter(item => item.t === 'link').map(item => item.href), ['https://example.org/paper']);
  assert.equal(content.filter(item => item.t === 'math').map(item => item.mathml).join(''), '<math><mi>x</mi></math>');
  assert.ok(!plainText(content).includes('leak'));
  assert.deepEqual(doc.readingIssues?.map(item => [item.kind, item.target]), [['figure', 'external'], ['figure', 'missing'], ['figure', 'traversal'], ['figure', 'bad-manifest']]);
  assert.ok(doc.body.filter(block => block.t === 'figure').every(block => block.images.length === 0));
});

test('reports conversion loss while retaining available prose', () => {
  const doc = parse('<html><body><p>Available prose.</p><dl id="terms"><dt>Term</dt><dd>Definition.</dd></dl><p id="failed"><span class="tex4ht-error">Unsupported source.</span></p></body></html>');
  assert.ok(doc);
  assert.equal(doc.conversionErrors, 2);
  assert.deepEqual(doc.body.flatMap(blockInlines).map(plainText), ['Available prose.', 'Term', 'Definition.', 'Unsupported source.']);
  assert.equal(doc.readingIssues?.[0].target, 'terms');
});

test('preserves paragraphs inside a passage wrapper and prose in textual floats', () => {
  const doc = parse(`<html><body><span data-papertok-passage="${'d'.repeat(64)}" data-papertok-color="rose" lang="es"><p>Primero.</p><p>Segundo.</p></span><div class="figure" id="algorithm"><p>Algorithm input.</p><ol><li>Compute the result.</li></ol><div class="caption">Algorithm 1: An exact method.</div></div></body></html>`);
  assert.ok(doc);
  assert.deepEqual(doc.body.map(block => block.t), ['p', 'p', 'p', 'list', 'p']);
  assert.deepEqual(doc.body.slice(0, 2).map(block => block.lang), ['es', 'es']);
  for (const block of doc.body.slice(0, 2)) {
    assert.ok(block.t === 'p');
    assert.equal(block.children[0].t, 'highlight');
  }
  assert.deepEqual(doc.body.flatMap(blockInlines).map(plainText), ['Primero.', 'Segundo.', 'Algorithm input.', 'Compute the result.', 'Algorithm 1: An exact method.']);
  assert.deepEqual(doc.readingIssues, [{ kind: 'conversion', target: 'algorithm' }]);
});

test('preserves the separate prior alternatives in a TeX4ht single-column cell without a conversion warning', () => {
  // TBL-6 from the AASTeX paper: the MathML is shortened, retaining both distinct bounds.
  const doc = parse(`<html><body><table id="priors"><tr><td>Normalization</td><td><div class="tabular"><table id="TBL-6" class="tabular">
    <colgroup><col /></colgroup><tr><td><math><mi>U</mi><mfenced><mn>0</mn><mrow><mn>1.77</mn><mo>×</mo><msup><mn>10</mn><mn>6</mn></msup></mrow></mfenced><mtext> for ST</mtext></math></td></tr>
    <tr><td></td></tr><tr><td colspan="1"></td></tr><tr><td> </td></tr><tr><td></td></tr>
    <tr><td><math><mi>U</mi><mfenced><mn>0</mn><mrow><mn>1.80</mn><mo>×</mo><msup><mn>10</mn><mn>6</mn></msup></mrow></mfenced><mtext> for ST-U</mtext></math></td></tr>
  </table></div></td></tr></table></body></html>`);
  assert.ok(doc);
  assert.deepEqual(doc.readingIssues, []);
  assert.equal(doc.conversionErrors, 0);
  const table = doc.body[0];
  assert.ok(table.t === 'table');
  assert.equal(table.rows.length, 1);
  assert.equal(table.rows[0].length, 2);
  const content = table.rows[0][1].content.filter(item => item.t !== 'text' || item.text.trim());
  assert.deepEqual(content.map(item => item.t), ['math', 'break', 'math']);
  assert.ok(content[0].t === 'math' && content[2].t === 'math');
  assert.match(content[0].mathml, /<mn>1\.77<\/mn>.*<mtext> for ST<\/mtext>/);
  assert.match(content[2].mathml, /<mn>1\.80<\/mn>.*<mtext> for ST-U<\/mtext>/);
});

test('keeps warnings for nested grids, headers, captions, merged cells and further nesting', () => {
  for (const nested of [
    '<tr><td>Prior</td><td>Bound</td></tr>',
    '<tr><th>Prior</th></tr>',
    '<caption>Prior distribution</caption><tr><td>Bound</td></tr>',
    '<tr><td colspan="2">Merged</td></tr>',
    '<tr><td rowspan="0">Merged</td></tr>',
    '<tr><td colspan="-1">Invalid span</td></tr>',
    '<tr><td><p>First.</p><p>Second.</p></td></tr>',
    '<tr><td><table><tr><td>Deep</td></tr></table></td></tr>',
    'Unstructured content<tr><td>Bound</td></tr>',
  ]) {
    const doc = parse(`<html><body><table><tr><td><table id="nested">${nested}</table></td></tr></table></body></html>`);
    assert.ok(doc);
    assert.ok(doc.readingIssues?.some(issue => issue.kind === 'conversion' && issue.target === 'nested'), nested);
  }
});

test('retains explicit line breaks for reading and agent context', () => {
  const doc = parse('<html><body><p>First<br/>Second</p><table><tr><td><table><tr><td>Prior ST</td></tr><tr><td>Prior ST-U</td></tr></table></td></tr></table></body></html>');
  assert.ok(doc);
  assert.deepEqual(doc.body.flatMap(blockInlines).map(plainText), ['First\nSecond', '', 'Prior ST\nPrior ST-U']);
});

test('reports malformed table spans and unsupported mathematical structures', () => {
  const doc = parse('<html><body><table id="table"><tr><td rowspan="0" colspan="-2">Value</td></tr></table><p><math id="formula"><maction><mi>x</mi></maction></math></p></body></html>');
  assert.ok(doc);
  const table = doc.body[0];
  assert.ok(table.t === 'table');
  assert.equal(table.rows[0][0].rowSpan, 0);
  assert.equal(table.rows[0][0].colSpan, 1);
  assert.deepEqual(doc.readingIssues, [{ kind: 'conversion', target: 'table' }, { kind: 'conversion', target: 'formula' }]);
});

test('bounds input and nesting and rejects documents without reading content', () => {
  assert.equal(parse(''), null);
  assert.equal(parse('<html><body><div class="maketitle">Title only.</div></body></html>'), null);
  assert.equal(parse(`<html><body>${'<span>'.repeat(130)}Text${'</span>'.repeat(130)}</body></html>`), null);
  assert.equal(parse('x'.repeat(8 * 1024 * 1024 + 1)), null);
});

test('a long paper dense with formulas keeps its Reader text', () => {
  // 2611.40777 converts to about 103,000 nodes under its body.
  const formula = '<p>Let <math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mi>x</mi><mo>=</mo><mn>1</mn></math>.</p>\n';
  const doc = parse(`<html xmlns="http://www.w3.org/1999/xhtml"><body><h3 class="sectionHead">Result</h3>${formula.repeat(10_300)}</body></html>`);
  assert.equal(doc?.body.filter(block => block.t === 'p').length, 10_300);
});
