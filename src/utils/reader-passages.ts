import { FORMULA, lettersOf, marksOf } from '../components/pdf/agent-passage.ts';
import type { FullTextSource } from '../models/full-text.ts';
import type { Block, FullText, Inline, Note } from './full-text.ts';
import { abstractPassage, blockInlines, bodyPassage, plainText } from './full-text.ts';
import { MAX_LATEX_BYTES, MAX_USED_MACROS } from './latex-passage-scan.ts';
import type { PassageEdge } from './latex-letters.ts';
import { definesContext, numberingSkeleton, passageEdges, textCommands, unbalancedFormulas } from './latex-letters.ts';
import type { LatexPassageContext, PassageEquationMeta, PassageFootnote, PassageHeadingMeta, PassageTarget, PreambleMacro } from './latex-passage-blocks.ts';
import { latexPassageToBlocks, mathMacrosFrom, usedPreambleMacros } from './latex-passage-blocks.ts';
import { blockLetters, documentLetters } from './passage-locator.ts';
import { versionBlock } from './reader-version-latex.ts';

// My version as earlier Mac apps saved it: the published paper's text plus a record of the accepted
// passages (`<id>.passages.json`), each with the blocks it covers and its LaTeX. The Mac app
// writes one only to carry it to a new build of such a version when just its highlights or notes
// changed; the builds on disk stay readable and undoable. Composing replays the record over the
// published paper's text each time such a build opens. An explanation is read from the LaTeX the app
// inserted for it (versionBlock). The paper's text must never appear under "My version" without its
// passages, or with one in the wrong place: a record that does not apply exactly as written composes
// nothing. A record is read back from disk, so composing checks every field of it and never throws.

/** What a place, or what takes it, read as: how many letters, and its first and last 24. */
export type PassageReading = { letters: number; start: string; end: string };

export type PassageOperation = {
  /** Blocks of the document as it stood before this change, abstract first. An insertion has `to === from - 1`. */
  from: number;
  to: number;
  /** Letters of the first and last block that stay. */
  head: number;
  tail: number;
  pdfOnly?: { passages: number };
  /** Accepted LaTeX of an edit; absent for an explanation insertion. */
  latex?: string;
  /** Old LaTeX needed to match unchanged formulas against the published passage on replay. */
  formulaSource?: string;
  /** The passage's citation keys, and its cross-references keyed by `labelKey`, with what the published text shows for each. */
  citations: Record<string, PassageTarget>;
  labels: Record<string, PassageTarget>;
  /** The published text's footnotes, headings and numbered equations in the place, in reading order, for the LaTeX's own. */
  footnotes?: PassageFootnote[];
  headings?: PassageHeadingMeta[];
  equations?: PassageEquationMeta[];
  /**
   * What the place read as when the change was planned; composing refuses a place that reads otherwise.
   * A replacement: the passage's letters. An insertion: the letters of the stretch around its place
   * (back to the nearest block with words before it, on to the nearest after it), its start the
   * last 24 letters right before the place and its end the first 24 right after it.
   */
  was: PassageReading;
  /** What the new blocks (and the notes they write) read as when planned; composing refuses blocks that read otherwise. */
  shown: PassageReading;
};

export type PassageChange = {
  id: string; // 16 lowercase hex
  /** Present only for an explanation insertion (`heading` present); absent for edits. */
  markdown?: string;
  /** An explanation: its title, the heading level and who wrote it. */
  heading?: { title: string; level: number; author: string };
  /** Preamble macros transitively referenced by this change's LaTeX/formulas. */
  macros?: Record<string, PreambleMacro>;
  title?: { latex: string; was: PassageReading; shown: PassageReading };
  operations: PassageOperation[];
};

export type PassageBase = { format: 'latexml' | 'jats'; source: FullTextSource; url: string; fullTextId?: string; license?: string; document: string };
export type ReaderPassages = { base: PassageBase; changes: PassageChange[] };

const MAX_CHANGES = 64;
const MAX_OPERATIONS = 4096;
const CHANGE_ID = /^[0-9a-f]{16}$/;
/** An explanation's level in the LaTeX: 0 is a \section, 5 the deepest it sets (versionBlock). */
const MAX_EXPLANATION_LEVEL = 5;
const MAX_HEADING_LEVEL = 6;
/** What the Mac app's Reader build store accepts of a record (reader-passages.rs `validate`). */
const LIMITS = { changeBytes: 32 * 1024 * 1024, title: 2000, string: 512, text: MAX_LATEX_BYTES, entries: 4096, meta: 256, macroBody: 400 } as const;
const MACRO_NAME = /^[A-Za-z]{1,64}$/;
const bytes = (text: string) => new TextEncoder().encode(text).length;
/** The paper's macros by name, with how many arguments each takes. */
const macroArguments = (macros: Record<string, PreambleMacro> | undefined): [string, number][] => Object.entries(macros ?? {}).map(([name, { args }]) => [name, args]);

// ---- The document as one run of blocks, abstract first, each with its name.

type Run = { blocks: Block[]; names: string[]; abstract: number; title?: FullText['title'] };

function runOf(doc: FullText): Run {
  return {
    blocks: [...doc.abstract, ...doc.body],
    names: [...doc.abstract.map((_, index) => abstractPassage(doc, index)), ...doc.body.map((_, index) => bodyPassage(doc, index))],
    abstract: doc.abstract.length,
    title: doc.title,
  };
}

/** Every block, those inside list items included, in reading order. */
const everyBlock = (blocks: Block[]): Block[] => blocks.flatMap(block => [block, ...(block.t === 'list' ? everyBlock(block.itemBlocks?.flat() ?? []) : [])]);

/** What a record's links may be: per target, the texts the base shows for it; per note, its label. */
type Targets = { cited: Map<string, Set<string>>; labelled: Map<string, Set<string>>; notes: Map<string, string> };

/**
 * The base's targets and the texts it shows for them: a citation's (a reference's label, or what
 * a citation of it shows), a cross-reference's that is no footnote mark, and each note's label.
 */
function linkTargets(doc: FullText): Targets {
  const targets: Targets = { cited: new Map(), labelled: new Map(), notes: new Map(doc.notes.map(note => [note.id, note.label])) };
  const add = (map: Map<string, Set<string>>, target: string, text: string) => {
    const texts = map.get(target) ?? new Set<string>();
    texts.add(text);
    map.set(target, texts);
  };
  for (const reference of doc.references) add(targets.cited, reference.id, reference.label);
  const walk = (items: Inline[]) => {
    for (const item of items) {
      if (item.t === 'ref') {
        if (item.cites) add(targets.cited, item.target, plainText(item.children).trim());
        else if (!targets.notes.has(item.target)) add(targets.labelled, item.target, plainText(item.children).trim());
      }
      if ('children' in item) walk(item.children);
    }
  };
  for (const block of everyBlock([...doc.abstract, ...doc.body])) blockInlines(block).forEach(walk);
  if (doc.title) walk(doc.title.children);
  doc.notes.forEach(note => walk(note.content));
  return targets;
}

/** The published text's headings and numbered equations among blocks, in reading order: the numbers an edit's LaTeX takes for its own. */
function publishedNumbering(blocks: Block[]): { headings: PassageHeadingMeta[]; equations: PassageEquationMeta[] } {
  const range = everyBlock(blocks);
  return {
    headings: range.flatMap((block): PassageHeadingMeta[] => (block.t === 'heading'
      ? [{ ...(block.id !== undefined ? { id: block.id } : {}), ...(block.label !== undefined ? { label: block.label } : {}), level: block.level }] : [])),
    equations: range.flatMap((block): PassageEquationMeta[] => (block.t === 'equation' && block.label !== undefined
      ? [{ ...(block.id !== undefined ? { id: block.id } : {}), label: block.label }] : [])),
  };
}

// ---- A paragraph cut at its letters.
//
// The letters of a paragraph are counted as passage-locator.ts counts them: its text with each
// formula one mark and references giving none, read by lettersOf. Each code point, line break,
// formula and reference is one atom, in the order the inline content holds them, so a cut is an
// atom index and the inline content on either side keeps its structure.

/** Only a paragraph's inline content is cut; a heading, a list or a formula is replaced whole. */
const cuttable = (block: Block | undefined): block is Extract<Block, { t: 'p' }> => block?.t === 'p';

type Atom = 'char' | 'space' | 'mark' | 'opaque';
type Atoms = { kinds: Atom[]; chars: string[]; text: string; atomAt: number[] };

function atomsOf(children: Inline[]): Atoms {
  const atoms: Atoms = { kinds: [], chars: [], text: '', atomAt: [] };
  const push = (kind: Atom, char: string, read: string) => {
    for (let unit = 0; unit < read.length; unit += 1) atoms.atomAt.push(atoms.kinds.length);
    atoms.text += read;
    atoms.kinds.push(kind);
    atoms.chars.push(char);
  };
  const walk = (items: Inline[]) => {
    for (const item of items) {
      switch (item.t) {
        case 'text':
          // A formula mark typed into the text is no formula: the projection reads it as a space.
          for (const char of item.text) push(char === FORMULA || /\s/u.test(char) ? 'space' : 'char', char, char === FORMULA ? ' ' : char);
          break;
        case 'break': push('space', '\n', ' '); break;
        case 'math':
        case 'formula-image': push('mark', '', FORMULA); break;
        case 'ref': push('opaque', '', ''); break;
        case 'em':
        case 'strong':
        case 'sup':
        case 'sub':
        case 'code':
        case 'link':
        case 'highlight':
        case 'language': walk(item.children); break;
        default: return item satisfies never;
      }
    }
  };
  walk(children);
  return atoms;
}

/** The letters of a run of a paragraph's text, read as the projection reads a block. */
const lettersIn = (text: string) => text.split(FORMULA).map(lettersOf).join(FORMULA);

/** Each own letter of a paragraph, in order, as the atoms `[start, end)` it was read from; one entry per unit of the letters the projection reads. */
function letterSpans(atoms: Atoms): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let position = 0;
  atoms.text.split(FORMULA).forEach((segment, order) => {
    if (order > 0) spans.push({ start: atoms.atomAt[position - 1], end: atoms.atomAt[position - 1] + 1 });
    for (const { mark, start, end } of marksOf(segment)) {
      // Counted in units as the projection counts them: a letter written in two (𠀀, İ lowercased) gives two, and no edge falls between them.
      const span = { start: atoms.atomAt[position + start], end: atoms.atomAt[position + end - 1] + 1 };
      for (let unit = 0; unit < mark.length; unit += 1) spans.push(span);
    }
    position += segment.length + 1;
  });
  return spans;
}

/** The inline content of atoms `[from, to)`, its emphasis, links and highlights split where the range cuts them. */
function sliceInlines(children: Inline[], from: number, to: number, counter = { at: 0 }): Inline[] {
  const out: Inline[] = [];
  for (const item of children) {
    if (item.t === 'text') {
      const chars = Array.from(item.text);
      const start = counter.at;
      counter.at += chars.length;
      const first = Math.max(from, start) - start;
      const last = Math.min(to, counter.at) - start;
      if (last > first) out.push(first === 0 && last === chars.length ? item : { t: 'text', text: chars.slice(first, last).join('') });
    } else if ('children' in item && item.t !== 'ref') {
      const inner = sliceInlines(item.children, from, to, counter);
      if (inner.length) out.push({ ...item, children: inner });
    } else {
      const at = counter.at;
      counter.at += 1;
      if (at >= from && at < to) out.push(item);
    }
  }
  return out;
}

type Cut = { head: Inline[]; passage: Inline[]; tail: Inline[]; start: number; end: number };
/** What a passage shows on each side of its letters, read from its LaTeX; a side left out ends at the block's edge. */
type Edges = { before?: PassageEdge; after?: PassageEdge };

/** What the published text sets around a citation's references: its brackets and the separators between them. */
const CITATION_OPEN: Record<string, string> = { '[': ']', '(': ')' };
const CITATION_SEPARATORS = new Set([',', ';', '–', '-']);

/**
 * Of atoms `[from, to)`, those a citation, a cross-reference or a footnote mark prints, each
 * numbered by the link it belongs to (0 for none): a reference on its own, or the brackets around
 * references with only separators between them ("[3, 4]") and all within them.
 */
function linkAtoms({ kinds, chars }: Atoms, from: number, to: number): number[] {
  const link = kinds.map(() => 0);
  let links = 0;
  for (let at = from; at < to; at += 1) {
    const close = kinds[at] === 'char' ? CITATION_OPEN[chars[at]] : undefined;
    if (close === undefined) {
      if (kinds[at] === 'opaque') link[at] = ++links;
      continue;
    }
    let references = 0;
    let end = at + 1;
    while (end < to && (kinds[end] === 'space' || kinds[end] === 'opaque' || (kinds[end] === 'char' && CITATION_SEPARATORS.has(chars[end])))) {
      if (kinds[end] === 'opaque') references += 1;
      end += 1;
    }
    if (references === 0 || end >= to || chars[end] !== close || kinds[end] !== 'char') continue;
    links += 1;
    for (let inside = at; inside <= end; inside += 1) if (kinds[inside] !== 'space') link[inside] = links;
    at = end;
  }
  return link;
}

/**
 * A walk over atoms `[from, to)` beside a passage's letter, away from it (`forward` after the
 * passage, else before it), against what the edge shows: blanks pass, what a link prints passes
 * when the edge has links, and every other character is the next of `edge.text` read that way.
 * Where the edge shows the bracket a link of brackets opens with and a link of its own right
 * inside it, those brackets are the passage's own text, as in `(\ref{x})`: the link's brackets
 * and separators are read as the edge's next characters, all of them or the walk fails, and each
 * reference in it stands alone.
 * The walk stops once the edge's text is read.
 * Null when a character is not the edge's next. `link`: each atom's link, as the walk read it;
 * `read`: how many characters of the edge's text it read; `reach`: past the last of them.
 */
function walkEdge(atoms: Atoms, from: number, to: number, edge: PassageEdge, forward: boolean): { link: number[]; read: number; reach: number } | null {
  const { kinds, chars } = atoms;
  const link = linkAtoms(atoms, from, to);
  const wanted = forward ? Array.from(edge.text) : Array.from(edge.text).reverse();
  let links = 0;
  for (let at = from; at < to; at += 1) links = Math.max(links, link[at]);
  let read = 0;
  let reach = forward ? from : to;
  for (let step = 0; step < to - from && read < wanted.length; step += 1) {
    const at = forward ? from + step : to - 1 - step;
    if (kinds[at] === 'space') continue;
    if (link[at]) {
      if (edge.links === 0) return null;
      // The edge's own bracket: the source has a link right inside it, where the published link opens.
      const inside = forward ? read + 1 : wanted.length - 1 - read;
      if (kinds[at] !== 'char' || chars[at] !== wanted[read] || !edge.linkAt.includes(inside)) continue;
      const group = link[at];
      const members = Array.from({ length: to - from }, (_, index) => from + index).filter(index => link[index] === group);
      if (!forward) members.reverse();
      if (members[0] !== at) continue;
      const written = members.filter(index => kinds[index] === 'char').map(index => chars[index]);
      if (written.some((char, index) => wanted[read + index] !== char)) return null;
      for (const index of members) link[index] = kinds[index] === 'opaque' ? ++links : 0;
    }
    if (chars[at] !== wanted[read]) return null;
    read += 1;
    reach = forward ? at + 1 : at;
  }
  return { link, read, reach };
}

/**
 * Where a passage's run beside its last letter ends, of atoms `[from, to)` up to the next letter
 * or the block's end: after the characters that spell `edge.text`, blanks aside, and, when the
 * edge has links, the links on the way and right after them. What a link prints is never the
 * edge's text, but for brackets the edge shows itself (`walkEdge`). -1 when the run does not start that way.
 */
function takenAfter(atoms: Atoms, from: number, to: number, edge: PassageEdge): number {
  const walk = walkEdge(atoms, from, to, edge, true);
  if (!walk || walk.read < Array.from(edge.text).length) return -1;
  let end = walk.reach;
  if (edge.links > 0) for (let at = end; at < to && (walk.link[at] || atoms.kinds[at] === 'space'); at += 1) if (walk.link[at]) end = at + 1;
  return end;
}

/** Where a passage's run beside its first letter starts, of atoms `[from, to)`: `takenAfter` read backwards. */
function takenBefore(atoms: Atoms, from: number, to: number, edge: PassageEdge): number {
  const walk = walkEdge(atoms, from, to, edge, false);
  if (!walk || walk.read < Array.from(edge.text).length) return -1;
  let start = walk.reach;
  if (edge.links > 0) for (let at = start - 1; at >= from && (walk.link[at] || atoms.kinds[at] === 'space'); at -= 1) if (walk.link[at]) start = at;
  return start;
}

const blankAtoms = (kinds: Atom[], from: number, to: number) => kinds.slice(from, to).every(kind => kind === 'space');

/**
 * A paragraph cut so that `head` of its own letters stay before the passage and `tail` after
 * it. Between a passage's letter and the next letter that stays (or the block's edge), the
 * passage takes what its LaTeX shows on that side (`edges`) and the rest stays. When that text is
 * not what the paragraph has there, the passage takes nothing on that side. Null when the counts do
 * not fit the paragraph's letters, or when an edge falls between two letters with nothing between
 * them, inside a word.
 */
function cutParagraph(block: Block | undefined, head: number, tail: number, edges: Edges): Cut | null {
  if (!cuttable(block)) return null;
  const atoms = atomsOf(block.children);
  const { kinds } = atoms;
  const own = lettersIn(atoms.text).length;
  if (own === 0) return head || tail ? null : { head: [], passage: block.children, tail: [], start: 0, end: kinds.length };
  const spans = letterSpans(atoms);
  if (head < 0 || tail < 0 || head + tail >= own || spans.length !== own) return null;
  const side = (edge: PassageEdge | undefined, from: number, to: number, take: typeof takenAfter, letter: number, open: number): number => {
    if (!edge) return open;
    const at = take(atoms, from, to, edge);
    return at >= 0 ? at : letter;
  };
  // An edge between two letters with nothing between them splits a word (or one character).
  const lo = head > 0 ? spans[head - 1].end : 0;
  const hi = spans[head].start;
  const last = spans[own - tail - 1].end;
  const next = tail > 0 ? spans[own - tail].start : kinds.length;
  if ((head > 0 && lo >= hi) || (tail > 0 && last >= next)) return null;
  const start = side(edges.before, lo, hi, takenBefore, hi, 0);
  const end = side(edges.after, last, next, takenAfter, last, kinds.length);
  const slice = (from: number, to: number) => sliceInlines(block.children, from, to);
  const cut = { head: slice(0, start), passage: slice(start, end), tail: slice(end, kinds.length), start, end };
  // The cut is where the counts say: what stays has exactly the letters the record kept.
  const count = (inlines: Inline[]) => lettersIn(atomsOf(inlines).text).length;
  return count(cut.head) === head && count(cut.tail) === tail && count(cut.passage) === own - head - tail ? cut : null;
}

/** Adjacent text joined where two runs of inline content meet. */
function joined(...runs: Inline[][]): Inline[] {
  const out: Inline[] = [];
  for (const item of runs.flat()) {
    const last = out.at(-1);
    if (item.t === 'text' && last?.t === 'text') out[out.length - 1] = { t: 'text', text: last.text + item.text };
    else out.push(item);
  }
  return out;
}

/** Inline content with the spaces at one edge taken off, as a paragraph of its own starts and ends. */
function trimmed(run: Inline[], edge: 'start' | 'end'): Inline[] {
  const out = [...run];
  const at = edge === 'start' ? 0 : out.length - 1;
  const item = out[at];
  if (item?.t === 'text') {
    const text = edge === 'start' ? item.text.trimStart() : item.text.trimEnd();
    if (text) out[at] = { t: 'text', text };
    else out.splice(at, 1);
  }
  return out;
}

// ---- The place an operation takes, read as it was when the change was accepted.

type Reading = PassageReading;
/** How many letters a reading counts at each end. */
const READING_ENDS = 24;

function readingOf(letters: string): Reading {
  const chars = Array.from(letters);
  return { letters: chars.length, start: chars.slice(0, READING_ENDS).join(''), end: chars.slice(-READING_ENDS).join('') };
}

const sameReading = (a: Reading, b: Reading) => a.letters === b.letters && a.start === b.start && a.end === b.end;

/** What an operation's new blocks read as, the text of the notes they write after them, in the form `was` uses. */
const shownReading = (blocks: Block[], notes: Note[] = []): Reading =>
  readingOf(documentLetters(blocks) + notes.map(note => lettersIn(atomsOf(note.content).text)).join(''));

/** Whether a block has a letter that is not a formula mark: figures, tables and equations alone do not tell places apart. */
const hasWords = (letters: string) => letters.replaceAll(FORMULA, '') !== '';

/**
 * What an insertion at `from` reads against: the text right against its place on each side. The
 * stretch runs from the nearest block with words before the place through the nearest one after
 * it (or to that end of the document), every block between them included.
 */
function insertionReading(blocks: Block[], from: number): Reading | null {
  if (!blocks.length) return null;
  const letters = blocks.map(blockLetters);
  let first = Math.min(from, blocks.length) - 1;
  while (first > 0 && !hasWords(letters[first])) first -= 1;
  let last = from;
  while (last < blocks.length - 1 && !hasWords(letters[last])) last += 1;
  const before = Array.from(letters.slice(Math.max(0, first), from).join(''));
  const after = Array.from(letters.slice(from, Math.min(last, blocks.length - 1) + 1).join(''));
  return { letters: before.length + after.length, start: before.slice(-READING_ENDS).join(''), end: after.slice(0, READING_ENDS).join('') };
}

/** Only inline formulas inside this cut can supply the Reader's MathML. */
function inlineFormulas(runs: Inline[][]) {
  const formulas: Extract<Inline, { t: 'math' }>[] = [];
  const visit = (items: Inline[]) => {
    for (const item of items) {
      if (item.t === 'math') formulas.push(item);
      else if ('children' in item) visit(item.children);
    }
  };
  runs.forEach(visit);
  return formulas;
}

type Passage = {
  /** The cuts of the first and last block when they keep letters of their own (one cut when they are one block). */
  headCut: Cut | null;
  tailCut: Cut | null;
  /** The passage's own inline content. */
  runs: Inline[][];
  /** The passage's own letters, block after block, each formula one mark. */
  reading: Reading;
};

/**
 * Blocks `from` through `to` without the `head` letters of the first and the `tail` letters of the
 * last, and without what the first and last paragraphs keep beside the passage (`edges`). A block
 * at an edge is cut when something of it stays.
 */
function passageOf(blocks: Block[], from: number, to: number, head: number, tail: number, edges: Required<Edges>): Passage | null {
  // What stays of a paragraph beside the passage, when it shows more than blanks.
  const stays = (run: Inline[]) => !blankAtoms(atomsOf(run).kinds, 0, Infinity);
  const cuts: { head: Cut | null; tail: Cut | null } = { head: null, tail: null };
  /** The block at an edge, with the letters it keeps before and after the passage and the sides of the passage it has. */
  const ends = (index: number, kept: { head: number; tail: number }, sides: Edges): boolean => {
    const block = blocks[index];
    if (!cuttable(block)) return !kept.head && !kept.tail;
    const cut = cutParagraph(block, kept.head, kept.tail, sides);
    if (!cut) return false;
    if (sides.before && (kept.head || stays(cut.head))) cuts.head = cut;
    if (sides.after && (kept.tail || stays(cut.tail))) cuts.tail = cut;
    return true;
  };
  const placed = from === to
    ? ends(from, { head, tail }, edges)
    : ends(from, { head, tail: 0 }, { before: edges.before }) && ends(to, { head: 0, tail }, { after: edges.after });
  if (!placed) return null;
  const { head: headCut, tail: tailCut } = cuts;
  const runs: Inline[][] = [];
  let letters = '';
  for (let index = from; index <= to; index += 1) {
    const cut = (index === from ? headCut : null) ?? (index === to ? tailCut : null);
    if (cut) {
      runs.push(cut.passage);
      letters += lettersIn(atomsOf(cut.passage).text);
    } else {
      runs.push(...blockInlines(blocks[index]));
      letters += blockLetters(blocks[index]);
    }
  }
  return { headCut, tailCut, runs, reading: readingOf(letters) };
}

/** Keep adjacent formula marks separate. Equality then checks every run of letters
 * between formulas, including the first and last, even for a cut paragraph. */
function withPublishedFormulas(oldText: string, latex: string, range: Block[], passage: Passage, context: LatexPassageContext) {
  if (context.footnotes?.length || changesNumbering(oldText, latex)) return null;
  const published: { mathml?: string; tex?: string; display: boolean }[] = [];
  let letters = '';
  const visitBlock = (block: Block, cut?: Cut | null): boolean => {
    if (block.t === 'equation') {
      published.push({ mathml: block.mathml, tex: block.tex, display: true });
      letters += FORMULA;
      return true;
    }
    if (block.t === 'p' || block.t === 'heading') {
      const children = cut ? cut.passage : block.children;
      letters += lettersIn(atomsOf(children).text);
      for (const item of inlineFormulas([children])) published.push({ mathml: item.mathml, tex: item.tex, display: false });
      return true;
    }
    if (block.t === 'list') {
      for (const [itemIndex, items] of block.items.entries()) {
        const subblocks = block.itemBlocks?.[itemIndex];
        if (subblocks) {
          for (const sub of subblocks) if (!visitBlock(sub)) return false;
        } else {
          letters += lettersIn(atomsOf(items).text);
          for (const item of inlineFormulas([items])) published.push({ mathml: item.mathml, tex: item.tex, display: false });
        }
      }
      return true;
    }
    return false;
  };
  for (const [index, block] of range.entries()) {
    const cut = (index === 0 && passage.headCut) || (index === range.length - 1 && passage.tailCut) || null;
    if (!visitBlock(block, cut)) return null;
  }
  if (!published.length || letters.split(FORMULA).length !== published.length + 1) return null;
  const sources: string[] = [];
  let sameKinds = true;
  const renderings = new Map<string, typeof published[number] | null>();
  const old = latexPassageToBlocks(oldText, { ...context, publishedFormula(source, display) {
    const formula = published[sources.length];
    sources.push(source);
    if (!formula || formula.display !== display) sameKinds = false;
    if (!formula) return undefined;
    const known = renderings.get(source);
    const conflict = known === null || (known && (known.tex !== formula.tex || known.mathml !== formula.mathml));
    renderings.set(source, conflict ? null : formula);
    return undefined;
  } });
  if (!old.ok || old.notes.length || !sameKinds || sources.length !== published.length) return null;
  if (old.blocks.map(blockLetters).join('') !== letters) return null;

  let index = 0;
  let reused = false;
  const converted = latexPassageToBlocks(latex, { ...context, publishedFormula(source, display) {
    const original = sources[index++];
    const formula = renderings.get(source);
    if (source !== original || !formula?.mathml || display !== formula.display) return undefined;
    reused = true;
    return { mathml: formula.mathml, tex: formula.tex };
  } });
  return reused && converted.ok && !converted.notes.length && index === published.length
    && everyBlock(converted.blocks).every(block => block.t === 'p' || block.t === 'heading' || block.t === 'equation' || block.t === 'list') ? converted : null;
}

// ---- Composing: a change applied to the run of blocks.

const isRecord = (value: unknown, fields?: string[]): value is Record<string, unknown> => typeof value === 'object' && value !== null
  && !Array.isArray(value) && (!fields || Object.keys(value).every(key => fields.includes(key)));
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isOptionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string';

function readingFrom(value: unknown): Reading | null {
  if (!isRecord(value, ['letters', 'start', 'end']) || !isCount(value.letters) || typeof value.start !== 'string' || typeof value.end !== 'string') return null;
  return { letters: value.letters, start: value.start, end: value.end };
}

/** A record's links as plain maps of their own entries, or null when one does not point at a target of the base with a text the base shows for it. */
function linksFrom(value: unknown, allowed: Map<string, Set<string>>): Record<string, PassageTarget> | null {
  if (!isRecord(value)) return null;
  const links: [string, PassageTarget][] = [];
  for (const [key, link] of Object.entries(value)) {
    if (!isRecord(link, ['target', 'text']) || typeof link.target !== 'string' || typeof link.text !== 'string' || !allowed.get(link.target)?.has(link.text)) return null;
    links.push([key, { target: link.target, text: link.text }]);
  }
  return Object.fromEntries(links);
}

/** A record's optional list of metadata, each entry checked by `read`; null when present and not a list of such entries. */
function listFrom<T>(value: unknown, fields: string[], read: (entry: Record<string, unknown>) => T | null): T[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const entry of value as unknown[]) {
    const item = isRecord(entry, fields) ? read(entry) : null;
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

function macrosFrom(value: unknown): Record<string, PreambleMacro> | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const macros: [string, PreambleMacro][] = [];
  for (const [name, macro] of Object.entries(value)) {
    if (!MACRO_NAME.test(name) || !isRecord(macro, ['args', 'body']) || !isCount(macro.args) || macro.args > 9 || typeof macro.body !== 'string' || bytes(macro.body) > LIMITS.macroBody) return null;
    macros.push([name, { args: macro.args, body: macro.body }]);
  }
  return Object.fromEntries(macros);
}

/** A change read back from disk, checked against the run it applies to and the base's targets; null when anything does not fit. */
function checkedChange(change: unknown, run: Run, targets: Targets): PassageChange | null {
  if (!isRecord(change, ['id', 'markdown', 'heading', 'macros', 'operations', 'title']) || typeof change.id !== 'string' || !CHANGE_ID.test(change.id)
    || !Array.isArray(change.operations) || (!change.operations.length && change.title === undefined) || change.operations.length > MAX_OPERATIONS) return null;
  let heading: PassageChange['heading'];
  if (change.heading !== undefined) {
    const value = change.heading;
    if (!isRecord(value, ['title', 'author', 'level']) || !isText(value.title) || !isText(value.author) || !isCount(value.level) || value.level > MAX_EXPLANATION_LEVEL) return null;
    heading = { title: value.title, level: value.level, author: value.author };
  }
  // An explanation is its Markdown; an edit has none.
  if (heading ? !isText(change.markdown) : change.markdown !== undefined) return null;
  const markdown = heading && typeof change.markdown === 'string' ? change.markdown : undefined;
  const macros = macrosFrom(change.macros);
  if (macros === null) return null;
  let title: PassageChange['title'];
  if (change.title !== undefined) {
    if (heading || !isRecord(change.title, ['latex', 'was', 'shown'])) return null;
    const { latex } = change.title;
    const was = readingFrom(change.title.was);
    const shown = readingFrom(change.title.shown);
    if (!isText(latex) || !was || !shown) return null;
    title = { latex, was, shown };
  }
  const operations: PassageOperation[] = [];
  for (const operation of change.operations as unknown[]) {
    if (!isRecord(operation, ['from', 'to', 'head', 'tail', 'pdfOnly', 'citations', 'labels', 'was', 'shown',
      'latex', 'formulaSource', 'footnotes', 'headings', 'equations'])) return null;
    const { from, to, head, tail, latex, pdfOnly } = operation;
    if (!isCount(from) || typeof to !== 'number' || !Number.isInteger(to) || !isCount(head) || !isCount(tail)) return null;
    if (from > run.blocks.length || to >= run.blocks.length || to < from - 1) return null;
    const insertion = to === from - 1;
    // Only a marker can hide a range spanning both the abstract and the body.
    // An explanation never goes inside the abstract: its LaTeX would land in the abstract's environment.
    if (insertion !== (heading !== undefined) || (insertion && (head || tail || from < run.abstract)) || (!insertion && pdfOnly === undefined && from < run.abstract && to >= run.abstract)) return null;
    const { formulaSource } = operation;
    if (formulaSource !== undefined) {
      if (insertion || pdfOnly !== undefined || !isText(formulaSource) || hasControlCharacter(formulaSource)) return null;
    }
    const previous = operations.at(-1);
    if (previous && previous.to >= from) return null;
    const citations = linksFrom(operation.citations, targets.cited);
    const labels = linksFrom(operation.labels, targets.labelled);
    const footnotes = listFrom(operation.footnotes, ['id', 'label'], entry => (typeof entry.id === 'string' && typeof entry.label === 'string' && targets.notes.get(entry.id) === entry.label ? { id: entry.id, label: entry.label } : null));
    const headings = listFrom(operation.headings, ['id', 'label', 'level'], ({ id, label, level }): PassageHeadingMeta | null => (isOptionalString(id) && isOptionalString(label) && isCount(level) && level >= 1 && level <= MAX_HEADING_LEVEL
      ? { ...(id !== undefined ? { id } : {}), ...(label !== undefined ? { label } : {}), level } : null));
    const equations = listFrom(operation.equations, ['id', 'label'], ({ id, label }): PassageEquationMeta | null => (isOptionalString(id) && typeof label === 'string' ? { ...(id !== undefined ? { id } : {}), label } : null));
    const was = readingFrom(operation.was);
    const shown = readingFrom(operation.shown);
    if (!citations || !labels || footnotes === null || headings === null || equations === null || !was || !shown) return null;
    if (pdfOnly !== undefined) {
      if (!isRecord(pdfOnly, ['passages']) || !isCount(pdfOnly.passages) || !pdfOnly.passages || pdfOnly.passages > MAX_OPERATIONS
        || insertion || head || tail || latex !== undefined || Object.keys(citations).length || Object.keys(labels).length
        || footnotes || headings || equations || !sameReading(shown, readingOf(''))) return null;
      operations.push({ from, to, head, tail, was, shown, citations, labels, pdfOnly: { passages: pdfOnly.passages } });
    } else if (insertion) {
      // An explanation carries no LaTeX and links nothing: its Markdown is all it shows.
      if (latex !== undefined || Object.keys(citations).length || Object.keys(labels).length || footnotes || headings || equations) return null;
      operations.push({ from, to, head, tail, was, shown, citations, labels });
    } else {
      // The published numbering is the place's own, read from the run as it stands.
      const published = publishedNumbering(run.blocks.slice(from, to + 1));
      if (!isText(latex) || JSON.stringify(headings ?? []) !== JSON.stringify(published.headings) || JSON.stringify(equations ?? []) !== JSON.stringify(published.equations)) return null;
      operations.push({ from, to, head, tail, was, shown, latex, formulaSource, citations, labels, footnotes, headings, equations });
    }
  }
  if (heading && operations.length !== 1) return null;
  const checked = { id: change.id, heading, markdown, macros, operations, title };
  return fitsRecord(checked) ? checked : null;
}

/** A block where an operation's range was, with its name; `fresh`: one of the operation's new blocks. */
type Placed = { block: Block; name: string | null; fresh?: true };

/**
 * Of an explanation's numbering, what numbers nothing of the paper's: an unnumbered heading and a
 * list's items. An environment the converter does not read is left to it to refuse.
 */
const unnumbered = (entry: string) => /^(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*$/.test(entry)
  || entry === 'begin{enumerate}' || entry === 'end{enumerate}' || entry === 'item' || entry.startsWith('env:');

/** Whether an explanation's LaTeX numbers something of the paper's, itself or through the paper's macros. */
const explanationNumbers = (latex: string, macros: Record<string, PreambleMacro> | undefined) =>
  numberingSkeleton(latex).some(entry => !unnumbered(entry)) || macrosNumber([latex], macros, unnumbered);

/**
 * What takes the place of an operation's range, and the notes its LaTeX writes: the new blocks,
 * the range's blocks without letters (figures, tables) kept, and what stays of its first and
 * last paragraphs joined to the new blocks at either edge. A block that keeps part of its text
 * keeps its name; a new block's name is given later, in document order (null here).
 */
function replacement(run: Run, operation: PassageOperation, change: PassageChange): { placed: Placed[]; notes: Note[] } | null {
  const { from, to, head, tail, was, shown, latex } = operation;
  if (change.heading) {
    const reading = insertionReading(run.blocks, from);
    if (!reading || !sameReading(reading, was)) return null;
    // The LaTeX the app inserts into the paper for it (its title, who wrote it, then its text), read as an edit's is.
    const latex = versionBlock({ title: change.heading.title, markdown: change.markdown ?? '', author: change.heading.author, level: change.heading.level });
    if (explanationNumbers(latex, change.macros)) return null;
    const converted = latexPassageToBlocks(latex, { macros: change.macros });
    if (!converted.ok || converted.notes.length || !sameReading(shownReading(converted.blocks), shown)) return null;
    return { placed: converted.blocks.map(block => ({ block, name: null })), notes: [] };
  }
  const range = run.blocks.slice(from, to + 1);
  if (operation.pdfOnly) {
    if (!sameReading(readingOf(range.map(blockLetters).join('')), was)) return null;
    const block: Block = { t: 'pdf-only', passages: operation.pdfOnly.passages };
    return { placed: [{ block, name: null }], notes: [] };
  }
  if (latex === undefined || range.some(block => block.t === 'pdf-only')) return null;
  // The place must read as it did when the change was planned; beside it, the passage takes what its LaTeX shows.
  const passage = passageOf(run.blocks, from, to, head, tail, passageEdges(latex, new Map(macroArguments(change.macros))));
  if (!passage || !sameReading(passage.reading, was)) return null;
  const context = {
    macros: change.macros, citations: operation.citations, labels: operation.labels,
    footnotes: operation.footnotes, headings: operation.headings, equations: operation.equations,
  };
  const converted = operation.formulaSource === undefined
    ? latexPassageToBlocks(latex, context)
    : withPublishedFormulas(operation.formulaSource, latex, range, passage, context);
  if (!converted?.ok || !converted.blocks.length || !sameReading(shownReading(converted.blocks, converted.notes), shown)) return null;
  const fresh = converted.blocks;
  const { headCut, tailCut } = passage;
  // Blocks without letters stay: in place when every block with letters has a new block for it, else after the new ones.
  const sizes = range.map(block => blockLetters(block).length);
  const lettered = sizes.filter(size => size > 0).length;
  const kept = (index: number): Placed => ({ block: range[index], name: run.names[from + index] });
  const added = (block: Block): Placed => ({ block, name: null, fresh: true });
  let placed: Placed[];
  if (lettered === fresh.length) {
    let next = 0;
    placed = range.map((_, index) => (sizes[index] > 0 ? added(fresh[next++]) : kept(index)));
  } else {
    placed = [...fresh.map(added), ...range.flatMap((_, index) => (sizes[index] > 0 ? [] : [kept(index)]))];
  }
  if (headCut) {
    const first = placed.findIndex(item => item.fresh);
    const target = placed[first].block;
    if (target.t === 'p') placed[first] = { block: { ...target, children: joined(headCut.head, target.children) }, name: run.names[from], fresh: true };
    else placed.splice(first, 0, { block: { t: 'p', children: trimmed(headCut.head, 'end') }, name: run.names[from] });
  }
  if (tailCut) {
    const last = placed.findLastIndex(item => item.fresh);
    const target = placed[last];
    // The last block's name, unless what stays of its head already has it (one block cut at both ends).
    const name = placed.some(item => item.name === run.names[to]) ? null : run.names[to];
    if (target.block.t === 'p') placed[last] = { block: { ...target.block, children: joined(target.block.children, tailCut.tail) }, name: target.name ?? name, fresh: true };
    else placed.splice(last + 1, 0, { block: { t: 'p', children: trimmed(tailCut.tail, 'start') }, name });
  }
  return { placed, notes: converted.notes };
}

type Composed = { run: Run; notes: Note[]; macros?: Record<string, PreambleMacro> };

/**
 * A change applied to a run and its notes: its operations' places computed on the run as it
 * stood, then spliced in from the last; each note its LaTeX writes takes the place of the note
 * with its id.
 */
function applyChange(run: Run, notes: Note[], change: unknown, targets: Targets): Composed | null {
  const checked = checkedChange(change, run, targets);
  if (!checked) return null;
  // The LaTeX uses its macros within the bounds a record keeps: past them, a dropped redefinition would fall back to the built-in.
  const sources = checked.heading
    ? [versionBlock({ title: checked.heading.title, markdown: checked.markdown ?? '', author: checked.heading.author, level: checked.heading.level })]
    : checked.operations.map(operation => operation.latex ?? '');
  if (checked.title) sources.push(checked.title.latex);
  if (checked.macros && !usedPreambleMacros(sources, checked.macros)) return null;
  // No accepted LaTeX was stored with a control character or a carriage return.
  if (sources.some(hasControlCharacter)) return null;
  let title = run.title;
  if (checked.title) {
    if (!title || !sameReading(readingOf(blockLetters(title)), checked.title.was)) return null;
    const printed = titleParagraph(checked.title.latex, { macros: checked.macros });
    if (!printed || !sameReading(readingOf(blockLetters(printed)), checked.title.shown)) return null;
    title = { ...title, children: printed.children };
  }
  const pieces: { block: Block; name: string }[][] = [];
  const written = new Map<string, Note>();
  const hiddenNotes = new Set<string>();
  const notesById = new Map(notes.map(note => [note.id, note]));
  let counter = 0;
  for (const operation of checked.operations) {
    const replaced = replacement(run, operation, checked);
    if (!replaced) return null;
    if (operation.pdfOnly && notes.length) {
      const runs = everyBlock(run.blocks.slice(operation.from, operation.to + 1)).flatMap(blockInlines);
      for (const id of footnotesIn(runs, notesById)) hiddenNotes.add(id);
    }
    const side = operation.from < run.abstract ? 'a' : 'b';
    pieces.push(replaced.placed.map(item => ({ block: item.block, name: item.name ?? `e:${checked.id}:${side}${counter++}` })));
    for (const note of replaced.notes) written.set(note.id, note);
  }
  const blocks = [...run.blocks];
  const names = [...run.names];
  let { abstract } = run;
  for (let index = checked.operations.length - 1; index >= 0; index -= 1) {
    const { from, to } = checked.operations[index];
    const piece = pieces[index];
    blocks.splice(from, to - from + 1, ...piece.map(item => item.block));
    names.splice(from, to - from + 1, ...piece.map(item => item.name));
    if (from < run.abstract) abstract += (to < run.abstract ? piece.length : 0) - (Math.min(to + 1, run.abstract) - from);
  }
  // A marker across the abstract boundary belongs in the body, where it stays visible.
  for (let index = blocks.length - 1; index > 0; index--) {
    const left = blocks[index - 1];
    const right = blocks[index];
    if (left.t !== 'pdf-only' || right.t !== 'pdf-only') continue;
    blocks.splice(index - 1, 2, { t: 'pdf-only', passages: left.passages + right.passages });
    names.splice(index - 1, 1);
    if (index <= abstract) abstract--;
  }
  return {
    run: { blocks, names, abstract, title },
    notes: written.size || hiddenNotes.size ? notes.filter(note => !hiddenNotes.has(note.id)).map(note => written.get(note.id) ?? note) : notes,
    macros: checked.macros,
  };
}

/**
 * The published paper's text with every change applied in order, each on the result of the
 * one before: the text My version shows. Null when a change does not apply exactly as written.
 */
export function composeFullText(base: FullText, changes: PassageChange[], buildId: string): FullText | null {
  try {
    // With no change it would be the published text under the My version label.
    if (!Array.isArray(changes) || changes.length === 0 || changes.length > MAX_CHANGES || bytes(JSON.stringify(changes)) > LIMITS.changeBytes) return null;
    const targets = linkTargets(base);
    let state: Composed = { run: runOf(base), notes: base.notes };
    const mathMacros: Record<string, string> = {};
    // One preamble builds the PDF: a name means one thing in every change.
    const definitions = new Map<string, PreambleMacro>();
    const ids = new Set<string>();
    for (const change of changes as unknown[]) {
      const id = isRecord(change) ? change.id : undefined;
      if (typeof id !== 'string' || ids.has(id)) return null;
      ids.add(id);
      const next = applyChange(state.run, state.notes, change, targets);
      if (!next) return null;
      state = next;
      for (const [name, macro] of Object.entries(next.macros ?? {})) {
        const known = definitions.get(name);
        if (known && (known.args !== macro.args || known.body !== macro.body)) return null;
        definitions.set(name, macro);
      }
      Object.assign(mathMacros, mathMacrosFrom(next.macros));
    }
    const { run } = state;
    // Every block has one name of its own.
    if (new Set(run.names).size !== run.names.length || run.names.some(name => !name)) return null;
    const composed: FullText = {
      ...base,
      ...(run.title ? { title: run.title } : {}),
      source: 'editor',
      sourceUrl: `papertok-editor://${buildId}`,
      abstract: run.blocks.slice(0, run.abstract),
      body: run.blocks.slice(run.abstract),
      passages: { abstract: run.names.slice(0, run.abstract), body: run.names.slice(run.abstract),
        ...(run.title !== base.title || base.passages?.title ? { title: true } : {}) },
      notes: state.notes,
      ...(Object.keys(mathMacros).length ? { mathMacros } : {}),
    };
    // `leftOut` shifts the positional names `bodyPassage` gives blocks without a name in `passages`.
    // The composed text names each of its blocks there, so the positions are dropped.
    delete composed.leftOut;
    return composed;
  } catch {
    return null;
  }
}

// ---- What composing checks of a stored change.

/** The footnotes whose marks inline content shows, those inside another footnote included. */
function footnotesIn(runs: Inline[][], notes: Map<string, Note>): Set<string> {
  const read = new Set<string>();
  const walk = (items: Inline[]) => {
    for (const item of items) {
      if (item.t === 'ref') {
        const note = notes.get(item.target);
        if (note && !read.has(note.id)) {
          read.add(note.id);
          walk(note.content);
        }
      } else if ('children' in item) walk(item.children);
    }
  };
  runs.forEach(walk);
  return read;
}

/** Whether an edit numbers the paper otherwise than the old text did, or that cannot be told. */
function changesNumbering(oldText: string, newText: string): boolean {
  // The skeleton leaves out what stands inside formulas, so it needs to know where they are.
  if (unbalancedFormulas(oldText) || unbalancedFormulas(newText)) return true;
  const [before, after] = [numberingSkeleton(oldText), numberingSkeleton(newText)];
  const entries = [...before, ...after];
  if (entries.includes('rows:unknown')) return true;
  if (oldText !== newText && entries.some(definesContext)) return true;
  return before.length !== after.length || before.some((entry, index) => entry !== after[index]);
}

/**
 * Whether one of the paper's macros that LaTeX uses, directly or through another's body, numbers
 * something other than what `allowed` lets through (the skeleton of the LaTeX itself does not see
 * it), or whether the LaTeX uses more of them than a record keeps.
 */
function macrosNumber(sources: string[], macros: Record<string, PreambleMacro> | undefined, allowed: (entry: string) => boolean = () => false): boolean {
  const used = usedPreambleMacros(sources, macros);
  if (!used) return true;
  // A macro written only inside formulas, here and in the bodies of the others, has its body read as math.
  const inText = new Set([...sources, ...Object.values(used).map(({ body }) => body)].flatMap(textCommands));
  return Object.entries(used).some(([name, { body }]) => numberingSkeleton(body, !inText.has(name)).some(entry => !allowed(entry)));
}

/**
 * Whether `text` has a control character other than tab and line feed. TeX reads a form feed as
 * `\par`, and an unescaped `"\frac"` in an agent's JSON is a form feed; the Reader's readings know
 * none of them.
 */
function hasControlCharacter(text: string): boolean {
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f) return true;
  }
  return false;
}

/** Whether the Mac app's Reader build store accepts the change as it is (reader-passages.rs `validate`). */
function fitsRecord(change: PassageChange): boolean {
  const short = (...values: (string | undefined)[]) => values.every(value => value === undefined || bytes(value) <= LIMITS.string);
  const linksFit = (links: Record<string, PassageTarget>) => Object.keys(links).length <= LIMITS.entries
    && Object.entries(links).every(([key, { target, text }]) => short(key, target, text));
  const metaFits = (list: unknown[] | undefined) => (list?.length ?? 0) <= LIMITS.meta;
  const macros = Object.entries(change.macros ?? {});
  const text = change.heading ? bytes(change.markdown ?? '') : change.operations.reduce((sum, operation) => sum + bytes(operation.latex ?? ''), 0);
  return macros.length <= MAX_USED_MACROS && text <= LIMITS.text
    && change.operations.reduce((sum, operation) => sum + bytes(operation.formulaSource ?? ''), 0) <= LIMITS.text
    && (!change.heading || short(change.heading.title, change.heading.author))
    && macros.every(([name, { args, body }]) => MACRO_NAME.test(name) && Number.isInteger(args) && args >= 0 && args <= 9 && bytes(body) <= LIMITS.macroBody)
    && change.operations.every(operation => linksFit(operation.citations) && linksFit(operation.labels)
      && metaFits(operation.footnotes) && metaFits(operation.headings) && metaFits(operation.equations)
      && (operation.footnotes ?? []).every(({ id, label }) => short(id, label))
      && (operation.headings ?? []).every(({ id, label, level }) => short(id, label) && level >= 1 && level <= MAX_HEADING_LEVEL)
      && (operation.equations ?? []).every(({ id, label }) => short(id, label)));
}

/** A title has no place for blocks, notes or changes to the paper's numbering. */
function titleParagraph(latex: string, context: LatexPassageContext) {
  if (!isText(latex) || bytes(latex) > LIMITS.title || /\p{Cc}/u.test(latex) || numberingSkeleton(latex).length
    || macrosNumber([latex], context.macros)) return null;
  const printed = latexPassageToBlocks(latex, context);
  if (!printed.ok || printed.notes.length || printed.blocks.length !== 1) return null;
  const block = printed.blocks[0];
  return block.t === 'p' && blockLetters(block) ? block : null;
}
