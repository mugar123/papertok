import { Suspense, useCallback, useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { ArrowsOut } from '@phosphor-icons/react/dist/csr/ArrowsOut';
import { BookOpen } from '@phosphor-icons/react/dist/csr/BookOpen';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { FilePdf } from '@phosphor-icons/react/dist/csr/FilePdf';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { thisComputer } from '../../services/desktop.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import { useCopyNotice } from '../ui/use-copy-notice.ts';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import Petri from '../onboarding/petri.tsx';
import { copyText } from '../../utils/clipboard.ts';
import type { LatexLogError } from './latex-log.ts';
import { PdfPages } from '../pdf/desktop-reader-parts.ts';
import { Working } from '../ui/working.tsx';
import { PdfZoomControls } from '../pdf/pdf-zoom-controls.tsx';
import { pdfZoomShortcut, usePdfZoom, type PdfZoom } from '../../hooks/use-pdf-zoom.ts';
import '../feed/skeleton-card.css';

/**
 * The page a PDF is on its way to: a sheet where the first page will be, with a paper's title,
 * abstract and columns as placeholders, and the words for what is under way across it. On its
 * own it is there at once and still, its shimmer held for the first moments (latex-editor.css).
 * `soon` brings it in at once, for a build the reader has just asked for. `cover` lays it over
 * pages that are being drawn, after the first moments, so pages drawn quickly are not preceded
 * by a flash of it, its words held back for a wait that turns out long; `still`, it is already
 * there, taking over from the sheet a build showed.
 */
function PreviewWait({ children, note, soon = false, cover = false, still = false }: { children: string; note?: string; soon?: boolean; cover?: boolean; still?: boolean }) {
  return (
    <div className="le-wait" data-soon={soon || undefined} data-cover={cover || undefined} data-still={still || undefined}>
      <div className="le-wait-sheet">
        <div className="le-wait-top" aria-hidden="true">
          <span className="sk-block" style={{ width: '72%', height: 13 }} />
          <span className="sk-block" style={{ width: '46%', height: 13 }} />
          <span className="sk-block" style={{ width: '30%', marginTop: 10 }} />
        </div>
        <p className="le-wait-words" role="status">
          <Working>{children}</Working>
          {note && <span>{note}</span>}
        </p>
        <div className="le-wait-columns" aria-hidden="true">
          {[0, 1].map(column => (
            <div key={column}>
              {[100, 96, 100, 91, 100, 97, 62, 0, 100, 94, 100, 88].map((width, index) => <span key={index} className="sk-block" style={{ width: `${width}%`, visibility: width ? undefined : 'hidden' }} />)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * A PDF's pages in the preview. One that cannot be read, or drawn here, says so with Try again,
 * which opens it again, instead of loading for ever (`attempt` makes a new document for PDF.js).
 * A new `src` (the next build) is drawn over the pages on view, at the page and the line they show.
 */
function PreviewPages({ src, title, what, onReady, onFailure, onFailedChange, showLoading = true, building = false, zoom = null }: {
  src: string; title: string; what: string; onReady?: () => void;
  onFailure?: (message: string) => void; showLoading?: boolean;
  /** Whether a failure shows in place of the pages, told on every change and once at first. */
  onFailedChange?: (failed: boolean) => void;
  /** The built PDF's zoom; a project file's PDF fits the column. */
  zoom?: PdfZoom | null;
  /** The build that made this PDF showed its sheet: the sheet stays until the pages are drawn. */
  building?: boolean;
}) {
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const reportReady = useEffectEvent(() => onReady?.());
  const reportFailure = useEffectEvent((message: string) => onFailure?.(message));
  const reportFailed = useEffectEvent((shown: boolean) => onFailedChange?.(shown));
  const drawn = useCallback(() => setReady(true), []);
  useEffect(() => { if (ready) reportReady(); }, [ready]);
  const [failure, setFailure] = useState<{ attempt: number; src: string; kind: 'unavailable' | 'undrawable' } | null>(null);
  // A failure is the document's: the next build's PDF is opened afresh.
  const failed = failure?.attempt === attempt && failure.src === src ? failure.kind : null;
  // Stable for one document: PdfPages reads its document again when these change. A failure
  // replaces the pages, so the ones mounted after it are drawn, and waited for, from the start.
  const unavailable = useCallback(() => { setReady(false); setFailure({ attempt, src, kind: 'unavailable' }); }, [attempt, src]);
  const undrawable = useCallback(() => { setReady(false); setFailure({ attempt, src, kind: 'undrawable' }); }, [attempt, src]);
  useEffect(() => { reportFailed(Boolean(failed)); }, [failed]);
  useEffect(() => {
    if (failed) reportFailure(failed === 'unavailable' ? 'The PDF could not be opened.' : 'The PDF could not be drawn here.');
  }, [failed]);
  if (failed) {
    return (
      <EmptyState
        className="le-empty"
        as="h3"
        role="alert"
        icon
        art={<WarningCircle size={26} aria-hidden="true" />}
        title={failed === 'unavailable' ? 'The PDF could not be opened' : 'The PDF could not be drawn here'}
        actions={<Button onClick={() => { setReady(false); setAttempt(count => count + 1); }}>Try again</Button>}
      >
        {failed === 'unavailable' ? `PaperTok could not read ${what}.` : `PaperTok could not draw the pages of ${what}.`}
      </EmptyState>
    );
  }
  return (
    <>
      {showLoading && !ready && <PreviewWait cover still={building}>Loading PDF…</PreviewWait>}
      <Suspense fallback={null}>
        <PdfPages key={attempt} src={src} title={title} onUnavailable={unavailable} onUndrawable={undrawable} onDrawn={drawn} arrive={showLoading} loading={null} zoom={zoom} />
      </Suspense>
    </>
  );
}

/** An image is revealed only after decoding; old requests cannot reveal a later selection. */
function PreviewImage({ file, onReady, onFailure }: {
  file: Extract<FilePreview, { state: 'image' }>;
  onReady: () => void;
  onFailure: () => void;
}) {
  const image = useRef<HTMLImageElement | null>(null);
  const enlarge = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [expanded, setExpanded] = useState(false);
  const ready = useEffectEvent(onReady);
  const failed = useEffectEvent(onFailure);
  useEffect(() => {
    const node = image.current;
    if (!node || typeof node.decode !== 'function') return;
    let current = true;
    void node.decode().then(() => { if (current) ready(); }, () => { if (current) failed(); });
    return () => { current = false; };
  }, [file.url]);
  return (
    <figure className="le-figure">
      <img ref={image} src={file.url} alt={`Project file ${file.path}`}
        onLoad={event => { if (typeof event.currentTarget.decode !== 'function') onReady(); }}
        onError={onFailure} />
      <figcaption>
        <span title={file.path}>{file.path}</span>
        <Button ref={enlarge} variant="ghost" size="icon-sm" aria-label="Enlarge image" aria-haspopup="dialog"
          title="Enlarge image" onClick={() => setExpanded(true)}>
          <ArrowsOut size={15} aria-hidden="true" />
        </Button>
      </figcaption>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="le-image-dialog" overlayClassName="le-dialog-scrim" desktopInitialFocus={heading} finalFocus={enlarge}>
          <DialogTitle ref={heading} tabIndex={-1} title={file.path}>{file.path}</DialogTitle>
          <img src={file.url} alt={`Project file ${file.path}`} />
        </DialogContent>
      </Dialog>
    </figure>
  );
}

function CopyLog({ log }: { log: string }) {
  const copy = useCopyNotice(log);
  return (
    <Button variant="ghost" size="sm" onClick={() => { void copy(() => copyText(log), 'Could not copy the log', 'Log copied'); }}>
      <Copy size={15} aria-hidden="true" />
      Copy log
    </Button>
  );
}

/** TeX writes its verdict last (the pages written, or where it stopped), so the log opens at its end. */
function openAtEnd(node: HTMLPreElement | null) {
  if (node) node.scrollTop = node.scrollHeight;
}

const errorCount = (count: number) => `${count} ${count === 1 ? 'error' : 'errors'}`;

/** What the last build did, in one line over its log. */
function buildState(build: BuildOutcome, building: boolean) {
  if (build.log === null) return building ? 'Building the PDF.' : 'Saved PDF available.';
  if (building) return 'Building. The log below is from the last build.';
  const count = build.errors.length;
  if (build.success) return count ? `The PDF was built, but TeX reported ${errorCount(count)}.` : 'Built without errors.';
  return count ? `The build failed with ${errorCount(count)}.` : 'The build failed, and TeX named no error. The end of the log says why.';
}

export type PreviewView = 'pdf' | 'file' | 'log';

/** The last build: its PDF if one was made, and what the log says went wrong. */
export type BuildOutcome = {
  pdfUrl: string | null; success: boolean; log: string | null; errors: LatexLogError[];
  /** The current build failed and the preview retains an earlier PDF. */
  stale: boolean;
  /** A restored PDF predates the source now on disk. This does not imply a failed build. */
  sourceChanged?: boolean;
  buildId: string | null;
};

/** A project file shown on its own: a figure, a PDF asset, or one that cannot be shown. */
export type FilePreview =
  | { path: string; state: 'loading' }
  | { path: string; state: 'image'; url: string }
  | { path: string; state: 'pdf'; url: string }
  | { path: string; state: 'unsupported' }
  | { path: string; state: 'failed'; message: string };

/**
 * The column beside the source: the built PDF, a project file shown on its own, and the build's
 * errors. Tabs keep each one a click or an arrow key away.
 */
export function LatexPreview({ view, onViewChange, build, building, file, shownFile = null, onFileReady, onFileFailed, onRetryFile, errorsAt, onOpenInReader = null, openingInReader = false, restore = null }: {
  view: PreviewView;
  onViewChange: (view: PreviewView) => void;
  build: BuildOutcome | null;
  building: boolean;
  file: FilePreview | null;
  shownFile?: Extract<FilePreview, { url: string }> | null;
  onFileReady?: (url: string) => void;
  onFileFailed?: (url: string, message: string) => void;
  onRetryFile?: () => void;
  errorsAt: (error: LatexLogError) => void;
  /** Opens this build in the Reader: as native text, or as its PDF when it has no Reader text. */
  onOpenInReader?: ((buildId: string, withPointer: boolean) => void) | null;
  openingInReader?: boolean;
  restore?: { state: 'loading' } | { state: 'failed'; message: string; retry: () => void } | null;
}) {
  const errorCount = build?.errors.length ?? 0;
  const assets = shownFile ? [shownFile] : [];
  if (file && 'url' in file && file.url !== shownFile?.url) assets.push(file);
  const fileBusy = file?.state === 'loading' || Boolean(file && 'url' in file && file.url !== shownFile?.url);
  const staleNote = useId();
  const errors = useId();
  // The action is about the PDF on screen, so it is offered on that tab only.
  const openBuild = view === 'pdf' && build?.pdfUrl ? build.buildId : null;
  // The built PDF's zoom, kept across builds. Its control, before Open in Reader, and its keys,
  // from anywhere in the preview, are there while the PDF tab draws pages, not over a failure; the
  // control, when it goes with the focus, hands it to the PDF tab.
  const zoom = usePdfZoom('editor');
  const [failedPdf, setFailedPdf] = useState<string | null>(null);
  const zoomShown = view === 'pdf' && Boolean(build?.pdfUrl) && failedPdf !== build?.pdfUrl;
  const preview = useRef<HTMLDivElement>(null);
  const activeTab = () => preview.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? null;
  const earlier = build?.stale || build?.sourceChanged || Boolean(build?.pdfUrl && restore);
  // A build that showed its sheet (there was no PDF to keep on view) hands the sheet to the PDF it
  // made: it stays, without a gap, until that PDF's pages are drawn, through another build begun
  // meanwhile. A build beside drawn pages, or one that made no PDF, hands nothing over.
  const [wasBuilding, setWasBuilding] = useState(building);
  const [sheet, setSheet] = useState<'none' | 'building' | 'handed'>(building && !build?.pdfUrl ? 'building' : 'none');
  if (wasBuilding !== building) {
    setWasBuilding(building);
    setSheet(building ? (sheet === 'handed' ? 'handed' : build?.pdfUrl ? 'none' : 'building') : sheet !== 'none' && build?.pdfUrl ? 'handed' : 'none');
  }
  return (
    <Tabs ref={preview} className="le-preview" value={view} onValueChange={(next: PreviewView) => onViewChange(next)}
      onKeyDown={zoomShown ? event => { if (event.currentTarget.contains(event.target as Node)) pdfZoomShortcut(event, zoom); } : undefined}>
      <div className="le-preview-head">
        <TabsList variant="pill" className="le-preview-tabs" aria-label="Beside the source">
          <TabsTrigger value="pdf">PDF</TabsTrigger>
          <TabsTrigger value="file" disabled={!file}>File</TabsTrigger>
          <TabsTrigger value="log">
            Errors
            {errorCount > 0 && <span className="le-count" aria-label={`, ${errorCount}`}>{errorCount}</span>}
          </TabsTrigger>
        </TabsList>
        {zoomShown && <PdfZoomControls zoom={zoom} compact focusAfter={activeTab} />}
        {openBuild && onOpenInReader && (
          // The label stays while it opens, so the head keeps its width and focus stays on it.
          <Button
            variant="ghost"
            size="sm"
            className="le-preview-open"
            onClick={event => onOpenInReader(openBuild, event.detail > 0)}
            disabled={openingInReader}
            focusableWhenDisabled
            aria-busy={openingInReader || undefined}
            aria-describedby={earlier ? staleNote : undefined}
            title={`Read this ${earlier ? 'earlier ' : ''}compiled version in the Paper tab`}
          >
            <BookOpen size={15} aria-hidden="true" />
            <span className="le-preview-open-label">Open in Reader</span>
          </Button>
        )}
      </div>

      <div className="le-preview-panels">
      <TabsContent value="pdf" className={`le-preview-panel${build?.pdfUrl ? ' le-preview-pages' : ''}`} keepMounted inert={view !== 'pdf'}>
        {build?.pdfUrl ? (
          <>
            {restore ? (
              <div id={staleNote} className="le-note-line le-preview-note" role={view === 'pdf' ? restore.state === 'failed' ? 'alert' : 'status' : undefined}>
                {restore.state === 'failed' ? <>
                  <p>The latest saved PDF could not be opened. Showing the previous PDF.</p>
                  <p>{restore.message}</p>
                  <Button size="sm" variant="ghost" onClick={restore.retry}>Try again</Button>
                </> : 'Opening the latest saved PDF. Showing the previous PDF.'}
              </div>
            ) : earlier && <p id={staleNote} className="le-note-line le-preview-note" role="status">{build.stale
              ? 'The last build failed. This is the PDF from the build before it.'
              : 'The source has changed since this PDF was built. Build again to include your latest edits.'}</p>}
            <div className="le-pdf">
              <PreviewPages src={build.pdfUrl} title="Built PDF" what="the built PDF" building={sheet === 'handed'} onReady={() => setSheet('none')} onFailure={() => setSheet('none')}
                onFailedChange={failed => setFailedPdf(failed ? build.pdfUrl ?? null : null)} zoom={zoom} />
            </div>
          </>
        ) : !building && restore?.state === 'loading' ? (
          <PreviewWait>Opening the saved PDF…</PreviewWait>
        ) : !building && restore?.state === 'failed' ? (
          <EmptyState className="le-empty" as="h3" role={view === 'pdf' ? 'alert' : undefined} icon art={<WarningCircle size={26} aria-hidden="true" />}
            title="The saved PDF could not be opened" actions={<Button onClick={restore.retry}>Try again</Button>}>
            {restore.message}
          </EmptyState>
        ) : building ? (
          <PreviewWait soon note={`TeX is running on ${thisComputer()}.`}>Building the PDF…</PreviewWait>
        ) : (
          <EmptyState
            className="le-empty"
            as="h3"
            icon
            art={<FilePdf size={26} aria-hidden="true" />}
            title={build ? 'The build made no PDF' : 'No PDF built yet'}
          >
            {build ? 'TeX stopped before writing a PDF. The Errors tab lists what it reported.'
              : `Build PDF runs TeX on ${thisComputer()} and shows the result here. Saving comes first.`}
          </EmptyState>
        )}
      </TabsContent>

      <TabsContent value="file" className="le-preview-panel" keepMounted inert={view !== 'file'} aria-busy={fileBusy}>
        <p className="visually-hidden" role="status">
          {fileBusy ? `Opening ${file?.path}...` : file && 'url' in file ? `${file.path} loaded.` : ''}
        </p>
        {fileBusy && <div className="le-file-loading" aria-hidden="true"><Petri pose="download" /></div>}
        {file?.state === 'unsupported' && (
          <EmptyState className="le-empty" as="h3" title="This file cannot be shown here">
            {file.path} is not text, an image or a PDF. It stays in the project and in exports.
          </EmptyState>
        )}
        {file?.state === 'failed' && (
          <EmptyState className="le-empty" as="h3" role="alert" title="The file could not be opened"
            actions={onRetryFile && <Button onClick={() => {
              activeTab()?.focus({ preventScroll: true });
              onRetryFile();
            }}>Try again</Button>}>
            {file.path}: {file.message}
          </EmptyState>
        )}
        {assets.length > 0 && <div className="le-file-stack">
          {assets.map(asset => {
            const pending = shownFile?.url !== asset.url;
            return <div key={asset.url} className="le-file-asset" data-pending={pending || undefined} inert={pending} aria-hidden={pending || undefined}>
              {asset.state === 'image' ? (
                <PreviewImage file={asset} onReady={() => onFileReady?.(asset.url)}
                  onFailure={() => onFileFailed?.(asset.url, 'The image could not be decoded.')} />
              ) : (
                <div className="le-pdf">
                  <PreviewPages src={asset.url} title={asset.path} what={asset.path} showLoading={false}
                    onReady={() => onFileReady?.(asset.url)} onFailure={message => onFileFailed?.(asset.url, message)} />
                </div>
              )}
            </div>;
          })}
        </div>}
      </TabsContent>

      <TabsContent value="log" className="le-preview-panel le-log">
        {!build && !building && restore?.state === 'loading' ? <p className="le-file-status" role="status"><Working>Checking for a saved PDF…</Working></p> : !build && !building && restore?.state === 'failed' ? (
          <EmptyState className="le-empty" as="h3" role="alert" icon art={<WarningCircle size={26} aria-hidden="true" />}
            title="The saved PDF could not be opened" actions={<Button onClick={restore.retry}>Try again</Button>}>
            {restore.message}
          </EmptyState>
        ) : !build ? (
          <EmptyState
            className="le-empty"
            as="h3"
            icon
            art={<FileText size={26} aria-hidden="true" />}
            title={building ? 'Building the PDF' : 'No build yet'}
          >
            {building ? 'TeX’s log appears here when the build finishes.' : `Build PDF runs TeX on ${thisComputer()}. Its full log appears here.`}
          </EmptyState>
        ) : (
          <>
            <div className="le-log-head">
              <p className="le-log-state" data-failed={!building && !build.success ? '' : undefined}>{buildState(build, building)}</p>
              {build.log && <CopyLog log={build.log} />}
            </div>
            {build.errors.length > 0 && (
              <ol className="le-errors" aria-label="Build errors" tabIndex={0}>
                {build.errors.map((error, index) => (
                  <li key={`${index}:${error.message}`}>
                    <WarningCircle size={15} aria-hidden="true" />
                    <span className="le-error-message" id={`${errors}-${index}`}>{error.message}</span>
                    {error.line !== undefined ? (
                      <Button variant="ghost" size="sm" className="le-error-place" aria-describedby={`${errors}-${index}`} onClick={() => errorsAt(error)}>
                        {error.path ? `${error.path}:${error.line}` : `Line ${error.line}`}
                      </Button>
                    ) : <span className="le-error-place le-mono">No line given</span>}
                  </li>
                ))}
              </ol>
            )}
            {build.log ? (
              <pre ref={openAtEnd} className="le-log-text" role="region" aria-label="TeX log" tabIndex={0}>{build.log}</pre>
            ) : <p className="le-log-none">{build.log === null
              ? 'The log for this saved PDF is not kept between visits. Build again to see a new log.'
              : 'TeX wrote no log.'}</p>}
          </>
        )}
      </TabsContent>
      </div>
    </Tabs>
  );
}
