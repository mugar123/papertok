import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block, Cell, FullText, Inline } from './full-text.ts';
import { readerCitation, readerSource } from './reader-source.ts';

Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });

const prose = (text: string): Inline[] => [{ t: 'text', text }];
const paragraph = (text: string): Block => ({ t: 'p', children: prose(text) });
const cell = (text: string, rowSpan = 1, colSpan = 1, header = false): Cell =>
  ({ content: prose(text), rowSpan, colSpan, header });
const paper = (...body: Block[]): FullText => ({
  source: 'editor', sourceUrl: 'papertok-editor://saved', conversionErrors: 0,
  body, abstract: [], notes: [], references: [],
});

test('the editable article follows the saved title, prose, formatting and references', () => {
  const doc = paper(
    { t: 'heading', id: 'sec:2', level: 2, label: 'II', children: prose('Résultats') },
    { t: 'p', children: [
      { t: 'strong', children: prose('Updated') }, ...prose(' costs $5 & 10% of x_y. '),
      { t: 'language', lang: 'es', children: [{ t: 'em', children: prose('Sí') }] },
      { t: 'break' }, { t: 'link', href: 'https://example.org/a_b?q=5%20m&v=1#data', children: prose('Data') },
      { t: 'sup', children: [{ t: 'ref', target: 'note:1', children: prose('a') }] },
      { t: 'ref', target: 'r1', cites: true, children: prose('[A]') },
      ...prose(' H'), { t: 'sub', children: prose('2') }, ...prose('O. '), { t: 'code', children: prose('a_b') },
    ] },
  );
  doc.title = { t: 'heading', level: 1, children: prose('Edited title') };
  doc.license = 'CC BY 4.0';
  doc.affiliations = ['Institute of A & B'];
  doc.abstract = [paragraph('α ≤ β.')];
  doc.notes = [{ id: 'note:1', label: 'a', content: prose('Revised footnote.') }];
  doc.references = [
    { id: 'r1', label: 'A', authors: ['A. Nobel', 'B. Park'], title: 'Water', venue: 'Science', year: '2019', doi: '10.1234/abc_1', text: '' },
    { id: 'r2', label: 'B', authors: [], text: 'Single citation line, 2021.', year: '2021', pmid: '449', arxiv: '2203.00001' },
  ];
  const { tex, assets, needsPrint } = readerSource(doc, 'Original title');
  assert.equal(needsPrint, false);
  assert.deepEqual(assets, []);
  assert.ok(tex.includes('CC BY 4.0'));
  assert.ok(tex.includes('\\title{Edited title}'));
  assert.ok(!tex.includes('Original title'));
  assert.ok(tex.includes('Institute of A \\& B'));
  assert.ok(tex.includes('\\begin{abstract}\n\\ensuremath{\\alpha} \\ensuremath{\\leq} \\ensuremath{\\beta}.'));
  assert.ok(tex.includes('\\hypertarget{sec:2}{}\\section*{II Résultats}'));
  assert.ok(tex.includes('\\textbf{Updated} costs \\$5 \\& 10\\% of x\\_y. \\emph{Sí}'));
  assert.ok(tex.includes('\\href{https://example.org/a\\_b?q=5\\%20m\\&v=1\\#data}{Data}'));
  assert.ok(tex.includes('\\textsuperscript{\\hyperlink{note:1}{a}}'));
  assert.ok(tex.includes('\\hyperlink{r1}{[A]}'));
  assert.ok(tex.includes('H\\textsubscript{2}O. \\texttt{a\\_b}'));
  assert.ok(tex.includes('Revised footnote.'));
  assert.ok(tex.includes('A. Nobel, B. Park. Water. Science. 2019. doi:10.1234/abc\\_1'));
  assert.ok(tex.includes('Single citation line, 2021. PMID 449. arXiv:2203.00001'));
  assert.ok(tex.endsWith('\\end{document}\n'));
});

test('nested list edits take precedence over their flattened copy and tables preserve cell spans', () => {
  const doc = paper(
    { t: 'list', ordered: true, items: [prose('Old copy'), prose('[1] Continue')], itemBlocks: [[
      paragraph('Revised step'), { t: 'list', ordered: false, items: [prose('Detail')] },
    ]] },
    { t: 'table', label: 'Table 2', caption: prose('Counts'), rows: [
      [cell('Group', 2, 1, true), cell('Interval', 1, 2, true)], [cell('Low'), cell('High')],
      [cell('[34] A'), cell('3 & 4'), cell('95%')],
    ] },
  );
  const { tex, needsPrint } = readerSource(doc, 'Fallback title');
  assert.equal(needsPrint, false);
  assert.ok(tex.includes('\\title{Fallback title}'));
  assert.ok(!tex.includes('Old copy'));
  assert.ok(tex.includes('\\begin{enumerate}\n\\item{} Revised step\n\n\\begin{itemize}\n\\item{} Detail'));
  assert.ok(tex.includes('\\item{} [1] Continue'));
  assert.ok(tex.includes('\\textbf{Table 2} Counts'));
  assert.ok(tex.includes('\\multirow{2}{=}{\\textbf{Group}} & \\multicolumn{2}'));
  assert.ok(tex.includes(' & Low & High \\\\[0pt]\n[34] A & 3 \\& 4 & 95\\%'));
});

test('one-line and structured citations retain their identifiers without doubling punctuation', () => {
  const entry = { id: 'ref', label: '1', authors: ['A. Doe'], title: 'What changed?', year: '2022', doi: '10.1234/abc_1' };
  assert.equal(readerCitation({ ...entry, text: '' }), 'A. Doe. What changed? 2022. doi:10.1234/abc_1');
  assert.equal(readerCitation({ ...entry, text: 'A. Doe. What changed? (2022).' }), 'A. Doe. What changed? (2022). doi:10.1234/abc_1');
});

test('merged cells with invalid spans still leave all the text available for editing', () => {
  const doc = paper({ t: 'table', caption: [], rows: [[cell('First'), cell('Second', 1, 1_000_000_000)]] });
  const { tex, needsPrint } = readerSource(doc, 'Table');
  assert.equal(needsPrint, true);
  assert.ok(tex.includes('First \\quad Second'));
  assert.ok(!tex.includes('\\multicolumn'));
});

test('ordinary math and equation numbers remain editable without renumbering', () => {
  const aligned = '\\begin{aligned} x &= \\sum_{i=1}^{n} x_i^2 \\\\ y &= \\text{95\\%} \\end{aligned}';
  const doc = paper(
    { t: 'p', children: [{ t: 'math', tex: '\\frac{\\alpha_i}{\\sqrt{2}}', mathml: '<math/>' }] },
    { t: 'equation', tex: aligned, label: '(2a)' },
  );
  const { tex, needsPrint } = readerSource(doc, 'Equations');
  assert.equal(needsPrint, false);
  assert.ok(tex.includes('\\(\\frac{\\alpha_i}{\\sqrt{2}}\\)'));
  assert.ok(tex.includes(aligned + ' \\tag*{(2a)}'));
});

test('a saved TeX4ht edit returns to LaTeX with its ligatures and split digits intact', () => {
  const mathml = '<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mrow>'
    + '<msubsup><mrow><mi>x</mi></mrow><mrow><mn>1</mn></mrow><mrow><mn>2</mn></mrow></msubsup> '
    + '<mo stretchy="false">+</mo> '
    + '<msubsup><mrow><mi>y</mi></mrow><mrow><mn>1</mn><mn>2</mn></mrow><mrow><mn>2</mn></mrow></msubsup>'
    + '</mrow></math>';
  const doc = paper(
    { t: 'heading', id: 'x1-1000', level: 2, children: prose('Results') },
    { t: 'p', children: [...prose('A ﬁxed ﬁeld. The oﬀset in ﬂow is '), { t: 'math', mathml }, ...prose('.')] },
  );
  const { tex, needsPrint } = readerSource(doc, 'An eﬃcient baﬄe');
  assert.equal(needsPrint, false);
  assert.ok(tex.includes('\\title{An efficient baffle}'));
  assert.ok(tex.includes('\\hypertarget{x1-1000}{}\\section*{Results}'));
  assert.ok(tex.includes('A fixed field. The offset in flow is \\(x_{1}^{2} + y_{12}^{2}\\).'));
  assert.ok(!tex.includes('msubsup'));
  assert.ok(readerSource(paper(paragraph('cm²')), 'Area').tex.includes('cm²'));
});

test('common MathML equations preserve fractions, roots, scripts, symbol names and labels', () => {
  const doc = paper({ t: 'equation', label: '(9)', mathml: '<math><mrow>'
    + '<msub><mi>α</mi><mi>k</mi></msub><mo>≤</mo>'
    + '<mfrac><msqrt><msup><mi>x</mi><mn>2</mn></msup></msqrt><mroot><mn>457</mn><mn>3</mn></mroot></mfrac>'
    + '<mo>−</mo><mi mathvariant="bold">v</mi><mo>+</mo><mi>omega</mi></mrow></math>' });
  const { tex, needsPrint } = readerSource(doc, 'Math');
  assert.equal(needsPrint, false);
  assert.ok(tex.includes('\\alpha_{k} \\leq \\frac{\\sqrt{x^{2}}}{\\sqrt[{3}]{457}} - \\mathbf{v} + \\mathrm{omega} \\tag*{(9)}'));
});

test('accented variables, limits and rectangular matrices remain editable as formulas', () => {
  const cases = [
    ['<mover><mi>v</mi><mo>→</mo></mover>', '\\overrightarrow{v}'],
    ['<mover><mi>x</mi><mn>2</mn></mover>', '\\overset{2}{x}'],
    ['<munder><mi>p</mi><mi>k</mi></munder>', '\\underset{k}{p}'],
    ['<munderover><mo>∑</mo><mi>i</mi><mi>n</mi></munderover>', '\\mathop{\\sum}\\limits_{i}^{n}'],
    ['<menclose notation="box"><mi>y</mi></menclose>', '\\boxed{y}'],
    ['<semantics><mi>v</mi><annotation encoding="application/x-tex">ignored</annotation></semantics>', 'v'],
    ['<mtable><mtr><mtd><mi>a</mi></mtd><mtd><mi>b</mi></mtd></mtr>'
      + '<mtr><mtd><mn>0</mn></mtd><mtd><mn>1</mn></mtd></mtr></mtable>',
    '\\begin{matrix}a & b \\\\ 0 & 1\\end{matrix}'],
  ];
  for (const [markup, expected] of cases) {
    const doc = paper({ t: 'equation', mathml: `<math>${markup}</math>` });
    const result = readerSource(doc, 'Formula');
    assert.equal(result.needsPrint, false, markup);
    assert.ok(result.tex.includes(`\\[\n${expected}\n\\]`), markup);
  }
});

test('unsupported MathML stays recoverable outside the article and cannot inject a TeX command', () => {
  for (const expression of [
    '<mi>x</mi><mover><mi>v</mi></mover>',
    '<mtable><mtr><mtd rowspan="2"><mi>a</mi></mtd></mtr></mtable>',
    '<msubsup><mi>y</mi><mn>1</mn></msubsup>',
    '<mfrac linethickness="0"><mn>1</mn><mn>2</mn></mfrac>',
    '<mi>x</mi>unparsed',
    '<mi>x</mi></math><math><mn>1</mn>',
    '<mtext>^^0a\\input{other}\n\\write18</mtext>',
  ]) {
    const mathml = `<math>${expression}</math>`;
    const doc = paper({ t: 'p', children: [...prose('The result '), { t: 'math', mathml }, ...prose(' follows.')] });
    const { tex, needsPrint } = readerSource(doc, 'Formula');
    assert.equal(needsPrint, true, expression);
    const [article, original] = tex.split('\\end{document}');
    assert.ok(article.includes('The result \\ReaderMissingFormula{\\emph{[MathML formula 1]}} follows.'));
    assert.ok(!article.includes('<math'));
    assert.ok(!article.includes('textless'));
    assert.ok(original.includes('% <math>'));
    assert.ok(!tex.includes('^^'));
    assert.ok(!tex.includes('\\input'));
    assert.ok(!tex.includes('\\write'));
  }
});

test('only stored, supported image data becomes a local asset and each caption stays with its panel', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const jpeg = 'data:image/jpeg;base64,/9j/4A==';
  const pdf = 'data:application/pdf;base64,JVBERi0xLjY=';
  const doc = paper(
    { t: 'p', children: [{ t: 'formula-image', src: png }] },
    { t: 'equation', label: '(4)', image: jpeg },
    { t: 'figure', label: 'Figure 1', images: [
      { src: pdf, mimeType: 'application/pdf', label: '(a)', alt: 'x & y', caption: prose('PDF panel') },
    ], caption: prose('Joint caption') },
  );
  const { tex, assets, needsPrint } = readerSource(doc, 'Figures');
  assert.equal(needsPrint, false);
  assert.deepEqual(assets, [
    { path: 'figure-1.png', src: png }, { path: 'figure-2.jpg', src: jpeg }, { path: 'figure-3.pdf', src: pdf },
  ]);
  const [preamble, article] = tex.split('\\begin{document}');
  assert.equal(article.match(/\\includegraphics/g)?.length, 2);
  assert.ok(article.includes('{figure-1.png}'));
  assert.ok(article.includes('{figure-2.jpg} \\quad (4)'));
  assert.match(article, /\\ReaderPDF\[.*alt=\{x \\& y\}\]\{figure-3\.pdf\}/);
  assert.match(preamble, /\\pdfximage\{#2\}.*\\ifnum\\pdflastximagepages=1\s+\\includegraphics/s);
  assert.match(preamble, /\\else\s+\\emph\{\[Figure unavailable.*multiple pages/);
  assert.ok(article.includes('{figure-3.pdf}\n\n\\textbf{(a)} PDF panel\n\n\\textbf{Figure 1} Joint caption'));
  assert.ok(!tex.includes('base64,'));
});

test('images on the web are named without an extension and listed to download, numbered with the stored ones', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const remote = 'https://arxiv.org/html/1706.03762/x1.png';
  const doc = paper(
    { t: 'p', children: [{ t: 'formula-image', src: 'https://example.org/formula.svg' }] },
    { t: 'figure', label: 'Figure 1', images: [{ src: png }, { src: remote, alt: 'Attention' }], caption: prose('The model') },
  );
  const { tex, assets, figures } = readerSource(doc, 'Figures', { remoteFigures: true });
  assert.deepEqual(assets, [{ path: 'figure-2.png', src: png }]);
  assert.deepEqual(figures, [{ path: 'figure-1', url: 'https://example.org/formula.svg' }, { path: 'figure-3', url: remote }]);
  const article = tex.split('\\begin{document}')[1];
  assert.match(article, /\\includegraphics\[[^\]]*\]\{figure-1\}/);
  assert.ok(article.includes('{figure-2.png}'));
  assert.match(article, /\\includegraphics\[[^\]]*alt=\{Attention\}\]\{figure-3\}/);
  // Without the option an image on the web stays out of the project.
  assert.deepEqual(readerSource(doc, 'Figures').figures, []);
});

test('an image the Mac app would not download stays out of the source with its caption', () => {
  const at = (length: number) => 'https://example.org/'.padEnd(length, 'a');
  const figure = (src: string) => readerSource(paper({ t: 'figure', images: [{ src, alt: 'Spectrum' }], caption: prose('Photoemission data') }), 'Signals', { remoteFigures: true });
  assert.deepEqual(figure(at(8192)).figures, [{ path: 'figure-1', url: at(8192) }]);
  // The Mac app gets the encoded address: each é takes six characters.
  for (const src of [at(8193), `https://example.org/${'é'.repeat(1500)}`, 'http://example.org/x.png', 'ftp://example.org/x.png', 'https://user:key@example.org/x.png']) {
    const { tex, figures, assets } = figure(src);
    assert.deepEqual([figures, assets], [[], []], src.slice(0, 40));
    assert.ok(tex.includes('Spectrum unavailable in LaTeX'));
    assert.ok(tex.includes('Photoemission data'));
    assert.ok(!tex.includes('\\includegraphics'));
    assert.ok(!tex.includes(src));
  }
  // The other figures of the paper are still attached.
  const both = readerSource(paper({ t: 'figure', images: [{ src: at(8193) }, { src: at(40) }], caption: [] }), 'Signals', { remoteFigures: true });
  assert.deepEqual(both.figures, [{ path: 'figure-1', url: at(40) }]);
});

test('a malformed or oversized asset keeps its caption and cannot block source preparation', () => {
  for (const src of [
    'data:image/png;base64,AAAA', 'data:image/jpeg;base64,JVBERi0xLjY=',
    'data:application/pdf;base64,JVBERi0xLjZ=', 'data:image/png;base64,iVBORw0KGgo===',
    'data:image/png;base64,iVBORw0KGgoA' + 'A'.repeat(4 * Math.ceil(16 * 1024 * 1024 / 3)),
  ]) {
    const figure = paper({ t: 'figure', images: [{ src, alt: 'Spectrum' }], caption: prose('Photoemission data') });
    const output = readerSource(figure, 'Signals');
    assert.ok(output.needsPrint);
    assert.deepEqual(output.assets, []);
    assert.ok(output.tex.includes('Spectrum unavailable in LaTeX'));
    assert.ok(output.tex.includes('Photoemission data'));
    assert.ok(!output.tex.includes('base64,'));
  }
});

test('the print fallback preserves unprintable text, MathML and unavailable image information', () => {
  const cases: [Block, string][] = [
    [paragraph('中文原文'), '中文原文'], [paragraph('A 🧬 symbol'), '🧬'],
    [{ t: 'p', children: [{ t: 'math', mathml: '<math><menclose notation="roundedbox"><mi>omega</mi></menclose></math>' }] }, 'omega'],
    [{ t: 'equation', mathml: '<math><mtable><mtr><mtd columnspan="2"><mn>457</mn></mtd></mtr></mtable></math>' }, '457'],
    [{ t: 'p', children: [{ t: 'formula-image', src: 'https://example.org/x_y.png' }] }, 'https://example.org/x\\_y.png'],
    [{ t: 'figure', images: [{ src: 'blob:expired', alt: 'Electron trace' }], caption: [] }, 'Electron trace'],
    [{ t: 'figure', images: [{ src: 'data:image/webp;base64,AAAA' }], caption: prose('Unconverted') }, 'Unconverted'],
    [{ t: 'figure', images: [], caption: prose('Missing figure') }, 'Missing figure'],
    [{ t: 'pdf-only', passages: 2 }, '2 passages'],
  ];
  for (const [block, content] of cases) {
    const { tex, needsPrint, assets } = readerSource(paper(block), 'Fallback');
    assert.equal(needsPrint, true, content);
    assert.ok(tex.includes(content), content);
    assert.ok(!tex.includes('blob:'));
    assert.ok(!tex.includes('\\includegraphics'));
    assert.deepEqual(assets, []);
  }
});

test('safe MathML recovers an unsupported command or an unavailable formula image', () => {
  for (const alternate of [{ tex: '\\unknown{x}' }, { image: 'data:image/png;base64,AAAA' }]) {
    const { tex, needsPrint, assets } = readerSource(paper({ t: 'equation',
      mathml: '<math><msup><mi>x</mi><mn>2</mn></msup></math>', ...alternate,
    }), 'Formula');
    assert.equal(needsPrint, false);
    assert.ok(tex.includes('\\[\nx^{2}\n\\]'));
    assert.ok(!tex.includes('unknown'));
    assert.deepEqual(assets, []);
  }
});

test('an unavailable equation image cannot hide a missing MathML formula on later builds', () => {
  const { tex, needsPrint, assets } = readerSource(paper({ t: 'equation',
    mathml: '<math><menclose notation="circle"><mi>x</mi></menclose></math>',
    image: 'data:image/png;base64,AAAA',
  }), 'Formula');
  assert.equal(needsPrint, true);
  assert.ok(tex.includes('\\ReaderMissingFormula{\\emph{[MathML formula 1]}}'));
  assert.ok(tex.includes('<mi>x</mi>'));
  assert.deepEqual(assets, []);
});

test('a picture-only inline formula needs a replacement before editing if TeX cannot include its format', () => {
  const expression = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="16"><text x="0" y="12">y = x</text></svg>';
  const svg = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(expression);
  const formula = (src: string) => readerSource(paper({ t: 'p', children: [{ t: 'formula-image', src }] }), 'Formula');
  const unavailable = formula(svg);
  assert.equal(unavailable.needsPrint, true);
  assert.ok(unavailable.tex.includes('\\ReaderMissingFormula{\\emph{[Formula image unavailable in LaTeX]}}'));
  assert.ok(!unavailable.tex.includes('data:image/'));
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const embedded = formula(png);
  assert.ok(!embedded.tex.includes('ReaderMissingFormula'));
  assert.equal(embedded.needsPrint, false);
  assert.deepEqual(embedded.assets, [{ path: 'figure-1.png', src: png }]);
});

test('only a formula with neither LaTeX nor a picture makes the source incomplete, whatever else must be printed', () => {
  const missing = (block: Block, remoteFigures = false) => readerSource(paper(block), 'Formula', { remoteFigures });
  const unwritable = '<math><mfenced><mi>x</mi></mfenced></math>';
  const script = missing({ t: 'equation', tex: '\\mathscr{L}' });
  assert.deepEqual([script.missingFormula, script.needsPrint], [true, true]);
  assert.equal(missing({ t: 'p', children: [{ t: 'math', mathml: unwritable }] }).missingFormula, true);
  // Text to print, a figure without its file and a formula with a picture are not lost formulas.
  const greek = missing(paragraph('Ελληνικά'));
  assert.deepEqual([greek.missingFormula, greek.needsPrint], [false, true]);
  assert.equal(missing({ t: 'figure', images: [], caption: prose('Lost') }).missingFormula, false);
  assert.equal(missing({ t: 'equation', mathml: unwritable, image: 'data:image/png;base64,iVBORw0KGgo=' }).missingFormula, false);
  const picture: Block = { t: 'p', children: [{ t: 'formula-image', src: 'https://example.org/formula.png' }] };
  assert.deepEqual([missing(picture).missingFormula, missing(picture, true).missingFormula], [true, false]);
});

test('a formula with both MathML and a local image keeps the source and an editable image path', () => {
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const doc = paper({ t: 'equation', mathml: '<math><mi>signal</mi></math>', image });
  const { tex, needsPrint, assets } = readerSource(doc, 'Formula');
  assert.equal(needsPrint, true);
  assert.deepEqual(assets, [{ path: 'figure-1.png', src: image }]);
  assert.ok(tex.includes('signal'));
  assert.ok(tex.includes('{figure-1.png}'));
});

test('external prose, IDs, links and math cannot add commands, comments or preamble definitions', () => {
  const untrusted = '}\\input{other}\\end{document}^^0a%';
  const doc = paper(
    paragraph(untrusted),
    { t: 'heading', level: 2, id: untrusted, label: untrusted, children: prose(untrusted) },
    { t: 'p', children: [
      { t: 'ref', target: untrusted, children: prose('Section A') },
      { t: 'link', href: 'https://example.org/?q=' + untrusted, children: prose('Link') },
    ] },
    { t: 'equation', tex: '\\alpha + x' },
  );
  doc.mathMacros = { '\\alpha': '\\input{other}' };
  const { tex, needsPrint } = readerSource(doc, untrusted);
  assert.equal(needsPrint, true);
  assert.equal(tex.match(/\\end\{document\}/g)?.length, 1);
  assert.ok(tex.includes('\\textbackslash{}input\\{other\\}'));
  assert.ok(tex.includes('\\textbackslash{}alpha + x'));
  assert.ok(!tex.includes('\\input'));
  assert.ok(!tex.includes('^^'));
  assert.ok(!tex.includes('\\newcommand'));
});

test('unsupported commands and unbalanced math stay visible as escaped text', () => {
  for (const formula of ['\\input{file}', '\\pdfobj{file}', '\\begin{document}', '\\unknown{value}', '\\frac{1}{2',
    'x} \\end{document}', 'x ^^5cinput', 'x % comment', 'x $ y', '\\begin{aligned}x &= y\\end{cases}',
    '\\begin{array}{*{100000}{c}}x\\end{array}']) {
    const { tex, needsPrint } = readerSource(paper({ t: 'equation', tex: formula }), 'Formula');
    assert.equal(needsPrint, true, formula);
    const body = tex.slice(tex.indexOf('\\begin{document}') + '\\begin{document}'.length);
    assert.ok(!body.includes(formula), formula);
    assert.ok(tex.includes('\\emph{['), formula);
  }
});
