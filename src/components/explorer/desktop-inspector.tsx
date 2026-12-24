import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { CaretDown } from '@phosphor-icons/react';
import { useIsPageLeaving } from '../../hooks/use-page-arrival.ts';

export interface InspectorVisit {
  position: RefObject<number | null>;
  open: boolean;
  summary: boolean;
  summaryExpandable: boolean;
  biography: boolean;
  participants: boolean;
}

export function DesktopInspector({ title, open, onToggle, positionRef, children }: {
  title: string;
  open: boolean;
  onToggle: () => void;
  positionRef: InspectorVisit['position'];
  children: ReactNode;
}) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const leaving = useIsPageLeaving();

  useLayoutEffect(() => {
    if (positionRef.current) list.current!.scrollTop = positionRef.current;
  }, [positionRef]);

  return (
    <aside className="explorer-inspector" aria-label={`${title} facts`}>
      <button type="button" className="ee-facts-toggle" aria-controls={id} aria-expanded={open} onClick={onToggle}>
        {title} details <CaretDown size={12} aria-hidden="true" />
      </button>
      <div ref={list} id={id} className="ee-facts-list" tabIndex={0} role="group" aria-label={`${title} details`}
        onAnimationEnd={event => {
          if (event.target === event.currentTarget) event.currentTarget.dataset.entered = '';
        }}
        onScroll={event => { if (!leaving()) positionRef.current = event.currentTarget.scrollTop; }}>
        {children}
      </div>
    </aside>
  );
}
