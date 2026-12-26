import { X } from '@phosphor-icons/react/dist/csr/X';
import { DesktopCitationControls } from '../ui/desktop-citation-controls.tsx';
import './reader-return-controls.css';

export function ReaderReturnControls({ back, close, shell }: { back: () => void; close: () => void; shell?: boolean }) {
  return <div className="reader-return-controls" role="group" aria-label="Reader navigation">
    <DesktopCitationControls back={{ label: shell ? 'Back from Paper' : 'Back', onClick: back, text: shell ? <span className="reader-page-label">Paper</span> : null }} close={
      <button type="button" className="desktop-citation-control" onClick={close} aria-label="Close to feed" title="Close to feed"><X size={18} aria-hidden="true" /></button>
    } />
  </div>;
}
