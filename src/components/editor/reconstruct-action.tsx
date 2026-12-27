import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import type { EditorReconstruction, EditorScope } from '../../models/latex-editor.ts';
import type { FullText } from '../../utils/full-text.ts';
import { thisComputer } from '../../services/desktop.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { reconstructionInput, reconstructionPrompt, reconstructionReadiness } from './reconstruction.ts';

const CC_FAQ = 'https://creativecommons.org/faq/';

/** What the viewer hands the editor for an agent reconstruction (pdf-viewer.tsx). */
export type ReconstructSource = {
  title: string;
  abstract?: string | null;
  /** The viewer's full text: undefined while it is asked for, null when there is none. */
  doc: FullText | null | undefined;
  textFailed: boolean;
  /** Why the agent cannot take the work now (none set up, or busy), or null when it can. */
  blocked: string | null;
  agentName: string;
  /** Opens the agent beside this paper and sends it the message. */
  send: (prompt: string) => void;
  onRetryText: () => void;
  onReadPaper: () => void;
};

function failure(cause: unknown) {
  return cause instanceof Error && cause.message ? cause.message : 'The project could not be prepared.';
}

/**
 * The missing-source state's offer to have the reader's own agent rebuild the paper as LaTeX from
 * its full text. A dialog says what that is before anything starts: why the source is missing is
 * not known, the result can be wrong, and the paper's license governs sharing what is made.
 */
export function ReconstructAction({ scope, source, onPrepared }: {
  scope: EditorScope;
  source: ReconstructSource;
  /** The project is ready. `notAsked`: why the agent was not asked to fill it, or null when it was. */
  onPrepared: (result: EditorReconstruction, notAsked: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { blocked, agentName, doc } = source;
  const readiness = reconstructionReadiness(source);
  const license = doc?.license?.trim() || null;

  // Preparing takes a while: what the viewer says about the agent by then is what counts, and an
  // editor closed meanwhile neither shows the project nor asks the agent.
  const sourceNow = useRef(source);
  useLayoutEffect(() => { sourceNow.current = source; });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const start = async () => {
    const input = doc ? reconstructionInput({ title: source.title, abstract: source.abstract, doc }) : null;
    if (!input) {
      setError('The paper’s full text is no longer whole here, so nothing was started.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await latexEditor.prepareReconstruction(scope, input);
      if (!mounted.current) return;
      setOpen(false);
      const notAsked = sourceNow.current.blocked;
      onPrepared(result, notAsked);
      if (notAsked === null) sourceNow.current.send(reconstructionPrompt(result));
    } catch (cause) {
      if (mounted.current) setError(failure(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (readiness.state === 'unavailable') {
    return (
      <div className="le-reconstruct" role="note">
        <p className="le-note-line">{readiness.reason}</p>
        <div className="le-reconstruct-actions">
          <Button variant="outline" size="sm" onClick={source.onReadPaper}>Read the paper</Button>
          {readiness.retry && <Button variant="ghost" size="sm" onClick={source.onRetryText}>Try again</Button>}
        </div>
      </div>
    );
  }

  const waiting = readiness.state === 'loading';
  return (
    <div className="le-reconstruct">
      <Button variant="outline" onClick={() => { setError(''); setOpen(true); }} disabled={waiting || blocked !== null}>
        <Sparkle size={16} aria-hidden="true" />
        Create LaTeX with my agent
      </Button>
      {(waiting || blocked) && <p className="le-note-line" role="status">{waiting ? 'Waiting for the paper’s text.' : blocked}</p>}
      {error && !open && <p className="le-error" role="alert">{error}</p>}

      <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
        <DialogContent className="le-reconstruct-dialog" overlayClassName="le-dialog-scrim" desktopInitialFocus={heading}>
          <DialogTitle ref={heading} tabIndex={-1}>Rebuild this paper as LaTeX?</DialogTitle>
          <DialogDescription>
            {agentName} rewrites the paper’s full text, as PaperTok loaded it, into a LaTeX project on {thisComputer()}, with the paper’s images copied in. It works in the chat beside the editor, on your own plan.
          </DialogDescription>
          <ul className="le-reconstruct-points">
            <li>PaperTok found no LaTeX source for this paper. That does not tell why: the authors may not have shared it, or it may be somewhere PaperTok does not look.</li>
            <li>The result can have errors in equations, tables, figures and references. Check it against the paper before you rely on it.</li>
            <li>
              The paper’s license decides what you may share. Some licenses, such as Creative Commons NoDerivatives (ND), do not allow sharing adapted versions. Check the license before you share or publish what you make.
              {' '}
              {/* The Mac app sends links to other sites to the browser (desktop-links.ts). */}
              <a href={CC_FAQ} target="_blank" rel="noopener noreferrer">
                Creative Commons FAQ
                <ExternalLinkIcon size={13} aria-hidden="true" /><span className="visually-hidden"> (opens in your browser)</span>
              </a>
            </li>
          </ul>
          <p className="le-reconstruct-license"><span className="le-label">License given with the text</span> <span className="le-mono">{license ?? 'None supplied'}</span></p>
          {error && <p className="le-error" role="alert">{error}</p>}
          <div className="le-note-actions le-reconstruct-foot">
            <DialogClose render={<Button variant="ghost" disabled={busy} />}>Cancel</DialogClose>
            <Button onClick={() => { void start(); }} disabled={busy} focusableWhenDisabled aria-busy={busy || undefined}>{busy ? 'Preparing the project…' : 'Create LaTeX'}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
