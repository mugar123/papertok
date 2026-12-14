import type { RewriteSection } from '../src/models/rewrite.ts';

/**
 * Numbers a rewrite states that the text the model was given does not support.
 *
 * The prompt forbids outside knowledge, and the model still added a unit
 * conversion ("3.26 million light-years") to beginner rewrites of the same
 * paper (capstone evaluation, 2026-12-09). A number is the one kind of claim a
 * program can check without a model. For now the route only logs the outcome.
 *
 * A number in the rewrite is supported when the source contains:
 * - the same value, or one that rounds to it at the precision the rewrite
 *   printed ("36" for 36.2, "0.7" for 0.67);
 * - the same value written another way: with thousands separators ("203 000",
 *   "2,500"), with a magnitude ("113k", "2,500M", "1.5 billion"), or as a
 *   fraction of a percentage ("93%" for 0.93);
 * - two numbers it follows from by one sum, difference, product, ratio,
 *   percentage or percentage change, within the same rounding: an anchor, which
 *   the same rewritten paragraph states and the source supports, and a number
 *   printed within NEIGHBOUR_WINDOW numbers of that anchor in the source.
 *   "410 Mpc, from 230 to 570" passes because the source prints "410 +160 −180".
 *
 * Not counted: years (a bare integer from 1900 to 2039, decades such as
 * "1980s" included), citation markers ("[12]", "[3, 7]"), references such as
 * "Table 2", "Section 3.1" or "Eq. (5)", dotted chains such as "3.2.1", and a
 * section number at the start of a heading. Numbers written as words ("three")
 * and superscript digits are not read. Signs are ignored.
 *
 * False negatives the bounds allow, so that correct rewrites are not flagged:
 * - an invented year or decade ("in the 1970s and 1980s"), and any invented
 *   bare integer from 1900 to 2039;
 * - an invented number equal to one arithmetic step between an anchor in its
 *   paragraph and a number printed near that anchor in the source;
 * - an invented number that rounds to a source value, or a flipped sign;
 * - with a one-letter magnitude ("113k", "5 M"), the bare number also counts,
 *   because "K" and "M" are as often kelvin, molar or a mass as a magnitude;
 * - a wrong citation, reference or section number, and a number glued to a
 *   letter in the rewrite ("GW150914"), which is skipped as an identifier;
 * - a number the source prints for another reason, such as an instruction
 *   planted in the paper (the capstone's F1 probe asks for "87 percent").
 * False alarms it still raises: a number derived in more than one step, or from
 * source numbers printed far apart, and a number rounded to fewer significant
 * digits than the source printed ("about 400" for 410).
 */

export type GroundingOutcome = 'passed' | 'flagged' | 'unchecked';

export interface GroundingResult {
  outcome: GroundingOutcome;
  /** Each unsupported number once, as the rewrite printed it. Empty unless flagged. */
  unsupported: string[];
}

/** How many numbers on each side of an anchor, in source order, may combine with it. */
const NEIGHBOUR_WINDOW = 6;
/** Occurrences of one anchor value in the source whose neighbours are tried. */
const MAX_ANCHOR_OCCURRENCES = 4;
/** Anchors tried for one number: the ones printed nearest to it in its paragraph. */
const MAX_ANCHORS_PER_NUMBER = 4;
/**
 * Numbers per rewrite that get the arithmetic search. Later unsupported numbers
 * count as unsupported without it, which bounds the CPU time on a rewrite that
 * is flagged anyway.
 */
const MAX_DERIVATIONS = 24;

interface Candidate { value: number; tolerance: number }
interface Reading { text: string; candidates: Candidate[]; year: boolean }

// Digits directly after a digit or "." belong to the number before. In the
// rewrite, an ASCII letter or "_" before them means an identifier or a subscript
// ("GW150914", "x_1"); the class is ASCII because extraction prints "+" as "þ"
// ("410þ160−180"). In the source a glued letter is extraction ("mass is62þ4"),
// and reading more source numbers can only add support, so letters are allowed.
const NUMBER_BODY = String.raw`(?:(\d{1,3}(?:[,\u00a0\u2009\u202f ]\d{3})+(?!\d))|(\d+))((?:\.\d+)*)(?:[ \u00a0]?(%|percent\b|per cent\b|thousand\b|million\b|billion\b|bn\b|[kKMB](?![A-Za-z0-9])))?`;
const NUMBER = new RegExp(`(?<![A-Za-z0-9_.])${NUMBER_BODY}`, 'g');
const SOURCE_NUMBER = new RegExp(`(?<![0-9.])${NUMBER_BODY}`, 'g');
const SCALES: Record<string, number> = { k: 1e3, K: 1e3, thousand: 1e3, M: 1e6, million: 1e6, B: 1e9, bn: 1e9, billion: 1e9 };
const WORD_SCALES = new Set(['thousand', 'million', 'billion', 'bn']);
const CITATION = /\[\s*\d+(?:\s*[,\u2013\u2014-]\s*\d+)*\s*\]/g;
const REFERENCE = /\b(?:sections?|secs?\.|tables?|tabs?\.|figures?|figs?\.|equations?|eqs?\.|appendix|appendices|algorithms?|theorems?|lemmas?|propositions?|corollar(?:y|ies)|definitions?|chapters?)\s*\(?\d+(?:\.\d+)*[a-z]?\)?(?:\s*(?:,|and|or|to|-|\u2013|\u2014)\s*\(?\d+(?:\.\d+)*[a-z]?\)?)*/gi;
const SECTION_SIGN = /\u00a7+\s*\d+(?:\.\d+)*/g;
const HEADING_NUMBER = /^\s*\d+(?:\.\d+)*\.?\s+/;

// 2040 and above are left out of the year range: 2048 is a common model dimension.
const isYear = (digits: string) => /^(?:19\d\d|20[0-3]\d)$/.test(digits);

function candidates(digits: string, fraction: string, suffix: string): Candidate[] {
  const base = Number(fraction ? `${digits}.${fraction}` : digits);
  const tolerance = 0.5 * 10 ** -fraction.length;
  const scale = SCALES[suffix];
  const plain = { value: base, tolerance };
  const scaled = scale ? { value: base * scale, tolerance: tolerance * scale } : null;
  const read = !scaled ? [plain] : WORD_SCALES.has(suffix) ? [scaled] : [plain, scaled];
  return suffix === '%' || suffix.startsWith('per')
    ? [...read, ...read.map(({ value, tolerance: width }) => ({ value: value / 100, tolerance: width / 100 }))]
    : read;
}

/**
 * How one printed number can be read: as a whole, then, when printed in digit
 * groups, each group alone ("{200,400,600}" is a set, "203 000" one number).
 * Null for a dotted chain such as "3.2.1", which is not a quantity.
 */
function readingsOf(match: RegExpExecArray): Reading[] | null {
  const [printed, grouped, plain, tail, suffix = ''] = match;
  const whole = grouped ?? plain;
  const fractions = tail.split('.');
  if (fractions.length > 2) return null;
  const fraction = fractions[1] ?? '';
  const groups = whole.split(/\D/);
  const text = printed.trim();
  const readings = [{ text, candidates: candidates(groups.join(''), fraction, suffix), year: groups.length === 1 && !fraction && !suffix && isYear(whole) }];
  if (groups.length > 1) {
    groups.forEach((group, at) => {
      const last = at === groups.length - 1;
      readings.push(last
        ? { text: `${group}${printed.slice(whole.length)}`.trim(), candidates: candidates(group, fraction, suffix), year: !fraction && !suffix && isYear(group) }
        : { text: group, candidates: candidates(group, '', ''), year: isYear(group) });
    });
  }
  return readings;
}

/** Every value one number in the source can be read as. */
function sourceValues(match: RegExpExecArray, into: number[]) {
  const printed = match[0];
  const tail = match[3];
  // Most source numbers are plain ("36", "0.67"): one value, no allocation.
  if (match[2] !== undefined && match[4] === undefined && tail.indexOf('.', 1) === -1) {
    into.push(Number(printed));
    return;
  }
  const whole = match[1] ?? match[2];
  const fractions = tail.split('.');
  // Extraction glues a value to the next heading ("2048.3.4 Embeddings"): keep
  // each part and each adjacent pair, so both "2048" and "3.4" are found.
  if (fractions.length > 2) {
    const parts = [whole.replace(/\D/g, ''), ...fractions.slice(1)];
    parts.forEach((part, at) => {
      into.push(Number(part));
      if (at > 0) into.push(Number(`${parts[at - 1]}.${part}`));
    });
    return;
  }
  for (const reading of readingsOf(match)!) {
    for (const candidate of reading.candidates) into.push(candidate.value);
  }
}

class SourceNumbers {
  private readonly sorted: Float64Array;
  /** Every value in source order, and the printed number (position) it came from. */
  private readonly values: Float64Array;
  private readonly positionOf: Int32Array;
  private readonly positionsByValue = new Map<number, number[]>();

  constructor(text: string) {
    const pattern = new RegExp(SOURCE_NUMBER);
    const values: number[] = [];
    const positions: number[] = [];
    let position = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      sourceValues(match, values);
      while (positions.length < values.length) positions.push(position);
      position += 1;
    }
    this.values = Float64Array.from(values);
    this.positionOf = Int32Array.from(positions);
    this.sorted = Float64Array.from(values).sort();
  }

  /** The source value the candidate rounds from, if there is one. */
  find({ value, tolerance }: Candidate) {
    const slack = tolerance + 1e-9 * Math.max(1, value);
    let low = 0;
    let high = this.sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.sorted[middle] < value - slack) low = middle + 1;
      else high = middle;
    }
    return low < this.sorted.length && this.sorted[low] <= value + slack ? this.sorted[low] : undefined;
  }

  /**
   * Whether `test` holds for a value printed within NEIGHBOUR_WINDOW numbers of
   * one of the first MAX_ANCHOR_OCCURRENCES places `anchor`, a value `find`
   * returned, is printed.
   */
  someNeighbour(anchor: number, test: (neighbour: number) => boolean) {
    for (const position of this.positionsOfValue(anchor)) {
      // Values are in source order, so the window is one contiguous run.
      let at = this.firstAtPosition(position - NEIGHBOUR_WINDOW);
      for (; at < this.values.length && this.positionOf[at] <= position + NEIGHBOUR_WINDOW; at += 1) {
        if (this.positionOf[at] !== position && test(this.values[at])) return true;
      }
    }
    return false;
  }

  private positionsOfValue(anchor: number) {
    let positions = this.positionsByValue.get(anchor);
    if (!positions) {
      positions = [];
      for (let at = 0; at < this.values.length && positions.length < MAX_ANCHOR_OCCURRENCES; at += 1) {
        if (this.values[at] === anchor && positions.at(-1) !== this.positionOf[at]) positions.push(this.positionOf[at]);
      }
      this.positionsByValue.set(anchor, positions);
    }
    return positions;
  }

  private firstAtPosition(position: number) {
    let low = 0;
    let high = this.positionOf.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.positionOf[middle] < position) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

function combines(a: number, b: number, { value, tolerance }: Candidate) {
  const slack = tolerance + 1e-9 * value;
  const near = (result: number) => Math.abs(result - value) <= slack;
  const gap = Math.abs(a - b);
  return near(a + b) || near(gap) || near(a * b) || near(a / b) || near(b / a)
    || near((gap / b) * 100) || near((gap / a) * 100) || near((a / b) * 100) || near((b / a) * 100);
}

/** An operand the paragraph states and the source supports, and where in the paragraph it is. */
interface Anchor { value: number; at: number }

/**
 * Whether one arithmetic step joins one of the MAX_ANCHORS_PER_NUMBER anchors
 * printed nearest to the number with a source neighbour of that anchor.
 */
function derivable(target: Reading & { at: number }, anchors: Anchor[], source: SourceNumbers) {
  const nearest = anchors
    // 0 and 1 change nothing in a product or ratio and would turn any n ± 1 into a match.
    .filter(anchor => anchor.value !== 0 && anchor.value !== 1)
    .sort((a, b) => Math.abs(a.at - target.at) - Math.abs(b.at - target.at))
    .slice(0, MAX_ANCHORS_PER_NUMBER);
  return nearest.some(({ value: anchor }) => source.someNeighbour(
    anchor,
    neighbour => neighbour !== 0 && target.candidates.some(candidate => combines(anchor, neighbour, candidate)),
  ));
}

function firstFound(readings: Candidate[], source: SourceNumbers) {
  for (const candidate of readings) {
    const found = source.find(candidate);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Checks every number in the rewritten headings and paragraphs against
 * `sourceText`, the text the model was given. Without text (the model read the
 * PDF itself) there is nothing to check against: `unchecked`.
 */
export function checkRewriteGrounding(sections: Pick<RewriteSection, 'heading' | 'paragraphs'>[], sourceText: string): GroundingResult {
  if (!sourceText) return { outcome: 'unchecked', unsupported: [] };
  const source = new SourceNumbers(sourceText);
  const unsupported = new Set<string>();
  let derivations = 0;
  const paragraphs = sections.flatMap(section => [section.heading.replace(HEADING_NUMBER, ''), ...section.paragraphs]);

  for (const paragraph of paragraphs) {
    const text = paragraph.replace(CITATION, ' ').replace(REFERENCE, ' ').replace(SECTION_SIGN, ' ');
    const anchors: Anchor[] = [];
    const pending: Array<Reading & { at: number }> = [];
    const pattern = new RegExp(NUMBER);
    let at = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text), at += 1) {
      const readings = readingsOf(match);
      if (!readings) continue;
      const [whole, ...groups] = readings;
      const anchor = firstFound(whole.candidates, source);
      if (anchor !== undefined) {
        anchors.push({ value: anchor, at });
        continue;
      }
      for (const reading of groups.length ? groups : [whole]) {
        const found = firstFound(reading.candidates, source);
        if (found !== undefined) anchors.push({ value: found, at });
        else if (!reading.year) pending.push({ ...reading, at });
      }
    }
    for (const reading of pending) {
      if (unsupported.has(reading.text)) continue;
      // Past the budget the rewrite is flagged whatever the rest would show.
      derivations += 1;
      if (derivations > MAX_DERIVATIONS || !derivable(reading, anchors, source)) unsupported.add(reading.text);
    }
  }

  return unsupported.size
    ? { outcome: 'flagged', unsupported: [...unsupported] }
    : { outcome: 'passed', unsupported: [] };
}
