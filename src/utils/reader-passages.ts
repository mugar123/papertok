import { FORMULA, lettersOf, marksOf } from '../components/pdf/agent-passage.ts';
import type { EditorReaderVersionUnit } from '../models/latex-editor.ts';
import type { FullTextSource } from '../models/full-text.ts';
import type { Block, FullText, Inline, Note } from './full-text.ts';
import { abstractPassage, blockInlines, bodyPassage, plainText } from './full-text.ts';
import { LIST_ENVS, MAX_LATEX_BYTES, MAX_USED_MACROS, findGroupEnd, findMatchingEnd, readEnvDirective, stripComments } from './latex-passage-scan.ts';
import type { PassageEdge } from './latex-letters.ts';
import { argumentRuns, citationKeys, definesContext, edgeDisplayFormulas, footnoteCount, hasUnsupportedOldConstruct, headingCommands, headingNames, knownProse, latexLetters, literalRuns, lossyProse, numberingSkeleton, paragraphEdges, passageEdges, referenceCommands, sameLatexSource, separateNotes, separatorEquations, sourceDisplays, sourceLetters, textCommands, topLevelTitle, unbalancedFormulas, unitNumberingSkeleton } from './latex-letters.ts';
import type { LatexPassageContext, MathCheck, PassageEquationMeta, PassageFootnote, PassageHeadingMeta, PassageTarget, PreambleMacro, ReferenceCommand } from './latex-passage-blocks.ts';
import { labelKey, latexPassageToBlocks, mathMacrosFrom, usedPreambleMacros } from './latex-passage-blocks.ts';
import { type Located, blockLetters, confinedToGap, enoughLetters, finish, hidingPlace, locate, outsideGap, projectBlocks, projectDocument, repeatedFormulaPlaces } from './passage-locator.ts';
import { rewriteUnitLayout } from './passage-unit-layout.ts';
import type { ReaderVersion } from './reader-version.ts';
import { versionBlock } from './reader-version-latex.ts';

// My version as the published paper's text with the agent's accepted passages in their place.
// Planning works out, when an offer is accepted, which blocks of the text My version shows each
// LaTeX edit covers. The PDF uses the accepted source edits. Before placing complete source units,
// the Reader normalizes selected float barriers, group-opening font sizes and plain identifier
// boxes, then converts those blocks with latex-passage-blocks.ts. An explanation
// is shown from the LaTeX the app inserts for it (versionBlock), read the same way. An edit that
// would renumber the paper is not planned. Composing replays those plans over the published paper's text
// each time the build opens. The paper's text must never appear under "My version" without its
// passages, or with one in the wrong place. Uncertain stretches become PDF-only markers. A
// record that does not apply exactly as written composes nothing. A record is read back from
// disk, so composing checks every field of it and never throws.

/** What a place, or what takes it, read as: how many letters, and its first and last 24. */
export type PassageReading = { letters: number; start: string; end: string };
/** Why an offer was not planned: a reason, and the construct or detail that decided it when there is one. */
export type PassageRefusal = { reason: string; token?: string; detail?: string };

export type PassageOperation = {
  /** Blocks of the document as it stood before this change, abstract first. An insertion has `to === from - 1`. */
  from: number;
  to: number;
  /** Letters of the first and last block that stay. */
  head: number;
  tail: number;
  pdfOnly?: { passages: number };
  /** Accepted LaTeX (`newText`) for an edit, or its layout-normalized LaTeX for complete source units; absent for an explanation insertion. */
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

export type PlanPassagesBy = {
  id: string;
  author: string;
  macros?: Record<string, PreambleMacro>;
  nameReferences?: boolean;
  /** Names the paper defines in a form the app cannot read: a passage that uses one is not planned. */
  opaque?: readonly string[];
  checkMath?: MathCheck;
  onRefusal?: (refusal: PassageRefusal) => void;
};

export const MAX_CHANGES = 64;
export const MAX_OPERATIONS = 4096;
const CHANGE_ID = /^[0-9a-f]{16}$/;
/** An explanation's level in the LaTeX: 0 is a \section, 5 the deepest it sets (versionBlock). */
const MAX_EXPLANATION_LEVEL = 5;
const MAX_HEADING_LEVEL = 6;
/** The abstract's environment: an explanation anchored next to it would go inside it. */
const ABSTRACT_ENVIRONMENT = /\\(?:begin|end)\s*\{abstract\}/;
/** What the Mac app's Reader build store accepts of a record (reader-passages.rs `validate`). */
const LIMITS = { changeBytes: 32 * 1024 * 1024, title: 2000, string: 512, text: MAX_LATEX_BYTES, entries: 4096, meta: 256, macroBody: 400 } as const;
const MACRO_NAME = /^[A-Za-z]{1,64}$/;
const bytes = (text: string) => new TextEncoder().encode(text).length;
const REFERENCE_COMMANDS: ReadonlySet<string> = new Set<ReferenceCommand>(['ref', 'eqref', 'cref', 'Cref', 'autoref', 'hyperlink']);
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
 * `whole`: every atom of the range is read; else the walk stops once the edge's text is read.
 * Null when a character is not the edge's next. `link`: each atom's link, as the walk read it;
 * `read`: how many characters of the edge's text it read; `reach`: past the last of them.
 */
function walkEdge(atoms: Atoms, from: number, to: number, edge: PassageEdge, forward: boolean, whole: boolean): { link: number[]; read: number; reach: number } | null {
  const { kinds, chars } = atoms;
  const link = linkAtoms(atoms, from, to);
  const wanted = forward ? Array.from(edge.text) : Array.from(edge.text).reverse();
  let links = 0;
  for (let at = from; at < to; at += 1) links = Math.max(links, link[at]);
  let read = 0;
  let reach = forward ? from : to;
  for (let step = 0; step < to - from && (whole || read < wanted.length); step += 1) {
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
  const walk = walkEdge(atoms, from, to, edge, true, false);
  if (!walk || walk.read < Array.from(edge.text).length) return -1;
  let end = walk.reach;
  if (edge.links > 0) for (let at = end; at < to && (walk.link[at] || atoms.kinds[at] === 'space'); at += 1) if (walk.link[at]) end = at + 1;
  return end;
}

/** Where a passage's run beside its first letter starts, of atoms `[from, to)`: `takenAfter` read backwards. */
function takenBefore(atoms: Atoms, from: number, to: number, edge: PassageEdge): number {
  const walk = walkEdge(atoms, from, to, edge, false, false);
  if (!walk || walk.read < Array.from(edge.text).length) return -1;
  let start = walk.reach;
  if (edge.links > 0) for (let at = start - 1; at >= from && (walk.link[at] || atoms.kinds[at] === 'space'); at -= 1) if (walk.link[at]) start = at;
  return start;
}

/**
 * How many formulas a run of letters ends with (`after`) or starts with: the formulas a passage's
 * edge has between it and its nearest other letter, each of `spans` one letter.
 */
function edgeFormulas(kinds: Atom[], spans: { start: number }[], side: 'before' | 'after'): number {
  let count = 0;
  for (let step = 0; step < spans.length; step += 1) {
    if (kinds[spans[side === 'after' ? spans.length - 1 - step : step].start] !== 'mark') break;
    count += 1;
  }
  return count;
}

const blankAtoms = (kinds: Atom[], from: number, to: number) => kinds.slice(from, to).every(kind => kind === 'space');

/**
 * A paragraph cut so that `head` of its own letters stay before the passage and `tail` after
 * it. Between a passage's letter and the next letter that stays (or the block's edge), the
 * passage takes what its LaTeX shows on that side (`edges`) and the rest stays. When that text is
 * not what the paragraph has there, the passage takes nothing on that side; `strict` refuses
 * instead, and refuses an edge that is not plain. Null
 * when the counts do not fit the paragraph's letters, or when an edge falls between two letters
 * with nothing between them, inside a word.
 */
function cutParagraph(block: Block | undefined, head: number, tail: number, edges: Edges, strict = false): Cut | null {
  if (!cuttable(block)) return null;
  const atoms = atomsOf(block.children);
  const { kinds } = atoms;
  const own = lettersIn(atoms.text).length;
  if (own === 0) return head || tail ? null : { head: [], passage: block.children, tail: [], start: 0, end: kinds.length };
  const spans = letterSpans(atoms);
  if (head < 0 || tail < 0 || head + tail >= own || spans.length !== own) return null;
  const side = (edge: PassageEdge | undefined, from: number, to: number, take: typeof takenAfter, letter: number, open: number, formulas: number): number | null => {
    if (!edge) return open;
    // What a command the app cannot read prints lies outside the located letters, even with only blanks beside the cut.
    if (strict && (!edge.plain || edge.formulas !== formulas)) return null;
    const at = take(atoms, from, to, edge);
    return at >= 0 ? at : strict ? null : letter;
  };
  // An edge between two letters with nothing between them splits a word (or one character).
  const lo = head > 0 ? spans[head - 1].end : 0;
  const hi = spans[head].start;
  const last = spans[own - tail - 1].end;
  const next = tail > 0 ? spans[own - tail].start : kinds.length;
  if ((head > 0 && lo >= hi) || (tail > 0 && last >= next)) return null;
  // Each inline formula of the old text at an edge is one of the published ones there, as many as it has.
  const start = side(edges.before, lo, hi, takenBefore, hi, 0, edgeFormulas(kinds, spans.slice(head, own - tail), 'before'));
  const end = side(edges.after, last, next, takenAfter, last, kinds.length, edgeFormulas(kinds, spans.slice(head, own - tail), 'after'));
  if (start === null || end === null) return null;
  const slice = (from: number, to: number) => sliceInlines(block.children, from, to);
  const cut = { head: slice(0, start), passage: slice(start, end), tail: slice(end, kinds.length), start, end };
  // The cut is where the counts say: what stays has exactly the letters the record kept.
  const count = (inlines: Inline[]) => lettersIn(atomsOf(inlines).text).length;
  return count(cut.head) === head && count(cut.tail) === tail && count(cut.passage) === own - head - tail ? cut : null;
}

/**
 * Whether a passage's edge holds all a block has between its first letter and its start
 * (`before`), or its last letter and its end (`after`): each character there, blanks aside, is the
 * next the edge shows, and what a link prints is passed over when the edge has links. A block
 * whose edge the passage takes whole drops nothing the published text has. `exact`, for an
 * explanation's anchor: the edge's text is all there too, and the block has as many links there
 * as the edge, so nothing of the block is left on the far side of the inserted text.
 */
function heldToEdge(block: Block, side: 'before' | 'after', edge: PassageEdge, exact = false): boolean {
  const runs = blockInlines(block);
  const atoms = atomsOf((side === 'before' ? runs[0] : runs.at(-1)) ?? []);
  const { kinds } = atoms;
  const spans = letterSpans(atoms);
  const [from, to] = side === 'before' ? [0, spans[0]?.start ?? kinds.length] : [spans.at(-1)?.end ?? 0, kinds.length];
  if (!edge.plain) return false;
  if (edge.formulas !== edgeFormulas(kinds, spans, side)) return false;
  const walk = walkEdge(atoms, from, to, edge, side === 'after', true);
  if (!walk) return false;
  return !exact || (walk.read === Array.from(edge.text).length && new Set(walk.link.slice(from, to).filter(Boolean)).size === edge.links);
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

// ---- The place an operation takes, read the same way when planning and when composing.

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
  readingOf(projectDocument(blocks).key + notes.map(note => lettersIn(atomsOf(note.content).text)).join(''));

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
 * at an edge is cut when something of it stays. `strict`, when planning from the old text: an edge
 * the text does not show exactly refuses, and so does a block replaced whole that has more there.
 */
function passageOf(blocks: Block[], from: number, to: number, head: number, tail: number, edges: Required<Edges>, strict = false): Passage | null {
  // What stays of a paragraph beside the passage, when it shows more than blanks.
  const stays = (run: Inline[]) => !blankAtoms(atomsOf(run).kinds, 0, Infinity);
  const whole = (block: Block, sides: Edges) => !strict
    || ((!sides.before || heldToEdge(block, 'before', sides.before)) && (!sides.after || heldToEdge(block, 'after', sides.after)));
  const cuts: { head: Cut | null; tail: Cut | null } = { head: null, tail: null };
  /** The block at an edge, with the letters it keeps before and after the passage and the sides of the passage it has. */
  const ends = (index: number, kept: { head: number; tail: number }, sides: Edges): boolean => {
    const block = blocks[index];
    if (!cuttable(block)) return !kept.head && !kept.tail && whole(block, sides);
    const cut = cutParagraph(block, kept.head, kept.tail, sides, strict);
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
  if (context.footnotes?.length || numberingDifference(oldText, latex)) return null;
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
  const old = latexPassageToBlocks(oldText, { ...context, checkMath: undefined, publishedFormula(source, display) {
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
      if (insertion || pdfOnly !== undefined || !isText(formulaSource) || controlCharacter(formulaSource) || formulaSource.includes('\r')) return null;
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
    if (explanationNumbering(latex, change.macros)) return null;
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
function* applyChange(run: Run, notes: Note[], change: unknown, targets: Targets): Generator<void, Composed | null> {
  const checked = checkedChange(change, run, targets);
  if (!checked) return null;
  // The LaTeX uses its macros within the bounds a record keeps: past them, a dropped redefinition would fall back to the built-in.
  const sources = checked.heading
    ? [versionBlock({ title: checked.heading.title, markdown: checked.markdown ?? '', author: checked.heading.author, level: checked.heading.level })]
    : checked.operations.map(operation => operation.latex ?? '');
  if (checked.title) sources.push(checked.title.latex);
  if (checked.macros && !usedPreambleMacros(sources, checked.macros)) return null;
  // The planner stores no control character and no carriage return in a passage's LaTeX.
  if (sources.some(source => controlCharacter(source) || source.includes('\r'))) return null;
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
    yield;
    const replaced = replacement(run, operation, checked);
    if (!replaced) return null;
    if (operation.pdfOnly && notes.length) {
      const runs = everyBlock(run.blocks.slice(operation.from, operation.to + 1)).flatMap(blockInlines);
      for (const note of linksIn(runs, notesById).footnotes) hiddenNotes.add(note.id);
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

export function fitsPassageChanges(changes: PassageChange[]): boolean {
  return changes.length <= MAX_CHANGES && bytes(JSON.stringify(changes)) <= LIMITS.changeBytes;
}

/**
 * The published paper's text with every change applied in order, each on the result of the
 * one before: the text My version shows. Null when a change does not apply exactly as written.
 */
export function composeFullText(base: FullText, changes: PassageChange[], buildId: string): FullText | null {
  try {
    // With no change it would be the published text under the My version label.
    if (!Array.isArray(changes) || changes.length === 0 || !fitsPassageChanges(changes)) return null;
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
      const next = finish(applyChange(state.run, state.notes, change, targets));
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

// ---- Planning: where each accepted edit sits and what takes its place.

type Reference = Extract<Inline, { t: 'ref' }>;
type Found = { cites: Reference[]; crossReferences: Reference[]; footnotes: PassageFootnote[] };

/** The citations, cross-references and footnotes in inline content, in reading order; a footnote's own come where its mark is. */
function linksIn(runs: Inline[][], notes: Map<string, Note>): Found {
  const found: Found = { cites: [], crossReferences: [], footnotes: [] };
  const read = new Set<string>();
  const walk = (items: Inline[]) => {
    for (const item of items) {
      if (item.t === 'ref') {
        const note = notes.get(item.target);
        if (!note) (item.cites ? found.cites : found.crossReferences).push(item);
        else if (!read.has(note.id)) {
          read.add(note.id);
          found.footnotes.push({ id: note.id, label: note.label });
          walk(note.content);
        }
      } else if ('children' in item) walk(item.children);
    }
  };
  runs.forEach(walk);
  return found;
}

/** Links by key; a key met twice with another target or text is left out, and stays out. */
function linkMap(entries: [string, PassageTarget][]): Record<string, PassageTarget> {
  const links = new Map<string, PassageTarget | null>();
  for (const [key, link] of entries) {
    const known = links.get(key);
    if (known === undefined) links.set(key, link);
    else if (known && (known.target !== link.target || known.text !== link.text)) links.set(key, null);
  }
  return Object.fromEntries([...links].flatMap(([key, link]) => (link ? [[key, link] as const] : [])));
}

const shownBy = (reference: Reference): PassageTarget => ({ target: reference.target, text: plainText(reference.children).trim() });

function metadataLetters(doc: FullText) {
  const out: string[] = [];
  const push = (letters: string) => { if (letters) out.push(letters); };
  for (const affiliation of doc.affiliations ?? []) push(lettersOf(affiliation));
  for (const ref of doc.references) {
    push(lettersOf([...ref.authors, ref.title, ref.venue, ref.year, ref.text].join(' ')));
    for (const id of [ref.doi, ref.pmid, ref.arxiv, ref.url]) if (id) push(lettersOf(id));
  }
  return out;
}

/** Letters outside the running text, including the title, captions, table cells, notes and references. */
function hiddenLetters(doc: FullText): string[] {
  const toLetters = (inlines: Inline[]) => lettersIn(atomsOf(inlines).text).replace(/+/g, FORMULA);
  const labelled = (label: string | undefined, inlines: Inline[]): Inline[] => (label ? [{ t: 'text', text: `${label} ` }, ...inlines] : inlines);
  const out = metadataLetters(doc);
  const push = (letters: string) => { if (letters) out.push(letters); };
  if (doc.title) push(toLetters(doc.title.children));
  for (const note of doc.notes) push(toLetters(note.content));
  for (const block of everyBlock([...doc.abstract, ...doc.body])) {
    if (block.t !== 'figure' && block.t !== 'table') continue;
    // The published text keeps "Figure 1" apart from its caption; the LaTeX passage may quote them together.
    const parts = block.t === 'figure'
      ? [...block.images.map(image => labelled(image.label, image.caption ?? [])), labelled(block.label, block.caption)]
      : [labelled(block.label, block.caption), ...block.rows.flatMap(row => row.map(cell => cell.content))];
    const pieces = parts.map(toLetters).filter(Boolean);
    pieces.forEach(push);
    if (pieces.length > 1) push(pieces.join('').replace(/+/g, FORMULA));
  }
  return out;
}

type Sides = { run: Run; document: ReturnType<typeof projectDocument>; notes: Map<string, Note>; hidden: string[] };

/** The reason an entry of the numbering skeleton belongs to: what it numbers. */
function numberingReason(entry: string): string {
  const environment = /^(?:begin|end)\{(.*)\}$/.exec(entry)?.[1];
  if (environment !== undefined) return environment === 'enumerate' ? 'ref-count-mismatch' : 'equation-count-mismatch';
  // An environment the converter does not read: a theorem, a proof, a remark, numbered or headed.
  if (entry.startsWith('env:')) return 'ref-count-mismatch';
  const name = entry.replace(/[*:].*$/s, '');
  if (['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'appendix'].includes(name)) return 'heading-count-mismatch';
  if (['tag', 'nonumber', 'notag', 'rows'].includes(name)) return 'equation-count-mismatch';
  if (name.startsWith('footnote')) return 'footnote-count-mismatch';
  // Of the entries with a colon, labels and tags are named above: the rest are citations.
  if (name === 'bibitem' || (name !== 'label' && entry.includes(':'))) return 'cite-count-mismatch';
  return 'ref-count-mismatch';
}

/** Null when the edit numbers the paper as the old text did; else the first entry of its numbering that differs, and why. */
function numberingDifference(oldText: string, newText: string, skeleton = numberingSkeleton): PassageRefusal | null {
  // The skeleton leaves out what stands inside formulas, so it needs to know where they are.
  if (unbalancedFormulas(oldText) || unbalancedFormulas(newText)) return { reason: 'unbalanced-formula', detail: 'the edit opens or closes a formula it does not hold whole' };
  const [before, after] = [skeleton(oldText), skeleton(newText)];
  if (oldText !== newText && (before.includes('register:unknown') || after.includes('register:unknown'))) return { reason: 'definition-change' };
  if (before.includes('rows:unknown') || after.includes('rows:unknown')) return { reason: 'equation-count-mismatch' };
  if (oldText !== newText && (before.some(definesContext) || after.some(definesContext))) return { reason: 'definition-change' };
  const at = Array.from({ length: Math.max(before.length, after.length) }, (_, index) => index).find(index => before[index] !== after[index]);
  if (at === undefined) return null;
  // What the edit took away when its skeleton is shorter, else what it put there.
  const entry = after.length < before.length ? before[at] : after[at];
  return { reason: numberingReason(entry), token: entry, detail: 'the edit changes the paper\'s numbering' };
}

/**
 * Of an explanation's numbering, what numbers nothing of the paper's: an unnumbered heading and a
 * list's items. An environment the converter does not read is left to it to refuse.
 */
const unnumbered = (entry: string) => /^(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*$/.test(entry)
  || entry === 'begin{enumerate}' || entry === 'end{enumerate}' || entry === 'item' || entry.startsWith('env:');

/** A passage whose macros a record cannot keep whole: past the bounds, a paper's redefinition of a built-in would fall back to the built-in. */
const MACRO_LIMIT: PassageRefusal = { reason: 'macro-limit', detail: 'the passage uses more of the paper\'s macros, or deeper, than a record keeps' };

/**
 * The first of the paper's macros that LaTeX uses, directly or through another's body, whose body
 * numbers something (other than what `allowed` lets through), as a refusal: the skeleton of the
 * LaTeX itself does not see it.
 */
function macroNumbering(sources: string[], macros: Record<string, PreambleMacro> | undefined, detail: string, allowed: (entry: string) => boolean = () => false): PassageRefusal | null {
  const used = usedPreambleMacros(sources, macros);
  if (!used) return { ...MACRO_LIMIT };
  // A macro written only inside formulas, here and in the bodies of the others, has its body read as math.
  const inText = new Set([...sources, ...Object.values(used).map(({ body }) => body)].flatMap(textCommands));
  for (const [name, { body }] of Object.entries(used)) {
    const entry = numberingSkeleton(body, !inText.has(name)).find(item => !allowed(item));
    if (entry !== undefined) return { reason: numberingReason(entry), token: `\\${name}`, detail };
  }
  return null;
}

/** Null when an explanation's LaTeX numbers nothing of the paper's, itself or through the paper's macros; else why. */
function explanationNumbering(latex: string, macros: Record<string, PreambleMacro> | undefined): PassageRefusal | null {
  const entry = numberingSkeleton(latex).find(item => !unnumbered(item));
  if (entry !== undefined) return { reason: numberingReason(entry), token: entry, detail: 'the explanation numbers the paper' };
  return macroNumbering([latex], macros, 'the explanation uses a macro that numbers', unnumbered);
}

/** The names the paper defines, read or not, with their arguments when read: beside a cut, what such a command prints is not known. */
const paperNames = (by: PlanPassagesBy): ReadonlyMap<string, number | undefined> => new Map([
  ...(by.opaque ?? []).map((name): [string, undefined] => [name, undefined]),
  ...macroArguments(by.macros),
]);

/** Whether a passage starts, and whether it ends, with a line end (blanks aside). */
function lineEnds(source: string): { start: boolean; end: boolean } {
  const text = source.replace(/\r\n?/g, '\n');
  return { start: /^[ \t]*\n/.test(text), end: /\n[ \t]*$/.test(text) };
}

function oldReading(source: string, by: PlanPassagesBy) {
  const { macros, opaque } = by;
  if (!macros || !textCommands(source).some(name => Object.hasOwn(macros, name))) return { letters: latexLetters(source) };
  const headings = [...headingCommands(source)].map(command => ({ level: 1, label: command.endsWith('*') ? undefined : '1' }));
  const old = latexPassageToBlocks(source, { macros, opaque, headings });
  return old.ok
    ? { letters: projectDocument(old.blocks).key, expanded: true, blockKind: old.blocks.length === 1 ? old.blocks[0].t : undefined }
    : null;
}

/**
 * An edit's operation, `'skip'` when it changes only comments and blanks, or the reason it cannot
 * be planned. The new text is converted with `stored`, the macros the record keeps.
 */
function editOperation({ run, document, notes, hidden }: Sides, oldText: string, newText: string, by: PlanPassagesBy, stored: Record<string, PreambleMacro>, located?: Located, reading?: Evidence, bounded = false): PassageOperation | 'skip' | PassageRefusal {
  if (sameLatexSource(oldText, newText)) return 'skip';
  // The Reader cannot show what an edit does to a float, a table, code, a caption or a graphic.
  if (hasUnsupportedOldConstruct(oldText)) return { reason: 'unsupported-old-construct' };
  // An edit that renumbers the PDF, there or elsewhere, would leave the published numbers in the Reader.
  const numbering = numberingDifference(oldText, newText) ?? macroNumbering([oldText, newText], by.macros, 'the edit uses a macro that numbers');
  if (numbering) return numbering;
  let before = reading?.letters ?? latexLetters(oldText);
  let place = located ?? locate(document, before, { exact: reading?.expanded });
  // A text macro can print letters absent from its arguments. Only a
  // unique whole paragraph of the strict rendering can supply that place.
  if (!reading && !place && by.macros && !document.key.includes(before)
    && textCommands(oldText).some(name => Object.hasOwn(by.macros ?? {}, name))) {
    const old = latexPassageToBlocks(oldText, { macros: by.macros, opaque: by.opaque });
    if (old.ok && !old.notes.length && old.blocks.length === 1 && old.blocks[0].t === 'p') {
      const printed = projectDocument(old.blocks).key;
      const match = locate(document, printed, { exact: true });
      if (match && !match.head && !match.tail && match.from === match.to && run.blocks[match.from].t === 'p'
        && blockLetters(old.blocks[0]) === blockLetters(run.blocks[match.from])) {
        before = printed;
        place = match;
      }
    }
  }
  if (!place || (reading?.expanded && (place.head || place.tail || place.from !== place.to
    || run.blocks[place.from].t !== (reading.blockKind ?? 'p')
    || blockLetters(run.blocks[place.from]).replace(/\uE000+/g, FORMULA) !== before))) return { reason: 'not-located' };
  if (!bounded && hidden.some(letters => letters.includes(before))) return { reason: 'hidden-duplicate' };
  if (run.blocks.slice(place.from, place.to + 1).some(block => block.t === 'pdf-only')) return { reason: 'crosses-marker' };
  if (place.from < run.abstract && place.to >= run.abstract) return { reason: 'crosses-abstract' };
  // Beside the passage, composing takes what the new text shows there; the old text must hold exactly that.
  const paper = paperNames(by);
  const content = passageOf(run.blocks, place.from, place.to, place.head, place.tail, passageEdges(newText, paper));
  if (!content) return { reason: 'passage-cut' };
  const held = passageOf(run.blocks, place.from, place.to, place.head, place.tail, passageEdges(oldText, paper), true);
  const cutAt = (cut: { start: number; end: number } | null) => (cut ? `${cut.start}:${cut.end}` : '');
  if (!held || cutAt(held.headCut) !== cutAt(content.headCut) || cutAt(held.tailCut) !== cutAt(content.tailCut)) {
    return { reason: 'passage-cut', detail: 'the old text does not hold what the published text has beside it' };
  }
  // The locator takes adjacent equations whole, their formulas being one mark: on each side the
  // range takes as many equations as the old text has displayed formulas there, or it would drop one.
  const displays = edgeDisplayFormulas(oldText);
  const takenEquations = (step: 1 | -1) => {
    let count = 0;
    for (let index = step === 1 ? place.from : place.to; index >= place.from && index <= place.to && run.blocks[index].t === 'equation'; index += step) count += 1;
    return count;
  };
  if (takenEquations(1) !== displays.before || takenEquations(-1) !== displays.after) {
    return { reason: 'passage-cut', detail: 'the edit takes a published equation its old text does not hold' };
  }
  // On each side the new text ends in as many displayed formulas as the old text: text it adds
  // beyond one (or a display it drops) belongs, in the PDF, to the paragraph that display separates
  // it from, where the Reader would set it as a paragraph of its own.
  const newDisplays = edgeDisplayFormulas(newText);
  if (newDisplays.before !== displays.before || newDisplays.after !== displays.after) {
    return { reason: 'passage-cut', detail: 'the edit adds or drops text beside a displayed formula at its edge' };
  }
  // A paragraph break taken away at an edge joins the paragraph to its neighbour; one added splits
  // the paragraph only where something of it stays on that side. Where the passage ends its block,
  // a line end of the old text there is the first of the blank line that ends the paragraph.
  const [oldEdges, newEdges] = [paragraphEdges(oldText), paragraphEdges(newText)];
  const [oldLines, newLines] = [lineEnds(oldText), lineEnds(newText)];
  if ((oldEdges.start && !newEdges.start) || (oldEdges.end && !newEdges.end)
    || (!content.headCut && oldLines.start && !newLines.start) || (!content.tailCut && oldLines.end && !newLines.end)
    || (newEdges.start && !oldEdges.start && content.headCut) || (newEdges.end && !oldEdges.end && content.tailCut)
    // Where part of the paragraph stays, a line end added there can meet one outside the passage and
    // break the paragraph; one dropped can join two lines into one word, or put them after a comment.
    || (content.headCut && oldLines.start !== newLines.start) || (content.tailCut && oldLines.end !== newLines.end)) return { reason: 'paragraph-break-at-edge' };
  const found = linksIn(content.runs, notes);
  if (footnoteCount(oldText) !== found.footnotes.length) return { reason: 'footnote-count-mismatch' };
  // Each citation and cross-reference of the LaTeX is the published text's at the same place, or none is certain.
  const keys = citationKeys(oldText);
  if (keys.length !== found.cites.length) return { reason: 'cite-count-mismatch' };
  const commands = referenceCommands(oldText);
  if (commands.reduce((count, { labels }) => count + labels.length, 0) !== found.crossReferences.length) return { reason: 'ref-count-mismatch' };
  const citations = linkMap(keys.map((key, index) => [key, shownBy(found.cites[index])]));
  const pairs: [string, PassageTarget][] = [];
  let next = 0;
  for (const { command, labels } of commands) {
    // A reference to several labels is refused by the converter: its counterparts are passed over.
    if (labels.length === 1 && REFERENCE_COMMANDS.has(command)) pairs.push([labelKey(command as ReferenceCommand, labels[0]), shownBy(found.crossReferences[next])]);
    next += labels.length;
  }
  const labels = linkMap(pairs);
  const { headings, equations } = publishedNumbering(run.blocks.slice(place.from, place.to + 1));
  const { footnotes } = found;
  const context = { macros: stored, opaque: by.opaque, citations, labels, footnotes, headings, equations };
  let converted = latexPassageToBlocks(newText, { ...context, checkMath: by.checkMath });
  // A formula Temml cannot draw needs a replayable match, even when
  // its source and the published annotation already agree.
  let formulaSource: string | undefined;
  if (!converted.ok && converted.reason === 'math-render' && by.checkMath) {
    const retry = withPublishedFormulas(oldText, newText, run.blocks.slice(place.from, place.to + 1), content, { ...context, checkMath: by.checkMath });
    if (retry) {
      converted = retry;
      formulaSource = oldText;
    }
  }
  if (!converted.ok) return { reason: converted.reason, token: converted.token, ...(converted.detail !== undefined ? { detail: converted.detail } : {}) };
  if (!converted.blocks.length) return { reason: 'empty-passage' };
  return {
    from: place.from, to: place.to, head: place.head, tail: place.tail,
    latex: newText,
    ...(formulaSource ? { formulaSource } : {}),
    citations,
    labels,
    ...(footnotes.length ? { footnotes } : {}),
    ...(headings.length ? { headings } : {}),
    ...(equations.length ? { equations } : {}),
    was: content.reading,
    shown: shownReading(converted.blocks, converted.notes),
  };
}

/** Macros as the record stores them: each its own copy, with only its arguments and body. */
const copied = (macros: Record<string, PreambleMacro>): Record<string, PreambleMacro> =>
  Object.fromEntries(Object.entries(macros).map(([name, { args, body }]) => [name, { args, body }]));

/**
 * The code point of the first control character in `text` other than tab, line feed and carriage
 * return (U+0000–U+001F, U+007F), or null. TeX reads a form feed as `\par`, and an unescaped
 * `"\frac"` in an agent's JSON is a form feed; the Reader's readings know none of them.
 */
function controlCharacter(text: string): string | null {
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return null;
}

/** The refusal for a version whose texts hold a control character, or null. */
function controlRefusal(texts: string[]): PassageRefusal | null {
  for (const text of texts) {
    const code = controlCharacter(text);
    if (code) return { reason: 'unescaped-special', detail: `control character ${code}` };
  }
  return null;
}

/** LaTeX's line ends: a carriage return, alone or before a line feed, ends a line as a line feed does. */
const lineFeeds = (text: string) => text.replace(/\r\n?/g, '\n');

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

/**
 * Where an accepted version's passages go in `doc`, the text My version shows now (the parsed
 * published paper, or a composed one), and what each takes its place with. Null when any of it is
 * not certain, with the reason through `by.onRefusal`: the version then reaches My version only
 * through its build. Never throws.
 */
export function planPassages(doc: FullText, version: ReaderVersion, by: PlanPassagesBy): PassageChange | null {
  const refuse = (refusal: PassageRefusal): null => {
    by.onRefusal?.(refusal);
    return null;
  };
  try {
    if (!CHANGE_ID.test(by.id)) return refuse({ reason: 'invalid-id' });
    // Before anything reads the texts: no control character, and every line end a line feed.
    const control = controlRefusal(version.kind === 'explanation'
      ? [version.title, version.markdown, version.insertion.oldText]
      : version.edits.flatMap(({ oldText, newText }) => [oldText, newText]));
    if (control) return refuse(control);
    version = version.kind === 'explanation'
      ? { ...version, insertion: { ...version.insertion, oldText: lineFeeds(version.insertion.oldText) } }
      : { ...version, edits: version.edits.map(item => ({ ...item, oldText: lineFeeds(item.oldText), newText: lineFeeds(item.newText) })) };
    const run = runOf(doc);
    const hidden = hiddenLetters(doc);
    const document = projectDocument(run.blocks);
    let change: PassageChange;
    if (version.kind === 'explanation') {
      const { oldText, side, level } = version.insertion;
      if (side !== 'before' && side !== 'after') return refuse({ reason: 'invalid-side' });
      if (!version.markdown.trim()) return refuse({ reason: 'empty-insertion' });
      const heading = { title: version.title, level, author: by.author };
      let latex: string;
      try {
        latex = versionBlock({ title: heading.title, markdown: version.markdown, author: heading.author, level: heading.level });
      } catch (error) {
        return refuse({ reason: 'latex-conversion-error', token: 'versionBlock', detail: error instanceof Error ? error.message.slice(0, 80) : 'unknown' });
      }
      // An explanation numbers nothing of the paper's: no numbered heading, formula, label, citation or footnote.
      const numbered = explanationNumbering(latex, by.macros);
      if (numbered) return refuse(numbered);
      // What the Reader shows is what the PDF prints of that LaTeX, with the paper's macros the record
      // stores, as for an edit: a name past what it keeps is unknown here, as it is when the paper opens.
      const kept = usedPreambleMacros([latex], by.macros);
      if (!kept) return refuse({ ...MACRO_LIMIT });
      const used = copied(kept);
      const converted = latexPassageToBlocks(latex, { macros: used, opaque: by.opaque, checkMath: by.checkMath });
      if (!converted.ok) return refuse({ reason: converted.reason, token: converted.token, ...(converted.detail !== undefined ? { detail: converted.detail } : {}) });
      const before = latexLetters(oldText);
      const anchor = locate(document, before);
      if (!anchor || run.blocks.slice(anchor.from, anchor.to + 1).some(block => block.t === 'pdf-only')) return refuse({ reason: 'not-located' });
      if (hidden.some(letters => letters.includes(before))) return refuse({ reason: 'hidden-duplicate' });
      // Next to the abstract, the LaTeX goes inside its environment: the PDF prints it in the abstract.
      if (anchor.from < run.abstract || ABSTRACT_ENVIRONMENT.test(oldText)) return refuse({ reason: 'anchor-in-abstract' });
      // The LaTeX goes in at the anchor's edge: inside a block, the Reader has no place for it. Past
      // the anchor's last letter (or before its first) the block has only what the anchor shows there.
      const edges = passageEdges(oldText, paperNames(by));
      const inside = side === 'after'
        ? anchor.tail > 0 || !heldToEdge(run.blocks[anchor.to], 'after', edges.after, true)
        : anchor.head > 0 || !heldToEdge(run.blocks[anchor.from], 'before', edges.before, true);
      if (inside) return refuse({ reason: 'anchor-inside-block' });
      const from = side === 'after' ? anchor.to + 1 : anchor.from;
      const was = insertionReading(run.blocks, from);
      if (!was) return refuse({ reason: 'empty-insertion' });
      change = {
        id: by.id,
        markdown: version.markdown,
        heading,
        ...(Object.keys(used).length ? { macros: used } : {}),
        operations: [{ from, to: from - 1, head: 0, tail: 0, citations: {}, labels: {}, was, shown: shownReading(converted.blocks, converted.notes) }],
      };
    } else {
      const sides: Sides = { run, document, notes: new Map(doc.notes.map(note => [note.id, note])), hidden };
      const operations: PassageOperation[] = [];
      // The macros the record stores: those the new texts of the edits not skipped use.
      const kept = usedPreambleMacros(version.edits.filter(({ oldText, newText }) => !sameLatexSource(oldText, newText)).map(({ newText }) => newText), by.macros);
      if (!kept) return refuse({ ...MACRO_LIMIT });
      const used = copied(kept);
      for (const { oldText, newText } of version.edits) {
        const operation = editOperation(sides, oldText, newText, by, used);
        if (operation === 'skip') continue;
        if (!('from' in operation)) return refuse(operation);
        operations.push(operation);
      }
      if (!operations.length) return refuse({ reason: 'no-visible-change' });
      operations.sort((a, b) => a.from - b.from);
      if (operations.some((operation, index) => index > 0 && operations[index - 1].to >= operation.from)) return refuse({ reason: 'overlapping-edits' });
      change = { id: by.id, ...(Object.keys(used).length ? { macros: used } : {}), operations };
    }
    if (!fitsRecord(change)) return refuse({ reason: 'record-limit' });
    // What is planned must compose over the document it was planned on.
    return finish(applyChange(run, doc.notes, change, linkTargets(doc))) ? change : refuse({ reason: 'round-trip' });
  } catch (error) {
    return refuse({ reason: 'internal-error', detail: error instanceof Error ? error.message.slice(0, 80) : 'unknown' });
  }
}

/** Saved placed counts text operations including the title. Merged units share one operation. */
export function passageCounts(change: PassageChange) {
  let placed = Number(Boolean(change.title));
  let pdfOnly = 0;
  for (const operation of change.operations) {
    if (operation.pdfOnly) pdfOnly += operation.pdfOnly.passages;
    else placed++;
  }
  return { placed, pdfOnly };
}

type WrappedList = {
  first: number;
  last: number;
  openIdx: number;
  openOffset: number;
  closeIdx: number;
  closeEnd: number;
};

type Anchor = { first: number; last: number; place: Located; operation?: PassageOperation; wrapped?: WrappedList; readingLetters?: string };

const LITERAL_SCAN_ENVS = new Set(['verbatim', 'verbatim*', 'Verbatim', 'lstlisting', 'minted', 'comment']);

/** Top-level balanced `itemize`/`enumerate` spans split across multiple units in one file. */
function findBalancedLists(units: EditorReaderVersionUnit[]): WrappedList[] {
  const lists: WrappedList[] = [];
  const stack: string[] = [];
  let openIdx = -1;
  let openOffset = -1;
  let openPath = '';
  let prevPath = '';
  let braceDepth = 0;
  const reset = () => {
    stack.length = 0;
    openIdx = -1;
    openOffset = -1;
    openPath = '';
  };
  for (let unitIdx = 0; unitIdx < units.length; unitIdx++) {
    const unit = units[unitIdx];
    if (unit.path !== prevPath) {
      reset();
      braceDepth = 0;
      prevPath = unit.path;
    }
    const text = unit.oldText;
    for (let i = 0; i < text.length;) {
      const ch = text[i];
      if (ch === '%') {
        const nl = text.indexOf('\n', i + 1);
        i = nl < 0 ? text.length : nl + 1;
        continue;
      }
      if (ch === '{') { braceDepth += 1; i += 1; continue; }
      if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); i += 1; continue; }
      if (ch === '\\') {
        const verbMatch = /^\\verb\*?(?![A-Za-z@])/.exec(text.slice(i, i + 10));
        if (verbMatch) {
          let open = i + verbMatch[0].length;
          while (open < text.length && (text[open] === ' ' || text[open] === '\t')) open += 1;
          const delim = text[open];
          const close = delim && delim !== '\n' ? text.indexOf(delim, open + 1) : -1;
          if (close >= 0 && !text.slice(open, close).includes('\n')) {
            i = close + 1;
            continue;
          }
          i = text.length;
          continue;
        }
        const urlMatch = /^\\(?:url|href|path)(?![A-Za-z@*])/.exec(text.slice(i, i + 10));
        if (urlMatch) {
          let open = i + urlMatch[0].length;
          while (open < text.length && (text[open] === ' ' || text[open] === '\t')) open += 1;
          if (text[open] === '{') {
            const close = findGroupEnd(text, open);
            if (close !== -1) {
              i = close;
              continue;
            }
          }
        }
        if (braceDepth === 0 && (text.startsWith('\\begin', i) || text.startsWith('\\end', i))) {
          const env = readEnvDirective(text, i);
          if (env && env.delta === 1 && LITERAL_SCAN_ENVS.has(env.name)) {
            const match = findMatchingEnd(text, env.name, env.end);
            i = match ? match.endAfter : text.length;
            continue;
          }
          if (env && LIST_ENVS.has(env.name)) {
            if (env.delta === 1) {
              if (!stack.length) {
                openIdx = unitIdx;
                openOffset = i;
                openPath = unit.path;
              }
              stack.push(env.name);
            } else if (stack.length && stack.pop() === env.name) {
              if (!stack.length && unit.path === openPath) {
                const openOk = units[openIdx].kind === 'frozen' || openOffset === 0;
                const closeOk = unit.kind === 'frozen' || env.end === text.length;
                const first = units[openIdx].kind === 'frozen' ? openIdx + 1 : openIdx;
                const last = unit.kind === 'frozen' ? unitIdx - 1 : unitIdx;
                if (openIdx < unitIdx && openOk && closeOk && first <= last) {
                  lists.push({ first, last, openIdx, openOffset, closeIdx: unitIdx, closeEnd: env.end });
                }
                reset();
              }
            } else {
              reset();
            }
            i = env.end;
            continue;
          }
        }
        i += 2;
        continue;
      }
      i += 1;
    }
  }
  return lists;
}

function formulaKey(tex: string) {
  const tokens = /\\[A-Za-z]+|\\.|[^\s]/gs;
  let key = '';
  let pendingText = false;
  let pendingScript = false;
  for (let match = tokens.exec(tex); match; match = tokens.exec(tex)) {
    const value = match[0];
    if (pendingText && value === '{') {
      const end = findGroupEnd(tex, match.index);
      if (end < 0) return tex;
      key += tex.slice(match.index, end);
      tokens.lastIndex = end;
      pendingText = false;
      pendingScript = false;
      continue;
    }
    const script = pendingScript;
    pendingScript = false;
    if (value === '_' || value === '^') {
      key += value;
      pendingScript = true;
      continue;
    }
    if (script && /^[A-Za-z0-9]$/.test(value)) {
      key += `{${value}}`;
      continue;
    }
    if (script && /^\\[A-Za-z]+$/.test(value)) {
      let next = tokens.lastIndex;
      while (next < tex.length && /\s/.test(tex[next])) next++;
      if (tex[next] !== '{' && tex[next] !== '[') {
        key += `{${value}}`;
        continue;
      }
    }
    key += value;
    if (/^\\(?:text\w*|\w*box|(?:short)?intertext)$/.test(value)) pendingText = true;
    if (!/^\\[A-Za-z]/.test(value)) continue;
    const spaces = /^\s*/.exec(tex.slice(tokens.lastIndex))?.[0] ?? '';
    let next = tokens.lastIndex + spaces.length;
    if (spaces && /[A-Za-z]/.test(tex[next] ?? '')) key += ' ';
    // A control word can set text after several dimensions or optional arguments.
    while (tex[next] === '{' || tex[next] === '[') {
      if (tex[next] === '{') pendingText = false;
      const end = findGroupEnd(tex, next);
      if (end < 0) return tex;
      key += tex.slice(next, end);
      tokens.lastIndex = end;
      next = end;
      while (next < tex.length && /\s/.test(tex[next])) next++;
    }
  }
  return key;
}

function candidateFormulas({ from, to, head, tail }: Located, blocks: Block[]) {
  const formulas: string[] = [];
  for (let at = from; at <= to; at++) {
    const block = blocks[at];
    if (block.t === 'figure' || block.t === 'table' || block.t === 'pdf-only') return null;
    const letters = blockLetters(block);
    const printed = block.t === 'equation' ? [block] : inlineFormulas(blockInlines(block));
    const marks = letters.split(FORMULA).length - 1;
    if (marks !== printed.length) return null;
    const start = at === from && head ? letters.slice(0, head).split(FORMULA).length - 1 : 0;
    const end = at === to && tail ? marks - (letters.slice(-tail).split(FORMULA).length - 1) : marks;
    for (const formula of printed.slice(start, end)) {
      if (!formula.tex?.trim()) return null;
      formulas.push(formulaKey(formula.tex));
    }
  }
  return JSON.stringify(formulas);
}

type Evidence = { letters: string; expanded?: boolean; blockKind?: Block['t']; ambiguous?: boolean; certain?: Located; runs?: string[]; proveAbsent?: boolean; pattern?: string[] };

function sourceFormulas(source: string, by: PlanPassagesBy): string | null {
  const formulas: string[] = [];
  const displays = sourceDisplays(source).filter(item => item.kind === 'equation');
  const headings = [...headingCommands(source)].map(command => ({ level: 1, label: command.endsWith('*') ? undefined : '1' }));
  let nextDisplay = 0;
  let missing = false;
  const old = latexPassageToBlocks(source, { macros: by.macros, opaque: by.opaque, headings, publishedFormula(tex, display) {
    const raw = display ? displays[nextDisplay++]?.formula : tex.replace(/^(?:\$|\\\(|\\ensuremath\{)/, '');
    if (raw) formulas.push(formulaKey(raw));
    else missing = true;
    return undefined;
  } });
  if (!old.ok || old.notes.length || missing) return null;
  return JSON.stringify(formulas);
}

/** Equal annotations leave the original neighbour rules intact. Otherwise only the old TeX can choose. */
function* formulaEvidence(source: string, letters: string, sides: Sides, by: PlanPassagesBy) {
  const sequences = new Map<string, Located | null>();
  let missing = false;
  for (const candidate of repeatedFormulaPlaces(sides.document, letters)) {
    yield;
    const sequence = candidateFormulas(candidate, sides.run.blocks);
    if (sequence === null) missing = true;
    else sequences.set(sequence, sequences.has(sequence) ? null : candidate);
  }
  if (missing) return { ambiguous: true };
  if (sequences.size < 2) return {};
  const formulas = sourceFormulas(source, by);
  if (!formulas) return { ambiguous: true };
  const certain = sequences.get(formulas);
  return certain ? { certain } : { ambiguous: true };
}

function* unitEvidence(units: EditorReaderVersionUnit[], sides: Sides, by: PlanPassagesBy) {
  const evidence = new Map<EditorReaderVersionUnit, Evidence>();
  for (const unit of units) {
    if (unit.kind !== 'prose') continue;
    yield;
    const source = unit.oldText;
    const reading = oldReading(source, by);
    if (!reading) {
      evidence.set(unit, { letters: '', runs: literalRuns(source, by.macros) });
      continue;
    }
    if (unit.newText !== undefined && !reading.expanded && lossyProse(source)) {
      evidence.set(unit, { ...reading, pattern: literalRuns(source).filter(Boolean) });
      continue;
    }
    const match = yield* formulaEvidence(source, reading.letters, sides, by);
    evidence.set(unit, { ...reading, ...match });
  }
  return evidence;
}

function containsPlace(outer: Located, inner: Located) {
  return (outer.from < inner.from || (outer.from === inner.from && outer.head <= inner.head))
    && (outer.to > inner.to || (outer.to === inner.to && outer.tail <= inner.tail));
}

/** A window may replace individual plans, but never part of another window. */
function* unitAnchors(units: EditorReaderVersionUnit[], sides: Sides, by: PlanPassagesBy, evidence: Map<EditorReaderVersionUnit, Evidence>) {
  const anchors = new Map<number, Anchor>();
  const oldPlace = (unit: EditorReaderVersionUnit) => {
    const item = evidence.get(unit);
    if (!item || item.runs || item.pattern || item.ambiguous) return null;
    const letters = item.letters;
    const place = item.certain ?? locate(sides.document, letters, { exact: item.expanded });
    if (!place || sides.hidden.some(text => text.includes(letters))
      || sides.run.blocks.slice(place.from, place.to + 1).some(block => block.t === 'pdf-only')) return null;
    return place;
  };
  const prose = units.flatMap((unit, index) => unit.kind === 'prose' ? [index] : []);
  const blocks = sides.run.blocks;
  const wrappedLists = findBalancedLists(units);
  const listText = (w: WrappedList, edited: boolean) => {
    let out = '';
    for (let idx = w.openIdx; idx <= w.closeIdx; idx++) {
      const unit = units[idx];
      const text = edited ? (unit.newText ?? unit.oldText) : unit.oldText;
      const start = idx === w.openIdx && unit.kind === 'frozen' ? w.openOffset : 0;
      const end = idx === w.closeIdx && unit.kind === 'frozen' ? w.closeEnd : text.length;
      out += text.slice(start, end);
    }
    return out;
  };
  const tryWindow = (first: number, last: number, located?: Located, bounded = false) => {
    const window = units.slice(first, last + 1);
    if (window.some((unit, offset) => {
      const known = anchors.get(first + offset);
      const item = evidence.get(unit);
      return item?.runs || item?.pattern || (!bounded && item?.ambiguous) || unit.path !== units[first].path
        || (known && (known.first < first || known.last > last));
    })) return false;
    const before = window.map(unit => unit.oldText).join('');
    const after = window.map(unit => unit.newText ?? unit.oldText).join('');
    const used = usedPreambleMacros([after], by.macros);
    if (!used || controlRefusal([before, after])) return false;
    const certain = first === last ? evidence.get(units[first])?.certain : undefined;
    const reading = first === last ? evidence.get(units[first]) : oldReading(before, by);
    if (!reading) return false;
    const operation = editOperation(sides, before, after, by, used, certain ?? located, reading, bounded);
    if (operation === 'skip' || !('from' in operation)) return false;
    for (const unit of window) {
      const place = evidence.get(unit)?.certain;
      if (place && !containsPlace(operation, place)) return false;
    }
    const anchor = { first, last, place: operation, operation };
    for (let index = first; index <= last; index++) anchors.set(index, anchor);
    return true;
  };
  function* tryWrappedList(w: WrappedList, located?: Located, bounded = false) {
    const inner = units.slice(w.first, w.last + 1);
    if (inner.some((_unit, offset) => {
      const known = anchors.get(w.first + offset);
      return Boolean(known && (known.first < w.first || known.last > w.last));
    })) return false;
    const before = listText(w, false);
    const reading = oldReading(before, by);
    if (!reading || (!reading.expanded && lossyProse(before))) return false;
    const hasChange = inner.some(unit => unit.newText !== undefined);
    if (!hasChange) {
      let place = located ?? null;
      if (!place) {
        const match = yield* formulaEvidence(before, reading.letters, sides, by);
        if (match.ambiguous) return false;
        place = match.certain ?? locate(sides.document, reading.letters, { exact: reading.expanded });
        if (!place || sides.hidden.some(text => text.includes(reading.letters))) return false;
      }
      if (place.from !== place.to || blocks[place.from].t !== 'list' || place.head || place.tail) return false;
      const anchor: Anchor = { first: w.first, last: w.last, place, wrapped: w, readingLetters: reading.letters };
      for (let index = w.first; index <= w.last; index++) anchors.set(index, anchor);
      return true;
    }
    const after = listText(w, true);
    const used = usedPreambleMacros([after], by.macros);
    if (!used || controlRefusal([before, after])) return false;
    let target = located;
    if (!target) {
      const match = yield* formulaEvidence(before, reading.letters, sides, by);
      if (match.ambiguous) return false;
      target = match.certain;
    }
    const operation = editOperation(sides, before, after, by, used, target, reading, bounded);
    if (operation === 'skip' || !('from' in operation)) return false;
    if (operation.from !== operation.to || blocks[operation.from].t !== 'list' || operation.head || operation.tail) return false;
    for (const unit of inner) {
      const place = evidence.get(unit)?.certain;
      if (place && !containsPlace(operation, place)) return false;
    }
    const anchor: Anchor = { first: w.first, last: w.last, place: operation, operation, wrapped: w, readingLetters: reading.letters };
    for (let index = w.first; index <= w.last; index++) anchors.set(index, anchor);
    return true;
  }
  for (const index of prose) {
    yield;
    const unit = units[index];
    if (unit.newText !== undefined) tryWindow(index, index);
    else {
      const place = oldPlace(unit);
      if (place) anchors.set(index, { first: index, last: index, place });
    }
  }
  // Place balanced top-level lists whose `\begin`/`\end` delimiters were frozen separately from their items.
  for (const w of wrappedLists) {
    yield;
    yield* tryWrappedList(w);
  }
  // A display and the inline formula beside it share one locator mark.
  // Leave the display outside only when the old text holds the inline
  // formula and the unchanged source on that side holds the display.
  for (const index of prose) {
    yield;
    const unit = units[index];
    if (unit.newText === undefined || anchors.has(index)) continue;
    const letters = evidence.get(unit)?.letters;
    if (!letters) continue;
    const place = locate(sides.document, letters, { exact: true });
    if (!place) continue;
    const frozenDisplay = (step: number) => {
      const neighbour = units[index + step];
      return neighbour?.kind === 'frozen' && neighbour.path === unit.path
        && edgeDisplayFormulas(neighbour.oldText).before > 0 && latexLetters(neighbour.oldText) === FORMULA;
    };
    const { from, to } = place;
    if (blocks[from].t !== 'equation' && blocks[to].t !== 'equation') continue;
    const edges = passageEdges(unit.oldText, paperNames(by));
    if (blocks[from].t === 'equation' && edges.before.formulas && frozenDisplay(-1)) {
      while (place.from < to && blocks[place.from].t === 'equation') place.from++;
    }
    if (blocks[to].t === 'equation' && edges.after.formulas && frozenDisplay(1)) {
      while (place.to > place.from && blocks[place.to].t === 'equation') place.to--;
    }
    if (place.from !== from || place.to !== to) tryWindow(index, index, place);
  }
  for (const [at, index] of prose.entries()) {
    yield;
    if (units[index].newText === undefined || anchors.has(index)) continue;
    const previous = prose[at - 1];
    const next = prose[at + 1];
    if (previous !== undefined && tryWindow(previous, index)) continue;
    yield;
    if (next !== undefined && tryWindow(index, next)) continue;
    yield;
    if (previous !== undefined && next !== undefined) tryWindow(previous, next);
  }

  // A wider match must span exactly the two known places and the text
  // between them. A similar paragraph elsewhere cannot replace either one.
  const join = (left: Anchor, right: Anchor) => {
    if (left.wrapped || right.wrapped) return;
    const window = units.slice(left.first, right.last + 1);
    const letters = oldReading(window.map(unit => unit.oldText).join(''), by)?.letters;
    if (!letters) return;
    const match = locate(sides.document, letters, { exact: true });
    if (match && match.from === left.place.from && match.to === right.place.to
      && match.head === left.place.head && match.tail === right.place.tail) tryWindow(left.first, right.last, match);
  };
  // A short phrase can be stranded between two already joined windows.
  for (const [at, index] of prose.entries()) {
    yield;
    if (units[index].newText === undefined || anchors.has(index)) continue;
    const left = anchors.get(prose[at - 1]);
    const right = anchors.get(prose[at + 1]);
    if (left && right && left.place.to < right.place.from) join(left, right);
  }

  // Two cuts in one paragraph cannot be replayed independently. Recheck the
  // entire source between them, including any intervening frozen segments.
  let previous: Anchor | undefined;
  for (const index of prose) {
    yield;
    const anchor = anchors.get(index);
    if (!anchor) {
      previous = undefined;
      continue;
    }
    if (anchor.first !== index) continue;
    if (previous?.operation && anchor.operation && previous.place.to === anchor.place.from) {
      join(previous, anchor);
    }
    previous = anchors.get(index);
  }

  // An inversion puts the earlier source's place inside the doubtful stretch too.
  const ordered: Anchor[] = [];
  let through = -1;
  for (let index = 0; index < units.length; index++) {
    yield;
    const anchor = anchors.get(index);
    if (anchor && anchor.first !== index) continue;
    const place = anchor?.place ?? (units[index].newText !== undefined && units[index].kind === 'prose'
      ? oldPlace(units[index]) : null);
    if (!place) continue;
    if (place.from <= through) {
      while (ordered.length && ordered[ordered.length - 1].place.to >= place.from) ordered.pop();
    } else if (anchor) ordered.push(anchor);
    through = Math.max(through, place.to);
  }
  // Short headings, equation-bridging phrases, repeated passages and short lists need not be
  // globally unique. When two order-verified, whole-block anchors leave only non-float blocks
  // separated by quiet/display-only frozen text in a strict 1-to-1 bijection with the gap units,
  // place each matching item at its exact block.
  const defined = new Set([...Object.keys(by.macros ?? {}), ...(by.opaque ?? [])]);
  type Pos = { idx: number; off: number };
  // Validate each frozen unit slice independently so a comment at EOF without `\n` cannot
  // swallow the next file's first line, nor can a display delimiter cross unit boundaries.
  const frozenSeparatorEquations = (a: Pos, b: Pos): number | null => {
    if (a.idx > b.idx || (a.idx === b.idx && a.off > b.off)) return null;
    let equations = 0;
    for (let idx = a.idx; idx <= b.idx; idx++) {
      const start = idx === a.idx ? a.off : 0;
      const end = idx === b.idx ? b.off : units[idx].oldText.length;
      if (start === end) continue;
      if (units[idx].kind !== 'frozen') return null;
      const count = separatorEquations(units[idx].oldText.slice(start, end), defined);
      if (count === null) return null;
      equations += count;
    }
    return equations;
  };
  const bounded: Anchor[] = [];
  for (const right of ordered) {
    yield;
    const left = bounded.at(-1);
    bounded.push(right);
    if (!left || left.place.tail || right.place.head) continue;
    const gapStart = left.place.to + 1;
    const gapEnd = right.place.from;
    if (gapStart >= gapEnd || left.last + 1 >= right.first) continue;
    const blockEqCounts = [0];
    const contentBlocks: number[] = [];
    let cleanBlocks = true;
    for (let b = gapStart; b < gapEnd; b++) {
      const block = blocks[b];
      if (block.t === 'equation') blockEqCounts[blockEqCounts.length - 1] += 1;
      else if (block.t === 'p' || block.t === 'heading' || block.t === 'list') {
        contentBlocks.push(b);
        blockEqCounts.push(0);
      } else {
        cleanBlocks = false;
        break;
      }
    }
    if (!cleanBlocks || !contentBlocks.length) continue;
    type GapItem = { first: number; last: number; startPos: Pos; endPos: Pos; wrapped?: WrappedList };
    const gapWrapped = wrappedLists.filter(w => w.first > left.last && w.last < right.first);
    const coveredByWrapped = new Set<number>();
    for (const w of gapWrapped) {
      for (let i = w.first; i <= w.last; i++) coveredByWrapped.add(i);
    }
    const items: GapItem[] = [];
    for (const w of gapWrapped) {
      items.push({
        first: w.first,
        last: w.last,
        startPos: { idx: w.openIdx, off: w.openOffset },
        endPos: { idx: w.closeIdx, off: w.closeEnd },
        wrapped: w,
      });
    }
    for (let idx = left.last + 1; idx < right.first; idx++) {
      if (units[idx].kind === 'prose' && !coveredByWrapped.has(idx)) {
        items.push({
          first: idx,
          last: idx,
          startPos: { idx, off: 0 },
          endPos: { idx, off: units[idx].oldText.length },
        });
      }
    }
    items.sort((a, b) => a.first - b.first);
    if (items.length !== contentBlocks.length) continue;
    const startPos: Pos = left.wrapped ? { idx: left.wrapped.closeIdx, off: left.wrapped.closeEnd } : { idx: left.last + 1, off: 0 };
    const endPos: Pos = right.wrapped ? { idx: right.wrapped.openIdx, off: right.wrapped.openOffset } : { idx: right.first, off: 0 };
    let matched = true;
    for (let r = 0; r <= items.length; r++) {
      const from = r === 0 ? startPos : items[r - 1].endPos;
      const to = r === items.length ? endPos : items[r].startPos;
      if (frozenSeparatorEquations(from, to) !== blockEqCounts[r]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      const blockIdx = contentBlocks[j];
      const block = blocks[blockIdx];
      const oldText = item.wrapped ? listText(item.wrapped, false) : units[item.first].oldText;
      const reading: Evidence | null | undefined = item.wrapped ? oldReading(oldText, by) : evidence.get(units[item.first]);
      if (!reading || reading.runs || reading.pattern || !hasWords(reading.letters)) {
        matched = false;
        break;
      }
      if (item.wrapped) {
        if (block.t !== 'list' || (!reading.expanded && lossyProse(oldText))) {
          matched = false;
          break;
        }
      } else {
        if (sourceDisplays(oldText).length) {
          matched = false;
          break;
        }
        const headings = [...headingCommands(oldText)];
        const hasBlockHeading = headings.some(cmd => !/^(?:sub)?paragraph\*?$/.test(cmd));
        if (hasBlockHeading ? block.t !== 'heading' : block.t !== 'p') {
          matched = false;
          break;
        }
        const certain = evidence.get(units[item.first])?.certain;
        if (certain && (certain.from !== blockIdx || certain.to !== blockIdx || certain.head || certain.tail)) {
          matched = false;
          break;
        }
      }
      if (reading.ambiguous || (item.wrapped && reading.letters.includes(FORMULA))) {
        const expected = sourceFormulas(oldText, by);
        const actual = candidateFormulas({ from: blockIdx, to: blockIdx, head: 0, tail: 0 }, blocks);
        if (!expected || expected !== actual) {
          matched = false;
          break;
        }
      }
      if (blockLetters(block).replace(/\uE000+/g, FORMULA) !== reading.letters) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    const inserted: Anchor[] = [];
    for (let j = 0; j < items.length; j++) {
      const item = items[j];
      const blockIdx = contentBlocks[j];
      const place: Located = { from: blockIdx, to: blockIdx, head: 0, tail: 0 };
      if (item.wrapped) {
        if (yield* tryWrappedList(item.wrapped, place, true)) {
          const anchor = anchors.get(item.first);
          if (anchor) inserted.push(anchor);
        }
      } else if (units[item.first].newText !== undefined) {
        if (tryWindow(item.first, item.first, place, true)) {
          const anchor = anchors.get(item.first);
          if (anchor) inserted.push(anchor);
        }
      } else {
        const anchor: Anchor = { first: item.first, last: item.first, place };
        anchors.set(item.first, anchor);
        inserted.push(anchor);
      }
    }
    if (inserted.length) bounded.splice(-1, 0, ...inserted);
  }
  return bounded;
}

/** A partial paragraph cannot bound a gap. Removing a bound can expose another partial one. */
function boundGaps(anchors: Anchor[], changed: number[], units: EditorReaderVersionUnit[], blocks: Block[], by: PlanPassagesBy) {
  const names = paperNames(by);
  const boundary = ({ place, first, last }: Anchor, side: 'before' | 'after') => {
    const before = side === 'before';
    if (before ? place.head : place.tail) return false;
    const block = blocks[before ? place.from : place.to];
    // Letter counts alone miss punctuation and note marks left beside the passage.
    if (!cuttable(block)) return true;
    const source = units.slice(first, last + 1).map(unit => unit.oldText).join('');
    return heldToEdge(block, side, passageEdges(source, names)[side], true);
  };
  const bounds: Anchor[] = [];
  for (const anchor of [...anchors, undefined]) {
    const before = anchor?.first ?? changed.length - 1;
    while (true) {
      const previous = bounds.at(-1);
      if (changed[before] === changed[(previous?.last ?? -1) + 1]) {
        if (anchor) bounds.push(anchor);
        break;
      }
      if (previous && !boundary(previous, 'after')) {
        bounds.pop();
        continue;
      }
      if (anchor && boundary(anchor, 'before')) bounds.push(anchor);
      break;
    }
  }
  return bounds;
}

/** A duplicate annotation, caption or label cannot identify a display on its own. */
function displayLocator(blocks: Block[]) {
  const places = new Map<string, number | null>();
  for (const [index, block] of blocks.entries()) {
    if (block.t !== 'equation' && block.t !== 'figure' && block.t !== 'table') continue;
    const add = (field: string, value?: string) => {
      if (!value) return;
      const key = block.t + field + value;
      places.set(key, places.has(key) && places.get(key) !== index ? null : index);
    };
    add('label', block.id);
    add('label', block.label);
    if (block.t === 'equation') add('content', block.tex?.trim());
    else add('content', blockLetters({ t: 'p', children: block.caption }));
  }
  return ({ kind, label, formula, caption }: ReturnType<typeof sourceDisplays>[number]) => {
    const named = label ? places.get(kind + 'label' + label) : undefined;
    const content = formula ?? caption;
    const printed = content ? places.get(kind + 'content' + content) : undefined;
    if (named != null && printed != null && named !== printed) return null;
    return named ?? printed ?? null;
  };
}

/** Remove bounds crossed by a moved passage before deciding which blocks a gap hides. */
function* accountForGaps(anchors: Anchor[], units: EditorReaderVersionUnit[], sides: Sides, evidence: Map<EditorReaderVersionUnit, Evidence>) {
  const { run: { blocks }, document, hidden } = sides;
  const displayPlace = displayLocator(blocks);
  // A candidate inside a separate replacement or another changed gap is
  // already covered. Count only the part actually replaced at a cut.
  const covered = new Map<number, Located>();
  const cover = (place: Located) => {
    for (let at = place.from; at <= place.to; at++) covered.set(at, place);
  };
  let nextUnit = 0;
  let nextBlock = 0;
  for (const bound of [...anchors, undefined]) {
    if (units.slice(nextUnit, bound?.first ?? units.length).some(unit => unit.newText !== undefined)) {
      cover({ from: nextBlock, to: (bound?.place.from ?? blocks.length) - 1, head: 0, tail: 0 });
    }
    if (!bound) break;
    if (bound.operation) cover(bound.operation);
    nextUnit = bound.last + 1;
    nextBlock = bound.place.to + 1;
  }
  const crossed = new Set<Anchor>();
  const changedDisplays = new Set<number>();
  let first = 0;
  let start = 0;
  for (const anchor of [...anchors, undefined]) {
    const end = anchor?.place.from ?? blocks.length;
    const gap = units.slice(first, anchor?.first ?? units.length);
    const stretch = blocks.slice(start, end);
    const inGap = stretch.some(block => block.t === 'p' || block.t === 'heading' || block.t === 'list' || block.t === 'pdf-only');
    let gapLetters: string | undefined;
    const widen = (from: number, to: number) => {
      if (from >= start && to < end) return;
      for (const bound of anchors) {
        if (bound.place.to >= Math.min(from, end) && bound.place.from <= Math.max(to, start - 1)) crossed.add(bound);
      }
    };
    for (const unit of gap) {
      if (unit.newText === undefined) continue;
      yield;
      const displays = sourceDisplays(unit.oldText);
      for (const display of displays) {
        const index = displayPlace(display);
        if (index === null) return null;
        changedDisplays.add(index);
        widen(index, index);
      }
      const item = evidence.get(unit);
      if (!item) return null;
      if (item.runs) continue;
      if (item.pattern?.length) {
        // A dropped command may print any words between the literal runs.
        const pattern = item.pattern;
        for (const [index, block] of blocks.entries()) {
          const range = covered.get(index);
          if (range && containsPlace(range, { from: index, to: index, head: 0, tail: 0 })) continue;
          yield;
          const text = blockLetters(block);
          let offset = 0;
          if (pattern.every(run => {
            const found = text.indexOf(run, offset);
            offset = found + run.length;
            return found >= 0;
          })) return null;
        }
        if (inGap) continue;
      }
      const { letters, certain, ambiguous } = item;
      if (displays.length && !hasWords(letters)) continue;
      if (ambiguous) {
        let uncovered = false;
        for (const candidate of repeatedFormulaPlaces(document, letters)) {
          yield;
          // Adjacent display marks can fuse with an inline formula. The
          // source displays themselves were accounted for above.
          for (let at = candidate.from; at <= candidate.to; at++) {
            const block = blocks[at];
            if (block.t !== 'p' && block.t !== 'heading' && block.t !== 'list') continue;
            const range = covered.get(at);
            const head = at === candidate.from ? candidate.head : 0;
            const tail = at === candidate.to ? candidate.tail : 0;
            if (range && containsPlace(range, { from: at, to: at, head, tail })) continue;
            uncovered = true;
            widen(at, at);
          }
        }
        if (!inGap && !uncovered) return null;
        continue;
      }
      if (start === end && !item.expanded && !knownProse(unit.oldText)) continue;
      const place = certain ?? hidingPlace(document, letters);
      if (typeof place !== 'string') {
        widen(place.from, place.to);
      } else if (place === 'repeated') {
        gapLetters ??= stretch.map(blockLetters).join('').replace(/\uE000+/g, FORMULA);
        if (!gapLetters.includes(letters)) return null;
      } else {
        if (hasWords(letters) && hidden.some(text => text.includes(letters))) return null;
        if (!inGap && (place === 'unknown' || hasUnsupportedOldConstruct(unit.oldText))) return null;
      }
    }
    if (!anchor) break;
    first = anchor.last + 1;
    start = anchor.place.to + 1;
  }
  return {
    anchors: anchors.filter(anchor => !crossed.has(anchor)),
    unchangedDisplay(display: ReturnType<typeof sourceDisplays>[number]) {
      const index = displayPlace(display);
      return index !== null && !changedDisplays.has(index) ? index : null;
    },
  };
}

/** A gap can contain several islands of prose separated by unchanged displays. */
function hiddenRanges(blocks: Block[], start: number, end: number, gap: EditorReaderVersionUnit[], count: number, unchangedDisplay: ReturnType<typeof displayLocator>) {
  const kept = new Set<number>();
  for (const unit of gap) {
    if (unit.newText !== undefined) continue;
    for (const display of sourceDisplays(unit.oldText)) {
      const index = unchangedDisplay(display);
      if (index !== null) kept.add(index);
    }
  }
  const ranges: { from: number; to: number }[] = [];
  for (let index = start; index < end; index++) {
    if (kept.has(index)) continue;
    const last = ranges.at(-1);
    if (last && last.to + 1 === index) last.to = index;
    else ranges.push({ from: index, to: index });
  }
  // A single changed passage cannot be counted by two positive markers.
  return ranges.length > count ? [{ from: ranges[0].from, to: ranges[ranges.length - 1].to }] : ranges;
}

function headingNumber(text: string, label?: string) {
  const number = /^(?:(?:\p{L}+\.?\s+|§\s*))?([\p{L}\d.()-]+)$/u.exec(text)?.[1];
  if (!number || !/[\p{L}\d]/u.test(number)) return false;
  for (const [group] of number.matchAll(/\p{L}+/gu)) {
    if (!/^\p{L}$/u.test(group) && !/^[ivxlcdm]+$/i.test(group)) return false;
  }
  return !label || number.toLowerCase() === label.trim().split(/\s+/).at(-1)?.toLowerCase();
}

function itemReadings(blocks: Block[]) {
  // everyBlock already visits the paragraphs of structured items.
  return everyBlock(blocks).flatMap(block => {
    if (block.t !== 'list') return blockLetters(block);
    return block.items.flatMap((children, index) => block.itemBlocks?.[index] ? [] : [blockLetters({ t: 'p', children })]);
  });
}

/** Readings of short survivors, including whole multi-item lists matched by wrapped-list placement. */
function shortReadings(blocks: Block[]) {
  const wholeLists = everyBlock(blocks).flatMap(block => (block.t === 'list'
    && (block.items.length > 1 || (block.itemBlocks?.[0]?.length ?? 0) > 1) ? [blockLetters(block)] : []));
  return [...itemReadings(blocks), ...wholeLists];
}

function renderedBlocks(source: string, by: PlanPassagesBy) {
  // The converter requires a label for numbered headings. Neither its value nor the level contributes letters.
  const headings = [...headingCommands(source)].map(command => ({ level: 1, label: command.endsWith('*') ? undefined : '1' }));
  const result = latexPassageToBlocks(source, { macros: by.macros, opaque: by.opaque, headings });
  return result.ok ? shortReadings(result.blocks) : [];
}

// The scanner freezes the delimiters separately from the items and their labels.
function* unchangedPassages(units: EditorReaderVersionUnit[]) {
  const stack: string[] = [];
  let parts: string[] = [];
  let intact = true;
  for (const unit of units) {
    const source = stripComments(unit.oldText);
    let inList = stack.length > 0;
    let start = 0;
    if (inList && unit.newText !== undefined) intact = false;
    let depth = 0;
    for (const token of source.matchAll(/\\[A-Za-z@]+|\\.|[{}]/gs)) {
      if (token[0] === '{') depth++;
      if (token[0] === '}') depth--;
      if (depth || (token[0] !== '\\begin' && token[0] !== '\\end')) continue;
      const env = readEnvDirective(source, token.index);
      if (!env || !LIST_ENVS.has(env.name)) continue;
      if (env.delta === 1) {
        if (!stack.length) {
          start = token.index;
          intact = unit.newText === undefined;
          inList = true;
        }
        stack.push(env.name);
      } else if (stack.length) {
        if (stack.pop() !== env.name) intact = false;
        if (!stack.length) {
          if (intact) yield parts.join('') + source.slice(start, env.end);
          parts = [];
        }
      }
    }
    if (stack.length && intact) parts.push(source.slice(start));
    if (!inList && unit.newText === undefined) yield unit.oldText;
  }
}

type CopyCount = { supplied: number; printed: number; missingOwner: boolean };

// A run of adjacent formulas gives one possible letter boundary, however many
// marks it contains. The marks inside the two boundaries must still match exactly.
function* copyEdges(letters: string, step: 1 | -1) {
  const edges = [];
  let outside = '';
  let marks = 0;
  for (let at = step === 1 ? 0 : letters.length - 1; at >= 0 && at < letters.length; at += step) {
    yield;
    if (letters[at] === FORMULA) {
      marks++;
      continue;
    }
    edges.push({ at, marks, outside });
    outside += letters[at];
    if (enoughLetters(outside)) break;
    marks = 0;
  }
  return edges;
}

function copyIndex(placed: Map<EditorReaderVersionUnit, string>) {
  const counts = new Map<string, CopyCount>();
  const cores = new Map<string, { before: number; after: number; count: CopyCount }[]>();
  let shortest = Infinity;
  for (const key of placed.values()) {
    if (counts.has(key) || !enoughLetters(key)) continue;
    const count = { supplied: 0, printed: 0, missingOwner: false };
    counts.set(key, count);
    let start = 0;
    let end = key.length;
    while (key[start] === FORMULA) start++;
    while (key[end - 1] === FORMULA) end--;
    const core = key.slice(start, end);
    const variants = cores.get(core) ?? [];
    variants.push({ before: start, after: key.length - end, count });
    cores.set(core, variants);
    shortest = Math.min(shortest, core.length);
  }
  function* matches(letters: string) {
    const found = new Set<CopyCount>();
    if (letters.length < shortest) return found;
    const starts = yield* copyEdges(letters, 1);
    const ends = yield* copyEdges(letters, -1);
    for (const left of starts) {
      for (const right of ends) {
        if (right.at + 1 - left.at < shortest || enoughLetters(left.outside + right.outside)) break;
        const variants = cores.get(letters.slice(left.at, right.at + 1));
        if (!variants) continue;
        for (const { before, after, count } of variants) {
          if (left.marks >= before && right.marks >= after) found.add(count);
        }
      }
    }
    return found;
  }
  return { counts, matches };
}

// A file read by TeX can be discarded. Its edit cannot claim another file's visible copy.
function* excessSourceCopies(run: Run, units: EditorReaderVersionUnit[], placed: Map<EditorReaderVersionUnit, string>) {
  const { counts, matches } = copyIndex(placed);
  if (!counts.size) return false;
  let repeated = false;
  for (const unit of units) {
    if (unit.kind !== 'prose') continue;
    yield;
    const found = yield* matches(sourceLetters(unit.oldText));
    for (const count of found) count.supplied++;
    const key = placed.get(unit);
    const own = key && counts.get(key);
    // Each placement counts itself even when a macro changed its projected letters.
    if (own && !found.has(own)) own.missingOwner = true;
  }
  for (const count of counts.values()) {
    if (count.missingOwner) count.supplied++;
    if (count.supplied > 1) repeated = true;
  }
  if (!repeated) return false;
  for (const block of run.title ? [run.title, ...run.blocks] : run.blocks) {
    yield;
    const whole = yield* matches(blockLetters(block));
    if (block.t === 'list') {
      // A unit can span the list. Credit the whole only for keys no individual item already covers.
      for (const item of itemReadings([block])) {
        yield;
        for (const count of yield* matches(item)) {
          count.printed++;
          whole.delete(count);
        }
      }
    }
    for (const count of whole) count.printed++;
  }
  for (const { supplied, printed } of counts.values()) {
    if (printed && supplied > printed) return true;
  }
  return false;
}

/** The same include can print a passage more often than the scanner saw it. */
function* copiesAccountedFor(doc: FullText, replay: Composed & { kept: Block[] }, units: EditorReaderVersionUnit[], evidence: Map<EditorReaderVersionUnit, Evidence>, placedReadings: Map<EditorReaderVersionUnit, string>, by: PlanPassagesBy) {
  const visible: string[] = [];
  const links: string[] = [];
  const notes = new Map<string, Note>();
  const add = (children: Inline[]) => {
    visible.push(blockLetters({ t: 'p', children }));
    // A reference mark doesn't split the surrounding prose in the source projection.
    const { cites, crossReferences } = linksIn([children], notes);
    for (const link of [...cites, ...crossReferences]) links.push(lettersOf(plainText(link.children)));
  };
  if (replay.run.title) add(replay.run.title.children);
  for (const block of everyBlock(replay.run.blocks)) {
    yield;
    if (block.t === 'equation') visible.push(FORMULA);
    else if (block.t === 'list') block.items.forEach((items, index) => {
      if (!block.itemBlocks?.[index]) add(items);
    });
    else blockInlines(block).forEach(add);
  }
  for (const note of replay.notes) add(note.content);
  const shown = [visible.join('').replace(/\uE000+/g, FORMULA), ...links].join('\n');
  const withMetadata = [shown, ...metadataLetters(doc)].join('\n');
  const old = new Map<string, string>();
  const short = new Set<string>();
  for (const unit of units) {
    if (unit.newText === undefined) continue;
    yield;
    const item = evidence.get(unit);
    const reading = item ?? oldReading(unit.oldText, by);
    const letters = reading?.letters || placedReadings.get(unit) || '';
    if (letters && hasWords(letters)) {
      if (!enoughLetters(letters)) short.add(letters);
      else if (!old.has(letters) && shown.includes(letters)) old.set(letters, shown);
    }
    if (!item?.proveAbsent && !item?.runs) continue;
    const runs = argumentRuns(unit.oldText);
    if (item.proveAbsent) runs.push(...(item.runs ?? literalRuns(unit.oldText, by.macros)));
    const required = runs.filter(enoughLetters);
    if (item.proveAbsent && !required.length) return false;
    for (const run of required) if (withMetadata.includes(run)) old.set(run, withMetadata);
  }
  const survivors = new Map<string, number>();
  if (short.size) {
    for (const key of shortReadings(replay.kept)) {
      if (short.has(key)) survivors.set(key, (survivors.get(key) ?? 0) + 1);
    }
  }
  if (!old.size && !survivors.size) return true;
  const revised: string[] = [];
  for (const unit of units) {
    yield;
    if (old.size) revised.push(sourceLetters(unit.newText ?? unit.oldText));
  }
  if (survivors.size) for (const source of unchangedPassages(units)) {
    yield;
    if (!survivors.size) break;
    const letters = sourceLetters(source);
    if (![...survivors.keys()].some(key => letters.includes(key))
      && !textCommands(source).some(name => Object.hasOwn(by.macros ?? {}, name))) continue;
    for (const key of renderedBlocks(source, by)) {
      const count = survivors.get(key);
      if (count === 1) survivors.delete(key);
      else if (count) survivors.set(key, count - 1);
    }
  }
  if (survivors.size) return false;
  const supplied = revised.join('').replace(/\uE000+/g, FORMULA);
  for (const [letters, text] of old) {
    yield;
    let at = 0;
    for (let found = text.indexOf(letters); found >= 0; found = text.indexOf(letters, found + 1)) {
      const next = supplied.indexOf(letters, at);
      if (next < 0) return false;
      at = next + 1;
    }
  }
  return true;
}

/** Replay must remove every hidden block and preserve the other originals in order. */
function* safeReplay(doc: FullText, run: Run, change: PassageChange, hidden: Set<Block>, titles: Map<PassageOperation, string[]>) {
  const targets = linkTargets(doc);
  const titleKey = (text: string) => lettersOf(text).replace(/[^\p{L}\p{N}]/gu, '');
  for (const operation of change.operations) {
    const { from, to } = operation;
    for (const block of everyBlock(run.blocks.slice(from, to + 1))) {
      if (block.t !== 'heading' || !block.id) continue;
      for (const text of targets.labelled.get(block.id) ?? []) {
        if (!headingNumber(text, block.label)) return null;
        const link = titleKey(text);
        const names = [plainText(block.children), ...(titles.get(operation) ?? [])];
        if (names.map(titleKey).some(name => name && link.includes(name))) return null;
      }
    }
  }
  yield;
  const replay = yield* applyChange(run, doc.notes, change, targets);
  if (!replay || !replay.run.blocks.some(block =>
    (block.t === 'p' || block.t === 'heading' || block.t === 'list') && hasWords(blockLetters(block)))) return null;
  const markerCount = (blocks: Block[]) => blocks.reduce((sum, block) => sum + (block.t === 'pdf-only' ? block.passages : 0), 0);
  if (markerCount(replay.run.blocks) !== markerCount(run.blocks.filter(block => !hidden.has(block))) + passageCounts(change).pdfOnly) return null;
  const originals = new Set(run.blocks);
  const replaced = new Set(change.operations.flatMap(({ from, to }) => run.blocks.slice(from, to + 1)));
  const kept = run.blocks.filter(block => !replaced.has(block) && block.t !== 'pdf-only');
  let next = 0;
  for (const block of replay.run.blocks) {
    if (hidden.has(block)) return null;
    if (block.t === 'pdf-only' || !originals.has(block)) continue;
    if (replaced.has(block)) {
      if (blockLetters(block)) return null;
    } else if (kept[next++] !== block) return null;
  }
  return next === kept.length ? { ...replay, kept } : null;
}

/** A title has no place for blocks, notes or changes to the paper's numbering. */
function titleParagraph(latex: string, context: LatexPassageContext) {
  if (!isText(latex) || bytes(latex) > LIMITS.title || /\p{Cc}/u.test(latex) || numberingSkeleton(latex).length
    || macroNumbering([latex], context.macros, 'the title numbers the paper')) return null;
  const printed = latexPassageToBlocks(latex, context);
  if (!printed.ok || printed.notes.length || printed.blocks.length !== 1) return null;
  const block = printed.blocks[0];
  return block.t === 'p' && blockLetters(block) ? block : null;
}

/** The scanner can leave the command and its closing brace in the two frozen neighbours. */
function plannedTitle(doc: FullText, units: EditorReaderVersionUnit[], by: PlanPassagesBy) {
  const letters = doc.title ? blockLetters(doc.title) : '';
  const argument = (source: string) => {
    const command = source.trim();
    const prefix = /^\\title\s*\{/.exec(command)?.[0];
    if (!prefix || command.includes('%') || findGroupEnd(command, prefix.length - 1) !== command.length) return null;
    return command.slice(prefix.length, -1);
  };
  const indices = new Set<number>();
  let title: PassageChange['title'];
  let declarations = 0;
  let revised = 0;
  const count = (text: string) => text.includes('\\title') ? textCommands(text).filter(name => name === 'title').length : 0;
  for (const unit of units) {
    const old = count(unit.oldText);
    declarations += old;
    revised += unit.newText === undefined ? old : count(unit.newText);
  }
  let changedTitles = 0;
  for (const [index, unit] of units.entries()) {
    if (unit.newText === undefined) continue;
    const left = units[index - 1];
    const right = units[index + 1];
    const wrapped = left?.kind === 'frozen' && right?.kind === 'frozen' && left.path === unit.path && right.path === unit.path
      && /\\title\s*(?:\[[^\]]*\])?\s*\{\s*$/.test(left.oldText) && right.oldText.trimStart().startsWith('}');
    const read = (text: string) => argument(wrapped ? '\\title{' + text + '}' : text);
    const old = read(unit.oldText);
    if (!wrapped && old === null && argument(unit.oldText.replace(/^(\s*\\title)\[[^\]]*\]/, '$1')) === null) continue;
    indices.add(index);
    changedTitles++;
    if (declarations !== 1 || revised !== 1) continue;
    const prefix = units.slice(0, index).filter(part => part.path === unit.path).map(part => part.oldText).join('');
    const opener = wrapped ? /\\title\s*\{\s*$/.exec(prefix) : null;
    if ((wrapped && !opener) || !topLevelTitle(prefix.slice(0, opener?.index))) continue;
    const latex = read(unit.newText)?.replace(/[ \n\t]+/g, ' ').trim();
    if (old === null || !latex) continue;
    if (!hasWords(letters) || by.opaque?.includes('title') || Object.hasOwn(by.macros ?? {}, 'title')) continue;
    const context = { macros: by.macros, opaque: by.opaque };
    const previous = titleParagraph(old.replace(/[ \n\t]+/g, ' ').trim(), context);
    if (!previous || blockLetters(previous) !== letters) continue;
    const printed = titleParagraph(latex, { ...context, checkMath: by.checkMath });
    if (printed) title = { latex, was: readingOf(letters), shown: readingOf(blockLetters(printed)) };
  }
  return { indices, title, unplacedTitles: changedTitles - Number(Boolean(title)) };
}

function preambleField(units: EditorReaderVersionUnit[], index: number) {
  const unit = units[index];
  const left = units[index - 1];
  if (left?.kind !== 'frozen' || left.path !== unit.path) return null;
  return /\\([A-Za-z]+)\s*(?:\[[^\]]*\])?\s*\{\s*$/.exec(stripComments(left.oldText))?.[1];
}

function* planRange(units: EditorReaderVersionUnit[], sides: Sides, by: PlanPassagesBy, whole?: Sides) {
  const { run } = sides;
  const evidence = yield* unitEvidence(units, sides, by);
  let omitted = 0;
  if (whole) {
    const abstracts = [];
    for (const [index, unit] of units.entries()) {
      if (unit.newText === undefined) continue;
      const item = evidence.get(unit);
      if (!item) return null;
      const field = preambleField(units, index);
      if (field === 'abstract' && run.abstract) {
        abstracts.push(unit);
        continue;
      }
      if (field && field !== 'abstract') {
        item.proveAbsent = true;
        omitted++;
        continue;
      }
      if (!field || item.runs || (!item.expanded && !knownProse(unit.oldText))
        || hidingPlace(whole.document, item.letters) !== 'absent'
        || whole.hidden.some(text => text.includes(item.letters))) return null;
      omitted++;
    }
    if (abstracts.length > 1) return null;
    units = abstracts;
  }
  const changed = [0];
  for (const unit of units) changed.push(changed[changed.length - 1] + Number(unit.newText !== undefined));
  const bounded = boundGaps(yield* unitAnchors(units, sides, by, evidence), changed, units, run.blocks, by);
  const accounted = yield* accountForGaps(bounded, units, sides, evidence);
  if (!accounted) return null;
  const anchors = boundGaps(accounted.anchors, changed, units, run.blocks, by);
  const operations: PassageOperation[] = [];
  const hidden = new Set<Block>();
  const titles = new Map<PassageOperation, string[]>();
  let placed = 0;
  const placedReadings = new Map<EditorReaderVersionUnit, string>();
  let absent = omitted;
  let first = 0;
  let start = 0;
  for (const anchor of [...anchors, undefined]) {
    const end = anchor?.first ?? units.length;
    const count = changed[end] - changed[first];
    if (count) {
      const gap = units.slice(first, end);
      const limit = anchor?.place.from ?? run.blocks.length;
      const ranges = hiddenRanges(run.blocks, start, limit, gap, count, accounted.unchangedDisplay);
      if (!ranges.length && whole) return null;
      for (const unit of gap) {
        if (unit.newText === undefined) continue;
        const item = evidence.get(unit);
        if (!item) return null;
        if (!ranges.length) {
          if (item.runs || (!item.expanded && !knownProse(unit.oldText))) item.proveAbsent = true;
          continue;
        }
        if (!item.runs) continue;
        yield;
        if (!confinedToGap(sides.document, sides.hidden, item.runs, start, limit)
          || (whole && outsideGap(whole.document, whole.hidden, item.runs, start, limit))) return null;
      }
      if (!ranges.length) absent += count;
      for (const [index, { from, to }] of ranges.entries()) {
        const blocks = run.blocks.slice(from, to + 1);
        blocks.forEach(block => hidden.add(block));
        // Each separate marker needs a positive count, even when one unit spans several displays.
        const passages = index === 0 ? count - ranges.length + 1 : 1;
        operations.push({ from, to, head: 0, tail: 0, pdfOnly: { passages }, citations: {}, labels: {},
          was: readingOf(blocks.map(blockLetters).join('')), shown: readingOf('') });
        if (blocks.some(block => block.t === 'heading')) titles.set(operations[operations.length - 1], gap.flatMap(unit => headingNames(unit.oldText)));
      }
    }
    if (!anchor) break;
    first = anchor.last + 1;
    start = anchor.place.to + 1;
    if (anchor.operation) {
      operations.push(anchor.operation);
      if (run.blocks.slice(anchor.place.from, anchor.place.to + 1).some(block => block.t === 'heading')) {
        titles.set(anchor.operation, units.slice(anchor.first, first).flatMap(unit => headingNames(unit.oldText)));
      }
      for (const unit of units.slice(anchor.first, first)) {
        const item = evidence.get(unit);
        if (unit.newText !== undefined && item) placedReadings.set(unit, item.letters || anchor.readingLetters || '');
      }
      placed += changed[first] - changed[anchor.first];
    }
  }
  return { operations, hidden, placed, absent, titles, evidence, placedReadings };
}

function hasNameReference(text: string) {
  for (const [command] of text.matchAll(/\\(?:[A-Za-z]+|[^])/g)) {
    if (/nameref|titleref/i.test(command)) return true;
  }
  return false;
}

export function paperHasNameReferences(units: EditorReaderVersionUnit[], by: PlanPassagesBy) {
  return by.nameReferences === true || Object.values(by.macros ?? {}).some(macro => hasNameReference(macro.body))
    || units.some(unit => hasNameReference(unit.oldText) || (unit.newText !== undefined && hasNameReference(unit.newText)));
}

/** Plan in source order. The counts here are of changed scanner units, before neighbouring passages merge. */
function* unitPlan(doc: FullText, source: EditorReaderVersionUnit[], by: PlanPassagesBy) {
  try {
    source = rewriteUnitLayout(source, by);
    if (paperHasNameReferences(source, by)) return null;
    const normalized = source.map(unit => ({ ...unit, oldText: lineFeeds(unit.oldText), newText: unit.newText === undefined ? undefined : lineFeeds(unit.newText) }));
    if (normalized.some(unit => unit.newText !== undefined && unit.kind !== 'prose')) return null;
    const match = plannedTitle(doc, normalized, by);
    for (const [index, { oldText, newText }] of normalized.entries()) {
      if (newText === undefined) continue;
      yield;
      const refusal = numberingDifference(oldText, newText, unitNumberingSkeleton) ?? macroNumbering([oldText, newText], by.macros, 'the edit uses a macro that numbers');
      if (refusal) {
        by.onRefusal?.(refusal);
        return null;
      }
      if (textCommands(oldText).some(name => ['bibitem', 'bibliography', 'printbibliography', 'author', 'affiliation', 'affil', 'address', 'institute', 'email', 'altaffiliation'].includes(name))) return null;
      const before = separateNotes(oldText, match.indices.has(index));
      const after = separateNotes(newText, match.indices.has(index));
      if (!before || !after || before.length !== after.length || before.some((note, i) => note !== after[i])) return null;
    }
    const units = normalized.filter((_, index) => !match.indices.has(index));
    const run = runOf(doc);
    const sides: Sides = { run, document: yield* projectBlocks(run.blocks), notes: new Map(doc.notes.map(note => [note.id, note])), hidden: hiddenLetters(doc) };
    const start = units.findIndex(unit => unit.kind === 'frozen' && unit.oldText.includes('document')
      && /\\begin\s*\{document\}/.test(stripComments(unit.oldText)));
    const preamble = start > 0 ? units.slice(0, start) : [];
    const body = start > 0 ? units.slice(start) : units;
    const reserved = run.abstract > 0 && preamble.some((unit, index) => unit.kind === 'prose' && preambleField(preamble, index) === 'abstract');
    const bodySides = reserved ? {
      ...sides, run: { ...run, blocks: doc.body, names: run.names.slice(run.abstract), abstract: 0 }, document: yield* projectBlocks(doc.body),
    } : sides;
    const planned = yield* planRange(body, bodySides, by);
    if (!planned) return null;
    if (reserved) {
      for (const operation of planned.operations) {
        operation.from += run.abstract;
        operation.to += run.abstract;
      }
    }
    const { operations, hidden } = planned;
    let { placed, absent } = planned;
    if (preamble.some(unit => unit.newText !== undefined)) {
      const front = { ...sides, run: { ...run, blocks: doc.abstract }, document: yield* projectBlocks(doc.abstract) };
      const fields = yield* planRange(preamble, front, by, sides);
      if (!fields) return null;
      for (const [unit, item] of fields.evidence) planned.evidence.set(unit, item);
      for (const [unit, key] of fields.placedReadings) planned.placedReadings.set(unit, key);
      operations.unshift(...fields.operations);
      for (const block of fields.hidden) hidden.add(block);
      placed += fields.placed;
      absent += fields.absent;
    }
    yield;
    const sources = operations.map(operation => operation.latex ?? '');
    if (match.title) sources.push(match.title.latex);
    const used = usedPreambleMacros(sources, by.macros);
    if (!used || (!match.title && !operations.length)) return null;
    const change = { id: by.id, operations, ...(match.title ? { title: match.title } : {}), ...(Object.keys(used).length ? { macros: copied(used) } : {}) };
    yield;
    const replay = yield* safeReplay(doc, run, change, hidden, planned.titles);
    if (!replay || !(yield* copiesAccountedFor(doc, replay, normalized, planned.evidence, planned.placedReadings, by))) return null;
    const { pdfOnly } = passageCounts(change);
    if (match.title && run.title) {
      placed++;
      for (const index of match.indices) planned.placedReadings.set(normalized[index], blockLetters(run.title));
    }
    if (yield* excessSourceCopies(run, normalized, planned.placedReadings)) return null;
    return { change, placed, pdfOnly, absent, unplacedTitles: match.unplacedTitles };
  } catch {
    return null;
  }
}


/** Give the webview time to paint and deliver cancellation during both placement and replay. */
async function schedule<T>(steps: Generator<void, T>, signal: AbortSignal) {
  let start = performance.now();
  while (!signal.aborted) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - start >= 24) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      start = performance.now();
    }
  }
  return null;
}

type UnitPlan = { change: PassageChange; placed: number; pdfOnly: number; absent: number; unplacedTitles: number } | null;

export function planPassageUnits(doc: FullText, source: EditorReaderVersionUnit[], by: PlanPassagesBy): UnitPlan;
export function planPassageUnits(doc: FullText, source: EditorReaderVersionUnit[], by: PlanPassagesBy, signal: AbortSignal): Promise<UnitPlan>;
export function planPassageUnits(doc: FullText, source: EditorReaderVersionUnit[], by: PlanPassagesBy, signal?: AbortSignal) {
  const steps = unitPlan(doc, source, by);
  return signal ? schedule(steps, signal) : finish(steps);
}
