import '../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Block, FullText, Inline } from './full-text.ts';
import { parseArxivHtml, parseEditorHtml, parseJats, plainText } from './full-text.ts';
import { quoteOffsets } from '../components/pdf/passage-range.ts';
import type { ReaderVersion } from './reader-version.ts';
import {
  READER_NATIVE_PATH,
  applyReaderNativeVersion,
  deserializeInlines,
  isReaderNativeVersion,
  markdownToReaderBlocks,
  parseNativeFullText,
  parseReaderNativeUnits,
  serializeInlines,
  serializeReaderNativeSnapshot,
  sha256Hex,
} from './reader-native-version.ts';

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

const hasPdfOnlyBlock = (blocks: readonly Block[]) => blocks.some(block => block.t === 'pdf-only');

test('isReaderNativeVersion identifies only papertok-reader-text offers', () => {
  assert.equal(isReaderNativeVersion({ expectedRootFile: READER_NATIVE_PATH }), true);
  assert.equal(isReaderNativeVersion({ expectedRootFile: 'main.tex' }), false);
});

test('serializeInlines and deserializeInlines round-trip all inline types and preserve atomic tokens', () => {
  const original: Inline[] = [
    { t: 'text', text: 'Value ' },
    { t: 'math', mathml: '<math><mi>α</mi></math>', tex: '\\alpha' },
    { t: 'text', text: ' in ' },
    { t: 'strong', children: [{ t: 'text', text: 'bold' }] },
    { t: 'text', text: ', ' },
    { t: 'em', children: [{ t: 'text', text: 'italic' }] },
    { t: 'text', text: ', ' },
    { t: 'code', children: [{ t: 'text', text: 'softmax(q)' }] },
    { t: 'text', text: ', ' },
    { t: 'ref', target: 'bib1', cites: true, children: [{ t: 'text', text: '[1]' }] },
    { t: 'text', text: ', ' },
    { t: 'sup', children: [{ t: 'ref', target: 'fn1', children: [{ t: 'text', text: '1' }] }] },
    { t: 'text', text: ', ' },
    { t: 'ref', target: 'sec2', children: [{ t: 'text', text: 'Section 2' }] },
    { t: 'text', text: ', ' },
    { t: 'link', href: 'https://example.org/data', children: [{ t: 'text', text: 'dataset' }] },
    { t: 'text', text: ' and ' },
    { t: 'formula-image', src: 'https://arxiv.org/html/1/f.png' },
    { t: 'text', text: '.' },
  ];
  const { text, tokens } = serializeInlines(original);
  assert.ok(text.includes('⟪M0⟫'));
  assert.ok(text.includes('⟪R0⟫'));
  assert.ok(text.includes('⟪R1⟫'));
  assert.ok(text.includes('[Section 2](⟪R2⟫)'));
  assert.ok(text.includes('[dataset](⟪L0⟫)'));
  assert.ok(text.includes('⟪I0⟫'));

  const translatedText = text
    .replace('Value', 'Valor')
    .replace('**bold**', '**negrita**')
    .replace('[Section 2](⟪R2⟫)', '[Sección 2](⟪R2⟫)')
    .replace('[dataset](⟪L0⟫)', '[conjunto de datos](⟪L0⟫)');

  const restored = deserializeInlines(translatedText, tokens);
  assert.ok(restored.some(node => node.t === 'math' && node.tex === '\\alpha' && node.mathml === '<math><mi>α</mi></math>'));
  assert.ok(restored.some(node => node.t === 'ref' && node.target === 'bib1' && node.cites === true));
  assert.ok(restored.some(node => node.t === 'sup' && node.children[0]?.t === 'ref' && node.children[0].target === 'fn1'));
  assert.ok(restored.some(node => node.t === 'ref' && node.target === 'sec2' && plainText(node.children) === 'Sección 2'));
  assert.ok(restored.some(node => node.t === 'link' && node.href === 'https://example.org/data' && plainText(node.children) === 'conjunto de datos'));
  assert.ok(restored.some(node => node.t === 'formula-image' && node.src === 'https://arxiv.org/html/1/f.png'));
  assert.ok(plainText(restored).includes('Valor'));
  assert.ok(plainText(restored).includes('negrita'));
});

test('whole-paper translations work across Spanish, Arabic, Japanese, Russian and Greek with zero pdf-only blocks', async () => {
  const base = sampleFullText();
  const snapshot = serializeReaderNativeSnapshot(base, 'Sparse Attention in Practice');
  const expectedRevision = await sha256Hex(snapshot.content);

  // Numeric-only table cell "94.2%" is skipped while prose cells are addressable.
  assert.equal(snapshot.byId.has('b:5:cell:1:0'), true);
  assert.equal(snapshot.byId.has('b:5:cell:1:1'), false);
  // Display equation is preserved verbatim and never exposed as an editable prose unit.
  assert.equal(snapshot.byId.has('b:2'), false);
  assert.equal(snapshot.byId.has('n:0'), true);

  const translations: Array<{ label: string; title: string; intro: string; note: string }> = [
    { label: 'Spanish', title: 'Atención dispersa en la práctica', intro: 'Introducción', note: 'Medido en una sola GPU.' },
    { label: 'Arabic', title: 'الانتباه المتناثر في الممارسة', intro: 'مقدمة', note: 'تم القياس على وحدة معالجة رسومية واحدة.' },
    { label: 'Japanese', title: '実践におけるスパースアテンション', intro: 'はじめに', note: '単一のGPUで測定。' },
    { label: 'Russian', title: 'Разреженное внимание на практике', intro: 'Введение', note: 'Измерено на одном графическом процессоре.' },
    { label: 'Greek', title: 'Αραιή προσοχή στην πράξη', intro: 'Εισαγωγή', note: 'Μετρήθηκε σε μία GPU.' },
  ];

  for (const sample of translations) {
    const updatedContent = snapshot.content
      .replace('<<<title>>>\nSparse Attention in Practice', `<<<title>>>\n${sample.title}`)
      .replace('<<<b:0>>>\nIntroduction', `<<<b:0>>>\n${sample.intro}`)
      .replace('<<<n:0>>>\nMeasured on a single GPU.', `<<<n:0>>>\n${sample.note}`);

    const version: ReaderVersion = {
      kind: 'translation',
      title: `${sample.label} translation`,
      expectedRootFile: READER_NATIVE_PATH,
      edits: [{ path: READER_NATIVE_PATH, expectedRevision, oldText: snapshot.content, newText: updatedContent }],
    };
    const applied = await applyReaderNativeVersion(base, 'Sparse Attention in Practice', version, { author: 'Claude Code', requestId: `tr-${sample.label}` });
    assert.ok(applied, sample.label);
    assert.equal(applied.doc.source, 'editor');
    assert.equal(hasPdfOnlyBlock(applied.doc.abstract), false);
    assert.equal(hasPdfOnlyBlock(applied.doc.body), false);
    assert.equal(applied.doc.passages?.title, true);
    assert.equal(applied.doc.title && plainText(applied.doc.title.children), sample.title);
    const introBlock = applied.doc.body[0];
    assert.equal(introBlock.t, 'heading');
    assert.equal(plainText(introBlock.children), sample.intro);
    assert.equal(introBlock.lang, '');
    // Equation block stayed verbatim.
    assert.deepEqual(applied.doc.body[2], base.body[2]);
    // Footnote translated cleanly.
    assert.equal(plainText(applied.doc.notes[0].content), sample.note);
    // Numeric table cell kept intact.
    assert.equal(applied.doc.body[5].t, 'table');
    assert.equal(plainText(applied.doc.body[5].rows[1][1].content), '94.2%');
  }
});

test('partial rewrite preserves untouched blocks and parses newly introduced inline LaTeX math', async () => {
  const base = sampleFullText();
  const snapshot = serializeReaderNativeSnapshot(base, 'Sparse Attention in Practice');
  const expectedRevision = await sha256Hex(snapshot.content);
  const absUnit = snapshot.byId.get('a:0');
  assert.ok(absUnit);

  const oldBlock = `<<<a:0>>>\n${absUnit.text}`;
  const newBlock = `<<<a:0>>>\nWe compare ⟪M0⟫ and $E = mc^2$ against ⟪R0⟫ in **plain terms**.`;

  const applied = await applyReaderNativeVersion(base, 'Sparse Attention in Practice', {
    kind: 'rewrite',
    title: 'Clearer abstract',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{ path: READER_NATIVE_PATH, expectedRevision, oldText: oldBlock, newText: newBlock }],
  }, { author: 'Codex', requestId: 'rw-1' });

  assert.ok(applied);
  const abs = applied.doc.abstract[0];
  assert.equal(abs.t, 'p');
  assert.ok(abs.children.some(node => node.t === 'math' && node.tex === 'x'));
  assert.ok(abs.children.some(node => node.t === 'math' && node.tex === 'E = mc^2'));
  assert.ok(abs.children.some(node => node.t === 'ref' && node.target === 'bib1'));
  assert.equal(applied.doc.body[0], base.body[0], 'untouched blocks keep their reference and original lang');
});

test('explanation inserts attributed headings, lists, equations and blockquotes before or after target units', async () => {
  const base = sampleFullText();
  const snapshot = serializeReaderNativeSnapshot(base, 'Sparse Attention in Practice');
  const expectedRevision = await sha256Hex(snapshot.content);
  const targetUnit = snapshot.byId.get('b:1');
  assert.ok(targetUnit);

  const markdown = [
    'Sparse routing reduces quadratic cost by attending to top-$k$ keys.',
    '',
    '$$\\mathrm{Attn}(Q, K, V) = \\mathrm{softmax}(QK^\\top) V$$',
    '',
    '### Key takeaway',
    '',
    '- Fewer memory reads.',
    '- Faster decoding.',
    '',
    '> Only selected keys participate in each step.',
  ].join('\n');

  const applied = await applyReaderNativeVersion(base, 'Sparse Attention in Practice', {
    kind: 'explanation',
    title: 'Intuition for sparse routing',
    expectedRootFile: READER_NATIVE_PATH,
    markdown,
    insertion: {
      path: READER_NATIVE_PATH,
      expectedRevision,
      oldText: `<<<b:1>>>\n${targetUnit.text}`,
      side: 'after',
      level: 2,
    },
  }, { author: 'Claude Code', requestId: 'exp-42' });

  assert.ok(applied);
  assert.equal(applied.doc.body.length > base.body.length, true);
  assert.equal(hasPdfOnlyBlock(applied.doc.body), false);
  // Original block b:1 remains at index 1, inserted heading starts at index 2.
  assert.equal(applied.doc.body[1], base.body[1]);
  assert.equal(applied.doc.body[2].t, 'heading');
  assert.equal(plainText(applied.doc.body[2].children), 'Intuition for sparse routing');
  assert.equal(applied.doc.body[3].t, 'p');
  assert.ok(plainText(applied.doc.body[3].children).includes('Written by Claude Code in PaperTok.'));
  assert.ok(applied.doc.body.some(block => block.t === 'equation' && block.tex?.includes('\\mathrm{Attn}')));
  assert.ok(applied.doc.body.some(block => block.t === 'list' && !block.ordered && block.items.length === 2));
  assert.ok(applied.doc.passages?.body[2].startsWith('e:n:'));

  // Direct markdownToReaderBlocks also handles ordered lists and fenced code blocks.
  const extra = markdownToReaderBlocks({
    title: 'Steps',
    markdown: '1. First\n2. Second\n\n```python\nprint(1)\n```',
    author: 'Codex',
    level: 1,
  });
  assert.ok(extra.some(block => block.t === 'list' && block.ordered));
  assert.ok(extra.some(block => block.t === 'p' && block.children.some(child => child.t === 'code')));
});

test('sequential multi-turn Reader-native edits chain cleanly (translate -> explain -> rewrite)', async () => {
  const base = sampleFullText();
  const title = 'Sparse Attention in Practice';

  // Turn 1: translate heading b:0 into Spanish.
  const snap1 = serializeReaderNativeSnapshot(base, title);
  const rev1 = await sha256Hex(snap1.content);
  const step1 = await applyReaderNativeVersion(base, title, {
    kind: 'translation',
    title: 'Spanish intro',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{ path: READER_NATIVE_PATH, expectedRevision: rev1, oldText: '<<<b:0>>>\nIntroduction', newText: '<<<b:0>>>\nIntroducción' }],
  }, { author: 'Claude Code', requestId: 'seq-1' });
  assert.ok(step1);

  // Turn 2: insert explanation after translated heading b:0.
  const snap2 = serializeReaderNativeSnapshot(step1.doc, title);
  assert.equal(await sha256Hex(snap2.content), step1.nextRevision);
  const step2 = await applyReaderNativeVersion(step1.doc, title, {
    kind: 'explanation',
    title: 'Nota de contexto',
    expectedRootFile: READER_NATIVE_PATH,
    markdown: 'Este artículo analiza atención dispersa.',
    insertion: { path: READER_NATIVE_PATH, expectedRevision: step1.nextRevision, oldText: '<<<b:0>>>\nIntroducción', side: 'after', level: 2 },
  }, { author: 'Claude Code', requestId: 'seq-2' });
  assert.ok(step2);

  // Turn 3: rewrite footnote n:0 on top of the translated + explained document.
  const snap3 = serializeReaderNativeSnapshot(step2.doc, title);
  assert.equal(await sha256Hex(snap3.content), step2.nextRevision);
  const step3 = await applyReaderNativeVersion(step2.doc, title, {
    kind: 'rewrite',
    title: 'Clearer footnote',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{ path: READER_NATIVE_PATH, expectedRevision: step2.nextRevision, oldText: '<<<n:0>>>\nMeasured on a single GPU.', newText: '<<<n:0>>>\nMedido en una sola tarjeta gráfica.' }],
  }, { author: 'Claude Code', requestId: 'seq-3' });
  assert.ok(step3);

  assert.equal(step3.doc.body[0].t, 'heading');
  assert.equal(plainText(step3.doc.body[0].children), 'Introducción');
  assert.equal(step3.doc.body[1].t, 'heading');
  assert.equal(plainText(step3.doc.body[1].children), 'Nota de contexto');
  assert.equal(plainText(step3.doc.notes[0].content), 'Medido en una sola tarjeta gráfica.');
  assert.equal(hasPdfOnlyBlock(step3.doc.body), false);
});

test('works end-to-end on real parsed Europe PMC JATS and arXiv LaTeXML documents', async () => {
  const jats = parseJats(
    `<?xml version="1.0"?>
    <article><front><article-meta><title-group><article-title>Clinical Trial Results</article-title></title-group>
    <abstract><p>We studied forty patients.</p></abstract></article-meta></front>
    <body><sec id="s1"><title>Methods</title><p>Each cohort was monitored daily.</p></sec></body></article>`,
    'https://europepmc.org/article/PMC/PMC123456',
    'PMC123456',
  );
  assert.ok(jats);
  const jatsSnap = serializeReaderNativeSnapshot(jats, 'Clinical Trial Results');
  const jatsRev = await sha256Hex(jatsSnap.content);
  const jatsApplied = await applyReaderNativeVersion(jats, 'Clinical Trial Results', {
    kind: 'translation',
    title: 'Traducción al español',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{
      path: READER_NATIVE_PATH,
      expectedRevision: jatsRev,
      oldText: '<<<b:1>>>\nEach cohort was monitored daily.',
      newText: '<<<b:1>>>\nCada cohorte fue monitorizada diariamente.',
    }],
  }, { author: 'Claude Code', requestId: 'jats-1' });
  assert.ok(jatsApplied);
  assert.equal(jatsApplied.doc.body[1].t, 'p');
  assert.equal(plainText(jatsApplied.doc.body[1].children), 'Cada cohorte fue monitorizada diariamente.');

  const arxiv = parseArxivHtml(
    `<html lang="en"><body><article class="ltx_document">
    <h1 class="ltx_title ltx_title_document">Scaling Laws</h1>
    <div class="ltx_abstract"><h6 class="ltx_title ltx_title_abstract">Abstract</h6><p class="ltx_p">Loss decreases smoothly.</p></div>
    <section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Setup</h2>
    <div id="S1.p1" class="ltx_para"><p class="ltx_p">We train transformer models.</p></div>
    </section></article></body></html>`,
    'https://arxiv.org/html/2612.00009v1',
  );
  assert.ok(arxiv);
  const arxivSnap = serializeReaderNativeSnapshot(arxiv, 'Scaling Laws');
  const arxivRev = await sha256Hex(arxivSnap.content);
  assert.ok(parseReaderNativeUnits(arxivSnap.content).get('b:1')?.includes('We train transformer models.'));
  const arxivApplied = await applyReaderNativeVersion(arxiv, 'Scaling Laws', {
    kind: 'translation',
    title: 'Traduction française',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{
      path: READER_NATIVE_PATH,
      expectedRevision: arxivRev,
      oldText: '<<<b:1>>>\nWe train transformer models.',
      newText: '<<<b:1>>>\nNous entraînons des modèles transformeurs.',
    }],
  }, { author: 'Codex', requestId: 'arxiv-1' });
  assert.ok(arxivApplied);
  assert.equal(arxivApplied.doc.body[1].t, 'p');
  assert.equal(plainText(arxivApplied.doc.body[1].children), 'Nous entraînons des modèles transformeurs.');
});

test('parseNativeFullText accepts valid Reader-native documents and refuses pdf-only blocks or unsafe URLs', () => {
  const valid = sampleFullText();
  const buildId = 'a'.repeat(64);
  const parsed = parseNativeFullText(JSON.parse(JSON.stringify(valid)), buildId);
  assert.ok(parsed);
  assert.equal(parsed.source, 'editor');
  assert.equal(parsed.sourceUrl, `papertok-editor://${buildId}`);

  // Rejects pdf-only blocks in body or abstract.
  assert.equal(parseNativeFullText({ ...valid, body: [{ t: 'pdf-only', passages: 2 }] }, buildId), null);
  assert.equal(parseNativeFullText({ ...valid, abstract: [{ t: 'pdf-only', passages: 1 }] }, buildId), null);

  // Rejects empty body.
  assert.equal(parseNativeFullText({ ...valid, body: [] }, buildId), null);

  // Rejects javascript: link or unsafe image src or invalid highlight color.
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

test('serializeInlines and deserializeInlines preserve backslashes, asterisks, backticks, and line breaks in refs', () => {
  const original: Inline[] = [
    { t: 'text', text: 'path\\' },
    { t: 'math', mathml: '<math><mi>x</mi></math>', tex: 'x' },
    { t: 'text', text: ', a\\\\b, complexity O(n*log*n), literal `tick`, ' },
    { t: 'code', children: [{ t: 'text', text: 'a\\b ⟪c⟫' }] },
    { t: 'text', text: ', and ' },
    { t: 'ref', target: 'sec1', children: [{ t: 'text', text: 'Line 1' }, { t: 'break' }, { t: 'text', text: 'Line 2' }] },
    { t: 'text', text: ' plus ' },
    { t: 'ref', target: 'sec2', children: [{ t: 'text', text: 'See ⟪syntax⟫' }] },
    { t: 'text', text: '.' },
  ];
  const { text, tokens } = serializeInlines(original);
  // Trailing backslash before token is escaped so the token stays recognized.
  assert.ok(text.includes('path\\\\⟪M0⟫'));
  assert.ok(text.includes('O(n\\*log\\*n)'));
  assert.ok(text.includes('\\`tick\\`'));
  // Refs containing a line break or literal ⟪/⟫ stay atomic bare tokens.
  assert.ok(text.includes('⟪R0⟫'));
  assert.ok(text.includes('⟪R1⟫'));
  assert.equal(text.includes('[Line 1'), false);
  assert.equal(text.includes('[See'), false);

  const restored = deserializeInlines(text, tokens);
  assert.ok(restored.some(node => node.t === 'math' && node.tex === 'x'));
  assert.ok(restored.some(node => node.t === 'code' && plainText(node.children) === 'a\\b ⟪c⟫'));
  assert.ok(restored.some(node => node.t === 'ref' && node.target === 'sec1' && node.children.some(c => c.t === 'break')));
  const flat = plainText(restored);
  assert.ok(flat.includes('path\\'));
  assert.ok(flat.includes('a\\\\b'));
  assert.ok(flat.includes('complexity O(n*log*n)'));
  assert.ok(flat.includes('literal `tick`'));
});

test('multi-unit explanation anchor with side=after inserts after the last unit in oldText', async () => {
  const base = sampleFullText();
  const snapshot = serializeReaderNativeSnapshot(base, 'Sparse Attention in Practice');
  const expectedRevision = await sha256Hex(snapshot.content);
  const b0 = snapshot.byId.get('b:0')!;
  const b1 = snapshot.byId.get('b:1')!;
  const multiOldText = `<<<b:0>>>\n${b0.text}\n\n<<<b:1>>>\n${b1.text}`;

  const applied = await applyReaderNativeVersion(base, 'Sparse Attention in Practice', {
    kind: 'explanation',
    title: 'After both units',
    expectedRootFile: READER_NATIVE_PATH,
    markdown: 'Placed after the second block.',
    insertion: {
      path: READER_NATIVE_PATH,
      expectedRevision,
      oldText: multiOldText,
      side: 'after',
      level: 2,
    },
  }, { author: 'Claude Code', requestId: 'exp-multi' });

  assert.ok(applied);
  // b:0 and b:1 remain adjacent at indices 0 and 1; inserted explanation begins at index 2.
  assert.equal(applied.doc.body[0], base.body[0]);
  assert.equal(applied.doc.body[1], base.body[1]);
  assert.equal(applied.doc.body[2].t, 'heading');
  assert.equal(plainText(applied.doc.body[2].children), 'After both units');
});

test('multi-line arXiv HTML paragraphs serialize without source newlines and soft-wrapped translations emit zero breaks', async () => {
  const html = `<html lang="en"><body><article class="ltx_document">
    <h1 class="ltx_title ltx_title_document">Quantum\nOptimization</h1>
    <section id="S1" class="ltx_section">
      <h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">I </span>Introduction</h2>
      <div id="S1.p1" class="ltx_para">
        <p class="ltx_p">Combinatorial optimization remains challenging
in the near term\u00a0<cite class="ltx_cite">[<a href="#bib1" class="ltx_ref">1</a>]</cite>.
While <em>coherent\nunitary</em> algorithms exist,
see <a href="#S2" class="ltx_ref">Section\n2</a> for details.</p>
      </div>
    </section>
    <section class="ltx_bibliography"><ul><li id="bib1" class="ltx_bibitem"><span class="ltx_tag ltx_tag_bibitem">[1]</span>Ref one.</li></ul></section>
  </article></body></html>`;
  const parsed = parseArxivHtml(html, 'https://arxiv.org/html/2612.12345v1');
  assert.ok(parsed);

  const snapshot = serializeReaderNativeSnapshot(parsed, 'Quantum Optimization');
  const titleUnit = snapshot.byId.get('title');
  const paraUnit = snapshot.byId.get('b:1');
  assert.ok(titleUnit);
  assert.ok(paraUnit);
  assert.equal(titleUnit.text, 'Quantum Optimization');
  assert.equal(paraUnit.text.includes('\n'), false, 'HTML source line wraps must not leak into canonical units');
  assert.ok(paraUnit.text.includes('\u00a0'), 'non-breaking space must be preserved');
  assert.ok(paraUnit.text.includes('*coherent unitary*'), 'emphasis spanning a source newline stays intact');
  assert.ok(paraUnit.text.includes('[Section 2](⟪R1⟫)'), 'ref label spanning a source newline stays intact');

  const expectedRevision = await sha256Hex(snapshot.content);
  const wrappedSpanish = [
    'La optimización combinatoria sigue siendo exigente',
    'a corto plazo\u00a0[⟪R0⟫].',
    'Aunque existen algoritmos *unitarios',
    'coherentes*,',
    'véase [Sección',
    '2](⟪R1⟫) para más detalles.',
  ].join('\n');
  const applied = await applyReaderNativeVersion(parsed, 'Quantum Optimization', {
    kind: 'translation',
    title: 'Traducción al español',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{
      path: READER_NATIVE_PATH,
      expectedRevision,
      oldText: `<<<b:1>>>\n${paraUnit.text}`,
      newText: `<<<b:1>>>\n${wrappedSpanish}`,
    }],
  }, { author: 'Codex', requestId: 'nowrap-1' });

  assert.ok(applied);
  const translated = applied.doc.body[1];
  assert.equal(translated.t, 'p');
  assert.equal(translated.children.some(node => node.t === 'break'), false, 'soft line wraps must not become <br>');
  assert.ok(translated.children.some(node => node.t === 'em' && plainText(node.children) === 'unitarios coherentes'));
  assert.ok(translated.children.some(node => node.t === 'ref' && node.target === 'S2' && plainText(node.children) === 'Sección 2'));
  assert.equal(
    plainText(translated.children),
    'La optimización combinatoria sigue siendo exigente a corto plazo\u00a0[1]. Aunque existen algoritmos unitarios coherentes, véase Sección 2 para más detalles.',
  );
});

test('only explicit line breaks survive a wrapped translation, including inside a table cell', async () => {
  const doc = sampleFullText();
  const table = doc.body[5];
  assert.equal(table.t, 'table');
  table.rows[0][0].content = [{ t: 'text', text: 'First' }, { t: 'break' }, { t: 'text', text: 'Second' }];
  const snapshot = serializeReaderNativeSnapshot(doc, '');
  const cell = snapshot.byId.get('b:5:cell:0:0');
  assert.equal(cell?.text, 'First⟪B0⟫Second');
  const applied = await applyReaderNativeVersion(doc, '', {
    kind: 'translation',
    title: 'Spanish',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{
      path: READER_NATIVE_PATH,
      expectedRevision: await sha256Hex(snapshot.content),
      oldText: '<<<b:5:cell:0:0>>>\nFirst⟪B0⟫Second',
      newText: '<<<b:5:cell:0:0>>>\nPrimera\r\n línea\n⟪B0⟫\nSegunda línea',
    }],
  }, { author: 'Codex', requestId: 'lines' });
  assert.ok(applied);
  const updated = applied.doc.body[5];
  assert.equal(updated.t, 'table');
  assert.deepEqual(updated.rows[0][0].content, [
    { t: 'text', text: 'Primera línea' }, { t: 'break' }, { t: 'text', text: 'Segunda línea' },
  ]);
});

test('wraps respect Japanese punctuation, emphasis, literal tags and protected code', () => {
  const inlines: Inline[] = [
    { t: 'text', text: 'We use ' },
    { t: 'em', children: [{ t: 'text', text: '\nsparse\n' }] },
    { t: 'text', text: ' routing. HTML uses <br> and ' },
    { t: 'code', children: [{ t: 'text', text: '<br />' }] },
    { t: 'link', href: 'https://example.org/br', children: [{ t: 'text', text: 'Use <br> here' }] },
  ];
  const { text, tokens } = serializeInlines(inlines);
  assert.equal(text, 'We use *sparse* routing. HTML uses <br> and `<br />`[Use <br> here](⟪L0⟫)');
  const restored = deserializeInlines(text.replace(' here', '\nhere'), tokens);
  assert.equal(plainText(restored), 'We use sparse routing. HTML uses <br> and <br />Use <br> here');
  assert.deepEqual(restored.at(-1), inlines.at(-1));
  assert.deepEqual(deserializeInlines('量子最適化は、\n実用的な\rアプローチです。', new Map()), [
    { t: 'text', text: '量子最適化は、実用的なアプローチです。' },
  ]);
  assert.equal(serializeInlines([{ t: 'text', text: '量子\n最適化' }]).text, '量子最適化');
  assert.equal(plainText(deserializeInlines('a\r\n \n \tb', new Map())), 'a b');
  const literal = serializeInlines([{ t: 'text', text: 'Write ⟪B0⟫\nhere.' }]);
  assert.equal(plainText(deserializeInlines(literal.text, literal.tokens)), 'Write ⟪B0⟫ here.');
  assert.deepEqual(deserializeInlines('`foo <br>\nbar`', new Map()), [
    { t: 'code', children: [{ t: 'text', text: 'foo <br> bar' }] },
  ]);
});

test('trimming a wrapped literal header cannot overwrite another paragraph', () => {
  const doc = sampleFullText();
  doc.body = [
    { t: 'p', children: [{ t: 'text', text: 'First real paragraph.' }] },
    { t: 'p', children: [{ t: 'text', text: '\n<<<b:0>>>\n' }] },
    { t: 'p', children: [{ t: 'break' }] },
  ];
  const units = parseReaderNativeUnits(serializeReaderNativeSnapshot(doc, '').content);
  assert.equal(units.get('b:0'), 'First real paragraph.');
  assert.equal(units.get('b:1'), '\\<<<b:0>>>');
  assert.equal(units.has('b:2'), false);
  assert.equal(plainText(deserializeInlines(units.get('b:1') ?? '', new Map())), '<<<b:0>>>');
});

test('code lines in an explanation stay separate after a follow-up edit', () => {
  const blocks = markdownToReaderBlocks({ title: 'Snippet', markdown: '```py\na = 1\nb = 2\n```', author: 'Codex', level: 1 });
  const code = blocks.find(block => block.t === 'p' && block.children.some(child => child.t === 'code'));
  assert.ok(code && code.t === 'p');
  const { text, tokens } = serializeInlines(code.children);
  assert.deepEqual(deserializeInlines(text, tokens), [
    { t: 'code', children: [{ t: 'text', text: 'a = 1' }] },
    { t: 'break' },
    { t: 'code', children: [{ t: 'text', text: 'b = 2' }] },
  ]);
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

test('a hard break inside compiled inline code remains visible on the next edit', () => {
  const doc = parseEditorHtml('<html><body><p>Results: <code>one<br/>two</code> entries.</p></body></html>',
    'papertok-editor://example', new Map());
  assert.ok(doc);
  const unit = serializeReaderNativeSnapshot(doc, '').byId.get('b:0');
  assert.ok(unit);
  const edited = deserializeInlines(unit.text.replace('Results', 'Values'), unit.tokens);
  assert.equal(plainText(edited), 'Values: one\ntwo entries.');
  assert.equal(edited[1].t, 'code');
  assert.deepEqual(deserializeInlines('`one⟪B0⟫two`', unit.tokens), [
    { t: 'code', children: [{ t: 'text', text: 'one' }, { t: 'break' }, { t: 'text', text: 'two' }] },
  ]);
  assert.equal(plainText(deserializeInlines('`one\\⟪B0\\⟫two`', unit.tokens)), 'one⟪B0⟫two');
});

test('inline math cannot consume currency or prose across an explicit line break', () => {
  const { tokens } = serializeInlines([
    { t: 'text', text: 'Rent $250' }, { t: 'break' }, { t: 'text', text: 'Total in US$' },
  ]);
  assert.equal(plainText(deserializeInlines('Alquiler $250⟪B0⟫Total en US$', tokens)), 'Alquiler $250\nTotal en US$');
  assert.equal(plainText(deserializeInlines('\\(uno⟪B0⟫dos\\)', tokens)), '\\(uno\ndos\\)');
  assert.deepEqual(deserializeInlines('$x$⟪B0⟫\\(y\\)', tokens), [
    { t: 'math', mathml: '', tex: 'x' }, { t: 'break' }, { t: 'math', mathml: '', tex: 'y' },
  ]);
});

test('two explanations in the same chat have distinct passage anchors after reopening', async () => {
  let doc = sampleFullText();
  const title = 'Sparse Attention in Practice';
  for (const id of ['one', 'two']) {
    const snapshot = serializeReaderNativeSnapshot(doc, title);
    const heading = snapshot.byId.get('b:0')!;
    const expectedRevision = await sha256Hex(snapshot.content);
    const result = await applyReaderNativeVersion(doc, title, {
      kind: 'explanation', title: 'Context ' + id, expectedRootFile: READER_NATIVE_PATH,
      markdown: 'Explanation ' + id,
      insertion: { path: READER_NATIVE_PATH, expectedRevision, oldText: '<<<b:0>>>\n' + heading.text, side: 'after', level: 2 },
    }, { author: 'Codex', requestId: '4c4a0323-cf39-4ab7-bd3b-4dd06cfd3e36:' + id });
    assert.ok(result);
    const reopened = parseNativeFullText(result.doc, id);
    assert.ok(reopened);
    doc = reopened;
  }
  const names = doc.passages?.body ?? [];
  assert.ok(names.length > sampleFullText().body.length);
  assert.equal(new Set(names).size, names.length);
});

test('math delimiters or code around existing tokens cannot replace a formula or citation with placeholder text', async () => {
  const base = sampleFullText();
  const { content } = serializeReaderNativeSnapshot(base, '');
  const expectedRevision = await sha256Hex(content);
  for (const token of ['⟪M0⟫', '⟪R0⟫']) {
    for (const decorated of ['$' + token + '$', '\\(' + token + '\\)', '`' + token + '`']) {
      const result = await applyReaderNativeVersion(base, '', {
        kind: 'rewrite', title: 'Rephrase', expectedRootFile: READER_NATIVE_PATH,
        edits: [{ path: READER_NATIVE_PATH, expectedRevision, oldText: content, newText: content.replace(token, decorated) }],
      }, { author: 'Codex', requestId: 'math' });
      assert.ok(result, decorated);
      const paragraph = result.doc.abstract[0];
      assert.equal(paragraph.t, 'p');
      assert.ok(paragraph.children.some(node => node.t === 'math' && node.tex === 'x'), decorated);
      assert.ok(paragraph.children.some(node => node.t === 'ref' && node.target === 'bib1'), decorated);
    }
  }
});

test('a translation keeps all scientific content and a rewrite can deliberately remove a formula', async () => {
  const base = sampleFullText();
  const { content, byId } = serializeReaderNativeSnapshot(base, '');
  const oldText = byId.get('a:0')!.text;
  const expectedRevision = await sha256Hex(content);
  const edit = (kind: 'translation' | 'rewrite', newText: string) => applyReaderNativeVersion(base, '', {
    kind, title: 'Update', expectedRootFile: READER_NATIVE_PATH,
    edits: [{ path: READER_NATIVE_PATH, expectedRevision, oldText, newText }],
  }, { author: 'Codex', requestId: 'preserve' });
  for (const replacement of ['', '\\⟪M0⟫', '[formula](https://example.org/⟪M0⟫)', '⟪M0⟫⟪M0⟫']) {
    assert.equal(await edit('translation', oldText.replace('⟪M0⟫', replacement)), null, replacement);
  }
  assert.equal(await edit('translation', ''), null);
  const rewritten = await edit('rewrite', oldText.replace('⟪M0⟫', 'our method'));
  assert.ok(rewritten);
  const paragraph = rewritten.doc.abstract[0];
  assert.equal(paragraph.t, 'p');
  assert.match(plainText(paragraph.children), /evaluate our method/);
  assert.ok(paragraph.children.some(node => node.t === 'ref' && node.target === 'bib1'));
});
