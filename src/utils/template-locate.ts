import type { Block, Inline } from './full-text.ts';
import { plainText } from './full-text.ts';
import { type DisplayFormula, foldWord, type SourceFile, type SourceRun, type SourceToken } from './template-scan.ts';

// Which words of the author's source print each passage of the published text. Both texts say the
// same in the same order, so a passage is found by its words first and by its neighbours after.

export type Passage = { id: string; content: readonly Inline[]; kind: 'title' | 'heading' | 'text' | 'caption' | 'cell' | 'note' };
/** The source tokens that print a passage. `labelled` when the class writes the words it opens with. */
export type Place = Omit<SourceRun, 'table'> & { first: number; last: number; labelled: boolean };

export const WORDS = /[\p{L}\p{N}\p{M}]+/gu;
export const printedText = (content: readonly Inline[]) => plainText([...content]);
export const words = (text: string) => (text.match(WORDS) ?? []).map(foldWord);
export const wordsIn = (tokens: readonly SourceToken[]) => tokens.flatMap(token => (token.kind === 'word' ? [token.text] : []));

/** The words the author typed: a citation or a formula is a command in the source, not words. */
export function typedWords(content: readonly Inline[]): string[] {
  let text = '';
  const walk = (nodes: readonly Inline[]) => {
    for (const node of nodes) {
      if (node.t === 'text') text += node.text;
      else if (node.t === 'math' || node.t === 'formula-image' || node.t === 'break' || node.t === 'ref' || node.t === 'link') text += ' ';
      else {
        const apart = node.t === 'sub' || node.t === 'sup' ? ' ' : '';
        text += apart;
        walk(node.children);
        text += apart;
      }
    }
  };
  walk(content);
  return words(text);
}

/** The longest common subsequence of two word lists, as index pairs. */
export function align(left: readonly string[], right: readonly string[]): [number, number][] {
  const pairs: [number, number][] = [];
  let head = 0;
  while (head < left.length && head < right.length && left[head] === right[head]) pairs.push([head, head++]);
  let tail = 0;
  while (tail < left.length - head && tail < right.length - head && left[left.length - 1 - tail] === right[right.length - 1 - tail]) tail += 1;
  const rows = left.length - head - tail;
  const columns = right.length - head - tail;
  if (rows && columns) {
    const width = columns + 1;
    const table = new Uint16Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = columns - 1; j >= 0; j -= 1) {
        table[i * width + j] = left[head + i] === right[head + j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    for (let i = 0, j = 0; i < rows && j < columns;) {
      if (left[head + i] === right[head + j]) pairs.push([head + i++, head + j++]);
      else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i += 1;
      else j += 1;
    }
  }
  for (let at = tail; at > 0; at -= 1) pairs.push([left.length - at, right.length - at]);
  return pairs;
}

const MAX_WORDS = 4_000;
export const likeness = (left: readonly string[], right: readonly string[]) => (left.length > MAX_WORDS || right.length > MAX_WORDS
  ? 0 : 2 * align(left, right).length / Math.max(1, left.length + right.length));

export function passagesOf(block: Block, id: string): Passage[] {
  switch (block.t) {
    case 'heading': return [{ id, content: block.children, kind: 'heading' }];
    case 'p': return [{ id, content: block.children, kind: 'text' }];
    case 'list': return block.items.flatMap((item, index) => {
      const nested = block.itemBlocks?.[index];
      return nested?.length
        ? nested.flatMap((child, at) => passagesOf(child, `${id}:ib:${index}:${at}`))
        : [{ id: `${id}:item:${index}`, content: item, kind: 'text' as const }];
    });
    case 'figure': return [
      ...block.images.flatMap((image, index) => (image.caption?.length ? [{ id: `${id}:img:${image.panelIndex ?? index}`, content: image.caption, kind: 'caption' as const }] : [])),
      ...(block.caption.length ? [{ id: `${id}:cap`, content: block.caption, kind: 'caption' as const }] : []),
    ];
    case 'table': return [
      ...(block.caption.length ? [{ id: `${id}:cap`, content: block.caption, kind: 'caption' as const }] : []),
      ...block.rows.flatMap((row, r) => row.flatMap((cell, c) => (cell.content.length ? [{ id: `${id}:cell:${r}:${c}`, content: cell.content, kind: 'cell' as const }] : []))),
    ];
    case 'equation':
    case 'pdf-only': return [];
  }
}

const NUMBER = /^\s*(?:\(?[a-z0-9]{1,2}\)|[A-Z]{0,2}\d+(?:\.\d+)*[.:)]?|[IVX]+(?:\.[A-Z0-9]+)*[.:)]|[A-Z](?:\.\d+)*[.:)])(?=\s)/;

/**
 * A passage that opens with words its class may write: `Lemma 3 (Its name).`, `S4.1`, `(a)`.
 * The author's file then holds only what follows them.
 */
export function splitLabel(content: readonly Inline[]): { label: Inline[]; rest: Inline[] } | null {
  const at = content.findIndex(node => node.t !== 'text' || node.text.trim());
  const first = content.at(at);
  if (at < 0 || !first) return null;
  if (first.t === 'strong' || first.t === 'em') {
    return plainText(first.children).length < 300 ? { label: first.children, rest: content.slice(at + 1) } : null;
  }
  const number = first.t === 'text' ? NUMBER.exec(first.text)?.[0] : undefined;
  if (first.t !== 'text' || !number) return null;
  return { label: [{ t: 'text', text: number }], rest: [{ t: 'text', text: first.text.slice(number.length).trimStart() }, ...content.slice(at + 1)] };
}

/** Which arguments a passage of each kind can be. */
function fits(kind: Passage['kind'], run: SourceRun, labelled: boolean) {
  const heading = /^(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|acknowledg(?:e?)ments)$/.test(run.owner);
  if (run.owner === 'label') return false;
  switch (kind) {
    case 'title': return /title$/.test(run.owner);
    case 'heading': return heading || run.owner === '';
    case 'caption': return /caption|captionof|subfloat|subfigure/.test(run.owner) || run.owner === '';
    case 'note': return /^footnote/.test(run.owner);
    case 'cell':
    case 'text': return !heading && !/title$|^footnote/.test(run.owner) && (labelled || !run.owner.includes('caption'));
  }
}

const isNumber = (word: string) => /^\p{N}+$/u.test(word);
/** The same few words; a number may be a reference in the source. */
function sameWords(left: readonly string[], right: readonly string[]) {
  if (left.join(' ') === right.join(' ')) return 1;
  const [a, b] = [left, right].map(list => list.filter(word => !isNumber(word)).join(' '));
  return a && a === b ? 0.95 : 0;
}

/**
 * The part of `tokens` that says `list`. A run can hold more than one passage, and what belongs to
 * another one must stay outside: words at either end that the passage lacks are left out.
 */
function trimmed(list: readonly string[], content: readonly Inline[], tokens: readonly SourceToken[]): SourceToken[] {
  const at = tokens.flatMap((token, index) => (token.kind === 'word' ? [index] : []));
  let pairs = align(list, at.map(index => tokens[index].text));
  if (!pairs.length) return [...tokens];
  // A common word far from the rest matched by chance.
  const excess = (index: number) => pairs[index + 1][1] - pairs[index][1] - (pairs[index + 1][0] - pairs[index][0]);
  for (let cut = Math.floor(pairs.length / 2) - 1; cut >= 0; cut -= 1) {
    if (excess(cut) >= 3 && cut + 1 < excess(cut)) { pairs = pairs.slice(cut + 1); break; }
  }
  for (let cut = Math.ceil(pairs.length / 2); cut < pairs.length - 1; cut += 1) {
    if (excess(cut) >= 3 && pairs.length - 1 - cut < excess(cut)) { pairs = pairs.slice(0, cut + 1); break; }
  }
  const [firstLeft, firstRight] = pairs[0];
  const [lastLeft, lastRight] = pairs[pairs.length - 1];
  // The argument of a command: what is said outside it belongs to another passage.
  const opens: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.kind === 'open') opens.push(index);
    if (token.kind !== 'close') continue;
    const open = opens.pop();
    if (open === undefined || open > at[firstRight] || index < at[lastRight]) continue;
    if (tokens.some((other, where) => other.kind === 'word' && (where < open || where > index))) return tokens.slice(open + 1, index);
    break;
  }
  const isNode = (node: Inline) => node.t === 'math' || node.t === 'ref' || node.t === 'link' || node.t === 'formula-image' || node.t === 'sup';
  const reach = (from: number, step: 1 | -1, nodes: number) => {
    let edge = from;
    let left = nodes;
    for (let index = from + step; index >= 0 && index < tokens.length; index += step) {
      const token = tokens[index];
      if (token.kind === 'word' || (token.kind === 'atom' && !left) || token.kind === (step > 0 ? 'open' : 'close')) break;
      if (token.kind === 'atom') { left -= 1; edge = index; }
      if (token.kind === (step > 0 ? 'close' : 'open')) edge = index;
    }
    return edge;
  };
  const textAt = content.findIndex(node => !isNode(node) && printedText([node]).trim());
  const textEnd = content.findLastIndex(node => !isNode(node) && printedText([node]).trim());
  const from = firstRight - firstLeft >= 3 ? reach(at[firstRight], -1, content.slice(0, Math.max(0, textAt)).filter(isNode).length) : 0;
  const to = at.length - 1 - lastRight - (list.length - 1 - lastLeft) >= 3 ? reach(at[lastRight], 1, content.slice(textEnd + 1).filter(isNode).length) : tokens.length - 1;
  return tokens.slice(from, to + 1);
}

type Candidate = { first: number; last: number; score: number; labelled: boolean; tokens?: SourceToken[] };
type Reading = { list: string[]; labelled: boolean; content: readonly Inline[] };

/** Finds the tokens of each passage, in the order of `passages`. */
export function locate(passages: readonly Passage[], runs: readonly SourceRun[], displays: readonly DisplayFormula[], files: readonly SourceFile[]): (Place | undefined)[] {
  const source = runs.map(run => wordsIn(run.tokens));
  const byWord = new Map<string, number[]>();
  source.forEach((list, run) => {
    for (const word of new Set(list)) {
      const where = byWord.get(word);
      if (where) where.push(run);
      else byWord.set(word, [run]);
    }
  });
  const taken = new Map<number, [number, number][]>();
  const found: (Place | undefined)[] = passages.map(() => undefined);
  const readings = passages.map((passage): Reading[] => {
    const whole: Reading = { list: typedWords(passage.content), labelled: false, content: passage.content };
    const rest = splitLabel(passage.content)?.rest;
    const list = rest && typedWords(rest);
    return rest && list?.length ? [whole, { list, labelled: true, content: rest }] : [whole];
  });
  const flows = (passage: Passage) => passage.kind !== 'note' && passage.kind !== 'title';

  placeTables();
  const candidates = passages.map((passage, index) => (found[index] ? [] : readings[index].flatMap(({ list, labelled }): Candidate[] => {
    if (!list.length || list.length > MAX_WORDS) return [];
    const best = ranked(passage.kind, list, labelled);
    // Equal words in many places ("Results"): all of them stay candidates.
    return (list.length <= 6 ? best : best.slice(0, 12)).flatMap(run => {
      const score = (list.length <= 6 && sameWords(list, source[run])) || likeness(list, source[run]);
      return score >= (list.length <= 2 ? 0.95 : 0.62) ? [{ first: run, last: run, score, labelled }] : [];
    });
  }).sort((a, b) => b.score - a.score || a.first - b.first)));
  passages.forEach((_, index) => {
    const [best] = candidates[index];
    const second = candidates[index].find(({ first }) => first !== best.first);
    if (best && readings[index][0].list.length > 3 && best.score > 0.8 && (!second || best.score - second.score > 0.15)) settle(index, best);
  });
  // The rest go where the order puts them, between the neighbours already placed.
  inOrder((index, floor, ceiling) => {
    const open = candidates[index].filter(({ first, last }) => first === last && !taken.has(first));
    if (!open.length) return undefined;
    const between = open.filter(({ score, first }) => score >= open[0].score - 0.02 && first > floor && first < ceiling);
    if (between.length) return between.reduce((a, b) => (b.first < a.first ? b : a));
    return open.length === 1 || open[0].score - open[1].score > 0.02 ? open[0] : undefined;
  });
  inOrder(severalRuns);
  inOrder(partOfRun);
  return found;

  function ranked(kind: Passage['kind'], list: readonly string[], labelled: boolean) {
    const votes = new Map<number, number>();
    for (const word of new Set(list)) {
      const where = byWord.get(word);
      if (!where) continue;
      // A rare word says more about the place than a common one.
      const weight = 1 / where.length;
      for (const run of where) if (fits(kind, runs[run], labelled)) votes.set(run, (votes.get(run) ?? 0) + weight);
    }
    return [...votes].sort((a, b) => b[1] - a[1]).map(([run]) => run);
  }

  function settle(index: number, { first, last, labelled, tokens }: Candidate): boolean {
    const reading = readings[index].find(item => item.labelled === labelled);
    if (!reading) return false;
    const run = joined(first, last);
    const mine = trimmed(reading.list, reading.content, tokens ?? run.tokens);
    if (!mine.length) return false;
    const before = run.tokens[run.tokens.indexOf(mine[0]) - 1];
    const after = run.tokens[run.tokens.indexOf(mine[mine.length - 1]) + 1];
    const start = before?.end ?? run.start;
    const end = after?.start ?? run.end;
    for (let at = first; at <= last; at += 1) {
      if (taken.get(at)?.some(([from, to]) => from < mine[mine.length - 1].end && to > mine[0].start)) return false;
    }
    for (let at = first; at <= last; at += 1) taken.set(at, [...taken.get(at) ?? [], [mine[0].start, mine[mine.length - 1].end]]);
    found[index] = { file: run.file, tokens: mine, start, end, owner: before || after ? '' : run.owner, ownerStart: run.ownerStart, depth: run.depth, outer: run.outer, first, last, labelled };
    return true;
  }

  function inOrder(choose: (index: number, floor: number, ceiling: number) => Candidate | undefined) {
    let floor = -1;
    passages.forEach((passage, index) => {
      const place = found[index];
      if (place) {
        if (flows(passage)) floor = place.last;
        return;
      }
      let ceiling = runs.length;
      for (let next = index + 1; next < passages.length; next += 1) {
        const first = found[next]?.first;
        if (first !== undefined && first > floor && flows(passages[next])) { ceiling = first; break; }
      }
      const choice = choose(index, floor, ceiling);
      if (choice && settle(index, choice) && flows(passage)) floor = choice.last;
    });
  }

  /** The cells of a table are placed together: alone, a cell can say what a hundred others say. */
  function placeTables() {
    const cells = new Map<string, number[]>();
    passages.forEach((passage, index) => {
      if (passage.kind !== 'cell' || !readings[index][0].list.length) return;
      const table = passage.id.slice(0, passage.id.indexOf(':cell:'));
      const list = cells.get(table);
      if (list) list.push(index);
      else cells.set(table, [index]);
    });
    const tables = new Map<number, number[]>();
    runs.forEach((run, index) => {
      if (!run.table || run.owner || !source[index].length) return;
      const list = tables.get(run.table);
      if (list) list.push(index);
      else tables.set(run.table, [index]);
    });
    for (const mine of cells.values()) {
      const texts = mine.map(index => readings[index][0].list.join(' '));
      let best: { table: number; pairs: [number, number][] } | undefined;
      for (const [table, theirs] of tables) {
        const pairs = align(texts, theirs.map(run => source[run].join(' ')));
        if (pairs.length > (best?.pairs.length ?? 0)) best = { table, pairs };
      }
      if (!best || best.pairs.length < 0.3 * mine.length) continue;
      const theirs = tables.get(best.table) ?? [];
      tables.delete(best.table);
      const paired = new Map(best.pairs);
      let floor = -1;
      mine.forEach((index, at) => {
        const exact = paired.get(at);
        if (exact !== undefined) {
          settle(index, { first: theirs[exact], last: theirs[exact], score: 1, labelled: false });
          floor = exact;
          return;
        }
        const ceiling = best.pairs.find(([left]) => left > at)?.[1] ?? theirs.length;
        const { list } = readings[index][0];
        const near = theirs.slice(floor + 1, ceiling).map((run, offset) => ({ run, at: floor + 1 + offset, score: sameWords(list, source[run]) || likeness(list, source[run]) }))
          .sort((a, b) => b.score - a.score || a.at - b.at)[0];
        if (near && near.score >= 0.5 && settle(index, { first: near.run, last: near.run, score: near.score, labelled: false })) floor = near.at;
      });
    }
  }

  /** A step of a list, or a paragraph with formulas in it, is one passage in print and several runs in the source. */
  function severalRuns(index: number, floor: number, ceiling: number): Candidate | undefined {
    let best: Candidate | undefined;
    for (const { list, labelled } of readings[index]) {
      if (list.length < 4 || list.length > MAX_WORDS) continue;
      const inside = (run: number) => run >= 0 && run < runs.length && !taken.has(run) && fits(passages[index].kind, runs[run], labelled)
        && align(list, source[run]).length >= 0.6 * source[run].length;
      const seeds = ranked(passages[index].kind, list, labelled).slice(0, 12).filter(inside);
      for (const seed of [...seeds.filter(run => run > floor && run < ceiling), ...seeds]) {
        let first = seed;
        let last = seed;
        let score = likeness(list, source[seed]);
        const grow = (from: number, to: number) => {
          if (!inside(from) || !inside(to) || !joins(from, to)) return false;
          const next = likeness(list, source.slice(from, to + 1).flat());
          if (next <= score) return false;
          [first, last, score] = [from, to, next];
          return true;
        };
        while (grow(first, last + 1) || grow(first - 1, last));
        if (last > first && score >= 0.7 && (!best || score > best.score + 0.02)) best = { first, last, score, labelled };
      }
    }
    return best;
  }

  /** The other way round: a run the published text splits, such as a heading an author's macro sets in the paragraph. */
  function partOfRun(index: number, floor: number, ceiling: number): Candidate | undefined {
    let best: Candidate | undefined;
    for (const { list, labelled } of readings[index]) {
      if (!list.length || list.length > MAX_WORDS) continue;
      const near = (run: number) => run >= floor && run <= ceiling;
      const where = ranked(passages[index].kind, list, labelled);
      for (const run of list.length <= 3 ? where.filter(near) : where.slice(0, 12)) {
        for (const tokens of freeParts(run)) {
          const window = list.length <= 3 ? sameGroup(list, tokens) : densest(list, tokens);
          if (!window) continue;
          const score = likeness(list, wordsIn(trimmed(list, [], window))) + (near(run) ? 0.05 : 0);
          if (score >= 0.75 && (!best || score > best.score)) best = { first: run, last: run, score, labelled, tokens: window };
        }
      }
    }
    return best;
  }

  /** The stretches of a run no passage has yet. */
  function freeParts(run: number): SourceToken[][] {
    const parts: SourceToken[][] = [[]];
    for (const token of runs[run].tokens) {
      if (taken.get(run)?.some(([from, to]) => token.start < to && token.end > from)) parts.push([]);
      else parts[parts.length - 1].push(token);
    }
    return parts.filter(part => part.length);
  }

  /** Whether runs belong to one flow of text, with nothing but formulas and blank lines between them. */
  function joins(first: number, last: number) {
    for (let run = first; run < last; run += 1) {
      const [a, b] = [runs[run], runs[run + 1]];
      if (a.file !== b.file || a.owner !== b.owner || a.ownerStart !== b.ownerStart || a.depth !== b.depth || b.start < a.end) return false;
      let gap = '';
      let at = a.end;
      for (const formula of displays) {
        if (formula.file !== a.file || formula.start < a.end || formula.end > b.start) continue;
        gap += files[a.file].content.slice(at, formula.start);
        at = formula.end;
      }
      gap += files[a.file].content.slice(at, b.start);
      if (/\\(?!par(?![A-Za-z]))|[&{}]/.test(gap.replace(/(?<!\\)%.*/g, ''))) return false;
    }
    return true;
  }

  function joined(first: number, last: number): SourceRun {
    const run = runs[first];
    if (first === last) return run;
    const { file, end } = runs[last];
    const between = displays.flatMap((formula): SourceToken[] => (formula.file === file && formula.start >= run.start && formula.end <= end
      ? [{ kind: 'atom', text: 'math', start: formula.start, end: formula.end }] : []));
    const tokens = [...runs.slice(first, last + 1).flatMap(part => part.tokens), ...between].sort((a, b) => a.start - b.start);
    return { ...run, tokens, end };
  }
}

/** A few words that are a whole group or open the run: anywhere else they are part of a sentence. */
function sameGroup(list: readonly string[], tokens: readonly SourceToken[]): SourceToken[] | null {
  const at = tokens.flatMap((token, index) => (token.kind === 'word' ? [index] : []));
  for (let word = 0; word + list.length <= at.length; word += 1) {
    if (!list.every((item, offset) => tokens[at[word + offset]].text === item)) continue;
    const from = at[word];
    const to = at[word + list.length - 1];
    if (tokens[from - 1]?.kind === 'open' && tokens[to + 1]?.kind === 'close') return tokens.slice(from, to + 1);
  }
  return null;
}

/** The stretch of `tokens` that shares the most words with `list`. */
function densest(list: readonly string[], tokens: readonly SourceToken[]): SourceToken[] | null {
  const at = tokens.flatMap((token, index) => (token.kind === 'word' ? [index] : []));
  if (at.length < 0.6 * list.length) return null;
  const left = new Map<string, number>();
  for (const word of list) left.set(word, (left.get(word) ?? 0) + 1);
  let shared = 0;
  let best = { shared: 0, word: 0 };
  at.forEach((index, word) => {
    const count = left.get(tokens[index].text);
    if (count !== undefined) { if (count > 0) shared += 1; left.set(tokens[index].text, count - 1); }
    const gone = word - list.length;
    if (gone >= 0) {
      const text = tokens[at[gone]].text;
      const now = left.get(text);
      if (now !== undefined) { if (now >= 0) shared -= 1; left.set(text, now + 1); }
    }
    if (shared > best.shared) best = { shared, word };
  });
  if (best.shared < 0.65 * list.length) return null;
  const from = Math.max(0, best.word - list.length - 4);
  const to = Math.min(at.length - 1, best.word + 5);
  return tokens.slice(from ? at[from] : 0, to === at.length - 1 ? tokens.length : at[to] + 1);
}
