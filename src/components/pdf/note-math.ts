/**
 * Writing math in a note, where `$…$` and `$$…$$` are formulas (utils/latex.ts).
 * Each edit replaces `from..to` of the note with `text` and then selects `start..end`.
 */

import type katexModule from 'katex';
import { katexSource, LATEX_DELIMITERS, splitLatexText } from '../../utils/latex.ts';
import type { PassageFormula } from './passage-clipboard.ts';

export type NoteEdit = { from: number; to: number; text: string; start: number; end: number };

/**
 * The formula the caret is in, as the note will be read: where it ends, whether it is an empty
 * `$|$`, and the sign it still needs when it was left open. A price is text.
 */
function formulaAround(value: string, at: number, from = 0): { end: number; empty?: boolean; missing?: string } | null {
  let start = from;
  for (const chunk of splitLatexText(value.slice(from), 'note')) {
    const end = start + (chunk.type === 'text' ? chunk.value : chunk.raw).length;
    const opener = chunk.type === 'text' && (chunk.value === '$' || chunk.value === '$$') && chunk.value;
    if (start < at && at < end) return opener ? { end, empty: true } : chunk.type === 'text' ? null : { end };
    if (opener && at >= end && /^[\p{L}\\({[|]/u.test(value.slice(end))) {
      let close = value.indexOf(opener, end);
      while (value[close - 1] === '\\') close = value.indexOf(opener, close + 1);
      if (close < 0) return { end: value.length, missing: opener };
      const closed = close + opener.length;
      return at < closed ? { end: closed } : formulaAround(value, at, closed);
    }
    start = end;
  }
  return null;
}

const wrap = (value: string, start: number, end: number, open: string, close: string, lead = ''): NoteEdit => ({
  from: start,
  to: end,
  text: lead + open + value.slice(start, end) + close,
  start: start + lead.length + open.length,
  end: end + lead.length + open.length,
});

const caret = (at: number): NoteEdit => ({ from: at, to: at, text: '', start: at, end: at });

/** What a key writes instead of its own character, or null for the field to handle it. */
export function mathKey(key: string, value: string, start: number, end: number): NoteEdit | null {
  const before = value.slice(0, start);
  const prev = before.at(-1) ?? '';
  const next = value[end] ?? '';
  const selected = start !== end;
  const formula = formulaAround(value, start);
  if (key === '$') {
    if (prev === '\\') return null;
    if (selected) return wrap(value, start, end, '$', '$');
    // A second `$` inside an empty `$|$` asks for a displayed formula.
    if (formula?.empty) return { from: start, to: start, text: '$$', start: start + 1, end: start + 1 };
    // Type over a closing `$`, or either sign of a closing `$$`.
    if (formula && next === '$') return caret(start + 1);
    // Pair it where math would start: not against a word, a price or another formula.
    if (formula || /[\p{L}\p{N}$]/u.test(prev) || /[\p{L}\p{N}\\]/u.test(next)) return null;
    return wrap(value, start, end, '$', '$');
  }
  if (!formula) return null;
  if (key === '{') return wrap(value, start, end, '{', '}');
  if (key === '}' && next === '}' && !selected) return caret(start + 1);
  if (key === 'Backspace' && !selected && ((prev === '$' && next === '$') || (prev === '{' && next === '}'))) {
    return { from: start - 1, to: start + 1, text: '', start: start - 1, end: start - 1 };
  }
  return null;
}

/** The Math button: the selection becomes a formula, or an empty one opens. Inside one, it steps out, closing one left open. */
export function toggleMath(value: string, start: number, end: number): NoteEdit {
  const formula = formulaAround(value, start);
  if (formula?.missing) return { from: end, to: end, text: formula.missing, start: end + formula.missing.length, end: end + formula.missing.length };
  if (formula) return caret(formula.end);
  const before = value.slice(0, start);
  return wrap(value, start, end, '$', '$', before && !/\s$/.test(before) ? ' ' : '');
}

/** A formula of the passage, written at the caret; inside one already, only its TeX. */
export function insertFormula(value: string, start: number, end: number, { tex, display }: PassageFormula): NoteEdit {
  const before = value.slice(0, start);
  const mark = formulaAround(value, start) ? '' : display ? '$$' : '$';
  const text = (mark && before && !/\s$/.test(before) ? ' ' : '') + mark + tex + mark;
  return { from: start, to: end, text, start: start + text.length, end: start + text.length };
}

/** What KaTeX says most of a formula half written, without the parser's words. The rest is said as it says it. */
const REASONS: readonly (readonly [RegExp, string])[] = [
  [/^Expected '(.+)', got 'EOF'$/, '$1 is missing.'],
  [/^Unexpected end of input in a macro argument, expected '(.+)'$/, 'a command is missing its argument or a closing $1.'],
  [/^Expected 'EOF', got '(.+)'$/, '$1 is out of place.'],
  [/^Expected group (?:after|as argument to) '(.+)'$/, '$1 needs something after it.'],
  [/^Undefined control sequence: (.+)$/, '$1 is not a known command.'],
];

/**
 * Whether a brace left open hides the `closer` of the formula `rest` begins (`findDelimiterEnd`,
 * utils/latex.ts): the note then shows that formula as text.
 */
function braceLeftOpen(rest: string, closer: string) {
  let depth = 0;
  let hidden = false;
  for (let index = 0; index < rest.length; index++) {
    if (depth > 0 && rest.startsWith(closer, index)) hidden = true;
    if (rest[index] === '\\') index++;
    else if (rest[index] === '{') depth++;
    else if (rest[index] === '}') depth--;
  }
  return hidden && depth > 0;
}

/** Why the note's first broken formula does not render, or null. The options a note renders with (scientific-text.ts). */
export function formulaError(katex: typeof katexModule, note: string) {
  let at = 0;
  for (const chunk of splitLatexText(note, 'note')) {
    at += (chunk.type === 'text' ? chunk.value : chunk.raw).length;
    if (chunk.type === 'text') {
      const opener = LATEX_DELIMITERS.find(({ left }) => left === chunk.value);
      if (opener && braceLeftOpen(note.slice(at), opener.right)) return '} is missing.';
      continue;
    }
    if (!chunk.value) continue;
    try {
      katex.renderToString(katexSource(chunk), { displayMode: chunk.display, throwOnError: true, strict: 'ignore', trust: false, maxSize: 20 });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const reason = message.replace(/^KaTeX parse error: /, '').replace(/ at (?:position \d+|end of input)[\s\S]*$/, '');
      const known = REASONS.find(([pattern]) => pattern.test(reason));
      return (known ? reason.replace(...known) : reason) || 'it could not be read.';
    }
  }
  return null;
}
