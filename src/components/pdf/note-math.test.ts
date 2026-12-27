import assert from 'node:assert/strict';
import test from 'node:test';
import katex from 'katex';
import { formulaError, insertFormula, mathKey, toggleMath, type NoteEdit } from './note-math.ts';

/** The note with `edit` in it, its selection between `[` and `]`, or its caret at `|`. */
function edited(value: string, { from, to, text, start, end }: NoteEdit) {
  const after = value.slice(0, from) + text + value.slice(to);
  return start === end
    ? `${after.slice(0, start)}|${after.slice(start)}`
    : `${after.slice(0, start)}[${after.slice(start, end)}]${after.slice(end)}`;
}

/** What the field holds after `keys` are typed at the `|` of `note`: a key the math leaves alone writes itself. */
function typed(note: string, ...keys: string[]) {
  return keys.reduce((text, key) => {
    const at = text.indexOf('|');
    const value = text.replace('|', '');
    const erased = key === 'Backspace';
    const caret = erased ? at - 1 : at + 1;
    const own = { from: erased ? caret : at, to: at, text: erased ? '' : key, start: caret, end: caret };
    return edited(value, mathKey(key, value, at, at) ?? own);
  }, note);
}

test('a formula closes itself as it is typed, and typing its end steps out of it', () => {
  assert.equal(typed('As |', '$'), 'As $|$');
  assert.equal(typed('As |', '$', 'x', '$', ' '), 'As $x$ |');
  assert.equal(typed('|', '$', '$'), '$$|$$');
  assert.equal(typed('|', '$', '$', 'x', '$', '$'), '$$x$$|');
  assert.equal(typed('$\\frac|$', '{', '1', '}', '{', '2', '}'), '$\\frac{1}{2}|$');
  assert.equal(typed('$x^|$', '{', 'Backspace'), '$x^|$');
  assert.equal(typed('As |', '$', 'Backspace'), 'As |');
});

test('a price is not the start of a formula', () => {
  assert.equal(typed('It costs $5 and |', '$', 'x', '$'), 'It costs $5 and $x$|');
  assert.equal(edited('It costs $5 and ', toggleMath('It costs $5 and ', 16, 16)), 'It costs $5 and $|$');
  assert.equal(edited('It costs $5 as ', insertFormula('It costs $5 as ', 15, 15, { tex: 'r^{2}', display: false })), 'It costs $5 as $r^{2}$|');
});

test('a formula left open is still written as one, and Math closes it', () => {
  assert.equal(typed('As $\\frac|', '{', '1', '}', '$'), 'As $\\frac{1}$|');
  assert.equal(edited('As $x falls', toggleMath('As $x falls', 5, 5)), 'As $x$| falls');
  assert.equal(edited('$$x', toggleMath('$$x', 3, 3)), '$$x$$|');
  // A brace left open hides the end of its formula, not the text after it.
  assert.equal(typed('$x^{2$ and |', '$'), '$x^{2$ and $|$');
  assert.equal(edited('$x^{2$ and', toggleMath('$x^{2$ and', 5, 5)), '$x^{2$| and');
});

test('outside a formula the same keys are text', () => {
  assert.equal(typed('A set |', '{', '}'), 'A set {}|');
  assert.equal(typed('It costs 5|', '$'), 'It costs 5$|');
  assert.equal(typed('|5 a month', '$'), '$|5 a month');
  assert.equal(typed('A price of \\|', '$', '5'), 'A price of \\$5|');
  assert.equal(typed('Done: $x$.|', '{'), 'Done: $x$.{|');
});

test('selected words are wrapped, and stay selected', () => {
  const note = 'rate r^2 falls';
  assert.equal(edited(note, mathKey('$', note, 5, 8)!), 'rate $[r^2]$ falls');
  assert.equal(edited(note, toggleMath(note, 5, 8)), 'rate $[r^2]$ falls');
});

test('Math opens a formula clear of the word before it, and inside one steps out', () => {
  assert.equal(edited('', toggleMath('', 0, 0)), '$|$');
  assert.equal(edited('so', toggleMath('so', 2, 2)), 'so $|$');
  assert.equal(edited('so $x$ holds', toggleMath('so $x$ holds', 5, 5)), 'so $x$| holds');
  assert.equal(edited('$$x$$', toggleMath('$$x$$', 3, 3)), '$$x$$|');
});

test('a formula of the passage goes in with its signs, or as TeX inside one', () => {
  const rate = { tex: 'r^{2}', display: false };
  assert.equal(edited('Falls as', insertFormula('Falls as', 8, 8, rate)), 'Falls as $r^{2}$|');
  assert.equal(edited('$2$', insertFormula('$2$', 2, 2, rate)), '$2r^{2}|$');
  assert.equal(edited('', insertFormula('', 0, 0, { ...rate, display: true })), '$$r^{2}$$|');
});

test('a formula that cannot be shown says why in plain words', () => {
  const why = (tex: string) => formulaError(katex, `Before $x$ and $${tex}$ after.`);
  assert.equal(why('\\frac{1}{2}'), null);
  assert.equal(why('x^{2'), '} is missing.');
  assert.equal(why('\\left( x'), '\\right is missing.');
  assert.equal(why('\\frac{1}'), 'a command is missing its argument or a closing }.');
  assert.equal(why('x}'), '} is out of place.');
  assert.equal(why('x_'), '_ needs something after it.');
  assert.equal(why('\\sqrt'), '\\sqrt needs something after it.');
  assert.equal(why('\\foo x'), '\\foo is not a known command.');
  assert.equal(why('x_1_2'), 'Double subscript');
  assert.equal(formulaError(katex, 'As $$x^{2$$ falls'), '} is missing.');
  assert.equal(formulaError(katex, 'As \\(x^{2\\) falls'), '} is missing.');
  assert.equal(formulaError(katex, 'It costs $5 and $x^{2$ falls'), '} is missing.');
});

test('a note without a broken formula has nothing to say', () => {
  for (const note of ['', 'Plain words.', '$', '$$', 'It costs $5 and $6.', 'The set {a, b} costs $5.', 'Costs $5 {was $6}', '$$$$', 'A $x$ {b} $y^{2}$', '$a \\text{ if $x$}$', '\\$5 {left open'])
    assert.equal(formulaError(katex, note), null, note);
});
