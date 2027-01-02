import assert from 'node:assert/strict';
import test from 'node:test';
import type { FullText } from '../../utils/full-text.ts';
import { buildAgentInstructions } from '../../utils/agent-instructions.ts';
import { reconstructionFigures, reconstructionInput, reconstructionPrompt, reconstructionReadiness } from './reconstruction.ts';

// Synthetic: a parsed full text with every kind of image the parser yields.
const doc: FullText = {
  source: 'arxiv',
  sourceUrl: 'https://arxiv.org/html/2401.00001v1',
  license: 'http://creativecommons.org/licenses/by-nd/4.0/',
  abstract: [{ t: 'p', children: [{ t: 'text', text: 'We show ' }, { t: 'formula-image', src: 'https://arxiv.org/html/x/a.png' }, { t: 'text', text: '.' }] }],
  body: [
    { t: 'heading', level: 1, label: '1', children: [{ t: 'text', text: 'Introduction' }] },
    { t: 'figure', id: 'S1.F1', label: 'Figure 1', images: [{ src: 'https://arxiv.org/html/x/f1a.png' }, { src: 'https://arxiv.org/html/x/f1b.svg' }], caption: [{ t: 'text', text: 'Two panels.' }] },
    { t: 'figure', id: 'S1.F2', label: 'Figure 2', images: [], caption: [{ t: 'text', text: 'Lost.' }] },
    { t: 'equation', id: 'S1.E1', label: '(1)', image: 'https://arxiv.org/html/x/e1.png' },
    { t: 'equation', id: 'S1.E2', label: '(2)', tex: 'a=b', image: 'https://arxiv.org/html/x/e2.png' },
    { t: 'table', caption: [], rows: [[{ header: false, colSpan: 1, rowSpan: 1, content: [{ t: 'em', children: [{ t: 'formula-image', src: 'https://arxiv.org/html/x/t.png' }] }] }]] },
  ],
  references: [],
  notes: [{ id: 'n1', label: '1', content: [{ t: 'formula-image', src: 'https://arxiv.org/html/x/n.png' }] }],
  conversionErrors: 0,
};

test('the reconstruction lists every image the text points to, in reading order, with figures without one explained', () => {
  assert.deepEqual(reconstructionFigures(doc).map(({ id, url, unavailableReason }) => ({ id, url, unavailableReason })), [
    { id: 'formula-image-1', url: 'https://arxiv.org/html/x/a.png', unavailableReason: undefined },
    { id: 'S1.F1-1', url: 'https://arxiv.org/html/x/f1a.png', unavailableReason: undefined },
    { id: 'S1.F1-2', url: 'https://arxiv.org/html/x/f1b.svg', unavailableReason: undefined },
    { id: 'S1.F2', url: undefined, unavailableReason: 'The paper’s text has no image for this figure.' },
    { id: 'S1.E1', url: 'https://arxiv.org/html/x/e1.png', unavailableReason: undefined },
    { id: 'formula-image-3', url: 'https://arxiv.org/html/x/t.png', unavailableReason: undefined },
    { id: 'formula-image-4', url: 'https://arxiv.org/html/x/n.png', unavailableReason: undefined },
  ]);
  assert.equal(reconstructionFigures(doc)[1].caption, 'Figure 1: Two panels.');
});

test('the input carries the whole text, its source and its license as supplied, or says none was', () => {
  const input = reconstructionInput({ title: 'A paper', abstract: null, doc });
  assert.ok(input);
  assert.equal(input.scope, 'full');
  assert.equal(input.sourceUrl, doc.sourceUrl);
  assert.equal(input.license, 'http://creativecommons.org/licenses/by-nd/4.0/');
  assert.match(input.markdown, /# A paper/);
  assert.match(input.markdown, /Introduction/);
  assert.equal(reconstructionInput({ title: 'A paper', doc: { ...doc, license: undefined } })?.license, 'License not supplied');
});

test('reconstruction retains parsed mathematics, table spans and source conversion gaps without flattening them', () => {
  const fraction = '<math xmlns="http://www.w3.org/1998/Math/MathML"><mfrac><mi>a</mi><mi>b</mi></mfrac></math>';
  const parsed: FullText = {
    ...doc,
    lang: 'fr',
    affiliations: ['Institut de recherche'],
    title: { t: 'heading', level: 1, children: [{ t: 'text', text: 'Source title' }] },
    body: [
      { t: 'p', children: [{ t: 'math', mathml: fraction }] },
      { t: 'equation', id: 'eq-fraction', label: '(3)', mathml: fraction },
      { t: 'table', id: 'spans', caption: [{ t: 'text', text: 'Grouped cells' }], rows: [[{ header: true, colSpan: 3, rowSpan: 2, content: [{ t: 'math', mathml: fraction, tex: '\\frac{a}{b}' }] }]] },
    ],
    conversionErrors: 2,
    readingIssues: [{ kind: 'conversion', target: 'lost-equation' }, { kind: 'figure', target: 'missing-image', label: 'Figure S2' }],
  };
  const input = reconstructionInput({ title: 'Paper title', abstract: 'Fallback abstract.', doc: parsed });
  assert.ok(input);
  const supplement = input.markdown.slice(input.markdown.lastIndexOf('\n## Structured source\n'));
  const encoded = supplement.match(/```json\n([\s\S]*?)\n```/)?.[1];
  assert.ok(encoded, 'the source contains a lossless structured supplement');
  const material = JSON.parse(encoded) as { fullText: FullText; figures: ReturnType<typeof reconstructionFigures>; abstractFallback: string };
  assert.deepEqual(material.fullText, parsed);
  assert.deepEqual(material.figures, reconstructionFigures(parsed));
  assert.equal(material.abstractFallback, 'Fallback abstract.');
  assert.match(input.markdown, /2 source conversion errors/);
  assert.match(input.markdown, /Do not infer missing content/);
  assert.match(input.markdown, /Use the structured source for mathematics and table structure/);
});

test('the complete structured material must fit the native UTF-8 byte limit or reconstruction is unavailable', () => {
  const unicode: FullText = { ...doc, body: [{ t: 'p', children: [{ t: 'text', text: 'é'.repeat(300_000) }] }] };
  assert.equal(reconstructionInput({ title: 'A paper', doc: unicode }) === null, true);
  assert.equal(reconstructionReadiness({ title: 'A paper', doc: unicode, textFailed: false }).state, 'unavailable');
});

test('a structured formula too long for the agent to read is refused instead of being flattened or cut', () => {
  const mathml = `<math><mrow>${'<mspace/>'.repeat(4000)}</mrow></math>`;
  const formula: FullText = { ...doc, body: [{ t: 'equation', mathml }] };
  assert.equal(reconstructionInput({ title: 'A paper', doc: formula }) === null, true);
  assert.equal(reconstructionReadiness({ title: 'A paper', doc: formula, textFailed: false }).state, 'unavailable');
});

test('a paper is rebuilt only from a whole full text: never from an abstract, a missing text or a cut one', () => {
  assert.deepEqual(reconstructionReadiness({ title: 'A paper', doc: undefined, textFailed: false }), { state: 'loading' });
  assert.equal(reconstructionReadiness({ title: 'A paper', abstract: 'Only this.', doc: null, textFailed: false }).state, 'unavailable');
  assert.deepEqual(reconstructionReadiness({ title: 'A paper', doc: undefined, textFailed: true }).state, 'unavailable');
  const long: FullText = { ...doc, body: [{ t: 'p', children: [{ t: 'text', text: 'x'.repeat(1_100_000) }] }] };
  assert.equal(reconstructionReadiness({ title: 'A paper', doc: long, textFailed: false }).state, 'unavailable');
  assert.equal(reconstructionInput({ title: 'A paper', doc: long }), null);
  assert.deepEqual(reconstructionReadiness({ title: 'A paper', doc, textFailed: false }), { state: 'ready' });
});

test('the agent is asked for a faithful conversion and told which images it does not have', () => {
  const prompt = reconstructionPrompt({
    project: { id: 'p1', rootFile: 'main.tex', files: [], source: 'reconstruction' },
    figures: [
      { id: 'S1.F1-1', status: 'saved', path: 'figures/S1.F1-1.png' },
      { id: 'S1.F1-2', status: 'unsupported', path: 'figures/S1.F1-2.svg', reason: 'SVG' },
      { id: 'S1.F2', status: 'unavailable', reason: 'The paper’s text has no image for this figure.' },
    ],
    notice: '',
  });
  assert.match(prompt, /source-material\.md/);
  assert.match(prompt, /structured source.*MathML.*table spans/);
  assert.match(prompt, /conversionErrors.*readingIssues/);
  assert.match(prompt, /figure-manifest\.json/);
  assert.match(prompt, /Do not add, summarise, reword or invent anything/);
  assert.match(prompt, /into main\.tex, the one file you can change/);
  assert.match(prompt, /- S1\.F2: The paper’s text has no image for this figure\./);
  assert.match(prompt, /- S1\.F1-2 \(figures\/S1\.F1-2\.svg\): SVG/);
  assert.doesNotMatch(prompt, /S1\.F1-1\b(?!-)/, 'a copied image needs no mention');
});

test('the agent is sent through its private copy to an offer, with tools a turn with the editor has', () => {
  const prompt = reconstructionPrompt({
    project: { id: 'p1', rootFile: 'main.tex', files: [], source: 'reconstruction' },
    figures: [{ id: 'S1.F1', status: 'saved', path: 'figures/figure-001.png' }], notice: '',
  });
  const named = prompt.match(/\b(?:editor|offer|transform)_[a-z_]+/g) ?? [];
  assert.deepEqual(named, ['editor_open', 'editor_build', 'offer_reader_version'], 'in the order they are used');
  const instructions = buildAgentInstructions({
    paper: { title: 'A paper', file: 'a.md', scope: 'full' }, account: { state: 'unavailable' }, recentThreads: [], editor: { author: 'Codex', transforms: true },
  });
  for (const tool of named) assert.ok(instructions.includes(tool), tool);
  assert.match(prompt, /offer_reader_version with kind: "rewrite"/);
  assert.match(prompt, /change only when I add the version you offer/);
  assert.doesNotMatch(prompt, /show(?:-| it )in(?:-| the )reader|open in PaperTok’s Editor/i);
});

// Synthetic: a figure whose picture the parser rebuilt from the page, larger than one source line may be.
test('a picture drawn in the page is listed as having no file and stays out of the structured source', () => {
  const drawn = `data:image/svg+xml;charset=utf-8,${'%3Cpath%2F%3E'.repeat(3000)}`;
  const drawing: FullText = {
    ...doc, abstract: [], notes: [],
    body: [{ t: 'figure', id: 'S1.F1', label: 'Figure 1', images: [{ src: drawn, width: 90, height: 40 }], caption: [{ t: 'text', text: 'A diagram.' }] }],
  };
  assert.deepEqual(reconstructionFigures(drawing), [
    { id: 'S1.F1', caption: 'Figure 1: A diagram.', unavailableReason: 'The paper’s text draws this figure in the page and has no image file for it.' },
  ]);
  const input = reconstructionInput({ title: 'Paper title', doc: drawing });
  assert.ok(input, 'the picture does not push the source past its line limit');
  assert.equal(input.markdown.includes('data:image'), false);
  assert.match(input.markdown, /"src": "drawn in the page"/);
});

test('a paper without full text becomes ready-pdf when a PDF is available, and uses the PDF prompt', () => {
  assert.deepEqual(
    reconstructionReadiness({ title: 'PDF Paper', doc: null, textFailed: false, hasPdf: true }),
    { state: 'ready-pdf' },
  );
  assert.deepEqual(
    reconstructionReadiness({ title: 'PDF Paper', doc: undefined, textFailed: true, hasPdf: true }),
    { state: 'ready-pdf' },
  );
  // While full text is still loading, wait for it before falling back to PDF.
  assert.deepEqual(
    reconstructionReadiness({ title: 'PDF Paper', doc: undefined, textFailed: false, hasPdf: true }),
    { state: 'loading' },
  );

  const prompt = reconstructionPrompt({
    project: { id: 'p1', rootFile: 'main.tex', files: [], source: 'reconstruction', reconstructionKind: 'pdf' },
    figures: [],
    notice: '',
    pdf: { totalPages: 12, pageStart: 1, pageEnd: 12, scannedLikely: false },
  });
  const named = new Set(prompt.match(/\b(?:editor|offer|transform)_[a-z_]+/g) ?? []);
  assert.deepEqual(named, new Set([
    'editor_open',
    'editor_read_pdf_page',
    'editor_crop_pdf_figure',
    'editor_build',
    'offer_reader_version',
  ]));
  assert.match(prompt, /sections\//);
  assert.match(prompt, /pdfCoverageAudit/);
  assert.match(prompt, /reply “continue”/);

  const instructions = buildAgentInstructions({
    paper: { title: 'PDF Paper', file: 'a.md', scope: 'abstract' },
    account: { state: 'unavailable' },
    recentThreads: [],
    editor: { author: 'Claude Code', transforms: true },
  });
  for (const tool of named) assert.ok(instructions.includes(tool), tool);
});
