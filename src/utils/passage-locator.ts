import { FORMULA, lettersOf } from '../components/pdf/agent-passage.ts';
import type { Block, Inline } from './full-text.ts';

// Where an agent's passage (its LaTeX read by latex-letters.ts) sits in a paper's published
// text: both sides are compared as letters, each formula one mark, and the answer is the run
// of whole blocks the passage covers. A wrong answer would put the agent's text in the wrong
// place, so a passage that is absent, found more than once, or not clearly in one place has
// none. The passage comes from an agent: every search here is near linear and bounded.

export type Projection = {
  /** The letters of every block, one after another; formulas side by side are one mark. */
  key: string;
  /** For each letter of `key`: the block it comes from. A fused formula mark belongs to the first block that contributes to it. */
  block: number[];
  /** For each letter of `key`: the last block that contributes to it. Differs from `block` only for a formula mark fused across blocks. */
  last: number[];
  /** For each letter of `key`: its position among the letters of block `block[i]`. */
  offset: number[];
  /** For each letter of `key`: the position among the letters of block `block[i]` of its last letter there. Differs from `offset` only for a formula mark fused from several formulas of that block. */
  end: number[];
  /** For each block: how many letters it has of its own, before any fusion, each formula one. */
  size: number[];
  /** For each block: whether its letters are formula marks and nothing else, as an equation's are. */
  formulaOnly: boolean[];
};

/**
 * Blocks `from` through `to`, and how many letters of the first and of the last stay outside the
 * passage (0 and 0: whole blocks). Both counts are of the block's own letters, before any fusion:
 * one per letter and one per formula.
 */
export type Located = { from: number; to: number; head: number; tail: number };

/** Fewer letters than this match too much of any paper to be a passage. */
const MIN_LETTERS = 12;
export const enoughLetters = (needle: string) => needle.replaceAll(FORMULA, '').length >= MIN_LETTERS;
/** When a passage is not found as it is, both its ends must be, this many letters each. */
const ANCHOR = 24;
/** How far inwards the anchors step when an end falls on a letter the two sides write differently. */
const INSETS = [0, 8, 24, 48, 96];
/** The share of six-letter runs a place must have in common with the passage. */
const MIN_LIKENESS = 0.8;
const GRAM = 6;
/** How much longer than the passage a place may be: a share of its length, and a fixed number of letters. */
const LENGTH_SLACK = 0.25;
const LENGTH_SLACK_LETTERS = 200;
/** How much more alike the best place must be than the next to be chosen. */
const MIN_LEAD = 0.1;
/** More places than this sharing both anchors means the passage's text repeats in the paper. */
const MAX_CANDIDATES = 16;

/** The text of inline content as a reader sees it, each formula a mark; citations, cross-references and note marks left out. */
function inlineText(inlines: Inline[]): string {
  let out = '';
  for (const item of inlines) {
    switch (item.t) {
      // A formula mark typed into the text is no formula.
      case 'text': out += item.text.replaceAll(FORMULA, ' '); break;
      case 'break': out += ' '; break;
      case 'math':
      case 'formula-image': out += FORMULA; break;
      case 'ref': break;
      case 'em':
      case 'strong':
      case 'sup':
      case 'sub':
      case 'code':
      case 'link':
      case 'highlight':
      case 'language': out += inlineText(item.children); break;
      default: return item satisfies never;
    }
  }
  return out;
}

/** The text of a block as a reader sees it; figures and tables stay where the document has them, so they give none. */
function blockText(block: Block): string {
  switch (block.t) {
    case 'heading':
    case 'p': return inlineText(block.children);
    case 'equation': return FORMULA;
    case 'list': return block.items.map((item, index) => {
      const blocks = block.itemBlocks?.[index];
      return blocks ? blocks.map(blockText).join(' ') : inlineText(item);
    }).join(' ');
    case 'pdf-only':
    case 'figure':
    case 'table': return '';
    default: return block satisfies never;
  }
}

/** The letters of a block, read as latex-letters.ts reads a passage. */
export const blockLetters = (block: Block) => blockText(block).split(FORMULA).map(lettersOf).join(FORMULA);

/**
 * One key from the letters of each block in order (letters and formula marks already), each
 * letter with the block it comes from. Formula marks side by side become one, also across
 * blocks, as a passage's formulas side by side do.
 */
export function* projectBlocks(blocks: Block[]): Generator<void, Projection> {
  const projection: Projection = { key: '', block: [], last: [], offset: [], end: [], size: [], formulaOnly: [] };
  const key: string[] = [];
  for (const [index, block] of blocks.entries()) {
    yield;
    const own = blockLetters(block);
    projection.size.push(own.length);
    projection.formulaOnly.push(own.length > 0 && own.replaceAll(FORMULA, '') === '');
    for (let at = 0; at < own.length; at += 1) {
      if (own[at] === FORMULA && key.at(-1) === FORMULA) {
        const mark = key.length - 1;
        projection.last[mark] = index;
        if (projection.block[mark] === index) projection.end[mark] = at;
        continue;
      }
      key.push(own[at]);
      projection.block.push(index);
      projection.last.push(index);
      projection.offset.push(at);
      projection.end.push(at);
    }
  }
  projection.key = key.join('');
  return projection;
}

/** A document's blocks as one key of letters. */
export function projectDocument(blocks: Block[]) {
  return finish(projectBlocks(blocks));
}

export function finish<T>(steps: Generator<void, T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Where `needle` starts in `key` between `from` and `to`, at most `max` + 1 places. */
function occurrences(key: string, needle: string, max: number, from = 0, to = key.length) {
  const found: number[] = [];
  for (let at = key.indexOf(needle, from); at >= 0 && at <= to && found.length <= max; at = key.indexOf(needle, at + 1)) found.push(at);
  return found;
}

/** Formula marks make different expressions look identical, even in a short unit inside a larger window. */
export function* repeatedFormulaPlaces(projection: Projection, letters: string) {
  if (!letters.includes(FORMULA) || !letters.replaceAll(FORMULA, '')) return;
  const { key } = projection;
  const first = key.indexOf(letters);
  if (first < 0 || key.indexOf(letters, first + 1) < 0) return;
  for (let at = first; at >= 0; at = key.indexOf(letters, at + 1)) {
    yield located(projection, at, at + letters.length - 1);
  }
}

export function outsideGap(document: Projection, hidden: string[], runs: string[], start: number, end: number) {
  return runs.some(run => {
    if (!enoughLetters(run)) return false;
    const first = document.key.indexOf(run);
    return (first >= 0 && (document.block[first] < start || document.last[document.key.lastIndexOf(run) + run.length - 1] >= end))
      || hidden.some(text => text.includes(run));
  });
}

export function confinedToGap(document: Projection, hidden: string[], runs: string[], start: number, end: number) {
  const required = runs.filter(enoughLetters);
  return required.length > 0 && required.every(run => document.key.includes(run))
    && !outsideGap(document, hidden, required, start, end);
}

/** Even a short exact match is evidence against absence, never enough to place a replacement. */
export function hidingPlace(projection: Projection, letters: string) {
  if (!letters.replaceAll(FORMULA, '')) return 'unknown';
  const matches = occurrences(projection.key, letters, 1);
  if (!matches.length) return enoughLetters(letters) ? 'absent' : 'unknown';
  if (matches.length > 1) return 'repeated';
  const at = matches[0];
  return { from: projection.block[at], to: projection.last[at + letters.length - 1] };
}

const grams = (letters: string) => {
  const set = new Set<string>();
  for (let at = 0; at + GRAM <= letters.length; at += 1) set.add(letters.slice(at, at + GRAM));
  return set;
};

/** The share of six-letter runs two texts have in common, measured against the one with more: 1 when they are the same letters. */
function likeness(needle: Set<string>, place: string) {
  const runs = grams(place);
  if (!needle.size || !runs.size) return 0;
  let shared = 0;
  for (const gram of runs) if (needle.has(gram)) shared += 1;
  return Math.min(shared / needle.size, shared / runs.size);
}

/** Whether a passage that starts at key position `at` leaves no letter of its first block outside (rule of `located`). */
const opensBlock = ({ block, last, offset }: Projection, at: number) => offset[at] === 0 || last[at] !== block[at];
/** Whether a passage that ends at key position `at` leaves no letter of its last block outside (rule of `located`). */
const closesBlock = ({ block, end, size }: Projection, at: number) => end[at] === size[block[at]] - 1;

/** `at` when it is a key position where `boundary` holds, else `null`. */
function boundaryAt(projection: Projection, at: number, boundary: (projection: Projection, at: number) => boolean) {
  return at >= 0 && at < projection.key.length && boundary(projection, at) ? at : null;
}

/** How many formula marks `letters` has. */
const marks = (letters: string) => letters.split(FORMULA).length - 1;

/**
 * The places in `key` where both ends of `needle`, stepped `inset` letters inwards, are found
 * close enough to be the passage. Stepped inwards, the letters outside the anchors were never
 * compared, so an edge holds only when the key has exactly `inset` letters outside the anchor on
 * that side, as the needle has, ending on a block boundary, with as many formula marks as the
 * needle's; a place whose edge does not is not certain. An edge moved to a boundary nearer or
 * farther would leave letters of the passage outside the place, or take letters it does not hold.
 * A boundary is where `located` leaves no letter of the block outside: a block's first letter or
 * a mark fused across blocks (the start of the blocks it reaches) for the start; a block's last
 * letter, a mark closing its block included, for the end.
 */
function candidates(projection: Projection, needle: string, inset: number) {
  const { key } = projection;
  const head = needle.slice(inset, inset + ANCHOR);
  const tail = needle.slice(needle.length - inset - ANCHOR, needle.length - inset);
  const slack = Math.round(needle.length * LENGTH_SLACK) + LENGTH_SLACK_LETTERS;
  const heads = occurrences(key, head, MAX_CANDIDATES);
  if (heads.length > MAX_CANDIDATES) return null;
  const places = new Map<string, { start: number; end: number; certain: boolean }>();
  for (const at of heads) {
    for (const tailAt of occurrences(key, tail, MAX_CANDIDATES, at + ANCHOR, at + needle.length + slack)) {
      const tailLast = tailAt + ANCHOR - 1;
      // The needle has exactly `inset` letters outside each anchor: the key must too, or the edge
      // would leave letters of the old text outside the place, or take published letters it does not hold.
      const snappedStart = inset ? boundaryAt(projection, at - inset, opensBlock) : at;
      const snappedEnd = inset ? boundaryAt(projection, tailLast + inset, closesBlock) : tailLast;
      const start = snappedStart !== null && marks(key.slice(snappedStart, at)) === marks(needle.slice(0, inset)) ? snappedStart : null;
      const end = snappedEnd !== null && marks(key.slice(tailLast + 1, snappedEnd + 1)) === marks(needle.slice(needle.length - inset)) ? snappedEnd : null;
      const place = start === null || end === null
        ? { start: Math.max(0, at - inset), end: Math.min(key.length - 1, tailLast + inset), certain: false }
        : { start, end, certain: true };
      places.set(`${place.start}:${place.end}`, place);
      if (places.size > MAX_CANDIDATES) return null;
    }
  }
  return [...places.values()];
}

/** Key positions `start` through `end` as whole blocks and the letters left outside the first and the last. */
function located(projection: Projection, start: number, end: number): Located {
  const { block, last, offset, size, formulaOnly } = projection;
  // A first mark fused across blocks that closes a block with letters before it: the passage starts with the next block.
  const closes = last[start] !== block[start] && offset[start] > 0;
  const from = closes ? block[start] + 1 : block[start];
  // A mark fused from several formulas of one block takes them all: the letters before the first stay outside.
  const head = closes ? 0 : offset[start];
  // A last mark fused across blocks takes the equations that follow, and stops before a block with other letters:
  // taking it would drop its opening formula into the passage.
  let to = block[end];
  for (let next = block[end] + 1; next <= last[end] && (size[next] === 0 || formulaOnly[next]); next += 1) {
    if (formulaOnly[next]) to = next;
  }
  // The letters after the mark's last formula in its block stay outside; an equation taken whole leaves none.
  const tail = to === block[end] ? size[to] - 1 - projection.end[end] : 0;
  return { from, to, head, tail };
}

/**
 * Where `needle`, a passage's letters, sits in a projected document: found once as it is, or
 * (unless `options.exact` is set) through both its ends with the letters between them alike.
 * `null` when it is not there, is there more than once, is not clearly in one place, has an
 * edge estimated through anchors stepped inwards that does not snap to a block boundary with
 * as many formulas as the passage has there, or has fewer than twelve letters.
 */
export function locate(projection: Projection, needle: string, options?: { exact?: boolean }): Located | null {
  const { key } = projection;
  if (!enoughLetters(needle)) return null;
  const exact = occurrences(key, needle, 1);
  if (exact.length === 1) return located(projection, exact[0], exact[0] + needle.length - 1);
  if (options?.exact || exact.length > 1 || needle.length <= ANCHOR * 2) return null;
  const needleGrams = grams(needle);
  for (const inset of INSETS) {
    if (needle.length < (ANCHOR + inset) * 2) break;
    const places = candidates(projection, needle, inset);
    if (!places) return null;
    const alike = places
      .map(place => ({ ...place, like: likeness(needleGrams, key.slice(place.start, place.end + 1)) }))
      .filter(place => place.like >= MIN_LIKENESS)
      .sort((a, b) => b.like - a.like);
    if (!alike.length) continue;
    if (alike.length > 1 && alike[0].like - alike[1].like <= MIN_LEAD) return null;
    return alike[0].certain ? located(projection, alike[0].start, alike[0].end) : null;
  }
  return null;
}
