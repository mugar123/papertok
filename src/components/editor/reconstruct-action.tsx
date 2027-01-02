import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import type { EditorReconstruction, EditorScope } from '../../models/latex-editor.ts';
import type { FullText } from '../../utils/full-text.ts';
import { thisComputer } from '../../services/desktop.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group.tsx';
import { preparePdfReconstruction, type PdfDocumentLike, type PdfReconstructionProgress } from './pdf-reconstruction.ts';
import { pdfReconstructionPrompt, reconstructionInput, reconstructionPrompt, reconstructionReadiness } from './reconstruction.ts';

const CC_FAQ = 'https://creativecommons.org/faq/';

/** What the viewer hands the editor for an agent reconstruction (pdf-viewer.tsx). */
export type ReconstructSource = {
  title: string;
  abstract?: string | null;
  /** The viewer's full text: undefined while it is asked for, null when there is none. */
  doc: FullText | null | undefined;
  /** License metadata from the paper record, used when full text is absent or omits a license. */
  license?: string | null;
  textFailed: boolean;
  /** The paper's PDF, for when there is no whole text: the one the viewer has open, or where to load it from. */
  pdf?: { existingDoc?: PdfDocumentLike | null; pdfUrl?: string | null; sourceUrl?: string | null; pageCount?: number | null } | null;
  /** Why the agent cannot take the work now (none set up, or busy), or null when it can. */
  blocked: string | null;
  agentName: string;
  /** Opens the agent beside this paper and sends it the message. */
  send: (prompt: string) => void;
  onRetryText: () => void;
  onReadPaper: () => void;
};

/** PDF.js names its own errors, and their messages are about the request, not for the reader. */
const PDF_ERROR = /^(?:Response|InvalidPDF|Password|UnknownError)Exception$/;

function failure(cause: unknown) {
  if (cause instanceof Error && PDF_ERROR.test(cause.name)) return cause.name === 'PasswordException' ? 'This PDF is locked with a password, so its pages cannot be prepared.' : 'The PDF could not be opened. Try again.';
  return cause instanceof Error && cause.message ? cause.message : 'The project could not be prepared.';
}

type PageChoice = { mode: 'all' | 'range'; from: string; to: string | null };
const ALL_PAGES: PageChoice = { mode: 'all', from: '1', to: null };

function pageRange(from: string, to: string, pageCount: number) {
  const start = Number(from);
  const end = Number(to);
  return Number.isInteger(start) && Number.isInteger(end) && start >= 1 && start <= end && end <= pageCount ? { start, end } : null;
}

function progressText({ phase, currentPage, totalPages }: PdfReconstructionProgress) {
  if (phase === 'loading') return 'Opening the PDF…';
  if (phase === 'finalizing') return 'Creating the project…';
  return `Preparing page ${currentPage} of ${totalPages}…`;
}

/** What a screen reader is told: about ten pages over the whole run, so a long PDF does not talk without pause. */
function spokenProgress(progress: PdfReconstructionProgress) {
  const step = Math.max(1, Math.ceil(progress.totalPages / 10));
  return progressText({ ...progress, currentPage: progress.currentPage - (progress.currentPage - 1) % step });
}

/**
 * The missing-source state's offer to have the reader's own agent rebuild the paper as LaTeX from
 * its full text or, when there is none, from its PDF. A dialog says what that is before anything starts: why the source is missing is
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
  const { blocked, agentName, doc, pdf } = source;
  const readiness = reconstructionReadiness({ ...source, hasPdf: Boolean(pdf && (pdf.existingDoc || pdf.pdfUrl)) });
  const fromPdf = readiness.state === 'ready-pdf';
  const license = doc?.license?.trim() || source.license?.trim() || null;

  const pageCount = pdf?.pageCount ?? pdf?.existingDoc?.numPages ?? null;
  const [pages, setPages] = useState(ALL_PAGES);
  const lastPage = pages.to ?? String(pageCount ?? '');
  const range = pages.mode === 'range' && pageCount ? pageRange(pages.from, lastPage, pageCount) : null;
  // The range is judged when the reader asks to start, and from then on as they correct it.
  const [checked, setChecked] = useState(false);
  const rangeWrong = pages.mode === 'range' && range === null;
  const fromField = useRef<HTMLInputElement>(null);
  const id = useId();
  // Kept after a cancel, so the progress stays as it was while the dialog leaves.
  const [progress, setProgress] = useState<PdfReconstructionProgress | null>(null);
  const preparation = useRef<AbortController | null>(null);

  // Preparing takes a while: what the viewer says about the agent by then is what counts, and an
  // editor closed meanwhile neither shows the project nor asks the agent.
  const sourceNow = useRef(source);
  useLayoutEffect(() => { sourceNow.current = source; });
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      preparation.current?.abort();
    };
  }, []);

  const run = async (prepare: () => Promise<EditorReconstruction>, prompt: (result: EditorReconstruction) => string, signal?: AbortSignal) => {
    const left = () => !mounted.current || signal?.aborted;
    setBusy(true);
    setError('');
    try {
      const result = await prepare();
      if (left()) return;
      setOpen(false);
      const notAsked = sourceNow.current.blocked;
      onPrepared(result, notAsked);
      if (notAsked === null) sourceNow.current.send(prompt(result));
    } catch (cause) {
      if (left()) return;
      setProgress(null);
      setError(failure(cause));
    } finally {
      if (!left()) setBusy(false);
    }
  };

  const start = async () => {
    const input = doc ? reconstructionInput({ title: source.title, abstract: source.abstract, doc }) : null;
    if (!input) {
      setError('The paper’s full text is no longer whole here, so nothing was started.');
      return;
    }
    await run(() => latexEditor.prepareReconstruction(scope, input), reconstructionPrompt);
  };

  const startPdf = async () => {
    if (rangeWrong) {
      setChecked(true);
      fromField.current?.focus();
      return;
    }
    const controller = new AbortController();
    preparation.current = controller;
    const { signal } = controller;
    setProgress({ phase: 'loading', currentPage: 0, totalPages: 0 });
    await run(() => preparePdfReconstruction({
      scope,
      title: source.title,
      existingDoc: pdf?.existingDoc,
      pdfUrl: pdf?.pdfUrl,
      sourceUrl: pdf?.sourceUrl,
      license,
      pageRange: range ?? undefined,
      signal,
      onProgress: next => { if (mounted.current && !signal.aborted) setProgress(next); },
    }), pdfReconstructionPrompt, signal);
  };

  // The wait ends with the press. What was under way cleans up after itself, and its outcome is dropped.
  const cancelPdf = () => {
    preparation.current?.abort();
    setBusy(false);
    setOpen(false);
  };

  const show = () => {
    setError('');
    setPages(ALL_PAGES);
    setChecked(false);
    setProgress(null);
    setOpen(true);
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
  const sharing = (
    <li>
      The paper’s license decides what you may share. Some licenses, such as Creative Commons NoDerivatives (ND), do not allow sharing adapted versions. Check the license before you share or publish what you make.
      {' '}
      {/* The Mac app sends links to other sites to the browser (desktop-links.ts). */}
      <a href={CC_FAQ} target="_blank" rel="noopener noreferrer">
        Creative Commons FAQ
        <ExternalLinkIcon size={13} aria-hidden="true" /><span className="visually-hidden"> (opens in your browser)</span>
      </a>
    </li>
  );
  const finalizing = progress?.phase === 'finalizing';
  return (
    <div className="le-reconstruct">
      <div className="le-reconstruct-actions">
        <Button variant="outline" onClick={show} disabled={waiting || blocked !== null}>
          <Sparkle size={16} aria-hidden="true" />
          {fromPdf ? 'Create LaTeX from PDF' : 'Create LaTeX with my agent'}
        </Button>
        {fromPdf && source.textFailed && <Button variant="ghost" onClick={source.onRetryText}>Load the text again</Button>}
      </div>
      {(waiting || blocked) && <p className="le-note-line" role="status">{waiting ? 'Waiting for the paper’s text.' : blocked}</p>}
      {fromPdf && !blocked && source.textFailed && <p className="le-note-line">The paper’s text could not be loaded. Your agent can work from its PDF instead.</p>}
      {error && !open && <p className="le-error" role="alert">{error}</p>}

      <Dialog
        open={open}
        onOpenChange={(next, details) => {
          if (!busy) setOpen(next);
          // Only Cancel stops a PDF: a stray Escape or a press outside would lose the pages already prepared.
          else if (fromPdf && details.reason === 'close-press' && !finalizing) cancelPdf();
        }}
      >
        {fromPdf ? (
          <DialogContent className="le-reconstruct-dialog" overlayClassName="le-dialog-scrim" desktopInitialFocus={heading} showClose={progress === null}>
            <DialogTitle ref={heading} tabIndex={-1}>Rebuild this paper from its PDF?</DialogTitle>
            <DialogDescription>
              PaperTok prepares an image and the text of each page on {thisComputer()}. {agentName} then reads the pages and writes the paper as a LaTeX project, in the chat beside the editor.
            </DialogDescription>
            <ul className="le-reconstruct-points">
              <li>
                {pageCount ? `This PDF has ${pageCount} ${pageCount === 1 ? 'page' : 'pages'}. ` : ''}There is no page limit. A long PDF takes several minutes and uses more of the session quota on your own plan. If the agent stops before the end, reply “continue” in the chat.
              </li>
              <li>Equations, numbers, tables, references and cropped figures can differ from the original PDF. Check them before you rely on the result.</li>
              {sharing}
            </ul>
            <p className="le-reconstruct-license"><span className="le-label">License given with the paper</span> <span className="le-mono">{license ?? 'None supplied'}</span></p>
            {progress ? (
              <div className="le-reconstruct-progress">
                <p className="le-note-line" aria-hidden="true">{progressText(progress)}</p>
                <div
                  className="le-progress"
                  role="progressbar"
                  aria-label="Preparing the PDF"
                  aria-valuemin={0}
                  aria-valuemax={progress.totalPages || undefined}
                  aria-valuenow={progress.totalPages ? progress.currentPage : undefined}
                  aria-valuetext={progressText(progress)}
                >
                  <span style={{ transform: `scaleX(${progress.totalPages ? progress.currentPage / progress.totalPages : 0})` }} />
                </div>
              </div>
            ) : pageCount !== null && pageCount > 1 && (
              <div className="le-reconstruct-pages">
                <span className="le-label" id={`${id}-pages`}>Pages</span>
                <RadioGroup aria-labelledby={`${id}-pages`} value={pages.mode} onValueChange={(mode: PageChoice['mode']) => setPages(current => ({ ...current, mode }))}>
                  <Label className="le-reconstruct-choice"><RadioGroupItem value="all" />All pages (1–{pageCount})</Label>
                  <Label className="le-reconstruct-choice"><RadioGroupItem value="range" />A range of pages</Label>
                </RadioGroup>
                {pages.mode === 'range' && (
                  <div className="le-reconstruct-range">
                    {([['from', 'From', pages.from], ['to', 'To', lastPage]] as const).map(([field, label, value]) => (
                      <div key={field}>
                        <Label htmlFor={`${id}-${field}`}>{label}</Label>
                        <Input
                          id={`${id}-${field}`}
                          ref={field === 'from' ? fromField : undefined}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={pageCount}
                          step={1}
                          value={value}
                          onChange={event => { const typed = event.currentTarget.value; setPages(current => ({ ...current, [field]: typed })); }}
                          aria-invalid={checked && rangeWrong ? true : undefined}
                          aria-describedby={checked && rangeWrong ? `${id}-wrong` : undefined}
                        />
                      </div>
                    ))}
                  </div>
                )}
                {checked && rangeWrong && <p className="le-error" id={`${id}-wrong`} role="alert">Enter whole pages from 1 to {pageCount}, with From no higher than To.</p>}
              </div>
            )}
            <p className="visually-hidden" role="status" aria-live="polite">{progress && spokenProgress(progress)}</p>
            {error && <p className="le-error" role="alert">{error}</p>}
            <div className="le-note-actions le-reconstruct-foot">
              <DialogClose render={<Button variant="ghost" disabled={finalizing} focusableWhenDisabled />}>Cancel</DialogClose>
              <Button onClick={() => { void startPdf(); }} disabled={progress !== null} focusableWhenDisabled aria-busy={busy || undefined}>{progress ? 'Preparing the PDF…' : 'Create LaTeX'}</Button>
            </div>
          </DialogContent>
        ) : (
          <DialogContent className="le-reconstruct-dialog" overlayClassName="le-dialog-scrim" desktopInitialFocus={heading}>
            <DialogTitle ref={heading} tabIndex={-1}>Rebuild this paper as LaTeX?</DialogTitle>
            <DialogDescription>
              {agentName} rewrites the paper’s full text, as PaperTok loaded it, into a LaTeX project on {thisComputer()}, with the paper’s images copied in. It works in the chat beside the editor, on your own plan.
            </DialogDescription>
            <ul className="le-reconstruct-points">
              <li>PaperTok found no LaTeX source for this paper. That does not tell why: the authors may not have shared it, or it may be somewhere PaperTok does not look.</li>
              <li>The result can have errors in equations, tables, figures and references. Check it against the paper before you rely on it.</li>
              {sharing}
            </ul>
            <p className="le-reconstruct-license"><span className="le-label">License given with the text</span> <span className="le-mono">{license ?? 'None supplied'}</span></p>
            {error && <p className="le-error" role="alert">{error}</p>}
            <div className="le-note-actions le-reconstruct-foot">
              <DialogClose render={<Button variant="ghost" disabled={busy} />}>Cancel</DialogClose>
              <Button onClick={() => { void start(); }} disabled={busy} focusableWhenDisabled aria-busy={busy || undefined}>{busy ? 'Preparing the project…' : 'Create LaTeX'}</Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
