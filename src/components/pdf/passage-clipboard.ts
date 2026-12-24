// A formula copies as its source wherever it keeps one: the reader's in
// `data-tex` (an image in its alt, raw TeX as code), and KaTeX's own markup,
// which abstracts and titles render through ScientificText, in its MathML
// annotation. Copied as glyphs, `100\theta_*` reached the clipboard from WebKit
// as "100θ ∗ =", the subscript set loose among KaTeX's zero-width spaces.
const readerFormula = '.ft-math, .ft-formula-image, .ft-tex, .note-equation, .note-math';
const formulaSelector = `${readerFormula}, .katex`;
const elementOf = (node: Node) => node instanceof Element ? node : node.parentElement;
// The outermost formula around a node: a reader formula wraps its KaTeX, and a
// display formula's KaTeX sits inside `.katex-display`.
const formulaAround = (node: Node) => {
  const element = elementOf(node);
  return element?.closest(readerFormula) ?? element?.closest('.katex-display, .katex');
};

// The rewrite covers a selection inside the reader's article or inside one
// ScientificText (a title, an abstract) and the block that holds it. A wider
// one, across a card's title, authors and abstract or a whole page, keeps the
// browser's own copy, which follows the layout.
function withinOneText(common: Element) {
  if (common.closest('.ft-article, .scientific-text')) return true;
  return common.matches('p, h1, h2, h3, h4, h5, h6, li') && common.querySelectorAll('.scientific-text').length === 1;
}

export function selectedMathText(range: Range) {
  const common = elementOf(range.commonAncestorContainer);
  if (range.collapsed || !common || !withinOneText(common)) return null;
  if (!common.closest(formulaSelector) && !Array.from(common.querySelectorAll(formulaSelector)).some(formula => range.intersectsNode(formula))) return null;
  return passageClipboardText(range);
}

function formulaSource(formula: Element) {
  if (formula.matches('.katex')) {
    const tex = formula.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (!tex) return '';
    return formula.parentElement?.matches('.katex-display') ? `$$${tex}$$` : `$${tex}$`;
  }
  return formula.getAttribute('data-tex') || formula.getAttribute('alt') ||
    (formula.matches('.ft-tex') ? formula.textContent : Array.from(formula.querySelectorAll('math'), math => math.outerHTML).join(''));
}

export type PassageFormula = { tex: string; display: boolean };

/** A formula's TeX without its delimiters, or '' for one that has none. */
function formulaTex(formula: Element): PassageFormula {
  const source = formulaSource(formula).trim();
  // A formula with no TeX of its own copies as MathML, or names itself "Formula": neither is a source.
  if (source === 'Formula' || source.startsWith('<math')) return { tex: '', display: false };
  const wrapped = /^(\$\$|\\\[)([\s\S]*)(?:\$\$|\\\])$/.exec(source) ?? /^(\$|\\\()([\s\S]*)(?:\$|\\\))$/.exec(source);
  return {
    tex: (wrapped?.[2] ?? source).trim(),
    display: wrapped?.[1] === '$$' || wrapped?.[1] === '\\[' || Boolean(formula.closest('.ft-equation, .note-equation')),
  };
}

/** The formulas a passage covers, as the TeX a note about it can quote, in reading order. */
export function passageFormulas(passage: Range): PassageFormula[] {
  const common = elementOf(passage.commonAncestorContainer);
  if (!common) return [];
  const outer = formulaAround(common);
  const covered = outer ? [outer] : Array.from(common.querySelectorAll(formulaSelector))
    .filter(formula => !formula.parentElement?.closest(formulaSelector) && passage.intersectsNode(formula));
  const found = new Map<string, PassageFormula>();
  for (const formula of covered) {
    const { tex, display } = formulaTex(formula);
    if (tex) found.set(tex, { tex, display });
  }
  return [...found.values()];
}

/** Words of a passage, or a formula in it: its TeX, if it has any, and the characters it is drawn with. */
export type PassagePart = string | { tex: string; glyphs: string };

/** Where a formula goes among the words. Unicode leaves this one to programs, so no paper has it. */
const SLOT = '\uFDD0';

/** A passage as its card in Notes shows it, with each formula it reaches into whole. */
export function passageParts(passage: Range): PassagePart[] {
  const formulas: PassagePart[] = [];
  const words = passageClipboardText(passage, formula => {
    const { tex } = formulaTex(formula);
    // This is a copy of the article's formula: only what is drawn stays in it.
    for (const unseen of formula.querySelectorAll('annotation, .katex-mathml')) unseen.remove();
    formulas.push({ tex, glyphs: formula.textContent || formula.getAttribute('alt') || '' });
    return SLOT;
  }).split(SLOT);
  return words.flatMap((text, index) => [text, ...formulas.slice(index, index + 1)]).filter(Boolean);
}

export function passageClipboardText(selection: Range, write = formulaSource) {
  const range = selection.cloneRange();
  // The painter covers the entire formula when a selection reaches any of its glyphs.
  const startFormula = formulaAround(range.startContainer);
  const endFormula = formulaAround(range.endContainer);
  if (startFormula) range.setStartBefore(startFormula);
  if (endFormula) range.setEndAfter(endFormula);
  const inNote = elementOf(range.commonAncestorContainer)?.closest('.note-text');
  const fragment = range.cloneContents();
  for (const label of fragment.querySelectorAll('.ft-equation-body + .ft-label')) label.prepend(' ');
  for (const cell of fragment.querySelectorAll('td, th, .ft-label')) cell.append(' ');

  let text = '';
  let separator = '';
  function append(value: string) {
    if (!value) return;
    text += (text ? separator : '') + value;
    separator = '';
  }
  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      // A note's whitespace belongs to its author. A paper's source wraps need normalizing.
      if (inNote) return append(node.nodeValue ?? '');
      const prose = (node.nodeValue ?? '').replace(/\s+/g, ' ');
      if (prose.startsWith(' ')) separator ||= ' ';
      append(prose.trim());
      if (prose.endsWith(' ')) separator ||= ' ';
      return;
    }
    if (!(node instanceof Element) || node.matches('button, .ft-pdf-only, .visually-hidden, .vn-band, .katex-mathml')) return;
    if (node.matches(formulaSelector)) {
      const source = write(node);
      if (source) {
        append(source);
        return;
      }
    }
    node.childNodes.forEach(visit);
    if (node.matches('p, li, h2, h3, h4, figcaption, tr, .ft-equation')) separator = '\n\n';
  }
  fragment.childNodes.forEach(visit);
  return text;
}
