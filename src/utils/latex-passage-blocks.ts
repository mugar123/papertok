// Strict whitelist converter from a LaTeX passage to Reader Block[] (+ Note[]).
// Every construct is either converted with PDF-equivalent output or refused with a reason and token.
import type { Block, Inline, Note } from './full-text.ts';
import { safeExternalUrl } from './external-url.ts';
import {
  AUTHOR_CITES,
  BARE_CITES,
  BRACKET_CITES,
  CMD_RE,
  DISPLAY_MATH_ENVS,
  ESCAPED_SYMBOLS,
  FONT_ARG_CMDS,
  ITEM_RE,
  LETTER_ACCENTS,
  LIST_ENVS,
  MACRO_TOKEN_CMD_RE,
  MAX_EXPANDED_CHARS,
  MAX_LATEX_BYTES,
  MAX_MACRO_DEPTH,
  MAX_MACRO_EXPANSIONS,
  MAX_NESTING_DEPTH,
  MAX_USED_MACRO_DEPTH,
  MAX_USED_MACROS,
  REF_CMD_NAMES,
  RUNIN_HEADINGS,
  SECTION_LEVELS,
  SPECIAL_LETTERS,
  SYMBOL_ACCENTS,
  TEX_DIMEN_RE,
  TEXT_SYMBOLS,
  UNSAFE_URL_CHAR_RE,
  findDoubleDollarClose,
  findDisplayTag,
  findEscapedMathClose,
  findGroupEnd,
  findInlineDollarClose,
  findInlineMathForbidden,
  findMacroMathForbidden,
  findMatchingEnd,
  findMisreadRowBreak,
  hasBlankLine,
  matchLeadingFontSwitch,
  normalizeMathTex,
  readAccentTarget,
  readEnvDirective,
  rowHasNoNumber,
  scanCommandNames,
  scanCommandNamesFromCleaned,
  shouldInsertXspace,
  skipArgBlanks,
  skipInlineBlanks,
  splitTopLevelRows,
  stripComments,
  stripDisplayMathNoise,
  stripTrailingEmptyMathRow,
} from './latex-passage-scan.ts';

export type PreambleMacro = { args: number; body: string };
export type PassageTarget = { target: string; text: string };
export type PassageFootnote = { id: string; label: string };
export type PassageHeadingMeta = { id?: string; label?: string; level: number };
export type PassageEquationMeta = { id?: string; label: string };

export type ReferenceCommand = 'ref' | 'eqref' | 'cref' | 'Cref' | 'autoref' | 'hyperlink';

export type LatexRefusalReason =
  | 'input-too-large'
  | 'macro-depth'
  | 'macro-expansions'
  | 'macro-arg-missing'
  | 'nesting-depth'
  | 'unclosed-group'
  | 'unclosed-opt'
  | 'stray-brace'
  | 'unescaped-special'
  | 'dangling-backslash'
  | 'unclosed-math'
  | 'display-math-in-inline'
  | 'math-render'
  | 'math-declined'
  | 'multi-numbered-equation'
  | 'equation-count-mismatch'
  | 'heading-in-inline'
  | 'heading-count-mismatch'
  | 'list-in-inline'
  | 'empty-list'
  | 'unsupported-list-opt'
  | 'unsupported-item-opt'
  | 'bad-accent'
  | 'bad-label'
  | 'bad-arg'
  | 'bad-begin'
  | 'empty-cite'
  | 'unresolved-cite'
  | 'unsupported-author-cite'
  | 'empty-ref'
  | 'unresolved-ref'
  | 'footnote-count-mismatch'
  | 'unsupported-footnote-opt'
  | 'unsafe-url'
  | 'block-in-inline'
  | 'unclosed-env'
  | 'stray-end-env'
  | 'unknown-env'
  | 'unknown-cmd'
  | 'unknown-symbol-cmd';

export type MathCheckResult =
  | { ok: true }
  | { ok: false; reason: 'math-declined' | 'math-render'; token: string; detail?: string };

export type MathCheck = (tex: string, display: boolean, mathMacros?: Record<string, string>) => MathCheckResult;

export type LatexPassageContext = {
  macros?: Record<string, PreambleMacro>;
  opaque?: readonly string[];
  citations?: Record<string, PassageTarget>;
  labels?: Record<string, PassageTarget>;
  footnotes?: PassageFootnote[];
  headings?: PassageHeadingMeta[];
  equations?: PassageEquationMeta[];
  checkMath?: MathCheck;
  /** Match before normalizing TeX, since normalization can erase a change of command or label. */
  publishedFormula?: (source: string, display: boolean) => { mathml: string; tex?: string } | undefined;
};

export type LatexPassageResult =
  | { ok: true; blocks: Block[]; notes: Note[] }
  | { ok: false; reason: LatexRefusalReason; token: string; detail?: string };

const OPAQUE_DETAIL = 'defined by the paper in a form the app cannot read';

const UNESCAPED_SPECIALS = new Set(['&', '#', '^', '_', '<', '>', '|']);

/** Commands that set an upright shape, which the block model cannot show inside emphasis. */
const UPRIGHT_CMDS = new Set(['textup', 'textnormal', 'upshape', 'normalfont']);
const UPRIGHT_IN_EMPHASIS = 'upright inside emphasis';

/** Commands that set a medium series, which the block model cannot show inside bold. */
const MEDIUM_CMDS = new Set(['textnormal', 'normalfont', 'textmd', 'mdseries']);
const MEDIUM_IN_BOLD = 'medium inside bold';

/** Commands that leave the typewriter family, which the block model cannot show inside code. */
const ROMAN_CMDS = new Set(['textrm', 'textnormal', 'normalfont', 'rmfamily', 'textsf', 'sffamily']);
const ROMAN_IN_TYPEWRITER = 'roman inside typewriter';

/**
 * Old-style switches: in the standard classes each is `\normalfont` plus one attribute, so it resets family,
 * series and shape together. The block model cannot undo an enclosing emphasis, bold or typewriter font.
 */
const OLD_STYLE_SWITCHES = new Set(['rm', 'sf', 'tt', 'bf', 'it', 'sl', 'sc']);
const OLD_STYLE_INSIDE_FONT = 'old-style font switch inside another font';

/** Vertical skips: accepted in vertical mode before a paragraph or block, where they print nothing. */
const VERTICAL_SKIP_CMDS = new Set(['smallskip', 'medskip', 'bigskip']);

const SPECIAL_TEXT_CHARS = new Set([
  '\n', ' ', '\t', '~', '-', '`', "'", '"', '?', '!', '$', '{', '}', '\\',
  '&', '#', '^', '_', '<', '>', '|',
]);

class Refusal extends Error {
  readonly reason: LatexRefusalReason;
  readonly token: string;
  readonly detail?: string;

  constructor(reason: LatexRefusalReason, token: string, detail?: string) {
    super(detail ? `${reason}: ${token} (${detail})` : `${reason}: ${token}`);
    this.reason = reason;
    this.token = token;
    this.detail = detail;
  }
}

function isReferenceCommand(name: string): name is ReferenceCommand {
  return REF_CMD_NAMES.has(name);
}

/** Key for `context.labels`, binding a reference command (without `\` or `*`) and a label. */
export function labelKey(command: ReferenceCommand, label: string): string {
  return `${command}:${label}`;
}

/** The highest parameter `#n` in a macro body, 0 if none; `##` is a literal `#`, and so is `\#`, as in TeX. */
function highestParameter(body: string): number {
  let highest = 0;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '\\') {
      i += 1;
      continue;
    }
    if (body[i] !== '#') continue;
    const next = body[i + 1];
    if (next >= '1' && next <= '9') highest = Math.max(highest, Number(next));
    i += 1;
  }
  return highest;
}

/** A macro body without the command `\xspace`, read token by token: `\\xspace` is a line break and the letters `xspace`. */
function withoutXspace(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== '\\') {
      out += body[i];
      continue;
    }
    if (body.startsWith('\\xspace', i) && !/[A-Za-z@]/.test(body[i + 7] ?? '')) {
      i += 6;
      continue;
    }
    out += body.slice(i, i + 2);
    i += 1;
  }
  return out;
}

/**
 * Builds a math-macro table (`Record<'\\name', string>`) for Temml/KaTeX from preamble macros.
 * The engines take a macro's arity from the highest `#n` in its body, so a macro whose body does not use
 * exactly its declared arguments is left out: the formula then fails its check instead of being drawn wrong.
 */
export function mathMacrosFrom(macros: Record<string, PreambleMacro> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!macros) return out;
  const keepMbox = Object.hasOwn(macros, 'mbox');
  for (const name of Object.keys(macros)) {
    const def = macros[name];
    if (!def || typeof def.body !== 'string') continue;
    let cleanBody = stripComments(def.body);
    if (highestParameter(cleanBody) !== def.args) continue;
    if (cleanBody.includes('@')) continue;
    cleanBody = withoutXspace(cleanBody);
    const trimmed = cleanBody.trim();
    const em = /^\\ensuremath\s*\{/.exec(trimmed);
    if (em) {
      const openBrace = em[0].length - 1;
      if (findGroupEnd(trimmed, openBrace) === trimmed.length) {
        cleanBody = trimmed.slice(openBrace + 1, trimmed.length - 1);
      }
    }
    if (!keepMbox) cleanBody = normalizeMathTex(cleanBody);
    out[`\\${name}`] = cleanBody;
  }
  return out;
}

/**
 * The preamble macros used in `sources` and transitively by their bodies, bounded to 8 levels and
 * 1,024 entries; `truncated` when a bound left one of `macros` that they use uncollected.
 */
function collectUsedMacros(
  sources: string[],
  macros: Record<string, PreambleMacro> | undefined,
): { used: Record<string, PreambleMacro>; truncated: boolean } {
  const result: Record<string, PreambleMacro> = {};
  if (!macros) return { used: result, truncated: false };
  let count = 0;
  let truncated = false;
  let frontier: string[] = [];
  const uncollected = (name: string) => Object.hasOwn(macros, name) && !Object.hasOwn(result, name);

  const collectFrom = (text: string, nextFrontier: string[]) => {
    for (const name of scanCommandNames(text)) {
      if (!uncollected(name)) continue;
      if (count >= MAX_USED_MACROS) {
        truncated = true;
        return;
      }
      const def = macros[name];
      result[name] = def;
      count += 1;
      nextFrontier.push(def.body);
    }
  };

  for (const src of sources) {
    if (truncated) break;
    collectFrom(src, frontier);
  }

  for (let level = 1; level <= MAX_USED_MACRO_DEPTH && frontier.length > 0 && !truncated; level += 1) {
    const nextFrontier: string[] = [];
    for (const body of frontier) {
      if (truncated) break;
      collectFrom(body, nextFrontier);
    }
    frontier = nextFrontier;
  }
  // Past the deepest level, a body still names one of the paper's macros.
  if (frontier.some(body => scanCommandNames(body).some(uncollected))) truncated = true;

  return { used: result, truncated };
}

/**
 * Collects the preamble macros used in `sources` and transitively by their bodies (bounded to 8
 * levels and 1,024 entries). Null when a bound leaves one of `macros` that they use uncollected:
 * dropped, a paper's redefinition of a built-in command would fall back to the built-in.
 */
export function usedPreambleMacros(
  sources: string[],
  macros: Record<string, PreambleMacro> | undefined,
): Record<string, PreambleMacro> | null {
  const { used, truncated } = collectUsedMacros(sources, macros);
  return truncated ? null : used;
}

/** Finds the first opaque command name referenced in `cleaned` or transitively in the macros it uses, or null. */
function findOpaqueCommand(
  cleaned: string,
  macros: Record<string, PreambleMacro> | undefined,
  opaqueSet: ReadonlySet<string>,
): string | null {
  for (const name of scanCommandNamesFromCleaned(cleaned)) {
    if (opaqueSet.has(name)) return name;
  }
  if (!macros) return null;
  // What a bound leaves out is refused where the record is planned (`usedPreambleMacros`); the names read here are those collected.
  const { used } = collectUsedMacros([cleaned], macros);
  for (const key of Object.keys(used)) {
    const def = used[key];
    if (typeof def.body !== 'string') continue;
    for (const name of scanCommandNames(def.body)) {
      if (opaqueSet.has(name)) return name;
    }
  }
  return null;
}

/** Merges adjacent text inlines. */
function tidyInlines(items: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const item of items) {
    if (item.t === 'text') {
      if (!item.text) continue;
      const last = out.at(-1);
      if (last?.t === 'text') last.text += item.text;
      else out.push({ t: 'text', text: item.text });
    } else {
      out.push(item);
    }
  }
  return out;
}

function isBlankCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10;
}

function hasNonBlank(text: string): boolean {
  for (let k = 0; k < text.length; k += 1) {
    if (!isBlankCode(text.charCodeAt(k))) return true;
  }
  return false;
}

function isTexLetter(ch: string | undefined): boolean {
  return ch !== undefined && /^[A-Za-z@]$/.test(ch);
}

function startsWithLetter(text: string): boolean {
  return isTexLetter(text[0]);
}

/** Whether `text` ends with a control word (a backslash, not itself escaped, followed by letters). */
function endsWithControlWord(text: string): boolean {
  let i = text.length;
  while (i > 0 && isTexLetter(text[i - 1])) i -= 1;
  if (i === text.length || i === 0 || text[i - 1] !== '\\') return false;
  let slashes = 0;
  for (let k = i - 1; k >= 0 && text[k] === '\\'; k -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function insideFont(opts: ParseOpts): boolean {
  return opts.inEmphasis || opts.inStrong || opts.inCode;
}

/** Trims outer blanks with index loops: a trailing-blank regex backtracks quadratically on long inner runs. */
function trimInlines(items: Inline[]): Inline[] {
  const out = tidyInlines(items);
  if (out.length && out[0].t === 'text') {
    const text = out[0].text;
    let start = 0;
    while (start < text.length && isBlankCode(text.charCodeAt(start))) start += 1;
    out[0].text = text.slice(start);
    if (!out[0].text) out.shift();
  }
  const last = out.at(-1);
  if (last?.t === 'text') {
    const text = last.text;
    let end = text.length;
    while (end > 0 && isBlankCode(text.charCodeAt(end - 1))) end -= 1;
    last.text = text.slice(0, end);
    if (!last.text) out.pop();
  }
  return out;
}

type QuoteState = { openDoubleQuote: boolean };

type ParseOpts = {
  nestingDepth: number;
  macroDepth: number;
  inlineOnly: boolean;
  keepOuterSpaces: boolean;
  inList: boolean;
  inFootnote: boolean;
  inEmphasis: boolean;
  /** Inside `\textbf`, `{\bf …}` or another command that sets bold. */
  inStrong: boolean;
  /** Inside `\texttt` or `{\tt …}`: typewriter fonts have no dash or double-quote ligatures. */
  inCode: boolean;
  /**
   * Whether a `\xspace` that ends this source adds a space. Only a macro body inherits the answer from
   * what follows its call; the end of any other source is a closing brace or the end of the passage.
   */
  xspaceAtEnd: boolean;
  quoteState: QuoteState;
};

/**
 * Single owner for inline text buffering, O(1) space collapsing, quote state, and flushing.
 * Tracking `endsWithSpace` avoids reading back the accumulated string and keeps prose linear time.
 */
class InlineAccumulator {
  private readonly items: Inline[] = [];
  private readonly textChunks: string[] = [];
  private endsWithSpace = false;
  private started = false;
  readonly quoteState: QuoteState;

  constructor(quoteState: QuoteState) {
    this.quoteState = quoteState;
  }

  private flushText(): void {
    if (this.textChunks.length === 0) return;
    const text = this.textChunks.length === 1 ? this.textChunks[0] : this.textChunks.join('');
    this.textChunks.length = 0;
    if (text) this.items.push({ t: 'text', text });
  }

  /** Whether anything other than collapsible spaces went into the current paragraph. */
  hasContent(): boolean {
    return this.started;
  }

  pushText(text: string): void {
    if (!text) return;
    this.started = true;
    this.textChunks.push(text);
    this.endsWithSpace = text.charCodeAt(text.length - 1) === 32;
  }

  pushSpace(): void {
    if (this.endsWithSpace) return;
    this.textChunks.push(' ');
    this.endsWithSpace = true;
  }

  pushInline(inline: Inline): void {
    if (inline.t === 'text') {
      this.pushCollapsedText(inline.text);
      return;
    }
    this.flushText();
    this.items.push(inline);
    this.started = true;
    this.endsWithSpace = false;
  }

  pushInlines(inlines: Inline[]): void {
    for (const inline of inlines) {
      this.pushInline(inline);
    }
  }

  private pushCollapsedText(raw: string): void {
    if (!raw) return;
    const text = this.endsWithSpace && raw.charCodeAt(0) === 32 ? raw.slice(1) : raw;
    if (!text) return;
    if (hasNonBlank(text)) this.started = true;
    this.textChunks.push(text);
    this.endsWithSpace = text.charCodeAt(text.length - 1) === 32;
  }

  take(keepOuterSpaces: boolean): Inline[] {
    this.flushText();
    const out = keepOuterSpaces ? tidyInlines(this.items) : trimInlines(this.items);
    this.items.length = 0;
    this.endsWithSpace = false;
    this.started = false;
    return out;
  }
}

/**
 * Converts a LaTeX passage to Reader `Block[]` and `Note[]` under a strict whitelist.
 * Never throws: any unsupported construct, limit breach, or syntax error returns a refusal.
 */
export function latexPassageToBlocks(latex: string, context?: LatexPassageContext): LatexPassageResult {
  if (latex.length > MAX_LATEX_BYTES || new TextEncoder().encode(latex).length > MAX_LATEX_BYTES) {
    return { ok: false, reason: 'input-too-large', token: 'input' };
  }

  const macros = context?.macros;
  const shadowedUrlCmds = macros
    ? new Set(['url', 'href'].filter(name => Object.hasOwn(macros, name)))
    : undefined;
  const cleaned = stripComments(latex, shadowedUrlCmds);

  if (context?.opaque && context.opaque.length > 0) {
    const opaqueSet = new Set(context.opaque);
    const hit = findOpaqueCommand(cleaned, macros, opaqueSet);
    if (hit !== null) {
      return { ok: false, reason: 'unknown-cmd', token: `\\${hit}`, detail: OPAQUE_DETAIL };
    }
  }

  const mathMacrosRaw = macros ? mathMacrosFrom(macros) : undefined;
  const mathMacros = mathMacrosRaw && Object.keys(mathMacrosRaw).length > 0 ? mathMacrosRaw : undefined;
  const citations = context?.citations ?? {};
  const labels = context?.labels ?? {};
  const origFootnotes = context?.footnotes ?? [];
  const origHeadings = context?.headings ?? [];
  const origEquations = context?.equations ?? [];
  const checkMath = context?.checkMath;

  const collectedNotes: Note[] = [];
  let footnoteIdx = 0;
  let headingIdx = 0;
  let equationIdx = 0;
  let macroExpansions = 0;
  let expandedChars = 0;
  const strippedBodies = new Map<string, string>();
  const mathForbiddenByMacro = new Map<string, string | null>();

  /** A macro's body with its comments stripped, computed once per macro. */
  function strippedBody(name: string, def: PreambleMacro): string {
    let body = strippedBodies.get(name);
    if (body === undefined) {
      body = stripComments(def.body, shadowedUrlCmds);
      strippedBodies.set(name, body);
    }
    return body;
  }

  /** The first `\label`, `\tag`, `\nonumber` or `\notag` a paper macro used in `tex` brings into math, at any depth. */
  function mathForbiddenThroughMacros(tex: string): string | null {
    if (!macros) return null;
    for (const name of scanCommandNamesFromCleaned(tex)) {
      if (!Object.hasOwn(macros, name)) continue;
      let hit = mathForbiddenByMacro.get(name);
      if (hit === undefined) {
        // Marked first, so a macro that calls itself ends the walk instead of looping.
        mathForbiddenByMacro.set(name, null);
        const def = macros[name];
        const body = typeof def.body === 'string' ? strippedBody(name, def) : '';
        hit = findMacroMathForbidden(body) ?? mathForbiddenThroughMacros(body);
        mathForbiddenByMacro.set(name, hit);
      }
      if (hit !== null) return hit;
    }
    return null;
  }

  /** Refuses a row break in math that the formula engine would print differently from TeX. */
  function refuseMisreadRowBreak(tex: string, env: string | null): void {
    const hit = findMisreadRowBreak(tex, env);
    if (hit) throw new Refusal('bad-arg', hit.token, hit.detail);
  }

  function verifiedFormula(tex: string, display: boolean, source: string) {
    const published = context?.publishedFormula?.(source, display);
    if (published) return published;
    const formula = { mathml: '', tex };
    if (!checkMath) return formula;
    let res: MathCheckResult;
    try {
      res = checkMath(tex, display, mathMacros);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Refusal('math-render', 'math-error', detail.slice(0, 80));
    }
    if (!res.ok) {
      throw new Refusal(res.reason, res.token, res.detail);
    }
    return formula;
  }

  function consumeNumberedEquation(token: string): { id?: string; label: string } {
    const orig = origEquations[equationIdx++];
    if (!orig) throw new Refusal('equation-count-mismatch', token);
    return orig.id !== undefined ? { id: orig.id, label: orig.label } : { label: orig.label };
  }

  function validateRawUrl(rawUrl: string): string {
    if (UNSAFE_URL_CHAR_RE.test(rawUrl)) {
      throw new Refusal('unsafe-url', rawUrl.slice(0, 60));
    }
    const href = safeExternalUrl(rawUrl);
    if (!href) throw new Refusal('unsafe-url', rawUrl.slice(0, 60));
    return href;
  }

  function emitInlineMath(rawInner: string, acc: InlineAccumulator, delimiter: string): void {
    const forbidden = findInlineMathForbidden(rawInner) ?? mathForbiddenThroughMacros(rawInner);
    if (forbidden) throw new Refusal('math-render', forbidden);
    refuseMisreadRowBreak(rawInner, null);
    const tex = normalizeMathTex(rawInner.trim());
    acc.pushInline({ t: 'math', ...verifiedFormula(tex, false, delimiter + rawInner) });
  }

  function emitDisplayMathDelimiter(
    rawInner: string,
    token: string,
    inlineOnly: boolean,
    flushParagraph: (forcePendingRunIn?: boolean) => void,
    blocks: Block[],
  ): void {
    if (inlineOnly) throw new Refusal('display-math-in-inline', token);
    const tagToken = findDisplayTag(rawInner) ?? mathForbiddenThroughMacros(rawInner);
    if (tagToken) throw new Refusal('math-render', tagToken);
    refuseMisreadRowBreak(rawInner, null);
    const stripRes = stripDisplayMathNoise(rawInner);
    if (!stripRes.ok) throw new Refusal(stripRes.reason, stripRes.token);
    const formula = verifiedFormula(stripRes.tex, true, token + rawInner);
    flushParagraph(true);
    blocks.push({ t: 'equation', ...formula });
  }

  function emitDisplayMathEnv(
    env: string,
    body: string,
    inlineOnly: boolean,
    flushParagraph: (forcePendingRunIn?: boolean) => void,
    blocks: Block[],
  ): void {
    if (inlineOnly) throw new Refusal('display-math-in-inline', env);
    if (hasBlankLine(body)) throw new Refusal('unclosed-math', env);
    const tagToken = findDisplayTag(body) ?? mathForbiddenThroughMacros(body);
    if (tagToken) throw new Refusal('math-render', tagToken);

    const isStarredEnv = env.endsWith('*');
    const baseEnv = isStarredEnv ? env.slice(0, -1) : env;
    refuseMisreadRowBreak(body, env);
    let numberedRows = 0;

    if (!isStarredEnv) {
      if (baseEnv === 'align' || baseEnv === 'gather') {
        if (body.trim() === '') throw new Refusal('math-render', env);
        const rowSplit = splitTopLevelRows(body);
        if (!rowSplit.ok) throw new Refusal(rowSplit.reason, rowSplit.token);
        numberedRows = rowSplit.rows.filter(row => !rowHasNoNumber(row)).length;
        if (numberedRows >= 2) throw new Refusal('multi-numbered-equation', env);
      } else {
        numberedRows = rowHasNoNumber(body) ? 0 : 1;
      }
    }

    const stripRes = stripDisplayMathNoise(body);
    if (!stripRes.ok) throw new Refusal(stripRes.reason, stripRes.token);
    let stripped = stripRes.tex;
    if (!isStarredEnv && (baseEnv === 'align' || baseEnv === 'gather') && stripped === '') {
      throw new Refusal('math-render', env);
    }
    if (isStarredEnv && (baseEnv === 'align' || baseEnv === 'gather')) {
      const withoutTrailingRow = stripTrailingEmptyMathRow(stripped);
      if (withoutTrailingRow === null) throw new Refusal('unclosed-opt', '\\\\');
      stripped = withoutTrailingRow;
    }

    let finalTex = stripped;
    if (baseEnv === 'align') finalTex = `\\begin{aligned}\n${stripped}\n\\end{aligned}`;
    else if (baseEnv === 'gather') finalTex = `\\begin{gathered}\n${stripped}\n\\end{gathered}`;
    else if (baseEnv === 'multline') finalTex = `\\begin{multline*}\n${stripped}\n\\end{multline*}`;

    const formula = verifiedFormula(finalTex, true, env + ':' + body);
    const meta = numberedRows === 1 ? consumeNumberedEquation(env) : {};
    flushParagraph(true);
    blocks.push({ t: 'equation', ...meta, ...formula });
  }

  function parseInlineString(src: string, opts: ParseOpts, xspaceAtEnd = false): Inline[] {
    const blocks = parseBlocks(src, { ...opts, inlineOnly: true, xspaceAtEnd });
    if (blocks.length === 0) return [];
    if (blocks.length === 1 && blocks[0].t === 'p') return blocks[0].children;
    throw new Refusal('block-in-inline', blocks[0].t);
  }

  function parseBraceGroup(src: string, openAt: number, acc: InlineAccumulator, opts: ParseOpts): number {
    const end = findGroupEnd(src, openAt);
    if (end === -1) throw new Refusal('unclosed-group', '{');
    const inner = src.slice(openAt + 1, end - 1);
    if (inner === '') return end;

    const sw = matchLeadingFontSwitch(inner, macros);
    if (sw) {
      if (sw.hadLeadingSpace) acc.pushSpace();
      if (OLD_STYLE_SWITCHES.has(sw.name) && insideFont(opts)) {
        throw new Refusal('unknown-cmd', `\\${sw.name}`, OLD_STYLE_INSIDE_FONT);
      }
      if (sw.tag === 'em' && opts.inEmphasis) {
        throw new Refusal('unknown-cmd', `\\${sw.name}`, 'nested emphasis');
      }
      if (opts.inEmphasis && UPRIGHT_CMDS.has(sw.name)) {
        throw new Refusal('unknown-cmd', `\\${sw.name}`, UPRIGHT_IN_EMPHASIS);
      }
      if (opts.inStrong && MEDIUM_CMDS.has(sw.name)) {
        throw new Refusal('unknown-cmd', `\\${sw.name}`, MEDIUM_IN_BOLD);
      }
      if (opts.inCode && ROMAN_CMDS.has(sw.name)) {
        throw new Refusal('unknown-cmd', `\\${sw.name}`, ROMAN_IN_TYPEWRITER);
      }
      const kids = parseInlineString(sw.body, {
        ...opts,
        nestingDepth: opts.nestingDepth + 1,
        keepOuterSpaces: true,
        inEmphasis: opts.inEmphasis || sw.tag === 'em',
        inStrong: opts.inStrong || sw.tag === 'strong',
        inCode: opts.inCode || sw.tag === 'code',
      });
      if (kids.length > 0) {
        if (sw.tag) acc.pushInline({ t: sw.tag, children: kids });
        else acc.pushInlines(kids);
      }
      return end;
    }

    const kids = parseInlineString(inner, {
      ...opts,
      nestingDepth: opts.nestingDepth + 1,
      keepOuterSpaces: true,
    });
    acc.pushInlines(kids);
    return end;
  }

  /**
   * `\\` in text looks for `*` and then `[` past blanks and one line end, as LaTeX's `\@ifnextchar`
   * does (amsmath rows do not, so `splitTopLevelRows` keeps its own rule). Without an optional
   * argument, it consumes the spaces and tabs after it (or after its `*`) up to the end of its line.
   */
  function parseLineBreak(src: string, i: number, acc: InlineAccumulator): number {
    let rest = i + 2;
    let next = skipArgBlanks(src, rest);
    if (src[next] === '*') {
      rest = next + 1;
      next = skipArgBlanks(src, rest);
    }
    acc.pushInline({ t: 'break' });
    if (src[next] !== '[') return skipInlineBlanks(src, rest);
    const optEnd = findGroupEnd(src, next);
    if (optEnd === -1) throw new Refusal('unclosed-opt', '\\\\');
    const dimen = src.slice(next + 1, optEnd - 1);
    if (!TEX_DIMEN_RE.test(dimen.trim())) throw new Refusal('bad-arg', '\\\\');
    return optEnd;
  }

  function parseAccent(src: string, from: number, mark: string, token: string, acc: InlineAccumulator): number {
    const res = readAccentTarget(src, from, mark);
    if (!res.ok) {
      if (res.reason === 'unclosed-group') throw new Refusal('unclosed-group', 'accent');
      throw new Refusal('bad-accent', token);
    }
    acc.pushText(res.text);
    return res.next;
  }

  function parseFontArgCommand(
    src: string,
    at: number,
    rawName: string,
    acc: InlineAccumulator,
    opts: ParseOpts,
  ): number {
    const tag = FONT_ARG_CMDS.get(rawName) ?? null;
    if (tag === 'em' && opts.inEmphasis) {
      throw new Refusal('unknown-cmd', `\\${rawName}`, 'nested emphasis');
    }
    if (opts.inEmphasis && UPRIGHT_CMDS.has(rawName)) {
      throw new Refusal('unknown-cmd', `\\${rawName}`, UPRIGHT_IN_EMPHASIS);
    }
    if (opts.inStrong && MEDIUM_CMDS.has(rawName)) {
      throw new Refusal('unknown-cmd', `\\${rawName}`, MEDIUM_IN_BOLD);
    }
    if (opts.inCode && ROMAN_CMDS.has(rawName)) {
      throw new Refusal('unknown-cmd', `\\${rawName}`, ROMAN_IN_TYPEWRITER);
    }
    const openAt = skipArgBlanks(src, at);
    if (src[openAt] !== '{') throw new Refusal('bad-arg', `\\${rawName}`);
    const end = findGroupEnd(src, openAt);
    if (end === -1) throw new Refusal('unclosed-group', `\\${rawName}`);
    const kids = parseInlineString(src.slice(openAt + 1, end - 1), {
      ...opts,
      nestingDepth: opts.nestingDepth + 1,
      keepOuterSpaces: true,
      inEmphasis: opts.inEmphasis || tag === 'em',
      inStrong: opts.inStrong || tag === 'strong',
      inCode: opts.inCode || tag === 'code',
    });
    if (kids.length > 0) {
      if (tag) acc.pushInline({ t: tag, children: kids });
      else acc.pushInlines(kids);
    }
    return end;
  }

  function parseHeading(
    src: string,
    startAt: number,
    rawName: string,
    starred: boolean,
    written: string,
    opts: ParseOpts,
    flushParagraph: (forcePendingRunIn?: boolean) => void,
    blocks: Block[],
  ): { next: number; pendingRunIn: Inline[] | null } {
    if (opts.inlineOnly || opts.inList) throw new Refusal('heading-in-inline', `\\${written}`);
    let at = skipArgBlanks(src, startAt);
    if (!starred && src[at] === '[') {
      const optEnd = findGroupEnd(src, at);
      if (optEnd === -1) throw new Refusal('unclosed-opt', `\\${written}`);
      at = skipArgBlanks(src, optEnd);
    }
    if (src[at] !== '{') throw new Refusal('bad-arg', `\\${written}`);
    const end = findGroupEnd(src, at);
    if (end === -1) throw new Refusal('unclosed-group', `\\${written}`);
    // A leading bold switch in a run-in title repeats the title's own face.
    const title = src.slice(at + 1, end - 1);
    const bold = RUNIN_HEADINGS.has(rawName) && !Object.hasOwn(macros ?? {}, 'bf') && /^\\bf(?![A-Za-z@*])/.test(title);
    const kids = parseInlineString(bold ? title.slice(skipArgBlanks(title, 3)) : title, {
      ...opts,
      nestingDepth: opts.nestingDepth + 1,
      keepOuterSpaces: false,
      inEmphasis: false,
      // A run-in title is set in bold, so a series or font reset inside it is checked as inside bold.
      inStrong: RUNIN_HEADINGS.has(rawName),
      quoteState: { openDoubleQuote: false },
    });
    flushParagraph(true);
    // The i-th sectioning command, run-in or not, starred or not, pairs with the i-th published heading.
    const orig = origHeadings[headingIdx++];
    if (RUNIN_HEADINGS.has(rawName)) {
      // A numbered run-in heading would lose its number in the bold prefix; with no entry left,
      // only a starred one is a new heading.
      if (orig ? orig.label !== undefined : !starred) throw new Refusal('heading-count-mismatch', `\\${written}`);
      return { next: end, pendingRunIn: kids };
    }
    if (starred) {
      if (orig && orig.label !== undefined) throw new Refusal('heading-count-mismatch', `\\${written}`);
      // With no published heading left, a starred heading is a new one: its command's level, no id or label.
      blocks.push({
        t: 'heading',
        level: orig ? orig.level : SECTION_LEVELS.get(rawName)!,
        ...(orig?.id !== undefined ? { id: orig.id } : {}),
        children: kids,
      });
      return { next: end, pendingRunIn: null };
    }
    if (!orig || orig.label === undefined) {
      throw new Refusal('heading-count-mismatch', `\\${written}`);
    }
    blocks.push({
      t: 'heading',
      level: orig.level,
      ...(orig.id !== undefined ? { id: orig.id } : {}),
      label: orig.label,
      children: kids,
    });
    return { next: end, pendingRunIn: null };
  }

  function parseCite(
    src: string,
    startAt: number,
    rawName: string,
    written: string,
    acc: InlineAccumulator,
    opts: ParseOpts,
  ): number {
    let at = skipArgBlanks(src, startAt);
    const notes: string[] = [];
    while (notes.length < 2 && src[at] === '[') {
      const optEnd = findGroupEnd(src, at);
      if (optEnd === -1) throw new Refusal('unclosed-opt', `\\${written}`);
      notes.push(src.slice(at + 1, optEnd - 1).trim());
      at = skipArgBlanks(src, optEnd);
    }
    if (src[at] !== '{') throw new Refusal('bad-arg', `\\${written}`);
    const end = findGroupEnd(src, at);
    if (end === -1) throw new Refusal('unclosed-group', `\\${written}`);
    const keys = src.slice(at + 1, end - 1).split(',').map(k => k.trim());
    if (keys.length === 0 || keys.some(k => k === '')) {
      throw new Refusal('empty-cite', `\\${written}`);
    }
    const resolved: PassageTarget[] = [];
    for (const k of keys) {
      if (!Object.hasOwn(citations, k)) {
        throw new Refusal('unresolved-cite', k, `from \\${written}`);
      }
      resolved.push(citations[k]);
    }
    const pre = notes.length === 2 ? notes[0] : '';
    const post = notes.length === 2 ? notes[1] : (notes.length === 1 ? notes[0] : '');
    const bracketed = BRACKET_CITES.has(rawName);
    const noteOpts: ParseOpts = {
      ...opts,
      nestingDepth: opts.nestingDepth + 1,
      keepOuterSpaces: false,
      quoteState: { openDoubleQuote: false },
    };
    if (bracketed) acc.pushText('[');
    if (pre) {
      acc.pushInlines(parseInlineString(pre, noteOpts));
      acc.pushText(' ');
    }
    resolved.forEach((entry, idx) => {
      if (idx > 0) acc.pushText(', ');
      acc.pushInline({ t: 'ref', cites: true, target: entry.target, children: [{ t: 'text', text: entry.text }] });
    });
    if (post) {
      acc.pushText(', ');
      acc.pushInlines(parseInlineString(post, noteOpts));
    }
    if (bracketed) acc.pushText(']');
    return end;
  }

  function parseRef(
    src: string,
    startAt: number,
    rawName: ReferenceCommand,
    written: string,
    acc: InlineAccumulator,
  ): number {
    const at = skipArgBlanks(src, startAt);
    if (src[at] !== '{') throw new Refusal('bad-arg', `\\${written}`);
    const end = findGroupEnd(src, at);
    if (end === -1) throw new Refusal('unclosed-group', `\\${written}`);
    const refLabels = src.slice(at + 1, end - 1).split(',').map(l => l.trim());
    if (refLabels.length === 0 || refLabels.some(l => l === '')) {
      throw new Refusal('empty-ref', `\\${written}`);
    }
    if (refLabels.length > 1) {
      throw new Refusal('unresolved-ref', `\\${written}`, refLabels.join(', ').slice(0, 80));
    }
    const lbl = refLabels[0];
    const key = labelKey(rawName, lbl);
    if (!Object.hasOwn(labels, key)) {
      throw new Refusal('unresolved-ref', lbl, `from \\${written}`);
    }
    const entry = labels[key];
    if (rawName === 'hyperlink') {
      // Both the literal destination and the text must agree with the published link.
      const open = skipArgBlanks(src, end);
      const close = src[open] === '{' ? findGroupEnd(src, open) : -1;
      const text = close < 0 ? '' : src.slice(open + 1, close - 1);
      if (!/^[\w.:-]+$/.test(lbl) || lbl !== entry.target || !/^[\p{L}\p{N}]+$/u.test(text) || text !== entry.text) {
        throw new Refusal('unresolved-ref', lbl, 'from \\hyperlink');
      }
      acc.pushInline({ t: 'ref', target: entry.target, children: [{ t: 'text', text }] });
      return close;
    }
    if (rawName === 'eqref') {
      const hasParens = entry.text.startsWith('(') && entry.text.endsWith(')');
      if (!hasParens) acc.pushText('(');
      acc.pushInline({ t: 'ref', target: entry.target, children: [{ t: 'text', text: entry.text }] });
      if (!hasParens) acc.pushText(')');
    } else {
      acc.pushInline({ t: 'ref', target: entry.target, children: [{ t: 'text', text: entry.text }] });
    }
    return end;
  }

  function parseFootnote(src: string, startAt: number, acc: InlineAccumulator, opts: ParseOpts): number {
    if (opts.inFootnote) {
      throw new Refusal('footnote-count-mismatch', '\\footnote', 'nested');
    }
    const at = skipArgBlanks(src, startAt);
    if (src[at] === '[') throw new Refusal('unsupported-footnote-opt', '\\footnote');
    if (src[at] !== '{') throw new Refusal('bad-arg', '\\footnote');
    const end = findGroupEnd(src, at);
    if (end === -1) throw new Refusal('unclosed-group', '\\footnote');
    const origNote = origFootnotes[footnoteIdx++];
    if (!origNote) throw new Refusal('footnote-count-mismatch', '\\footnote');
    const noteContent = parseInlineString(src.slice(at + 1, end - 1), {
      ...opts,
      nestingDepth: opts.nestingDepth + 1,
      keepOuterSpaces: false,
      inFootnote: true,
      inEmphasis: false,
      inStrong: false,
      inCode: false,
      quoteState: { openDoubleQuote: false },
    });
    collectedNotes.push({ id: origNote.id, label: origNote.label, content: noteContent });
    acc.pushInline({
      t: 'sup',
      children: [{ t: 'ref', target: origNote.id, children: [{ t: 'text', text: origNote.label }] }],
    });
    return end;
  }

  function parseUrl(src: string, startAt: number, acc: InlineAccumulator): number {
    const at = skipArgBlanks(src, startAt);
    if (src[at] !== '{') throw new Refusal('bad-arg', '\\url');
    const end = findGroupEnd(src, at);
    if (end === -1) throw new Refusal('unclosed-group', '\\url');
    const rawUrl = src.slice(at + 1, end - 1);
    const href = validateRawUrl(rawUrl);
    acc.pushInline({ t: 'link', href, children: [{ t: 'code', children: [{ t: 'text', text: rawUrl }] }] });
    return end;
  }

  function parseHref(src: string, startAt: number, acc: InlineAccumulator, opts: ParseOpts): number {
    const at = skipArgBlanks(src, startAt);
    if (src[at] !== '{') throw new Refusal('bad-arg', '\\href');
    const urlEnd = findGroupEnd(src, at);
    if (urlEnd === -1) throw new Refusal('unclosed-group', '\\href');
    const rawUrl = src.slice(at + 1, urlEnd - 1);
    const href = validateRawUrl(rawUrl);
    const textStart = skipArgBlanks(src, urlEnd);
    if (src[textStart] !== '{') throw new Refusal('bad-arg', '\\href');
    const textEnd = findGroupEnd(src, textStart);
    if (textEnd === -1) throw new Refusal('unclosed-group', '\\href');
    const kids = parseInlineString(src.slice(textStart + 1, textEnd - 1), {
      ...opts,
      nestingDepth: opts.nestingDepth + 1,
      keepOuterSpaces: false,
    });
    acc.pushInline({ t: 'link', href, children: kids });
    return textEnd;
  }

  function parseTexorpdfstring(src: string, startAt: number, acc: InlineAccumulator, opts: ParseOpts): number {
    const firstStart = skipArgBlanks(src, startAt);
    if (src[firstStart] !== '{') throw new Refusal('bad-arg', '\\texorpdfstring');
    const firstEnd = findGroupEnd(src, firstStart);
    if (firstEnd === -1) throw new Refusal('unclosed-group', '\\texorpdfstring');
    const secondStart = skipArgBlanks(src, firstEnd);
    if (src[secondStart] !== '{') throw new Refusal('bad-arg', '\\texorpdfstring');
    const secondEnd = findGroupEnd(src, secondStart);
    if (secondEnd === -1) throw new Refusal('unclosed-group', '\\texorpdfstring');
    const kids = parseInlineString(src.slice(firstStart + 1, firstEnd - 1), {
      ...opts,
      nestingDepth: opts.nestingDepth + 1,
      keepOuterSpaces: true,
    });
    acc.pushInlines(kids);
    return secondEnd;
  }

  function expandMacro(src: string, argStart: number, name: string, def: PreambleMacro): { body: string; next: number } {
    if (!Number.isInteger(def.args) || def.args < 0 || def.args > 9 || typeof def.body !== 'string') {
      throw new Refusal('unknown-cmd', `\\${name}`);
    }
    let at = argStart;
    const args: string[] = [];
    for (let k = 0; k < def.args; k += 1) {
      at = skipArgBlanks(src, at);
      if (at >= src.length || src[at] === '\n' || src[at] === '}') {
        throw new Refusal('macro-arg-missing', `\\${name}`);
      }
      if (src[at] === '{') {
        const end = findGroupEnd(src, at);
        if (end === -1) throw new Refusal('unclosed-group', `\\${name}`);
        args.push(src.slice(at + 1, end - 1));
        at = end;
      } else if (src[at] === '\\') {
        if (at + 1 >= src.length) throw new Refusal('dangling-backslash', '\\');
        MACRO_TOKEN_CMD_RE.lastIndex = at;
        const cm = MACRO_TOKEN_CMD_RE.exec(src);
        if (!cm) throw new Refusal('dangling-backslash', '\\');
        args.push(cm[0]);
        at += cm[0].length;
      } else {
        const cp = src.codePointAt(at)!;
        const ch = String.fromCodePoint(cp);
        args.push(ch);
        at += ch.length;
      }
    }

    const cleanDefBody = strippedBody(name, def);
    let body = '';
    if (args.length === 0) {
      body = cleanDefBody;
    } else {
      // TeX substitutes tokens, not characters: a control word stays one token when a letter follows it
      // across an argument's edge (`\l` then `dots` prints `łdots`). A blank between them keeps the
      // boundary, and is exact because a control word swallows the blanks after it.
      const argEndsInControlWord = args.map(endsWithControlWord);
      let bodyEndsInControlWord = false;
      let afterArg = false;
      for (let j = 0; j < cleanDefBody.length; ) {
        const c = cleanDefBody[j];
        if (c === '#' && j + 1 < cleanDefBody.length && cleanDefBody[j + 1] >= '1' && cleanDefBody[j + 1] <= '9'
          && Number(cleanDefBody[j + 1]) - 1 < args.length) {
          const idx = Number(cleanDefBody[j + 1]) - 1;
          const arg = args[idx];
          if (expandedChars + body.length + arg.length + 1 > MAX_EXPANDED_CHARS) {
            throw new Refusal('macro-expansions', `\\${name}`);
          }
          if (bodyEndsInControlWord && startsWithLetter(arg)) body += ' ';
          body += arg;
          if (arg) bodyEndsInControlWord = argEndsInControlWord[idx];
          afterArg = true;
          j += 2;
          continue;
        }
        if (afterArg && bodyEndsInControlWord && isTexLetter(c)) body += ' ';
        afterArg = false;
        if (c === '\\' && j + 1 < cleanDefBody.length) {
          let k = j + 1;
          if (isTexLetter(cleanDefBody[k])) {
            while (k < cleanDefBody.length && isTexLetter(cleanDefBody[k])) k += 1;
          } else {
            k += 1;
          }
          bodyEndsInControlWord = isTexLetter(cleanDefBody[j + 1]);
          body += cleanDefBody.slice(j, k);
          j = k;
          continue;
        }
        bodyEndsInControlWord = false;
        body += c;
        j += 1;
      }
    }

    expandedChars += body.length;
    if (expandedChars > MAX_EXPANDED_CHARS) {
      throw new Refusal('macro-expansions', `\\${name}`);
    }
    return { body, next: at };
  }

  function parseMacroCall(
    src: string,
    at: number,
    rawName: string,
    def: PreambleMacro,
    acc: InlineAccumulator,
    opts: ParseOpts,
  ): number {
    if (opts.macroDepth + 1 > MAX_MACRO_DEPTH) throw new Refusal('macro-depth', `\\${rawName}`);
    macroExpansions += 1;
    if (macroExpansions > MAX_MACRO_EXPANSIONS) throw new Refusal('macro-expansions', `\\${rawName}`);
    const { body, next } = expandMacro(src, at, rawName, def);
    const after = def.args === 0 ? skipArgBlanks(src, next) : next;
    // A `\xspace` that ends the body looks at what follows this call, and through the callers
    // outwards when the call itself ends a macro body.
    const xspaceAtEnd = after >= src.length ? opts.xspaceAtEnd : shouldInsertXspace(src, after);
    const expanded = parseInlineString(body, {
      ...opts,
      macroDepth: opts.macroDepth + 1,
      keepOuterSpaces: true,
    }, xspaceAtEnd);
    acc.pushInlines(expanded);
    return after;
  }

  function parseList(ordered: boolean, env: string, body: string, opts: ParseOpts): Block {
    const parts: string[] = [];
    let firstItemAt = -1;
    let currentStart = -1;
    let envDepth = 0;
    let braceDepth = 0;
    let i = 0;

    while (i < body.length) {
      const ch = body[i];
      if (ch === '\\') {
        const dir = readEnvDirective(body, i);
        if (dir) {
          envDepth = Math.max(0, envDepth + dir.delta);
          i = dir.end;
          continue;
        }
        if (envDepth === 0 && braceDepth === 0) {
          ITEM_RE.lastIndex = i;
          const im = ITEM_RE.exec(body);
          if (im) {
            if (firstItemAt === -1) firstItemAt = i;
            if (currentStart !== -1) parts.push(body.slice(currentStart, i));
            const after = skipArgBlanks(body, i + im[0].length);
            if (body[after] === '[') {
              throw new Refusal('unsupported-item-opt', '\\item[...]');
            }
            currentStart = after;
            i = after;
            continue;
          }
        }
        i += 2;
        continue;
      }
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
    }

    if (currentStart !== -1) parts.push(body.slice(currentStart));
    if (parts.length === 0) throw new Refusal('empty-list', env);

    const childListOpts = (): ParseOpts => ({
      nestingDepth: opts.nestingDepth + 1,
      macroDepth: opts.macroDepth,
      inlineOnly: false,
      keepOuterSpaces: false,
      inList: true,
      inFootnote: opts.inFootnote,
      inEmphasis: false,
      inStrong: false,
      inCode: false,
      xspaceAtEnd: false,
      quoteState: { openDoubleQuote: false },
    });

    const prelude = body.slice(0, firstItemAt).trim();
    if (prelude) {
      const preludeBlocks = parseBlocks(prelude, childListOpts());
      if (preludeBlocks.length > 0) throw new Refusal('bad-arg', env);
    }

    const itemBlocks = parts.map(part => parseBlocks(part.trim(), childListOpts()));
    const items = itemBlocks.map(itemBlockList => {
      const flat: Inline[] = [];
      // Pushed one by one: spreading a very long item into `push` overflows the call stack.
      const append = (inlines: Inline[]) => {
        for (const inline of inlines) flat.push(inline);
      };
      itemBlockList.forEach((b, idx) => {
        if (idx > 0) append([{ t: 'text', text: '\n' }]);
        if (b.t === 'p' || b.t === 'heading') append(b.children);
        else if (b.t === 'equation') append([{ t: 'math', mathml: b.mathml ?? '', tex: b.tex }]);
        else if (b.t === 'list') {
          b.items.forEach((sub, subIdx) => {
            if (subIdx > 0) append([{ t: 'text', text: '\n' }]);
            append(sub);
          });
        }
      });
      return tidyInlines(flat);
    });

    return { t: 'list', ordered, items, itemBlocks };
  }

  function parseEnvironment(
    src: string,
    startAt: number,
    opts: ParseOpts,
    flushParagraph: (forcePendingRunIn?: boolean) => void,
    blocks: Block[],
  ): number {
    const at = skipArgBlanks(src, startAt);
    if (src[at] !== '{') throw new Refusal('bad-begin', '\\begin');
    const envEnd = findGroupEnd(src, at);
    if (envEnd === -1) throw new Refusal('unclosed-group', '\\begin');
    const env = src.slice(at + 1, envEnd - 1).trim();
    const match = findMatchingEnd(src, env, envEnd);
    if (!match) throw new Refusal('unclosed-env', env);
    const body = src.slice(envEnd, match.endStart);

    if (DISPLAY_MATH_ENVS.has(env)) {
      emitDisplayMathEnv(env, body, opts.inlineOnly, flushParagraph, blocks);
      return match.endAfter;
    }

    if (LIST_ENVS.has(env)) {
      if (opts.inlineOnly) throw new Refusal('list-in-inline', env);
      if (body.trimStart().startsWith('[')) {
        throw new Refusal('unsupported-list-opt', env);
      }
      flushParagraph(true);
      blocks.push(parseList(env === 'enumerate', env, body, opts));
      return match.endAfter;
    }

    throw new Refusal('unknown-env', env);
  }

  function parseBlocks(src: string, opts: ParseOpts): Block[] {
    if (opts.nestingDepth > MAX_NESTING_DEPTH) throw new Refusal('nesting-depth', 'nesting');
    if (opts.macroDepth > MAX_MACRO_DEPTH) throw new Refusal('macro-depth', 'recursion');

    const blocks: Block[] = [];
    const acc = new InlineAccumulator(opts.quoteState);
    let pendingRunIn: Inline[] | null = null;
    let pendingRunInToken = '';

    const flushParagraph = (forcePendingRunIn = false) => {
      let content = acc.take(opts.keepOuterSpaces);
      if (pendingRunIn && (content.length > 0 || forcePendingRunIn)) {
        const prefix: Inline[] = [{ t: 'strong', children: pendingRunIn }];
        content = content.length > 0
          ? tidyInlines([...prefix, { t: 'text', text: ' ' }, ...content])
          : prefix;
        pendingRunIn = null;
      }
      if (content.length > 0) {
        blocks.push({ t: 'p', children: content });
      }
      if (!opts.inlineOnly) {
        opts.quoteState.openDoubleQuote = false;
      }
    };

    let i = 0;
    while (i < src.length) {
      const ch = src[i];

      if (ch === '\n') {
        let j = i + 1;
        let newlines = 1;
        while (j < src.length && (src[j] === ' ' || src[j] === '\t' || src[j] === '\n')) {
          if (src[j] === '\n') newlines += 1;
          j += 1;
        }
        if (newlines >= 2) {
          if (opts.inlineOnly) throw new Refusal('block-in-inline', 'paragraph-break');
          flushParagraph(false);
        } else {
          acc.pushSpace();
        }
        i = j;
        continue;
      }

      if (ch === ' ' || ch === '\t') {
        i = skipInlineBlanks(src, i);
        acc.pushSpace();
        continue;
      }

      if (ch === '~') {
        acc.pushText('\u00A0');
        i += 1;
        continue;
      }

      if (ch === '-') {
        if (opts.inCode) { acc.pushText('-'); i += 1; continue; }
        if (src.startsWith('---', i)) { acc.pushText('—'); i += 3; continue; }
        if (src.startsWith('--', i)) { acc.pushText('–'); i += 2; continue; }
        acc.pushText('-');
        i += 1;
        continue;
      }

      if (ch === '`') {
        if (!opts.inCode && src.startsWith('``', i)) {
          acc.pushText('“');
          opts.quoteState.openDoubleQuote = true;
          i += 2;
          continue;
        }
        acc.pushText('‘');
        i += 1;
        continue;
      }

      if (ch === "'") {
        if (!opts.inCode && src.startsWith("''", i)) {
          acc.pushText('”');
          opts.quoteState.openDoubleQuote = false;
          i += 2;
          continue;
        }
        acc.pushText('’');
        i += 1;
        continue;
      }

      if (ch === '"') {
        if (!opts.inCode && opts.quoteState.openDoubleQuote) {
          acc.pushText('”');
          opts.quoteState.openDoubleQuote = false;
        } else {
          acc.pushText('"');
        }
        i += 1;
        continue;
      }

      if (ch === '?') {
        if (src[i + 1] === '`') { acc.pushText('¿'); i += 2; continue; }
        acc.pushText('?');
        i += 1;
        continue;
      }

      if (ch === '!') {
        if (src[i + 1] === '`') { acc.pushText('¡'); i += 2; continue; }
        acc.pushText('!');
        i += 1;
        continue;
      }

      if (ch === '$') {
        if (src.startsWith('$$', i)) {
          const close = findDoubleDollarClose(src, i + 2);
          if (close === -1) throw new Refusal('unclosed-math', '$$');
          emitDisplayMathDelimiter(src.slice(i + 2, close), '$$', opts.inlineOnly, flushParagraph, blocks);
          i = close + 2;
          continue;
        }
        const close = findInlineDollarClose(src, i + 1);
        if (close === -1) throw new Refusal('unclosed-math', '$');
        emitInlineMath(src.slice(i + 1, close), acc, '$');
        i = close + 1;
        continue;
      }

      if (ch === '{') {
        i = parseBraceGroup(src, i, acc, opts);
        continue;
      }

      if (ch === '}') {
        throw new Refusal('stray-brace', '}');
      }

      if (UNESCAPED_SPECIALS.has(ch)) {
        throw new Refusal('unescaped-special', ch);
      }

      if (ch !== '\\') {
        const start = i;
        i += 1;
        while (i < src.length && !SPECIAL_TEXT_CHARS.has(src[i])) i += 1;
        acc.pushText(src.slice(start, i));
        continue;
      }

      // Backslash command or control symbol
      if (i + 1 >= src.length) throw new Refusal('dangling-backslash', '\\');
      const nextCh = src[i + 1];

      if (nextCh === '(') {
        const close = findEscapedMathClose(src, i + 2, ')');
        if (close === -1) throw new Refusal('unclosed-math', '\\(');
        emitInlineMath(src.slice(i + 2, close), acc, '\\(');
        i = close + 2;
        continue;
      }

      if (nextCh === '[') {
        const close = findEscapedMathClose(src, i + 2, ']');
        if (close === -1) throw new Refusal('unclosed-math', '\\[');
        emitDisplayMathDelimiter(src.slice(i + 2, close), '\\[', opts.inlineOnly, flushParagraph, blocks);
        i = close + 2;
        continue;
      }

      if (nextCh === '\\') {
        i = parseLineBreak(src, i, acc);
        continue;
      }

      const symbolAccent = SYMBOL_ACCENTS.get(nextCh);
      if (symbolAccent !== undefined) {
        i = parseAccent(src, i + 2, symbolAccent, `\\${nextCh}`, acc);
        continue;
      }

      const escapedSymbol = ESCAPED_SYMBOLS.get(nextCh);
      if (escapedSymbol !== undefined) {
        acc.pushText(escapedSymbol);
        i += 2;
        continue;
      }

      CMD_RE.lastIndex = i;
      const cmdMatch = CMD_RE.exec(src);
      if (!cmdMatch) {
        throw new Refusal('unknown-symbol-cmd', `\\${nextCh}`);
      }
      const rawName = cmdMatch[1];
      const starred = cmdMatch[2] === '*';
      const written = starred ? `${rawName}*` : rawName;
      const at = i + cmdMatch[0].length;

      // Paper-defined macros take precedence over built-in text commands.
      // In TeX the paper's definition also applies to the starred form, and `*` is read after it.
      if (macros !== undefined && Object.hasOwn(macros, rawName)) {
        if (starred) throw new Refusal('unknown-cmd', `\\${written}`, 'starred form of a command the paper redefines');
        i = parseMacroCall(src, at, rawName, macros[rawName], acc, opts);
        continue;
      }

      if (rawName === 'par' && !starred) {
        if (opts.inlineOnly) throw new Refusal('block-in-inline', '\\par');
        flushParagraph(false);
        i = skipArgBlanks(src, at);
        continue;
      }

      if (rawName === 'newline' && !starred) {
        acc.pushInline({ t: 'break' });
        i = skipArgBlanks(src, at);
        continue;
      }

      if ((rawName === 'noindent' || rawName === 'allowbreak') && !starred) {
        i = skipArgBlanks(src, at);
        continue;
      }

      if (VERTICAL_SKIP_CMDS.has(rawName) && !starred) {
        // In vertical mode it only adds vertical space before the next paragraph or block.
        if (opts.inlineOnly || acc.hasContent() || pendingRunIn) throw new Refusal('unknown-cmd', `\\${written}`);
        i = skipArgBlanks(src, at);
        continue;
      }

      if (rawName === 'appendix') {
        // Numbering changes are guarded by `numberingSkeleton`; `\appendix` prints nothing itself.
        if (opts.inlineOnly || opts.inList || opts.inFootnote || acc.hasContent() || pendingRunIn) {
          throw new Refusal('unknown-cmd', `\\${written}`);
        }
        i = skipArgBlanks(src, at);
        continue;
      }

      if (rawName === 'label' && !starred) {
        const braceAt = skipArgBlanks(src, at);
        if (src[braceAt] !== '{') throw new Refusal('bad-label', '\\label');
        const end = findGroupEnd(src, braceAt);
        if (end === -1) throw new Refusal('unclosed-group', '\\label');
        i = end;
        continue;
      }

      if (rawName === 'xspace' && !starred) {
        const after = skipArgBlanks(src, at);
        if (after >= src.length ? opts.xspaceAtEnd : shouldInsertXspace(src, after)) acc.pushSpace();
        i = after;
        continue;
      }

      if (rawName === 'ensuremath' && !starred) {
        const braceAt = skipArgBlanks(src, at);
        if (src[braceAt] !== '{') throw new Refusal('bad-arg', '\\ensuremath');
        const end = findGroupEnd(src, braceAt);
        if (end === -1) throw new Refusal('unclosed-group', '\\ensuremath');
        emitInlineMath(src.slice(braceAt + 1, end - 1), acc, '\\ensuremath{');
        i = end;
        continue;
      }

      if (!starred && SPECIAL_LETTERS.has(rawName)) {
        acc.pushText(SPECIAL_LETTERS.get(rawName)!);
        i = skipArgBlanks(src, at);
        continue;
      }

      if (!starred && TEXT_SYMBOLS.has(rawName)) {
        acc.pushText(TEXT_SYMBOLS.get(rawName)!);
        if (rawName === 'textquotedblleft') opts.quoteState.openDoubleQuote = true;
        else if (rawName === 'textquotedblright') opts.quoteState.openDoubleQuote = false;
        i = skipArgBlanks(src, at);
        continue;
      }

      if (!starred && LETTER_ACCENTS.has(rawName)) {
        i = parseAccent(src, at, LETTER_ACCENTS.get(rawName)!, `\\${written}`, acc);
        continue;
      }

      // Small caps preserve the spelling. Inside another font a shape
      // switch could cancel emphasis or change the surrounding face.
      const smallCaps = rawName === 'textsc' && !opts.inEmphasis && !opts.inCode && !opts.inStrong;
      if (!starred && (FONT_ARG_CMDS.has(rawName) || smallCaps)) {
        i = parseFontArgCommand(src, at, rawName, acc, opts);
        continue;
      }

      if (SECTION_LEVELS.has(rawName) || RUNIN_HEADINGS.has(rawName)) {
        const headingRes = parseHeading(src, at, rawName, starred, written, opts, flushParagraph, blocks);
        pendingRunIn = headingRes.pendingRunIn;
        if (pendingRunIn) pendingRunInToken = `\\${written}`;
        i = headingRes.next;
        continue;
      }

      if (!starred && (BRACKET_CITES.has(rawName) || BARE_CITES.has(rawName))) {
        i = parseCite(src, at, rawName, written, acc, opts);
        continue;
      }

      if (AUTHOR_CITES.has(rawName)) {
        throw new Refusal('unsupported-author-cite', `\\${written}`);
      }

      // A starred reference prints `??` and the label in the PDF (amsmath's `\eqref` has no starred form): refused below.
      if (!starred && (isReferenceCommand(rawName) || rawName === 'hyperlink')) {
        i = parseRef(src, at, rawName, written, acc);
        continue;
      }

      if (rawName === 'footnote' && !starred) {
        i = parseFootnote(src, at, acc, opts);
        continue;
      }

      if (rawName === 'url' && !starred) {
        i = parseUrl(src, at, acc);
        continue;
      }

      if (rawName === 'href' && !starred) {
        i = parseHref(src, at, acc, opts);
        continue;
      }

      if (rawName === 'texorpdfstring' && !starred) {
        i = parseTexorpdfstring(src, at, acc, opts);
        continue;
      }

      if (rawName === 'begin' && !starred) {
        i = parseEnvironment(src, at, opts, flushParagraph, blocks);
        continue;
      }

      if (rawName === 'end' && !starred) {
        const braceAt = skipArgBlanks(src, at);
        let env = '';
        if (src[braceAt] === '{') {
          const envEnd = findGroupEnd(src, braceAt);
          if (envEnd !== -1) env = src.slice(braceAt + 1, envEnd - 1).trim();
        }
        throw new Refusal('stray-end-env', env || '\\end');
      }

      if (!starred && OLD_STYLE_SWITCHES.has(rawName) && insideFont(opts)) {
        // A switch after text in its group, where an earlier switch or an enclosing command set the font.
        throw new Refusal('unknown-cmd', `\\${rawName}`, OLD_STYLE_INSIDE_FONT);
      }
      if (!starred && opts.inCode && ROMAN_CMDS.has(rawName)) {
        // `\textsf`, `\sffamily`, or a family switch after text in its group.
        throw new Refusal('unknown-cmd', `\\${rawName}`, ROMAN_IN_TYPEWRITER);
      }
      throw new Refusal('unknown-cmd', `\\${written}`);
    }

    if (pendingRunIn && !opts.inlineOnly && !opts.inList && !acc.hasContent()) {
      // In the PDF the heading runs into the paper's next paragraph, which is not part of the passage.
      throw new Refusal('heading-in-inline', pendingRunInToken, 'run-in heading at the end');
    }
    flushParagraph(true);
    return blocks;
  }

  try {
    const blocks = parseBlocks(cleaned, {
      nestingDepth: 0,
      macroDepth: 0,
      inlineOnly: false,
      keepOuterSpaces: false,
      inList: false,
      inFootnote: false,
      inEmphasis: false,
      inStrong: false,
      inCode: false,
      xspaceAtEnd: false,
      quoteState: { openDoubleQuote: false },
    });

    if (footnoteIdx !== origFootnotes.length) {
      return { ok: false, reason: 'footnote-count-mismatch', token: 'footnotes' };
    }
    if (equationIdx !== origEquations.length) {
      return { ok: false, reason: 'equation-count-mismatch', token: 'equations' };
    }
    if (headingIdx < origHeadings.length) {
      const unused = origHeadings[headingIdx];
      return { ok: false, reason: 'heading-count-mismatch', token: unused.label ?? unused.id ?? 'headings' };
    }

    return { ok: true, blocks, notes: collectedNotes };
  } catch (err) {
    if (err instanceof Refusal) {
      return {
        ok: false,
        reason: err.reason,
        token: err.token,
        ...(err.detail !== undefined ? { detail: err.detail } : {}),
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'unknown-cmd', token: 'internal-error', detail: detail.slice(0, 80) };
  }
}
