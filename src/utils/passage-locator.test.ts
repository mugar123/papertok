import test from 'node:test';
import assert from 'node:assert/strict';
import { lettersOf } from '../components/pdf/agent-passage.ts';
import type { Block, Inline } from './full-text.ts';
import { locate, projectDocument } from './passage-locator.ts';

// Documents written in the shapes full-text.ts produces. Synthetic, not captured.
/** The formula mark of src/components/pdf/agent-passage.ts, written out so the tests state it. */
const F = '';

const text = (value: string): Inline => ({ t: 'text', text: value });
const p = (...children: (Inline | string)[]): Block => ({ t: 'p', children: children.map(child => (typeof child === 'string' ? text(child) : child)) });
const heading = (value: string): Block => ({ t: 'heading', level: 2, children: [text(value)] });
const math: Inline = { t: 'math', mathml: '<math><mi>E</mi></math>', tex: 'E' };
const equation: Block = { t: 'equation', tex: 'E = mc^2' };

/** Letters that repeat no run of six: a deterministic stand-in for a paragraph of prose. */
function prose(length: number, seed: number) {
  let state = seed;
  let out = '';
  for (let index = 0; index < length; index += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += String.fromCharCode(97 + (state >> 16) % 26);
  }
  return out;
}

/** A different letter. */
const other = (letter: string) => String.fromCharCode(97 + (letter.charCodeAt(0) - 97 + 13) % 26);

/** `letters` with `count` letters changed in its middle, each 12 apart, far from both ends. */
function changed(letters: string, count: number) {
  const chars = [...letters];
  for (let index = 0; index < count; index += 1) chars[60 + index * 12] = other(chars[60 + index * 12]);
  return chars.join('');
}

/** `letters` with its first and last letter changed. */
const endsChanged = (letters: string) => `${other(letters[0])}${letters.slice(1, -1)}${other(letters.at(-1) ?? '')}`;

test('the letters of every inline and block type, formulas side by side one mark', () => {
  const blocks: Block[] = [
    { t: 'heading', level: 2, label: '2', children: [text('Results')] },
    p(
      'See ',
      { t: 'ref', target: 'bib3', cites: true, children: [text('[3]')] },
      ' and ',
      { t: 'strong', children: [text('bold')] },
      { t: 'link', href: 'https://example.org', children: [text('here')] },
      { t: 'highlight', token: 'h1', color: 'yellow', children: [text('marked')] },
      { t: 'language', lang: 'fr', children: [text('mot')] },
      { t: 'sup', children: [{ t: 'ref', target: 'fn1', children: [text('1')] }] },
      { t: 'break' },
      { t: 'code', children: [text('fn')] },
      { t: 'sub', children: [text('i')] },
      { t: 'em', children: [text('x')] },
      math,
      { t: 'formula-image', src: 'formula.png' },
      ' end',
    ),
    equation,
    { t: 'list', ordered: false, items: [[text('one')], [text('two')]] },
    { t: 'list', ordered: true, items: [[text('ignored')]], itemBlocks: [[p('first'), equation]] },
    { t: 'figure', images: [{ src: 'figure.png' }], caption: [text('Caption words')] },
    { t: 'table', caption: [text('Table words')], rows: [[{ header: true, colSpan: 1, rowSpan: 1, content: [text('cell')] }]] },
  ];
  assert.equal(projectDocument(blocks).key, `resultsseeandboldheremarkedmotfnix${F}end${F}onetwofirst${F}`);
});

test('formula marks side by side fuse across blocks, each letter keeping its block and its place in it', () => {
  const figure: Block = { t: 'figure', images: [], caption: [] };
  assert.deepEqual(projectDocument([p('ab', math), equation, figure, p(math, 'cd')]), {
    key: `ab${F}cd`,
    block: [0, 0, 0, 3, 3],
    last: [0, 0, 3, 3, 3],
    offset: [0, 1, 2, 1, 2],
    end: [0, 1, 2, 1, 2],
    size: [3, 1, 0, 3],
    formulaOnly: [false, true, false, false],
  });
  assert.deepEqual(projectDocument([p('a', math, math, 'b')]), {
    key: `a${F}b`,
    block: [0, 0, 0],
    last: [0, 0, 0],
    offset: [0, 1, 3],
    end: [0, 2, 3],
    size: [4],
    formulaOnly: [false],
  });
});

const article: Block[] = [
  heading('Introduction'),
  p('Quantum error correction protects fragile states.'),
  p('Surface codes tolerate high physical error rates.'),
  p('Decoders must keep pace with the hardware.'),
];

test('two whole paragraphs found once are located as those blocks', () => {
  const needle = lettersOf('Quantum error correction protects fragile states. Surface codes tolerate high physical error rates.');
  assert.deepEqual(locate(projectDocument(article), needle), { from: 1, to: 2, head: 0, tail: 0 });
});

test('a phrase inside a paragraph leaves the letters before and after it outside', () => {
  const needle = lettersOf('tolerate high physical');
  assert.deepEqual(locate(projectDocument(article), needle), {
    from: 2,
    to: 2,
    head: lettersOf('Surface codes').length,
    tail: lettersOf('error rates.').length,
  });
});

test('a phrase found in two blocks is not located', () => {
  const blocks = [...article, p('In short, surface codes tolerate high physical error rates.')];
  assert.equal(locate(projectDocument(blocks), lettersOf('surface codes tolerate high physical error')), null);
});

test('a passage of fewer than twelve letters is not located, even when found once', () => {
  assert.equal(locate(projectDocument(article), lettersOf('fragile sta')), null);
  assert.equal(locate(projectDocument(article), `${lettersOf('fragile sta')}${F}`), null);
});

test('a passage whose ends differ from the document is located by its anchors when its body is alike', () => {
  const original = prose(400, 7);
  const blocks = [heading('Methods'), p(original), p(prose(300, 11))];
  assert.deepEqual(locate(projectDocument(blocks), endsChanged(original)), { from: 1, to: 1, head: 0, tail: 0 });
});

test('a passage whose ends differ from the document and whose body is unlike it is not located', () => {
  const original = prose(605, 7);
  const blocks = [heading('Methods'), p(original), p(prose(300, 11))];
  assert.equal(locate(projectDocument(blocks), endsChanged(changed(original, 25))), null);
});

test('of two places that share the anchors, the clearly more alike one is located', () => {
  const needle = prose(605, 3);
  // About 0.82 and 0.95 alike: each changed letter breaks six of 600 six-letter runs.
  const blocks = [heading('Results'), p(changed(needle, 18)), p(prose(1000, 5)), p(changed(needle, 5))];
  assert.deepEqual(locate(projectDocument(blocks), needle), { from: 3, to: 3, head: 0, tail: 0 });
});

test('of two places that share the anchors and are about as alike, neither is located', () => {
  const needle = prose(605, 3);
  // About 0.85 and 0.90 alike.
  const blocks = [heading('Results'), p(changed(needle, 15)), p(prose(1000, 5)), p(changed(needle, 10))];
  assert.equal(locate(projectDocument(blocks), needle), null);
});

const derivation: Block[] = [
  heading('Model'),
  p('We define the energy of the system as ', math),
  equation,
  p('and the rest of this paragraph follows from it.'),
];

test('two formulas side by side in different blocks count as one mark on both sides', () => {
  const needle = `${lettersOf('energy of the system as')}${F}${lettersOf('and the rest of this')}`;
  assert.deepEqual(locate(projectDocument(derivation), needle), {
    from: 1,
    to: 3,
    head: lettersOf('We define the').length,
    tail: lettersOf('paragraph follows from it.').length,
  });
});

test('a passage that ends on a mark fused across blocks takes the display equation whole', () => {
  const needle = `${lettersOf('We define the energy of the system as')}${F}`;
  assert.deepEqual(locate(projectDocument(derivation), needle), { from: 1, to: 2, head: 0, tail: 0 });
});

test('a passage that starts on a mark closing a paragraph starts at the display equation', () => {
  const needle = `${F}${lettersOf('and the rest of this paragraph')}`;
  assert.deepEqual(locate(projectDocument(derivation), needle), {
    from: 2,
    to: 3,
    head: 0,
    tail: lettersOf('follows from it.').length,
  });
});

test('a passage that ends on a mark closing a paragraph takes every display equation fused into it', () => {
  const blocks: Block[] = [
    heading('Model'),
    p('We define the energy of the system as ', math),
    { t: 'figure', images: [{ src: 'figure.png' }], caption: [text('Caption words')] },
    equation,
    equation,
    p('and the rest of this paragraph follows from it.'),
  ];
  const needle = `${lettersOf('We define the energy of the system as')}${F}`;
  assert.deepEqual(locate(projectDocument(blocks), needle), { from: 1, to: 4, head: 0, tail: 0 });
});

test('a passage that ends on a mark closing a paragraph leaves a paragraph that opens with a formula untouched', () => {
  const opening = p(math, ' is then minimised over all states.');
  const needle = `${lettersOf('We define the energy of the system as')}${F}`;
  assert.deepEqual(
    locate(projectDocument([heading('Model'), p('We define the energy of the system as ', math), opening]), needle),
    { from: 1, to: 1, head: 0, tail: 0 },
  );
  assert.deepEqual(
    locate(projectDocument([heading('Model'), p('We define the energy of the system as ', math), equation, opening]), needle),
    { from: 1, to: 2, head: 0, tail: 0 },
  );
});

// Own letters: 30 before the formulas, the two formulas, 17 after them.
const twoFormulas = [heading('Notation'), p('Alpha beta gamma delta epsilon zeta ', math, ', ', math, ' eta theta iota kappa')];

test('the letters outside a passage count both formulas fused inside its block', () => {
  assert.deepEqual(locate(projectDocument(twoFormulas), lettersOf('Alpha beta gamma delta epsilon zeta')), { from: 1, to: 1, head: 0, tail: 19 });
  assert.deepEqual(locate(projectDocument(twoFormulas), lettersOf('eta theta iota kappa')), { from: 1, to: 1, head: 32, tail: 0 });
});

test('a passage that touches formulas fused inside its block takes them all', () => {
  const projection = projectDocument(twoFormulas);
  assert.deepEqual(locate(projection, `${lettersOf('gamma delta epsilon zeta')}${F}`), {
    from: 1, to: 1, head: lettersOf('Alpha beta').length, tail: lettersOf('eta theta iota kappa').length,
  });
  assert.deepEqual(locate(projection, `${F}${lettersOf('eta theta iota')}`), {
    from: 1, to: 1, head: lettersOf('Alpha beta gamma delta epsilon zeta').length, tail: lettersOf('kappa').length,
  });
  assert.deepEqual(locate(projection, `${lettersOf('delta epsilon zeta')}${F}${lettersOf('eta theta')}`), {
    from: 1, to: 1, head: lettersOf('Alpha beta gamma').length, tail: lettersOf('iota kappa').length,
  });
});

// Two whole paragraphs, the agent's first or last eight letters written as six different ones
// (an accent macro, an unexpanded \ie), or as eight: the anchors step inwards, and the edge holds
// only where the document has as many letters outside the anchor as the passage (R99).
const first = prose(300, 13);
const second = prose(300, 17);
const paragraphs = [heading('Discussion'), p(first), p(second), p(prose(300, 19))];

test('a passage whose first letters differ in length from the document is not located', () => {
  assert.equal(locate(projectDocument(paragraphs), `uvwxyz${first.slice(8)}${second}`), null);
});

test('a passage whose last letters differ in length from the document is not located', () => {
  assert.equal(locate(projectDocument(paragraphs), `${first}${second.slice(0, -8)}uvwxyz`), null);
});

test('a passage whose first or last letters are one more or one fewer than the document has is not located', () => {
  const unlike = (letters: string) => [...letters].map(other).join('');
  const cases = {
    'one fewer at the start': `${unlike(first.slice(0, 7))}${first.slice(8)}${second}`,
    'one more at the start': `${unlike(first.slice(0, 9))}${first.slice(8)}${second}`,
    'one fewer at the end': `${first}${second.slice(0, -8)}${unlike(second.slice(-7))}`,
    'one more at the end': `${first}${second.slice(0, -8)}${unlike(second.slice(-9))}`,
  };
  const located = Object.entries(cases).map(([name, needle]) => [name, locate(projectDocument(paragraphs), needle)]);
  assert.deepEqual(located, Object.keys(cases).map(name => [name, null]));
});

test('a passage whose first or last letters differ but not in number starts and ends with its blocks', () => {
  const firstChanged = [...first].map((letter, index) => (index < 8 ? other(letter) : letter)).join('');
  const secondChanged = [...second].map((letter, index) => (index >= second.length - 8 ? other(letter) : letter)).join('');
  assert.deepEqual(locate(projectDocument(paragraphs), `${firstChanged}${second}`), { from: 1, to: 2, head: 0, tail: 0 });
  assert.deepEqual(locate(projectDocument(paragraphs), `${first}${secondChanged}`), { from: 1, to: 2, head: 0, tail: 0 });
});

test('a passage that starts inside a paragraph with letters unlike the document is not located', () => {
  const long = prose(900, 23);
  const needle = `uvwxyz${long.slice(408)}`;
  assert.equal(locate(projectDocument([heading('Discussion'), p(long)]), needle), null);
});

// A paragraph that ends in an inline formula fused with the display equation after it, and the
// mirror: a paragraph that opens with an inline formula fused with the equation before it.
const closing = prose(300, 31);
const opening = prose(300, 37);
const closingFormula = [heading('Model'), p(closing, math), equation, p(prose(300, 41))];
const openingFormula = [heading('Model'), p(prose(300, 43)), equation, p(math, opening)];

/** `letters` with the letters at positions `from` up to `to` changed. */
const changedAt = (letters: string, from: number, to: number) => [...letters].map((letter, index) => (index >= from && index < to ? other(letter) : letter)).join('');

test('a passage whose last letters differ and lack the formula ending its paragraph is not located', () => {
  const needle = `${`${closing}${F}`.slice(0, -8)}xyz`;
  assert.equal(locate(projectDocument(closingFormula), needle), null);
});

test('a passage whose last letters differ but keep the formula ending its paragraph ends with the display equation fused into it', () => {
  const needle = `${changedAt(closing, closing.length - 3, closing.length)}${F}`;
  assert.deepEqual(locate(projectDocument(closingFormula), needle), { from: 1, to: 2, head: 0, tail: 0 });
});

test('a passage whose first letters differ and lack the formula opening its paragraph is not located', () => {
  const needle = `xyz${`${F}${opening}`.slice(8)}`;
  assert.equal(locate(projectDocument(openingFormula), needle), null);
});

test('a passage whose first letters differ but keep the formula opening its paragraph starts with the display equation fused into it', () => {
  const needle = `${F}${changedAt(opening, 0, 3)}`;
  assert.deepEqual(locate(projectDocument(openingFormula), needle), { from: 2, to: 3, head: 0, tail: 0 });
});

test('a passage found by its exact ends with a body slightly unlike keeps the letters outside it', () => {
  const body = prose(400, 29);
  const blocks = [heading('Discussion'), p(`Before the passage ${body} after it.`)];
  assert.deepEqual(locate(projectDocument(blocks), changed(body, 3)), {
    from: 1,
    to: 1,
    head: lettersOf('Before the passage').length,
    tail: lettersOf('after it.').length,
  });
});

test('exact matching refuses a passage that differs even slightly from the projection', () => {
  const original = prose(400, 7);
  const projection = projectDocument([heading('Methods'), p(original), p(prose(300, 11))]);
  assert.deepEqual(locate(projection, original, { exact: true }), { from: 1, to: 1, head: 0, tail: 0 });
  assert.deepEqual(locate(projection, changed(original, 2)), { from: 1, to: 1, head: 0, tail: 0 });
  assert.equal(locate(projection, changed(original, 2), { exact: true }), null);
  assert.equal(locate(projection, endsChanged(original), { exact: true }), null);
});
