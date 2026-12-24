import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { CaretDown } from '@phosphor-icons/react';
import { useIsPageLeaving } from '../../hooks/use-page-arrival.ts';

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

const isEntrance = (name: string | undefined) => Boolean(name?.startsWith('ee-'));

function FactsList({ id, title, positionRef, revealed, children }: {
  id: string;
  title: string;
  positionRef: InspectorVisit['position'];
  revealed: boolean;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const leaving = useIsPageLeaving();

  useLayoutEffect(() => {
    if (positionRef.current) list.current!.scrollTop = positionRef.current;
  }, [positionRef]);

  // Facts arriving from here on open their own room (desktop-explorer.css, "Late
  // facts"). A return plays no entrance, so there is no end of one to wait for.
  useEffect(() => {
    const entering = list.current!.getAnimations?.({ subtree: true })
      .some(animation => isEntrance((animation as Partial<CSSAnimation>).animationName));
    if (!entering) list.current!.dataset.entered = '';
  }, []);

  return (
    <div ref={list} id={id} className="ee-facts-list" data-revealed={revealed || undefined} tabIndex={0} role="group" aria-label={`${title} details`}
      onAnimationEnd={event => {
        if (isEntrance(event.animationName)) event.currentTarget.dataset.entered = '';
      }}
      onScroll={event => { if (!leaving()) positionRef.current = event.currentTarget.scrollTop; }}>
      {children}
    </div>
  );
}

export function DesktopInspector({ title, type, ready, open, onToggle, positionRef, children }: {
  title: string;
  type: string;
  ready: boolean;
  open: boolean;
  onToggle: () => void;
  positionRef: InspectorVisit['position'];
  children: ReactNode;
}) {
  const id = useId();
  const [hadSkeleton, setHadSkeleton] = useState(!ready);
  if (!ready && !hadSkeleton) setHadSkeleton(true);
  // Said once the wait is worth a word, into a status that mounted empty: words
  // it already holds when it mounts are often not spoken.
  const [waitedFor, setWaitedFor] = useState(false);
  if (ready && waitedFor) setWaitedFor(false);
  useEffect(() => {
    if (ready) return undefined;
    const timer = setTimeout(() => setWaitedFor(true), 1_000);
    return () => clearTimeout(timer);
  }, [ready]);

  return (
    <aside className="explorer-inspector" aria-label={`${title} facts`}>
      <p className="visually-hidden" role="status">{waitedFor ? 'Loading details' : ''}</p>
      <button type="button" className="ee-facts-toggle" aria-controls={id} aria-expanded={open} onClick={onToggle}>
        {title} details <CaretDown size={12} aria-hidden="true" />
      </button>
      {ready
        ? <FactsList id={id} title={title} positionRef={positionRef} revealed={hadSkeleton}>{children}</FactsList>
        : <InspectorSkeleton id={id} type={type} />}
    </aside>
  );
}

/** The inspector before its facts: the overview, and the card nearly every profile has under it. */
export function InspectorSkeleton({ id, type }: { id?: string; type: string | undefined }) {
  const facts = type === 'author' || type === 'institution' ? 4 : type === 'source' ? 3 : 2;
  return (
    <div id={id} className="ee-facts-list" data-pending="" aria-hidden="true">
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
