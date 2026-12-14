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
 *   "2,500"), with a magnitude ("113k", "2,500M", "1.5 billion"), as a fraction
 *   of a percentage ("93%" for 0.93), or without the leading zero (".45", "0·05");
 * - two numbers it follows from by one sum, difference, product, ratio,
 *   percentage or percentage change, within the same rounding: an anchor, which
 *   the same rewritten paragraph states and the source supports, and a number
 *   printed within NEIGHBOUR_WINDOW numbers of that anchor in the source.
 *   "410 Mpc, from 230 to 570" passes because the source prints "410 +160 −180";
 * - its exponent, where the extraction flattened a power of ten ("× 1056" for
 *   "× 10^56"), which also splits a product such as "4 × 1024" into 10 and 24.
 *
 * Digit groups are members of a set only in braces or math parentheses, or
 * before more members written without a space ("{200,400,600,800,1000}",
 * "$(224,224)$"); in the source, brackets too, since the rewrite's integer
 * brackets read as citations. Anywhere else "12,000" is one number. LaTeX in the
 * rewrite is read as text: commands are dropped ("$\approx3.26$" is 3.26) and
 * their braces hold an argument, not a set ("\textbf{12,700}" is one number);
 * "\," and "{,}" between digit groups are thousands separators, "\%" is "%".
 * Not counted: years (a bare integer from 1900 to 2039, decades such as "1980s"
 * included), citation markers ("[12]", "[3, 7]"), references with a one- or
 * two-digit number such as "Table 2", "Section 3.1" or "Eq. (5)", dotted chains
 * such as "3.2.1", and a section number ("3.4 Embeddings") at the start of a
 * heading. Numbers written as words ("three") and superscript digits are not
 * read. Signs are ignored.
 *
 * False negatives the bounds allow, so that correct rewrites are not flagged:
 * - an invented year or decade ("in the 1970s and 1980s"), and any invented
 *   bare integer from 1900 to 2039;
 * - an invented number equal to one arithmetic step between an anchor in its
 *   paragraph and a number printed near that anchor in the source. On the
 *   GW150914 paper, of the 791 three-digit integers it does not print, 4% pass
 *   this way beside the one anchor 410, 28% inside the capstone rewrite's own
 *   paragraph (anchors 410, 36, 29, 62, 3 and 90) and 32% beside the small
 *   anchors 2, 3, 10 and 100;
 * - an invented number that rounds to a source value, or a flipped sign;
 * - with a one-letter magnitude ("113k", "5M"), the bare number also counts,
 *   because "K" and "M" are as often kelvin, molar or a mass as a magnitude;
 * - a wrong citation, reference or section number; a one- or two-digit number,
 *   decimals included, after a reference word ("the algorithm 12 times faster",
 *   "Figures 2 and 45 stars", "Tables 1 to 7.5"), or opening a heading before a
 *   capital letter ("2.5 Times Faster"); integers in
 *   brackets, which read as a citation even when they are an interval
 *   ("[230, 900]"); and a number glued to a letter in the rewrite ("GW150914"),
 *   skipped as an identifier;
 * - a number the source prints for another reason, such as an instruction
 *   planted in the paper (the capstone's F1 probe asks for "87 percent").
 * False alarms it still raises: a number derived in more than one step, from
 * source numbers when its paragraph states neither operand ("230–570 Mpc" without
 * the 410), from source numbers printed far apart, or near an occurrence of the anchor past the
 * NEIGHBOUR_BUDGET, a number rounded to fewer significant digits than the source
 * printed ("about 400" for 410), scientific notation the rewrite expands or
 * changes ("5000" for "5 × 10^3", "1e-3"), and decimals an extraction prints
 * spaced out ("6 . 9"). After MAX_SEARCHES arithmetic searches, the numbers left
 * count as unsupported without one.
 */

export type GroundingOutcome = 'passed' | 'flagged' | 'unchecked';

export interface GroundingResult {
  outcome: GroundingOutcome;
  /** Each unsupported number once, as the rewrite printed it. Empty unless flagged. */
  unsupported: string[];
}

/** How many numbers on each side of an anchor, in source order, may combine with it. */
const NEIGHBOUR_WINDOW = 6;
/** Anchors tried for one number: the ones printed nearest to it in its paragraph. */
const MAX_ANCHORS_PER_NUMBER = 4;
/** Source neighbours tried for one number across its anchors and their occurrences. */
const NEIGHBOUR_BUDGET = 2048;
/**
 * Arithmetic searches per rewrite, which bounds its CPU time. A number appearing
 * in several paragraphs is searched again in each until one supports it. No
 * capstone rewrite came near the limit.
 */
const MAX_SEARCHES = 64;

interface Candidate { value: number; tolerance: number }
interface Reading { text: string; candidates: Candidate[]; year: boolean }
interface Printed { printed: string; whole: string; fractions: string[]; suffix: string; groups: string[] }

// Digits directly after a digit, or after a decimal point that follows a digit,
// belong to the number before. In the rewrite, an ASCII letter or "_" before
// them means an identifier or a subscript ("GW150914", "x_1"); the class is ASCII
// because extraction prints "+" as "þ" ("410þ160−180"). In the source a glued
// letter is extraction ("mass is62þ4"), and reading more source numbers can only
// add support. A point with no digit before it is a leading decimal point: ".45"
// is 0.45 (see partsOf). A one-letter magnitude must touch the digits, or author
// lists ("Abbott,2 M. R.") would print millions. Magnitude words match in
// either case ("1.5 Billion"); the letters k, K, M and B only as written. A plain space groups digits only
// in the source, where extraction uses it for thin spaces ("203 000"); in the
// rewrite "3 100-layer networks" is two numbers.
const numberBody = (separators: string) => String.raw`(?:(\d{1,3}(?:[${separators}]\d{3})+(?!\d))|(\d+))((?:[.\u00b7]\d+)*)([ \u00a0]?(?:%|[Pp]ercent\b|[Pp]er cent\b|[Tt]housand\b|[Mm]illion\b|[Bb]illion\b|bn\b)|[kKMB](?![A-Za-z0-9]))?`;
const NUMBER = new RegExp(`(?<![A-Za-z0-9_]|[0-9][.\u00b7])${numberBody(',\u00a0\u2009\u202f')}`, 'g');
const SOURCE_NUMBER = new RegExp(`(?<![0-9]|[0-9][.\u00b7])${numberBody(',\u00a0\u2009\u202f ')}`, 'g');
const SCALES: Record<string, number> = { k: 1e3, K: 1e3, thousand: 1e3, M: 1e6, million: 1e6, B: 1e9, bn: 1e9, billion: 1e9 };
const WORD_SCALES = new Set(['thousand', 'million', 'billion', 'bn']);
const CITATION = /\[\s*\d+(?:\s*[,\u2013\u2014-]\s*\d+)*\s*\]/g;
// Figures, tables, sections and equations are numbered with one or two digits
// per level; a longer number or a percentage after the word is a claim ("the
// algorithm 777 times faster", "Tables 1 to 77.7% of cases").
const REFERENCE_NUMBER = String.raw`\(?\d{1,2}(?:\.\d{1,2})*[a-z]?\)?(?!\.?\d|\s?%)`;
// "Figures 2–3" and "Sections 3 and 4" are lists; "In Figure 2, 3.26 million
// stars" is a reference followed by a claim.
const REFERENCE = new RegExp(String.raw`\b(?:(?:section|sec\.|table|tab\.|figure|fig\.|equation|eq\.|appendix|algorithm|theorem|lemma|proposition|corollary|definition|chapter)\s*${REFERENCE_NUMBER}|(?:sections|secs\.|tables|tabs\.|figures|figs\.|equations|eqs\.|appendices|algorithms|theorems|lemmas|propositions|corollaries|definitions|chapters)\s*${REFERENCE_NUMBER}(?:(?:\s*(?:and|or|to|[-\u2013\u2014])\s*|,)${REFERENCE_NUMBER})*)`, 'gi');
const LATEX_THOUSANDS = /(\d)(?:\\,|\{,\})(?=\d{3}(?!\d))/g;
const LATEX_PERCENT = /\\%/g;
const LATEX_COMMAND = /\\[A-Za-z]+/g;
const SECTION_SIGN = /\u00a7+\s*\d+(?:\.\d+)*/g;
// "3.4 Embeddings" is a section number; "175 billion parameters" is a claim.
const HEADING_NUMBER = /^\s*\d{1,2}(?:\.\d{1,2})*\.?\s+(?=[A-Z])(?!(?:Thousand|Million|Billion|Percent)\b)/;
// A LaTeX command in the rewrite becomes COMMAND: the brace after it holds an
// argument ("\textbf{12,700}"), not a set, and "\right\}" still closes one.
const COMMAND = '\ue000';
const OPENS_SET = /(?:(?<!\ue000)[{[]|\\\{|\$\()$/;
const CLOSES_SET = /^\ue000?\\?[}\])]/;
const SET_CONTINUES = /^,\d/;
const TIMES_BEFORE = /[\u00d7\u00b7]\s?$/;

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

const LEADING_POINT = /[.\u00b7]/;
const startsAfterPoint = (match: RegExpExecArray) => match.index > 0 && LEADING_POINT.test(match.input[match.index - 1]);

function partsOf(match: RegExpExecArray): Printed {
  const [matched, grouped, plain, tail] = match;
  const written = match[4]?.trim() ?? '';
  const suffix = written.length > 1 ? written.toLowerCase() : written;
  if (startsAfterPoint(match)) {
    const printed = `.${matched}`;
    return { printed, whole: '', fractions: [(grouped ?? plain).replace(/\D/g, ''), ...tail.split(LEADING_POINT).slice(1)], suffix, groups: [] };
  }
  const printed = matched;
  const whole = grouped ?? plain;
  // "200,400,600" is a set only before more members written without a space
  // ("{200,400,600,800,1000}" stops before ",1000"), or between brackets that
  // close right after it ("$(224,224)$", and "[200,400]" in the source, since
  // the rewrite's integer brackets are citations); members are not written
  // "000". Anywhere else the groups are one number: "12,000", "(1,250)",
  // "1,250, 2,350 and 4,750".
  const before = match.input.slice(Math.max(0, match.index - 2), match.index);
  const after = match.input.slice(match.index + printed.length, match.index + printed.length + 3);
  const groups = grouped && !/[^\d,]/.test(grouped) && (SET_CONTINUES.test(after) || (OPENS_SET.test(before) && CLOSES_SET.test(after))) && !/,0/.test(grouped)
    ? grouped.split(',')
    : [];
  return { printed, whole, fractions: tail.split(LEADING_POINT).slice(1), suffix, groups };
}

/**
 * How a printed number can be read: as a whole, then, for a set, each member
 * alone. Not for a dotted chain such as "3.2.1", which is not a quantity.
 */
function readingsOf({ printed, whole, fractions, suffix, groups }: Printed): Reading[] {
  const fraction = fractions[0] ?? '';
  const digits = whole.replace(/\D/g, '');
  const text = printed.trim();
  const readings = [{ text, candidates: candidates(digits, fraction, suffix), year: digits === whole && !fraction && !suffix && isYear(whole) }];
  groups.forEach((group, at) => {
    const last = at === groups.length - 1;
    readings.push(last
      ? { text: `${group}${printed.slice(whole.length)}`.trim(), candidates: candidates(group, fraction, suffix), year: !fraction && !suffix && isYear(group) }
      : { text: group, candidates: candidates(group, '', ''), year: isYear(group) });
  });
  return readings;
}

/** Every value one number in the source can be read as. */
function sourceValues(match: RegExpExecArray, into: number[]) {
  // Most source numbers are plain ("36", "0.67"): one value, no allocation.
  const tail = match[3];
  if (match[2] !== undefined && match[4] === undefined && (tail === '' || (tail[0] === '.' && tail.indexOf('.', 1) === -1)) && !startsAfterPoint(match)) {
    into.push(Number(match[0]));
    // Extraction flattens a superscript: "3.6 × 10^56" arrives as "3.6 × 1056".
    if (!tail && match[0].length > 3 && match[0].startsWith('10') && TIMES_BEFORE.test(match.input.slice(Math.max(0, match.index - 2), match.index))) {
      into.push(10, Number(match[0].slice(2)));
    }
    return;
  }
  const parts = partsOf(match);
  // Extraction glues a value to the next heading ("2048.3.4 Embeddings"): keep
  // each part and each adjacent pair, so both "2048" and "3.4" are found.
  if (parts.fractions.length > 1) {
    const chain = [parts.whole.replace(/\D/g, ''), ...parts.fractions];
    chain.forEach((part, at) => {
      if (part) into.push(Number(part));
      if (at > 0) into.push(Number(`${chain[at - 1]}.${part}`));
    });
    return;
  }
  for (const reading of readingsOf(parts)) {
    for (const candidate of reading.candidates) into.push(candidate.value);
  }
  // A table row can print columns that look like one grouped number ("12 345").
  if (!parts.groups.length && /\D/.test(parts.whole)) {
    for (const group of parts.whole.split(/\D/)) into.push(Number(group));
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

  /** The source value closest to the candidate, if it rounds to the candidate. */
  find({ value, tolerance }: Candidate) {
    const slack = tolerance + 1e-9 * Math.max(1, value);
    let low = 0;
    let high = this.sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.sorted[middle] < value) low = middle + 1;
      else high = middle;
    }
    const above = low < this.sorted.length ? this.sorted[low] : Infinity;
    const below = low > 0 ? this.sorted[low - 1] : -Infinity;
    const closest = above - value <= value - below ? above : below;
    return Math.abs(closest - value) <= slack ? closest : undefined;
  }

  /** Positions of the printed numbers that can be read as `value`, a value `find` returned. */
  positionsOfValue(value: number) {
    let positions = this.positionsByValue.get(value);
    if (!positions) {
      positions = [];
      for (let at = 0; at < this.values.length; at += 1) {
        if (this.values[at] === value && positions.at(-1) !== this.positionOf[at]) positions.push(this.positionOf[at]);
      }
      this.positionsByValue.set(value, positions);
    }
    return positions;
  }

  /** Values printed within NEIGHBOUR_WINDOW numbers of `position`, excluding it. */
  *neighbours(position: number) {
    // Values are in source order, so the window is one contiguous run.
    let low = 0;
    let high = this.positionOf.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.positionOf[middle] < position - NEIGHBOUR_WINDOW) low = middle + 1;
      else high = middle;
    }
    for (let at = low; at < this.values.length && this.positionOf[at] <= position + NEIGHBOUR_WINDOW; at += 1) {
      if (this.positionOf[at] !== position) yield this.values[at];
    }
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
 * printed nearest to the number with a source neighbour of that anchor, trying
 * at most NEIGHBOUR_BUDGET neighbours.
 */
function derivable(target: Reading & { at: number }, anchors: Anchor[], source: SourceNumbers) {
  const nearest = anchors
    // 0 and 1 change nothing in a product or ratio and would turn any n ± 1 into a match.
    .filter(anchor => anchor.value !== 0 && anchor.value !== 1)
    .sort((a, b) => Math.abs(a.at - target.at) - Math.abs(b.at - target.at))
    .slice(0, MAX_ANCHORS_PER_NUMBER);
  let budget = NEIGHBOUR_BUDGET;
  for (const { value: anchor } of nearest) {
    for (const position of source.positionsOfValue(anchor)) {
      for (const neighbour of source.neighbours(position)) {
        if (neighbour !== 0 && target.candidates.some(candidate => combines(anchor, neighbour, candidate))) return true;
        budget -= 1;
        if (budget === 0) return false;
      }
    }
  }
  return false;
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
  const derived = new Set<string>();
  let searches = 0;
  const paragraphs = sections.flatMap(section => [section.heading.replace(HEADING_NUMBER, ''), ...section.paragraphs]);

  for (const paragraph of paragraphs) {
    const text = paragraph.replace(LATEX_THOUSANDS, '$1,').replace(LATEX_PERCENT, '%').replace(LATEX_COMMAND, COMMAND)
      .replace(CITATION, ' ').replace(REFERENCE, ' ').replace(SECTION_SIGN, ' ');
    const anchors: Anchor[] = [];
    const pending: Array<Reading & { at: number }> = [];
    const pattern = new RegExp(NUMBER);
    let at = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text), at += 1) {
      const parts = partsOf(match);
      if (parts.fractions.length > 1) continue;
      const [whole, ...members] = readingsOf(parts);
      const anchor = firstFound(whole.candidates, source);
      if (anchor !== undefined) {
        anchors.push({ value: anchor, at });
        continue;
      }
      for (const reading of members.length ? members : [whole]) {
        const found = firstFound(reading.candidates, source);
        if (found !== undefined) anchors.push({ value: found, at });
        else if (!reading.year) pending.push({ ...reading, at });
      }
    }
    const searchedHere = new Set<string>();
    for (const reading of pending) {
      if (derived.has(reading.text) || searchedHere.has(reading.text)) continue;
      searchedHere.add(reading.text);
      // Without an anchor no step can support it, so no search is spent.
      if (anchors.length && searches < MAX_SEARCHES) {
        searches += 1;
        if (derivable(reading, anchors, source)) {
          derived.add(reading.text);
          unsupported.delete(reading.text);
          continue;
        }
      }
      unsupported.add(reading.text);
    }
  }

  return unsupported.size
    ? { outcome: 'flagged', unsupported: [...unsupported] }
    : { outcome: 'passed', unsupported: [] };
}
