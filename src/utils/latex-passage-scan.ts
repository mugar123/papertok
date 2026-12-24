// Static whitelist tables and pure string-scanning helpers for `latex-passage-blocks.ts`.
// Kept internal to the passage converter and `latex-letters.ts`; nothing else imports this file.

export const MAX_LATEX_BYTES = 400_000;
export const MAX_MACRO_DEPTH = 8;
export const MAX_MACRO_EXPANSIONS = 4_096;
export const MAX_EXPANDED_CHARS = 1_000_000;
export const MAX_NESTING_DEPTH = 16;
export const MAX_USED_MACRO_DEPTH = 8;
export const MAX_USED_MACROS = 1_024;

type InlineWrapperTag = 'em' | 'strong' | 'sup' | 'sub' | 'code';

export const SECTION_LEVELS = new Map<string, number>([
  ['section', 2],
  ['subsection', 3],
  ['subsubsection', 4],
]);

export const RUNIN_HEADINGS = new Set(['paragraph', 'subparagraph']);

export const DISPLAY_MATH_ENVS = new Set([
  'equation', 'equation*',
  'align', 'align*',
  'gather', 'gather*',
  'multline', 'multline*',
]);

export const LIST_ENVS = new Set(['itemize', 'enumerate']);

export const FONT_ARG_CMDS = new Map<string, InlineWrapperTag | null>([
  ['emph', 'em'],
  ['textit', 'em'],
  ['textsl', 'em'],
  ['textbf', 'strong'],
  ['texttt', 'code'],
  ['textsuperscript', 'sup'],
  ['textsubscript', 'sub'],
  ['textrm', null],
  ['textup', null],
  ['textnormal', null],
  ['textmd', null],
]);

const FONT_SWITCH_CMDS = new Map<string, InlineWrapperTag | null>([
  ['em', 'em'],
  ['it', 'em'],
  ['itshape', 'em'],
  ['sl', 'em'],
  ['slshape', 'em'],
  ['bf', 'strong'],
  ['bfseries', 'strong'],
  ['tt', 'code'],
  ['ttfamily', 'code'],
  ['rm', null],
  ['rmfamily', null],
  ['upshape', null],
  ['normalfont', null],
  ['mdseries', null],
]);

export const SYMBOL_ACCENTS = new Map<string, string>([
  ['"', '\u0308'],
  ["'", '\u0301'],
  ['`', '\u0300'],
  ['^', '\u0302'],
  ['~', '\u0303'],
  ['=', '\u0304'],
  ['.', '\u0307'],
]);

export const LETTER_ACCENTS = new Map<string, string>([
  ['u', '\u0306'],
  ['v', '\u030C'],
  ['H', '\u030B'],
  ['c', '\u0327'],
  ['k', '\u0328'],
  ['r', '\u030A'],
  ['b', '\u0331'],
  ['d', '\u0323'],
]);

export const SPECIAL_LETTERS = new Map<string, string>([
  ['ss', 'ß'], ['o', 'ø'], ['O', 'Ø'], ['ae', 'æ'], ['AE', 'Æ'], ['oe', 'œ'], ['OE', 'Œ'],
  ['aa', 'å'], ['AA', 'Å'], ['l', 'ł'], ['L', 'Ł'], ['i', 'ı'], ['j', 'ȷ'],
  ['ij', 'ĳ'], ['IJ', 'Ĳ'], ['dh', 'ð'], ['DH', 'Ð'], ['dj', 'đ'], ['DJ', 'Đ'],
  ['ng', 'ŋ'], ['NG', 'Ŋ'], ['th', 'þ'], ['TH', 'Þ'],
]);

export const ESCAPED_SYMBOLS = new Map<string, string>([
  ['%', '%'], ['&', '&'], ['$', '$'], ['_', '_'], ['#', '#'], ['{', '{'], ['}', '}'],
  [',', '\u2009'], [':', '\u2005'], [';', '\u2004'], ['>', '\u2005'], [' ', ' '],
  ['!', ''], ['/', ''], ['-', ''],
]);

export const TEXT_SYMBOLS = new Map<string, string>([
  ['quad', '\u2001'], ['qquad', '\u2001\u2001'], ['enspace', '\u2002'], ['thinspace', '\u2009'], ['space', ' '],
  ['ldots', '…'], ['dots', '…'], ['textellipsis', '…'],
  ['textemdash', '—'], ['textendash', '–'],
  ['textquotedblleft', '“'], ['textquotedblright', '”'],
  ['textquoteleft', '‘'], ['textquoteright', '’'],
  ['textbackslash', '\\'], ['textasciitilde', '~'], ['textasciicircum', '^'],
  ['textbar', '|'], ['textless', '<'], ['textgreater', '>'],
  ['S', '§'], ['P', '¶'], ['dag', '†'], ['ddag', '‡'], ['copyright', '©'], ['textcopyright', '©'], ['pounds', '£'],
  ['textbullet', '•'], ['textdegree', '°'], ['textregistered', '®'], ['texttrademark', '™'],
]);

export const BRACKET_CITES = new Set(['cite', 'citep', 'parencite', 'autocite']);
export const BARE_CITES = new Set(['citealp', 'citealt', 'onlinecite']);
export const AUTHOR_CITES = new Set(['citet', 'textcite', 'Citet', 'citeauthor', 'citeyear', 'citeyearpar']);
export const REF_CMD_NAMES = new Set(['ref', 'eqref', 'cref', 'Cref', 'autoref']);

export const CMD_RE = /\\([A-Za-z@]+)(\*?)/y;
export const ITEM_RE = /\\item(?![A-Za-z@])/y;
export const MACRO_TOKEN_CMD_RE = /\\(?:[A-Za-z@]+|[\s\S])/y;
/** A TeX dimension, tested on trimmed text: outer `\s*` next to the inner one backtracks quadratically. */
export const TEX_DIMEN_RE = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)\s*(?:pt|pc|in|bp|cm|mm|dd|cc|sp|em|ex)|(?:\d+(?:\.\d*)?|\.\d+)?\s*\\(?:baselineskip|smallskipamount|medskipamount|bigskipamount))$/;
export const UNSAFE_URL_CHAR_RE = /[%\\#~^{} \t\n\r]/;

const BEGIN_END_RE = /\\(begin|end)(?![A-Za-z@])/y;
const DISPLAY_STRIP_RE = /\\(label|nonumber|notag)(?![A-Za-z@])/y;
const TAG_RE = /\\tag\*?(?![A-Za-z@])/y;
const INLINE_MATH_FORBIDDEN_RE = /\\(?:label|tag\*?)(?![A-Za-z@])/y;
const MACRO_MATH_FORBIDDEN_RE = /\\(?:label|tag\*?|nonumber|notag)(?![A-Za-z@])/y;
const NONUMBER_RE = /\\(?:nonumber|notag)(?![A-Za-z@])/y;
const MBOX_RE = /\\mbox(?![A-Za-z@])/y;
const DOTLESS_CMD_RE = /\\([ij])(?![A-Za-z@])/y;
const FONT_SWITCH_CMD_RE = /\\([A-Za-z]+)(?![A-Za-z@*])/y;
const XSPACE_SUPPRESS_CHARS = new Set([',', '.', "'", '/', '?', ';', ':', '!', '~', '-', ')', '{', '}']);
const XSPACE_SUPPRESS_CMD_RE = /\\(?:[ /]|(?:space|footnote|footnotemark)(?![A-Za-z@]))/y;

/** Index after matching closing `}` or `]`, respecting `\` escapes and `{...}` inside `[...]`, or -1. */
export function findGroupEnd(text: string, open: number): number {
  const left = text[open];
  if (left !== '{' && left !== '[') return -1;
  if (left === '{') {
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\\') { i += 1; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
    return -1;
  }
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (braceDepth === 0) {
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']') {
        bracketDepth -= 1;
        if (bracketDepth === 0) return i + 1;
      }
    }
  }
  return -1;
}

export function skipInlineBlanks(src: string, at: number): number {
  let i = at;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1;
  return i;
}

/** Skips spaces/tabs and at most one single line break, never crossing a blank line (`\n\s*\n`). */
export function skipArgBlanks(src: string, at: number): number {
  const i = skipInlineBlanks(src, at);
  if (i < src.length && src[i] === '\n') {
    const afterNl = skipInlineBlanks(src, i + 1);
    if (afterNl < src.length && src[afterNl] === '\n') return i;
    return afterNl;
  }
  return i;
}

/**
 * Skips a `%` comment at `at`: the rest of its line, its line end and the next line's leading blanks.
 * When the next line is blank, stops at the comment's line end, which then still ends the paragraph.
 */
function skipCommentLine(src: string, at: number): number {
  let i = at;
  while (i < src.length && src[i] !== '\n') i += 1;
  if (i >= src.length) return i;
  const next = skipInlineBlanks(src, i + 1);
  return src[next] === '\n' ? i : next;
}

/**
 * Strips TeX `%` comments following TeX's line-end rules:
 * - A line containing only horizontal whitespace and `%...` disappears without creating a paragraph break.
 * - A mid-line `%` discards the rest of the line, the line end, and leading spaces/tabs of the next line;
 *   when that next line is blank, its line end stays, so the blank line still ends the paragraph.
 * - A control word directly before `%` stays separate from letters on the next line.
 * - `\%` is an escaped percent and `\\%` is a line break followed by a comment.
 * - Raw URL arguments of `\url{...}` and the first `{...}` of `\href{...}{...}` are preserved verbatim
 *   so `%` inside a URL reaches URL validation untouched.
 */
export function stripComments(tex: string, shadowedUrlCmds?: ReadonlySet<string>): string {
  const src = tex.replace(/\r\n?/g, '\n');
  const out: string[] = [];
  const len = src.length;
  let i = 0;
  let atLineStart = true;
  let justEndedControlWord = false;

  while (i < len) {
    if (atLineStart) {
      let p = i;
      while (p < len && (src[p] === ' ' || src[p] === '\t')) p += 1;
      if (p < len && src[p] === '%') {
        while (p < len && src[p] !== '\n') p += 1;
        if (p < len && src[p] === '\n') p += 1;
        i = p;
        continue;
      }
      atLineStart = false;
    }

    const ch = src[i];

    if (ch === '\n') {
      out.push('\n');
      i += 1;
      atLineStart = true;
      justEndedControlWord = false;
      continue;
    }

    if (ch === '%') {
      while (i < len && src[i] === '%') i = skipCommentLine(src, i);
      if (justEndedControlWord && i < len && /[A-Za-z@]/.test(src[i])) {
        out.push(' ');
      }
      justEndedControlWord = false;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 < len && /[A-Za-z@]/.test(src[i + 1])) {
        let j = i + 2;
        while (j < len && /[A-Za-z@]/.test(src[j])) j += 1;
        const name = src.slice(i + 1, j);
        out.push(src.slice(i, j));
        i = j;
        justEndedControlWord = true;

        if ((name === 'url' || name === 'href') && src[i] !== '*' && !shadowedUrlCmds?.has(name)) {
          let k = i;
          let sawNewline = false;
          const between: string[] = [];
          while (k < len) {
            if (src[k] === ' ' || src[k] === '\t') {
              between.push(src[k]);
              k += 1;
            } else if (src[k] === '%') {
              k = skipCommentLine(src, k);
            } else if (src[k] === '\n' && !sawNewline) {
              const afterNl = skipInlineBlanks(src, k + 1);
              if (afterNl < len && src[afterNl] === '\n') break;
              sawNewline = true;
              between.push('\n');
              k += 1;
            } else {
              break;
            }
          }
          if (k < len && src[k] === '{') {
            if (between.length > 0) out.push(between.join(''));
            const end = findGroupEnd(src, k);
            if (end === -1) {
              out.push(src.slice(k));
              i = len;
            } else {
              out.push(src.slice(k, end));
              i = end;
            }
            justEndedControlWord = false;
          }
        }
        continue;
      }

      const end = Math.min(i + 2, len);
      const consumedNewline = i + 1 < len && src[i + 1] === '\n';
      out.push(src.slice(i, end));
      i = end;
      atLineStart = consumedNewline;
      justEndedControlWord = false;
      continue;
    }

    const start = i;
    i += 1;
    while (i < len) {
      const c = src[i];
      if (c === '\n' || c === '%' || c === '\\') break;
      i += 1;
    }
    out.push(src.slice(start, i));
    justEndedControlWord = false;
  }

  return out.join('');
}

/** Whether `\xspace` inserts a space given what follows at `at` in the caller source. */
export function shouldInsertXspace(src: string, at: number): boolean {
  if (at >= src.length) return false;
  const ch = src[at];
  if (ch === ' ' || ch === '\t' || ch === '\n') return false;
  if (XSPACE_SUPPRESS_CHARS.has(ch)) return false;
  if (ch === '\\') {
    XSPACE_SUPPRESS_CMD_RE.lastIndex = at;
    if (XSPACE_SUPPRESS_CMD_RE.exec(src)) return false;
  }
  return true;
}

/** Matches a leading font switch inside `{...}` without swallowing leading spaces or trailing newlines wrongly. */
export function matchLeadingFontSwitch(
  inner: string,
  shadowedMacros: Record<string, unknown> | undefined,
): { name: string; tag: InlineWrapperTag | null; hadLeadingSpace: boolean; body: string } | null {
  const afterLeadingWs = skipArgBlanks(inner, 0);
  if (afterLeadingWs >= inner.length || inner[afterLeadingWs] !== '\\') return null;
  FONT_SWITCH_CMD_RE.lastIndex = afterLeadingWs;
  const m = FONT_SWITCH_CMD_RE.exec(inner);
  if (!m) return null;
  const name = m[1];
  if (!FONT_SWITCH_CMDS.has(name)) return null;
  if (shadowedMacros && Object.hasOwn(shadowedMacros, name)) return null;
  const bodyStart = skipArgBlanks(inner, afterLeadingWs + m[0].length);
  return {
    name,
    tag: FONT_SWITCH_CMDS.get(name) ?? null,
    hadLeadingSpace: afterLeadingWs > 0,
    body: inner.slice(bodyStart),
  };
}

/** Scans already comment-stripped TeX for whole `\Name` control words without matching `\\Name`. */
export function scanCommandNamesFromCleaned(cleaned: string): string[] {
  const names: string[] = [];
  let i = 0;
  while (i < cleaned.length) {
    if (cleaned[i] !== '\\') { i += 1; continue; }
    if (i + 1 < cleaned.length && /[A-Za-z]/.test(cleaned[i + 1])) {
      let j = i + 2;
      while (j < cleaned.length && /[A-Za-z]/.test(cleaned[j])) j += 1;
      names.push(cleaned.slice(i + 1, j));
      i = j;
    } else {
      i += 2;
    }
  }
  return names;
}

/** Scans TeX (stripping comments first) for whole `\Name` control words without matching `\\Name`. */
export function scanCommandNames(text: string): string[] {
  return scanCommandNamesFromCleaned(stripComments(text));
}

/** Normalizes `\mbox` (not followed by `[A-Za-z@]`) to `\text` while respecting `\\` line breaks. */
export function normalizeMathTex(tex: string): string {
  let out = '';
  let i = 0;
  while (i < tex.length) {
    if (tex[i] === '\\') {
      MBOX_RE.lastIndex = i;
      const m = MBOX_RE.exec(tex);
      if (m) {
        out += '\\text';
        i += m[0].length;
        continue;
      }
      out += tex.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += tex[i];
    i += 1;
  }
  return out;
}

/** Finds `\tag` or `\tag*` inside display math while skipping `\\` line breaks. */
export function findDisplayTag(tex: string): string | null {
  let i = 0;
  while (i < tex.length) {
    if (tex[i] === '\\') {
      TAG_RE.lastIndex = i;
      const m = TAG_RE.exec(tex);
      if (m) return m[0];
      i += 2;
      continue;
    }
    i += 1;
  }
  return null;
}

/** Finds `\label`, `\tag`, or `\tag*` inside inline math while skipping `\\` line breaks. */
export function findInlineMathForbidden(tex: string): string | null {
  return findMathCommand(tex, INLINE_MATH_FORBIDDEN_RE);
}

/**
 * Finds `\label`, `\tag`, `\tag*`, `\nonumber` or `\notag` in a macro body. Brought into any math by a
 * macro, the converter cannot strip or number them as it does when they are written out.
 */
export function findMacroMathForbidden(body: string): string | null {
  return findMathCommand(body, MACRO_MATH_FORBIDDEN_RE);
}

function findMathCommand(tex: string, re: RegExp): string | null {
  let i = 0;
  while (i < tex.length) {
    if (tex[i] === '\\') {
      re.lastIndex = i;
      const m = re.exec(tex);
      if (m) return m[0];
      i += 2;
      continue;
    }
    i += 1;
  }
  return null;
}

/** Strips `\label{...}`, `\nonumber`, and `\notag` from display math TeX and normalizes `\mbox` to `\text`. */
export function stripDisplayMathNoise(
  inner: string,
): { ok: true; tex: string } | { ok: false; reason: 'bad-label' | 'unclosed-group'; token: string } {
  let out = '';
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === '\\') {
      DISPLAY_STRIP_RE.lastIndex = i;
      const m = DISPLAY_STRIP_RE.exec(inner);
      if (m) {
        const cmd = m[1];
        i += m[0].length;
        if (cmd === 'label') {
          const at = skipArgBlanks(inner, i);
          if (inner[at] !== '{') return { ok: false, reason: 'bad-label', token: '\\label' };
          const end = findGroupEnd(inner, at);
          if (end === -1) return { ok: false, reason: 'unclosed-group', token: '\\label' };
          i = end;
        }
        continue;
      }
      out += inner.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += inner[i];
    i += 1;
  }
  return { ok: true, tex: normalizeMathTex(out.trim()) };
}

/** Reads a `\begin{...}` or `\end{...}` directive at `at`, returning its delta (+1/-1) and end index, or null. */
export function readEnvDirective(src: string, at: number): { delta: 1 | -1; name: string; end: number } | null {
  BEGIN_END_RE.lastIndex = at;
  const bm = BEGIN_END_RE.exec(src);
  if (!bm) return null;
  const braceAt = skipArgBlanks(src, at + bm[0].length);
  if (src[braceAt] !== '{') return null;
  // An environment name holds no braces: stop at its `}` and give up where a name cannot go,
  // so an unclosed name costs its own length and not a scan to the end of the input.
  for (let i = braceAt + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '}') return { delta: bm[1] === 'begin' ? 1 : -1, name: src.slice(braceAt + 1, i).trim(), end: i + 1 };
    if (ch === '{' || ch === '\\' || ch === '%' || ch === '\n') return null;
  }
  return null;
}

/**
 * Splits an `align` or `gather` body into top-level rows on `\\`, keeping a trailing empty row
 * because LaTeX numbers trailing empty rows in unstarred `align` and `gather`.
 */
export function splitTopLevelRows(
  body: string,
): { ok: true; rows: string[] } | { ok: false; reason: 'unclosed-opt'; token: string } {
  const rows: string[] = [];
  let rowStart = 0;
  let envDepth = 0;
  let braceDepth = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === '\\') {
      if (i + 1 < body.length && body[i + 1] === '\\') {
        if (envDepth === 0 && braceDepth === 0) {
          rows.push(body.slice(rowStart, i));
          let after = i + 2;
          if (body[after] === '*') after += 1;
          // amsmath reads the optional argument only when the bracket touches `\\` or its `*`.
          if (body[after] === '[') {
            const optEnd = findGroupEnd(body, after);
            if (optEnd === -1) return { ok: false, reason: 'unclosed-opt', token: '\\\\' };
            after = optEnd;
          }
          rowStart = after;
          i = after;
          continue;
        }
        i += 2;
        continue;
      }
      const dir = readEnvDirective(body, i);
      if (dir) {
        envDepth = Math.max(0, envDepth + dir.delta);
        i = dir.end;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    i += 1;
  }
  rows.push(body.slice(rowStart));
  return { ok: true, rows };
}

/**
 * Drops a trailing top-level `\\` (plus a touching `*`/`[...]`) when nothing but whitespace follows it.
 * Returns null at the first `[` that never closes: amsmath cannot read it, and scanning on from each one
 * would cost the rest of the input every time.
 */
export function stripTrailingEmptyMathRow(tex: string): string | null {
  let lastBreakStart = -1;
  let lastBreakAfter = -1;
  let envDepth = 0;
  let braceDepth = 0;
  let i = 0;
  while (i < tex.length) {
    const ch = tex[i];
    if (ch === '\\') {
      if (i + 1 < tex.length && tex[i + 1] === '\\') {
        if (envDepth === 0 && braceDepth === 0) {
          let after = i + 2;
          if (tex[after] === '*') after += 1;
          if (tex[after] === '[') {
            const optEnd = findGroupEnd(tex, after);
            if (optEnd === -1) return null;
            after = optEnd;
          }
          lastBreakStart = i;
          lastBreakAfter = after;
          i = after;
          continue;
        }
        i += 2;
        continue;
      }
      const dir = readEnvDirective(tex, i);
      if (dir) {
        envDepth = Math.max(0, envDepth + dir.delta);
        i = dir.end;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    i += 1;
  }
  if (lastBreakStart !== -1 && tex.slice(lastBreakAfter).trim() === '') {
    return tex.slice(0, lastBreakStart).trimEnd();
  }
  return tex;
}

/**
 * Environments where amsmath owns `\\`: it reads `[` as the optional argument only when the bracket touches
 * `\\` or its `*` (`\new@ifnextchar` does not skip blanks), so a detached bracket starts the next row. In any
 * other environment inside math (`array`) the kernel's `\\` skips blanks and reads the bracket as spacing.
 */
const AMSMATH_ROW_ENVS = new Set([
  'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
  'aligned', 'alignedat', 'gathered', 'split', 'cases', 'subarray',
  'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix',
]);

/**
 * The first row break in math that the formula engine reads differently from TeX, or null:
 * - `\\*`: TeX drops the star (it only forbids a page break), the engine prints it;
 * - a `\\` followed by blanks and a bracket, inside an environment with rows: the kernel (`array`) reads any
 *   such bracket as spacing or stops with an error, so every one is refused; amsmath prints it as a row, so only
 *   one holding a TeX dimension, which an engine may read as spacing, is refused.
 * `env` names the environment whose body `tex` is, or null for math delimiters; nested environments are tracked.
 */
export function findMisreadRowBreak(tex: string, env: string | null): { token: string; detail: string } | null {
  type Owner = 'amsmath' | 'kernel' | null;
  const outer: Owner = env !== null && AMSMATH_ROW_ENVS.has(env) ? 'amsmath' : null;
  const owners: Owner[] = [];
  let i = 0;
  while (i < tex.length) {
    if (tex[i] !== '\\') { i += 1; continue; }
    if (tex[i + 1] === '\\') {
      const after = i + 2;
      if (tex[after] === '*') return { token: '\\\\*', detail: 'a starred row break' };
      const owner = owners.length > 0 ? owners[owners.length - 1] : outer;
      if (owner !== null && isBlankChar(tex[after])) {
        const open = skipArgBlanks(tex, after);
        if (tex[open] === '[' && (owner === 'kernel' || bracketHoldsDimension(tex, open))) {
          return {
            token: '\\\\',
            detail: owner === 'amsmath' ? 'a bracket after a blank is a row in amsmath' : 'a bracket after a blank is spacing in array',
          };
        }
      }
      i += 2;
      continue;
    }
    const dir = readEnvDirective(tex, i);
    if (dir) {
      if (dir.delta === 1) owners.push(AMSMATH_ROW_ENVS.has(dir.name) ? 'amsmath' : 'kernel');
      else owners.pop();
      i = dir.end;
      continue;
    }
    i += 2;
  }
  return null;
}

function isBlankChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n';
}

/**
 * Whether the bracket at `open` closes before any other bracket or brace and holds a TeX dimension. Stopping
 * at the next `[` keeps the scans of successive brackets apart, so a run of them costs linear time.
 */
function bracketHoldsDimension(tex: string, open: number): boolean {
  for (let j = open + 1; j < tex.length; j += 1) {
    const ch = tex[j];
    if (ch === '\\') { j += 1; continue; }
    if (ch === '[' || ch === '{' || ch === '}') return false;
    if (ch === ']') return TEX_DIMEN_RE.test(tex.slice(open + 1, j).trim());
  }
  return false;
}

/** Whether a display-math row contains a top-level `\nonumber` or `\notag`. */
export function rowHasNoNumber(row: string): boolean {
  let envDepth = 0;
  let braceDepth = 0;
  let i = 0;
  while (i < row.length) {
    const ch = row[i];
    if (ch === '\\') {
      if (envDepth === 0 && braceDepth === 0) {
        NONUMBER_RE.lastIndex = i;
        if (NONUMBER_RE.exec(row)) return true;
      }
      const dir = readEnvDirective(row, i);
      if (dir) {
        envDepth = Math.max(0, envDepth + dir.delta);
        i = dir.end;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    i += 1;
  }
  return false;
}

/** Finds the matching `\end{env}` starting at `from`, tracking nested `\begin{env}...\end{env}` without dynamic RegExp. */
export function findMatchingEnd(src: string, env: string, from: number): { endStart: number; endAfter: number } | null {
  let depth = 1;
  let i = from;
  while (i < src.length) {
    if (src[i] !== '\\') { i += 1; continue; }
    const dir = readEnvDirective(src, i);
    if (dir) {
      if (dir.name === env) {
        depth += dir.delta;
        if (depth === 0) return { endStart: i, endAfter: dir.end };
      }
      i = dir.end;
      continue;
    }
    i += 2;
  }
  return null;
}

/**
 * Finds a closing `\)` or `\]` while skipping escaped characters (so `\\)` does not close `\(`),
 * refusing a blank line inside, which TeX reads as a paragraph end in math mode.
 */
export function findEscapedMathClose(src: string, from: number, closeSecondChar: ')' | ']'): number {
  let i = from;
  while (i < src.length) {
    if (src[i] === '\\') {
      if (i + 1 < src.length && src[i + 1] === closeSecondChar) return i;
      i += 2;
      continue;
    }
    if (src[i] === '\n' && src[skipInlineBlanks(src, i + 1)] === '\n') return -1;
    i += 1;
  }
  return -1;
}

/** Whether `text` holds a blank line outside escaped characters (TeX reads one as a paragraph end). */
export function hasBlankLine(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] === '\n' && text[skipInlineBlanks(text, i + 1)] === '\n') return true;
    i += 1;
  }
  return false;
}

/** Finds a closing `$$`, refusing blank lines inside `$$...$$` so unclosed delimiters cannot bridge paragraphs. */
export function findDoubleDollarClose(src: string, from: number): number {
  let i = from;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '$' && src[i + 1] === '$') return i;
    if (ch === '\n') {
      const next = skipInlineBlanks(src, i + 1);
      if (src[next] === '\n') return -1;
    }
    i += 1;
  }
  return -1;
}

export function findInlineDollarClose(src: string, from: number): number {
  let i = from;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '$') return i;
    if (ch === '\n') {
      const next = skipInlineBlanks(src, i + 1);
      if (src[next] === '\n') return -1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Reads an accent target (braced group, `\i`/`\j`, or single Unicode letter) after an accent command,
 * allowing at most one single line break before the target and refusing `\i`/`\j` accents with no
 * precomposed Unicode character.
 */
export function readAccentTarget(
  src: string,
  from: number,
  mark: string,
): { ok: true; text: string; next: number } | { ok: false; reason: 'unclosed-group' | 'bad-accent' } {
  const at = skipArgBlanks(src, from);
  if (at >= src.length) return { ok: false, reason: 'bad-accent' };
  if (src[at] === '{') {
    const end = findGroupEnd(src, at);
    if (end === -1) return { ok: false, reason: 'unclosed-group' };
    const inner = src.slice(at + 1, end - 1).trim();
    const dotless = /^\\([ij])(?:\s*\{\s*\})?$/.exec(inner);
    if (dotless) {
      const composed = `${dotless[1]}${mark}`.normalize('NFC');
      if (Array.from(composed).length !== 1) return { ok: false, reason: 'bad-accent' };
      return { ok: true, text: composed, next: end };
    }
    const chars = Array.from(inner);
    if (chars.length === 1 && /\p{L}/u.test(chars[0])) {
      return { ok: true, text: `${chars[0]}${mark}`.normalize('NFC'), next: end };
    }
    return { ok: false, reason: 'bad-accent' };
  }
  if (src[at] === '\\') {
    DOTLESS_CMD_RE.lastIndex = at;
    const cm = DOTLESS_CMD_RE.exec(src);
    if (cm) {
      const composed = `${cm[1]}${mark}`.normalize('NFC');
      if (Array.from(composed).length !== 1) return { ok: false, reason: 'bad-accent' };
      let next = at + cm[0].length;
      if (src.startsWith('{}', next)) next += 2;
      else next = skipArgBlanks(src, next);
      return { ok: true, text: composed, next };
    }
    return { ok: false, reason: 'bad-accent' };
  }
  const cp = src.codePointAt(at);
  if (cp === undefined) return { ok: false, reason: 'bad-accent' };
  const ch = String.fromCodePoint(cp);
  if (/\p{L}/u.test(ch)) return { ok: true, text: `${ch}${mark}`.normalize('NFC'), next: at + ch.length };
  return { ok: false, reason: 'bad-accent' };
}
