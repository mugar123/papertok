import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom/worker';
import { parseArxivHtml } from '../../utils/full-text.ts';
import type { Block, FullText, Inline } from '../../utils/full-text.ts';
import { chapterAt, fullTextListen, locateInListen, readAloudStart, readAloudTimeline, spokenInlines, spokenWordAt, wordStarts } from './read-aloud.ts';

const text = (value: string) => ({ t: 'text' as const, text: value });
const p = (...children: Inline[]): Block => ({ t: 'p', children });
const heading = (label: string, title: string): Block => ({ t: 'heading', level: label.includes('.') ? 3 : 2, label, children: [text(title)] });

const doc = (body: Block[], abstract: Block[] = []): FullText => ({
  source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.00001', abstract, body, references: [], notes: [], conversionErrors: 0,
});

test('explicit Reader line breaks separate words in speech and its queue', () => {
  const children: Inline[] = [text('First line.'), { t: 'break' }, text('Second line.')];
  assert.equal(spokenInlines(children), 'First line.\nSecond line.');
  assert.deepEqual(fullTextListen(doc([p(...children)]), { withAbstract: false }).queue, [
    { passage: 'b0', utterances: ['First line.', 'Second line.'] },
  ]);
});

test('two final headings in the same language each keep their own chapter and target', () => {
  const marker = { t: 'pdf-only' as const, passages: 1 };
  const { queue, chapters } = fullTextListen(doc([
    heading('1', 'Methods'), marker, heading('2', 'Results'), marker,
  ]), { withAbstract: false });
  assert.deepEqual(queue.map(item => [item.passage, item.utterances]), [['b0', ['1. Methods.']], ['b2', ['2. Results.']]]);
  assert.deepEqual(chapters.map(chapter => chapter.first), [0, 1]);
});

for (const lang of ['', 'es']) {
  test(`Listen keeps final headings at their own targets with ${lang || 'unknown'} and inherited languages`, () => {
    const gap = { t: 'pdf-only' as const, passages: 1 };
    const document = { ...doc([
      p(text('First.')), { ...heading('1', 'Pruebas'), lang }, gap, heading('2', 'Next section'), gap,
    ]), lang: 'en' };
    const { queue, chapters } = fullTextListen(document, { withAbstract: false });
    assert.deepEqual(queue.slice(1), [
      { passage: 'b1', utterances: ['1. Pruebas.'], heading: '1. Pruebas.', lang },
      { passage: 'b3', utterances: ['2. Next section.'], heading: '2. Next section.', lang: 'en' },
    ]);
    assert.deepEqual(chapters.map(chapter => chapter.first), [1, 2]);
  });

  test(`consecutive headings keep the first heading’s ${lang || 'unknown'} language across a gap`, () => {
    for (const gap of [[], [{ t: 'pdf-only' as const, passages: 1 }]]) {
      const document = { ...doc([
        { ...heading('1', 'Pruebas'), lang }, ...gap, heading('1.1', 'Next section'), p(text('The test passed.')),
      ]), lang: 'en' };
      const { queue, chapters } = fullTextListen(document, { withAbstract: false });
      assert.deepEqual(queue.map(item => [item.utterances, item.lang ?? document.lang]), [
        [['1. Pruebas.'], lang], [['1.1. Next section.', 'The test passed.'], 'en'],
      ]);
      assert.deepEqual(chapters.map(chapter => chapter.first), [0, 1]);
    }
  });
}

test('a translated paragraph retains its language while the original heading and remaining prose stay English', () => {
  const document = { ...doc([
    heading('1', 'Introduction'),
    { ...p(text('El primer párrafo está traducido.')), lang: 'es' },
    p(text('The remaining prose is unchanged.')),
    p(text(' '), { t: 'language', lang: 'fr', children: [text('Un autre paragraphe traduit.')] }, text(' ')),
  ]), lang: 'en' };
  assert.deepEqual(fullTextListen(document, { withAbstract: false }).queue, [
    { passage: 'b1', utterances: ['1. Introduction.'], heading: '1. Introduction.', lang: 'en' },
    { passage: 'b1', utterances: ['El primer párrafo está traducido.'], lang: 'es' },
    { passage: 'b2', utterances: ['The remaining prose is unchanged.'] },
    { passage: 'b3', utterances: ['Un autre paragraphe traduit.'], lang: 'fr' },
  ]);
});

test('language changes inside formatted prose split speech without losing words or passage identity', () => {
  const document = { ...doc([
    { t: 'p', lang: 'en', children: [{ t: 'strong', children: [
      text('We compare '), { t: 'language', lang: 'es', children: [text('dos métodos')] },
      text(' using '), { t: 'language', lang: 'fr', children: [text('un modèle')] }, text('.'),
    ] }] },
  ]), lang: 'en' };
  assert.deepEqual(fullTextListen(document, { withAbstract: false }).queue, [
    { passage: 'b0', utterances: ['We compare'], lang: 'en' },
    { passage: 'b0', utterances: ['dos métodos'], lang: 'es' },
    { passage: 'b0', utterances: ['using'], lang: 'en' },
    { passage: 'b0', utterances: ['un modèle.'], lang: 'fr' },
  ]);
});

test('translated list items retain their individual languages in speech', () => {
  const document = doc([{ t: 'list', lang: 'en', ordered: false, items: [
    [text('A baseline')],
    [{ t: 'language', lang: 'es', children: [text('Una alternativa')] }],
    [{ t: 'language', lang: 'fr', children: [text('Un autre modèle')] }],
  ] }]);
  assert.deepEqual(fullTextListen(document, { withAbstract: false }).queue, [
    { passage: 'b0', utterances: ['A baseline.'], lang: 'en' },
    { passage: 'b0', utterances: ['Una alternativa.'], lang: 'es' },
    { passage: 'b0', utterances: ['Un autre modèle'], lang: 'fr' },
  ]);
});

test('recovering a vector figure leaves Listen aligned to existing paragraph annotations', () => {
  const parsed = parseArxivHtml(`<article class="ltx_document"><section id="S1"><h2 class="ltx_title">Introduction</h2>
    <figure id="S1.F1" class="ltx_figure"><object type="image/svg+xml" data="diagram.svg"></object><figcaption>Not spoken.</figcaption></figure>
    <p class="ltx_p">Words before.</p><figure id="S1.F2" class="ltx_figure"><span class="ltx_ERROR">{forest}</span><figcaption>Also not spoken.</figcaption></figure>
    <p class="ltx_p">Words after.</p></section></article>`, 'https://arxiv.org/html/2604.00965v1', source => parseHTML(source).document);
  assert.ok(parsed);
  assert.deepEqual(fullTextListen(parsed, { withAbstract: false }).queue, [
    { passage: 'b1', utterances: ['Introduction.', 'Words before.'], heading: 'Introduction.' },
    { passage: 'b2', utterances: ['Words after.'] },
  ]);
});

test('spoken text keeps inline maths as words and drops citation marks', () => {
  assert.equal(spokenInlines([
    text('The rate '),
    { t: 'math', mathml: '<math/>', tex: '\\alpha' },
    text(' doubles '),
    { t: 'ref', target: 'bib.bib4', cites: true, children: [text('[4]')] },
    text(', as in '),
    { t: 'ref', target: 'S2.F3', children: [text('Figure 3')] },
    text('.'),
  ]), 'The rate α doubles , as in Figure 3.');
});

test('the brackets a group of citations leaves behind are not read or shown', () => {
  const cite = (n: number) => ({ t: 'ref' as const, target: `bib.bib${n}`, cites: true as const, children: [text(`${n}`)] });
  const { queue } = fullTextListen(doc([
    p(text('Word vectors ['), cite(82), text(', '), cite(102), text('] fed models ['), cite(24), text(',,'), cite(81), text(' ] ('), cite(5), text(').')),
  ]), { withAbstract: false });
  assert.deepEqual(queue[0].utterances, ['Word vectors fed models.']);
});

test('the listen reads headings before their text, announces display formulas and skips figures and tables', () => {
  const { queue, chapters } = fullTextListen(doc([
    heading('1', 'Introduction'),
    p(text('Agents read untrusted text.')),
    { t: 'equation', tex: 'E = mc^2' },
    { t: 'figure', images: [], caption: [text('A diagram.')] },
    heading('1.2', 'Contributions'),
    { t: 'list', ordered: false, items: [[text('A test bed')], [text('A split by outcome')]] },
    { t: 'table', caption: [text('Scores.')], rows: [] },
  ], [p(text('We compare five detectors.'))]), { withAbstract: true });

  assert.deepEqual(queue, [
    { passage: 'a0', utterances: ['We compare five detectors.'] },
    { passage: 'b1', utterances: ['1. Introduction.', 'Agents read untrusted text.', 'Formula omitted.'], heading: '1. Introduction.' },
    { passage: 'b5', utterances: ['1.2. Contributions.', 'A test bed.', 'A split by outcome'], heading: '1.2. Contributions.' },
  ]);
  assert.deepEqual(chapters, [
    { number: '', title: 'Abstract', first: 0 },
    { number: '1', title: 'Introduction', first: 1 },
    { number: '1.2', title: 'Contributions', first: 2 },
  ]);
});

test('a formula right after a heading, or before any text, is announced after the heading', () => {
  const eq: Block = { t: 'equation', tex: 'E = mc^2' };
  const { queue } = fullTextListen(doc([eq, heading('2', 'Method'), eq, p(text('We fit the model.'))]), { withAbstract: false });
  assert.deepEqual(queue, [
    { passage: 'b3', utterances: ['2. Method.', 'Formula omitted.', 'Formula omitted.', 'We fit the model.'], heading: '2. Method.' },
  ]);
});

test('formula notices that would take a request past the Worker’s 3,000 characters start another request for the same passage', () => {
  const eq: Block = { t: 'equation', tex: 'x = 1' };
  const omitted = (count: number) => Array<string>(count).fill('Formula omitted.');
  const { queue } = fullTextListen(doc([p(text('a'.repeat(2_500))), ...Array<Block>(30).fill(eq)]), { withAbstract: false });
  assert.deepEqual(queue, [
    { passage: 'b0', utterances: ['a'.repeat(2_500), ...omitted(29)] },
    { passage: 'b0', utterances: omitted(1) },
  ]);
});

test('formula notices fill a request to exactly 3,000 characters, counting the space before each one, and no further', () => {
  const eq: Block = { t: 'equation', tex: 'x = 1' };
  const omitted = (count: number) => Array<string>(count).fill('Formula omitted.');
  const full = fullTextListen(doc([p(text('a'.repeat(2_490))), ...Array<Block>(30).fill(eq)]), { withAbstract: false }).queue;
  assert.deepEqual(full, [{ passage: 'b0', utterances: ['a'.repeat(2_490), ...omitted(30)] }]);
  assert.deepEqual(full.map(item => item.utterances.join(' ').length), [3_000]);
  const over = fullTextListen(doc([p(text('a'.repeat(2_491))), ...Array<Block>(30).fill(eq)]), { withAbstract: false }).queue;
  assert.deepEqual(over, [
    { passage: 'b0', utterances: ['a'.repeat(2_491), ...omitted(29)] },
    { passage: 'b0', utterances: omitted(1) },
  ]);
  assert.deepEqual(over.map(item => item.utterances.join(' ').length), [2_984, 16]);
});

test('the request a formula notice starts keeps the paragraph’s language, and the next paragraph is unchanged', () => {
  const eq: Block = { t: 'equation', tex: 'x = 1' };
  const { queue } = fullTextListen(doc([
    { ...p(text('a'.repeat(2_500))), lang: 'es' }, ...Array<Block>(30).fill(eq), p(text('Next.')),
  ]), { withAbstract: false });
  assert.deepEqual(queue, [
    { passage: 'b0', utterances: ['a'.repeat(2_500), ...Array<string>(29).fill('Formula omitted.')], lang: 'es' },
    { passage: 'b0', utterances: ['Formula omitted.'], lang: 'es' },
    { passage: 'b31', utterances: ['Next.'] },
  ]);
});

test('formulas at the end of the paper, after a final heading, stay within the Worker’s limit and are all announced', () => {
  const eq: Block = { t: 'equation', tex: 'x = 1' };
  const omitted = (count: number) => Array<string>(count).fill('Formula omitted.');
  const { queue, chapters } = fullTextListen(doc([p(text('Short.')), heading('2', 'Appendix'), ...Array<Block>(200).fill(eq)]), { withAbstract: false });
  assert.deepEqual(queue, [
    { passage: 'b0', utterances: ['Short.'] },
    { passage: 'b1', utterances: ['2. Appendix.', ...omitted(175)], heading: '2. Appendix.' },
    { passage: 'b1', utterances: omitted(25) },
  ]);
  assert.deepEqual(queue.map(item => item.utterances.join(' ').length), [6, 2_987, 424]);
  assert.deepEqual(chapters, [{ number: '2', title: 'Appendix', first: 1 }]);
});

test('a request the Worker already accepts keeps every formula notice, even past the 2,500 characters a paragraph part holds', () => {
  const eq: Block = { t: 'equation', tex: 'x = 1' };
  const { queue } = fullTextListen(doc([p(text('a'.repeat(2_000))), ...Array<Block>(30).fill(eq)]), { withAbstract: false });
  assert.deepEqual(queue, [
    { passage: 'b0', utterances: ['a'.repeat(2_000), ...Array<string>(30).fill('Formula omitted.')] },
  ]);
});

test('a sentence longer than one request is read in full, cut between words', () => {
  const sentence = Array.from({ length: 700 }, (_, index) => `w${index}`).join(' ') + '.';
  const { queue } = fullTextListen(doc([p(text(sentence))]), { withAbstract: false });
  assert.ok(queue.length > 1);
  assert.ok(queue.every(item => item.utterances.every(line => line.length <= 2_500)));
  assert.equal(queue.map(item => item.utterances.join(' ')).join(' '), sentence);
});

test('a sentence cut without a space keeps an emoji whole in the next request', () => {
  const sentence = 'a'.repeat(2_499) + '🧪' + 'b'.repeat(501);
  const { queue } = fullTextListen(doc([p(text(sentence))]), { withAbstract: false });
  const lines = queue.flatMap(item => item.utterances);
  assert.deepEqual(lines, ['a'.repeat(2_499), '🧪' + 'b'.repeat(501)]);
  assert.equal(lines.join(''), sentence);
});

test('a lone high surrogate before a space does not move a cut at that space', () => {
  const sentence = 'a'.repeat(100) + '\uD83E' + ' ' + 'b'.repeat(3_000);
  const { queue } = fullTextListen(doc([p(text(sentence))]), { withAbstract: false });
  assert.deepEqual(queue.flatMap(item => item.utterances), ['a'.repeat(100) + '\uD83E', 'b'.repeat(2_500), 'b'.repeat(500)]);
});

test('a hidden abstract is not read, and a paragraph longer than one request is split in parts', () => {
  const long = Array.from({ length: 60 }, (_, index) => `Sentence number ${index} says something about the method.`).join(' ');
  const { queue, chapters } = fullTextListen(doc([p(text(long))], [p(text('Hidden.'))]), { withAbstract: false });
  assert.ok(queue.length > 1);
  assert.ok(queue.every(part => part.passage === 'b0' && part.utterances.join(' ').length <= 2_500));
  assert.equal(queue.map(part => part.utterances.join(' ')).join(' '), long);
  assert.deepEqual(chapters, []);
});

test('the timeline places chapters by estimated speaking time, and a moment maps back to its passage', () => {
  const queue = [
    { passage: 'b1', utterances: ['x'.repeat(150)] },
    { passage: 'b2', utterances: ['y'.repeat(300)] },
  ];
  const timeline = readAloudTimeline(queue, [{ number: '2', title: 'Method', first: 1 }]);
  assert.deepEqual(timeline.chapters, [
    { number: '', title: 'Introduction', start: 0, end: 10 },
    { number: '2', title: 'Method', start: 10, end: 30 },
  ]);
  assert.deepEqual(locateInListen(timeline, 15), { index: 1, fraction: 0.25 });
  assert.deepEqual(locateInListen(timeline, 99), { index: 1, fraction: 1 });
  assert.equal(chapterAt(timeline, 12).title, 'Method');
});

test('reading from the current position starts at the first passage on screen, or carries on from a pause there', () => {
  assert.equal(readAloudStart(null, null), 0);
  assert.equal(readAloudStart(4, null), 4);
  assert.equal(readAloudStart(null, { first: 3, last: 5 }), 3);
  assert.equal(readAloudStart(4, { first: 3, last: 5 }), 4);
  assert.equal(readAloudStart(1, { first: 3, last: 5 }), 3);
});

test('a clip that has arrived replaces its estimate, and everything after it moves', () => {
  const queue = [
    { passage: 'b1', utterances: ['x'.repeat(150)] },
    { passage: 'b2', utterances: ['y'.repeat(300)] },
  ];
  const timeline = readAloudTimeline(queue, [{ number: '2', title: 'Method', first: 1 }], item => (item.passage === 'b1' ? 12.5 : undefined));
  assert.deepEqual(timeline.passages, [{ start: 0, end: 12.5 }, { start: 12.5, end: 32.5 }]);
  assert.equal(timeline.chapters[1].start, 12.5);
  assert.equal(timeline.duration, 32.5);
});

test('the word being spoken follows ElevenLabs\' timings, and is estimated from the position without them', () => {
  const text = 'Language models learn';
  const timings = { characters: [...text], character_start_times_seconds: [...text].map((_, index) => index * 0.1) };
  const starts = wordStarts(text, timings);
  assert.deepEqual(starts?.map(start => Math.round(start * 10) / 10), [0, 0.9, 1.6]);
  assert.equal(spokenWordAt(text, starts, { seconds: 0.5, fraction: 0 }), 0);
  assert.equal(spokenWordAt(text, starts, { seconds: 1.2, fraction: 0 }), 1);
  assert.equal(spokenWordAt(text, starts, { seconds: 9, fraction: 0 }), 2);
  // Without timings, or with another text's, the share of the clip played says where it is.
  assert.equal(wordStarts(text, { characters: [...'Other text'], character_start_times_seconds: [] }), null);
  assert.equal(spokenWordAt(text, null, { seconds: null, fraction: 0.5 }), 1);
  assert.equal(spokenWordAt(text, null, { seconds: null, fraction: 1 }), 2);
  // A clip without timings is placed by spoken length: a voice spells "K t c" letter by letter,
  // so 70% of the clip is still in the formula, where 70% of the characters is past it.
  const formula = 'The value K t c is large';
  assert.equal(spokenWordAt(formula, null, { seconds: null, fraction: 0.7 }), 5);
  assert.equal(spokenWordAt(formula, null, { seconds: 3, fraction: 0.7 }), 4);
});

test('the listen names a passage as the reader does when the title page was left out', () => {
  const { queue } = fullTextListen({ ...doc([heading('1', 'Introduction'), p(text('Agents read untrusted text.'))]), leftOut: [0, 1, 2, 3, 4, 5] }, { withAbstract: false });
  assert.deepEqual(queue.map(part => part.passage), ['b7']);
});


test('Listen and annotations share revision-specific native passage identities', () => {
  const original = doc([p(text('A paragraph.'))], [p(text('An abstract.'))]);
  const first: FullText = { ...original, source: 'editor', sourceUrl: 'papertok-editor://first-build' };
  const second = { ...first, sourceUrl: 'papertok-editor://second-build' };
  assert.deepEqual(fullTextListen(original, { withAbstract: true }).queue.map(row => row.passage), ['a0', 'b0']);
  assert.deepEqual(fullTextListen(first, { withAbstract: true }).queue.map(row => row.passage), ['e:first-build:a0', 'e:first-build:b0']);
  assert.deepEqual(fullTextListen(second, { withAbstract: true }).queue.map(row => row.passage), ['e:second-build:a0', 'e:second-build:b0']);
});

test('PDF-only passages have no spoken text', () => {
  const document = doc([{ t: 'pdf-only', passages: 2 }, p(text('Visible text.'))]);
  assert.deepEqual(fullTextListen(document, { withAbstract: false }).queue, [{ passage: 'b1', utterances: ['Visible text.'] }]);
});
