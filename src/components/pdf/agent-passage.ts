import { readerContent } from './reader-content.ts';
import type { AgentAnnotationAnswer } from '../../models/agent-bridge.ts';
import type { UnmarkablePart } from '../../utils/agent-paper-markdown.ts';
import type { PassageSelection } from './passage-range.ts';
import { annotationRange, passageFromRange } from './passage-range.ts';

// Finding the passage the reader's agent quoted (src-tauri/src/agent/annotations.rs) in the
// text the viewer painted. The agent copies its quote from the Markdown file it was given
// (utils/agent-paper-markdown.ts): emphasis marks, links, formulas as TeX, its own spacing.
// Both sides are therefore compared as their letters and digits alone, each formula one
// mark; whatever else differs (punctuation, spaces, hyphens, Markdown) stops mattering, except
// what changes a number: a decimal or thousands separator between digits, and a minus sign.
// Words the agent did not quote are never highlighted: there is no fuzzy match.

/** A formula's one mark: a private-use code point, which marksOf never takes from text. */
export const FORMULA = '\uE000';
const LETTER = /[\p{L}\p{N}]/u;
const DIGIT = /^\p{Nd}$/u;
/** A minus sign or a hyphen before a number, where it is no word's hyphen ("COVID-19", "3-4"). */
const SIGN = '\u2212';
const SIGNS = new Set(['-', SIGN]);
const SEPARATORS = new Set(['.', ',']);
/** A mark that continues a number on the page, so a quoted number cannot start or end inside it. */
const IN_NUMBER = /[\p{Nd}.,\u2212]/u;
/** One character as read: a base and the accents combined with it, in whichever form the text stores them. */
const CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;
/** A formula, drawn rather than set as text: one mark on either side. */
const FORMULA_SELECTOR = '.ft-math, .ft-tex, .ft-formula-image, .ft-equation-body';
/** A cell, a list item, a caption or the number of a heading, figure or table: its text is set apart from its neighbours'. */
const PART = 'li, td, th, figcaption, .ft-label';
/** What the page may set between two marks of one number: nothing, or one space, apostrophe or slash ("12 345", "12’345", "1/2"). */
const NUMBER_GAP = /^[ \u00A0\u2009\u202F/'\u2019]?$/u;
/** Fewer letters than this match too much of any paper to be a passage. */
const MIN_LETTERS = 12;
/** A passage is at most a few paragraphs, as the agent's instructions ask. */
const MAX_BLOCKS = 4;
/** When the middle of a quote differs from the page, both ends must still be found, this close. */
const END_LETTERS = 24;
const MAX_CANDIDATES = 5;
const MAX_ANSWER_TEXT = 300;

/** The paper's text as letters and digits, each with the node and offset it came from. */
export interface ArticleProjection {
  key: string;
  /** Per letter of `key`: the text node and the offsets of the character it came from, or the formula element (offsets -1). */
  nodes: Node[];
  offsets: number[];
  ends: number[];
  /** Per letter of `key`: the index of its block in `blocks`. */
  blockOf: number[];
  /** Per letter of `key`: whether the page sets it with the letter before as one number could be set: together, or a space, apostrophe or slash apart. */
  joined: boolean[];
  blocks: HTMLElement[];
  /** Per block: the heading of its section, and of its subsection when it is in one. */
  headings: Array<{ section?: string; subsection?: string }>;
}

const lastChar = (text: string) => Array.from(text.normalize('NFKC')).at(-1) ?? '';
const firstChar = (text: string) => Array.from(text.normalize('NFKC'))[0] ?? '';

/**
 * The marks `text` is compared by, each with the characters it came from: letters and digits
 * lowercased, a separator between digits, a sign before a number. Read by character rather
 * than by UTF-16 unit, so an accent stored apart from its letter, or a letter outside the
 * basic plane ("𝑥"), reads as the same letter. `before` and `after`: the text either side.
 */
export function marksOf(text: string, before = '', after = '') {
  const clusters = text.match(CLUSTER) ?? [];
  const marks: Array<{ mark: string; start: number; end: number }> = [];
  let start = 0;
  clusters.forEach((cluster, index) => {
    const end = start + cluster.length;
    const normalized = cluster.length === 1 && cluster.charCodeAt(0) < 128 ? cluster : cluster.normalize('NFKC');
    for (const char of normalized) {
      if (LETTER.test(char)) {
        marks.push({ mark: char.toLowerCase(), start, end });
      } else if (SEPARATORS.has(char) || SIGNS.has(char)) {
        const previous = lastChar(clusters[index - 1] ?? before);
        const next = firstChar(clusters[index + 1] ?? after);
        if (!DIGIT.test(next)) continue;
        if (SEPARATORS.has(char) && DIGIT.test(previous)) marks.push({ mark: char, start, end });
        else if (SIGNS.has(char) && !LETTER.test(previous)) marks.push({ mark: SIGN, start, end });
      }
    }
    start = end;
  });
  return marks;
}

/** The marks `text` is compared by, as one string: what any passage is matched on. */
export const lettersOf = (text: string) => marksOf(text).map(({ mark }) => mark).join('');

/** The text a formula draws: what a screen reader alone is given is not drawn. */
const drawnText = (formula: Node) => {
  const nodes: Node[] = [];
  const walker = document.createTreeWalker(formula, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) if (!node.parentElement?.closest('.katex-mathml')) nodes.push(node);
  return nodes;
};

/** What a formula draws, as marks. */
const drawnLetters = (formula: Node) => lettersOf(drawnText(formula).map(node => node.nodeValue ?? '').join(''));

/** At most `max` characters, cut between code points: a lone half of a pair would not reach the agent. */
const cut = (text: string, max: number) => {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
};

const headingText = (heading: HTMLElement) => cut(heading.textContent?.replace(/\s+/g, ' ').trim() ?? '', 200);

/** Reads the painted paper once; a later change to its text calls for a new projection. */
export function projectArticle(root: ParentNode): ArticleProjection {
  const projection: ArticleProjection = { key: '', nodes: [], offsets: [], ends: [], blockOf: [], joined: [], blocks: [], headings: [] };
  const letters: string[] = [];
  let section: string | undefined;
  let subsection: string | undefined;
  for (const block of readerContent(root).querySelectorAll<HTMLElement>('[data-passage]')) {
    if (block.matches('.ft-section')) { section = headingText(block); subsection = undefined; }
    else if (block.matches('.ft-subsection')) subsection = headingText(block);
    const index = projection.blocks.push(block) - 1;
    projection.headings.push({ section, subsection });
    const add = (letter: string, node: Node, offset: number, end: number, joined: boolean) => {
      letters.push(letter);
      projection.nodes.push(node);
      projection.offsets.push(offset);
      projection.ends.push(end);
      projection.blockOf.push(index);
      projection.joined.push(joined);
    };
    // The block's text and formulas in reading order, read first so a sign or a separator at
    // the edge of one text node sees the characters of its neighbour.
    const items: Node[] = [];
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let skipped: Element | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (skipped?.contains(node)) continue;
      if (node instanceof Element) {
        // The marks the reader's own highlights paint, and MathML read only by a screen reader.
        if (node.matches('.vn-band, .vn-ink, .katex-mathml')) skipped = node;
        else if (node.matches(FORMULA_SELECTOR)) { skipped = node; items.push(node); }
        continue;
      }
      items.push(node);
    }
    // What the page sets between the last letter and the next, or null where no number can
    // run on: at the start of a block or of a part of it, after a formula, and either side of
    // a footnote's or a citation's mark set above the line ("in 2019¹" is the year 2019).
    let gap: string | null = null;
    let part: Element | null = null;
    let noteMark: Element | null = null;
    items.forEach((node, at) => {
      if (node instanceof Element) { add(FORMULA, node, -1, -1, false); gap = null; return; }
      const text = node.nodeValue ?? '';
      const within = node.parentElement?.closest(PART) ?? null;
      const raised = node.parentElement?.closest('sup');
      const mark = raised?.querySelector('a[href^="#"]') ? raised : null;
      if (within !== part || mark !== noteMark) gap = null;
      part = within;
      noteMark = mark;
      // A point or a sign sees the text beside it as the file writes it: none from another part,
      // and none across the start of a superscript or subscript, where the file puts "^" or "_"
      // (the footnote mark after "in 2019." makes no decimal).
      const runsInto = (earlier: Node | undefined, later: Node | undefined) => {
        if (!earlier || !later || earlier instanceof Element || later instanceof Element) return false;
        const entered = later.parentElement?.closest('sup, sub');
        return (earlier.parentElement?.closest(PART) ?? null) === (later.parentElement?.closest(PART) ?? null) && !(entered && !entered.contains(earlier));
      };
      const before = runsInto(items[at - 1], node) ? (items[at - 1].nodeValue ?? '').slice(-4) : '';
      const after = runsInto(node, items[at + 1]) ? (items[at + 1].nodeValue ?? '').slice(0, 4) : '';
      const marks = marksOf(text, before, after);
      let from = 0;
      // One entry per UTF-16 unit of the key, so positions in it are positions in these arrays;
      // NFKC turns a ligature into several letters, each from the same place.
      for (const { mark, start, end } of marks) {
        const joined = gap !== null && NUMBER_GAP.test(gap + text.slice(from, start));
        for (let unit = 0; unit < mark.length; unit += 1) add(mark[unit], node, start, end, joined || unit > 0);
        gap = '';
        from = end;
      }
      if (gap !== null) gap += text.slice(from);
    });
  }
  projection.key = letters.join('');
  return projection;
}

/** The words `range` covers as letters, each formula one mark, with the letters `beside` them on either side. */
export function lettersIn({ key, nodes, offsets, ends }: ArticleProjection, range: Range, beside: number) {
  const first = (after: (at: number) => boolean) => {
    let low = 0;
    let high = nodes.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (after(middle)) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  const start = first(at => range.comparePoint(nodes[at], Math.max(0, offsets[at])) >= 0);
  const end = first(at => range.comparePoint(nodes[at], ends[at] < 0 ? nodes[at].childNodes.length : ends[at]) > 0);
  return { needle: key.slice(start, end), before: key.slice(Math.max(0, start - beside), start), after: key.slice(end, end + beside) };
}

/**
 * Inline math is `$…$` with no space inside either dollar. What a digit opens is money unless
 * no digit follows the closing dollar ("$5 million in 2019 and $6"); a formula may run straight
 * into a number ("$\sim$10 TB").
 */
const INLINE_MATH = /\$\$[\s\S]*?\$\$|\$(?=[^\s$\d])[^$\n]*?[^\s$]\$|\$(?=\d)[^$\n]*?[^\s$]\$(?!\d)/g;

/** The agent's quote as letters, its formulas (`$…$`, `$$…$$`, the image placeholder) one mark each. */
export function quoteLetters(quote: string) {
  const marked = quote
    .replace(/\[formula shown as an image\]/g, FORMULA)
    .replace(/\[([^\]]*)\]\([^)\s]*\)/g, '$1')
    .replace(INLINE_MATH, FORMULA);
  let key = '';
  for (const part of marked.split(FORMULA)) key += `${lettersOf(part)}${FORMULA}`;
  return key.slice(0, -1);
}


function find(key: string, needle: string, from = 0, to = Infinity) {
  const found: number[] = [];
  for (let at = key.indexOf(needle, from); at >= 0 && at <= to; at = key.indexOf(needle, at + 1)) found.push(at);
  return found;
}

/**
 * A number quoted whole: the page's match does not begin or end inside a longer number ("8.5"
 * in "18.5", "3.1" in "−3.1", "345" in "12 345"). A number runs on only through marks the page
 * sets as one: the "7" that ends "(§7)." is whole though the next heading opens with "5".
 */
function wholeNumbers({ key, joined }: ArticleProjection, start: number, end: number) {
  if (DIGIT.test(key[start]) && joined[start] && IN_NUMBER.test(key[start - 1])) return false;
  return !(DIGIT.test(key[end]) && joined[end + 1] && IN_NUMBER.test(key[end + 1]) && key[end + 1] !== SIGN);
}

/**
 * Whether the quote is the page's span with each formula given another way. Where the page
 * draws formulas, the quote may have `$…$` or the image placeholder, or the letters and digits
 * the formulas draw (the file writes a formula without TeX as its MathML text); every other
 * letter must be the page's, in order, so a word added there ("was not significant" where the
 * page has "was ⟨formula⟩ significant") or changed beside it is refused.
 */
function bridged(projection: ArticleProjection, start: number, end: number, needle: string) {
  const page = projection.key.slice(start, end + 1);
  const runs = page.split(/\uE000+/u);
  if (runs.length < 2 || !needle.startsWith(runs[0])) return false;
  // The formulas between each run and the next, side by side counting as one.
  const groups: string[] = [];
  for (let at = start; at <= end; at += 1) {
    if (projection.key[at] !== FORMULA) continue;
    const letters = drawnLetters(projection.nodes[at]);
    if (at > start && projection.key[at - 1] === FORMULA) groups[groups.length - 1] += letters;
    else groups.push(letters);
  }
  let from = runs[0].length;
  for (let index = 1; index < runs.length; index += 1) {
    const run = runs[index];
    const last = index === runs.length - 1;
    const at = last ? (needle.endsWith(run) ? needle.length - run.length : -1) : needle.indexOf(run, from);
    if (at < from) return false;
    const given = needle.slice(from, at);
    if (!/^\uE000+$/u.test(given) && given !== groups[index - 1]) return false;
    from = at + run.length;
  }
  // The last run was matched at the quote's end, so nothing of the quote is left over.
  return true;
}

const sectionKey = (heading?: string) => (heading ? lettersOf(heading) : '');

/** A section the agent named matches a heading by its words, with or without the heading's number. */
function inSection(projection: ArticleProjection, block: number, section?: string) {
  if (!section) return true;
  const wanted = lettersOf(section);
  if (!wanted) return true;
  const { section: top, subsection } = projection.headings[block];
  return [sectionKey(top), sectionKey(subsection)].some(heading => heading && (heading === wanted || heading.endsWith(wanted) || heading.startsWith(wanted)));
}

const MARKS = /^[^\p{L}\p{N}\s]*/u;
/** The number the file gives an item of an ordered list, at the start of its line. */
const LIST_NUMBER = /^[ \t]*\d+\.[ \t]+/m;

/**
 * The page's range from the first letter to the last, taking in the punctuation the quote
 * had at either end ("…with the method." keeps its full stop) where the page has it too.
 */
function rangeOf(projection: ArticleProjection, start: number, end: number, quote: string) {
  const range = document.createRange();
  const first = projection.nodes[start];
  const last = projection.nodes[end];
  // A sign the quote starts with is one of its marks, matched already.
  const leading = Math.max(0, (MARKS.exec(quote.trimStart())?.[0].length ?? 0) - (projection.key[start] === SIGN ? 1 : 0));
  const trailing = MARKS.exec([...quote.trimEnd()].reverse().join(''))?.[0].length ?? 0;
  if (projection.offsets[start] < 0) {
    // As a selection from a formula starts: at what it draws, past what a screen reader alone is
    // given, which the saved words leave out (passage-range.ts).
    const drawn = drawnText(first)[0];
    if (drawn) range.setStart(drawn, 0);
    else range.setStartBefore(first);
  } else {
    let offset = projection.offsets[start];
    const text = first.nodeValue ?? '';
    for (let taken = 0; taken < leading && offset > 0 && MARKS.exec(text[offset - 1])?.[0]; taken += 1) offset -= 1;
    range.setStart(first, offset);
  }
  if (projection.offsets[end] < 0) range.setEndAfter(last);
  else {
    let offset = projection.ends[end];
    const text = last.nodeValue ?? '';
    for (let taken = 0; taken < trailing && offset < text.length && MARKS.exec(text[offset])?.[0]; taken += 1) offset += 1;
    range.setEnd(last, offset);
  }
  return range;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const clipped = (text: string) => cut(text, MAX_ANSWER_TEXT);
const headingOf = (projection: ArticleProjection, block: number) => {
  const { section, subsection } = projection.headings[block];
  return subsection ?? section;
};

/** Why words the file has cannot be highlighted, by the part of the file they are in. */
const OUTSIDE_TEXT: Record<UnmarkablePart['name'], string> = {
  title: 'These words are in the paper’s title, which cannot be highlighted. Quote from the text of the paper.',
  abstract: 'These words are in the abstract, which the reader’s view of the paper does not show, so they cannot be highlighted. Quote from the text after the abstract.',
  footnotes: 'These words are in a footnote, and footnotes cannot be highlighted. Quote from the text of the paper.',
  references: 'These words are in the reference list, which cannot be highlighted. Quote from the text of the paper.',
};

export type LocatedPassage =
  | { ok: true; passage: PassageSelection; section?: string; text: string }
  | { ok: false; answer: AgentAnnotationAnswer };

/**
 * The passage of `root` the agent quoted, as a selection of it would be, or the refusal to
 * send back. `occurrence` numbers every match of the words in the whole paper, in reading
 * order, as an `ambiguous` answer lists them; `section` never renumbers them. With
 * `occurrence`, the numbered match must be in `section` when one is named; without it, only
 * the matches in `section` are considered. `unmarkable` gives the parts of the paper file the
 * page has no passage for, read only when the words are not on the page: copied exactly from
 * one of them, they are refused for where they are, not as words the paper does not have.
 */
export function locateQuote(
  root: HTMLElement, projection: ArticleProjection,
  { quote, occurrence, section }: { quote: string; occurrence?: number; section?: string },
  unmarkable: () => readonly UnmarkablePart[] = () => [],
): LocatedPassage {
  const refuse = (answer: AgentAnnotationAnswer): LocatedPassage => ({ ok: false, answer });
  const needle = quoteLetters(quote);
  if (needle.replaceAll(FORMULA, '').length < MIN_LETTERS) {
    return refuse({ status: 'too_short', message: 'Quote at least a few whole words, copied exactly from the paper file.' });
  }
  const { key } = projection;
  let spans = find(key, needle).map(at => [at, at + needle.length - 1] as const).filter(([start, end]) => wholeNumbers(projection, start, end));
  if (spans.length === 0 && needle.length > END_LETTERS * 2) {
    // The one middle that may be written differently is a formula: the page draws it, the file
    // gives it as TeX or as its MathML text. Both ends must be the page's, no further apart
    // than the quote is long, and what lies between must be the page's but for its formulas.
    const head = needle.slice(0, END_LETTERS);
    const tail = needle.slice(-END_LETTERS);
    spans = find(key, head).flatMap((at) => {
      const end = find(key, tail, at + head.length, at + needle.length - tail.length)[0];
      if (end === undefined) return [];
      const span = [at, end + tail.length - 1] as const;
      return wholeNumbers(projection, ...span) && bridged(projection, ...span, needle) ? [span] : [];
    });
  }
  if (spans.length === 0) {
    // The numbers of an ordered list are the file's ("2. …"): the page counts its items without
    // writing them. A number is passed over only where the page begins an item of such a list.
    const pieces = quote.split(LIST_NUMBER).map(quoteLetters);
    const unnumbered = pieces.join('');
    const opensItem = (at: number) => {
      const item = projection.nodes[at]?.parentElement?.closest('ol > li');
      return Boolean(item) && !(at > 0 && item?.contains(projection.nodes[at - 1]));
    };
    if (pieces.length > 1 && unnumbered.replaceAll(FORMULA, '').length >= MIN_LETTERS) {
      spans = find(key, unnumbered).map(at => [at, at + unnumbered.length - 1] as const).filter(([start, end]) => {
        let at = start;
        return wholeNumbers(projection, start, end) && pieces.slice(0, -1).every((piece) => { at += piece.length; return opensItem(at); });
      });
    }
  }
  const inNamedSection = ([start]: readonly [number, number]) => inSection(projection, projection.blockOf[start], section);
  if (spans.length === 0) {
    const part = unmarkable().find(({ markdown }) => quoteLetters(markdown).includes(needle));
    if (part) return refuse({ status: 'outside_text', message: OUTSIDE_TEXT[part.name] });
    return refuse({ status: 'quote_not_found', message: 'No passage of the paper has these words. Read the paper file again and copy the words exactly, without ellipses.' });
  }
  let span = occurrence ? spans[occurrence - 1] : undefined;
  if (occurrence) {
    if (!span) {
      return refuse({ status: 'quote_not_found', message: `These words appear ${spans.length} ${spans.length === 1 ? 'time' : 'times'} in the paper; there is no match number ${occurrence}.` });
    }
    if (!inNamedSection(span)) {
      return refuse({ status: 'quote_not_found', message: `Match number ${occurrence} of these words is not in “${section}”. Occurrence counts the matches in the whole paper.` });
    }
  } else {
    // Numbered in the whole paper, so the number an answer gives is the one to send back.
    const matches = spans.map((candidate, index) => ({ candidate, number: index + 1 })).filter(({ candidate }) => inNamedSection(candidate));
    if (matches.length === 0) {
      return refuse({ status: 'quote_not_found', message: `These words are in the paper, but not in “${section}”. Name another section, or none.` });
    }
    if (matches.length > 1) {
      return refuse({
        status: 'ambiguous',
        matches: matches.length,
        message: `These words appear ${matches.length} times${section ? ` in “${section}”` : ''}. Quote more words, or pass occurrence: the number of the match below, which counts the matches in the whole paper.`,
        candidates: matches.slice(0, MAX_CANDIDATES).map(({ candidate: [start], number }) => {
          const block = projection.blockOf[start];
          const heading = headingOf(projection, block);
          return { occurrence: number, ...(heading ? { section: heading } : {}), text: cut(oneLine(projection.blocks[block].textContent ?? ''), 160) };
        }),
      });
    }
    span = matches[0].candidate;
  }
  const [start, end] = span;
  if (projection.blockOf[end] - projection.blockOf[start] >= MAX_BLOCKS) {
    return refuse({ status: 'too_long', message: `Highlight at most ${MAX_BLOCKS} paragraphs at a time.` });
  }
  const passage = passageFromRange(root, rangeOf(projection, start, end, quote));
  // The anchor is what the reader's highlights are saved by: it must find the same words again.
  const again = passage && annotationRange(root, passage);
  if (!passage || !again || oneLine(again.toString()) !== oneLine(passage.range.toString())) {
    return refuse({ status: 'quote_not_found', message: 'These words cannot be highlighted where they are. Try a passage of running text.' });
  }
  const heading = headingOf(projection, projection.blockOf[start]);
  return { ok: true, passage, ...(heading ? { section: heading } : {}), text: clipped(oneLine(passage.range.toString())) };
}
