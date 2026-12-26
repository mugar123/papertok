import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { useIsPageLeaving } from '../../hooks/use-page-arrival.ts';
import { useSkeletonHandover } from '../../hooks/use-skeleton-handover.ts';

export interface InspectorVisit {
  position: RefObject<number | null>;
  /** The panel was shown with its facts, so a return opens on them. */
  ready: boolean;
  open: boolean;
  summary: boolean;
  summaryExpandable: boolean;
  biography: boolean;
  participants: boolean;
}

function FactsList({ id, title, positionRef, revealed, arriving, children }: {
  id: string;
  title: string;
  positionRef: InspectorVisit['position'];
  /** They took a skeleton's place, so they have no entrance of their own. */
  revealed: boolean;
  /** They are taking it now. */
  arriving: boolean;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const leaving = useIsPageLeaving();

  useLayoutEffect(() => {
    if (positionRef.current) list.current!.scrollTop = positionRef.current;
  }, [positionRef]);

  // Facts arriving from here on open their own room (desktop-explorer.css, "Late
  // facts"). The ones already here need a style first, or they would open theirs too.
  useEffect(() => {
    list.current!.getBoundingClientRect();
    list.current!.dataset.entered = '';
  }, []);

  return (
    <div ref={list} id={id} className="ee-facts-list" data-revealed={revealed || undefined} data-arriving={arriving ? '' : undefined}
      tabIndex={0} role="group" aria-label={`${title} details`}
      onScroll={event => { if (!leaving()) positionRef.current = event.currentTarget.scrollTop; }}>
      {children}
    </div>
  );
}

/**
 * The facts beside the list. Until they are ready a skeleton holds their place, and on the Mac it
 * stays on top of them while it dissolves (desktop-explorer.css, "The page arriving"). The panel
 * has no `title` until its entity is known, and nothing to say either.
 */
export function DesktopInspector({ title, type, visit, instant, isPageArriving, ready, open, onToggle, positionRef, children }: {
  title?: string;
  type: string;
  /** What the facts are being waited for, and whether they replace the skeleton at once. */
  visit: string;
  instant: boolean;
  /** The header is taking its skeleton's place, and so is the button a narrow window opens the facts from. */
  isPageArriving: boolean;
  ready: boolean;
  open: boolean;
  onToggle: () => void;
  positionRef: InspectorVisit['position'];
  children?: ReactNode;
}) {
  const id = useId();
  const arriving = Boolean(useSkeletonHandover(visit, !ready, instant, () => []));
  const [hadSkeleton, setHadSkeleton] = useState(!ready);
  if (!ready && !hadSkeleton) setHadSkeleton(true);
  // Said once the wait is worth a word, into a status that mounted empty: words
  // it already holds when it mounts are often not spoken.
  const waiting = !ready && Boolean(title);
  const [waitedFor, setWaitedFor] = useState(false);
  if (!waiting && waitedFor) setWaitedFor(false);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(() => setWaitedFor(true), 1_000);
    return () => clearTimeout(timer);
  }, [waiting]);

  return (
    <aside className="explorer-inspector" aria-hidden={title ? undefined : true} aria-label={title && `${title} facts`}>
      <p className="visually-hidden" role="status">{waitedFor ? 'Loading details' : ''}</p>
      {title && (
        <button type="button" className="ee-facts-toggle" data-arriving={isPageArriving ? '' : undefined}
          aria-controls={id} aria-expanded={open} onClick={onToggle}>
          {title} details <CaretDown size={12} aria-hidden="true" />
        </button>
      )}
      {(!title || isPageArriving) && <span className="ex-skel ee-skel-toggle" data-leaving={title ? '' : undefined} aria-hidden="true" />}
      {title && ready && <FactsList id={id} title={title} positionRef={positionRef} revealed={hadSkeleton} arriving={arriving}>{children}</FactsList>}
      {(!ready || arriving) && <InspectorSkeleton id={ready ? undefined : id} type={type} leaving={ready} />}
    </aside>
  );
}

/** The inspector before its facts: the overview, and the card nearly every profile has under it. */
function InspectorSkeleton({ id, type, leaving }: { id?: string; type: string; leaving: boolean }) {
  const facts = type === 'author' || type === 'institution' ? 4 : type === 'source' ? 3 : 2;
  return (
    <div id={id} className="ee-facts-list ee-facts-wait" data-pending={leaving ? undefined : ''} data-leaving={leaving ? '' : undefined} aria-hidden="true">
      <div className="ee-overview">
        <div className="ex-skel ee-skel-heading" />
        <div className="ehc-stats-grid">
          {Array.from({ length: facts }, (_, i) => (
            <div key={i} className="ehc-stat-box">
              <span className="ex-skel ex-skel-stat-value" />
              <span className="ex-skel ex-skel-stat-label" />
            </div>
          ))}
        </div>
      </div>
      <div>
        <div className="ex-skel ee-skel-heading" />
        {type === 'author'
          ? <div className="ex-skel ex-skel-plot" />
          : <div className="ehc-wiki-skeleton"><span /><span /><span /></div>}
      </div>
    </div>
  );
}
