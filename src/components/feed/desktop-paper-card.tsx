import { useEffect, useEffectEvent, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { Headphones } from '@phosphor-icons/react/dist/csr/Headphones';
import type { Icon } from '@phosphor-icons/react/lib';
import { Link } from 'react-router-dom';
import useClipTooltip from '../../hooks/use-clip-tooltip.ts';
import { trialRegistrationUrl } from '../../models/paper-evidence.ts';
import type { Paper } from '../../models/paper.ts';
import { areaAccentForPaper } from '../../utils/area-accent.ts';
import { journalExplorerLink } from '../../utils/explorer-paths.ts';
import { safeExternalUrl } from '../../utils/external-url.ts';
import { getPublicEntityPath } from '../../utils/public-navigation.ts';
import ScientificText from '../scientific-text.ts';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';
import { DesktopAuthors, DesktopByline } from './desktop-authors.tsx';
import DesktopFigures from './desktop-figures.tsx';
import { usePaperFigures, type CardFigure } from './use-paper-figures.ts';
import './desktop-paper-card.css';

// A title this long takes the smaller size, so most of them fit two lines.
const LONG_TITLE = 74;

// Longer than the change takes (desktop-paper-card.css), which starts with the
// first frame painted and not with this clock.
const CHANGE_MS = 400;
const HOLD_MS = 400;

/** An open list or menu, the focus or a selection keeps a part of the card as it is. */
function isInUse(part: HTMLElement) {
  const selection = window.getSelection();
  return part.contains(document.activeElement)
    || Boolean(part.querySelector('[aria-expanded="true"]'))
    || Boolean(document.querySelector('[role="menu"]'))
    || Boolean(selection && !selection.isCollapsed
      && (part.contains(selection.anchorNode) || part.contains(selection.focusNode)));
}

/**
 * The figures a card is laid out for. A paper that may still have some, null,
 * has their column from the start with the authors in it, so the abstract
 * never changes its lines on screen. Figures that come take that column once
 * the reader is not using it, `changing` while they do: the authors fade where
 * they were, and Overview stays whole and slides down from its old place. A
 * card that shows no column gets a button in its header instead, `boxed`
 * false, and any other news waits until the card is off screen.
 */
function useLaidOutFigures(latest: CardFigure[] | null, side: RefObject<HTMLElement | null>, onScreen: boolean) {
  const [{ figures, boxed }, setLaidOut] = useState({ figures: latest, boxed: true });
  const [changing, setChanging] = useState(false);
  if (!onScreen && (changing || figures !== latest || !boxed)) {
    setLaidOut({ figures: latest, boxed: true });
    setChanging(false);
  }
  const arriving = onScreen && !figures?.length && Boolean(latest?.length);
  const layOut = useEffectEvent((inColumn: boolean) => setLaidOut({ figures: latest, boxed: inColumn }));
  useEffect(() => {
    if (!arriving) return;
    let timer = setTimeout(function bring() {
      const column = side.current;
      if (!column?.getClientRects().length) {
        layOut(false);
        return;
      }
      if (isInUse(column)) {
        timer = setTimeout(bring, HOLD_MS);
        return;
      }
      const overview = column.querySelector<HTMLElement>('.dpc-overview');
      const authors = column.querySelector('.dpc-authors-room');
      const top = (part: Element | null) => part?.getBoundingClientRect().top ?? 0;
      const from = top(overview);
      column.style.setProperty('--dpc-authors-top', `${top(authors) - top(column)}px`);
      // Both places are known before the next paint, so nothing jumps.
      flushSync(() => {
        layOut(true);
        setChanging(true);
      });
      overview?.style.setProperty('--dpc-from', `${from - top(overview)}px`);
    });
    return () => clearTimeout(timer);
  }, [arriving, side]);
  useEffect(() => {
    if (!changing) return;
    const settle = setTimeout(() => setChanging(false), CHANGE_MS);
    return () => clearTimeout(settle);
  }, [changing]);
  return { figures, boxed, changing };
}

/** Where the paper came out: its journal, or arXiv for a paper with none. */
function venueOf(paper: Paper, publicMode: boolean) {
  const link = journalExplorerLink(paper);
  const name = link?.name || paper.journal?.trim();
  if (name) return { label: 'Venue', name, path: link && (publicMode ? getPublicEntityPath('source', paper.venueId) : link.path) };
  return paper.arxivId ? { label: 'Source', name: 'arXiv', path: null } : null;
}

/** One line of text, whole in a tooltip when it is cut. `render` makes it a link. */
function CutText({ children, render = <span /> }: { children: string; render?: ReactElement }) {
  const { ref, ...tooltip } = useClipTooltip();
  return (
    <Tooltip {...tooltip}>
      <TooltipTrigger render={render}><span ref={ref} className="dpc-cut">{children}</span></TooltipTrigger>
      <TooltipContent>{children}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A paper in the desktop app, laid out like an author's or an institution's
 * page: a header with its mark, name and actions, then its abstract beside
 * its figures and facts. Each part keeps its place from one paper to the next.
 */
export function DesktopPaperCard({
  paper, card, visible, onScreen, publicMode, onAuthRequired, onAuthor,
  title: Title, mark: Mark, topics, conference, reason, citations, studyType, voiced, abstract, read, cite, tools,
}: {
  paper: Paper;
  card: RefObject<HTMLElement | null>;
  visible: boolean;
  /** False once no part of the card is left on screen. */
  onScreen: boolean;
  publicMode: boolean;
  onAuthRequired?: (reason: string) => void;
  /** An author's page is about to open. */
  onAuthor: () => void;
  title: 'h1' | 'h2';
  /** The glyph of the paper's area. */
  mark: Icon;
  topics: ReactNode;
  conference: ReactNode;
  /** Why the feed shows it. */
  reason?: string;
  /** Null when nobody has counted them. */
  citations: number | null;
  studyType?: string;
  /** Every paragraph has a stored recording. */
  voiced: boolean;
  abstract: ReactNode;
  read: ReactNode;
  cite: ReactNode;
  tools: ReactNode;
}) {
  const side = useRef<HTMLDivElement>(null);
  const { figures, boxed, changing } = useLaidOutFigures(usePaperFigures(paper, card, visible), side, onScreen);
  const some = figures?.length ? figures : null;
  const inColumn = some && boxed;
  const [figureTool, setFigureTool] = useState<HTMLElement | null>(null);
  const credits = { paper, publicMode, onAuthRequired, onOpen: onAuthor };
  const heading = Title === 'h1' ? 'h2' : 'h3';
  const Heading = heading;

  const count = citations?.toLocaleString('en-US');
  const cited = citations === 1 ? 'citation' : 'citations';
  const scopus = paper.sources?.primary === 'scopus' ? safeExternalUrl(paper.scopusCitedByUrl) : null;
  const venue = venueOf(paper, publicMode);
  const trialUrl = trialRegistrationUrl(paper.trialRegistration);
  const trial = trialUrl && (
    <a href={trialUrl} target="_blank" rel="noopener noreferrer"
      aria-label={`${paper.trialRegistration} on ClinicalTrials.gov (opens in your browser)`}>{paper.trialRegistration}</a>
  );
  const scopusName = `${count} ${cited} on Scopus (opens in your browser)`;
  // On a card without the Overview box: beside the authors, or in the facts
  // of one too narrow for both.
  const venueLine = venue && (
    <>
      <span className="visually-hidden">{venue.label}: </span>
      <CutText render={venue.path ? <Link to={venue.path} /> : undefined}>{venue.name}</CutText>
    </>
  );

  // Wide cards list the facts in a box of their own. Where that box has no
  // room, the header names them.
  const facts: [label: string, value: ReactNode][] = [
    ["Why it's here", reason],
    ['Published', paper.year],
    ['Citations', count && (scopus
      ? <a href={scopus} target="_blank" rel="noopener noreferrer" aria-label={scopusName}>{count} on Scopus</a>
      : count)],
    [venue?.label ?? '', venue?.path ? <Link to={venue.path}>{venue.name}</Link> : venue?.name],
    ['Study type', studyType],
    ['Registered trial', trial],
    ['Audio', voiced && 'Ready, free to listen'],
  ];
  const known = facts.filter(([, value]) => Boolean(value));

  return (
    <article className="dpc" data-figures={inColumn ? 'shown' : figures || !paper.authors.length ? undefined : 'expected'}
      data-changing={changing || undefined} style={{ '--area-accent': areaAccentForPaper(paper) }}>
      <header className="dpc-head">
        <span className="dpc-mark" aria-hidden="true"><Mark size={32} /></span>
        <div className="dpc-id">
          <Title className="dpc-title" lang={paper.language} data-long={paper.title?.length > LONG_TITLE || undefined}>
            <ScientificText>{paper.title}</ScientificText>
          </Title>
          <div className="dpc-sub">
            {topics}
            {conference}
            <DesktopByline {...credits} visible={visible} />
            {venueLine && <span className="dpc-venue">{venueLine}</span>}
          </div>
        </div>
        <div className="dpc-bar">
          <div className="dpc-tools">
            {read}
            {cite}
            <span className="dpc-rule" aria-hidden="true" />
            <div className="dpc-icons">{tools}</div>
            {/* Last, so a button that comes late moves none of the others. */}
            <span ref={setFigureTool} className="dpc-figure-tool" />
          </div>
          <ul className="dpc-facts" aria-label="About this paper">
            {paper.year && <li className="dpc-year">{paper.year}</li>}
            {count && (
              <li>
                {scopus
                  ? <a href={scopus} target="_blank" rel="noopener noreferrer" aria-label={scopusName}><b>{count}</b> {cited} on Scopus</a>
                  : <><b>{count}</b> {cited}</>}
              </li>
            )}
            {venueLine && <li className="dpc-venue">{venueLine}</li>}
            {studyType && <li>{studyType}</li>}
            {trial && <li>{trial}</li>}
            {voiced && <li><Headphones size={13} weight="bold" aria-hidden="true" /> Audio ready<span className="visually-hidden">, free to listen</span></li>}
            {reason && <li className="dpc-reason">{reason}</li>}
          </ul>
        </div>
      </header>
      <div className="dpc-body">
        <div className="dpc-main">{abstract}</div>
        <div ref={side} className="dpc-side">
          {some && (
            <DesktopFigures figures={some} boxed={boxed} title={paper.title} visible={visible} onScreen={onScreen} actions={figureTool} heading={heading} />
          )}
          {known.length > 0 && (
            <div className="dpc-box dpc-overview">
              <Heading>Overview</Heading>
              <dl>{known.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
            </div>
          )}
          {(!inColumn || changing) && paper.authors.length > 0 && (
            <DesktopAuthors {...credits} heading={heading} visible={visible} leaving={changing} />
          )}
        </div>
      </div>
    </article>
  );
}
