// The author's LaTeX as the runs of prose it prints, each with the place it was read from.
// A run ends wherever the published text starts a new block: a blank line, a display formula, a
// command's own argument, a table cell. `template-source.ts` pairs those runs with the blocks
// of the published text and writes the changed ones back. Nothing here expands macros: what is
// not known stays an atom, kept as written.

export interface SourceFile { path: string; content: string }

export type SourceToken = {
  /**
   * `word`, letters or digits. `atom`, something printed that is not a word (a formula, a citation).
   * `quiet`, something that prints nothing (a label, a spacing command). `open` and `close`, a group.
   */
  kind: 'word' | 'atom' | 'quiet' | 'open' | 'close';
  /** A word in lower case without accents; an atom's family. */
  text: string;
  start: number;
  end: number;
};

export type SourceRun = {
  file: number;
  tokens: SourceToken[];
  /** Where the run starts and ends in its file. */
  start: number;
  end: number;
  /** What the run is the argument of (`section`, `caption`, `footnote`), or '' for running text. */
  owner: string;
  /** Where that command starts, when there is one. */
  ownerStart: number;
  /** Environments open around it, the document itself aside. */
  depth: number;
  /** Where the outermost of them starts and ends; null outside any. */
  outer: readonly [start: number, end: number] | null;
  /** Which table it is a cell of, counted from 1; 0 outside one. */
  table: number;
};

const FONT_SWITCHES = /^(?:it|bf|rm|sf|tt|sc|sl|em|itshape|bfseries|scshape|slshape|upshape|mdseries|rmfamily|sffamily|ttfamily|normalfont|tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge)$/;
const SPACES = /^(?:quad|qquad|enspace|thinspace|space|hfill|hfil|vfill|xspace|protect|relax|noindent|indent|centering|raggedright|raggedleft|justify|newpage|clearpage|cleardoublepage|pagebreak|nopagebreak|nolinebreak|allowbreak|smallskip|medskip|bigskip|appendix|maketitle|tableofcontents|frontmatter|mainmatter|backmatter|onecolumn|widetext|balance|sloppy|null|leavevmode|ignorespaces|unskip|FloatBarrier|midrule|toprule|bottomrule|hline|bigbreak|medbreak|smallbreak|endgroup|begingroup|bgroup|egroup|makeatletter|makeatother|fi|else|ldots|dots|textellipsis|textendash|textemdash|textquotedblleft|textquotedblright|textquoteleft|textquoteright|textbackslash|textasciitilde|textasciicircum|textunderscore|slash|lq|rq)$/;
/** Commands that print nothing, with how many braced arguments they take. */
const QUIET = new Map(Object.entries({
  label: 1, vspace: 1, hspace: 1, setlength: 2, addtolength: 2, setcounter: 2, addtocounter: 2, stepcounter: 1,
  refstepcounter: 1, index: 1, nocite: 1, color: 1, pagestyle: 1, thispagestyle: 1, bibliographystyle: 1, bibliography: 1, addbibresource: 1,
  includegraphics: 1, usepackage: 1, hypersetup: 1, captionsetup: 1, graphicspath: 1, cmidrule: 1, cline: 1, rule: 2, raisebox: 1, pdfbookmark: 2,
  phantomsection: 0, newlength: 1, linespread: 1, selectfont: 0, fontsize: 2, arraystretch: 0, addcontentsline: 3, markboth: 2, markright: 1,
  hypertarget: 1, tikzset: 1, definecolor: 3, rowcolor: 1, cellcolor: 1, columncolor: 1, vphantom: 1, hphantom: 1, phantom: 1, footnotemark: 0,
  providecommand: 2, newcommand: 2, renewcommand: 2, DeclareMathOperator: 2, newtheorem: 2, theoremstyle: 1, bibinfo: 2, bibfield: 2,
  enlargethispage: 1,
}));
/** Title-page commands whose text is not the article's. */
const FRONT = new Set(['author', 'affiliation', 'affil', 'address', 'email', 'thanks', 'date', 'pacs', 'orcid', 'orcidlink', 'collaboration', 'altaffiliation', 'institute', 'institution', 'preprint', 'corresponding', 'homepage', 'homepageURL', 'authornote', 'altaffilmark', 'authorrunning', 'titlerunning', 'shorttitle', 'shortauthors', 'correspondingauthor', 'noaffiliation', 'received', 'accepted', 'published', 'icmlauthor', 'icmlaffiliation', 'icmltitlerunning', 'icmlcorrespondingauthor', 'IEEEauthorblockN', 'IEEEauthorblockA', 'ccsdesc', 'copyrightyear', 'acmDOI', 'markboth', 'nolinenumbers', 'linenumbers']);
/** Commands whose argument is a block of its own in the published text. */
const OWNERS = new Set(['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'title', 'icmltitle', 'subtitle', 'caption', 'subcaption', 'captionof', 'subfloat', 'subfigure', 'abstract', 'footnotetext', 'acknowledgments', 'acknowledgements', 'abst', 'keywords', 'icmlkeywords']);
/** Commands read as one printed thing, with how many braced arguments they take. */
const ATOMS = new Map(Object.entries({
  url: 1, path: 1, nolinkurl: 1, doi: 1, SI: 2, si: 1, qty: 2, unit: 1, num: 1, ang: 1, SIrange: 3, numrange: 2, ce: 1, texorpdfstring: 2,
  ensuremath: 1, verb: 0, lstinline: 0, mintinline: 2, tikz: 1, footnotemark: 0, eqref: 1, hyperref: 1, gls: 1, Gls: 1, glspl: 1, Glspl: 1,
  acs: 1, acl: 1, ac: 1, acp: 1, acrshort: 1, acrlong: 1, acrfull: 1, ion: 2, isotope: 1, today: 0, thesection: 0,
}));
const REFERENCE = /^(?:[Cc]ref(?:range)?|[Aa]utoref|[a-zA-Z]*ref|[Cc]refs)$/;
const CITATION = /^(?:[a-zA-Z]*[Cc]ite[a-zA-Z]*|onlinecite)$/;
const DISPLAY = /^(?:equation|align|gather|multline|eqnarray|displaymath|math|flalign|alignat|subequations|dmath|dgroup|IEEEeqnarray|equationarray|empheq)\*?$/;
const OPAQUE = /^(?:verbatim|Verbatim|lstlisting|minted|tikzpicture|pgfpicture|picture|algorithmic|algorithm2e|comment|filecontents|thebibliography|axis|quantikz|circuitikz|CCSXML|asy|overpic|forest|tikzcd|code|alltt)\*?$/;
const ACCENTS = new Set(['`', "'", '^', '"', '~', '=', '.', 'u', 'v', 'H', 't', 'c', 'd', 'b', 'k', 'r']);
const LETTERS = new Map(Object.entries({ ss: 'ß', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', o: 'ø', O: 'Ø', l: 'ł', L: 'Ł', aa: 'å', AA: 'Å', i: 'i', j: 'j', dh: 'ð', DH: 'Ð', th: 'þ', TH: 'Þ' }));
/** A length given to a TeX parameter: `\vskip -8pt plus 1pt`, `\parindent=0pt`. */
const LENGTH = /\s*=?\s*[-+]?(?:\d*\.?\d*\s*(?:true\s*)?(?:pt|em|ex|cm|mm|in|bp|pc|sp|dd|mu|fill?l?)(?![A-Za-z])|\d*\.?\d*\\[A-Za-z@]+|\d+)(?:\s*(?:plus|minus)\s*[-+]?\d*\.?\d*\s*(?:pt|em|ex|cm|mm|in|bp|pc|sp|fill?l?))*/y;
const TAKES_LENGTH = /^(?:vskip|hskip|kern|mskip|parindent|parskip|baselineskip|tabcolsep|arraycolsep|looseness|abovecaptionskip|belowcaptionskip|abovedisplayskip|belowdisplayskip|textfloatsep|floatsep|intextsep|penalty|hangindent|hangafter|leftskip|rightskip|tolerance|emergencystretch|clubpenalty|widowpenalty|columnsep)$/;
const MAX_DEPTH = 24;

/** A word as both sides compare it: no case, no accents, no ligatures. */
export const foldWord = (word: string) => word.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** The index after the group that opens at `open`, or -1 when it never closes. */
export function groupEnd(text: string, open: number): number {
  const opener = text[open];
  const closer = opener === '[' ? ']' : '}';
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    const char = text[at];
    if (char === '\\') at += 1;
    else if (char === '%') {
      const line = text.indexOf('\n', at);
      if (line < 0) return -1;
      at = line;
    } else if (char === '{' && opener === '[') {
      const inner = groupEnd(text, at);
      if (inner < 0) return -1;
      at = inner - 1;
    } else if (char === opener) depth += 1;
    else if (char === closer && (depth -= 1) === 0) return at + 1;
  }
  return -1;
}

/** The index after blanks and comments that TeX skips before an argument, never past a blank line. */
function beforeArgument(text: string, from: number): number {
  let at = from;
  let lines = 0;
  for (;;) {
    if (text[at] === ' ' || text[at] === '\t' || text[at] === '\r') at += 1;
    else if (text[at] === '\n') {
      if ((lines += 1) > 1) return from;
      at += 1;
    } else if (text[at] === '%') {
      const line = text.indexOf('\n', at);
      if (line < 0) return from;
      at = line + 1;
    } else return at;
  }
}

/** The index after a command's optional arguments and up to `count` braced ones. */
function argumentsEnd(text: string, from: number, count: number): number {
  let end = from;
  for (let braced = 0; ;) {
    const at = beforeArgument(text, end);
    if (text[at] === '[' && at === end) {
      const close = groupEnd(text, at);
      if (close < 0) return end;
      end = close;
    } else if (text[at] === '{' && braced < count) {
      const close = groupEnd(text, at);
      if (close < 0) return end;
      end = close;
      braced += 1;
    } else return end;
  }
}

function environmentEnd(text: string, name: string, from: number): [number, number] | null {
  let depth = 1;
  const pattern = /\\(begin|end)\s*\{([^{}]*)\}/g;
  pattern.lastIndex = from;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match[2] !== name) continue;
    depth += match[1] === 'begin' ? 1 : -1;
    if (!depth) return [match.index, pattern.lastIndex];
  }
  return null;
}

export type DisplayFormula = { file: number; start: number; end: number };

/** Reads the document from `root`, following the files it inputs in the order they print. */
export function scanSource(files: readonly SourceFile[], root: string): { runs: SourceRun[]; displays: DisplayFormula[] } {
  const byPath = new Map(files.map((file, index) => [file.path.replace(/^\.\//, ''), index]));
  const runs: SourceRun[] = [];
  const displays: DisplayFormula[] = [];
  const included = new Set<number>();
  let tables = 0;

  function resolve(name: string, from: number): number | undefined {
    const clean = name.trim().replace(/^\.\//, '').replace(/^"|"$/g, '');
    const folder = files[from].path.includes('/') ? files[from].path.replace(/[^/]*$/, '') : '';
    for (const path of [clean, `${clean}.tex`, folder + clean, `${folder}${clean}.tex`]) {
      const index = byPath.get(path);
      if (index !== undefined) return index;
    }
    return undefined;
  }

  function read(file: number, from: number, to: number, owner: string, ownerStart: number, envDepth: number, outer: SourceRun['outer'], nesting: number, table: number) {
    const text = files[file].content;
    let run: SourceRun = { file, tokens: [], start: from, end: from, owner, ownerStart, depth: envDepth, outer, table: Math.abs(table) };
    const later: (() => void)[] = [];
    let at = from;
    const groups: boolean[] = [];

    const cut = (resume: number) => {
      run.end = at;
      if (run.tokens.some(token => token.kind === 'word' || token.kind === 'atom')) runs.push(run);
      // Groups stay open across a cut: their closing brace belongs to no run.
      groups.fill(false);
      run = { file, tokens: [], start: resume, end: resume, owner, ownerStart, depth: envDepth, outer, table: Math.abs(table) };
      at = resume;
    };
    const display = (end: number) => {
      displays.push({ file, start: at, end });
      cut(end);
    };
    const token = (kind: SourceToken['kind'], value: string, end: number) => {
      run.tokens.push({ kind, text: value, start: at, end });
      at = end;
    };

    while (at < to) {
      const char = text[at];
      if (char === '%') {
        const line = text.indexOf('\n', at);
        at = line < 0 || line >= to ? to : line + 1;
        while (at < to && (text[at] === ' ' || text[at] === '\t')) at += 1;
        continue;
      }
      if (char === '\n') {
        const blank = /\n[ \t\r]*(?:\n[ \t\r]*)+/y;
        blank.lastIndex = at;
        const match = blank.exec(text);
        if (match) cut(Math.min(to, at + match[0].length));
        else at += 1;
        continue;
      }
      if (char === '{') {
        groups.push(true);
        token('open', '', at + 1);
        continue;
      }
      if (char === '}') {
        if (groups.pop()) token('close', '', at + 1);
        else cut(at + 1);
        continue;
      }
      if (char === '&' && table > 0) {
        cut(at + 1);
        continue;
      }
      if (char === '$') {
        const doubled = text[at + 1] === '$';
        let end = at + (doubled ? 2 : 1);
        while (end < to && !(text[end] === '$' && (!doubled || text[end + 1] === '$'))) end += text[end] === '\\' ? 2 : 1;
        end = Math.min(to, end + (doubled ? 2 : 1));
        if (doubled) display(end);
        else token('atom', 'math', end);
        continue;
      }
      if (char === '\\') {
        const name = /[A-Za-z@]+/y;
        name.lastIndex = at + 1;
        const command = name.exec(text)?.[0] ?? '';
        if (!command) {
          const next = text[at + 1] ?? '';
          if (next === '[') {
            const close = text.indexOf('\\]', at + 2);
            display(close < 0 ? to : close + 2);
          } else if (next === '(') {
            const close = text.indexOf('\\)', at + 2);
            token('atom', 'math', close < 0 ? to : close + 2);
          } else if (next === '\\') {
            const end = argumentsEnd(text, at + (text[at + 2] === '*' ? 3 : 2), 0);
            if (table > 0 && !groups.includes(true)) cut(end);
            else token('atom', 'break', end);
          } else if (ACCENTS.has(next)) readWord();
          else at += 2;
          continue;
        }
        let after = at + 1 + command.length;
        const starred = text[after] === '*';
        if (starred) after += 1;
        if (command === 'begin' || command === 'end') {
          const environment = /\s*\{([^{}]*)\}/y;
          environment.lastIndex = after;
          const found = environment.exec(text);
          if (!found) { at = after; continue; }
          const [whole, label] = found;
          const body = after + whole.length;
          if (command === 'end') {
            cut(body);
            continue;
          }
          const inside = environmentEnd(text, label, body);
          if (inside && DISPLAY.test(label)) {
            display(inside[1]);
            continue;
          }
          if (!inside || OPAQUE.test(label)) {
            cut(inside ? inside[1] : body);
            continue;
          }
          const tabular = /^(?:tabular|tabularx|tabulary|longtable|array|tabu|tblr|supertabular|deluxetable)\*?$/.test(label);
          // `\begin{paragraph}{Its heading}`, the environment form of a heading.
          if (OWNERS.has(label) && label !== 'abstract' && text[body] === '{') {
            const close = groupEnd(text, body);
            if (close > 0) {
              const begin = at;
              cut(close);
              if (nesting < MAX_DEPTH) read(file, body + 1, close - 1, label, begin, envDepth, outer, nesting + 1, 0);
              continue;
            }
          }
          // The arguments of an environment (a placement, a column layout) are not its text.
          let start = argumentsEnd(text, body, tabular ? (/^(?:tabularx|tabular\*|tabulary)$/.test(label) ? 2 : 1) : /^(?:minipage|adjustbox|multicols|wrapfigure|wraptable|subfigure|subtable|adjustwidth|spacing|list|restatable)\*?$/.test(label) ? 2 : 0);
          if (start > inside[0]) start = body;
          const bracket = beforeArgument(text, body);
          const named = text[bracket] === '[' && !tabular && !/^(?:figure|table|algorithm|algorithmic|wrap|sideways|SC|float|itemize|enumerate|description|minipage|tcolorbox|mdframed|spacing|multicols|adjust|sub)/i.test(label);
          if (named && start === body) start = Math.max(body, groupEnd(text, bracket));
          const begin = at;
          cut(start);
          // `\begin{theorem}[Its name]`: the name is printed inside the label the class writes.
          if (named && start > bracket && nesting < MAX_DEPTH) read(file, bracket + 1, groupEnd(text, bracket) - 1, 'label', begin, envDepth + 1, outer ?? [begin, inside[1]], nesting + 1, 0);
          if (label === 'document' || nesting >= MAX_DEPTH) { at = start; run.start = start; continue; }
          read(file, start, inside[0], label === 'abstract' ? 'abstract' : owner, ownerStart, envDepth + 1, outer ?? [begin, inside[1]], nesting + 1, tabular ? tables += 1 : /^(?:minipage|itemize|enumerate)$/.test(label) ? -Math.abs(table) : table);
          at = inside[1];
          run.start = at;
          continue;
        }
        if (command === 'item' || command === 'bibitem') {
          cut(argumentsEnd(text, after, command === 'bibitem' ? 1 : 0));
          continue;
        }
        if (command === 'tabularnewline' || command === 'cr') {
          cut(after);
          continue;
        }
        if (command === 'par' || command === 'newline' || command === 'linebreak') {
          if (command === 'par') cut(after);
          else token('atom', 'break', after);
          continue;
        }
        if (command === 'iffalse') {
          const close = /\\fi(?![A-Za-z])/g;
          close.lastIndex = after;
          at = close.exec(text) ? close.lastIndex : to;
          continue;
        }
        if (/^(?:input|include|subfile|InputIfFileExists)$/.test(command)) {
          const target = /\s*(?:\{([^{}]*)\}|([^\s{}\\]+))/y;
          target.lastIndex = after;
          const found = target.exec(text);
          const index = found && resolve(found[1] ?? found[2], file);
          cut(found ? after + found[0].length : after);
          if (typeof index === 'number' && !included.has(index) && nesting < MAX_DEPTH) {
            included.add(index);
            read(index, 0, files[index].content.length, owner, ownerStart, envDepth, outer && index === file ? outer : null, nesting + 1, table);
          }
          continue;
        }
        if (/^(?:def|gdef|edef|xdef|let)$/.test(command)) {
          const brace = text.indexOf('{', after);
          const line = text.indexOf('\n', after);
          at = command === 'let' || brace < 0 || (line >= 0 && line < brace) ? (line < 0 ? to : line) : Math.max(after, groupEnd(text, brace));
          continue;
        }
        if (FRONT.has(command)) {
          cut(argumentsEnd(text, after, 1));
          continue;
        }
        if (OWNERS.has(command)) {
          if ((command === 'subfloat' || command === 'subfigure') && text[after] === '[') {
            // The caption of a panel is its optional argument; the braces hold the picture.
            const close = groupEnd(text, after);
            const begin = at;
            cut(close < 0 ? after : close);
            if (close > 0 && nesting < MAX_DEPTH) read(file, after + 1, close - 1, command, begin, envDepth, outer, nesting + 1, 0);
            continue;
          }
          const optional = argumentsEnd(text, after, command === 'captionof' ? 1 : 0);
          const open = beforeArgument(text, optional);
          const close = text[open] === '{' ? groupEnd(text, open) : -1;
          if (close < 0) { cut(after); continue; }
          const begin = at;
          cut(close);
          if (nesting < MAX_DEPTH) read(file, open + 1, close - 1, command, begin, envDepth, outer, nesting + 1, 0);
          continue;
        }
        if (command === 'footnote') {
          const open = beforeArgument(text, argumentsEnd(text, after, 0));
          const close = text[open] === '{' ? groupEnd(text, open) : -1;
          if (close < 0) { at = after; continue; }
          const begin = at;
          token('atom', 'footnote', close);
          // Its text is a note of its own, read once the run it hangs from is whole.
          if (nesting < MAX_DEPTH) later.push(() => read(file, open + 1, close - 1, 'footnote', begin, envDepth, outer, nesting + 1, 0));
          continue;
        }
        if (command === 'verb' || command === 'lstinline') {
          const close = text.indexOf(text[after] === '{' ? '}' : text[after], after + 1);
          token('atom', 'code', close < 0 ? after : close + 1);
          continue;
        }
        if (LETTERS.has(command) || (command.length === 1 && ACCENTS.has(command))) {
          readWord();
          continue;
        }
        if (CITATION.test(command) && command !== 'nocite') {
          token('atom', 'cite', argumentsEnd(text, after, 1));
          continue;
        }
        if (TAKES_LENGTH.test(command)) {
          LENGTH.lastIndex = after;
          token('quiet', command, LENGTH.exec(text) ? LENGTH.lastIndex : after);
          continue;
        }
        const quiet = QUIET.get(command);
        if (quiet !== undefined) {
          token('quiet', command, argumentsEnd(text, after, quiet));
          continue;
        }
        const atom = ATOMS.get(command);
        if (atom !== undefined || REFERENCE.test(command)) {
          token('atom', atom === undefined || command === 'eqref' ? 'ref' : command, argumentsEnd(text, after, atom ?? 1));
          continue;
        }
        if (FONT_SWITCHES.test(command)) {
          token('quiet', 'font', after);
          continue;
        }
        if (SPACES.test(command)) {
          token('quiet', 'space', after);
          continue;
        }
        if (command === 'multicolumn' || command === 'multirow' || command === 'href' || command === 'textcolor' || command === 'colorbox') {
          // The leading arguments lay the text out; the last one is the text.
          const layout = argumentsEnd(text, after, command === 'multicolumn' || command === 'multirow' ? 2 : 1);
          const open = beforeArgument(text, layout);
          if (text[open] === '{') {
            groups.push(true);
            token('open', command, open + 1);
            continue;
          }
        }
        // Any other command: its argument, when it has one, is read as text it wraps.
        const open = argumentsEnd(text, after, 0);
        if (text[open] === '{') {
          groups.push(true);
          token('open', command, open + 1);
        } else token('atom', 'command', after);
        continue;
      }
      if (/[\p{L}\p{N}]/u.test(char) || (char >= '\ud800' && char <= '\udbff')) {
        readWord();
        continue;
      }
      at += 1;
    }
    at = to;
    cut(to);
    for (const visit of later) visit();

    /** A run of letters and digits, reading accent commands as the letters they print. */
    function readWord() {
      const begin = at;
      let word = '';
      let end = at;
      while (end < to) {
        const code = text.codePointAt(end);
        if (code === undefined) break;
        const letter = String.fromCodePoint(code);
        if (/[\p{L}\p{N}\p{M}]/u.test(letter)) {
          word += letter;
          end += letter.length;
          continue;
        }
        if (letter !== '\\') break;
        const accent = /\\(?:([`'^"~=.])\s*|([uvHtcdbkr])(?:\s+|(?=\{)))(?:\{\s*(\\?[A-Za-z]*)\s*\}|(\\[ij](?![A-Za-z])\s?|[A-Za-z]))/y;
        accent.lastIndex = end;
        const accented = accent.exec(text);
        if (accented) {
          word += (accented[3] ?? accented[4]).replace('\\', '').trim();
          end = accent.lastIndex;
          continue;
        }
        const special = /\\([A-Za-z]+)(?:\{\}|\s)?/y;
        special.lastIndex = end;
        const found = special.exec(text);
        const printed = found && LETTERS.get(found[1]);
        if (!found || !printed) break;
        word += printed;
        end = special.lastIndex;
      }
      // An accent command with nothing it can be read on: skipped as one character.
      if (end === begin) { at = begin + 2; return; }
      token('word', foldWord(word), end);
    }
  }

  const index = byPath.get(root.replace(/^\.\//, ''));
  if (index === undefined) return { runs, displays };
  included.add(index);
  read(index, 0, files[index].content.length, '', -1, 0, null, 0, 0);
  return { runs, displays };
}
