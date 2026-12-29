import '../../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createElement } from 'react';
import { cleanup, render } from '@testing-library/react';
import { loadFullTextArticle } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { paperMarkdown, unmarkableParts } from '../../utils/agent-paper-markdown.ts';
import type { FullText } from '../../utils/full-text.ts';
import { lettersIn, locateQuote, projectArticle, quoteLetters } from './agent-passage.ts';
import { annotationRange } from './passage-range.ts';

// A paper as the full-text viewer paints it (full-text-article.tsx), and quotes as the agent
// copies them from its Markdown file (utils/agent-paper-markdown.ts). Synthetic, not captured.
const ARTICLE = `
<h2 class="ft-section" data-passage="b0"><span class="ft-label">2</span> Method</h2>
<p class="ft-p" data-passage="b1">We train a <em>sparse encoder</em> on the corpus with the proposed method, and the loss <span class="ft-math"><span class="katex"><span class="katex-mathml">L 2</span><span class="katex-html" aria-hidden="true"><span class="mord">L</span><span class="msupsub">2</span></span></span></span> falls by half within ten epochs of training.</p>
<h2 class="ft-section" data-passage="b2"><span class="ft-label">4</span> Results</h2>
<p class="ft-p" data-passage="b3">Accuracy rose to 91.4% with the proposed method. The gain held across five seeds.</p>
<p class="ft-p" data-passage="b4">A self-supervised baseline did not improve. It stayed at 80.2% on every split.</p>
`;

/** jsdom has no CSS namespace, keeps NodeFilter on its window and lays nothing out. */
function browser(t: TestContext) {
  if (typeof CSS === 'undefined') {
    Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: (value: string) => value } });
    t.after(() => Reflect.deleteProperty(globalThis, 'CSS'));
  }
  if (typeof NodeFilter === 'undefined') {
    Object.defineProperty(globalThis, 'NodeFilter', { configurable: true, value: (window as unknown as { NodeFilter: typeof NodeFilter }).NodeFilter });
    t.after(() => Reflect.deleteProperty(globalThis, 'NodeFilter'));
  }
  const RangeType = (window as unknown as { Range: typeof Range }).Range;
  for (const method of ['getClientRects', 'getBoundingClientRect'] as const) {
    if (method in RangeType.prototype) continue;
    Object.defineProperty(RangeType.prototype, method, { configurable: true, value: () => (method === 'getClientRects' ? [] : {}) });
    t.after(() => Reflect.deleteProperty(RangeType.prototype, method));
  }
}

function paper(t: TestContext) {
  browser(t);
  const root = document.createElement('article');
  root.innerHTML = ARTICLE;
  document.body.append(root);
  t.after(() => root.remove());
  return { root, projection: projectArticle(root) };
}

const ok = (located: ReturnType<typeof locateQuote>) => {
  assert.ok(located.ok, JSON.stringify(!located.ok && located.answer));
  return located;
};

test('a quote copied from the paper file is found where the page shows it, and saves as a selection would', (t) => {
  const { root, projection } = paper(t);
  const found = ok(locateQuote(root, projection, { quote: 'Accuracy rose to 91.4% with the proposed method.' }));
  assert.equal(found.passage.sectionId, 'b3');
  assert.equal(found.passage.quote, 'Accuracy rose to 91.4% with the proposed method.');
  assert.equal(found.passage.occurrence, 0);
  assert.equal(found.section, '4 Results');
  assert.equal(annotationRange(root, found.passage)?.toString(), 'Accuracy rose to 91.4% with the proposed method.');
});

test('the agent locates a quote once when a staged revision repeats its passages and headings', t => {
  const { root } = paper(t);
  const scroller = document.createElement('div');
  scroller.className = 'ft-scroll';
  root.replaceWith(scroller);
  t.after(() => scroller.remove());
  const staged = root.cloneNode(true) as HTMLElement;
  staged.dataset.readerStaged = '';
  root.dataset.readerCurrent = '';
  scroller.append(staged, root);
  const found = ok(locateQuote(scroller, projectArticle(scroller), { quote: 'Accuracy rose to 91.4% with the proposed method.' }));
  assert.equal(found.section, '4 Results');
  assert.equal(found.passage.sectionId, 'b3');
  assert.ok(root.contains(found.passage.range.startContainer));
});

test('Markdown marks, spacing, case and a cut word do not stop a quote', (t) => {
  const { root, projection } = paper(t);
  for (const quote of [
    'We train a *sparse encoder* on the corpus',
    'we TRAIN a sparse\n   encoder on the corpus',
    'We train a sparse en- coder on the corpus',
    'We train a [sparse encoder](https://example.org) on the corpus',
  ]) {
    assert.equal(ok(locateQuote(root, projection, { quote })).text, 'We train a sparse encoder on the corpus', quote);
  }
});

test('a formula written as TeX, or as the letters it draws, is the formula on the page', (t) => {
  const { root, projection } = paper(t);
  const tex = ok(locateQuote(root, projection, { quote: 'and the loss $L_{2}$ falls by half.' }));
  assert.equal(tex.passage.sectionId, 'b1');
  assert.ok(tex.passage.quote.startsWith('and the loss'));
  assert.ok(tex.passage.quote.endsWith('falls by half'));
  // A formula without TeX is written in the file as its MathML text.
  const mathml = ok(locateQuote(root, projection, { quote: 'on the corpus with the proposed method, and the loss L 2 falls by half within ten epochs of training.' }));
  assert.ok(mathml.passage.quote.startsWith('on the corpus'));
  assert.ok(mathml.passage.quote.endsWith('within ten epochs of training.'));
  assert.equal(quoteLetters('the loss $L_{2}$ falls'), 'theloss\uE000falls');
});

test('a highlight gives the letters it covers and the ones beside it, from one paragraph into the next', (t) => {
  const { root, projection } = paper(t);
  const { passage } = ok(locateQuote(root, projection, { quote: 'the loss $L_{2}$ falls by half within ten epochs of training.' }));
  assert.deepEqual(lettersIn(projection, annotationRange(root, passage)!, 12), {
    needle: 'theloss\uE000fallsbyhalfwithintenepochsoftraining', before: 'sedmethodand', after: '4resultsaccu',
  });
});

test('where the page draws a formula, the quote may give the formula and nothing else', (t) => {
  const { root, projection } = paper(t);
  for (const quote of [
    // A word stands where the formula is.
    'on the corpus with the proposed method, and the loss not falls by half within ten epochs of training.',
    'on the corpus with the proposed method, and the loss L sub two falls by half within ten epochs of training.',
    // A word changed beside the formula.
    'on the corpus with the proposed method, and the loss $L_{2}$ falls by a third within ten epochs of training.',
    // The formula left out: the highlight would take in what was not quoted.
    'on the corpus with the proposed method, and the loss falls by half within ten epochs of training.',
  ]) {
    const located = locateQuote(root, projection, { quote });
    assert.equal(!located.ok && located.answer.status, 'quote_not_found', quote);
  }
});

test('the match number counts the whole paper, and a section only checks where that match is', (t) => {
  const { root } = paper(t);
  root.insertAdjacentHTML('beforeend', '<p class="ft-p" data-passage="b5">The ablation was run with the proposed method as well.</p>');
  const projection = projectArticle(root);
  const quote = 'with the proposed method';
  const candidates = (located: ReturnType<typeof locateQuote>) => (!located.ok && located.answer.status === 'ambiguous' ? located.answer.candidates?.map(candidate => [candidate.occurrence, candidate.section]) : located);
  assert.deepEqual(candidates(locateQuote(root, projection, { quote })), [[1, '2 Method'], [2, '4 Results'], [3, '4 Results']]);
  // The numbers an answer lists for one section are the paper's, and they are the ones to send back.
  assert.deepEqual(candidates(locateQuote(root, projection, { quote, section: '4 Results' })), [[2, '4 Results'], [3, '4 Results']]);
  assert.equal(ok(locateQuote(root, projection, { quote, occurrence: 2, section: '4 Results' })).passage.sectionId, 'b3');
  assert.equal(ok(locateQuote(root, projection, { quote, occurrence: 3, section: '4 Results' })).passage.sectionId, 'b5');
  assert.equal(ok(locateQuote(root, projection, { quote, occurrence: 3 })).passage.sectionId, 'b5');
  const elsewhere = locateQuote(root, projection, { quote, occurrence: 1, section: '4 Results' });
  assert.equal(!elsewhere.ok && elsewhere.answer.status, 'quote_not_found');
});

test('a number is matched whole, with its decimal point and its sign', (t) => {
  const { root } = paper(t);
  root.insertAdjacentHTML('beforeend', [
    '<p class="ft-p" data-passage="b5">The error fell to 85% of the baseline in each of the runs.</p>',
    '<p class="ft-p" data-passage="b6">The mean shift was -3.1 degrees across the whole range of sites.</p>',
    '<p class="ft-p" data-passage="b7">Recall reached 18.5% of the gold standard in the final round.</p>',
  ].join(''));
  const projection = projectArticle(root);
  for (const quote of [
    'The error fell to 8.5% of the baseline in each of the runs.',
    'The mean shift was 3.1 degrees across the whole range of sites.',
    '3.1 degrees across the whole range of sites.',
    '8.5% of the gold standard in the final round.',
  ]) {
    const located = locateQuote(root, projection, { quote });
    assert.equal(!located.ok && located.answer.status, 'quote_not_found', quote);
  }
  assert.equal(ok(locateQuote(root, projection, { quote: 'The mean shift was \u22123.1 degrees across the whole range of sites.' })).passage.sectionId, 'b6');
  assert.equal(ok(locateQuote(root, projection, { quote: '18.5% of the gold standard' })).passage.sectionId, 'b7');
});

test('an accent stored apart from its letter, a mathematical letter and money read as the same text', (t) => {
  const { root } = paper(t);
  root.insertAdjacentHTML('beforeend', [
    '<p class="ft-p" data-passage="b5">By the Poincare\u0301 conjecture the map \u{1D465} is a sphere in every case.</p>',
    '<p class="ft-p" data-passage="b6">It cost $5 million in 2019 and $6 million in 2020 across the sites.</p>',
  ].join(''));
  const projection = projectArticle(root);
  const accent = ok(locateQuote(root, projection, { quote: 'By the Poincaré conjecture the map x is a sphere' }));
  assert.equal(accent.passage.sectionId, 'b5');
  assert.equal(annotationRange(root, accent.passage)?.toString(), 'By the Poincare\u0301 conjecture the map \u{1D465} is a sphere');
  assert.equal(ok(locateQuote(root, projection, { quote: 'It cost $5 million in 2019 and $6 million in 2020' })).passage.sectionId, 'b6');
  assert.equal(quoteLetters('$5 million in 2019 and $6'), '5millionin2019and6');
});

test('words that appear twice are refused with where they are, and found by occurrence or section', (t) => {
  const { root, projection } = paper(t);
  const twice = locateQuote(root, projection, { quote: 'with the proposed method' });
  assert.equal(twice.ok, false);
  assert.equal(!twice.ok && twice.answer.status, 'ambiguous');
  assert.equal(!twice.ok && twice.answer.matches, 2);
  assert.deepEqual(!twice.ok && twice.answer.candidates?.map(candidate => [candidate.occurrence, candidate.section]), [[1, '2 Method'], [2, '4 Results']]);
  assert.equal(ok(locateQuote(root, projection, { quote: 'with the proposed method', occurrence: 2 })).passage.sectionId, 'b3');
  assert.equal(ok(locateQuote(root, projection, { quote: 'with the proposed method', section: 'Results' })).passage.sectionId, 'b3');
  assert.equal(ok(locateQuote(root, projection, { quote: 'with the proposed method', section: '2 Method' })).passage.sectionId, 'b1');
  const third = locateQuote(root, projection, { quote: 'with the proposed method', occurrence: 3 });
  assert.equal(!third.ok && third.answer.status, 'quote_not_found');
});

test('a passage across paragraphs keeps where it ends', (t) => {
  const { root, projection } = paper(t);
  const found = ok(locateQuote(root, projection, { quote: 'The gain held across five seeds.\n\nA self-supervised baseline did not improve.' }));
  assert.equal(found.passage.sectionId, 'b3');
  assert.equal(found.passage.endSectionId, 'b4');
  assert.equal(found.passage.endQuote, 'A self-supervised baseline did not improve.');
});

test('a paraphrase, a fragment or a quote from nowhere is refused, never guessed', (t) => {
  const { root, projection } = paper(t);
  const refused = (quote: string) => {
    const located = locateQuote(root, projection, { quote });
    assert.equal(located.ok, false, quote);
    return !located.ok && located.answer;
  };
  assert.equal(refused('Accuracy increased to 91.4% using our method.')?.status, 'quote_not_found');
  assert.equal(refused('the gain')?.status, 'too_short');
  assert.equal(refused('Accuracy rose to 91.4% with the proposed method. The gain held across nine seeds.')?.status, 'quote_not_found');
  // A sentence left out in the middle is not highlighted with the rest.
  assert.equal(refused('Accuracy rose to 91.4% with the proposed method … A self-supervised baseline did not improve.')?.status, 'quote_not_found');
});

test('a quote whose middle says something the page does not is refused, even with its ends right', (t) => {
  const { root } = paper(t);
  root.insertAdjacentHTML('beforeend', '<p class="ft-p" data-passage="b5">In the trial we report here, we found that mortality was not reduced at twelve months compared with placebo in every cohort we followed over the full period.</p>');
  const projection = projectArticle(root);
  for (const quote of [
    // A word changed in the middle.
    'In the trial we report here, we found that mortality was greatly reduced at twelve months compared with placebo in every cohort we followed over the full period.',
    // The "not" left out, which makes the page span longer than the quote.
    'In the trial we report here, we found that mortality was reduced at twelve months compared with placebo in every cohort we followed over the full period.',
  ]) {
    const located = locateQuote(root, projection, { quote });
    assert.equal(!located.ok && located.answer.status, 'quote_not_found', quote);
  }
});

test('a number that ends a sentence or opens a heading is whole, whatever number the page sets next', (t) => {
  const { root } = paper(t);
  root.insertAdjacentHTML('beforeend', [
    '<p class="ft-p" data-passage="b5">Scheduling must balance compute and transfer when it places a request (§7).</p>',
    '<h2 class="ft-section" data-passage="b6"><span class="ft-label">5</span> View synchronization</h2>',
    '<p class="ft-p" data-passage="b7">The plan with the lowest estimated time is returned (lines 19–21).</p>',
    '<h3 class="ft-subsection" data-passage="b8"><span class="ft-label">5.1</span> Problem analysis</h3>',
    '<p class="ft-p" data-passage="b9">Prompts held 14, 34, 44 and 93 segments in the median request.</p>',
    '<figure class="ft-table" data-passage="b10"><figcaption><span class="ft-label">Table 3</span>5 runs of each model on the test set</figcaption><table><tbody><tr><td>ChatDev requests</td><td>226</td></tr><tr><td>1,240</td><td>Retail requests</td></tr></tbody></table></figure>',
    // A footnote mark after a full stop makes no decimal of the year.
    '<p class="ft-p" data-passage="b11">The grant was awarded in 2019.<sup><a href="#fn1">1</a></sup> It was renewed twice by the same board.</p>',
    '<p class="ft-p" data-passage="b12">The cohort had 12 345 patients, 1/2 of them women, with a rate of 10<sup>\u22125</sup> per base pair.</p>',
    '<h3 class="ft-subsection" data-passage="b13"><span class="ft-label">5.2</span> 3D reconstruction of the scenes</h3>',
    '<p class="ft-p" data-passage="b14">Densities ranged over 10<sup>3</sup>\u221210<sup>4</sup> cells per well, at 0.5\u20130.7 of capacity in 2020.</p>',
    // A footnote mark straight after a number is no figure of it.
    '<p class="ft-p" data-passage="b15">The prize was first given by the council in 2021<sup><a href="#fn2">2</a></sup> and again a year later.</p>',
  ].join(''));
  const projection = projectArticle(root);
  for (const [quote, block] of [
    ['Scheduling must balance compute and transfer when it places a request (§7).', 'b5'],
    ['### 5 View synchronization', 'b6'],
    ['The plan with the lowest estimated time is returned (lines 19–21).', 'b7'],
    ['5.1 Problem analysis', 'b8'],
    ['34, 44 and 93 segments in the median request.', 'b9'],
    ['1,240 | Retail requests', 'b10'],
    ['5 runs of each model on the test set', 'b10'],
    ['The grant was awarded in 2019.', 'b11'],
    ['The grant was awarded in 2019.^1 It was renewed twice by the same board.', 'b11'],
    ['with a rate of 10^\u22125 per base pair.', 'b12'],
    ['3D reconstruction of the scenes', 'b13'],
    ['Densities ranged over 10^3\u221210^4 cells per well', 'b14'],
    ['0.7 of capacity in 2020.', 'b14'],
    ['The prize was first given by the council in 2021', 'b15'],
    ['given by the council in 2021^2 and again a year later.', 'b15'],
  ]) {
    assert.equal(ok(locateQuote(root, projection, { quote })).passage.sectionId, block, quote);
  }
  // A number cut where the page sets it as one is still refused: digits together, grouped by a space, a fraction, an exponent.
  for (const quote of [
    '4, 44 and 93 segments in the median request.', '1 Problem analysis', '240 | Retail requests',
    '345 patients, 1/2 of them women', 'The cohort had 12', '2 of them women, with a rate', '5 per base pair.',
  ]) {
    const located = locateQuote(root, projection, { quote });
    assert.equal(!located.ok && located.answer.status, 'quote_not_found', quote);
  }
});

test('a quote that starts at a formula is highlighted from what the formula draws', (t) => {
  const { root, projection } = paper(t);
  const found = ok(locateQuote(root, projection, { quote: '$L_{2}$ falls by half within ten epochs of training.' }));
  assert.equal(found.passage.sectionId, 'b1');
  assert.equal(found.passage.quote, 'L2 falls by half within ten epochs of training.');
  assert.equal(annotationRange(root, found.passage)?.toString(), 'L2 falls by half within ten epochs of training.');
});

test('the number the file gives a list item is not looked for on the page, and a number the page writes is', (t) => {
  const { root } = paper(t);
  root.insertAdjacentHTML('beforeend', [
    '<ol class="ft-list" data-passage="b5"><li>Every client reports its accuracy after each round.</li><li>The server keeps the best accuracy seen so far.</li></ol>',
    '<h2 class="ft-section" data-passage="b6"><span class="ft-label">5.</span> Limitations of the study</h2>',
  ].join(''));
  const projection = projectArticle(root);
  const item = ok(locateQuote(root, projection, { quote: '2. The server keeps the best accuracy seen so far.' }));
  assert.equal(item.passage.sectionId, 'b5');
  assert.equal(item.text, 'The server keeps the best accuracy seen so far.');
  const list = ok(locateQuote(root, projection, { quote: '1. Every client reports its accuracy after each round.\n2. The server keeps the best accuracy seen so far.' }));
  assert.equal(list.passage.quote, 'Every client reports its accuracy after each round. The server keeps the best accuracy seen so far.');
  // A quote may run into a numbered item from the text or the item before it.
  const into = ok(locateQuote(root, projection, { quote: 'It stayed at 80.2% on every split.\n\n1. Every client reports its accuracy after each round.' }));
  assert.deepEqual([into.passage.sectionId, into.passage.endSectionId], ['b4', 'b5']);
  assert.equal(ok(locateQuote(root, projection, { quote: 'its accuracy after each round.\n2. The server keeps the best accuracy seen so far.' })).passage.sectionId, 'b5');
  assert.equal(ok(locateQuote(root, projection, { quote: '5. Limitations of the study' })).text, '5. Limitations of the study');
  // Only a list's own number is passed over: a number the page does not have stops the quote anywhere else.
  root.insertAdjacentHTML('beforeend', '<p class="ft-p" data-passage="b7">The rule held as of 2020. The registry lists every trial by its sponsor.</p>');
  for (const quote of ['2019. The registry lists every trial by its sponsor.', '3. keeps the best accuracy seen so far.']) {
    const located = locateQuote(root, projectArticle(root), { quote });
    assert.equal(!located.ok && located.answer.status, 'quote_not_found', quote);
  }
});

test('a formula that runs straight into a number is still a formula', (t) => {
  const { root } = paper(t);
  root.insertAdjacentHTML('beforeend', '<p class="ft-p" data-passage="b5">The archive is stored as one array (<span class="ft-math"><span class="katex"><span class="katex-mathml">∼</span><span class="katex-html" aria-hidden="true"><span class="mrel">∼</span></span></span></span>10.3 TB) on a single volume.</p>');
  const projection = projectArticle(root);
  assert.equal(ok(locateQuote(root, projection, { quote: 'The archive is stored as one array ($\\sim$10.3 TB) on a single volume.' })).passage.sectionId, 'b5');
  assert.equal(quoteLetters('($\\sim$10.3 TB)'), '10.3tb');
});

const text = (value: string) => ({ t: 'text' as const, text: value });

// Synthetic, in the shape `parseArxivHtml` gives a paper: an abstract, then the text from its first section.
const DOC: FullText = {
  source: 'arxiv',
  sourceUrl: 'https://arxiv.org/html/2611.00001',
  abstract: [{ t: 'p', children: [text('Long prompts are built from separate segments, as in retrieval-augmented generation (RAG), which makes prefill the main cost of serving.\nReusing cached state is therefore important for cost and latency: a shared cache raises capacity across the cluster.')] }],
  body: [
    { t: 'heading', level: 1, label: '1', children: [text('Introduction')] },
    { t: 'p', children: [text('Serving is moving beyond single-turn chat to retrieval-augmented generation (RAG) and long-running agents.\nPrefilling these growing contexts takes substantial GPU time and raises time-to-first-token (TTFT).')] },
  ],
  references: [{ id: 'r1', label: '[1]', authors: ['A. Author'], year: '2024', title: 'Caching prompts across a cluster of workers', text: '' }],
  notes: [{ id: 'n1', label: '1', content: [text('Both authors contributed equally to this work.')] }],
  conversionErrors: 0,
};

test('what the agent copies from its file is highlighted where the reader sees it, and refused for where it is where they do not', async (t) => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(close);
  browser(t);
  const shownPaper = paperLegacyAdapter({ id: '2611.00001', title: 'Position-independent caching for serving', abstract: '' });
  // The viewer with the reader's setting, the file a turn would write for it, and a quote as a line of that file.
  const open = (abstractShown: boolean) => {
    const context = { title: shownPaper.title, abstract: shownPaper.abstract, doc: DOC, abstractShown };
    const file = paperMarkdown(context).markdown;
    const root = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc: DOC, paper: shownPaper, showAbstract: abstractShown }))).container;
    const projection = projectArticle(root);
    return {
      file, root,
      copied(start: string) {
        const line = file.split('\n').find(candidate => candidate.startsWith(start));
        assert.ok(line, start);
        return line;
      },
      locate: (quote: string) => locateQuote(root, projection, { quote }, () => unmarkableParts(context)),
    };
  };
  const outside = (located: ReturnType<typeof locateQuote>, where: RegExp) => {
    assert.equal(!located.ok && located.answer.status, 'outside_text');
    assert.match((!located.ok && located.answer.message) || '', where);
  };

  // The reader's setting as it starts: the text opens at the first section.
  const hidden = open(false);
  assert.match(hidden.file, /## Abstract\n\n> The reader does not see this abstract/);
  for (const quote of [hidden.copied('Long prompts are built'), hidden.copied('Reusing cached state'), 'Long prompts are built']) outside(hidden.locate(quote), /abstract/);
  outside(hidden.locate(hidden.copied('- 1 Both authors')), /footnote/);
  outside(hidden.locate(hidden.copied('1. [1] A. Author')), /reference list/);
  outside(hidden.locate('Position-independent caching for serving'), /title/);
  assert.equal(ok(hidden.locate(hidden.copied('Prefilling these growing contexts'))).passage.sectionId, 'b1');
  // Words of the abstract that the text has too are highlighted in the text.
  assert.equal(ok(hidden.locate('retrieval-augmented generation (RAG)')).passage.sectionId, 'b1');
  const nowhere = hidden.locate('Prefilling these shrinking contexts takes no GPU time at all.');
  assert.equal(!nowhere.ok && nowhere.answer.status, 'quote_not_found');
  cleanup();

  const shown = open(true);
  assert.doesNotMatch(shown.file, /does not see this abstract/);
  const first = ok(shown.locate(shown.copied('Long prompts are built')));
  assert.equal(first.passage.sectionId, 'a0');
  assert.equal(annotationRange(shown.root, first.passage)?.toString(), shown.copied('Long prompts are built'));
  assert.equal(ok(shown.locate(shown.copied('Prefilling these growing contexts'))).passage.sectionId, 'b1');
  outside(shown.locate(shown.copied('1. [1] A. Author')), /reference list/);
  cleanup();
});
