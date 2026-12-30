import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { animate } from 'framer-motion';
import type { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import type { Paper } from '../../models/paper.ts';
import { missingAbstractNotice } from '../../utils/missing-abstract.ts';
import { EASE_OUT_QUAD } from '../../utils/motion-curves.ts';
import { sourceAttribution } from '../../utils/source-attribution.ts';
import ScientificText from '../scientific-text.ts';
import { Button } from '../ui/button.tsx';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { SourceAttribution } from '../ui/source-attribution.tsx';
import { FeedAbstractSkeleton } from './skeleton-card.tsx';

/**
 * Marks an abstract taller than its room and cuts it after a whole line. The
 * button that opens it covers the end of the room, so neither showing the
 * button nor cutting the text changes a size this observes.
 */
function trackAbstract(panel: HTMLDivElement) {
  const words = panel.querySelector<HTMLParagraphElement>(':scope > p');
  const button = panel.nextElementSibling;
  if (!words || !button) return undefined;
  const paragraphs = [...words.querySelectorAll('.pc-abstract-paragraph')];
  const boxes = new Map<Element, DOMRectReadOnly>();
  const box = (element: Element) => boxes.get(element) ?? new DOMRectReadOnly();
  const observer = new ResizeObserver(entries => {
    for (const { target, contentRect } of entries) boxes.set(target, contentRect);
    const room = box(panel).height;
    const clipped = box(words).height > room + 1;
    const shown = room - box(button).height;
    // Lines count from the last paragraph that starts in view: each one
    // begins below the paragraph before it and its own padding.
    let start = 0;
    let bottom = 0;
    for (const paragraph of paragraphs) {
      const { y, height } = box(paragraph);
      if (bottom + y > shown) break;
      start = bottom + y;
      bottom = start + height;
    }
    words.style.maskSize = clipped ? `100% calc(${start}px + round(down, ${shown - start + 0.5}px, 1lh))` : '';
    panel.toggleAttribute('data-clipped', clipped);
  });
  for (const element of [panel, words, button, ...paragraphs]) observer.observe(element);
  return () => observer.disconnect();
}

/** Selects the words alone, without the credit under them. */
function selectWords(region: HTMLElement) {
  const text = region.querySelector('p > .scientific-text');
  if (text) window.getSelection()?.selectAllChildren(text);
  return Boolean(text);
}

/**
 * The abstract of a desktop card. It opens in the room it already has: the
 * same region scrolls and takes the arrow keys, and nothing around it moves.
 */
export function DesktopAbstract({ paper, text, loading, status, visible, menu, heading: Heading }: {
  paper: Paper;
  /** Null when no source gave one. */
  text: string | null;
  /** A feed request may still supply it. */
  loading: boolean;
  /** What the live region says about that request. */
  status: string;
  visible: boolean;
  menu: ReturnType<ReturnType<typeof useDesktopMenu>>;
  heading: 'h2' | 'h3';
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  // Words that replace a wait arrive on their own. The others come with the
  // card, or take the place of words already there, and stay whole.
  const [{ current, late }, setWords] = useState({ current: text, late: false });
  if (text !== current) setWords({ current: text, late: !current });
  const region = useRef<HTMLDivElement | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const travel = useRef<AbortController | null>(null);
  const attach = useCallback((panel: HTMLDivElement | null) => {
    region.current = panel;
    return panel ? trackAbstract(panel) : undefined;
  }, []);
  useLayoutEffect(() => () => travel.current?.abort(), [text, visible]);

  // The click that opened it leaves the pointer on the button under the words.
  // Two fingers move them from there too, and the feed stays where it is.
  useEffect(() => {
    const box = region.current?.parentElement;
    if (!expanded || !box) return;
    const onWheel = (event: WheelEvent) => {
      const panel = region.current;
      if (!panel || event.ctrlKey || (event.target instanceof Node && panel.contains(event.target))) return;
      event.preventDefault();
      event.stopPropagation();
      panel.scrollTop += event.deltaY;
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    return () => box.removeEventListener('wheel', onWheel);
  }, [expanded, text]);

  const content = useMemo(() => {
    if (!text) return null;
    // Blank lines part the paragraphs of a plain abstract. Math and
    // publisher markup stay whole for the scientific-text parser.
    const paragraphs = /[\\$<]/.test(text) ? [] : text.trim().split(/\r?\n(?:[ \t]*\r?\n)+/);
    return paragraphs.length > 1 ? paragraphs.map((paragraph, index) => (
      <span key={index} className="pc-abstract-paragraph"><ScientificText>{paragraph}</ScientificText></span>
    )) : <ScientificText>{text}</ScientificText>;
  }, [text]);

  const close = () => {
    travel.current?.abort();
    if (region.current) region.current.scrollTop = 0;
    setExpanded(false);
  };

  /** Back to the first line, then closed. The reader's next gesture takes over. */
  const rewind = (panel: HTMLElement) => {
    travel.current?.abort();
    const controller = new AbortController();
    travel.current = controller;
    const { signal } = controller;
    const cancel = () => controller.abort();
    const motion = animate(panel.scrollTop, 0, {
      duration: 0.24,
      ease: EASE_OUT_QUAD,
      onUpdate: top => { panel.scrollTop = top; },
      onComplete: close,
    });
    signal.addEventListener('abort', () => motion.stop(), { once: true });
    for (const event of ['mousedown', 'keydown', 'wheel', 'copy']) {
      document.addEventListener(event, cancel, { signal, capture: true, passive: true });
    }
    window.addEventListener('blur', cancel, { signal });
  };

  const onToggle = (event: MouseEvent) => {
    const panel = region.current;
    if (!panel) return;
    if (!expanded) {
      setExpanded(true);
      panel.focus({ preventScroll: true });
      return;
    }
    toggle.current?.focus({ preventScroll: true });
    const still = event.detail === 0 || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (still || panel.scrollTop <= 0) close();
    else rewind(panel);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (expanded && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      toggle.current?.focus({ preventScroll: true });
      return;
    }
    if (event.target === region.current && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
      && event.key.toLowerCase() === 'a' && selectWords(region.current)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  // A triple click takes the whole abstract. Chrome would end the paragraph
  // at the first formula, where KaTeX's MathML copy sits out of flow.
  const onMouseDown = (event: MouseEvent<HTMLElement>) => {
    if (event.detail === 3 && event.button === 0 && !event.shiftKey && selectWords(event.currentTarget)) event.preventDefault();
  };

  const source = text ? sourceAttribution(paper) : null;
  const missing = missingAbstractNotice(paper);
  return (
    <div className="dpc-box dpc-abstract" data-late={late || undefined}>
      <Heading id={`${id}-title`}>Abstract</Heading>
      {text ? (
        <>
          <div key={text} ref={attach} id={id} className={expanded ? 'pc-abstract pc-abstract--open' : 'pc-abstract'}
            role="group" aria-labelledby={`${id}-title`} tabIndex={0} {...menu}
            onMouseDown={onMouseDown} onKeyDownCapture={onKeyDown}>
            <p>
              <span lang={paper.language} className="scientific-text">{content}</span>
              {source && (
                <SourceAttribution as="span" className="pc-abstract-source" lead={source.label} name={source.name} href={source.href} />
              )}
            </p>
          </div>
          <button ref={toggle} type="button" className="pc-abstract-toggle" aria-expanded={expanded} aria-controls={id}
            {...menu} onClick={onToggle} onKeyDownCapture={onKeyDown}>
            {expanded ? 'Show less' : 'Read full abstract'}
          </button>
        </>
      ) : loading ? <FeedAbstractSkeleton /> : (
        <div className="dpc-missing">
          <p className="pc-feed-missing">{missing.title}</p>
          <p>{missing.body}</p>
          {missing.publisher && (
            <Button variant="outline" size="sm" role="link" aria-label={`${missing.publisher.label} (opens in your browser)`}
              render={<a href={missing.publisher.url} target="_blank" rel="noopener noreferrer" />}>
              <ExternalLinkIcon size={14} aria-hidden="true" />{missing.publisher.label}
            </Button>
          )}
        </div>
      )}
      <span className="visually-hidden" role="status">{status}</span>
    </div>
  );
}
