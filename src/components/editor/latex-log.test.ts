import assert from 'node:assert/strict';
import test from 'node:test';
import { latexLogErrors } from './latex-log.ts';

test('a classic TeX error takes its line from the l. marker that follows it', () => {
  const log = [
    'This is pdfTeX, Version 3.141592653',
    '! Undefined control sequence.',
    'l.14 \\foo',
    '          {bar}',
    '! Missing $ inserted.',
    '<inserted text>',
    '                $',
    'l.20 x^2',
  ].join('\n');
  assert.deepEqual(latexLogErrors(log), [
    { message: 'Undefined control sequence.', line: 14 },
    { message: 'Missing $ inserted.', line: 20 },
  ]);
});

test('a file-line-error log names the file and keeps each error once', () => {
  const log = [
    './sections/intro.tex:12: Undefined control sequence.',
    '! Undefined control sequence.',
    'l.12 \\foo',
  ].join('\n');
  assert.deepEqual(latexLogErrors(log), [{ message: 'Undefined control sequence.', path: 'sections/intro.tex', line: 12 }]);
});

test('an error with no line marker keeps its message without a line', () => {
  assert.deepEqual(latexLogErrors('! Emergency stop.\n*** (job aborted, no legal \\end found)'), [{ message: 'Emergency stop.' }]);
  assert.deepEqual(latexLogErrors('Output written on main.pdf (3 pages).'), []);
});
