import type { Block, FullText, Inline } from './full-text.ts';
import { abstractPassage, bodyPassage, plainText } from './full-text.ts';
import { printableMath } from './reader-source.ts';
import { headingCommand, MAX_LIST_DEPTH } from './reader-version-latex.ts';
import { align, likeness, locate, passagesOf, type Passage, type Place, printedText, splitLabel, typedWords, words, WORDS, wordsIn } from './template-locate.ts';
import { templateText } from './template-text.ts';
import { foldWord, scanSource, type SourceFile, type SourceToken } from './template-scan.ts';

// My version typeset by the paper's own LaTeX. The published text says which passages changed;
// each one is found in the author's source by its words and written there, with its formulas,
// citations and references as the author typed them. The class, the macros, the figures and
// everything nobody changed stay as they are, so the PDF keeps the look of the paper.
//
// The text of My version is never decided here: a passage whose place is not certain is
// reported in `missed`, and the caller prints the version another way.

/** What a passage becomes: text, and pieces of the source it replaces, which can hold edits of their own. */
type Piece = string | { start: number; end: number };
export type TemplateEdit = {
  /** The passage, as `b:12` or `b:12:item:3`. */
  id: string;
  file: number;
  start: number;
  end: number;
  pieces: Piece[];
  /** The same words with nothing the paper's setup could refuse, or null when something would be lost. */
  plain: Piece[] | null;
};
export type TemplatePlan = { edits: TemplateEdit[]; missed: string[]; changed: number };

type Node = Extract<Inline, { t: 'break' | 'link' | 'ref' | 'math' | 'formula-image' }> | { t: 'sup'; children: Inline[] };
type Item = { k: 'text'; text: string } | { k: 'node'; node: Node } | { k: 'open'; command: string } | { k: 'close' };
/** The LaTeX of a formula the source has no place for, or null when it cannot be trusted to build. */
type FormulaWriter = (tex: string) => string | null;

const STYLES = { em: 'emph', strong: 'textbf', sub: 'textsubscript', sup: 'textsuperscript', code: 'texttt' } as const;
/** One line of what the inlines print: text, whole nodes, and where a style starts and ends. */
function itemsOf(content: readonly Inline[]): Item[] {
  const items: Item[] = [];
  const walk = (nodes: readonly Inline[]) => {
    for (const node of nodes) {
      if (node.t === 'text') {
        const last = items.at(-1);
        if (last?.k === 'text') last.text += node.text;
        else items.push({ k: 'text', text: node.text });
      } else if (node.t === 'math' || node.t === 'formula-image' || node.t === 'ref' || node.t === 'link' || node.t === 'break') items.push({ k: 'node', node });
      else if (node.t === 'highlight' || node.t === 'language') walk(node.children);
      else if (node.t === 'sup' && node.children.some(child => child.t === 'ref')) items.push({ k: 'node', node: { t: 'sup', children: node.children } });
      else {
        items.push({ k: 'open', command: STYLES[node.t] });
        walk(node.children);
        items.push({ k: 'close' });
      }
    }
  };
  walk(content);
  return items;
}

/** What a node is, for telling it apart from the others of its passage. */
function nodeKey(node: Node): string {
  switch (node.t) {
    case 'math': return `math ${node.tex ?? node.mathml}`;
    case 'formula-image': return `image ${node.src}`;
    case 'break': return 'break';
    case 'ref': return `ref ${node.target} ${plainText(node.children)}`;
    case 'link': return `link ${node.href} ${plainText(node.children)}`;
    case 'sup': return `sup ${node.children.map(child => ('target' in child ? child.target : '')).join(' ')}`;
  }
}

type Seen = { word: string } | { node: Node } | { text: string };

/** The passage as published, split into the units it is matched by. */
function seenOf(content: readonly Inline[]): Seen[] {
  const seen: Seen[] = [];
  for (const item of itemsOf(content)) {
    if (item.k === 'node') seen.push({ node: item.node });
    if (item.k !== 'text') continue;
    let at = 0;
    for (const match of item.text.matchAll(WORDS)) {
      if (match.index > at) seen.push({ text: item.text.slice(at, match.index) });
      seen.push({ word: foldWord(match[0]) });
      at = match.index + match[0].length;
    }
    if (at < item.text.length) seen.push({ text: item.text.slice(at) });
  }
  return seen;
}

/** The part of a label in brackets: the name an author gives to a theorem. */
function labelName(label: readonly Inline[]): Inline[] | null {
  const nodes = [...label];
  const from = nodes.findIndex(node => node.t === 'text' && node.text.includes('('));
  const to = nodes.findLastIndex(node => node.t === 'text' && node.text.includes(')'));
  if (from < 0 || to < from) return null;
  return nodes.slice(from, to + 1).map((node, index): Inline => {
    if (node.t !== 'text') return node;
    let { text } = node;
    if (index === to - from) text = text.slice(0, text.lastIndexOf(')'));
    if (!index) text = text.slice(node.text.indexOf('(') + 1);
    return { t: 'text', text };
  });
}

/** A source slice and the published nodes it prints, with the text the command itself adds around them. */
type Group = { nodes: string[]; before: string; between: string[]; after: string; slice: { start: number; end: number }; used: boolean };
/** Quotes and dashes are typed one way and printed another. */
const plainMarks = (text: string) => foldWord(text).replace(/[`'\u2018-\u201f"\u2010-\u2015\u2212-]/g, '');
const squash = (text: string) => text.replace(/[\s~\u00a0]+/g, '');

/** The balanced part of `tokens`: a group cut in half cannot move. */
function balanced(tokens: readonly SourceToken[]): SourceToken[] {
  const list = [...tokens];
  for (;;) {
    let depth = 0;
    let bad = -1;
    const opens: number[] = [];
    list.forEach((token, index) => {
      if (token.kind === 'open') { opens.push(index); depth += 1; }
      if (token.kind === 'close') {
        if (depth) { depth -= 1; opens.pop(); }
        else if (bad < 0) bad = index;
      }
    });
    if (bad < 0) bad = opens[0] ?? -1;
    if (bad < 0) return list;
    if (bad === 0) list.shift();
    else if (bad === list.length - 1) list.pop();
    else return [];
  }
}

/** What the source prints between two offsets, commands and comments aside. */
const literal = (text: string) => squash(text.replace(/(?<!\\)%.*\n\s*/g, '').replace(/\\([%&$#_{}])/g, '$1').replace(/\\[A-Za-z@]+\*?|\\.|[{}]/g, ''));

function groupsOf(seen: readonly Seen[], pairs: readonly [number, number][], tokens: readonly SourceToken[], text: string, start: number, finish: number): Group[] {
  const seenWords = seen.flatMap((item, index) => ('word' in item ? [index] : []));
  const tokenWords = tokens.flatMap((token, index) => (token.kind === 'word' ? [index] : []));
  const groups: Group[] = [];
  const stops: [number, number][] = [[-1, -1], ...pairs.map(([left, right]): [number, number] => [seenWords[left], tokenWords[right]]), [seen.length, tokens.length]];
  for (let stop = 1; stop < stops.length; stop += 1) {
    const mine = seen.slice(stops[stop - 1][0] + 1, stops[stop][0]);
    const theirs = tokens.slice(stops[stop - 1][1] + 1, stops[stop][1]);
    if (!mine.some(item => 'node' in item) || !theirs.some(token => token.kind === 'atom' || token.kind === 'word' || token.kind === 'open')) continue;
    const from = stops[stop - 1][1] >= 0 ? tokens[stops[stop - 1][1]].end : start;
    const to = stops[stop][1] < tokens.length ? tokens[stops[stop][1]].start : finish;
    split(mine, theirs, from, to);
  }
  return groups;

  function split(mine: readonly Seen[], theirs: readonly SourceToken[], from: number, to: number) {
    // Formulas keep their order, so equal counts pair them one by one and cut the gap into smaller ones.
    const isMath = (item: Seen) => 'node' in item && (item.node.t === 'math' || item.node.t === 'formula-image');
    const formulas = mine.flatMap((item, index) => (isMath(item) ? [index] : []));
    const typed = theirs.flatMap((token, index) => (token.kind === 'atom' && token.text === 'math' ? [index] : []));
    if (formulas.length && formulas.length === typed.length) {
      let left = 0;
      let right = 0;
      let begin = from;
      formulas.forEach((at, index) => {
        const token = theirs[typed[index]];
        rest(mine.slice(left, at), theirs.slice(right, typed[index]), begin, token.start);
        const item = mine[at];
        if ('node' in item) groups.push({ nodes: [nodeKey(item.node)], before: '', between: [], after: '', slice: { start: token.start, end: token.end }, used: false });
        left = at + 1;
        right = typed[index] + 1;
        begin = token.end;
      });
      rest(mine.slice(left), theirs.slice(right), begin, to);
      return;
    }
    rest(mine, theirs, from, to);
  }

  function rest(mine: readonly Seen[], theirs: readonly SourceToken[], from: number, to: number) {
    const at = mine.flatMap((item, index) => ('node' in item ? [index] : []));
    const inner = balanced(theirs.filter(token => token.kind !== 'quiet'));
    const atoms = inner.filter(token => token.kind === 'atom');
    if (!at.length || !inner.length) return;
    const printed = (items: readonly Seen[]) => plainMarks(squash(items.map(item => ('text' in item ? item.text : 'word' in item ? item.word : '')).join('')));
    const typed = (start: number, end: number) => plainMarks(foldWord(literal(text.slice(start, end))));
    // One published node for each command: they pair up in order.
    const single = atoms.length === at.length && atoms.length === inner.length;
    const parts = single ? at.map((index, n) => ({ nodes: [index], tokens: [inner[n]] })) : [{ nodes: at, tokens: inner }];
    const edge = (part: typeof parts[number], side: 'start' | 'end') => (side === 'start' ? part.tokens[0].start : part.tokens[part.tokens.length - 1].end);
    // What the published text has around a node and the source does not is what its command prints: "[" and "]", "Eq. (".
    const around = parts.map(() => ({ before: '', after: '', known: true }));
    const head = printed(mine.slice(0, parts[0].nodes[0]));
    const headTyped = typed(from, edge(parts[0], 'start'));
    around[0].before = head.slice(headTyped.length);
    around[0].known = head.startsWith(headTyped);
    parts.slice(1).forEach((part, n) => {
      const previous = parts[n];
      const between = printed(mine.slice(previous.nodes[previous.nodes.length - 1] + 1, part.nodes[0]));
      const own = typed(edge(previous, 'end'), edge(part, 'start'));
      const place = own ? between.indexOf(own) : /^[\])]*/.exec(between)?.[0].length ?? 0;
      around[n].after = between.slice(0, Math.max(0, place));
      around[n + 1].before = between.slice(place + own.length);
      if (place < 0) around[n].known = around[n + 1].known = false;
    });
    const last = parts[parts.length - 1];
    const tail = printed(mine.slice(last.nodes[last.nodes.length - 1] + 1));
    const tailTyped = typed(edge(last, 'end'), to);
    around[parts.length - 1].after = tail.slice(0, tail.length - tailTyped.length);
    around[parts.length - 1].known &&= tail.endsWith(tailTyped);
    parts.forEach((part, n) => {
      // A note prints nothing around its mark, whatever the text beside it.
      const note = single && part.tokens[0].text === 'footnote';
      if (!around[n].known && !note) return;
      groups.push({
        nodes: part.nodes.map(index => { const item = mine[index]; return 'node' in item ? nodeKey(item.node) : ''; }),
        before: note ? '' : around[n].before,
        between: part.nodes.slice(1).map((index, m) => printed(mine.slice(part.nodes[m] + 1, index))),
        after: note ? '' : around[n].after,
        slice: { start: edge(part, 'start'), end: edge(part, 'end') },
        used: false,
      });
    });
  }
}

/** `text` without `suffix` at its end, blanks aside; null when it does not end so. */
function without(text: string, own: string, side: 'start' | 'end'): string | null {
  if (!own) return text;
  const chars = [...text];
  const wanted = [...own];
  while (wanted.length) {
    const char = side === 'end' ? chars.pop() : chars.shift();
    if (char === undefined) return null;
    if (/[\s\u00a0]/.test(char)) continue;
    if (foldWord(char) !== foldWord((side === 'end' ? wanted.pop() : wanted.shift()) ?? '')) return null;
  }
  return chars.join('');
}

/** The new words of a passage in LaTeX, its formulas and citations taken from the source it replaces. */
function write(content: readonly Inline[], groups: Group[], formula: FormulaWriter, plain: boolean): Piece[] | null {
  let foreign = false;
  const latex = (value: string) => {
    const written = templateText(value);
    foreign ||= written === null;
    return written ?? '';
  };
  const items = itemsOf(content);
  const pieces: Piece[] = [];
  const push = (piece: Piece) => {
    const last = pieces.length - 1;
    if (typeof piece === 'string' && typeof pieces[last] === 'string') pieces[last] = `${pieces[last]}${piece}`;
    else pieces.push(piece);
  };
  for (const group of groups) group.used = false;
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (item.k === 'open') { if (!plain) push(`\\${item.command}{`); index += 1; continue; }
    if (item.k === 'close') { if (!plain) push('}'); index += 1; continue; }
    if (item.k === 'text') {
      const next = items[index + 1];
      const group = next?.k === 'node' ? matching(index + 1) : null;
      const own = group && without(item.text, group.group.before, 'end');
      if (group && own !== null) {
        push(latex(own));
        take(group);
        continue;
      }
      push(latex(item.text));
      index += 1;
      continue;
    }
    const group = matching(index);
    if (group && !group.group.before) { take(group); continue; }
    push(loose(item.node));
    index += 1;
  }
  return foreign ? null : pieces;

  /** The unused group whose nodes start at `at`, with the text it swallows after them. */
  function matching(at: number): { group: Group; end: number; tail: string | null } | null {
    for (const group of groups) {
      if (group.used) continue;
      let cursor = at;
      let ok = true;
      for (let n = 0; n < group.nodes.length && ok; n += 1) {
        if (n) {
          const text = items[cursor];
          const between = text?.k === 'text' ? squash(text.text) : '';
          if (text?.k === 'text') cursor += 1;
          ok = plainMarks(between) === group.between[n - 1];
        }
        const node = items[cursor];
        ok &&= node?.k === 'node' && nodeKey(node.node) === group.nodes[n];
        cursor += 1;
      }
      if (!ok) continue;
      if (!group.after) return { group, end: cursor, tail: null };
      const text = items[cursor];
      const tail = text?.k === 'text' ? without(text.text, group.after, 'start') : null;
      if (tail !== null) return { group, end: cursor, tail };
    }
    return null;
  }

  function take({ group, end, tail }: { group: Group; end: number; tail: string | null }) {
    group.used = true;
    push(group.slice);
    index = end;
    if (tail === null) return;
    items[end] = { k: 'text', text: tail };
  }

  /** A node the source has no single place for, written from what the published text prints. */
  function loose(node: Node): string {
    switch (node.t) {
      case 'break': return '\\\\{}';
      case 'math': {
        const tex = !plain && node.tex ? formula(node.tex) : null;
        foreign ||= tex === null;
        return tex === null ? '' : `\\(${tex}\\)`;
      }
      case 'formula-image':
        foreign = true;
        return '';
      case 'ref':
      case 'link': return latex(plainText(node.children));
      case 'sup': return `\\textsuperscript{${latex(plainText(node.children))}}`;
    }
  }
}

/** What a passage prints, for telling whether an edit changed it. Saved and published text differ in how they are stored. */
const signature = (content: readonly Inline[]) => JSON.stringify(itemsOf(content).map(item => (item.k === 'node' ? nodeKey(item.node) : item.k === 'text' ? item.text : item.k === 'open' ? { style: item.command } : 0)));

/** The paper's own formulas build with its own macros. Any other, written in a chat, is held to the commands every paper has. */
function trustedFormulas(original: FullText): FormulaWriter {
  const own = new Set<string>();
  const collect = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ('tex' in value && typeof value.tex === 'string') own.add(value.tex);
    for (const child of Object.values(value)) collect(child);
  };
  collect([original.title, original.abstract, original.body, original.notes]);
  return tex => (own.has(tex) || printableMath(tex, undefined) ? tex.trim().replace(/\n\s*\n/g, '\n') : null);
}

/** New blocks, such as an explanation, in the paper's own headings and lists; null when one has no such form. */
function writeBlocks(blocks: readonly Block[], formula: FormulaWriter, depth = 0): string | null {
  const prose = (content: readonly Inline[]) => write(content, [], formula, false)?.join('') ?? null;
  const written = blocks.map((block): string | null => {
    if (block.t === 'p') return prose(block.children);
    if (block.t === 'heading') {
      const title = prose(block.children);
      return title === null ? null : `\\${headingCommand(Math.floor(block.level) - 2)}*{${title}}`;
    }
    if (block.t === 'equation') {
      const tex = block.tex ? formula(block.tex) : null;
      return tex === null ? null : `\\[\n${tex}\n\\]`;
    }
    if (block.t !== 'list' || depth >= MAX_LIST_DEPTH) return null;
    const items = block.items.map((item, index) => {
      const nested = block.itemBlocks?.[index];
      return nested?.length ? writeBlocks(nested, formula, depth + 1) : prose(item);
    });
    if (!items.length || items.includes(null)) return null;
    const environment = block.ordered ? 'enumerate' : 'itemize';
    return `\\begin{${environment}}\n${items.map(item => `\\item{} ${item}`).join('\n')}\n\\end{${environment}}`;
  });
  return written.includes(null) ? null : written.join('\n\n');
}

/** The part of a run a passage replaces: from its first printed token to its last, groups whole. */
function regionOf(run: Place): SourceToken[] {
  let tokens = run.tokens;
  // A line break at either end stands between two passages and belongs to neither.
  const prints = (token: SourceToken) => token.kind === 'word' || (token.kind === 'atom' && token.text !== 'break');
  let first = tokens.findIndex(token => prints(token) || token.kind === 'open');
  let last = tokens.findLastIndex(token => prints(token) || token.kind === 'close');
  if (first < 0) return [];
  tokens = tokens.slice(first, last + 1);
  tokens = balanced(tokens);
  first = tokens.findIndex(prints);
  last = tokens.findLastIndex(prints);
  return first < 0 || last < first ? [] : tokens;
}

/** Where a new block can go before a run: ahead of the command it belongs to. */
const headOf = (run: Place, region: readonly SourceToken[]) => (run.owner ? run.ownerStart : region[0]?.start ?? run.start);

/** Passages changed from which a version is one of the whole paper, and how many of its marked blocks must be the paper's. */
const REWORKED = 20;
const SAME_MARKS = 0.8;
/** Marked blocks below which nothing shows that the two are the same paper. */
const ENOUGH_MARKS = 5;

/** What a block holds that no translation changes: its formulas, citations and links. */
function marksOf(block: Block): string {
  const found: string[] = [];
  const collect = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ('tex' in value && typeof value.tex === 'string') found.push(value.tex.trim());
    else if ('target' in value && typeof value.target === 'string') found.push(value.target);
    else if ('href' in value && typeof value.href === 'string') found.push(value.href);
    else for (const child of Object.values(value)) collect(child);
  };
  collect(block);
  return found.sort().join('\n');
}

export function planTemplate(original: FullText, edited: FullText, paperTitle: string, files: readonly SourceFile[], root: string): TemplatePlan {
  const formula = trustedFormulas(original);
  const { runs, displays } = scanSource(files, root);
  const title: Inline[] = [{ t: 'text', text: paperTitle }];
  const passages: Passage[] = [
    { id: 'title', content: original.title?.children ?? title, kind: 'title' },
    ...original.abstract.flatMap((block, index) => passagesOf(block, abstractPassage(original, index))),
    ...original.body.flatMap((block, index) => passagesOf(block, bodyPassage(original, index))),
    ...original.notes.map((note): Passage => ({ id: note.id, content: note.content, kind: 'note' })),
  ];
  const now = new Map<string, readonly Inline[]>([['title', edited.title?.children ?? original.title?.children ?? title]]);
  const known = new Set<string>();
  original.abstract.forEach((_, index) => known.add(abstractPassage(original, index)));
  original.body.forEach((_, index) => known.add(bodyPassage(original, index)));
  const added: { id: string; blocks: Block[]; before: string | null; after: string | null }[] = [];
  const missed: string[] = [];
  const kept = new Set<string>();
  let moved = false;
  const marks = { all: 0, same: 0 };
  for (const [was, blocks, name] of [[original.abstract, edited.abstract, abstractPassage], [original.body, edited.body, bodyPassage]] as const) {
    const published = new Map(was.map((block, index) => [name(original, index), block]));
    let previous: string | null = null;
    blocks.forEach((block, index) => {
      const id = name(edited, index);
      if (known.has(id)) {
        kept.add(id);
        const before = published.get(id);
        if (before?.t !== block.t) moved = true;
        const mark = before ? marksOf(before) : '';
        if (mark) {
          marks.all += 1;
          if (mark === marksOf(block)) marks.same += 1;
        }
        for (const passage of passagesOf(block, id)) now.set(passage.id, passage.content);
        for (const addition of added) if (addition.before === null && addition.after !== id) addition.before = id;
        previous = id;
        return;
      }
      const last = added.at(-1);
      if (last && last.after === previous && last.before === null) last.blocks.push(block);
      else added.push({ id, blocks: [block], before: null, after: previous });
    });
  }
  for (const id of known) if (!kept.has(id)) missed.push(id);
  for (const note of edited.notes) now.set(note.id, note.content);

  const places = locate(passages, runs, displays, files);
  const edits: TemplateEdit[] = [];
  let changed = 0;
  passages.forEach((passage, index) => {
    const content = now.get(passage.id);
    if (!content || signature(content) === signature(passage.content)) return;
    changed += 1;
    const written = rewritten(passage, content, places[index]);
    if (written) edits.push(...written);
    else missed.push(passage.id);
  });
  for (const addition of added) {
    changed += 1;
    const edit = insertion(addition);
    if (edit) edits.push(edit);
    else missed.push(addition.id);
  }
  // Passages are known by their place. If the paper was published again since this version was made,
  // each could be written over its neighbour: a version of the whole paper still has its formulas
  // and citations where the paper has them.
  if (moved || (changed >= REWORKED && (marks.all < ENOUGH_MARKS || marks.same < marks.all * SAME_MARKS))) return { edits: [], missed, changed };
  // A note inside a passage that could not keep it: neither is touched.
  const clash = new Set<TemplateEdit>();
  for (const outer of edits) {
    for (const inner of edits) {
      if (inner === outer || inner.file !== outer.file || inner.start < outer.start || inner.start >= outer.end) continue;
      if (!outer.pieces.some(piece => typeof piece !== 'string' && piece.start <= inner.start && piece.end >= inner.end)) clash.add(outer).add(inner);
    }
  }
  missed.push(...[...clash].map(edit => edit.id));
  return { edits: edits.filter(edit => !clash.has(edit)), missed, changed };

  function rewritten(passage: Passage, content: readonly Inline[], place: Place | undefined): TemplateEdit[] | null {
    const split = splitLabel(passage.content);
    if (!place) return byClass(passage) ? [] : null;
    if (!place.labelled) {
      const edit = rewrite(passage.id, passage.content, content, place);
      return edit && [edit];
    }
    const next = splitLabel(content);
    if (!split || !next) return null;
    const edit = rewrite(passage.id, split.rest, next.rest, place);
    if (!edit) return null;
    const head = runs[place.first - 1];
    if (head?.owner !== 'label' || head.file !== place.file) return [edit];
    const typed = wordsIn(head.tokens);
    if (!typed.length) return [edit];
    for (const [was, is] of [[labelName(split.label), labelName(next.label)], [split.label, next.label]] as const) {
      if (!was || !is || likeness(typedWords(was), typed) < 0.7) continue;
      const name = rewrite(`${passage.id}:label`, was, is, { ...head, first: place.first - 1, last: place.first - 1, labelled: false });
      if (name) return [edit, name];
    }
    return null;
  }

  /** "Lemma 3.", "Acknowledgments": words the class writes by itself, as it does "Figure 1". */
  function byClass(passage: Passage) {
    const list = words(printedText(passage.content));
    return list.length <= 3 && /^(?:acknowledge?ments?|contents|table|remark|proof|theorem|lemma|proposition|corollary|definition|example|observation|claim|conjecture|index|references|abstract|appendix|appendices)$/.test(list[0] ?? '');
  }

  function rewrite(id: string, was: readonly Inline[], content: readonly Inline[], run: Place): TemplateEdit | null {
    const region = regionOf(run);
    if (!region.length) return null;
    const { content: text } = files[run.file];
    const seen = seenOf(was);
    const pairs = align(seen.flatMap(item => ('word' in item ? [item.word] : [])), region.flatMap(token => (token.kind === 'word' ? [token.text] : [])));
    const groups = groupsOf(seen, pairs, region, text, run.start, run.end);
    const first = region[0].start;
    const last = region[region.length - 1].end;
    // A label or a spacing command inside the passage prints nothing, but the paper still needs it.
    let depth = 0;
    const silent: Piece[] = [];
    for (const token of region) {
      if (token.kind === 'open') depth += 1;
      else if (token.kind === 'close') depth -= 1;
      else if (token.kind === 'quiet' && (token.text === 'label' || token.text === 'hypertarget' || (!depth && token.text === 'font'))
        && !groups.some(group => token.start >= group.slice.start && token.end <= group.slice.end)) silent.push({ start: token.start, end: token.end }, token.text === 'font' ? ' ' : token.text === 'hypertarget' ? '{}' : '');
    }
    // Punctuation at either end is replaced only when the passage had it: after a formula it may belong to the text around.
    const printed = printedText(was);
    const leading = /^\s*[\p{P}\p{S}]/u.test(printed) ? /(?:\\[%#&_$]|[^\s\p{L}\p{N}\\{}$&])+[ \t]*$/u.exec(text.slice(run.start, first))?.[0].length ?? 0 : 0;
    const trailing = /[\p{P}\p{S}]\s*$/u.test(printed) ? /^[ \t]*(?:\\[%#&_$]|[^\s\p{L}\p{N}\\{}$&%])+/u.exec(text.slice(last, run.end))?.[0].length ?? 0 : 0;
    const pieces = write(content, groups, formula, false);
    const plain = write(content, groups, formula, true);
    if (!pieces) return null;
    // Inside an optional argument a bracket would end it.
    const wrap = (inner: Piece[]) => (/^(?:label|subfloat|subfigure)$/.test(run.owner) ? ['{', ...silent, ...inner, '}'] : [...silent, ...inner]);
    return { id, file: run.file, start: first - leading, end: last + trailing, pieces: wrap(pieces), plain: plain && wrap(plain) };
  }

  /** The nearest block that way with a place of its own: LaTeX moves figures and tables wherever they fit. */
  function neighbour(name: string | null, step: 1 | -1): { block: Block; place: Place | undefined } | null {
    for (const [blocks, nameOf] of [[original.abstract, abstractPassage], [original.body, bodyPassage]] as const) {
      let index = name === null ? -1 : blocks.findIndex((_, at) => nameOf(original, at) === name);
      if (index < 0) continue;
      while (blocks[index]?.t === 'figure' || blocks[index]?.t === 'table') index += step;
      const block = blocks[index];
      if (!block) return null;
      const ids = passagesOf(block, nameOf(original, index)).map(passage => passage.id);
      const id = step > 0 ? ids[0] : ids.at(-1);
      return { block, place: places[passages.findIndex(passage => passage.id === id)] };
    }
    return null;
  }

  function insertion({ id, blocks, before, after }: { id: string; blocks: Block[]; before: string | null; after: string | null }): TemplateEdit | null {
    const body = writeBlocks(blocks, formula);
    if (body === null) return null;
    const latex = `\n\n${body}\n\n`;
    const next = neighbour(before, 1);
    const previous = neighbour(after, -1);
    const at = ({ file }: Place, point: number): TemplateEdit => ({ id, file, start: point, end: point, pieces: [latex], plain: [latex] });
    const head = (place: Place) => at(place, headOf(place, regionOf(place)));
    if (next?.place && !next.place.depth) return head(next.place);
    const last = previous?.block.t === 'p' && previous.place && !previous.place.owner ? previous.place : null;
    const together = last?.outer && next?.place && last.file === next.place.file && last.outer[0] === next.place.outer?.[0];
    if (last && (!last.depth || !next?.place || together)) return at(last, last.end);
    // Around a theorem or a list, never inside: unless the environment holds more of the article on that side.
    const alone = ({ file }: Place, from: number, to: number) => !places.some(place => place?.file === file && place.start >= from && place.start < to);
    if (next?.place?.outer && alone(next.place, next.place.outer[0], next.place.start)) return at(next.place, next.place.outer[0]);
    if (previous?.place?.outer && alone(previous.place, previous.place.end, previous.place.outer[1])) return at(previous.place, previous.place.outer[1]);
    return next?.place && next.block.t !== 'list' ? head(next.place) : null;
  }
}

export type WrittenEdit = { id: string; path: string; firstLine: number; lastLine: number };

/** The files with their edits in place, and the lines each edit ended up on. */
export function applyTemplate(files: readonly SourceFile[], edits: readonly TemplateEdit[], plain: ReadonlySet<string> = new Set(), kept: ReadonlySet<string> = new Set()): { files: SourceFile[]; written: WrittenEdit[] } | null {
  const written: WrittenEdit[] = [];
  const changed: SourceFile[] = [];
  for (const [index, file] of files.entries()) {
    const mine = edits.filter(edit => edit.file === index && !kept.has(edit.id)).sort((a, b) => a.start - b.start || b.end - a.end);
    if (!mine.length) continue;
    const used = new Set<TemplateEdit>();
    let out = '';
    let line = 1;
    const emit = (text: string, typed = false) => {
      if (!text) return;
      // `\noindent` and a word after it would read as one command.
      if (/^[A-Za-z]/.test(text) && /\\[A-Za-z@]+$/.test(out)) out += ' ';
      // After `\item`, `\\` or `\begin{theorem}`, a bracket or an asterisk that starts the words would be read as an option.
      if (typed && /^\s*[[*]/.test(text) && /\\(?:\\|begin(?:\{[^{}]*\})+|[A-Za-z@]+)\s*$/.test(out)) out += '{}';
      for (const char of text) if (char === '\n') line += 1;
      out += text;
    };
    const render = (start: number, end: number, inside: TemplateEdit | null) => {
      let at = start;
      for (const edit of mine) {
        if (edit === inside || used.has(edit) || edit.start < at || edit.end > end || edit.start < start) continue;
        if (inside && edit.start === inside.start && edit.end === inside.end) continue;
        emit(file.content.slice(at, edit.start));
        used.add(edit);
        const firstLine = line;
        for (const piece of (plain.has(edit.id) && edit.plain) || edit.pieces) {
          if (typeof piece === 'string') emit(piece, true);
          else render(piece.start, piece.end, edit);
        }
        written.push({ id: edit.id, path: file.path, firstLine, lastLine: line });
        at = edit.end;
      }
      emit(file.content.slice(at, end));
    };
    render(0, file.content.length, null);
    // Two passages that claim the same words cannot both be right.
    if (used.size !== mine.length) return null;
    changed.push({ path: file.path, content: out });
  }
  return { files: changed, written };
}
