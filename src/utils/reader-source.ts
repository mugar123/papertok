import type { Block, Cell, Formula, FullText, Inline, Reference } from './full-text.ts';
import { safeExternalUrl } from './external-url.ts';
import { escapeText, headingCommand, MAX_LIST_DEPTH } from './reader-version-latex.ts';

// graphicx picks page one by default, so pdfTeX counts the pages first. In DVI mode nothing can
// count them and the figure is included as it is. The Reader reads \ReaderPDF by name.
const PDF_FIGURE = String.raw`\newcommand{\ReaderPDF}[2][]{%
  \ifdefined\pdfximage
    \ifnum\pdfoutput>0
      \pdfximage{#2}%
      \ifnum\pdflastximagepages=1
        \includegraphics[#1]{#2}%
      \else
        \emph{[Figure unavailable. The source PDF has multiple pages.]}%
      \fi
    \else
      \includegraphics[#1]{#2}%
    \fi
  \else
    \emph{[Use pdfLaTeX to include this figure.]}%
  \fi}`;

// Only pass through commands provided by the article's fixed preamble. A Reader formula
// can come from an external paper or a chat, including its own macro definitions.
const MATH_COMMANDS = new Set(`
  alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa varkappa lambda mu nu xi pi varpi
  rho varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega
  left right middle big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr langle rangle lceil rceil lfloor rfloor
  lbrace rbrace lvert rvert lVert rVert vert Vert parallel perp mid nmid backslash infty partial nabla ell hbar imath jmath
  frac dfrac tfrac binom dbinom tbinom sqrt overline underline overbrace underbrace overset underset stackrel boxed
  hat widehat check vec dot ddot tilde widetilde bar breve acute grave overrightarrow overleftarrow prime
  cdot circ bullet star ast times div pm mp cap cup setminus oplus ominus odot otimes oslash wedge vee land lor neg
  sum prod coprod bigcup bigcap bigoplus bigotimes bigvee bigwedge int iint iiint oint limits nolimits substack
  lim limsup liminf inf sup min max arg det dim ker gcd log ln exp sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh
  mod pmod bmod equiv approx asymp sim simeq cong propto le leq ge geq ne neq ll gg lesssim gtrsim prec succ
  subset supset subseteq supseteq subsetneq supsetneq in notin ni not exists forall emptyset varnothing Re Im aleph
  to mapsto gets rightarrow leftarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow longrightarrow longleftarrow
  longleftrightarrow Longrightarrow Longleftarrow Longleftrightarrow uparrow downarrow implies iff dots ldots cdots vdots ddots
  text textrm textnormal textit textbf texttt mbox mathrm mathit mathsf mathbf mathcal mathbb mathfrak mathtt boldsymbol
  rm bf it cal operatorname mathop mathbin mathrel mathord mathopen mathclose mathpunct mathinner
  quad qquad enspace thinspace displaystyle textstyle scriptstyle scriptscriptstyle phantom vphantom hphantom S
`.trim().split(/\s+/));

export function printableMath(tex: string, macros: FullText['mathMacros']) {
  if (tex.includes('^^') || /[^\x20-\x7e]/.test(tex)) return false;
  // An array preamble can run arbitrary column code and expand repetition counts.
  if (/\\begin\{array\}(?! *\{[clr|]{1,32}\})/.test(tex)) return false;
  const groups: string[] = [];
  for (const [token, action, environment] of tex.matchAll(/\\(begin|end)\{(aligned|gathered|cases|[pbBvV]?matrix|smallmatrix|array)\}|\\[a-zA-Z]+|\\.?|[{}%#$&]/g)) {
    if (action === 'begin') groups.push(environment);
    else if (action === 'end') {
      if (groups.pop() !== environment) return false;
    } else if (token === '{') groups.push('{');
    else if (token === '}') {
      if (groups.pop() !== '{') return false;
    } else if (token === '&' || token === '\\\\') {
      if (!groups.length || groups.at(-1) === '{') return false;
    } else if (macros && Object.hasOwn(macros, token)) return false;
    else if (!/^\\[{}%&#$_,;:! |/]$/.test(token) && !MATH_COMMANDS.has(token.slice(1))) return false;
  }
  return !groups.length;
}

// TeX4ht emits typographic ligatures in prose. Normalizing the whole string with
// NFKC would also change scientific notation such as superscript digits.
const text = (value: string) => escapeText(value.normalize('NFC').replace(/[ﬀ-ﬆ]/gu, char => char.normalize('NFKC')), true);

// Use accents for operators that span the base. Other scripts keep their
// vertical position, even on an expression made up of several terms.
const OVER_ACCENTS = new Map([
  ['→', 'overrightarrow'], ['←', 'overleftarrow'], ['¯', 'overline'], ['‾', 'overline'],
  ['^', 'widehat'], ['ˆ', 'widehat'], ['~', 'widetilde'], ['˜', 'widetilde'],
  ['˙', 'dot'], ['¨', 'ddot'], ['⏞', 'overbrace'],
]);

// Saved Reader MathML is sanitized at ingestion. Convert a complete expression or
// leave it for the Reader to print, since skipping a single term changes the result.
function mathFromMarkup(source: string): string | null {
  if (typeof DOMParser === 'undefined' || /<!|<\?/.test(source)) return null;
  const root = new DOMParser().parseFromString(source, 'application/xml').documentElement;
  if (root.localName !== 'math') return null;

  function convert(node: Element, depth: number): string | null {
    if (depth > 64) return null;
    const name = node.localName;
    const children = [...node.children];
    const variant = node.getAttribute('mathvariant');
    if (!children.length) {
      const value = node.textContent?.trim() ?? '';
      if (!value) return null;
      if (name === 'mi' && /^[a-zA-Z]+$/.test(value)) {
        if (variant === 'bold') return `\\mathbf{${value}}`;
        if (variant === 'double-struck') return `\\mathbb{${value}}`;
        if (variant === 'italic') return value.length === 1 ? value : `\\mathit{${value}}`;
        if (variant && variant !== 'normal') return null;
        return value.length > 1 || variant ? `\\mathrm{${value}}` : value;
      }
      if (variant) return null;
      if (name === 'mn' && /^[0-9.,]+$/.test(value)) return value;
      if (name === 'mtext') return `\\text{${text(value)}}`;
      if (name === 'mo' && /^[+*/()=,.;:<>|!?[\]-]+$/.test(value)) return value;
      // The shared text serializer already knows Greek letters and mathematical signs.
      if ((name === 'mo' || name === 'mi') && [...value].length === 1) {
        return /^\\ensuremath\{(.+)\}$/.exec(text(value))?.[1] ?? null;
      }
      return null;
    }
    if (variant || [...node.childNodes].some(child => child.nodeType === 3 && child.textContent?.trim())) return null;
    if (name === 'semantics' && children.slice(1).every(child => child.localName === 'annotation')) {
      return convert(children[0], depth + 1);
    }
    if (name === 'mover' && children.length === 2 && node.getAttribute('accent') !== 'false'
      && children[1].localName === 'mo' && !children[1].children.length) {
      const command = OVER_ACCENTS.get(children[1].textContent?.trim() ?? '');
      if (command) {
        const base = convert(children[0], depth + 1);
        return base ? `\\${command}{${base}}` : null;
      }
    }
    if (name === 'mtable') {
      const width = children[0].children.length;
      // amsmath matrices have ten columns by default. Leave labelled rows,
      // spans and asymmetric grids to the original MathML.
      if (!width || width > 10 || !children.every(row => row.localName === 'mtr' && row.children.length === width
        && [...row.children].every(cell => cell.localName === 'mtd' && !cell.hasAttribute('rowspan') && !cell.hasAttribute('columnspan')))) return null;
    }
    const parts = children.map(child => convert(child, depth + 1));
    if (!parts.every(part => part !== null)) return null;
    const [base, second, third] = parts;
    switch (name) {
      case 'math':
      case 'mrow':
      case 'mtd':
      case 'menclose':
      case 'msqrt': {
        // TeX4ht can emit a separate mn for every digit of one number.
        const row = parts.map((part, index) => {
          const digit = children[index].localName === 'mn' && children[index - 1]?.localName === 'mn';
          return index && !digit ? ` ${part}` : part;
        }).join('');
        if (name === 'menclose') return node.getAttribute('notation') === 'box' ? `\\boxed{${row}}` : null;
        return name === 'msqrt' ? `\\sqrt{${row}}` : row;
      }
      case 'mover': return parts.length === 2 ? `\\overset{${second}}{${base}}` : null;
      case 'munder': return parts.length === 2 ? `\\underset{${second}}{${base}}` : null;
      case 'munderover': return parts.length === 3 ? `\\mathop{${base}}\\limits_{${second}}^{${third}}` : null;
      case 'mtr': return node.parentElement?.localName === 'mtable' ? parts.join(' & ') : null;
      case 'mtable': return `\\begin{matrix}${parts.join(' \\\\ ')}\\end{matrix}`;
      case 'mfrac': return parts.length === 2 && !node.hasAttribute('linethickness') ? `\\frac{${base}}{${second}}` : null;
      case 'mroot': return parts.length === 2 ? `\\sqrt[{${second}}]{${base}}` : null;
      case 'msub':
      case 'msup':
      case 'msubsup': {
        if (parts.length !== (name === 'msubsup' ? 3 : 2)) return null;
        const atom = /^[A-Za-z0-9]$|^\\[A-Za-z]+$/.test(base) ? base : `{${base}}`;
        if (name === 'msup') return `${atom}^{${second}}`;
        return `${atom}_{${second}}` + (third ? `^{${third}}` : '');
      }
      default: return null;
    }
  }
  return convert(root, 0);
}
const key = (id: string) => id.replace(/[^A-Za-z0-9.:-]/gu, char => `_${char.codePointAt(0)}_`);
const anchor = (id?: string) => id ? `\\hypertarget{${key(id)}}{}` : '';
const label = (value?: string) => value ? `\\textbf{${text(value)}} ` : '';
const paragraphs = (parts: string[]) => parts.filter(Boolean).join('\n\n');

function link(href: string, content?: string) {
  const url = safeExternalUrl(href);
  if (!url || /[\\{}^$~|<>]/.test(url)) return content ? `${content} (${text(href)})` : text(href);
  return content ? `\\href{${text(url)}}{${content}}` : `\\url{${text(url)}}`;
}

export function readerCitation(ref: Reference) {
  const fields = [
    ref.authors.join(', '), ref.title, ref.venue, ref.year,
    ref.doi && `doi:${ref.doi}`, ref.pmid && `PMID ${ref.pmid}`, ref.arxiv && `arXiv:${ref.arxiv}`,
  ];
  let citation = ref.text;
  for (const field of fields) {
    if (!field || ref.text.includes(field)) continue;
    if (citation) citation += /[.!?]$/.test(citation) ? ' ' : '. ';
    citation += field;
  }
  return citation;
}

function reference(ref: Reference) {
  const url = ref.url && !ref.text.includes(ref.url) ? ` ${link(ref.url)}` : '';
  return `\\noindent${anchor(ref.id)}${label(ref.label && `[${ref.label}]`)}${text(readerCitation(ref))}${url}`;
}

// Match the native project's file signatures and budgets before creating it.
// A damaged figure should leave its caption and the rest of the project usable.
function localFigure(src: string) {
  const match = /^data:(image\/(?:png|jpeg)|application\/pdf);base64,/.exec(src);
  if (!match) return null;
  const data = src.slice(match[0].length);
  if (data.length % 4 || data.length > 4 * Math.ceil(16 * 1024 * 1024 / 3)
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  const size = data.length * 3 / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (size > 16 * 1024 * 1024 || btoa(atob(data.slice(-4))) !== data.slice(-4)) return null;
  const header = atob(data.slice(0, 12));
  if (match[1] === 'image/png' && header.startsWith('\x89PNG\r\n\x1a\n')) return { extension: 'png', size };
  if (match[1] === 'image/jpeg' && header.startsWith('\xff\xd8\xff')) return { extension: 'jpg', size };
  if (match[1] === 'application/pdf' && header.startsWith('%PDF-')) return { extension: 'pdf', size };
  return null;
}

/** The Mac app refuses the whole source when one address is longer (src-tauri/src/editor/reader-source.rs, URL_BYTES). */
const FIGURE_URL_MAX_BYTES = 8 * 1024;

/** The address of an image on the web, or '' for one the Mac app would not download. */
function figureUrl(src: string) {
  const url = safeExternalUrl(src);
  // A parsed address is ASCII, so its length is its size in bytes.
  return url.length <= FIGURE_URL_MAX_BYTES ? url : '';
}

/** A local LaTeX project for a saved Reader version. The print path uses the original
 * document when pdfLaTeX cannot reproduce a formula, image or character. With `remoteFigures`,
 * an image on the web is included as `figure-N`, without an extension, and listed in `figures`
 * for the Mac app to download. `missingFormula`: a formula has no LaTeX here, so a version made
 * from `tex` would lose it. */
export function readerSource(doc: FullText, title: string, { remoteFigures = false } = {}) {
  const assets: { path: string; src: string }[] = [];
  const figures: { path: string; url: string }[] = [];
  const originals: string[] = [];
  let needsPrint = doc.conversionErrors > 0 || Boolean(doc.readingIssues?.length);
  let multirow = false;
  let missingFormula = false;
  let figureBytes = 0;

  function unavailable(detail: string) {
    needsPrint = true;
    return `\\emph{[${text(detail)}]}`;
  }

  function attachImage(src: string, inline: boolean, alt?: string) {
    const name = `figure-${assets.length + figures.length + 1}`;
    if (assets.length + figures.length >= 4999) return null;
    const include = (command: string, path: string) =>
      `\\${command}[${inline ? 'height=1.5em' : 'width=\\linewidth,height=0.7\\textheight,keepaspectratio'}${alt ? `,alt={${text(alt)}}` : ''}]{${path}}`;
    if (remoteFigures && /^https?:/.test(src)) {
      const url = figureUrl(src);
      if (!url) return null;
      figures.push({ path: name, url });
      return include('includegraphics', name);
    }
    const file = localFigure(src);
    if (!file || figureBytes + file.size > 32 * 1024 * 1024) return null;
    const { extension } = file;
    figureBytes += file.size;
    const path = `${name}.${extension}`;
    assets.push({ path, src });
    return include(extension === 'pdf' ? 'ReaderPDF' : 'includegraphics', path);
  }

  function unresolvedFormula(description: string) {
    missingFormula = true;
    return `\\ReaderMissingFormula{${unavailable(description)}}`;
  }

  function image(src: string, inline = false, alt?: string) {
    const picture = attachImage(src, inline, alt);
    if (picture) return picture;
    const description = alt || (inline ? 'Formula image' : 'Figure');
    const missing = inline ? unresolvedFormula : unavailable;
    return missing(src.startsWith('https:') && figureUrl(src) ? `${description} (${src})` : `${description} unavailable in LaTeX`);
  }

  function formula(value: Formula, display = false, tag?: string) {
    const supplied = value.tex?.trim().replace(/[\n\r\t]+/g, ' ');
    let tex = supplied && printableMath(supplied, doc.mathMacros) ? supplied : null;
    const picture = !tex && value.image ? attachImage(value.image, !display, 'Formula image') : null;
    if (!tex && !picture && value.mathml) {
      const converted = mathFromMarkup(value.mathml);
      if (converted && printableMath(converted, doc.mathMacros)) tex = converted;
    }
    if (tex) {
      if (!display) return `\\(${tex}\\)`;
      return `\\[\n${tex}${tag ? ` \\tag*{${text(tag)}}` : ''}\n\\]`;
    }
    let source = supplied;
    if (!source && value.mathml) {
      source = `MathML formula ${originals.length + 1}`;
      // TeX recognizes ^^ escapes before it reads comments. XML character references
      // keep the original symbols recoverable without exposing commands or new lines.
      const markup = value.mathml.replace(/[\\^\p{Cc}\u2028\u2029]/gu, char => `&#${char.codePointAt(0)};`);
      originals.push(`% ${source}\n% ${markup}`);
    }
    let fallback: string;
    if (picture) {
      fallback = picture;
      if (source) {
        needsPrint = true;
        fallback = `% Reader formula ${text(source)}\n${fallback}`;
      }
    } else {
      fallback = unresolvedFormula(source || 'Formula unavailable');
    }
    return display ? `\\begin{center}\n${fallback}${tag ? ` \\quad ${text(tag)}` : ''}\n\\end{center}` : fallback;
  }

  function inline(nodes: Inline[]): string {
    return nodes.map(node => {
      switch (node.t) {
        case 'text': return text(node.text);
        case 'break': return '\\mbox{}\\newline{}';
        case 'math': return formula(node);
        case 'formula-image': return image(node.src, true);
        case 'link': return link(node.href, inline(node.children));
        case 'ref': return `\\hyperlink{${key(node.target)}}{${inline(node.children)}}`;
        case 'language':
        case 'highlight': return inline(node.children);
        case 'strong': return `\\textbf{${inline(node.children)}}`;
        case 'em': return `\\emph{${inline(node.children)}}`;
        case 'sup': return `\\textsuperscript{${inline(node.children)}}`;
        case 'sub': return `\\textsubscript{${inline(node.children)}}`;
        case 'code': return `\\texttt{${inline(node.children)}}`;
      }
    }).join('');
  }

  function table(rows: Cell[][]) {
    const occupied: number[] = [];
    let width = 0;
    // A row-spanning cell reserves its columns in each following row.
    function layout(row: Cell[], index: number) {
      let column = 0;
      const cells: (Cell | null)[] = [];
      for (const cell of row) {
        while (occupied[column] > index) {
          cells.push(null);
          column++;
        }
        const { rowSpan, colSpan } = cell;
        if (!Number.isInteger(rowSpan) || rowSpan < 1 || index + rowSpan > rows.length ||
            !Number.isInteger(colSpan) || colSpan < 1 || column + colSpan > 32) return null;
        for (let i = 0; i < colSpan; i++) {
          if (occupied[column] > index) return null;
          occupied[column++] = index + rowSpan;
        }
        cells.push(cell);
      }
      width = Math.max(width, column);
      return cells;
    }
    const grid = rows.map(layout);
    if (!width || !grid.every(row => row !== null)) {
      needsPrint = true;
      return paragraphs(rows.map(row => row.map(cell => inline(cell.content)).join(' \\quad '))) || unavailable('Table cells unavailable');
    }
    const column = (count: number) => `p{\\dimexpr\\linewidth*${count}/${width}-2\\tabcolsep\\relax}`;
    const lines = grid.map(row => {
      const cells = row.map(cell => {
        if (!cell) return '';
        let body = inline(cell.content);
        if (cell.header) body = `\\textbf{${body}}`;
        if (cell.rowSpan > 1) {
          multirow = true;
          body = `\\multirow{${cell.rowSpan}}{=}{${body}}`;
        }
        if (cell.colSpan > 1) body = `\\multicolumn{${cell.colSpan}}{${column(cell.colSpan)}}{${body}}`;
        return body;
      });
      // A citation such as [34] in the next row would otherwise be read as a spacing argument.
      return `${cells.join(' & ')} \\\\[0pt]`;
    });
    return `\\begin{longtable}{*{${width}}{${column(1)}}}\n\\hline\n${lines.join('\n')}\n\\hline\n\\end{longtable}`;
  }

  function blocks(items: Block[], depth = 0): string {
    return paragraphs(items.map(block => {
      switch (block.t) {
        case 'heading':
          // A section title is expanded again wherever it is repeated. Keep the target outside it.
          return anchor(block.id) + `\\${headingCommand(Math.floor(block.level) - 2)}*{${block.label ? text(block.label) + ' ' : ''}${inline(block.children)}}`;
        case 'p': return inline(block.children);
        case 'equation': return anchor(block.id) + formula(block, true, block.label);
        case 'list': {
          const environment = block.ordered ? 'enumerate' : 'itemize';
          const lines = block.items.map((item, index) => {
            const nested = block.itemBlocks?.[index];
            const body = nested?.length ? blocks(nested, depth + 1) : inline(item);
            if (depth < MAX_LIST_DEPTH) return `\\item{} ${body}`;
            needsPrint = true;
            return `${block.ordered ? `${index + 1}.` : '\\textbullet{}'} ${body}`;
          });
          if (!lines.length || depth >= MAX_LIST_DEPTH) return paragraphs(lines);
          return `\\begin{${environment}}\n${lines.join('\n')}\n\\end{${environment}}`;
        }
        case 'table':
          return paragraphs([anchor(block.id) + label(block.label) + inline(block.caption), table(block.rows)]);
        case 'figure': {
          const pictures = block.images.map(panel => paragraphs([
            anchor(panel.id) + image(panel.src, false, panel.alt), label(panel.label) + inline(panel.caption ?? []),
          ]));
          if (!pictures.length) pictures.push(unavailable('Figure unavailable'));
          const content = paragraphs([...pictures, label(block.label) + inline(block.caption)]);
          return `\\begin{center}\n${anchor(block.id)}${content}\n\\end{center}`;
        }
        case 'pdf-only':
          return unavailable(block.passages === 1 ? 'One passage is only in the PDF' : `${block.passages} passages are only in the PDF`);
      }
    }));
  }

  const heading = doc.title?.children.length
    ? label(doc.title.label) + inline(doc.title.children)
    : text(title);
  const article = paragraphs([
    heading && anchor(doc.title?.id) + `\\title{${heading}}\n\\author{}\n\\date{}\n\\maketitle`,
    doc.affiliations?.length ? `\\begin{center}\n\\small\n${paragraphs(doc.affiliations.map(text))}\n\\end{center}` : '',
    doc.abstract.length ? `\\begin{abstract}\n${blocks(doc.abstract)}\n\\end{abstract}` : '',
    blocks(doc.body),
    doc.notes.length ? '\\section*{Notes}' : '',
    ...doc.notes.map(note => `\\noindent${anchor(note.id)}\\textsuperscript{${text(note.label)}} ${inline(note.content)}`),
    doc.references.length ? '\\section*{References}\n\\raggedright' : '',
    ...doc.references.map(reference),
  ]);
  const tex = [
    '% Generated from the saved PaperTok Reader version.',
    ...(doc.license ? [`% Source license ${text(doc.license)}`] : []),
    '\\documentclass[11pt]{article}',
    '\\usepackage[T1]{fontenc}',
    '\\usepackage{amsmath,amssymb,graphicx,longtable}',
    ...(multirow ? ['\\usepackage{multirow}'] : []),
    '\\usepackage[hidelinks,bookmarks=false]{hyperref}',
    // Reader prints the saved math. An unrelated source edit must never turn
    // an unresolved formula into placeholder text in both Text and PDF.
    ...(missingFormula ? [String.raw`\DeclareRobustCommand{\ReaderMissingFormula}[1]{%
  \PackageError{PaperTok}{Replace the unresolved formula with LaTeX before building}{The saved Reader version still contains the original formula.}#1}`] : []),
    ...(assets.some(asset => asset.path.endsWith('.pdf')) ? [PDF_FIGURE] : []),
    '', '\\begin{document}', '', article, '', '\\end{document}', '', ...originals,
  ].join('\n');
  // Keep the original characters editable even when this font encoding cannot print them.
  if (/[^\x20-\x7e\nÀ-ĥĨ-ķĹ-ľŁ-ňŊ-ťŨ-ž–—‘’“”…†‡§¶£€¡¿]/u.test(tex)) needsPrint = true;
  return { tex, assets, figures, needsPrint, missingFormula };
}
