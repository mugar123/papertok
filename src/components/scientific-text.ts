import type { MouseEvent, PropsWithChildren } from 'react';
import type { LatexChunk } from '../utils/latex.ts';

import { createElement, Fragment, memo, useEffect, useMemo, useReducer } from 'react';
import { displayProse, katexSource, splitLatexText } from '../utils/latex.ts';
import { getKatex, loadKatex } from '../utils/katex-loader.ts';

// Rendered formulas, by source. A card re-renders many times while it is
// arriving on screen (visibility, figures, settle, idle) and again whenever
// the queue behind it is re-ranked, and each of those renders used to run
// `katex.renderToString` for every formula on the card. Measured 2026-09-22 on the production bundle: a physics abstract
// paid it 5-7 times per snap, on the main thread, in the middle of the scroll
// animation. The markup for a given source never changes, so it is rendered
// once per session and read back after that. Bounded so a long session on a
// math-heavy feed cannot grow it without limit; clearing it only costs the
// next render what it used to cost every render.
const MAX_CACHED_FORMULAS = 2000;
const renderedFormulas = new Map<string, string | null>();

function renderFormula(katex: NonNullable<ReturnType<typeof getKatex>>, chunk: Extract<LatexChunk, { type: 'math' }>, note: boolean) {
  const tex = katexSource(chunk);
  // Keep readers' own words out of the session-wide cache, including \text{…}.
  const key = note ? null : `${chunk.display ? 'D' : 'I'}\u0000${tex}`;
  const cached = key ? renderedFormulas.get(key) : undefined;
  if (cached !== undefined) return cached;
  let html;
  try {
    html = katex.renderToString(tex, {
      displayMode: chunk.display,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      // An agent can include explicit dimensions such as \rule in a note.
      ...(note && { maxSize: 20 }),
    });
  } catch {
    html = null;
  }
  if (key) {
    if (renderedFormulas.size >= MAX_CACHED_FORMULAS) renderedFormulas.clear();
    renderedFormulas.set(key, html);
  }
  return html;
}

// A formula can be inside a row that opens the paper. Keep clicks here so
// the arrow keys can scroll a wide equation without leaving the note.
function focusFormula(event: MouseEvent<HTMLSpanElement>) {
  event.stopPropagation();
  const element = event.currentTarget;
  if (element.scrollWidth <= element.clientWidth) return;
  const selection = window.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  if (range && !element.contains(range.commonAncestorContainer)) return;
  element.focus({ preventScroll: true });
  // A click selects the entire formula on Mac. Keep it available for Copy.
  if (range && selection?.isCollapsed) {
    selection.removeAllRanges();
    selection.addRange(range);
  }
}

// Math renders through the on-demand KaTeX chunk (see utils/katex-loader.ts).
// Until it lands, the raw LaTeX source shows — readable, and replaced as soon
// as the chunk arrives, which the idle prefetch usually makes immediate.
// `unset`: for one formula of a paper's text, in TeX, what it reads as when KaTeX cannot set it. Its TeX
// is the article's own, with none of the markup that is cleaned out of a title or an abstract.
function ScientificText({ children, source = 'paper', unset }: PropsWithChildren<{ source?: 'paper' | 'note'; unset?: string }>) {
  const text = Array.isArray(children) ? children.join('') : children;
  // The title and the abstract both route through here, and the abstract can
  // run to a couple thousand characters -- re-walking it on every render (a
  // keystroke elsewhere on the card, a sibling re-rendering) bought nothing,
  // since `text` itself does not change between those renders. Both call
  // sites (`paper.title`, and `abstractText` which is `paper.abstract`
  // passed straight through) hand this a field read, not a value rebuilt
  // inline each render, so the memo actually has a stable key to test.
  const parts = useMemo(() => splitLatexText(text, unset === undefined ? source : 'note'), [text, source, unset]);
  const hasMath = parts.some(chunk => chunk.type !== 'text');
  const [, rerender] = useReducer(count => count + 1, 0);

  useEffect(() => {
    if (!hasMath || getKatex()) return undefined;
    let active = true;
    void loadKatex().then(loaded => {
      if (active && loaded) rerender();
    });
    return () => { active = false; };
  }, [hasMath]);

  const katex = getKatex();
  // Memoised as elements, not just as strings. React 19 compares
  // `dangerouslySetInnerHTML` by the identity of the `{ __html }` object and
  // re-assigns `innerHTML` whenever it sees a new one, even for the same
  // markup — so a fresh object per render meant the browser re-parsed and
  // rebuilt every formula's DOM on every render of the card, and the feed
  // re-laid out a card whose words had not changed. Keeping the same element
  // tree across renders is what makes those renders a no-op for the DOM.
  //
  // Each formula sits in one span that stays put while its source gives way
  // to KaTeX's markup. A browser translating the page (Chrome, Edge, Safari)
  // swaps the prose's text nodes for its own <font> elements, and React,
  // still holding the old nodes, throws when it removes one or inserts beside
  // one (facebook/react#11538). Inside a span that stays, the swap never
  // touches the prose. `translate="no"`: LaTeX and KaTeX's glyphs are not words.
  const renderedChunks = useMemo(() => parts.map((chunk, index) => {
    if (chunk.type === 'text') {
      return createElement(Fragment, { key: `text-${index}` }, source === 'note' ? chunk.value : displayProse(chunk.value));
    }

    const html = katex ? renderFormula(katex, chunk, source === 'note') : null;
    return createElement('span', { key: `math-${index}`, translate: 'no' }, html === null
      ? unset ?? chunk.raw
      : createElement('span', {
        className: source === 'note' ? (chunk.display ? 'note-equation' : 'note-math') : undefined,
        'data-tex': source === 'note' ? chunk.raw : undefined,
        onClick: source === 'note' ? focusFormula : undefined,
        dangerouslySetInnerHTML: { __html: html },
      }));
  }), [parts, katex, source, unset]);

  return createElement('span', { className: source === 'note' ? 'scientific-text note-text' : 'scientific-text' }, renderedChunks);
}

// A card re-renders for many reasons that do not touch its words; none of
// them should walk the text again or touch its DOM.
export default memo(ScientificText);
