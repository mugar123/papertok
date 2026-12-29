import test from 'node:test';
import assert from 'node:assert/strict';
import type { FullText } from './full-text.ts';
import { inline, PAPER_MARKDOWN_MAX_CHARS, paperMarkdown, unmarkableParts } from './agent-paper-markdown.ts';

const text = (value: string) => ({ t: 'text' as const, text: value });

test('explicit Reader line breaks keep adjacent scientific alternatives separate for the agent', () => {
  assert.equal(inline([text('Prior ST'), { t: 'break' }, text('Prior ST-U')]), 'Prior ST\nPrior ST-U');
});

// Synthetic: a small document in the shape `parseArxivHtml` produces.
const doc: FullText = {
  source: 'arxiv',
  sourceUrl: 'https://arxiv.org/html/1706.03762',
  abstract: [{ t: 'p', children: [text('We propose the Transformer.')] }],
  body: [
    { t: 'heading', level: 1, label: '1', children: [text('Introduction')] },
    { t: 'p', children: [text('Attention '), { t: 'em', children: [text('alone')] }, text(' suffices, with cost '), { t: 'math', mathml: '<math><mi>O</mi><mo>(</mo><mn>1</mn><mo>)</mo></math>', tex: 'O(1)' }, text('.')] },
    { t: 'heading', level: 2, label: '1.1', children: [text('Scaled attention')] },
    { t: 'equation', label: '1', tex: '\\mathrm{softmax}(QK^T/\\sqrt{d_k})V' },
    { t: 'list', ordered: true, items: [[text('Encoder')], [text('Decoder')]] },
    { t: 'figure', label: 'Figure 1', images: [{ src: 'https://arxiv.org/html/x1.png' }], caption: [text('The model architecture.')] },
    {
      t: 'table', label: 'Table 1', caption: [text('BLEU scores')],
      rows: [
        [{ header: true, colSpan: 1, rowSpan: 1, content: [text('Model')] }, { header: true, colSpan: 1, rowSpan: 1, content: [text('EN-DE')] }],
        [{ header: false, colSpan: 1, rowSpan: 1, content: [text('Transformer')] }, { header: false, colSpan: 1, rowSpan: 1, content: [text('28.4')] }],
      ],
    },
    { t: 'heading', level: 3, children: [text('A detail')] },
  ],
  references: [{ id: 'b1', label: '[1]', authors: ['D. Bahdanau', 'K. Cho'], year: '2014', title: 'Neural machine translation', arxiv: '1409.0473', text: '' }],
  notes: [{ id: 'n1', label: '1', content: [text('Equal contribution.')] }],
  conversionErrors: 0,
};

test('the full text becomes one file with its sections, formulas in LaTeX and no images', () => {
  const file = paperMarkdown({ title: 'Attention Is All You Need', abstract: 'ignored when the document has its own', doc, abstractShown: true });
  assert.equal(file.fullText, true);
  assert.equal(file.scope, 'full');
  assert.equal(file.markdown, [
    '# Attention Is All You Need',
    '> This file holds THE FULL TEXT of the paper, as PaperTok loaded it. Figures are given by their captions.',
    '## Contents',
    '- 1 Introduction\n- 1.1 Scaled attention',
    '## Abstract',
    'We propose the Transformer.',
    '## 1 Introduction',
    'Attention *alone* suffices, with cost $O(1)$.',
    '### 1.1 Scaled attention',
    '$$\n\\mathrm{softmax}(QK^T/\\sqrt{d_k})V\n$$\n(1)',
    '1. Encoder\n2. Decoder',
    '[Figure 1: The model architecture.]',
    'Table 1: BLEU scores\n| Model | EN-DE |\n| --- | --- |\n| Transformer | 28.4 |',
    '#### A detail',
    '## Notes',
    '- 1 Equal contribution.',
    '## References',
    '1. [1] D. Bahdanau, K. Cho. (2014). Neural machine translation arXiv:1409.0473',
  ].join('\n\n'));
});

test('the file says when the reader does not see the abstract, and which of its parts hold nothing that can be highlighted', () => {
  const title = 'Attention Is All You Need';
  assert.match(paperMarkdown({ title, doc, abstractShown: false }).markdown, /\n\n## Abstract\n\n> The reader does not see this abstract[^\n]*\n\nWe propose the Transformer\.\n\n## 1 Introduction/);
  assert.deepEqual(unmarkableParts({ title, doc, abstractShown: false }), [
    { name: 'title', markdown: title },
    { name: 'abstract', markdown: 'We propose the Transformer.' },
    { name: 'footnotes', markdown: '- 1 Equal contribution.' },
    { name: 'references', markdown: '1. [1] D. Bahdanau, K. Cho. (2014). Neural machine translation arXiv:1409.0473' },
  ]);
  assert.deepEqual(unmarkableParts({ title, doc, abstractShown: true }).map(part => part.name), ['title', 'footnotes', 'references']);
  // The paper's own abstract stands in for a text that has none, and the viewer never shows it.
  const bare = { ...doc, abstract: [] };
  const own = { title, abstract: 'The dominant models are recurrent.', doc: bare, abstractShown: true };
  assert.match(paperMarkdown(own).markdown, /> The reader does not see this abstract[^\n]*\n\nThe dominant models are recurrent\./);
  assert.equal(unmarkableParts(own).find(part => part.name === 'abstract')?.markdown, 'The dominant models are recurrent.');
});

test('without a loaded text the file is the abstract and says so', () => {
  const file = paperMarkdown({ title: 'Attention Is All You Need', abstract: ' The dominant models are recurrent. ', doc: null, abstractShown: false });
  assert.equal(file.fullText, false);
  assert.equal(file.scope, 'abstract');
  assert.equal(file.markdown, '# Attention Is All You Need\n\n> This file holds ONLY THE ABSTRACT of the paper. Its full text was not available to PaperTok.\n\n## Abstract\n\nThe dominant models are recurrent.');
});

test('a paper with neither text nor abstract says it has none', () => {
  const file = paperMarkdown({ title: 'A title', abstract: '', doc: null, abstractShown: false });
  assert.equal(file.fullText, false);
  assert.equal(file.scope, 'none');
  assert.match(file.markdown, /no text for this paper/);
});

test('missing-abstract placeholders never become scientific reference text or quoteable fallback passages', () => {
  for (const abstract of ['No abstract available.', ' No summary available. ', 'Resumen no disponible.', 'El resumen no está disponible en Crossref.']) {
    {
      const file = paperMarkdown({ title: 'A title', abstract, doc: null, abstractShown: false });
      assert.equal(file.scope, 'none');
      assert.equal(file.fullText, false);
      assert.equal(file.markdown.includes('## Abstract'), false);
      assert.equal(file.markdown.includes(abstract.trim()), false);
    }
    const input = { title: 'A title', abstract, doc: { ...doc, abstract: [] }, abstractShown: false };
    assert.equal(paperMarkdown(input).markdown.includes('## Abstract'), false);
    assert.equal(unmarkableParts(input).some(part => part.name === 'abstract'), false);
  }
});

test('a text longer than the bridge takes is cut and says so at its end', () => {
  const long: FullText = { ...doc, body: [{ t: 'p', children: [text('word '.repeat(250_000))] }] };
  const file = paperMarkdown({ title: 'Long', doc: long, abstractShown: false });
  assert.equal(file.scope, 'cut');
  assert.equal(file.markdown.length, PAPER_MARKDOWN_MAX_CHARS);
  assert.ok(file.markdown.endsWith('[The text is cut here: it is longer than PaperTok passes to an agent.]'));
});

test('the unmarkable title matches the edited heading only when the article shows it', () => {
  const version: FullText = { ...doc, source: 'editor', title: { t: 'heading', level: 1, children: [text('Un artículo')] },
    passages: { title: true, abstract: [], body: [] } };
  const input = { title: 'A small paper', doc: version, abstractShown: true };
  assert.deepEqual(unmarkableParts(input)[0], { name: 'title', markdown: 'Un artículo' });
  assert.equal(paperMarkdown(input).editedTitle, true);
  for (const title of ['', 'Untitled', 'paper sin ti\u0301tulo', '2612.00001', 'Un artículo', ' Un  arti\u0301culo ']) {
    const file = paperMarkdown({ ...input, title });
    assert.equal(file.markdown.split('\n')[0], '# Un artículo');
    assert.equal(file.editedTitle, undefined, title);
  }
  assert.equal(paperMarkdown({ ...input, doc: { ...version, passages: undefined } }).editedTitle, undefined);
  assert.equal(unmarkableParts({ ...input, doc: { ...version, passages: undefined } })[0].markdown, 'A small paper');
});

test('the agent sees where the PDF has passages missing from Reader text', () => {
  const version: FullText = { ...doc, source: 'editor', body: [{ t: 'pdf-only', passages: 2 }] };
  const file = paperMarkdown({ title: 'Edited paper', doc: version, abstractShown: true });
  assert.equal(file.scope, 'partial');
  assert.equal(file.fullText, true);
  assert.ok(file.markdown.includes('This file holds part of the reader’s My version. Some passages are only in its PDF.'));
  assert.match(file.markdown, /These 2 passages are only in the PDF of the reader’s My version\./);
  const single = paperMarkdown({ title: 'Edited paper', doc: { ...version, body: [{ t: 'pdf-only', passages: 1 }] }, abstractShown: true });
  assert.match(single.markdown, /This passage is only in the PDF of the reader’s My version\./);
  assert.doesNotMatch(file.markdown, /THE FULL TEXT/);
});

test('a length cut cannot turn a partial version into a full-text claim', () => {
  const version: FullText = { ...doc, source: 'editor', body: [
    { t: 'p', children: [text('word '.repeat(250_000))] }, { t: 'pdf-only', passages: 2 },
  ] };
  const file = paperMarkdown({ title: 'Edited paper', doc: version, abstractShown: true });
  assert.equal(file.scope, 'partial');
  assert.equal(file.markdown.length, PAPER_MARKDOWN_MAX_CHARS);
  assert.ok(file.markdown.endsWith('[The text is cut here: it is longer than PaperTok passes to an agent.]'));
  assert.doesNotMatch(file.markdown, /THE FULL TEXT/);
});
