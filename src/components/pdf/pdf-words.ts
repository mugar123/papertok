import type { PDFDocumentProxy } from 'pdfjs-dist';
import { FORMULA, marksOf } from './agent-passage.ts';

// Where a highlight's words are printed in a PDF. The Reader's text and the PDF are two settings
// of one paper: both are compared as letters and digits (agent-passage.ts), and the PDF breaks
// words at a hyphen, runs a page's header or a figure through a paragraph, and prints as glyphs
// the formulas the Reader keeps as one mark. A place comes from the words and
// what stands either side of them or, where those do not settle it, from the lines the reader's
// agent says they are on. A place that is not clear is no place: the highlight stays in the text
// and in Notes.

/** A run of glyphs as PDF.js reads it, in fractions of its page. */
type Run = { page: number; text: string; left: number; top: number; width: number; height: number };

export type PdfWords = {
  /** Every letter and digit of the document, in the order the PDF prints them. */
  key: string;
  runs: Run[];
  /** Per letter of `key`: its run, and the characters of that run it stands for. */
  runOf: number[];
  from: number[];
  to: number[];
  /** Each printed line: its page, its text and the letters of `key` in it. */
  lines: { page: number; text: string; start: number; end: number }[];
};

/** Letters of `key`, `end` excluded. */
export type PdfSpan = { start: number; end: number };
export type PdfBox = { page: number; left: number; top: number; right: number; bottom: number };
/** Printed lines of the PDF, counted from 1 through the whole document. */
export type PdfLines = { first: number; last: number };
/** The words to find, as letters with each formula one mark, and the letters either side of them. */
export type WordsSought = { needle: string; before: string; after: string };

/** A band covers the line's letters, not its leading: this much of the font size over the baseline and under it. */
const ASCENT = 0.8;
const DESCENT = 0.24;

export async function readPdfWords(doc: Pick<PDFDocumentProxy, 'numPages' | 'getPage'>, signal?: AbortSignal): Promise<PdfWords> {
  const words: PdfWords = { key: '', runs: [], runOf: [], from: [], to: [], lines: [] };
  const key: string[] = [];
  for (let page = 1; page <= doc.numPages; page += 1) {
    signal?.throwIfAborted();
    const source = await doc.getPage(page);
    const { width, height, transform: view } = source.getViewport({ scale: 1 });
    const { items } = await source.getTextContent();
    let line = { page, text: '', start: key.length, end: key.length };
    const endLine = () => {
      line.end = key.length;
      line.text = line.text.trim();
      if (line.text) words.lines.push(line);
      line = { page, text: '', start: key.length, end: key.length };
    };
    for (const item of items) {
      if (!('str' in item)) continue;
      const [a, b, c, d, e, f] = item.transform as number[];
      // Sideways text (arXiv's stamp down the margin) is no part of the paper's lines.
      const level = Math.abs(a * view[1] + b * view[3]) < 0.01 * Math.hypot(a, b);
      if (item.str && level) {
        const size = Math.hypot(c * view[0] + d * view[2], c * view[1] + d * view[3]);
        const left = e * view[0] + f * view[2] + view[4];
        const baseline = e * view[1] + f * view[3] + view[5];
        const run = words.runs.push({
          page, text: item.str,
          left: left / width, width: item.width / width,
          top: (baseline - size * ASCENT) / height, height: size * (ASCENT + DESCENT) / height,
        }) - 1;
        for (const { mark, start, end } of marksOf(item.str)) {
          for (let unit = 0; unit < mark.length; unit += 1) {
            key.push(mark[unit]);
            words.runOf.push(run);
            words.from.push(start);
            words.to.push(end);
          }
        }
        line.text += item.str;
      }
      if (item.hasEOL) endLine();
    }
    endLine();
  }
  words.key = key.join('');
  return words;
}

/** Letters that pick the two texts up again after they differ. */
const PROBE = 10;
/** Between two formulas there may be fewer: this many still tell a place, close by. */
const LEAST = 3;
/** The fewest that a search of the whole PDF starts from. */
const OPENING = 6;
/** How far into the words the next letters both texts have in common are looked for. */
const SKIP = 80;
/** How far down the PDF: a figure, a footnote and a page's edges can stand inside a paragraph. */
const REACH = 3_000;
/** What one formula, or a word set another way, may print between two runs of the words. */
const FORMULA_LETTERS = 60;
const SLIP_LETTERS = 12;
/** The share of the words' letters that must be found, in order. */
const ENOUGH = 0.7;
const MAX_STARTS = 60;
/** More lines than this are no answer to where a passage is. */
const MOST_LINES = 30;
/** The share of what stands beside the words that a place in more than one part has beside it too. */
const BESIDE = 0.1;
/** Letters of what stands either side that tell two equal places apart, compared in runs this long. */
const CONTEXT = 160;
/** Letters either side of the words worth keeping: enough to tell places apart and to find their neighbourhood. */
export const BESIDE_LETTERS = 2 * CONTEXT;
const GRAM = 6;

/** The letters at `at`, up to a probe's length or the next formula. */
const probeAt = (needle: string, at: number) => needle.slice(at, at + PROBE).split(FORMULA, 1)[0];

/** The words followed through the PDF from `at`: the letters found, and the spans to mark. */
function follow(key: string, needle: string, at: number, from: number) {
  const spans: PdfSpan[] = [];
  let found = 0;
  let place = at;
  let read = from;
  while (read < needle.length) {
    let run = 0;
    while (read + run < needle.length && needle[read + run] === key[place + run]) run += 1;
    if (run) {
      const last = spans.at(-1);
      if (last?.end === place) last.end = place + run;
      else spans.push({ start: place, end: place + run });
      found += run;
      place += run;
      read += run;
      continue;
    }
    // The texts part here: go on from the next letters they share.
    let next: { read: number; place: number; close: boolean } | null = null;
    let formulas = 0;
    const ahead = key.slice(place, place + REACH);
    for (let skip = 0; skip <= SKIP && read + skip < needle.length && !next; skip += 1) {
      const probe = probeAt(needle, read + skip);
      if (!probe) {
        formulas += 1;
        continue;
      }
      if (probe.length < LEAST) continue;
      const gap = ahead.indexOf(probe);
      // What is printed between is the formula itself; anything longer is a figure or the page's edge,
      // which only a full probe is long enough to reach across.
      const close = gap <= SLIP_LETTERS + skip + FORMULA_LETTERS * formulas;
      if (gap >= 0 && (close || probe.length === PROBE)) next = { read: read + skip, place: place + gap, close };
    }
    if (!next) break;
    const last = spans.at(-1);
    if (last && next.close) last.end = next.place;
    read = next.read;
    place = next.place;
  }
  return { spans, found };
}

/** How much of what stands beside the words in the Reader is printed beside a place in the PDF. */
function beside(key: string, { before, after }: WordsSought, start: number, end: number) {
  const shared = (text: string, printed: string) => {
    let found = 0;
    for (const run of text.split(FORMULA)) {
      for (let at = 0; at + GRAM <= run.length; at += 1) if (printed.includes(run.slice(at, at + GRAM))) found += 1;
    }
    return found;
  };
  return shared(before.slice(-CONTEXT), key.slice(Math.max(0, start - 3 * CONTEXT), start)) + shared(after.slice(0, CONTEXT), key.slice(end, end + 3 * CONTEXT));
}

/**
 * The letters of the PDF that print the words, or null when they are not clearly in one place.
 * With `lines`, only what is printed there is looked at, and those lines count for the place
 * where the words themselves cannot: a passage that is mostly or all formulas.
 */
export function locatePdfWords(words: PdfWords, sought: WordsSought, lines?: PdfLines | null): PdfSpan[] | null {
  const { needle } = sought;
  const letters = needle.replaceAll(FORMULA, '').length;
  const first = lines ? words.lines[lines.first - 1] : undefined;
  const last = lines ? words.lines[lines.last - 1] : undefined;
  if (lines && (!first || !last || last.end <= first.start || lines.last - lines.first >= MOST_LINES)) return null;
  const floor = first?.start ?? 0;
  const ceiling = last?.end ?? words.key.length;
  if (!letters) return lines ? [{ start: floor, end: ceiling }] : null;
  const key = lines ? words.key.slice(0, ceiling) : words.key;
  const wanted = BESIDE * (sought.before.slice(-CONTEXT).length + sought.after.slice(0, CONTEXT).length);
  let best: { spans: PdfSpan[]; found: number; context: number } | null = null;
  let tied = false;
  const tried = new Set<number>();
  // The fullest probes first: a short one between two formulas repeats through the paper.
  const openings = Array.from({ length: Math.min(SKIP + 1, needle.length) }, (_, skip) => ({ skip, probe: probeAt(needle, skip) }))
    .filter(({ probe }) => probe.length >= Math.min(OPENING, letters));
  for (const { skip, probe } of [...openings.filter(({ probe: { length } }) => length === PROBE), ...openings.filter(({ probe: { length } }) => length < PROBE)]) {
    let starts = 0;
    for (let at = key.indexOf(probe, floor); at >= 0 && starts < MAX_STARTS; at = key.indexOf(probe, at + 1)) {
      starts += 1;
      // The same place reached from further into the words is the place already tried.
      if (tried.has(at - skip)) continue;
      tried.add(at - skip);
      const { spans, found } = follow(key, needle, at, skip);
      const context = beside(words.key, sought, at, spans.at(-1)!.end);
      // A few common words pages apart are not the passage, unless its neighbours are there too.
      if (spans.length > 1 && context < wanted) continue;
      // Words found in one stretch are the passage sooner than the same words picked up across a page.
      const lead = best ? found - best.found || context - best.context || best.spans.length - spans.length : 1;
      if (lead > 0) {
        best = { spans, found, context };
        tied = false;
      } else if (lead === 0) tied = true;
    }
    if (best && best.found >= letters * ENOUGH) break;
  }
  // On the lines the agent named, the first of two equal places is as good as the other.
  if (best && best.found >= letters * ENOUGH && (!tied || lines)) return best.spans;
  // The agent read these lines and says they are the passage; some of its words must be there.
  if (lines && best && best.found >= Math.min(PROBE, letters)) return [{ start: floor, end: ceiling }];
  return null;
}

/** How wide `text` is set, in any unit: the share of a run its first characters take. */
export type Measure = (text: string) => number;

/** The boxes of `spans`, one for each printed line, joined across the spaces between words. */
export function pdfBoxes({ runs, runOf, from, to }: PdfWords, spans: PdfSpan[], measure: Measure): PdfBox[] {
  const boxes: PdfBox[] = [];
  for (const { start, end } of spans) {
    for (let at = start; at < end;) {
      const index = runOf[at];
      let stop = at;
      while (stop + 1 < end && runOf[stop + 1] === index) stop += 1;
      const run = runs[index];
      const whole = measure(run.text) || 1;
      const left = run.left + run.width * measure(run.text.slice(0, from[at])) / whole;
      // The full stop or comma after the last letter of a run goes with it.
      const tail = /^[^\p{L}\p{N}\s]*/u.exec(run.text.slice(to[stop]))![0].length;
      const right = run.left + run.width * measure(run.text.slice(0, to[stop] + tail)) / whole;
      const box = { page: run.page, left, top: run.top, right, bottom: run.top + run.height };
      const line = boxes.at(-1);
      const shared = line ? Math.min(line.bottom, box.bottom) - Math.max(line.top, box.top) : 0;
      // A subscript shares its line's height; the next column's line, as high, starts far to the side.
      const near = line && box.left >= line.left - 0.01 && box.left - line.right < 0.06;
      if (line?.page === box.page && near && shared > 0.35 * Math.min(line.bottom - line.top, box.bottom - box.top)) {
        line.right = Math.max(line.right, box.right);
        line.top = Math.min(line.top, box.top);
        line.bottom = Math.max(line.bottom, box.bottom);
      } else boxes.push(box);
      at = stop + 1;
    }
  }
  return boxes;
}

/** Printed lines the agent is shown when the words alone do not say where a passage is. */
const LINES_BEFORE = 6;
const LINES_AFTER = 24;
const LINE_CHARS = 300;

/** The PDF's lines around where the words should be, numbered through the document; empty when nothing beside them is found either. */
export function linesNear(words: PdfWords, { before, after }: WordsSought): string[] {
  const beforeIt = locatePdfWords(words, { needle: before.slice(-CONTEXT), before: before.slice(0, -CONTEXT), after: '' });
  const afterIt = beforeIt ? null : locatePdfWords(words, { needle: after.slice(0, CONTEXT), before: '', after: after.slice(CONTEXT) });
  const at = beforeIt?.at(-1)?.end ?? afterIt?.[0].start;
  if (at === undefined) return [];
  const here = Math.max(0, words.lines.findIndex(line => line.end >= at));
  // What stands after the words is found below them, so the lines wanted are the ones above it.
  const from = Math.max(0, here - (beforeIt ? LINES_BEFORE : LINES_AFTER));
  return words.lines.slice(from, here + (beforeIt ? LINES_AFTER : LINES_BEFORE)).map(({ text }, index) => `${from + index + 1}\t${text.slice(0, LINE_CHARS)}`);
}
