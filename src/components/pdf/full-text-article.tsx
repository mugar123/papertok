import type { MouseEvent, ReactNode } from 'react';
import type { Block, Cell, FigureImage, FullText, Inline, Reference } from '../../utils/full-text.ts';
import { abstractPassage, blockInlines, bodyPassage, captionSearchText, isBuildAsset, plainText, referenceSearchTitle } from '../../utils/full-text.ts';
import { Fragment, lazy, Suspense, memo, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createSessionCache } from '../../utils/session-cache.ts';
import { getKatex, loadKatex } from '../../utils/katex-loader.ts';
import { getTemml, loadTemml, temmlMarkup } from '../../utils/temml-loader.ts';
import { safeDoiUrl } from '../../utils/external-url.ts';
import { getPaperKey, getPublicPaperPath } from '../../utils/public-navigation.ts';
import { useLanguage } from '../../context/language-context.tsx';
import { ReaderActiveContext } from '../../context/reader-close-context.ts';
import { prefetchReferencePaper, useCitedPaperKey, useReferencePaper } from './use-reference-paper.ts';
import { canCheckSubmission } from './figure-pdf-source.ts';
import { composeFigure, downloadFigureImage } from './figure-image.ts';
import { useNearFigure } from './use-near-figure.ts';
import { figurePageQuery, sourcePdfUrl } from '../../utils/figure-pdf-page.ts';
import { copyImage, copyText } from '../../utils/clipboard.ts';
import { selectedMathText } from './passage-clipboard.ts';
import { searchPaperDestination } from '../../utils/search-destinations.ts';
import { BookOpen } from '@phosphor-icons/react/dist/csr/BookOpen';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { FilePdf } from '@phosphor-icons/react/dist/csr/FilePdf';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Info } from '@phosphor-icons/react/dist/csr/Info';
import { Quotes } from '@phosphor-icons/react/dist/csr/Quotes';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { useCopyNotice } from '../ui/use-copy-notice.ts';
import { Button } from '../ui/button.tsx';
import { ReaderLink } from './reader-link.tsx';
import { holdPreviews, readerLinkAt, readerLinks, readerPlace, saveReaderPlace, scrollToPlace } from './reader-place.ts';
import { authorDisplayName, authorExplorerPath } from '../../utils/explorer-paths.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { PaperEntityMenu } from '../feed/paper-entity-menu.tsx';
import { buttonVariants } from '../ui/button-variants.ts';
import { isDesktop } from '../../services/desktop.ts';
import { Popover, PopoverClose, PopoverPopup, PopoverPortal, PopoverPositioner, PopoverTitle } from '../ui/popover.tsx';
import { knownCitationCount, type Paper } from '../../models/paper.ts';
import { isPlaceholderAuthorName } from '../../services/paper-builder.ts';
import { isPlaceholderPaperTitle } from '../../utils/paper-display-title.ts';
import { hasUsableAIAbstract } from '../../utils/ai-explanation-access.ts';
import { PaperByline } from './paper-byline.tsx';
import { blockRuns, layOutAround, type BlockRun } from './article-groups.ts';
import { anchor, ArticleSourceContext, landOn } from './article-places.ts';
import { useScrollFrame } from './use-scroll-frame.ts';
import useIsPhone from '../../hooks/use-is-phone.ts';
import { Drawer, DrawerClose, DrawerContent, DrawerHandle, DrawerTitle } from '../ui/drawer.tsx';
import '../feed/skeleton-card.css';
import './full-text-article.css';
import { NewTabHint } from './new-tab-hint.tsx';
import { startOnFirstFrame } from '../../utils/start-on-first-frame.ts';
import { useReducedMotion } from 'framer-motion';
import { useHeightSettle } from '../../hooks/use-height-settle.ts';


// Never navigates: a fragment in the address bar would fight useOverlayHistory for Back.
function jumpTo(event: MouseEvent<HTMLAnchorElement>) {
  event.preventDefault();
  const id = event.currentTarget.getAttribute('href')!.slice(1);
  const element = event.currentTarget.closest('.ft-article')?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
  if (!element) return;
  layOutAround(element, element.closest('.ft-scroll')?.clientHeight || window.innerHeight);
  landOn(element, element.offsetHeight > window.innerHeight * 0.8 ? 'start' : 'center');
}

// The Electron reader and the editor use the same MathML for annotation anchors.
const drawsMathml = isDesktop() || (typeof CSS !== 'undefined' && CSS.supports('font', '-apple-system-body'));
const mathReady = () => (drawsMathml ? getTemml() : getKatex()) !== null;
const loadMath = () => (drawsMathml ? loadTemml() : loadKatex());

// Keyed by the number of the paper's macro dictionary (`macroId`), not by its text: a dictionary of
// 150 macros in every key left room for about 145 formulas, and a long paper typeset them again and again.
const renderedFormulas = createSessionCache<string | null>({
  maxEntries: 2000,
  budget: { limit: 2 * 1024 * 1024, measure: (html, key) => key.length + (html?.length ?? 0) },
});
const macroIds = createSessionCache<number>({ maxEntries: 256 });
const knownMacroIds = new WeakMap<Record<string, string>, number>();
let lastMacroId = 0;

/**
 * A number for what `macros` defines, the same for equal dictionaries; 0 for none. Numbers are never
 * used again, so a dictionary forgotten by `macroIds` can only miss its formulas, not find another's.
 */
function macroId(macros?: Record<string, string>): number {
  if (!macros) return 0;
  const known = knownMacroIds.get(macros);
  if (known !== undefined) return known;
  const names = Object.keys(macros).sort();
  let id = 0;
  if (names.length) {
    // JSON keeps two different maps apart whatever characters a macro body holds.
    const text = JSON.stringify(names.map(name => [name, macros[name]]));
    id = macroIds.get(text) ?? ++lastMacroId;
    macroIds.set(text, id);
  }
  knownMacroIds.set(macros, id);
  return id;
}

function formulaHtml(tex: string | undefined, display: boolean, macros?: Record<string, string>) {
  if (!tex || !mathReady()) return null;
  const key = JSON.stringify([display, macroId(macros), tex]);
  const cached = renderedFormulas.get(key);
  if (cached !== undefined) return cached;
  let html: string | null;
  try {
    html = drawsMathml
      ? temmlMarkup(getTemml()!, tex, display, macros ? { ...macros } : undefined)
      : getKatex()!.renderToString(tex, {
        displayMode: display,
        throwOnError: true,
        strict: 'ignore',
        trust: false,
        ...(macros ? { macros: { ...macros } } : {}),
      });
  } catch {
    html = null;
  }
  renderedFormulas.set(key, html);
  return html;
}

// Formulas drawn before their renderer arrived are drawn again once it has.
const mathListeners = new Set<() => void>();
const subscribeMath = (listener: () => void) => {
  mathListeners.add(listener);
  return () => { mathListeners.delete(listener); };
};

/**
 * Display formulas waiting to be typeset, watched per scroller. Against the window (no `root`) the
 * reader's scroller clipped a formula before the margin applied, so each was typeset only once it was
 * already in view: it changed under the eyes, and the change woke the highlights' painter, while the
 * text scrolled. Against its own scroller the margin holds, and the formula is ready before it shows.
 */
const formulaWatches = new Map<Element | null, { observer: IntersectionObserver; waiting: Map<Element, () => void> }>();

function observeFormula(element: Element, reveal: () => void) {
  const root = element.closest('.ft-scroll');
  let watch = formulaWatches.get(root);
  if (!watch) {
    const waiting = new Map<Element, () => void>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        waiting.get(entry.target)?.();
        waiting.delete(entry.target);
        observer.unobserve(entry.target);
      }
    }, { root, rootMargin: '600px 0px' });
    watch = { observer, waiting };
    formulaWatches.set(root, watch);
  }
  const { observer, waiting } = watch;
  waiting.set(element, reveal);
  observer.observe(element);
  return () => {
    waiting.delete(element);
    observer.unobserve(element);
    if (waiting.size === 0) {
      observer.disconnect();
      if (formulaWatches.get(root) === watch) formulaWatches.delete(root);
    }
  };
}

/**
 * In the Mac app a native inline formula is a scroll box (full-text-article.css) only when it is wider
 * than its line: WebKit paints each scroll box apart, and the thousands of short formulas of a long
 * paper, each one a scroll box, nearly doubled what painting a jump in the text cost. Measured as
 * formulas mount, all in one pass before the frame is painted, and again, at most once a frame, when
 * the text's width or its fonts change. The web keeps every such formula a scroll box, unmeasured.
 */
function markWide(formulas: Iterable<HTMLElement>) {
  // A scrollWidth read inside a skipped paragraph forces Chromium to lay it out.
  // Leave those formulas alone until the paragraph approaches the viewport.
  const measured = [...formulas]
    .filter(formula => formula.isConnected && formula.checkVisibility?.({ contentVisibilityAuto: true }) !== false)
    .map(formula => [formula, formula.scrollWidth > formula.clientWidth] as const);
  for (const [formula, wide] of measured) formula.toggleAttribute('data-wide', wide);
}

const unmeasured = new Set<HTMLElement>();

function measureWhenMounted(formula: HTMLElement) {
  if (unmeasured.size === 0) {
    queueMicrotask(() => {
      const formulas = [...unmeasured];
      unmeasured.clear();
      markWide(formulas);
    });
  }
  unmeasured.add(formula);
  return () => { unmeasured.delete(formula); };
}

function isInlineMath(formula: HTMLElement) {
  if (formula.parentElement?.classList.contains('ft-equation-body')) return false;
  let child = formula.firstElementChild;
  while (child && child.localName !== 'math') child = child.nextElementSibling;
  return child !== null;
}

/** The native inline formulas in `root`, without looking inside the groups the browser is skipping. */
function inlineFormulas(root: ParentNode) {
  const groups = [...root.querySelectorAll('.ft-group')];
  // A skipped group is itself visible to `checkVisibility`; what it holds is not.
  const shown = groups.filter(group => group.firstElementChild?.checkVisibility?.({ contentVisibilityAuto: true }) !== false);
  const found = groups.length
    ? [root.querySelectorAll<HTMLElement>('.ft-math:not(.ft-group *)'), ...shown.map(group => group.querySelectorAll<HTMLElement>('.ft-math'))]
    : [root.querySelectorAll<HTMLElement>('.ft-math')];
  return found.flatMap(formulas => [...formulas].filter(isInlineMath));
}

const remeasured = new Set<ParentNode>();
let remeasureFrame = 0;

function remeasureNextFrame(root: ParentNode) {
  remeasured.add(root);
  remeasureFrame ||= requestAnimationFrame(() => {
    remeasureFrame = 0;
    const roots = [...remeasured];
    remeasured.clear();
    markWide(roots.flatMap(inlineFormulas));
  });
  return () => { remeasured.delete(root); };
}

function Formula({ mathml, tex, image, display }: { mathml?: string; tex?: string; image?: string; display: boolean }) {
  useSyncExternalStore(subscribeMath, mathReady);
  const doc = useContext(ArticleSourceContext);
  const element = useRef<HTMLElement | null>(null);
  const [seen, setSeen] = useState(false);
  // Saved prose annotations depend on the typeset text of inline formulas. In the Mac app a display
  // formula is typeset as it mounts too: temml set all 309 of a long paper in 29 ms (measured in Node),
  // while one typeset as it came near replaced its MathML, and woke the highlights' painter, as the
  // text scrolled past it.
  const visible = !display || !(mathml || image) || seen || isDesktop();
  useEffect(() => {
    if (!tex || !element.current || visible) return;
    return observeFormula(element.current, () => setSeen(true));
  }, [tex, visible]);
  const html = (visible ? formulaHtml(tex, display, doc?.mathMacros) : null) ?? mathml;
  // React replaces the native math subtree when the innerHTML prop changes identity.
  const markup = useMemo(() => html ? { __html: html } : null, [html]);
  useLayoutEffect(() => {
    const node = element.current;
    if (display || !markup || !node || !isDesktop()) return undefined;
    return measureWhenMounted(node);
  }, [display, markup]);
  // A formula is not words for a browser's translator to rewrite.
  if (markup) return <span ref={node => { element.current = node; }} className="ft-math" data-tex={tex} translate="no" dangerouslySetInnerHTML={markup} />;
  if (image) return <img ref={node => { element.current = node; }} className="ft-formula-image" src={image} alt={tex ?? 'Formula'} loading="lazy" decoding="async" referrerPolicy="no-referrer" />;
  return tex ? <code className="ft-tex" translate="no">{tex}</code> : null;
}

function CopyButton({ label, done, failed, copy }: { label: string; done: string; failed: string; copy: () => Promise<void> }) {
  const source = useContext(ArticleSourceContext);
  const active = useContext(ReaderActiveContext);
  const copyWithNotice = useCopyNotice(active ? source : null);
  return (
    <Button variant="ghost" size="icon-sm" className="ft-copy" aria-label={label} title={label} onClick={() => { void copyWithNotice(copy, failed, done); }}>
      <Copy size={16} aria-hidden="true" />
    </Button>
  );
}

function CopyFormula({ tex, mathml }: { tex?: string; mathml?: string }) {
  const text = tex ?? mathml;
  if (!text) return null;
  return <CopyButton label={tex ? 'Copy formula as LaTeX' : 'Copy formula as MathML'} done="Formula copied" failed="Could not copy the formula" copy={() => copyText(text)} />;
}

function Ref({ target, cites, children }: { target: string; cites?: true; children: ReactNode }) {
  const doc = useContext(ArticleSourceContext);
  return <a href={`#${anchor(target, doc)}`} data-reader-target={target} data-cites={cites} onClick={jumpTo}>{children}</a>;
}

function Inlines({ content }: { content: Inline[] }) {
  return content.map((item, index) => {
    switch (item.t) {
      case 'text': return item.text;
      case 'break': return <Fragment key={index}><br />{'\n'}</Fragment>;
      case 'highlight': return <span key={index} data-source-passage={item.token}><Inlines content={item.children} /></span>;
      case 'language': return <span key={index} lang={item.lang}><Inlines content={item.children} /></span>;
      case 'math': return <Formula key={index} mathml={item.mathml} tex={item.tex} display={false} />;
      case 'formula-image': return <Formula key={index} image={item.src} display={false} />;
      case 'link': return <a key={index} href={item.href} target="_blank" rel="noopener noreferrer"><Inlines content={item.children} /></a>;
      case 'ref': return <Ref key={index} target={item.target} cites={item.cites}><Inlines content={item.children} /></Ref>;
      case 'em': return <em key={index}><Inlines content={item.children} /></em>;
      case 'strong': return <strong key={index}><Inlines content={item.children} /></strong>;
      case 'sup': return <sup key={index}><Inlines content={item.children} /></sup>;
      case 'sub': return <sub key={index}><Inlines content={item.children} /></sub>;
      case 'code': return <code key={index}><Inlines content={item.children} /></code>;
    }
  });
}

function Label({ text }: { text?: string }) {
  return text ? <span className="ft-label">{text}</span> : null;
}

function isNumeric(content: Inline[]) {
  const text = content.map(item => (item.t === 'text' ? item.text : item.t === 'math' ? '0' : '')).join('').trim();
  return /^[-+−±~≈<>]?\s*\d[\d.,\s]*(%|\s*±\s*[\d.,]+)?$/.test(text);
}

// The columns whose every body cell is a number, so their headers line up with them. Not
// worked out for a table with spans, whose cells do not map to columns by position.
function numericColumns(rows: Cell[][]) {
  if (rows.some(row => row.some(cell => cell.colSpan > 1 || cell.rowSpan > 1))) return new Set<number>();
  const body = rows.filter(row => row.some(cell => !cell.header));
  return new Set((rows[0] ?? []).map((_, index) => index)
    .filter(index => body.length > 0 && body.every(row => row[index] && !row[index].header && isNumeric(row[index].content))));
}

const referenceTitle = (reference: Reference) => reference.title || reference.text || reference.venue || '';

// A numbered reference reads "(26) 2016"; an author-year label already names a year, and keeps only its own.
function referenceMeta({ label, year }: Reference) {
  if (/^\d+$/.test(label)) return year ? `(${label}) ${year}` : `(${label})`;
  return year && !/\b(1[89]|20)\d{2}/.test(label) ? `${label} ${year}` : label;
}

const authorLine = (authors: string[], max: number) =>
  authors.length > max ? `${authors.slice(0, max).join(', ')} et al.` : authors.join(', ');

const referenceLinks = (reference: Reference) =>
  [
    reference.doi && { href: safeDoiUrl(reference.doi), text: `doi:${reference.doi}` },
    reference.pmid && { href: `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(reference.pmid)}/`, text: `PubMed ${reference.pmid}` },
    reference.arxiv && { href: `https://arxiv.org/abs/${encodeURIComponent(reference.arxiv)}`, text: `arXiv:${reference.arxiv}` },
    !reference.doi && !reference.arxiv && reference.url && { href: reference.url, text: 'Source' },
  ].filter((link): link is { href: string; text: string } => Boolean(link && link.href));

function ReferenceSource({ reference }: { reference: Reference }) {
  if (!reference.title) return null;
  return (
    <>
      {reference.authors.length > 0 && <span className="ft-ref-authors">{authorLine(reference.authors, 4)}</span>}
      {reference.venue && <span className="ft-ref-venue">{reference.venue}</span>}
    </>
  );
}

function ReferenceLinks({ reference }: { reference: Reference }) {
  const links = referenceLinks(reference);
  if (!links.length) return null;
  return (
    <span className="ft-ref-links">
      {links.map(link => (
        <a key={link.href} href={link.href} target="_blank" rel="noopener noreferrer">
          {link.text}<NewTabHint />
        </a>
      ))}
    </span>
  );
}

function ReferenceEntry({ reference }: { reference: Reference }) {
  const primary = referenceLinks(reference)[0];
  const key = isDesktop() && referencePaperKey(reference);
  const paperPath = key && getPublicPaperPath(key);
  const prepare = () => { if (key) prefetchReferencePaper(key); };
  // With no identifier to open, the card searches PaperTok for its title instead of leading nowhere.
  const searchTitle = primary ? '' : referenceSearchTitle(reference);
  const search = searchTitle ? searchPaperDestination({ title: searchTitle }).path : null;
  return (
    <>
      <span className="ft-ref-meta">{referenceMeta(reference)}</span>
      <span className="ft-ref-title">
        {paperPath ? <ReaderLink className="ft-ref-card-link" href={paperPath} onPointerEnter={prepare} onFocus={prepare}>{referenceTitle(reference)}</ReaderLink> : primary
          ? <a className="ft-ref-card-link" href={primary.href} target="_blank" rel="noopener noreferrer">{referenceTitle(reference)}<NewTabHint /></a>
          : search
            ? <ReaderLink className="ft-ref-card-link" href={search} title="Search PaperTok for this title">{referenceTitle(reference)}<span className="visually-hidden">, search PaperTok</span></ReaderLink>
            : referenceTitle(reference)}
      </span>
      <ReferenceSource reference={reference} />
      <ReferenceLinks reference={reference} />
    </>
  );
}

function referencePaperKey(reference: Reference) {
  return reference.arxiv || reference.doi || reference.pmid
    ? getPaperKey({ arxivId: reference.arxiv, doi: reference.doi, pmid: reference.pmid })
    : null;
}

// What a citation's card says, as a popover beside the citation or a sheet on a phone.
function ReferenceCard({ reference, lang, title, close }: { reference: Reference; lang?: string; title: (content: ReactNode) => ReactNode; close: ReactNode }) {
  const paperKey = referencePaperKey(reference);
  const path = paperKey ? getPublicPaperPath(paperKey) : null;
  // A reference that names no paper PaperTok can open still leads to its title in search.
  const searchTitle = path ? '' : referenceSearchTitle(reference);
  const search = searchTitle ? searchPaperDestination({ title: searchTitle }).path : null;
  const { paper, loading, failed, retry } = useReferencePaper(paperKey);
  const { locale } = useLanguage();
  const facts = [
    authorLine(reference.authors, 4),
    reference.year,
    paper?.citationCountKnown ? `${new Intl.NumberFormat(locale).format(paper.citationCount ?? 0)} citations` : null,
  ].filter(Boolean).join(' · ');
  const abstract = paper?.abstract?.trim();
  const links = referenceLinks(reference);
  return (
    <div className="ft-peek-card" lang={lang}>
      <div className="ft-peek-head">
        {title(referenceTitle(reference))}
        {close}
      </div>
      {facts && <p className="ft-peek-facts">{facts}</p>}
      {loading && <p className="ft-peek-status" role="status">Loading details<span className="ft-peek-dots" aria-hidden="true"><i /><i /><i /></span></p>}
      {failed && <p className="ft-peek-status" role="status">Details did not load. <button type="button" className="ft-peek-retry" onClick={retry}>Try again</button></p>}
      {/* Cut at three lines; the whole abstract is on the paper's page. */}
      {abstract && <div className="ft-peek-abstract"><p>{abstract}</p></div>}
      {(path || search || links.length > 0) && (
        <p className="ft-peek-links">
          {path && <a href={path} target="_blank" rel="noopener noreferrer">Open in PaperTok<NewTabHint /></a>}
          {search && <a href={search} target="_blank" rel="noopener noreferrer">Search PaperTok<NewTabHint /></a>}
          {links.map(link => <a key={link.href} href={link.href} target="_blank" rel="noopener noreferrer">{link.text}<ExternalLinkIcon size={14} aria-hidden="true" /><NewTabHint /></a>)}
        </p>
      )}
    </div>
  );
}

function ReferencePeek({ reference, open, onOpenChange, anchor, scroll, lang }: { reference: Reference | null; open: boolean; onOpenChange: (open: boolean) => void; anchor: HTMLElement | null; scroll: HTMLElement | null; lang?: string }) {
  const isPhone = useIsPhone();
  // Closed by scrolling away, focus stays where the reader is instead of pulling the text back.
  const scrolledAway = useRef(false);
  useEffect(() => {
    if (open) scrolledAway.current = false;
  }, [open]);
  useScrollFrame(open && !isPhone ? scroll : null, () => {
    const place = anchor?.getBoundingClientRect();
    const view = scroll?.getBoundingClientRect();
    if (!place || !view || (place.bottom > view.top && place.top < view.bottom)) return;
    scrolledAway.current = true;
    onOpenChange(false);
  });
  const closeButton = <Button variant="ghost" size="icon-sm" aria-label="Close" title="Close" />;
  if (isPhone) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="ft-sheet" overlayClassName="ft-sheet-backdrop" forceOverlay viewportClassName="ft-sheet-viewport" finalFocus={() => anchor}>
          <DrawerHandle />
          {reference && (
            <ReferenceCard
              reference={reference}
              lang={lang}
              title={content => <DrawerTitle render={<h2 />} className="ft-ref-title">{content}</DrawerTitle>}
              close={<DrawerClose render={closeButton}><X size={14} aria-hidden="true" /></DrawerClose>}
            />
          )}
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverPortal>
        <PopoverPositioner anchor={anchor} side="top" align="center" sideOffset={8} collisionPadding={12} className="ft-peek-positioner">
          <PopoverPopup className="ft-peek" finalFocus={() => (scrolledAway.current ? false : anchor)}>
            {reference && (
              <ReferenceCard
                reference={reference}
                lang={lang}
                title={content => <PopoverTitle className="ft-ref-title">{content}</PopoverTitle>}
                close={<PopoverClose render={closeButton}><X size={14} aria-hidden="true" /></PopoverClose>}
              />
            )}
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
    </Popover>
  );
}

function DesktopReferenceTray({ reference, open, onOpenChange, citation, popup, held, kept, parked, revealed, returnTo, onOpened }: {
  reference: Reference | null;
  open: boolean;
  onOpenChange: (value: boolean) => void;
  citation: HTMLElement | null;
  popup: React.RefObject<HTMLDivElement | null>;
  held: boolean;
  /** Closed with the reader parked under the page opened from it, but kept as it was (below). */
  kept: boolean;
  /** The reader is parked: the tray is out of reach with it. */
  parked: boolean;
  /** Open again by Back, where it was: no entrance, and focus on `returnTo`. */
  revealed: boolean;
  /** What was pressed in the tray to leave it, if it is still there. */
  returnTo: () => HTMLElement | null;
  onOpened: () => void;
}) {
  // An entry with no identifier is looked up by its title, so its card opens the paper too.
  const cited = useCitedPaperKey(reference && referencePaperKey(reference), reference, open || kept);
  const lookup = useReferencePaper(cited.key, open || kept);
  // Held with the reader, from the same first frame (pdf-viewer.tsx). Kept, the popup is the same node
  // at the next hold, so the first frame's mark goes when a hold ends.
  useLayoutEffect(() => {
    if (held) return startOnFirstFrame(() => popup.current, 'hold');
    delete popup.current?.dataset.live;
    return undefined;
  }, [held, popup]);
  return (
    <Drawer open={open} modal="trap-focus" onOpenChangeComplete={(value) => { if (value) onOpened(); }} onOpenChange={(value, event) => {
      if (event.reason === 'outside-press' && event.event.target instanceof Element && event.event.target.closest('a[data-cites]')) {
        event.cancel();
        return;
      }
      onOpenChange(value);
    }}>
      <DrawerContent
        ref={popup} className="ft-tray" overlayClassName="ft-tray-backdrop" viewportClassName="ft-tray-viewport"
        keepMounted={kept}
        // Opened again by Back, focus goes back to what was pressed in it, once the tray can take it.
        // Left through the text behind it, focus goes to its first control: the tray, open again,
        // hides that text from assistive technology.
        initialFocus={revealed ? () => returnTo() ?? true : undefined}
        // Closed for the park, it leaves focus where the page opened from it has put it.
        finalFocus={() => {
          if (held || !citation || citation.closest('[data-reader-covered]')) return false;
          const scroll = citation.closest<HTMLElement>('.ft-scroll');
          if (scroll?.matches('[hidden], [aria-hidden="true"]')) return false;
          return citation.closest('[data-reader-staged]') ? scroll : citation;
        }}
        data-exit={held ? 'hold' : undefined}
        data-kept={kept || undefined}
        data-arrival={revealed ? 'reveal' : undefined}
        inert={parked || undefined}
        aria-modal={parked ? undefined : 'true'}
      >
        {reference && <DesktopReferenceBody key={reference.id} reference={reference} lookup={lookup} cited={cited} />}
      </DrawerContent>
    </Drawer>
  );
}

// Keep the cited order. A name can carry a record's ID only when it is
// unique in both lists, even for collaborations with hundreds of authors.
function referenceAuthors(names: string[], record: Paper['authors'] = []) {
  const known = record.filter(person => {
    const name = authorDisplayName(person);
    return name && !isPlaceholderAuthorName(name);
  });
  if (!names.length) return known;
  const byName = new Map<string, Paper['authors'][number] | null>();
  for (const author of known) {
    const name = authorDisplayName(author);
    byName.set(name, byName.has(name) ? null : author);
  }
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) byName.delete(name);
    seen.add(name);
  }
  return names.map(name => byName.get(name) ?? name);
}

// Bibliographies often arrive as one unsplit sentence. Only a structured
// title (or one explicitly quoted in the entry) belongs in the heading.
function DesktopReferenceBody({ reference, lookup, cited }: { reference: Reference; lookup: ReturnType<typeof useReferencePaper>; cited: ReturnType<typeof useCitedPaperKey> }) {
  const menu = useDesktopMenu();
  const { locale } = useLanguage();
  const [details, setDetails] = useState(false);
  const reducedMotion = useReducedMotion();
  const content = useRef<HTMLDivElement>(null);
  const contentId = useId();
  const { key, paper } = lookup;
  const detailed = Boolean(key) || cited.byTitle;
  const loading = cited.resolving || lookup.loading;
  const failed = cited.failed || lookup.failed;
  const retry = cited.failed ? cited.retry : lookup.retry;
  const path = key && getPublicPaperPath(key);
  const links = referenceLinks(reference);
  const label = reference.label ? `Reference ${reference.label}` : 'Reference';
  const recordTitle = paper?.title?.trim();
  const heading = reference.title || (recordTitle !== 'No Title' && !isPlaceholderPaperTitle(recordTitle, paper?.id) && recordTitle) || referenceSearchTitle(reference);
  // A quoted title alone leaves the author and venue in the original line.
  const showCitation = !heading || (details && !paper && !reference.title);
  const abstract = hasUsableAIAbstract(paper?.abstract) && paper?.abstract?.trim();
  const venue = reference.venue || paper?.journal;
  const year = reference.year || paper?.year || null;
  const count = paper && knownCitationCount(paper);

  const source = useMemo(() => referenceAuthors(reference.authors, paper?.authors), [reference.authors, paper?.authors]);
  const authors = details ? source : source.slice(0, 4);
  const hasDetails = detailed || source.length > 4
    || (venue && venue !== heading) || Boolean(reference.text);
  // One moving surface keeps the close button and actions outside the
  // scroll area. An interrupted expansion continues from its current size.
  useHeightSettle(content, [details, loading, heading], { enabled: !reducedMotion, duration: 210 });
  const toggleDetails = () => {
    if (content.current) content.current.scrollTop = 0;
    setDetails(value => !value);
  };
  return (
    <div className="ft-tray-body" data-loading={loading || undefined} data-details={details || undefined} data-base-ui-swipe-ignore="">
      <div className="ft-tray-nav">
        <span className="ft-tray-mark" aria-hidden="true"><Quotes size={16} /></span>
        <span className="ft-tray-label" title={label}>{label}</span>
        {year && !reference.label.includes(String(year)) && <span className="ft-tray-year">{year}</span>}
        {loading ? <span className="ft-tray-count" aria-hidden="true"><span className="sk-block" /></span>
          : count != null && <span className="ft-tray-count">{new Intl.NumberFormat(locale).format(count)} {count === 1 ? 'citation' : 'citations'}</span>}
        <DrawerClose render={<Button variant="ghost" size="icon-sm" />} aria-label="Close reference" title="Close"><X size={16} aria-hidden="true" /></DrawerClose>
      </div>
      {detailed && <span className="visually-hidden" role="status">
        {loading ? 'Loading reference details…' : failed ? 'Details did not load.' : paper ? 'Reference details loaded.' : 'No additional details available.'}
      </span>}
      <div className="ft-tray-content" id={contentId} ref={content} tabIndex={details ? 0 : undefined}>
        <DrawerTitle render={<h2 />} className={heading ? 'ft-tray-title' : 'visually-hidden'} lang={heading === recordTitle ? paper?.language ?? '' : ''}>{heading || label}</DrawerTitle>
        {!heading && loading && <span className="ft-tray-placeholder sk-block" aria-hidden="true" />}
        {showCitation && !loading && reference.text && <p className="ft-tray-citation">{reference.text}</p>}
        {authors.length > 0 && <p className="ft-tray-authors">{authors.map((author, index) => {
          const name = authorDisplayName(author);
          const href = authorExplorerPath(author, paper ?? { doi: reference.doi, arxivId: reference.arxiv, pmid: reference.pmid });
          const actions = menu(name, trigger => <PaperEntityMenu name={name} author={author} open={() => trigger.click()} />);
          return <span key={index}>{index > 0 && ', '}<ReaderLink href={href} {...actions}>{name}</ReaderLink></span>;
        })}{authors.length < source.length && ' et al.'}</p>}
        {details && venue && venue !== heading && <p className="ft-tray-venue"><BookOpen size={15} aria-hidden="true" />{venue}</p>}
        {detailed && (loading || failed || details || abstract) && <div className="ft-tray-excerpt" aria-busy={loading} role={details ? 'region' : undefined} aria-label={details ? 'Abstract' : undefined}>
          {loading ? <div className="ft-tray-lines" aria-hidden="true">
            <span className="sk-block" /><span className="sk-block" /><span className="sk-block" />
          </div>
            : failed ? <p className="ft-tray-message">Details did not load.<Button size="sm" variant="outline" onClick={retry}>Try again</Button></p>
            : abstract ? <p className="ft-tray-abstract" lang={paper?.language ?? ''}>{abstract}</p>
            : <p className="ft-tray-message">No abstract available.</p>}
        </div>}
      </div>
      {(path || links.length > 0 || hasDetails) && <div className="ft-tray-links">
        {path ? <ReaderLink className={buttonVariants({ size: 'sm' })} href={path}><FileText size={15} aria-hidden="true" />Open in PaperTok</ReaderLink>
          : cited.resolving && <Button size="sm" disabled><FileText size={15} aria-hidden="true" />Open in PaperTok</Button>}
        {hasDetails && <Button size="sm" variant="outline" className="ft-tray-more" aria-controls={contentId} aria-expanded={details} onClick={toggleDetails}>
          {details ? 'Less info' : 'More info'}<CaretDown size={14} aria-hidden="true" />
        </Button>}
        {links.length > 0 && <div className="ft-tray-sources">{links.map(link => (
          <a className="ft-tray-source external-action" key={link.href} href={link.href} title={link.text} target="_blank" rel="noopener noreferrer">
            <span>{link.text}</span><ExternalLinkIcon size={14} aria-hidden="true" /><NewTabHint />
          </a>
        ))}</div>}
      </div>}
    </div>
  );
}

type FigureBlock = Extract<Block, { t: 'figure' }>;

const figureAlt = (figure: FigureBlock, index: number) =>
  figure.images[index].alt ?? `${figure.label ?? 'Figure'}${figure.images.length > 1 ? `, part ${index + 1} of ${figure.images.length}` : ''}, described in the caption`;

const FigurePdfPage = lazy(() => import('./figure-pdf-page.tsx'));

type FigureContext = { sourceUrl: string; readingIssues?: FullText['readingIssues']; onViewPdf?: () => void };

function FigurePicture({ image, alt, sourceUrl, failed, onFailure, onSuccess }: {
  image: FigureImage; alt: string; sourceUrl: string; failed: boolean; onFailure: () => void; onSuccess: () => void;
}) {
  const { frame, near } = useNearFigure(!!image.insets);
  const [src, setSrc] = useState<string | null>(image.insets ? null : image.src);
  const [unavailable, setUnavailable] = useState(false);
  const fail = useEffectEvent(() => { setUnavailable(true); onFailure(); });
  useEffect(() => {
    if (src !== null || !near) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = window.setTimeout(() => { controller.abort(); fail(); }, 30_000);
    const request = image.insets ? composeFigure(image, signal) : downloadFigureImage(sourceUrl, image.src);
    void request.then(result => {
      if (!signal.aborted) setSrc(result);
    }, () => {
      if (!signal.aborted) fail();
    }).finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [image, near, sourceUrl, src]);
  if (!src) return unavailable ? null : (
    <div ref={frame} className="ft-local-figure-loading" role="status"
      style={image.width && image.height ? { aspectRatio: `${image.width} / ${image.height}` } : undefined}>Loading figure…</div>
  );
  return <>
    <img key={src} src={src} alt={alt} width={image.width} height={image.height}
      className={failed ? 'visually-hidden' : undefined}
      loading={failed || image.insets ? 'eager' : 'lazy'} decoding="async" referrerPolicy="no-referrer"
      onError={() => {
        if (src === image.src && image.fallback) setSrc(image.fallback);
        else if (isDesktop() && src.startsWith('https:') && sourceUrl.startsWith('https:')) setSrc(null);
        else onFailure();
      }}
      onLoad={onSuccess} />
    {/* WebKit cannot export drawings with HTML labels to the clipboard. */}
    {!image.src.startsWith('data:') && !failed && <CopyButton label="Copy image" done="Image copied" failed="Could not copy the image" copy={() => copyImage(src)} />}
  </>;
}

function FigureView({ block, figureWidth, passage, passageHint, sourceUrl, readingIssues, onViewPdf }: {
  block: FigureBlock; figureWidth: number; passage: string; passageHint?: string;
} & FigureContext) {
  const doc = useContext(ArticleSourceContext);
  const [failed, setFailed] = useState<Set<number>>(() => new Set());
  const [attempts, setAttempts] = useState<number[]>([]);
  function retry() {
    setAttempts(previous => block.images.map((_, index) => (previous[index] ?? 0) + Number(failed.has(index))));
  }
  const [selection, setPreview] = useState<{ page?: number; url?: string; animate: boolean; automatic: boolean } | null>();
  const missing = !block.images.length || block.images.some(image => !image.src) || readingIssues?.some(issue => issue.kind === 'figure' && issue.target === block.id);
  const incomplete = missing || failed.size > 0;
  const label = block.label ?? 'Figure';
  const caption = plainText(block.caption);
  const shown = block.images.some(image => image.src);
  const pdfUrl = selection?.url ?? sourcePdfUrl(sourceUrl);
  const searchCaption = incomplete && (pdfUrl || canCheckSubmission(sourceUrl)) ? captionSearchText(block.caption) : '';
  const canPreview = !!searchCaption && !!figurePageQuery(searchCaption, label);
  const preview = !canPreview ? null : selection === undefined && isDesktop() ? { animate: false, automatic: true } : selection;
  const toggle = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  function closePage() {
    restore.current = true;
    setPreview(null);
  }
  useLayoutEffect(() => {
    if (!restore.current) return;
    restore.current = false;
    const button = toggle.current;
    if (!button) return;
    button.focus({ preventScroll: true });
    const scroll = button.closest('.ft-scroll');
    if (scroll && button.getBoundingClientRect().top < scroll.getBoundingClientRect().top) {
      button.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
  }, [selection]);
  const message = !missing ? `${label} could not be loaded.`
    : shown ? `Part of ${label} is missing from the text version.`
    : `${label} isn’t in the text version.`;
  // A panel that used to be a figure of its own keeps the address its caption had then.
  const panelPassage = (image: FigureBlock['images'][number], index: number) => image.passage && block.passage && passage.endsWith(block.passage)
    ? `${passage.slice(0, -block.passage.length)}${image.passage}` : `${passage}:panel:${image.panelIndex ?? index}`;
  return (
    <figure id={block.id ? anchor(block.id, doc) : undefined} tabIndex={-1} className="ft-figure">
      {block.images.map((image, index) => (
        <figure key={`${image.src}:${JSON.stringify(image.insets)}:${image.fallback ?? ''}:${index}`} id={image.id ? anchor(image.id, doc) : undefined} tabIndex={image.id ? -1 : undefined} className="ft-figure-frame" style={image.width ? {
          '--ft-share': isBuildAsset(image.src) ? 1 : image.width / figureWidth,
          // A small source figure must not become a full-column image just because it is the only one.
          ...(isBuildAsset(image.src) && { maxWidth: `min(100%, calc(${image.width}px + 2 * var(--space-3) + 2px))` }),
        } : undefined}>
          {!image.src ? null : image.mimeType === 'application/pdf' ? <Suspense fallback={<div className="ft-local-figure-loading" style={image.width && image.height ? { aspectRatio: `${image.width} / ${image.height}` } : undefined} role="status">Loading figure…</div>}>
            <FigurePdfPage sourceUrl={image.src} caption={image.caption ? plainText(image.caption) : caption} label={image.label ?? label} width={image.width} height={image.height} localAsset />
          </Suspense> : <FigurePicture key={attempts[index] ?? 0} image={image} alt={figureAlt(block, index)} sourceUrl={sourceUrl}
            failed={failed.has(index)} onFailure={() => setFailed(current => new Set(current).add(index))}
            onSuccess={() => setFailed(current => { if (!current.has(index)) return current; const next = new Set(current); next.delete(index); return next; })} />}
          {(image.label || image.caption?.length) && <figcaption data-passage={panelPassage(image, index)} {...(passageHint ? { tabIndex: 0, 'aria-describedby': passageHint } : {})}><Label text={image.label} />{image.label && ' '}<Inlines content={image.caption ?? []} /></figcaption>}
        </figure>
      ))}
      {(incomplete || preview) && <div className="ft-figure-recovery" lang="en" data-expanded={preview ? '' : undefined}
        data-animate={preview?.animate ? '' : undefined}
        onKeyDown={event => {
          if (!preview || event.key !== 'Escape') return;
          event.stopPropagation();
          event.preventDefault();
          closePage();
        }}>
        <div className="ft-figure-unavailable">
          {preview ? <FilePdf size={20} aria-hidden="true" /> : <Info size={20} aria-hidden="true" />}
          <div className="ft-figure-message">
            {preview ? <p>{label}{preview.page && <span className="ft-figure-page-number">Page {preview.page}</span>}</p>
              : <p role="status">{message}</p>}
          </div>
          <div className="ft-figure-actions">
            {failed.size > 0 && <Button variant="outline" size="sm" onClick={retry}>Retry image</Button>}
            {onViewPdf && (!preview || preview.automatic) && <Button variant={canPreview ? 'ghost' : 'outline'} size="sm" onClick={onViewPdf}><FilePdf size={17} aria-hidden="true" />View PDF</Button>}
            {pdfUrl && <a className={buttonVariants({ variant: 'ghost', size: 'sm' })} href={preview?.page ? `${pdfUrl}#page=${preview.page}` : pdfUrl} target="_blank" rel="noopener noreferrer">
              Open original PDF<ExternalLinkIcon size={15} aria-hidden="true" /><NewTabHint />
            </a>}
            {canPreview && <Button ref={toggle} variant={preview ? 'ghost' : 'outline'} size={preview ? 'icon-sm' : 'sm'}
              aria-expanded={!!preview} aria-label={preview ? 'Close PDF page' : undefined}
              onClick={event => {
                if (preview) closePage();
                else setPreview({ animate: event.detail > 0, automatic: false });
              }}>
              {preview ? <X size={17} aria-hidden="true" /> : 'Show PDF page'}
            </Button>}
          </div>
        </div>
        {preview && <Suspense fallback={<p role="status">Loading PDF page…</p>}>
          <FigurePdfPage sourceUrl={sourceUrl} caption={caption} searchCaption={searchCaption} label={label}
            automatic={preview.automatic} onRecovered={(page, url) => setPreview({ ...preview, page, url })} />
        </Suspense>}
      </div>}
      {(block.label || block.caption.length > 0) && (
        <figcaption data-passage={passage} {...(passageHint ? { tabIndex: 0, 'aria-describedby': passageHint } : {})}>
          <Label text={block.label} />{block.label && ' '}<Inlines content={block.caption} />
        </figcaption>
      )}
    </figure>
  );
}

function BlockView({ block, figureWidth, passage, passageHint, sourceUrl, readingIssues, onViewPdf }: { block: Block; figureWidth: number; passage: string; passageHint?: string } & FigureContext): ReactNode {
  const doc = useContext(ArticleSourceContext);
  const id = 'id' in block && block.id ? anchor(block.id, doc) : undefined;
  const annotatable = passageHint ? { lang: block.lang, tabIndex: 0, 'aria-describedby': passageHint } : { lang: block.lang };
  switch (block.t) {
    case 'pdf-only':
      return (
        <div className="ft-pdf-only" data-reader-marker={passage} lang="en">
          <p lang="en">{block.passages === 1 ? 'This passage is only in the PDF of My version.' : `These ${block.passages} passages are only in the PDF of My version.`}</p>
          {onViewPdf && <Button variant="outline" size="sm" aria-label="View PDF of My version" onClick={onViewPdf}>View PDF</Button>}
        </div>
      );
    case 'heading': {
      const Tag = `h${Math.min(Math.max(block.level, 2), 4)}` as 'h2' | 'h3' | 'h4';
      return (
        <Tag id={id} tabIndex={-1} className={block.level <= 2 ? 'ft-section' : 'ft-subsection'} data-passage={passage} {...annotatable}>
          <Label text={block.label} />{block.label && ' '}<Inlines content={block.children} />
        </Tag>
      );
    }
    case 'p':
      return <p className="ft-p" data-passage={passage} {...annotatable}><Inlines content={block.children} /></p>;
    case 'equation': {
      const quote = block.tex && !/^\\begin\{(?:equation|align|eqnarray)\}/.test(block.tex)
        ? '\\[' + block.tex + '\\]'
        : block.tex;
      const hasSource = Boolean(block.tex || block.mathml);
      return (
        <div id={id} tabIndex={-1} className="ft-equation" data-passage={hasSource ? passage : undefined} {...(hasSource && annotatable)}>
          <div className="ft-equation-body" data-equation={quote}>
            <Formula mathml={block.mathml} tex={block.tex} image={block.image} display />
          </div>
          <Label text={block.label} />
          <CopyFormula tex={block.tex} mathml={block.mathml} />
        </div>
      );
    }
    case 'list': {
      const List = block.ordered ? 'ol' : 'ul';
      return <List className="ft-list" data-passage={passage} {...annotatable}>{block.items.map((item, index) => <li key={index}>{block.itemBlocks?.[index] ? block.itemBlocks[index].map((child, childIndex) => <BlockView key={childIndex} block={child} figureWidth={figureWidth} passage={`${passage}:${index}:${childIndex}`} sourceUrl={sourceUrl} readingIssues={readingIssues} onViewPdf={onViewPdf} />) : <Inlines content={item} />}</li>)}</List>;
    }
    case 'figure':
      return <FigureView key={`${sourceUrl}:${block.id ?? passage}`} block={block} figureWidth={figureWidth} passage={passage} passageHint={passageHint} sourceUrl={sourceUrl} readingIssues={readingIssues} onViewPdf={onViewPdf} />;
    case 'table': {
      const numeric = numericColumns(block.rows);
      return (
        <figure id={id} tabIndex={-1} className="ft-table" data-passage={passage} {...annotatable}>
          {block.caption.length > 0 && <figcaption><Label text={block.label} /><Inlines content={block.caption} /></figcaption>}
          <div className="ft-table-scroll" tabIndex={0} role="region" aria-label={block.label ?? 'Table'}>
            <table>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => {
                      const Cell = cell.header ? 'th' : 'td';
                      return (
                        <Cell key={cellIndex} colSpan={cell.colSpan} rowSpan={cell.rowSpan} data-numeric={!cell.header && isNumeric(cell.content) ? '' : undefined} data-numeric-column={cell.header && numeric.has(cellIndex) ? '' : undefined}>
                          <Inlines content={cell.content} />
                        </Cell>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </figure>
      );
    }
  }
}

/** How many of a paper's notes or references render as one unit, and of its blocks on the web. */
const RUN = 32;
const listRuns = (count: number): BlockRun[] =>
  Array.from({ length: Math.ceil(count / RUN) }, (_, index) => ({ start: index * RUN, end: Math.min(count, (index + 1) * RUN) }));

/** A run of a paper's blocks, rendered again only when the blocks it is given change. */
const Run = memo(function Run({ items, height }: { items: ReactNode[]; height?: number }) {
  return height ? <div className="ft-group" style={{ containIntrinsicBlockSize: `auto ${height}em` }}>{items}</div> : items;
});

/**
 * `items` in `runs`, made once per document, and `first(limit)`, the runs that hold its first
 * `limit` items. A text mounted in parts (`renderLimit`, reader-document.tsx) renders at each part only
 * the runs that part reaches (the one it started in, which was cut, and those it fills): the runs
 * before them are the same elements, which React does not render again. Rendered as one list cut at
 * `limit`, every part went over every block mounted before it.
 */
function inRuns(items: ReactNode[], runs = listRuns(items.length)) {
  const run = ({ start, end, height }: BlockRun, limit = end) => <Run key={start} items={items.slice(start, limit)} height={height} />;
  const whole = runs.map(each => run(each));
  return {
    first(limit: number) {
      const full = runs.findIndex(({ end }) => end > limit);
      if (full < 0) return whole;
      const cut = runs[full];
      return limit > cut.start ? [...whole.slice(0, full), run(cut, limit)] : whole.slice(0, full);
    },
  };
}

const hasTex = (content: Inline[]): boolean =>
  content.some(item => (item.t === 'math' && Boolean(item.tex)) || ('children' in item && hasTex(item.children)));

function needsMath(doc: FullText) {
  return doc.notes.some(note => hasTex(note.content))
    || [...doc.abstract, ...doc.body].some(block => (block.t === 'equation' ? Boolean(block.tex) : blockInlines(block).some(hasTex)));
}

/**
 * The paper's text, tens of thousands of nodes on a long paper: memoized, so a change around it (a
 * tab, the notes, the dock) does not render it again while its own props stay the same.
 */
export default memo(function FullTextArticle({ doc, paper, showAbstract = true, passageHint, onViewPdf, held = false, parked = false, uncovered = 0, renderLimit = Infinity, staged = false }: { doc: FullText; paper: Paper; showAbstract?: boolean; passageHint?: string; onViewPdf?: () => void; held?: boolean; parked?: boolean; uncovered?: number; renderLimit?: number; staged?: boolean }) {
  const wantsMath = useMemo(() => needsMath(doc), [doc]);
  useEffect(() => {
    if (!wantsMath || mathReady()) return undefined;
    let active = true;
    void loadMath().then(loaded => {
      if (active && loaded) mathListeners.forEach(notify => notify());
    });
    return () => { active = false; };
  }, [wantsMath]);

  const references = useMemo(() => new Map(doc.references.map(reference => [reference.id, reference])), [doc]);
  const figureWidth = useMemo(() => Math.max(0, ...[...doc.abstract, ...doc.body].flatMap(block => (block.t === 'figure' ? block.images.map(image => image.width ?? 0) : []))), [doc]);

  const desktop = isDesktop();
  // Figure lookups share a PDF while this article is open. The recent-text cache can keep doc much longer.
  const articleSource = useMemo(() => desktop
    ? { source: doc.source, sourceUrl: doc.sourceUrl, mathMacros: doc.mathMacros }
    : doc, [desktop, doc]);
  const [referenceOpen, setReferenceOpen] = useState(false);
  // A reader parked under the page opened from its tray keeps the tray as it was (pdf-viewer.tsx):
  // closed for the primitive, so it neither traps focus nor hides that page from screen readers, but
  // kept, laid out and out of reach (`trayKept`). Back shows it again with the reader, and once the
  // reader wakes (`uncovered`) the tray is open again where it was, without its entrance
  // (`trayRevealed`), with focus on what was pressed in it (`trayReturn`), or on its first control
  // when the page was opened from the text behind it.
  const [trayKept, setTrayKept] = useState(false);
  const [trayRevealed, setTrayRevealed] = useState(false);
  const trayReturn = useRef<HTMLElement | null>(null);
  if ((parked || staged) && referenceOpen) {
    setReferenceOpen(false);
    setTrayKept(!staged);
  }
  const [trayUncovered, setTrayUncovered] = useState(uncovered);
  if (trayUncovered !== uncovered) {
    setTrayUncovered(uncovered);
    if (trayKept && !staged) {
      setReferenceOpen(true);
      setTrayRevealed(true);
    }
  }
  const [shownReference, setShownReference] = useState<Reference | null>(null);
  const trayPopup = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!desktop) return undefined;
    const place = readerPlace(window.history.state, paper.id);
    const root = article.current;
    const scroll = root?.closest('.ft-scroll');
    if (!root || !scroll || !place || root.closest('[data-reader-staged]')) return undefined;
    scrollToPlace(scroll, place);
    readerLinkAt(root, place)?.focus({ preventScroll: true });
    return holdPreviews(root);
  }, [desktop, paper.id]);
  // In the Mac app, figures and formula images are fetched and decoded a screen and a half before they
  // show, against the reader's scroller: `loading="lazy"` measured against the window waited until they
  // were in view, and the engine then painted an empty plate before the picture. On the web they stay
  // lazy, as a reader on mobile data would pay for every figure near the place they read. A text
  // mounted in parts (`renderLimit`, reader-document.tsx) has its first part's pictures watched at once
  // and the rest's once the last part is in: until then they load as the engine's own lazy images do.
  const filled = renderLimit >= doc.body.length + doc.notes.length + doc.references.length;
  const images = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    if (!desktop || staged) return undefined;
    const scroll = article.current?.closest('.ft-scroll');
    if (!scroll || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || !(entry.target instanceof HTMLImageElement)) continue;
        observer.unobserve(entry.target);
        entry.target.loading = 'eager';
        void entry.target.decode().catch(() => {});
      }
    }, { root: scroll, rootMargin: '150% 0px' });
    images.current = observer;
    return () => {
      observer.disconnect();
      images.current = null;
    };
  }, [desktop, doc, staged]);
  useEffect(() => {
    const observer = images.current;
    if (!observer || !article.current) return;
    for (const image of article.current.querySelectorAll('img[loading="lazy"]')) observer.observe(image);
  }, [desktop, doc, staged, filled]);
  // In the Mac app a change of the text's width (the window, a panel beside it) or of its fonts can
  // make an inline formula wider than its line, or no longer so (`markWide`).
  useEffect(() => {
    const root = article.current;
    if (!root || !desktop) return undefined;
    let width: number | null = null;
    let cancel = () => {};
    const remeasure = () => { cancel = remeasureNextFrame(root); };
    const resized = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.width;
      if (width !== null && next !== width) remeasure();
      width = next;
    });
    resized.observe(root);
    // This event does not bubble. A paragraph becoming visible again can have
    // the same outer width even though its formula changed while it was skipped.
    const revealed = (event: Event) => {
      if ('skipped' in event && event.skipped === false && event.target instanceof HTMLElement) {
        // Chromium sends each of these events in a task of its own: a microtask would run between them.
        remeasureNextFrame(event.target);
      }
    };
    root.addEventListener('contentvisibilityautostatechange', revealed, true);
    const fonts: FontFaceSet | undefined = document.fonts;
    fonts?.addEventListener('loadingdone', remeasure);
    return () => {
      resized.disconnect();
      root.removeEventListener('contentvisibilityautostatechange', revealed, true);
      fonts?.removeEventListener('loadingdone', remeasure);
      cancel();
    };
  }, [desktop]);
  // Each time Back uncovers a reader that waited under the page opened from it (`uncovered`,
  // pdf-viewer.tsx), its text and place are as they were, and focus returns to the link that was
  // pressed, as on a mount above. Counted rather than read from `parked`: Back during the page's
  // travel uncovers it in the same commit that parks it. The route announcer leaves focus there
  // (route-announcer.tsx).
  const refocus = useEffectEvent(() => {
    // When the tray reopens, the rest of the window becomes inert. Return
    // focus in this commit, before the drawer's default on the next frame.
    const tray = trayPopup.current;
    if (tray?.dataset.arrival === 'reveal') {
      const target = trayReturn.current;
      const focus = () => {
        if (tray.isConnected && tray.dataset.arrival === 'reveal' && !tray.contains(document.activeElement)) {
          (target && tray.contains(target) ? target : tray).focus({ preventScroll: true });
        }
      };
      if (tray.closest('[inert], [hidden]')) queueMicrotask(focus);
      else focus();
      return;
    }
    const place = readerPlace(window.history.state, paper.id);
    if (!place || !article.current) return;
    const link = readerLinkAt(article.current, place);
    if (!link) return;
    // A kept dialog can still be inert until Base UI finishes reopening it.
    // Restore the link before the dialog chooses its default focus target.
    const focus = () => link.focus({ preventScroll: true });
    if (link.closest('[inert], [hidden]')) queueMicrotask(focus);
    else focus();
  });
  useEffect(() => {
    const root = article.current;
    if (!desktop || !uncovered || !root || root.closest('[data-reader-staged]')) return undefined;
    refocus();
    return holdPreviews(root);
  }, [desktop, uncovered]);
  // State, not a ref: a click on another citation must move the open card to it.
  const [citation, setCitation] = useState<HTMLAnchorElement | null>(null);
  const [citationScroll, setCitationScroll] = useState<HTMLElement | null>(null);
  const prepareReference = (target: EventTarget) => {
    if (!desktop || !(target instanceof Element)) return;
    const link = target.closest<HTMLAnchorElement>('a[data-cites]');
    const reference = link && references.get(link.dataset.readerTarget ?? '');
    const key = reference && referencePaperKey(reference);
    if (key) prefetchReferencePaper(key);
  };
  const showReference = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as Element;
    if (desktop && target.closest('a[data-reader-link]') && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      // Pressed in the tray, it is what Back focuses again, in the tray kept with the reader, and the
      // place names the citation that opened the tray, for a reader opened afresh, which has no tray.
      // Pressed in the text, the place names that link.
      const inTray = Boolean(trayPopup.current?.contains(target));
      trayReturn.current = inTray ? target.closest<HTMLElement>('a[data-reader-link]') : null;
      const root = event.currentTarget;
      const origin = inTray && citation ? citation : target.closest('a');
      const scroll = root.closest('.ft-scroll');
      if (scroll && origin) {
        const links = readerLinks(root);
        const index = root.contains(origin) ? links.indexOf(origin)
          : links.findIndex(link => link.getAttribute('href') === origin.getAttribute('href'));
        saveReaderPlace(scroll, paper.id, index);
      }
      return;
    }
    const link = target.closest<HTMLAnchorElement>('a[data-cites]');
    const reference = link && references.get(link.dataset.readerTarget ?? '');
    if (!reference) return;
    event.preventDefault();
    event.stopPropagation();
    setCitation(link);
    setCitationScroll(link.closest<HTMLElement>('.ft-scroll'));
    if (desktop && referenceOpen) trayPopup.current?.focus({ preventScroll: true });
    setShownReference(reference);
    setReferenceOpen(true);
  };

  const conversionIssues = doc.readingIssues?.filter(issue => issue.kind === 'conversion').length ?? doc.conversionErrors;

  // A parked reader can receive a new byline on another history entry.
  // Read the original selection again before Back restores focus.
  const entry: unknown = desktop && !parked ? window.history.state : null;
  // Memoized apart, so showing the abstract or a citation's card does not re-render the whole paper.
  const head = useMemo(() => (
    <>
        <PaperByline paper={paper} resume={readerPlace(entry, paper.id)} sourceAffiliations={doc.affiliations} sourceLanguage={doc.lang}
          title={doc.source === 'editor' && doc.passages?.title && doc.title
            ? <span data-reader-title="" lang={doc.title.lang ?? doc.lang}><Inlines content={doc.title.children} /></span> : undefined} />
        {conversionIssues > 0 && (
          <p className="ft-warning">
            {doc.source === 'editor' ? 'Some source content could not be converted to Reader text. Check the compiled PDF.' : 'Some text is incomplete. Check the PDF for the original content.'}
            {onViewPdf && <> <Button variant="ghost" size="sm" onClick={onViewPdf}>View PDF</Button></>}
          </p>
        )}
    </>
  ), [entry, doc.affiliations, conversionIssues, doc.lang, doc.source, doc.passages?.title, doc.title, paper, onViewPdf]);
  const abstract = useMemo(() => showAbstract && doc.abstract.length > 0 && (
    <section className="ft-abstract" aria-labelledby={anchor('abstract-title', doc)}>
      <h2 id={anchor('abstract-title', doc)} className="ft-kicker" tabIndex={-1}>Abstract</h2>
      <div lang={doc.lang}>{doc.abstract.map((block, index) => <BlockView key={index} block={block} figureWidth={figureWidth} passage={abstractPassage(doc, index)} passageHint={passageHint} sourceUrl={doc.sourceUrl} readingIssues={doc.readingIssues} onViewPdf={onViewPdf} />)}</div>
    </section>
  ), [doc, showAbstract, figureWidth, passageHint, onViewPdf]);
  const bodyRuns = useMemo(() => desktop ? blockRuns(doc.body) : undefined, [desktop, doc]);
  const bodyBlocks = useMemo(() => inRuns(doc.body.map((block, index) => <BlockView key={index} block={block} figureWidth={figureWidth} passage={bodyPassage(doc, index)} passageHint={passageHint} sourceUrl={doc.sourceUrl} readingIssues={doc.readingIssues} onViewPdf={onViewPdf} />), bodyRuns), [doc, bodyRuns, figureWidth, passageHint, onViewPdf]);
  const notes = useMemo(() => inRuns(doc.notes.map(note => (
    <li key={note.id} id={anchor(note.id, doc)} tabIndex={-1}>
      <span className="ft-ref-meta">{note.label}</span>
      <span><Inlines content={note.content} /></span>
    </li>
  ))), [doc]);
  const referenceItems = useMemo(() => inRuns(doc.references.map(reference => (
    <li key={reference.id} id={anchor(reference.id, doc)} tabIndex={-1}>
      <ReferenceEntry reference={reference} />
    </li>
  ))), [doc]);
  const body = useMemo(() => (
    <>
        {/* The paper's language marks its own text, not the reader's labels. */}
        <div lang={doc.lang}>{bodyBlocks.first(renderLimit)}</div>
        {doc.notes.length > 0 && renderLimit > doc.body.length && (
          <section className="ft-notes" aria-labelledby={anchor('notes-title', doc)}>
            <h2 id={anchor('notes-title', doc)} className="ft-section" tabIndex={-1}>Notes</h2>
            <ol lang={doc.lang}>{notes.first(renderLimit - doc.body.length)}</ol>
          </section>
        )}
        {doc.references.length > 0 && renderLimit > doc.body.length + doc.notes.length && (
          <section className="ft-references" aria-labelledby={anchor('references-title', doc)}>
            <h2 id={anchor('references-title', doc)} className="ft-section" tabIndex={-1}>References <span className="ft-count">{doc.references.length}</span></h2>
            <ol lang={doc.lang}>{referenceItems.first(renderLimit - doc.body.length - doc.notes.length)}</ol>
          </section>
        )}
    </>
  ), [doc, bodyBlocks, notes, referenceItems, renderLimit]);

  return (
    <ArticleSourceContext.Provider value={articleSource}><article ref={article} className="ft-article" onClickCapture={showReference}
      onFocus={event => prepareReference(event.target)} onPointerDown={event => prepareReference(event.target)} onCopy={event => {
      const selection = window.getSelection();
      const text = selection?.rangeCount ? selectedMathText(selection.getRangeAt(0)) : null;
      if (text === null) return;
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
    }}>
      {head}
      {abstract}
      {body}
      {desktop ? (
        <DesktopReferenceTray
          reference={shownReference} citation={citation} popup={trayPopup} held={held}
          open={referenceOpen} onOpenChange={(value) => {
            setReferenceOpen(value);
            // Opened again by Back, it stays so until it closes: the primitive places focus once it
            // has opened, after the reader has put it on what was pressed.
            if (!value) {
              setTrayRevealed(false);
              setTrayKept(false);
            }
          }}
          kept={trayKept} parked={parked} revealed={trayRevealed}
          returnTo={() => (trayReturn.current?.isConnected && trayPopup.current?.contains(trayReturn.current) ? trayReturn.current : null)}
          onOpened={() => setTrayKept(false)}
        />
      ) : (
        <ReferencePeek reference={shownReference} open={referenceOpen} onOpenChange={setReferenceOpen} anchor={citation} scroll={citationScroll} lang={doc.lang} />
      )}
    </article></ArticleSourceContext.Provider>
  );
});
