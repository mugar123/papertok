import assert from 'node:assert/strict';
import test from 'node:test';
import { foldable } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { latex } from './latex-language.ts';

const SOURCE = [
  '\\documentclass{article}', // 1
  '\\usepackage{amsmath}', // 2
  '', // 3
  '\\begin{document}', // 4
  '\\section{Intro}', // 5
  'Text with \\textbf{bold}.', // 6
  '\\begin{equation}', // 7
  '  x = y', // 8
  '\\end{equation}', // 9
  '', // 10
  '\\subsection{Detail}', // 11
  'More text.', // 12
  '\\section{Code}', // 13
  '\\newcommand{\\pair}{%', // 14
  '  (a, b)}', // 15
  '% first comment', // 16
  '% second comment', // 17
  '\\begin{verbatim}', // 18
  'int main() {', // 19
  '  return 0;', // 20
  '}', // 21
  '\\end{verbatim}', // 22
  '\\end{document}', // 23
].join('\n');

function folds(doc: string) {
  const state = EditorState.create({ doc, extensions: [latex()] });
  const line = (number: number) => state.doc.line(number);
  const foldAt = (number: number) => foldable(state, line(number).from, line(number).to);
  return { state, line, foldAt };
}

test('folds the preamble, environments, sections, multi-line groups and comment runs', () => {
  const { line, foldAt } = folds(SOURCE);
  const expected = new Map<number, { from: number; to: number } | null>([
    // The preamble stops at the last non-blank line before \begin{document}.
    [1, { from: line(1).to, to: line(2).to }],
    [2, null],
    [3, null],
    [4, { from: line(4).to, to: line(23).from }],
    // A section runs past deeper headings to the line before the next one at its level.
    [5, { from: line(5).to, to: line(12).to }],
    [6, null],
    [7, { from: line(7).to, to: line(9).from }],
    [8, null],
    [11, { from: line(11).to, to: line(12).to }],
    [13, { from: line(13).to, to: line(22).to }],
    // The brace left open after `\pair}` closes on the next line; the comment does not count.
    [14, { from: line(14).from + '\\newcommand{\\pair}{'.length, to: line(15).from + '  (a, b)'.length }],
    [16, { from: line(16).to, to: line(17).to }],
    [17, null],
    [18, { from: line(18).to, to: line(22).from }],
    [20, null],
    [21, null],
    [23, null],
  ]);
  for (const [number, range] of expected) assert.deepEqual(foldAt(number), range, `line ${number}`);
});

test('braces inside a verbatim body neither open nor close a group', () => {
  const { foldAt } = folds(SOURCE);
  assert.equal(foldAt(19), null, 'the brace of a listed program is text');

  const spanning = folds(['\\foo{', '\\begin{verbatim}', '}', '\\end{verbatim}', '}'].join('\n'));
  assert.deepEqual(spanning.foldAt(1), { from: spanning.line(1).to, to: spanning.line(5).from });
});

test('inline verbatim that mentions a verbatim environment does not hide brace groups', () => {
  const caption = folds(['\\caption{Use', 'the \\verb|\\begin{verbatim}| environment', 'here}'].join('\n'));
  assert.deepEqual(caption.foldAt(1), { from: '\\caption{'.length, to: caption.line(3).from + 'here'.length });

  const below = folds(['Use \\lstinline{\\begin{verbatim}} or \\verb|\\begin{verbatim}| for code.', '\\foo{', 'x', '}'].join('\n'));
  assert.deepEqual(below.foldAt(2), { from: below.line(2).to, to: below.line(4).from });
});

test('a second request on the same document gets the same range, and an edit gets a new one', () => {
  const { state, line, foldAt } = folds(SOURCE);
  const range = { from: line(5).to, to: line(12).to };
  assert.deepEqual(foldAt(5), range);
  assert.deepEqual(foldAt(5), range);

  const edited = state.update({ changes: { from: line(12).to, insert: '\nEven more text.' } }).state;
  assert.deepEqual(foldable(edited, line(5).from, line(5).to), { from: line(5).to, to: line(12).to + '\nEven more text.'.length });
});
