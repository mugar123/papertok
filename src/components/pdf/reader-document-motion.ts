import { readerContent } from './reader-content.ts';
import { EASE_OUT, MOTION_BASE_S, MOTION_FAST_S } from '../../utils/motion-curves.ts';
import { afterFirstPaint } from '../../utils/start-on-first-frame.ts';
import type { FullText } from '../../utils/full-text.ts';

const textOf = (element: HTMLElement) => (element.textContent ?? '').replace(/\s+/g, ' ').trim();
const contentOf = (text: string, marks?: string[]) => marks ? [text, ...marks].join('\u0000') : text;
const ANCHOR_INSET = 8;

function blocks(root: HTMLElement) {
  const all = [...root.querySelectorAll<HTMLElement>('[data-passage]')];
  // In document order a parent's first nested passage is its immediate successor.
  return all.filter((element, index) => !all[index + 1] || !element.contains(all[index + 1]));
}

function passageHeadings(all: HTMLElement[]) {
  const headings: { index: number; tag: string }[] = [];
  all.forEach((element, index) => {
    if (/^h[1-6]$/.test(element.localName)) headings.push({ index, tag: element.localName });
  });
  return headings;
}

function firstBelow(all: HTMLElement[], top: number) {
  let low = 0;
  let high = all.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (all[middle].getBoundingClientRect().bottom <= top) low = middle + 1;
    else high = middle;
  }
  return low;
}

export type ReaderDocumentSnapshot = {
  text: string;
  passage: string | undefined;
  offset: number;
  height: number;
  top: number;
  content: Set<string>;
  ordered: string[];
  headings: ReturnType<typeof passageHeadings>;
  index: number;
  fading: Map<number, number>;
  /** How many boxes that are not passages (a figure without a caption) stand between each passage and the one before it. */
  between: number[];
};

export type ReaderDocumentTransition = 'instant' | 'switch' | 'revision' | 'revert';

/**
 * A revision's ink (paper-reader.css): the last staggered paragraph starts 200ms in and is written
 * over 420ms. Its masks and attributes are taken off once that is over, whether or not animation
 * events arrived.
 */
const REVISION_INK_MS = 800;
/** What a revision's figure, equation or table fades in from: the faint ink its prose is written over. */
const REVISION_FAINT = 0.2;
const COMPARISON_INK = 0.8;

/** Undo's marks, a restored passage's wash and a closed gap's seam: held 200ms, then gone over 700ms (full-text-article.css). */
const UNDO_MARK_MS = 900;

/**
 * Undo's motion is for the version it restores, in the paper where Undo was pressed: a build, by
 * its id, or the published original when it restores no build. Any other document arrives at once,
 * so a version read later (another paper's, one opened from an older change) is never presented
 * as restored.
 */
export function undoTransition(transition: ReaderDocumentTransition, doc: Pick<FullText, 'source' | 'sourceUrl'> | null | undefined,
  restoring: { paper: string; build: string | null } | null, paper: string | undefined): ReaderDocumentTransition {
  if (transition !== 'revert') return transition;
  if (!doc || !restoring || restoring.paper !== paper) return 'instant';
  const restored = restoring.build === null ? doc.source !== 'editor' : doc.sourceUrl === `papertok-editor://${restoring.build}`;
  return restored ? 'revert' : 'instant';
}

export function captureReaderDocument(root: HTMLElement, measure = true): ReaderDocumentSnapshot {
  return captureReaderPlace(root, measure)();
}

/**
 * What `captureReaderDocument` captures, in two steps: what is measured (the place read and the fades
 * under way) now, and what the text holds (every passage's words, and what stands between them) when
 * the returned function is first called, which must be before the text changes. A Reader that leaves
 * its text for the PDF and comes back to the same text never needs the second step, which reads every
 * passage of a long paper.
 */
export function captureReaderPlace(root: HTMLElement, measure = true): () => ReaderDocumentSnapshot {
  const content = readerContent(root);
  const all = blocks(content);
  const scrollTop = root.scrollTop;
  const top = measure && scrollTop > 0 ? root.getBoundingClientRect().top : 0;
  const index = measure && scrollTop > 0 ? firstBelow(all, top + ANCHOR_INSET) : -1;
  const anchor = all[index];
  const box = anchor?.getBoundingClientRect();
  const place = {
    text: anchor ? textOf(anchor) : '', passage: anchor?.dataset.passage,
    offset: box ? box.top - top : 0, height: box?.height ?? 0,
    top: scrollTop, index: anchor ? index : -1,
    fading: new Map(all.flatMap((element, i) => element.dataset.revisionReveal === 'fade' ? [[i, Number(getComputedStyle(element).opacity)]] : [])),
  };
  let snapshot: ReaderDocumentSnapshot | null = null;
  return () => {
    if (snapshot) return snapshot;
    const marks = new Map<Element, string[]>();
    for (const mark of content.querySelectorAll<HTMLElement>('[data-source-passage]')) {
      const owner = mark.closest('[data-passage]');
      if (!owner) continue;
      const tokens = marks.get(owner);
      if (tokens) tokens.push(mark.dataset.sourcePassage!);
      else marks.set(owner, [mark.dataset.sourcePassage!]);
    }
    const ordered = all.map(textOf);
    snapshot = {
      ...place, ordered, headings: place.index >= 0 ? passageHeadings(all) : [],
      content: new Set(ordered.map((text, i) => contentOf(text, marks.get(all[i])))),
      between: all.map((element, i) => i === 0 ? 0 : boxesFrom(all[i - 1], element).length - 2),
    };
    return snapshot;
  };
}

function correspondingPassage(all: HTMLElement[], before: ReaderDocumentSnapshot) {
  if (!before.headings.length) return undefined;
  const headings = passageHeadings(all);
  if (headings.length !== before.headings.length || headings.some(({ tag }, i) => tag !== before.headings[i].tag)) return undefined;

  const section = before.headings.findLastIndex(heading => heading.index <= before.index);
  // The passages before the first heading form the preface in both documents.
  const oldHeading = before.headings[section]?.index ?? -1;
  const heading = headings[section]?.index ?? -1;
  if (before.index === oldHeading) return all[heading];
  const first = heading + 1;
  const last = (headings[section + 1]?.index ?? all.length) - 1;
  if (last < first) return all[Math.max(0, heading)];

  const oldFirst = oldHeading + 1;
  const oldLast = (before.headings[section + 1]?.index ?? before.ordered.length) - 1;
  const fraction = oldLast === oldFirst ? 0 : (before.index - oldFirst) / (oldLast - oldFirst);
  return all[first + Math.round(fraction * (last - first))];
}

function restoreAnchor(root: HTMLElement, all: HTMLElement[], before: ReaderDocumentSnapshot, comparison: boolean) {
  const texts = all.map(textOf);
  const positions = new Map<string, number | null>();
  const oldPositions = new Map<string, number | null>();
  texts.forEach((text, index) => positions.set(text, positions.has(text) ? null : index));
  before.ordered.forEach((text, index) => oldPositions.set(text, oldPositions.has(text) ? null : index));
  const exact = positions.get(before.text);
  let anchor = exact != null ? all[exact] : undefined;
  // The original and converted source can use different paragraph IDs. Unchanged neighbours
  // locate a translated paragraph even when the sections around it have moved.
  for (let distance = 1; !anchor && distance < before.ordered.length; distance++) {
    for (const index of [before.index - distance, before.index + distance]) {
      const text = before.ordered[index];
      if (!text || oldPositions.get(text) == null) continue;
      const position = positions.get(text);
      if (position == null) continue;
      const target = position + before.index - index;
      if (target >= 0 && target < all.length) { anchor = all[target]; break; }
    }
  }
  // A passage that kept its ID and its words is the same passage, even when repeated text hid it above.
  anchor ??= all.find((element, index) => element.dataset.passage === before.passage && texts[index] === before.text);
  anchor ??= correspondingPassage(all, before);
  anchor ??= all.find(element => element.dataset.passage === before.passage);
  anchor ??= before.index >= 0 ? all[Math.min(before.index, all.length - 1)] : undefined;
  if (!anchor) return;
  const box = anchor.getBoundingClientRect();
  // When the paragraph straddling the top edge changes length, keep the same fraction
  // read. Reserve the same inset in both versions so the reverse switch finds it too.
  const scale = comparison && before.offset < 0 && before.height > ANCHOR_INSET && textOf(anchor) !== before.text
    ? Math.max(0, box.height - ANCHOR_INSET) / (before.height - ANCHOR_INSET) : 1;
  root.scrollTop += box.top - root.getBoundingClientRect().top - before.offset * scale;
}

/** A gap in view that Undo closed by taking text out, drawn by a passage beside it, `top` px from that passage's top. */
type Seam = { host: HTMLElement; top: number };

/** A passage that clips what overflows it (an equation) cannot draw a seam outside its own box. */
const clips = (element: HTMLElement) => !['', 'visible'].includes(getComputedStyle(element).overflowY);

/** The outermost boxes of two passages that do not hold each other: a caption's figure, an item's list. */
function outerBoxes(upper: HTMLElement, lower: HTMLElement): [HTMLElement, HTMLElement] {
  let above = upper;
  while (above.parentElement && !above.parentElement.contains(lower)) above = above.parentElement;
  let below = lower;
  while (below.parentElement && !below.parentElement.contains(upper)) below = below.parentElement;
  return [above, below];
}

/** The boxes the article draws from one passage's outermost box to the next one's, both included. */
function boxesFrom(upper: HTMLElement, lower: HTMLElement) {
  const [above, below] = outerBoxes(upper, lower);
  const boxes = [above];
  for (let box = above.nextElementSibling; box && box !== below; box = box.nextElementSibling) {
    if (box instanceof HTMLElement) boxes.push(box);
  }
  boxes.push(below);
  return boxes;
}

/**
 * The two boxes around the place text was taken from: past `skip` boxes that are not passages,
 * as many as stood before that text in the earlier document. At either end of the passages it is
 * the nearest box drawn beyond the one that is left, inside the document on screen.
 */
function closedGap(content: HTMLElement, previous: HTMLElement | undefined, next: HTMLElement | undefined, skip: number) {
  if (previous && next) {
    const boxes = boxesFrom(previous, next);
    return skip + 1 < boxes.length ? { above: boxes[skip], below: boxes[skip + 1] } : null;
  }
  for (let box: HTMLElement | null = next ?? previous ?? null; box && box !== content; box = box.parentElement) {
    const beyond = next ? box.previousElementSibling : box.nextElementSibling;
    if (beyond instanceof HTMLElement) return next ? { above: beyond, below: box } : { above: box, below: beyond };
  }
  return null;
}

/**
 * Where text that Undo took out was in view: each gap at which two passages that stood apart in
 * the earlier document now meet. Passages are placed in that document by their unique words, as
 * the reading anchor is; repeated or changed words place nothing, so a passage replaced in place
 * leaves no seam. Only the viewport is read. The seam lies halfway across the free space between
 * the boxes the article draws around that place (a figure's whole box, its image and caption
 * included), drawn by the box after it, or by the one before when that one clips.
 */
function removalSeams(content: HTMLElement, all: HTMLElement[], before: ReaderDocumentSnapshot, top: number, bottom: number): Seam[] {
  if (!all.length || !before.ordered.length) return [];
  const earlier = new Map<string, number | null>();
  before.ordered.forEach((text, index) => earlier.set(text, earlier.has(text) ? null : index));
  const places = new Map<number, number | null>();
  // At either end, a removal can leave a seam if two painted boxes still bound its gap.
  const place = (index: number) => {
    if (index < 0) return -1;
    if (index >= all.length) return before.ordered.length;
    if (!places.has(index)) places.set(index, earlier.get(textOf(all[index])) ?? null);
    return places.get(index) ?? null;
  };
  const seams: Seam[] = [];
  for (let index = firstBelow(all, top); index <= all.length; index++) {
    const previous: HTMLElement | undefined = all[index - 1];
    const next: HTMLElement | undefined = all[index];
    const from = place(index - 1);
    const to = place(index);
    const gap = from !== null && to !== null && to > from + 1 ? closedGap(content, previous, next, before.between[from + 1] ?? 0) : null;
    if (gap) {
      const upper = gap.above.getBoundingClientRect().bottom;
      const lower = gap.below.getBoundingClientRect().top;
      const middle = (upper + lower) / 2;
      const host = !clips(gap.below) ? gap.below : !clips(gap.above) ? gap.above : undefined;
      // The seam's 2px rule (full-text-article.css) needs that room, and lies centred in it.
      if (host && lower - upper >= 2 && middle >= top && middle <= bottom && !seams.some(seam => seam.host === host)) {
        seams.push({ host, top: middle - host.getBoundingClientRect().top - 1 });
      }
    }
    if (!next || next.getBoundingClientRect().top >= bottom) break;
  }
  return seams;
}

/** Final text geometry is committed once; only the ink reveals, never the line widths. */
export function replaceReaderDocument(root: HTMLElement, before: ReaderDocumentSnapshot, { transition, comparison = false }: {
  transition: ReaderDocumentTransition;
  /** Desktop Original / My version, including keyboard changes without animation. */
  comparison?: boolean;
}) {
  if (before.top === 0) {
    root.scrollTop = 0;
    if (transition === 'instant') return () => {};
  }
  const all = blocks(readerContent(root));
  if (before.top > 0 && before.index >= 0) restoreAnchor(root, all, before, comparison);
  if (transition === 'instant') return () => {};
  const { top, bottom } = root.getBoundingClientRect();
  const changed: { element: HTMLElement; index: number }[] = [];
  for (let index = before.top === 0 ? 0 : firstBelow(all, top); index < all.length; index++) {
    const element = all[index];
    const box = element.getBoundingClientRect();
    if (box.top >= bottom) break;
    if (box.bottom <= top) continue;
    const marks = Array.from(element.querySelectorAll<HTMLElement>('[data-source-passage]'), span => span.dataset.sourcePassage!);
    if (!before.content.has(contentOf(textOf(element), marks.length ? marks : undefined))) changed.push({ element, index });
  }
  // Text Undo only took out leaves no passage to wash; where it was in view, a seam marks the gap.
  const seams = transition === 'revert' ? removalSeams(readerContent(root), all, before, top, bottom) : [];
  if (changed.length === 0 && seams.length === 0) return () => {};
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const animations: Animation[] = [];
  let paragraph = 0;
  for (const { element, index } of changed) {
    const heading = element.matches('h1,h2,h3,h4,h5,h6');
    const prose = element.matches('p,li,blockquote,.ft-list');
    const fade = reduced || (transition === 'switch' || transition === 'revert') || (!heading && !prose);
    element.dataset.revisionReveal = fade ? 'fade' : heading ? 'heading' : 'sweep';
    if (!fade) {
      element.style.animationDelay = heading ? '0ms' : `${(Math.min(paragraph++, 4) + 1) * 40}ms`;
    } else if (typeof element.animate === 'function') {
      // What cannot be swept arrives with the prose around it: from the same faint ink, as it is written.
      const written = transition === 'revision' && !reduced;
      let opacity = written ? REVISION_FAINT : 0.75;
      if (transition === 'switch') {
        // Only carry legible, unfinished ink across a switch. The fade marker can outlive its animation.
        opacity = before.fading.get(index) ?? COMPARISON_INK;
        if (comparison && (opacity < COMPARISON_INK || opacity >= 1)) opacity = COMPARISON_INK;
      }
      const animation = element.animate([{ opacity }, { opacity: 1 }], written || (comparison && !reduced)
        ? { duration: 1_000 * MOTION_BASE_S, delay: 0, easing: `cubic-bezier(${EASE_OUT.join(',')})`, fill: 'backwards' }
        : { duration: 1_000 * MOTION_FAST_S, delay: 0, easing: 'linear', fill: 'backwards' });
      animation.pause();
      animations.push(animation);
    }
  }
  // Undo also marks each passage it restored with the Ink Wash, and each gap it closed with a seam
  // (full-text-article.css), both at rest on the first painted frame. A landing still on a marked
  // passage is replaced. The marks outlast the ink's cleanup, so they have their own clock.
  const restored = transition === 'revert' ? changed.map(({ element }) => element) : [];
  for (const element of restored) {
    element.removeAttribute('data-landed');
    element.dataset.restored = '';
  }
  for (const { host, top: at } of seams) {
    host.removeAttribute('data-landed');
    host.style.setProperty('--seam-top', `${at}px`);
    host.dataset.seam = '';
  }
  const unmark = () => {
    restored.forEach(element => { delete element.dataset.restored; });
    seams.forEach(({ host }) => {
      delete host.dataset.seam;
      host.style.removeProperty('--seam-top');
    });
  };
  const finish = () => {
    animations.forEach(animation => animation.cancel());
    changed.forEach(({ element }) => {
      delete element.dataset.revisionReveal;
      delete element.dataset.revisionRunning;
      element.style.removeProperty('animation-delay');
    });
  };
  let timer: ReturnType<typeof setTimeout>;
  let washTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = afterFirstPaint(() => {
    changed.forEach(({ element }) => { element.dataset.revisionRunning = ''; });
    animations.forEach(animation => animation.play());
    timer = setTimeout(finish, transition === 'revision' ? REVISION_INK_MS : 600);
    if (restored.length || seams.length) {
      restored.forEach(element => { element.dataset.restored = 'running'; });
      seams.forEach(({ host }) => { host.dataset.seam = 'running'; });
      washTimer = setTimeout(unmark, UNDO_MARK_MS + 100);
    }
  });
  return () => { stop(); clearTimeout(timer); clearTimeout(washTimer); finish(); unmark(); };
}
