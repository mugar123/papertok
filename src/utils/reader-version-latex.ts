// Explanation additions use the answer already written in chat. Translations and rewrites
// instead use exact source replacements, preserving the paper's existing LaTeX commands.

/** Heading commands from the highest level down. A version's headings sit under the place it goes. */
const LEVELS = ['section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph'] as const;
export const headingCommand = (level: number) => LEVELS[Math.min(LEVELS.length - 1, Math.max(0, level))];
/** LaTeX allows four nested lists; deeper items are set as paragraphs inside the fourth. */
export const MAX_LIST_DEPTH = 4;

const TEXT_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', $: '\\$', '&': '\\&', '#': '\\#', '%': '\\%', _: '\\_',
  '^': '\\textasciicircum{}', '~': '\\textasciitilde{}', '<': '\\textless{}', '>': '\\textgreater{}', '|': '\\textbar{}',
};
/**
 * Symbols an explanation writes in its prose that pdfLaTeX cannot set from UTF-8 without packages
 * a paper may not load. Letters with accents need nothing: LaTeX reads UTF-8 text.
 */
const SYMBOLS: Record<string, string> = {
  α: '\\alpha', β: '\\beta', γ: '\\gamma', δ: '\\delta', ε: '\\varepsilon', ζ: '\\zeta', η: '\\eta', θ: '\\theta', ι: '\\iota',
  κ: '\\kappa', λ: '\\lambda', μ: '\\mu', µ: '\\mu', ν: '\\nu', ξ: '\\xi', π: '\\pi', ρ: '\\rho', σ: '\\sigma', τ: '\\tau',
  υ: '\\upsilon', φ: '\\phi', χ: '\\chi', ψ: '\\psi', ω: '\\omega', Γ: '\\Gamma', Δ: '\\Delta', Θ: '\\Theta', Λ: '\\Lambda',
  Ξ: '\\Xi', Π: '\\Pi', Σ: '\\Sigma', Φ: '\\Phi', Ψ: '\\Psi', Ω: '\\Omega',
  '≤': '\\leq', '≥': '\\geq', '≠': '\\neq', '≈': '\\approx', '±': '\\pm', '×': '\\times', '÷': '\\div', '→': '\\rightarrow',
  '←': '\\leftarrow', '↔': '\\leftrightarrow', '⇒': '\\Rightarrow', '⇔': '\\Leftrightarrow', '∞': '\\infty', '∈': '\\in',
  '∉': '\\notin', '∑': '\\sum', '∏': '\\prod', '√': '\\surd', '∂': '\\partial', '∇': '\\nabla', '∝': '\\propto', '∼': '\\sim',
  '≡': '\\equiv', '⊂': '\\subset', '⊆': '\\subseteq', '∪': '\\cup', '∩': '\\cap', '∀': '\\forall', '∃': '\\exists',
  '∫': '\\int', '≪': '\\ll', '≫': '\\gg', '−': '-', '∘': '\\circ', '⊗': '\\otimes', '⊕': '\\oplus', '∧': '\\wedge',
  '∨': '\\vee', '¬': '\\neg', '∅': '\\emptyset', '➡': '\\rightarrow', '⬅': '\\leftarrow',
  '°': '^{\\circ}', '·': '\\cdot', '′': '\\prime',
};
/**
 * Text symbols set with commands every font encoding has. Guillemets and the low quote exist only
 * in T1, which a paper may not load (OT1 is LaTeX's default), so they become curly quotes.
 */
const TEXT_SYMBOLS: Record<string, string> = {
  '•': '\\textbullet{}', '©': '\\textcopyright{}', '®': '\\textregistered{}', '™': '\\texttrademark{}', ' ': '~',
  '«': '\\textquotedblleft{}', '»': '\\textquotedblright{}', '„': '\\textquotedblleft{}', '‹': '\\textquoteleft{}', '›': '\\textquoteright{}',
};
/** Pictographs and dingbats pdfLaTeX has no glyph for: the build would stop at the first one. */
const PICTOGRAPH = /\p{Extended_Pictographic}|[\u{2700}-\u{27BF}]|\u{FE0F}|\u{200D}/u;
/** Raw TeX in a formula that would reach past the formula: it is set as text instead. */
const UNSAFE_MATH = /\\(?:begin|end)\s*\{document\}|\\(?:input|include|documentclass|usepackage|write|immediate|openin|openout|read|catcode|def|edef|gdef|xdef|let|newcommand|renewcommand|providecommand|csname|special)(?![A-Za-z])/;

export function escapeText(text: string, keepPictographs = false) {
  let out = '';
  for (const char of text) {
    if (TEXT_ESCAPES[char]) out += TEXT_ESCAPES[char];
    else if (SYMBOLS[char]) out += `\\ensuremath{${SYMBOLS[char]}}`;
    else if (TEXT_SYMBOLS[char]) out += TEXT_SYMBOLS[char];
    else if (!keepPictographs && PICTOGRAPH.test(char)) continue;
    // Control characters (a tab and a line break included) are spaces to TeX's reader.
    else if (char < ' ' || char === '\u007f' || char === ' ' || char === ' ') out += ' ';
    else out += char;
  }
  return out;
}

const escapeVerbatim = (text: string) => text.replace(/\\end\s*\{verbatim\}/g, '\\end {verbatim}');

/**
 * A formula as the agent wrote it, with the characters that end it early or break it escaped:
 * `%` starts a comment and `#` a macro parameter. `&` stays for an environment that aligns on it.
 */
function mathBody(body: string) {
  const unescaped = /\\begin\s*\{/.test(body) ? /(?<!\\)[%#]/g : /(?<!\\)[%#&]/g;
  return body
    .replace(unescaped, char => `\\${char}`)
    // A blank line inside a formula ends the paragraph, and TeX refuses that.
    .replace(/\n\s*\n/g, '\n');
}

/**
 * The first index at or after `from` where `found` holds in a text of `length`, or -1. Asked again
 * from a later point, it reuses its last answer while that lies ahead, and otherwise searches on
 * from there: asked at points in order, it reads the text once.
 */
function firstFrom(length: number, found: (at: number) => boolean) {
  let asked = -1;
  let answer = -1;
  return (from: number) => {
    if (asked >= 0 && from >= asked && (answer < 0 || from <= answer)) return answer;
    let at = from;
    while (at < length && !found(at)) at += 1;
    asked = from;
    answer = at < length ? at : -1;
    return answer;
  };
}

/**
 * The searches made over one text, each by its `key` and its test of a position (which depends on
 * the text alone): an agent's Markdown is untrusted, and searching to its end from every opening
 * mark would take time quadratic in its length.
 */
function scanOf(text: string) {
  const finders = new Map<string, (from: number) => number>();
  return (key: string, found: (at: number) => boolean, from: number) => {
    let finder = finders.get(key);
    if (!finder) {
      finder = firstFrom(text.length, found);
      finders.set(key, finder);
    }
    return finder(from);
  };
}
type Scan = ReturnType<typeof scanOf>;

const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/** The formula that starts at `index`, or null when none does. */
function mathAt(text: string, index: number, scan: Scan): { latex: string; end: number } | null {
  const raw = (open: string, close: string, display: boolean) => {
    const end = scan(`close:${close}`, at => text.startsWith(close, at), index + open.length);
    if (end <= index + open.length) return null;
    const body = text.slice(index + open.length, end);
    if (UNSAFE_MATH.test(body)) return null;
    const latex = display ? `\\[${mathBody(body)}\\]` : `$${mathBody(body)}$`;
    return { latex, end: end + close.length };
  };
  if (text.startsWith('\\(', index)) return raw('\\(', '\\)', false);
  if (text.startsWith('\\[', index)) return raw('\\[', '\\]', true);
  if (text.startsWith('$$', index)) return raw('$$', '$$', true);
  if (text[index] !== '$' || /\s/.test(text[index + 1] ?? ' ')) return null;
  // `$` opens a formula when it is followed by a character and closed by a `$` after one, not by
  // one that a digit follows (a price) or a backslash escapes.
  const end = scan('dollar', at => text[at] === '$' && text[at - 1] !== '\\' && !/\s/.test(text[at - 1]) && !/\d/.test(text[at + 1] ?? ''), index + 1);
  if (end < 0) return null;
  const body = text.slice(index + 1, end);
  if (!body || body.includes('\n\n') || UNSAFE_MATH.test(body)) return null;
  return { latex: `$${mathBody(body)}$`, end: end + 1 };
}

/** Emphasis: `**strong**`, `__strong__`, `*emphasis*` or `_emphasis_`, closed in the same paragraph. */
function emphasisAt(text: string, index: number, scan: Scan): { latex: string; end: number } | null {
  for (const [marker, command] of [['**', 'textbf'], ['__', 'textbf'], ['*', 'emph'], ['_', 'emph']] as const) {
    if (!text.startsWith(marker, index) || /\s/.test(text[index + marker.length] ?? ' ')) continue;
    // An underscore inside a word (snake_case) is a character, not emphasis.
    if (marker.startsWith('_') && /[\p{L}\p{N}]/u.test(text[index - 1] ?? '')) continue;
    // A closer follows no space, and a single mark is no closer when the same mark follows it.
    const end = scan(`emphasis:${marker}`, at => text.startsWith(marker, at) && !/\s/.test(text[at - 1]) && !(marker.length === 1 && text[at + 1] === marker), index + marker.length);
    if (end === -1 || end === index + marker.length) continue;
    if (marker.startsWith('_') && /[\p{L}\p{N}]/u.test(text[end + marker.length] ?? '')) continue;
    return { latex: `\\${command}{${inline(text.slice(index + marker.length, end))}}`, end: end + marker.length };
  }
  return null;
}

/** A link's address, set in type. Without hyperref there is nothing to click, so it is printed. */
const address = (url: string) => `\\texttt{${escapeText(url)}}`;

const WEB_SCHEME = /https?:\/\//y;

/**
 * A link, `[label](address)` or `[label](address "title")`, or an address in angle brackets: what
 * `/^\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/` and `/^<(https?:\/\/[^\s>]+)>/` match at `index`,
 * each part found with the text's scans.
 */
function linkAt(text: string, index: number, scan: Scan): { latex: string; end: number } | null {
  const image = text[index] === '!' && text[index + 1] === '[';
  const open = image ? index + 1 : index;
  if (text[open] === '<') {
    WEB_SCHEME.lastIndex = open + 1;
    if (!WEB_SCHEME.test(text)) return null;
    const start = WEB_SCHEME.lastIndex;
    const close = scan('angle-end', at => text[at] === '>' || isSpace(text[at]), start);
    return close > start && text[close] === '>' ? { latex: address(text.slice(open + 1, close)), end: close + 1 } : null;
  }
  if (text[open] !== '[') return null;
  const close = scan('bracket', at => text[at] === ']', open + 1);
  if (close < 0 || text[close + 1] !== '(') return null;
  const start = close + 2;
  // The address runs to the first space or closing parenthesis; nothing shorter can end the link.
  const after = scan('address-end', at => text[at] === ')' || isSpace(text[at]), start);
  if (after <= start) return null;
  let end = -1;
  if (text[after] === ')') end = after + 1;
  else {
    const quote = scan('non-space', at => !isSpace(text[at]), after);
    const closing = quote >= 0 && text[quote] === '"' ? scan('quote', at => text[at] === '"', quote + 1) : -1;
    if (closing >= 0 && text[closing + 1] === ')') end = closing + 2;
  }
  if (end < 0) return null;
  const label = inline(text.slice(open + 1, close));
  const url = text.slice(start, after);
  // An image cannot come from the chat into the source: its description stands in its place.
  if (image) return { latex: label ? `[${label}]` : '', end };
  return { latex: label ? `${label} (${address(url)})` : address(url), end };
}

/** One paragraph's Markdown as LaTeX: formulas kept, emphasis, code and links set, the rest escaped. */
function inline(text: string): string {
  const scan = scanOf(text);
  let out = '';
  let index = 0;
  while (index < text.length) {
    const found = mathAt(text, index, scan) ?? emphasisAt(text, index, scan) ?? linkAt(text, index, scan);
    if (found) {
      out += found.latex;
      index = found.end;
      continue;
    }
    if (text[index] === '`') {
      const end = text.indexOf('`', index + 1);
      if (end > index + 1) {
        out += `\\texttt{${escapeText(text.slice(index + 1, end))}}`;
        index = end + 1;
        continue;
      }
    }
    // Code points, not UTF-16 units: a character outside the first plane stays whole.
    const char = String.fromCodePoint(text.codePointAt(index) ?? 0);
    out += escapeText(char);
    index += char.length;
  }
  return out;
}

const indentOf = (line: string) => line.length - line.trimStart().length;
const LIST_MARKER = /^([-*+]|\d{1,9}[.)])\s+/;
/**
 * What `/^([-*+]|\d{1,9}[.)])\s+(.*)$/` matches in a trimmed line: its marker and its text. The
 * text after the marker's blanks is the item's when it has no line terminator, which `.` refuses.
 */
function listItem(trimmed: string): { marker: string; text: string } | null {
  const open = LIST_MARKER.exec(trimmed);
  if (!open) return null;
  const text = trimmed.slice(open[0].length);
  return LINE_TERMINATOR.test(text) ? null : { marker: open[1], text };
}
const HEADING_MARKER = /^(#{1,6})\s+/;
/**
 * What `/^(#{1,6})\s+(.*?)\s*#*$/` matches in a trimmed line: its hashes and its title, the
 * shortest that leaves only blanks and closing hashes after it, and that has no line terminator.
 */
function headingLine(trimmed: string): { hashes: string; title: string } | null {
  const open = HEADING_MARKER.exec(trimmed);
  if (!open) return null;
  const rest = trimmed.slice(open[0].length);
  let end = rest.length;
  while (end > 0 && rest[end - 1] === '#') end -= 1;
  while (end > 0 && isSpace(rest[end - 1])) end -= 1;
  const title = rest.slice(0, end);
  return LINE_TERMINATOR.test(title) ? null : { hashes: open[1], title };
}
const isOrdered = (marker: string) => /\d/.test(marker);

/** Removes the indentation the lines share. */
function dedent(lines: string[]) {
  const indents = lines.filter(line => line.trim()).map(indentOf);
  const common = indents.length ? Math.min(...indents) : 0;
  return lines.map(line => line.slice(Math.min(common, indentOf(line))));
}

/** A pipe inside math, inline code or a Markdown escape belongs to the cell. */
function tableCells(row: string) {
  const text = row.trim();
  const scan = scanOf(text);
  const cells: string[] = [];
  let cell = '';
  let index = text.startsWith('|') ? 1 : 0;
  while (index < text.length) {
    const math = mathAt(text, index, scan);
    if (math) {
      cell += text.slice(index, math.end);
      index = math.end;
    } else if (text.startsWith('\\|', index)) {
      cell += '|';
      index += 2;
    } else if (text[index] === '`') {
      const end = text.indexOf('`', index + 1);
      if (end === -1) throw new Error('An inline code span in the table is incomplete. Keep the text in chat and ask your agent to correct it.');
      cell += text.slice(index, end + 1);
      index = end + 1;
    } else if (text[index] === '|') {
      cells.push(cell.trim());
      cell = '';
      index += 1;
    } else {
      cell += text[index];
      index += 1;
    }
  }
  if (cell || !text.endsWith('|') || text.endsWith('\\|')) cells.push(cell.trim());
  return cells;
}

function table(rows: string[]) {
  const body = rows.filter(row => !/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(row.trim())).map(tableCells);
  if (body.length === 0) return '';
  const columns = Math.max(...body.map(row => row.length));
  const line = (row: string[]) => `${Array.from({ length: columns }, (_, column) => inline(row[column] ?? '')).join(' & ')} \\\\`;
  const [head, ...rest] = body;
  return `\\begin{tabular}{${'l'.repeat(columns)}}\n\\hline\n${line(head)}\n\\hline\n${rest.map(line).join('\n')}${rest.length ? '\n' : ''}\\hline\n\\end{tabular}`;
}

/**
 * Markdown as LaTeX. `level` is the heading level of the place the text goes; its own headings
 * sit under it, unnumbered, so the paper's numbering and contents keep their order.
 */
export function markdownToLatex(markdown: string, level: number, lists = 0): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const nextWritten = firstFrom(lines.length, at => lines[at].trim() !== '');
  const out: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) out.push(inline(paragraph.join('\n')));
    paragraph = [];
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      index += 1;
      continue;
    }
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      flush();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith(fence[1])) body.push(lines[index++]);
      index += 1;
      out.push(`\\begin{verbatim}\n${escapeVerbatim(body.join('\n'))}\n\\end{verbatim}`);
      continue;
    }
    const displayOpen = trimmed === '$$' ? '$$' : trimmed === '\\[' ? '\\]' : null;
    if (displayOpen) {
      flush();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && lines[index].trim() !== displayOpen) body.push(lines[index++]);
      index += 1;
      const formula = body.join('\n');
      out.push(UNSAFE_MATH.test(formula) || !formula.trim() ? inline(formula) : `\\[${mathBody(formula)}\\]`);
      continue;
    }
    const heading = headingLine(trimmed);
    if (heading) {
      flush();
      out.push(`\\${headingCommand(level + heading.hashes.length)}*{${inline(heading.title)}}`);
      index += 1;
      continue;
    }
    if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) {
      flush();
      out.push('\\medskip');
      index += 1;
      continue;
    }
    if (trimmed.startsWith('>')) {
      flush();
      const quoted: string[] = [];
      while (index < lines.length && lines[index].trim().startsWith('>')) quoted.push(lines[index++].trim().replace(/^>\s?/, ''));
      out.push(`\\begin{quote}\n${markdownToLatex(quoted.join('\n'), level, lists)}\n\\end{quote}`);
      continue;
    }
    if (trimmed.startsWith('|')) {
      flush();
      const rows: string[] = [];
      while (index < lines.length && lines[index].trim().startsWith('|')) rows.push(lines[index++]);
      out.push(table(rows));
      continue;
    }
    const item = listItem(trimmed);
    if (item) {
      // A list may follow a line of text with no blank line between them.
      flush();
      const base = indentOf(line);
      const ordered = isOrdered(item.marker);
      const sameList = (candidate: string | undefined) => {
        const marker = candidate === undefined ? null : listItem(candidate.trim());
        return candidate !== undefined && indentOf(candidate) === base && marker !== null && isOrdered(marker.marker) === ordered;
      };
      const items: string[][] = [];
      while (index < lines.length) {
        const current = lines[index];
        if (current.trim() && sameList(current)) {
          items.push([listItem(current.trim())?.text ?? '']);
        } else if (current.trim() && indentOf(current) > base) {
          items[items.length - 1].push(current);
        } else if (!current.trim()) {
          // Blank lines go on within the list when an item or an item's own text follows them.
          const written = nextWritten(index + 1);
          const next = written < 0 ? undefined : lines[written];
          if (next === undefined || !(indentOf(next) > base || sameList(next))) break;
          items[items.length - 1].push('');
        } else {
          break;
        }
        index += 1;
      }
      const environment = ordered ? 'enumerate' : 'itemize';
      const set = (content: string[]) => markdownToLatex([content[0], ...dedent(content.slice(1))].join('\n'), level, lists + 1);
      out.push(lists + 1 > MAX_LIST_DEPTH
        ? items.map(set).join('\n\n')
        : `\\begin{${environment}}\n${items.map(content => `\\item ${set(content)}`).join('\n')}\n\\end{${environment}}`);
      continue;
    }
    paragraph.push(trimmed);
    index += 1;
  }
  flush();
  return out.join('\n\n');
}

/** The line under an added explanation's title, in the LaTeX and in the Reader alike. */
export const versionAttribution = (author: string) => `Written by ${author} in PaperTok. This text is not part of the published paper.`;

/** The version as LaTeX, between comments that say where it came from and how to take it out. */
export function versionBlock({ title, markdown, author, level }: { title: string; markdown: string; author: string; level: number }) {
  return [
    `% PaperTok: written by ${author.replace(/\s+/g, ' ')} in the chat and added to My version by the reader. Not part of the paper.`,
    '% Remove everything from this comment to the matching end comment to take it out.',
    `\\${headingCommand(level)}*{${escapeText(title)}}`,
    `\\noindent\\emph{${versionAttribution(escapeText(author))}}\\par`,
    markdownToLatex(markdown, level),
    `% PaperTok: end of the text written by ${author.replace(/\s+/g, ' ')}.`,
  ].join('\n\n');
}

