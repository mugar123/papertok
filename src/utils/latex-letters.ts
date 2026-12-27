import { FORMULA, lettersOf, marksOf } from '../components/pdf/agent-passage.ts';
import { DISPLAY_MATH_ENVS, LIST_ENVS, TEXT_SYMBOLS, findEscapedMathClose, findInlineDollarClose, rowHasNoNumber, splitTopLevelRows, stripDisplayMathNoise } from './latex-passage-scan.ts';

// A passage of a paper's LaTeX source (an agent's edit) read as the letters a reader of the
// published paper sees, so it can be found in that paper's text by letters alone: each formula
// one mark, citations and cross-references left out, floats and footnotes dropped. The source
// comes from an agent, so every scan here is linear and nothing recurses without a bound.

const CITATIONS = new Set([
  'cite', 'citep', 'citet', 'citealp', 'citealt', 'onlinecite', 'textcite', 'parencite', 'footcite',
  'autocite', 'supercite', 'smartcite', 'Cite', 'Citep', 'Citet', 'citeauthor', 'citeyear', 'citeyearpar', 'fullcite',
]);
const REFERENCES = new Set(['ref', 'eqref', 'cref', 'Cref', 'autoref', 'hyperlink']);
/** Commands whose argument is not text of the passage. */
const DROPPED_ARGUMENT = new Set(['label', 'footnote', 'caption', 'includegraphics', 'vspace', 'hspace']);
/** Dropped-argument commands whose content the PDF prints (captions, footnotes, graphics). */
const PRINTED_DROPPED_ARGUMENTS = new Set(['footnote', 'caption', 'includegraphics']);
/** Standard LaTeX symbol accents (`\"`, `\'`, …) → their Unicode combining mark. */
const SYMBOL_ACCENTS = new Map<string, string>([
  ['"', '\u0308'], ['\'', '\u0301'], ['`', '\u0300'], ['^', '\u0302'], ['~', '\u0303'], ['=', '\u0304'], ['.', '\u0307'],
]);
/** Standard LaTeX letter-named text accents (`\u`, `\v`, …) → their Unicode combining mark. */
const LETTER_ACCENTS = new Map<string, string>([
  ['u', '\u0306'], ['v', '\u030C'], ['H', '\u030B'], ['c', '\u0327'], ['k', '\u0328'], ['r', '\u030A'],
]);
/** Special LaTeX text letter commands → the letter the published paper shows. */
const SPECIAL_LETTERS = new Map<string, string>([
  ['ss', 'ß'], ['o', 'ø'], ['O', 'Ø'], ['ae', 'æ'], ['AE', 'Æ'], ['oe', 'œ'], ['OE', 'Œ'],
  ['aa', 'å'], ['AA', 'Å'], ['l', 'ł'], ['L', 'Ł'], ['i', 'ı'], ['j', 'ȷ'],
]);
const DOTLESS = /^\\([ij])(?:\s*\{\s*\})?$/;
const SECOND_ARGUMENT = new Set(['href']);
const COLOR_COMMANDS = new Set(['color', 'textcolor', 'colorbox', 'fcolorbox', 'pagecolor']);
const FORMULA_ENVIRONMENTS = new Set(['equation', 'align', 'gather', 'multline', 'eqnarray', 'displaymath', 'flalign', 'subequations']);
const DROPPED_ENVIRONMENTS = new Set(['figure', 'table', 'tikzpicture', 'tabular', 'tabularx', 'longtable', 'algorithm', 'algorithmic', 'lstlisting', 'verbatim', 'thebibliography', 'wrapfigure']);
/** A citation's note inside another citation's note is already more than a passage holds. */
const MAX_NOTE_DEPTH = 4;
const COMMAND_NAME = /[A-Za-z@]+\*?/y;

interface Source {
  tex: string;
  /** Per `{` or `[`: the index after its matching close, or 0 when it has none. */
  closes: Int32Array;
}

/** The source without comments, with each group's close found once, in one pass. */
function prepare(source: string): Source {
  let tex = '';
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at];
    if (char === '\\') { tex += source.slice(at, at + 2); at += 1; }
    else if (char === '%') { while (at + 1 < source.length && source[at + 1] !== '\n') at += 1; }
    // A formula mark typed into the source is no formula.
    else tex += char === FORMULA ? ' ' : char;
  }
  const closes = new Int32Array(tex.length);
  const open: Record<string, number[]> = { '}': [], ']': [] };
  for (let at = 0; at < tex.length; at += 1) {
    const char = tex[at];
    if (char === '\\') at += 1;
    else if (char === '{') open['}'].push(at);
    else if (char === '[') open[']'].push(at);
    else if (char === '}' || char === ']') {
      const start = open[char].pop();
      if (start !== undefined) closes[start] = at + 1;
    }
  }
  return { tex, closes };
}

const skipBlanks = (tex: string, at: number, lines = false) => {
  while (tex[at] === ' ' || tex[at] === '\t' || (lines && tex[at] === '\n')) at += 1;
  return at;
};

/** The index after the group opening at `at` with `bracket`, if it opens one closed before `to`. */
const groupEnd = ({ tex, closes }: Source, at: number, bracket: '{' | '[', to = tex.length) =>
  (tex[at] === bracket && closes[at] > 0 && closes[at] <= to ? closes[at] : 0);

/** The index after a command's optional arguments, each passed to `note` as its inner range. */
function skipOptional(source: Source, at: number, to: number, note?: (start: number, end: number) => void) {
  for (let end = groupEnd(source, at, '[', to); end; end = groupEnd(source, at, '[', to)) {
    note?.(at + 1, end - 1);
    at = skipBlanks(source.tex, end);
  }
  return at;
}

const NUMBERED_MATH = new Set(['equation', 'align', 'gather', 'multline', 'flalign', 'alignat', 'eqnarray', 'subequations']);
/** Whether an environment of that name is a displayed formula. */
const formulaEnvironment = (environment: string) => {
  const kind = environment.replace(/\*$/, '');
  return kind !== 'subequations' && (NUMBERED_MATH.has(kind) || FORMULA_ENVIRONMENTS.has(kind) || DISPLAY_MATH_ENVS.has(environment));
};

/** Commands whose first argument is written out literally, as a URL or a path: a `$` there opens no formula. */
const LITERAL_ARGUMENT = new Set(['url', 'href', 'path']);

/**
 * The commands of the source, in order, each with the index after its name; `written` keeps its
 * star, `math` tells whether it stands inside a formula (set off by `$`, `$$`, `\(` or `\[`, or
 * a displayed formula's environment). The literal argument of `\url`, `\href` and `\path`, and
 * `\verb` with its delimiters, are passed over. Returns whether the source leaves a formula or a
 * literal argument open, or closes a formula it never opened.
 */
function* commands({ tex, closes }: Source) {
  let dollars = '';
  let delimited = false;
  /** How many displayed formulas, written as environments, are open. */
  let formulas = 0;
  let unbalanced = false;
  /** Index after the printed first argument of `\texorpdfstring` → index after its discarded second argument. */
  const skipSecondArg = new Map<number, number>();
  for (let at = 0; at < tex.length; at += 1) {
    while (skipSecondArg.has(at)) {
      const target = skipSecondArg.get(at)!;
      skipSecondArg.delete(at);
      at = target;
    }
    if (at >= tex.length) break;
    if (tex[at] === '$') {
      // An inline formula ends at its next `$`, so `$x$$y$` is two of them; outside a formula `$$`
      // opens display math, which only `$$` closes.
      if (dollars === '$') dollars = '';
      else if (tex[at + 1] === '$') { dollars = dollars === '' ? '$$' : ''; at += 1; }
      else if (dollars === '') dollars = '$';
      else unbalanced = true;
      continue;
    }
    if (tex[at] !== '\\') continue;
    COMMAND_NAME.lastIndex = at + 1;
    const written = COMMAND_NAME.exec(tex)?.[0];
    if (!written) {
      const open = tex[at + 1] === '(' || tex[at + 1] === '[';
      if (open || tex[at + 1] === ')' || tex[at + 1] === ']') {
        if (delimited === open) unbalanced = true;
        delimited = open;
      }
      at += 1;
      continue;
    }
    const name = written.replace(/\*$/, '');
    const end = at + 1 + written.length;
    const formula = (name === 'begin' || name === 'end') && formulaEnvironment(/^\s*\{([^{}]*)\}/.exec(tex.slice(end, end + 64))?.[1] ?? '');
    if (formula && name === 'end') {
      if (formulas === 0) unbalanced = true;
      formulas = Math.max(0, formulas - 1);
    }
    yield { name, written, end, math: dollars !== '' || delimited || formulas > 0 };
    if (formula && name === 'begin') formulas += 1;
    at += written.length;
    if (name === 'verb') {
      // `\verb` sets off its argument with the next character, closed by the same one on that line.
      const open = skipBlanks(tex, end);
      const close = tex.indexOf(tex[open] ?? '', open + 1);
      if (open >= tex.length || close < 0 || tex.slice(open, close).includes('\n')) unbalanced = true;
      else at = close;
    } else if (LITERAL_ARGUMENT.has(name)) {
      const open = skipBlanks(tex, end);
      if (tex[open] === '{' && closes[open] === 0) unbalanced = true;
      else if (tex[open] === '{') at = closes[open] - 1;
    } else if (written === 'texorpdfstring' && !dollars && !delimited && formulas === 0) {
      const firstOpen = skipBlanks(tex, end, true);
      const firstClose = tex[firstOpen] === '{' ? closes[firstOpen] : 0;
      const secondOpen = firstClose ? skipBlanks(tex, firstClose, true) : 0;
      const secondClose = secondOpen && tex[secondOpen] === '{' ? closes[secondOpen] : 0;
      if (secondClose) skipSecondArg.set(firstClose, secondClose);
      else if (tex[firstOpen] === '{') unbalanced = true;
    }
  }
  return unbalanced || dollars !== '' || delimited || formulas > 0;
}

/**
 * Where the displayed formula opening at `at` (`\[…\]`, `$$…$$` or a displayed formula's
 * environment, past any of the same name inside it) ends, after its close: 0 when none opens
 * there, -1 when it is not closed. The caller reads `\\` as one token, so `\\[` is never an opening.
 */
function displayEnd(tex: string, at: number): number {
  if (tex.startsWith('\\[', at) || tex.startsWith('$$', at)) {
    const close = tex[at] === '$' ? '$$' : '\\]';
    const end = tex.indexOf(close, at + 2);
    return end < 0 ? -1 : end + 2;
  }
  const environment = /^\\begin\s*\{([^{}]*)\}/.exec(tex.slice(at, at + 64));
  if (!environment || !formulaEnvironment(environment[1])) return 0;
  const pattern = new RegExp(String.raw`\\(begin|end)\s*\{${environment[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\}`, 'g');
  pattern.lastIndex = at;
  let depth = 0;
  for (let match = pattern.exec(tex); match; match = pattern.exec(tex)) {
    depth += match[1] === 'begin' ? 1 : -1;
    if (depth === 0) return match.index + match[0].length;
  }
  return -1;
}

const SEPARATOR_QUIET = new Set([
  'par', 'noindent', 'smallskip', 'medskip', 'bigskip', 'appendix',
  'clearpage', 'newpage', 'pagebreak', 'nopagebreak', 'allowbreak', 'FloatBarrier',
]);
const SEPARATOR_ARG_QUIET = new Set(['label', 'vspace', 'hspace', 'input', 'include', 'subfile']);

/**
 * If `source` consists solely of whitespace, comments, quiet structural commands and closed
 * display formulas (none redefined in `defined`), returns how many display formulas it holds;
 * otherwise null.
 */
export function separatorEquations(source: string, defined: ReadonlySet<string>): number | null {
  const prepared = prepare(source);
  const { tex } = prepared;
  let equations = 0;
  let at = 0;
  while (at < tex.length) {
    if (/\s/.test(tex[at])) { at += 1; continue; }
    if (tex.startsWith('\\\\', at)) return null;
    if (tex.startsWith('\\[', at) || tex.startsWith('$$', at) || tex.startsWith('\\begin', at)) {
      if (tex.startsWith('\\begin', at) && (defined.has('begin') || defined.has('end'))) return null;
      const display = displayEnd(tex, at);
      if (display < 0) return null;
      if (display > 0) {
        equations += 1;
        at = display;
        continue;
      }
    }
    if (tex[at] !== '\\') return null;
    COMMAND_NAME.lastIndex = at + 1;
    const written = COMMAND_NAME.exec(tex)?.[0];
    if (!written) return null;
    const name = written.replace(/\*$/, '');
    if (defined.has(name)) return null;
    const end = at + 1 + written.length;
    if (SEPARATOR_QUIET.has(name)) {
      if ((name === 'pagebreak' || name === 'nopagebreak') && written === name) {
        const opt = skipBlanks(tex, end);
        const close = groupEnd(prepared, opt, '[');
        at = close || end;
      } else {
        if (written !== name && name !== 'appendix') return null;
        at = end;
      }
      continue;
    }
    if (SEPARATOR_ARG_QUIET.has(name)) {
      if (written !== name && name !== 'vspace' && name !== 'hspace') return null;
      const open = skipBlanks(tex, end, true);
      const close = groupEnd(prepared, open, '{');
      if (!close) return null;
      if ((name === 'input' || name === 'include' || name === 'subfile') && /[\\{}]/.test(tex.slice(open + 1, close - 1))) return null;
      at = close;
      continue;
    }
    return null;
  }
  return equations;
}

/**
 * How many displayed formulas (`\[…\]`, `$$…$$` or a displayed formula's environment) a passage
 * starts with, and how many it ends with, blanks and labels between them aside. A formula left
 * open counts as other text.
 */
export function edgeDisplayFormulas(source: string): { before: number; after: number } {
  const prepared = prepare(source);
  const { tex } = prepared;
  /** Per piece of the passage in order: whether it is a displayed formula. */
  const pieces: boolean[] = [];
  let at = 0;
  const skipTo = (close: string, from: number) => {
    const found = tex.indexOf(close, from);
    return found < 0 ? tex.length : found + close.length;
  };
  while (at < tex.length) {
    if (/\s/.test(tex[at])) { at += 1; continue; }
    const rest = tex.slice(at, at + 64);
    const display = displayEnd(tex, at);
    if (tex.startsWith('\\\\', at)) {
      pieces.push(false);
      at += 2;
    } else if (display !== 0) {
      pieces.push(display > 0);
      at = display > 0 ? display : tex.length;
    } else if (tex[at] === '$') {
      pieces.push(false);
      at = skipTo('$', at + 1);
    } else if (tex.startsWith('\\(', at)) {
      pieces.push(false);
      at = skipTo('\\)', at + 2);
    } else if (/^\\label(?![A-Za-z@])/.test(rest) && groupEnd(prepared, skipBlanks(tex, at + 6), '{')) {
      at = groupEnd(prepared, skipBlanks(tex, at + 6), '{');
    } else {
      pieces.push(false);
      at += tex[at] === '\\' ? 2 : 1;
    }
  }
  const before = pieces.findIndex(piece => !piece);
  const after = pieces.findLastIndex(piece => !piece);
  return before < 0 ? { before: pieces.length, after: pieces.length } : { before, after: pieces.length - 1 - after };
}

/** Whether the passage leaves a formula open, or closes one it never opened: what it holds inside formulas would be a guess. */
export function unbalancedFormulas(source: string): boolean {
  const walk = commands(prepare(source));
  let step = walk.next();
  while (!step.done) step = walk.next();
  return step.value;
}

/** Each command in `names`, in order, with the comma-separated items of its required argument. */
function argumentGroups(text: string, names: Set<string>) {
  const source = prepare(text);
  const groups: { command: string; items: string[] }[] = [];
  for (const { name, end } of commands(source)) {
    if (!names.has(name)) continue;
    const start = skipOptional(source, skipBlanks(source.tex, end), source.tex.length);
    const close = groupEnd(source, start, '{');
    if (close) groups.push({ command: name, items: source.tex.slice(start + 1, close - 1).split(',').map(item => item.trim()).filter(Boolean) });
  }
  return groups;
}

/** A split title command must be outside any enclosing argument, including a macro body. */
export function topLevelTitle(prefix: string) {
  const { tex, closes } = prepare(prefix);
  for (let at = 0; at < tex.length; at++) {
    if (tex[at] === '\\') at++;
    else if (tex[at] === '{' && !closes[at]) return false;
  }
  return true;
}

/** Separate notes have no mark in the passage that could identify their printed content. */
export function separateNotes(text: string, title: boolean) {
  const source = prepare(text);
  const notes: string[] = [];
  for (const { name, written, end } of commands(source)) {
    if (name !== 'footnotetext' && name !== 'thanks' && !(title && name === 'footnote')) continue;
    const start = skipOptional(source, skipBlanks(source.tex, end, true), source.tex.length);
    const close = groupEnd(source, start, '{');
    if (!close) return null;
    notes.push(source.tex.slice(end - written.length, close));
  }
  return notes;
}

/** The keys of the passage's citations, in the order it cites them; a footnote's come where its mark is. */
export const citationKeys = (source: string) => argumentGroups(source, CITATIONS).flatMap(group => group.items);

/**
 * The passage's cross-reference commands in the order it makes them (a footnote's where its
 * mark is), each named without its backslash or star, with all its labels.
 */
export const referenceCommands = (source: string): Array<{ command: string; labels: string[] }> =>
  argumentGroups(source, REFERENCES).map(({ command, items }) => ({ command, labels: items }));

const SECTIONING = new Set(['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph']);
const LISTS = new Set(['itemize', 'enumerate', 'description']);
/** The environments whose begin and end print nothing of their own: the lists and displayed formulas the converter reads. */
const quietEnvironment = (name: string) => LIST_ENVS.has(name) || DISPLAY_MATH_ENVS.has(name);
/** Commands that set, step or start a counter, or a numbered thing of their own, entered by name. */
const NUMBERING_COMMANDS = new Set([
  'appendix', 'bibitem', 'caption',
  'footnote', 'footnotemark', 'footnotetext', 'nonumber', 'notag',
]);

const COUNTER_ARITHMETIC = new Set(['advance', 'multiply', 'divide']);
const COUNTER_WRITES = new Set(['setcounter', 'addtocounter', 'stepcounter', 'refstepcounter', 'numberwithin']);

// These commands can change later passages even when their names stay the same.
const DEFINITIONS = new Set([
  ...COUNTER_ARITHMETIC, ...COUNTER_WRITES,
  'let', 'futurelet', 'glet', 'letcs', 'cslet', 'csletcs',
  'patchcmd', 'pretocmd', 'apptocmd', 'xpatchcmd', 'xpretocmd', 'xapptocmd',
]);

/** Follow the native preamble scanner's definer families, including its non-defining layout commands. */
export function definesContext(entry: string) {
  const name = entry.replace(/\*$/, '');
  if (name.includes(':') || name.startsWith('if') || /^(?:newline|newpage|newblock|newcolumn|newlinechar|newpagestyle|newgeometry)$/.test(name)) return false;
  return DEFINITIONS.has(name) || name.endsWith('def') || /^(?:new|renew|provide|Declare|New|Renew|Provide)/.test(name);
}

/**
 * The commands of a passage that fix the paper's numbering, in reading order: headings, numbered
 * formulas and their tags, enumerated items, labels, footnotes, citations (by their keys), the
 * commands that set counters, and the environments the converter does not read (`env:`), which
 * print a head or a number of their own, outside formulas. `inMath`: the source is read as part of
 * a formula, as a macro's body used only there. Two passages with the same skeleton number the paper alike.
 */
export function numberingSkeleton(source: string, inMath = false): string[] {
  return skeleton(source, inMath, false);
}

// A scanner unit may begin or end inside a list, without either delimiter.
export function unitNumberingSkeleton(source: string) {
  const entries = skeleton(source, false, true);
  const { tex } = prepare(source);
  if (/\\(?:csname\s*c@|(?:value|numexpr|count(?:def)?|newcount|advance|multiply|divide|global|[a-z]*counter|numberwithin|c@[A-Za-z@]+)(?![A-Za-z@]))/.test(tex)) {
    // TeX permits an omitted equals sign. Outside a decimal literal, even a letter can be a digit.
    const registers = /\\(?:csname\s*c@[^\\]*\\endcsname|c@[A-Za-z@]+|value\s*\{[^{}]*\}|count(?![A-Za-z@])\s*\d*)/g;
    for (const match of tex.matchAll(registers)) {
      const operand = tex.slice(match.index + match[0].length).trimStart();
      if (!/^(?:=\s*)?[+-]?\s*\d+/.test(operand) && /^[=+'`"\\-]/.test(operand)) {
        entries.push('register:unknown');
        break;
      }
    }
    const structure = tex.replace(/\\csname[\s\S]*?\\endcsname|\\[A-Za-z@]+|\\.|\p{L}+/gu,
      token => token.startsWith('\\') ? token : '');
    entries.push(structure.replace(/\s+/g, ''));
  }
  return entries;
}

export function* headingCommands(source: string) {
  for (const { name, written } of commands(prepare(source))) {
    if (SECTIONING.has(name)) yield written;
  }
}

function skeleton(source: string, inMath: boolean, unit: boolean): string[] {
  const prepared = prepare(source);
  const { tex } = prepared;
  const argument = (at: number) => {
    const start = skipBlanks(tex, at, true);
    const close = groupEnd(prepared, start, '{');
    return close ? tex.slice(start + 1, close - 1) : '';
  };
  const entries: string[] = [];
  const lists: string[] = [];
  for (const { name, written, end, math } of commands(prepared)) {
    if (unit && COUNTER_ARITHMETIC.has(name)) {
      // Primitive assignments can take an unbraced register and amount.
      const operands = /^\s*\\[A-Za-z@]+\d*(?:\s*\{[^{}]*\})?\s*(?:by\s*)?[+-]?\d*/.exec(tex.slice(end))?.[0];
      entries.push(written, operands ?? '');
    } else if (unit && COUNTER_WRITES.has(name)) {
      const first = groupEnd(prepared, skipBlanks(tex, end, true), '{');
      const second = first && groupEnd(prepared, skipBlanks(tex, first, true), '{');
      entries.push(written, tex.slice(end, second || first || end));
    } else if (unit && (name === 'captionof' || name === 'hypertarget')) {
      entries.push(written + '{' + argument(end) + '}');
    } else if (unit && name === 'value') {
      const close = groupEnd(prepared, skipBlanks(tex, end, true), '{');
      const assignment = close && /^\s*=\s*[+-]?\d+/.exec(tex.slice(close))?.[0];
      entries.push(written + '{' + argument(end) + '}' + (assignment || ''));
    } else if (unit && (name === 'item' || name === 'thanks' || name.startsWith('footnote'))) {
      const start = skipBlanks(tex, end, true);
      const close = groupEnd(prepared, start, '[');
      entries.push(written + (close ? tex.slice(start, close) : ''));
    } else if (SECTIONING.has(name) || NUMBERING_COMMANDS.has(name) || definesContext(name)) entries.push(written);
    else if (name === 'label' || name === 'tag') entries.push(`${written}:${argument(end)}`);
    else if (name === 'item') { if (lists.at(-1) === 'enumerate') entries.push(written); }
    else if (CITATIONS.has(name)) entries.push(`${written}:${argument(skipOptional(prepared, skipBlanks(tex, end), tex.length)).replace(/\s+/g, '')}`);
    else if (name === 'begin' || name === 'end') {
      const environment = argument(end);
      const kind = environment.replace(/\*$/, '');
      if (unit && name === 'begin' && !inMath && !math) {
        const open = skipBlanks(tex, groupEnd(prepared, skipBlanks(tex, end, true), '{'), true);
        const close = skipOptional(prepared, open, tex.length);
        if (close > open) entries.push(written + '{' + environment + '}' + tex.slice(open, close).trimEnd());
      }
      if (LISTS.has(kind)) {
        if (name === 'begin') lists.push(kind);
        else lists.pop();
      }
      if (NUMBERED_MATH.has(kind) || kind === 'enumerate') entries.push(`${name}{${environment}}`);
      // An environment the converter does not read (a theorem, a proof) prints a head, and often a
      // number, of its own; inside a formula (a matrix, cases) the formula engine sets it, unnumbered.
      else if (!quietEnvironment(environment) && !inMath && !math) entries.push(`env:${name}{${environment}}`);
      if (name === 'begin' && environment === kind && NUMBERED_MATH.has(kind) && kind !== 'subequations') {
        const close = displayEnd(tex, end - written.length - 1);
        const body = tex.slice(groupEnd(prepared, skipBlanks(tex, end, true), '{'), close).replace(/\\end\s*\{[^{}]+\}$/, '');
        const split = splitTopLevelRows(body);
        if (close < 0 || !split.ok) entries.push('rows:unknown');
        else {
          const rows = split.rows.map(row => rowHasNoNumber(row) ? '0' : '1').join('');
          if (rows !== '1') entries.push('rows:' + rows);
        }
      }
    }
  }
  return entries;
}

/** The names of the commands a passage writes outside formulas. */
export const textCommands = (source: string): string[] => Array.from(commands(prepare(source))).filter(({ math }) => !math).map(({ name }) => name);

type Visit = (name: string, environment?: string) => void;

const normalizeLetters = (text: string) => text.split(FORMULA).map(lettersOf).join(FORMULA).replace(/\uE000+/g, FORMULA);

/** Reads the passage as a reader sees it; `visit` hears each command read as text and each dropped environment met. */
function scan(source: string, visit?: Visit, separate?: string[]) {
  const prepared = prepare(source);
  // An opening with no close before the end has none after a later point either: look once.
  const unclosed = new Set<string>();
  const findClose = (close: string, from: number, to: number) => {
    const memo = `${to}:${close}`;
    if (unclosed.has(memo)) return -1;
    for (let at = from; at + close.length <= to; at += prepared.tex[at] === '\\' ? 2 : 1) {
      if (prepared.tex.startsWith(close, at)) return at;
    }
    unclosed.add(memo);
    return -1;
  };
  return read(prepared, 0, prepared.tex.length, 0, findClose, visit, separate);
}

/** The letters a reader of the published paper sees in a LaTeX passage, each formula one mark. */
export function latexLetters(source: string) {
  return normalizeLetters(scan(source));
}

export function sourceLetters(source: string) {
  // The text on either side of a note stays together in the running passage.
  const separate: string[] = [];
  const body = scan(source, undefined, separate);
  return normalizeLetters(body + separate.join(''));
}

export function headingNames(source: string) {
  const prepared = prepare(source);
  const names: string[] = [];
  for (const { name, end, math } of commands(prepared)) {
    if (math || !SECTIONING.has(name)) continue;
    const start = skipOptional(prepared, skipBlanks(prepared.tex, end, true), prepared.tex.length,
      (from, to) => names.push(prepared.tex.slice(from, to)));
    const open = skipBlanks(prepared.tex, start, true);
    const close = groupEnd(prepared, open, '{');
    if (close) names.push(prepared.tex.slice(open + 1, close - 1));
  }
  return names.map(latexLetters);
}

/** Only literal prose outside commands, their arguments and formulas can bound a failed expansion. */
export function literalRuns(source: string, macros?: Record<string, { args: number }>) {
  return scanRuns(source, macros).outside;
}

export function argumentRuns(source: string) {
  return scanRuns(source).inside;
}

function scanRuns(source: string, macros?: Record<string, { args: number }>) {
  const prepared = prepare(source);
  const { tex } = prepared;
  const inside: string[] = [];
  const runs: string[] = [];
  let start = 0;
  let at = 0;
  while (at < tex.length) {
    if (tex[at] !== '\\' && tex[at] !== '$') { at++; continue; }
    runs.push(lettersOf(tex.slice(start, at)));
    const display = displayEnd(tex, at);
    if (display < 0) return { outside: [], inside: [] };
    if (display) at = display;
    else if (tex[at] === '$' || tex.startsWith('\\(', at)) {
      const dollar = tex[at] === '$';
      const close = dollar ? findInlineDollarClose(tex, at + 1) : findEscapedMathClose(tex, at + 2, ')');
      if (close < 0) return { outside: [], inside: [] };
      at = close + (dollar ? 1 : 2);
    } else {
      COMMAND_NAME.lastIndex = at + 1;
      const command = COMMAND_NAME.exec(tex)?.[0];
      if (command === 'verb' || command === 'verb*') return { outside: [], inside: [] };
      let required = command && macros && Object.hasOwn(macros, command) ? macros[command].args : 0;
      at = skipBlanks(tex, at + 1 + (command?.length ?? 1), true);
      while (tex[at] === '{' || tex[at] === '[') {
        const bracket = tex[at] === '{' ? '{' : '[';
        const close = groupEnd(prepared, at, bracket);
        if (!close) return { outside: [], inside: [] };
        for (const part of tex.slice(at + 1, close - 1).split(/\\[A-Za-z@]+\*?|\\.|[{}[\]$]/)) {
          if (part) inside.push(lettersOf(part));
        }
        if (bracket === '{') required--;
        at = skipBlanks(tex, close, true);
      }
      if (required > 0) return { outside: [], inside: [] };
    }
    start = at;
  }
  runs.push(lettersOf(tex.slice(start)));
  return { outside: runs, inside };
}

/** Display evidence comes from the source itself, never from proximity to a paragraph. */
export function sourceDisplays(source: string) {
  const prepared = prepare(source);
  const { tex } = prepared;
  const displays: { kind: 'figure' | 'table' | 'equation'; label?: string; caption?: string; formula?: string }[] = [];
  for (let at = 0; at < tex.length; at += tex[at] === '\\' ? 2 : 1) {
    if (tex[at] !== '\\' && tex[at] !== '$') continue;
    const float = /^\\begin\s*\{(figure|table)\*?\}/.exec(tex.slice(at, at + 64));
    let end = displayEnd(tex, at);
    if (float) {
      const closing = float[0].replace('begin', 'end');
      const close = tex.indexOf(closing, at + float[0].length);
      if (close < 0) break;
      end = close + closing.length;
    }
    if (end <= at) continue;
    const display = tex.slice(at, end);
    const label = /\\label\s*\{([^{}]+)\}/.exec(display)?.[1];
    if (float) {
      const command = /\\caption\*?\s*/.exec(display);
      const start = command ? skipOptional(prepared, at + command.index + command[0].length, end) : end;
      const close = groupEnd(prepared, start, '{', end);
      const caption = close ? latexLetters(tex.slice(start + 1, close - 1)) : undefined;
      displays.push({ kind: float[1] === 'figure' ? 'figure' : 'table', label, caption });
    } else {
      const inner = display.startsWith('\\begin')
        ? display.replace(/^\\begin\s*\{[^{}]+\}/, '').replace(/\\end\s*\{[^{}]+\}$/, '')
        : display.slice(2, -2);
      const cleaned = stripDisplayMathNoise(inner);
      displays.push({ kind: 'equation', label, formula: cleaned.ok ? cleaned.tex : undefined });
    }
    at = end - 1;
  }
  return displays;
}

/** How many `\footnote` commands the passage prints: none in comments, formulas or dropped environments. */
export function footnoteCount(source: string): number {
  let count = 0;
  scan(source, name => { if (name === 'footnote') count += 1; });
  return count;
}

/**
 * Whether the passage holds something the published text shows apart from its running text
 * (a float, a table, code, the bibliography, a caption or a graphic), outside comments and
 * formulas. The Reader cannot show what an edit does to it, so such a passage is not composed.
 */
export function hasUnsupportedOldConstruct(source: string): boolean {
  let found = false;
  scan(source, (name, environment) => {
    if (environment !== undefined ? DROPPED_ENVIRONMENTS.has(environment) : PRINTED_DROPPED_ARGUMENTS.has(name) && name !== 'footnote') found = true;
  });
  return found;
}

/**
 * What a passage shows on one side of its letters. `text`: the characters a reader sees between
 * that edge and the nearest letter or formula, blanks left out. `plain`: nothing else is written
 * there but punctuation, blanks, braces and the commands this module knows print nothing of their
 * own (spacing, `\par`, styles, labels, the begin and end of a list or a displayed formula) or
 * only a link (citations, cross-references, footnotes), so `text` is all of it; an inline formula
 * there is one unit, whatever it holds. `links`: how many of those link commands are there, and
 * `linkAt`: where each stands in `text`, as the number of its characters before it (empty when
 * that cannot be told). `formulas`: how many inline formulas stand between that edge and the nearest letter.
 */
export type PassageEdge = { text: string; plain: boolean; links: number; linkAt: number[]; formulas: number };

/**
 * Commands that print nothing of their own beside a passage's edge; the argument a style sets is
 * read as the rest. A heading's title is its letters, and its number, if any, is the heading's
 * label, outside them. A font declaration (`{\bf …}`) sets what follows and prints nothing.
 */
const QUIET_COMMANDS = new Set([
  'emph', 'textbf', 'textit', 'textsl', 'textsc', 'texttt', 'textrm', 'textsf', 'textup', 'textmd', 'underline',
  'label', 'vspace', 'hspace', 'smallskip', 'medskip', 'bigskip', 'appendix', 'par', 'noindent', 'newline', 'allowbreak',
  'part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph',
  'bf', 'it', 'em', 'rm', 'sf', 'tt', 'sc', 'sl', 'bfseries', 'itshape', 'slshape', 'scshape', 'mdseries', 'upshape', 'normalfont', 'rmfamily', 'sffamily', 'ttfamily',
]);

export function lossyProse(source: string) {
  return textCommands(source).some(name => !knownCommand(name) && !NUMBERING_COMMANDS.has(name)
    && !TEXT_SYMBOLS.has(name) && !LITERAL_ARGUMENT.has(name)
    && name !== 'begin' && name !== 'end' && name !== 'item' && name !== 'textcolor');
}

function knownCommand(name: string) {
  return QUIET_COMMANDS.has(name) || CITATIONS.has(name) || REFERENCES.has(name)
    || SPECIAL_LETTERS.has(name) || LETTER_ACCENTS.has(name) || name === 'footnotetext' || name === 'endgroup' || name === 'texorpdfstring';
}

export function knownProse(source: string) {
  return textCommands(source).every(knownCommand);
}

/** Characters TeX gives a meaning of its own: never punctuation. */
const TEX_SPECIAL = /[\\$&#^_%]/;
const BLANK = /\s/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const QUIET_SYMBOLS = new Set([',', ';', ':', '!', ' ', '\n', '\t', '\\']);
/** Quiet commands whose one argument is no text: a label, a length, an environment's name. */
const GROUP_QUIET = new Set(['label', 'vspace', 'hspace', 'begin', 'end']);

/** Where a link command stood, in a passage read again to place its links. */
const LINK = '\uE001';
/** How many arguments TeX may give a command whose definition is not known. */
const MAX_ARGUMENTS = 9;

/**
 * The written source, token by token: what is no punctuation, blank or quiet command is content,
 * the first and last content met, the link commands before and after all content, where letters
 * and formulas start and end, and where each paragraph break (`\par` or a blank line) stands.
 */
function readEdges(source: string, paper: ReadonlyMap<string, number | undefined>) {
  const prepared = prepare(source);
  const { tex } = prepared;
  type Content = 'letter' | 'formula' | 'other';
  let firstContent: Content | null = null;
  let lastContent: Content | null = null;
  let linksBefore = 0;
  let linksAfter = 0;
  /** Where the first letter or formula starts and where the last one ends. */
  let firstPrinted = tex.length;
  let lastPrinted = 0;
  const breaks: number[] = [];
  /** Where each link command stands in the source read, from its backslash to after its argument. */
  const linkSpans: [number, number][] = [];
  /** How many inline formulas come before the first letter, and after the last. */
  let formulasBefore = 0;
  let formulasAfter = 0;
  let lettered = false;
  /** Where the arguments of the last unknown command met end: what is read before there is that command's. */
  let unknownUntil = 0;
  /** How many `LIST_ENVS` (`itemize`/`enumerate`) are currently open in the passage. */
  let listDepth = 0;
  /** Index after `\texorpdfstring`'s printed first argument → index after its discarded second argument. */
  const skipAfter = new Map<number, number>();
  /**
   * Where the inline formula opening at `at` (`$` or `\(`) ends, after its close, and whether it
   * is one: closed, not empty and with no `$` inside a group of it (`\text{$…$}`). Null when none opens there.
   */
  const inlineFormula = (at: number): { end: number; whole: boolean } | null => {
    const opening = tex.startsWith('\\(', at) ? '\\(' : tex[at] === '$' && tex[at + 1] !== '$' ? '$' : '';
    if (!opening) return null;
    const close = opening === '$' ? '$' : '\\)';
    let depth = 0;
    for (let inside = at + opening.length; inside < tex.length; inside += 1) {
      if (depth === 0 && tex.startsWith(close, inside)) return { end: inside + close.length, whole: tex.slice(at + opening.length, inside).trim() !== '' };
      const char = tex[inside];
      if (char === '\\') inside += 1;
      else if (char === '{') depth += 1;
      else if (char === '}' && --depth < 0) break;
      else if (char === '$') break;
    }
    return { end: tex.length, whole: false };
  };
  /** Where one argument TeX takes at `at` ends: a group, or else the next token, blanks before it skipped. */
  const argumentEnd = (at: number) => {
    let start = at;
    while (start < tex.length && BLANK.test(tex[start])) start += 1;
    if (start >= tex.length) return start;
    const group = groupEnd(prepared, start, '{');
    if (group) return group;
    if (tex[start] === '\\') {
      COMMAND_NAME.lastIndex = start + 1;
      return start + 1 + (COMMAND_NAME.exec(tex)?.[0].length ?? 1);
    }
    return start + ((tex.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
  };
  for (let at = 0; at < tex.length;) {
    while (skipAfter.has(at)) {
      const target = skipAfter.get(at)!;
      skipAfter.delete(at);
      at = target;
    }
    if (at >= tex.length) break;
    const char = tex[at];
    let content: Content | null = null;
    let link = false;
    let next = at + 1;
    const formula = inlineFormula(at);
    const display = displayEnd(tex, at);
    if (display !== 0) {
      // A displayed formula is a block of its own, read whole as the nearest letter; one left open is unknown.
      next = display > 0 ? display : tex.length;
      content = display > 0 ? 'letter' : 'other';
    } else if (formula) {
      // An empty or unclosed formula, or one that holds another, is not known to be one unit.
      next = formula.end;
      content = formula.whole ? 'formula' : 'other';
    } else if (tex.startsWith('$$', at)) {
      next = at + 2;
      content = 'other';
    } else if (char === '\\') {
      COMMAND_NAME.lastIndex = at + 1;
      const written = COMMAND_NAME.exec(tex)?.[0];
      if (!written) {
        next = at + 2;
        // An accent is part of the letter it sets.
        const symbol = tex[at + 1] ?? '';
        if (!QUIET_SYMBOLS.has(symbol) && !SYMBOL_ACCENTS.has(symbol)) content = 'other';
      } else {
        const name = written.replace(/\*$/, '');
        const end = at + 1 + written.length;
        const start = skipBlanks(tex, end);
        const own = paper.has(name);
        if (name === 'par' && !own) breaks.push(at);
        const environment = name === 'begin' || name === 'end' ? /^\{([^{}]*)\}/.exec(tex.slice(start, start + 64))?.[1] ?? '' : '';
        const linked = !own && (REFERENCES.has(name) || name === 'footnote' || CITATIONS.has(name));
        // A citation's note is text of its own: the edge is not plain there.
        const argumentAt = CITATIONS.has(name) ? start : skipOptional(prepared, start, tex.length);
        const quiet = GROUP_QUIET.has(name) && (environment === '' ? name !== 'begin' && name !== 'end' : quietEnvironment(environment));
        let close = !own && (linked || quiet) ? groupEnd(prepared, argumentAt, '{') : 0;
        if (close && name === 'hyperlink') close = groupEnd(prepared, skipBlanks(tex, close), '{');
        const texOrPdfFirst = !own && written === 'texorpdfstring' ? skipBlanks(tex, end, true) : -1;
        const texOrPdfFirstEnd = texOrPdfFirst >= 0 ? groupEnd(prepared, texOrPdfFirst, '{') : 0;
        const texOrPdfSecondEnd = texOrPdfFirstEnd ? groupEnd(prepared, skipBlanks(tex, texOrPdfFirstEnd, true), '{') : 0;
        if (texOrPdfSecondEnd) {
          skipAfter.set(texOrPdfFirstEnd, texOrPdfSecondEnd);
          next = texOrPdfFirst;
        } else if (close) {
          if (quiet && LIST_ENVS.has(environment)) {
            if (name === 'begin') listDepth += 1;
            else if (listDepth > 0) listDepth -= 1;
          }
          next = close;
          link = linked;
          if (linked) linkSpans.push([at, close]);
        } else {
          next = end;
          const bareListItem = !own && written === 'item' && listDepth > 0 && tex[skipBlanks(tex, end, true)] !== '[';
          if (!own && SPECIAL_LETTERS.has(written)) content = 'letter';
          else if (!bareListItem && (own || (!QUIET_COMMANDS.has(name) && !LETTER_ACCENTS.has(written)) || linked)) {
            content = 'other';
            // A paper macro takes the arguments it is defined with; any other, up to nine, each a group or else one token.
            const count = own ? paper.get(name) : undefined;
            let reach = count === undefined ? skipOptional(prepared, start, tex.length) : end;
            for (let taken = 0; taken < (count ?? MAX_ARGUMENTS); taken += 1) reach = argumentEnd(reach);
            unknownUntil = Math.max(unknownUntil, reach);
          }
        }
      }
    } else if (LETTER_OR_DIGIT.test(char)) content = 'letter';
    else if (TEX_SPECIAL.test(char)) content = 'other';
    else if (char === '\n' && /^\n[ \t]*\n/.test(tex.slice(at, at + 64))) breaks.push(at);
    if (content) {
      if (content !== 'other') {
        firstPrinted = Math.min(firstPrinted, at);
        lastPrinted = next;
      }
      if (content === 'letter') {
        lettered = true;
        formulasAfter = 0;
      } else if (content === 'formula') {
        formulasAfter += 1;
        if (!lettered) formulasBefore += 1;
      }
      if (at < unknownUntil) content = 'other';
      firstContent ??= content;
      lastContent = content;
      linksAfter = 0;
    } else if (link) {
      if (firstContent === null) linksBefore += 1;
      linksAfter += 1;
    }
    at = next;
  }
  return { tex, firstContent, lastContent, linksBefore, linksAfter, formulasBefore, formulasAfter, firstPrinted, lastPrinted, breaks, linkSpans };
}

/**
 * What `source` shows before its first letter and after its last (formulas count as letters).
 * `paper`: the names the paper defines, with how many arguments each takes when the app can read
 * its definition. Such a command, or any command this module does not know, makes the edge not
 * plain where it stands, and so does a letter inside its arguments, as TeX takes them (as many as
 * the definition gives, else up to nine, each a group or else one token): what it prints around
 * them is not known.
 */
export function passageEdges(source: string, paper: ReadonlyMap<string, number | undefined> = new Map()): { before: PassageEdge; after: PassageEdge } {
  const read = readEdges(source, paper);
  const { firstContent, lastContent, linksBefore, linksAfter, formulasBefore, formulasAfter, linkSpans } = read;
  // Read again with a mark where each link command stands, to tell where the links are in the edges' text.
  const plainShown = scan(source);
  let marked = read.tex;
  for (const [start, end] of [...linkSpans].reverse()) marked = `${marked.slice(0, start)}${LINK}${marked.slice(end)}`;
  const markedShown = linkSpans.length && !read.tex.includes(LINK) ? scan(marked) : plainShown;
  const placed = markedShown !== plainShown && marksOf(markedShown).length === marksOf(plainShown).length;
  const shown = placed ? markedShown : plainShown;
  const marks = marksOf(shown);
  const formulaFirst = shown.indexOf(FORMULA);
  const formulaLast = shown.lastIndexOf(FORMULA);
  const first = Math.min(marks[0]?.start ?? shown.length, formulaFirst < 0 ? shown.length : formulaFirst);
  const last = Math.max(marks.at(-1)?.end ?? 0, formulaLast + 1);
  const edge = (written: string, content: string | null, links: number, formulas: number): PassageEdge => {
    const chars = Array.from(written).filter(char => !BLANK.test(char));
    const linkAt: number[] = [];
    chars.forEach((char, index) => { if (char === LINK) linkAt.push(index - linkAt.length); });
    return { text: chars.filter(char => char !== LINK).join(''), plain: content !== 'other', links, linkAt: placed ? linkAt : [], formulas };
  };
  return {
    before: edge(shown.slice(0, first), firstContent, linksBefore, formulasBefore),
    after: edge(shown.slice(Math.max(first, last)), lastContent, linksAfter, formulasAfter),
  };
}

/** Characters TeX does not read as `%` comments in these commands and environments. */
const CONTROL_WORD = /[A-Za-z@]+/y;
const LITERAL_PERCENT =/\\(?:url|href|verb|path)(?![A-Za-z@])|\\begin\s*\{(?:verbatim|lstlisting|minted|comment)\*?\}/;

/**
 * The source as TeX reads it for comparison: comments removed as TeX removes them (the rest of
 * the line, its end and the next line's leading blanks, a control word kept apart from the
 * letters that follow), blank lines one paragraph break, other runs of blanks one space.
 */
function sourceText(source: string): string {
  const tex = source.replace(/\r\n?/g, '\n');
  let out = '';
  let controlWord = false;
  for (let at = 0; at < tex.length; at += 1) {
    const char = tex[at];
    if (char === '\\') {
      CONTROL_WORD.lastIndex = at + 1;
      const name = CONTROL_WORD.exec(tex)?.[0] ?? '';
      const written = name ? `\\${name}` : tex.slice(at, at + 2);
      out += written;
      at += written.length - 1;
      controlWord = name !== '';
      continue;
    }
    if (char === '%') {
      let next = tex.indexOf('\n', at);
      if (next === -1) break;
      next += 1;
      while (tex[next] === ' ' || tex[next] === '\t') next += 1;
      // An empty line after a comment still ends the paragraph.
      if (tex[next] === '\n') out += '\n';
      else if (controlWord && /[A-Za-z@]/.test(tex[next] ?? '')) out += ' ';
      at = next - 1;
      continue;
    }
    out += char;
    controlWord = false;
  }
  // A space at either end is no text; a paragraph break there is.
  return out.replace(/[ \t\n]+/g, blanks => (blanks.split('\n').length > 2 ? '\n\n' : ' ')).replace(/^ | $/g, '');
}

/**
 * Whether a passage has a paragraph break (a blank line or `\par`, comments read as TeX reads
 * them) anywhere before its first letter, and anywhere after its last, whatever stands beside it.
 */
export function paragraphEdges(source: string): { start: boolean; end: boolean } {
  const { firstPrinted, lastPrinted, breaks } = readEdges(sourceText(source), new Map());
  return { start: breaks.some(at => at < firstPrinted), end: breaks.some(at => at >= lastPrinted) };
}

/**
 * Whether two passages are the same LaTeX but for comments and how blanks are laid out: an edit
 * the PDF cannot show. Every other difference counts, however small. Where `%` is no comment
 * (a URL, verbatim text) only identical sources are the same.
 */
export function sameLatexSource(before: string, after: string): boolean {
  if (LITERAL_PERCENT.test(before) || LITERAL_PERCENT.test(after)) return before.replace(/\r\n?/g, '\n') === after.replace(/\r\n?/g, '\n');
  return sourceText(before) === sourceText(after);
}

type FindClose = (close: string, from: number, to: number) => number;

/** The accented letter after an accent command, with or without braces, or null when nothing accentable follows. */
function readAccent(source: Source, from: number, to: number, mark: string): { text: string; next: number } | null {
  const { tex } = source;
  const start = skipBlanks(tex, from);
  if (start >= to) return null;
  const close = groupEnd(source, start, '{', to);
  if (close) {
    const inner = tex.slice(start + 1, close - 1).trim();
    const dotless = DOTLESS.exec(inner);
    if (dotless) return { text: `${dotless[1]}${mark}`, next: close };
    const chars = Array.from(inner);
    return chars.length === 1 && /\p{L}/u.test(chars[0]) ? { text: `${chars[0]}${mark}`, next: close } : null;
  }
  if (tex[start] === '\\') {
    COMMAND_NAME.lastIndex = start + 1;
    const cmd = COMMAND_NAME.exec(tex)?.[0];
    return cmd === 'i' || cmd === 'j' ? { text: `${cmd}${mark}`, next: skipBlanks(tex, start + 1 + cmd.length) } : null;
  }
  const code = tex.codePointAt(start);
  if (code === undefined) return null;
  const char = String.fromCodePoint(code);
  return /\p{L}/u.test(char) ? { text: `${char}${mark}`, next: start + char.length } : null;
}

/** The text of `source` between `from` and `to` as a reader sees it, formulas as marks. */
function read(source: Source, from: number, to: number, depth: number, findClose: FindClose, visit?: Visit, separate?: string[]) {
  const { tex } = source;
  let out = '';
  let at = from;
  /** Replaces what runs from `at` through `close`, searched from `inside`, with `mark`, if it is closed. */
  const enclose = (inside: number, close: string, mark: string) => {
    const end = findClose(close, inside, to);
    if (end < 0) return false;
    out += mark;
    at = end + close.length;
    return true;
  };
  while (at < to) {
    const char = tex[at];
    if (char === '$') {
      const delimiter = tex.startsWith('$$', at) ? '$$' : '$';
      if (!enclose(at + delimiter.length, delimiter, FORMULA)) at += delimiter.length;
      continue;
    }
    if (char !== '\\') {
      // `--` and `---` are en/em dashes, never a minus sign before a following digit.
      if (char === '-' && at + 1 < to && tex[at + 1] === '-') {
        while (at < to && tex[at] === '-') at += 1;
        out += '–';
        continue;
      }
      if (char !== '{' && char !== '}') out += char === '~' ? ' ' : char;
      at += 1;
      continue;
    }
    COMMAND_NAME.lastIndex = at + 1;
    const written = COMMAND_NAME.exec(tex)?.[0];
    if (!written) {
      const symbol = tex[at + 1];
      const mark = symbol ? SYMBOL_ACCENTS.get(symbol) : undefined;
      if (mark) {
        const accented = readAccent(source, at + 2, to, mark);
        if (accented) { out += accented.text; at = accented.next; continue; }
      }
      if (!(symbol === '(' && enclose(at + 2, '\\)', FORMULA)) && !(symbol === '[' && enclose(at + 2, '\\]', FORMULA))) {
        out += ' ';
        at += 2;
      }
      continue;
    }
    const name = written.replace(/\*$/, '');
    const end = at + 1 + written.length;
    const next = skipBlanks(tex, end);
    const special = SPECIAL_LETTERS.get(written);
    if (special) {
      out += special;
      at = next;
      continue;
    }
    const accent = LETTER_ACCENTS.get(written);
    if (accent) {
      const accented = readAccent(source, end, to, accent);
      if (accented) { out += accented.text; at = accented.next; continue; }
    }
    if (name === 'begin' || name === 'end') {
      const nameEnd = groupEnd(source, next, '{', to);
      const environment = nameEnd ? tex.slice(next + 1, nameEnd - 1) : '';
      const kind = environment.replace(/\*$/, '');
      const close = `\\end{${environment}}`;
      if (name === 'begin' && FORMULA_ENVIRONMENTS.has(kind) && enclose(nameEnd, close, FORMULA)) continue;
      // An environment's begin or end alone is met too: the passage may hold only part of it.
      if (DROPPED_ENVIRONMENTS.has(kind)) visit?.(name, kind);
      if (!separate && name === 'begin' && DROPPED_ENVIRONMENTS.has(kind) && enclose(nameEnd, close, ' ')) continue;
      out += ' ';
      at = nameEnd || end;
      continue;
    }
    if (CITATIONS.has(name)) {
      // The note of a citation ("Section II.B") is text the published paper shows.
      const afterNotes = skipOptional(source, next, to, (start, stop) => {
        if (depth < MAX_NOTE_DEPTH) out += ` ${read(source, start, stop, depth + 1, findClose, visit)} `;
      });
      at = groupEnd(source, afterNotes, '{', to) || afterNotes;
      continue;
    }
    if (REFERENCES.has(name)) {
      const start = skipOptional(source, next, to);
      at = groupEnd(source, start, '{', to) || start;
      if (name === 'hyperlink') at = groupEnd(source, skipBlanks(tex, at), '{', to) || at;
      continue;
    }
    if (COLOR_COMMANDS.has(name)) {
      visit?.(name);
      // A framed box can specify separate models for the frame and background.
      at = end;
      for (let count = name === 'fcolorbox' ? 2 : 1; count > 0; count--) {
        const model = skipOptional(source, skipBlanks(tex, at, true), to);
        const close = groupEnd(source, skipBlanks(tex, model, true), '{', to);
        if (!close) break;
        at = close;
      }
      continue;
    }
    if (written === 'texorpdfstring') {
      visit?.(name);
      const firstStart = skipBlanks(tex, end, true);
      const firstEnd = groupEnd(source, firstStart, '{', to);
      if (firstEnd) {
        if (depth < MAX_NOTE_DEPTH) out += read(source, firstStart + 1, firstEnd - 1, depth + 1, findClose, visit, separate);
        const secondStart = skipBlanks(tex, firstEnd, true);
        at = groupEnd(source, secondStart, '{', to) || firstEnd;
      } else {
        at = end;
      }
      continue;
    }
    // Of a command with a second argument, only the first is skipped: the second is then read like any group.
    if (DROPPED_ARGUMENT.has(name) || SECOND_ARGUMENT.has(name)) {
      visit?.(name);
      const start = skipOptional(source, next, to);
      at = groupEnd(source, start, '{', to) || start;
      if (separate && at > start && (name === 'caption' || name === 'footnote')) {
        separate.push(read(source, start + 1, at - 1, depth + 1, findClose));
      }
      continue;
    }
    out += ' ';
    at = end;
  }
  return out;
}
