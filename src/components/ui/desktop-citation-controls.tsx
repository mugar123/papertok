import type { MouseEventHandler, ReactNode, Ref } from 'react';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import './desktop-citation-controls.css';

type Step = { label: string; onClick: MouseEventHandler<HTMLButtonElement>; text?: ReactNode };

export function DesktopCitationControls({ back, close, firstRef }: {
  back?: Step;
  close: ReactNode;
  firstRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <>
      {back && (
        <button type="button" className="desktop-citation-control" ref={firstRef}
          onClick={back.onClick} aria-label={back.label} title="Back">
          <ArrowLeft size={18} aria-hidden="true" />
          {back.text}
        </button>
      )}
      {close}
    </>
  );
}
