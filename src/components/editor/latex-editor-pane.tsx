import { useCallback, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { FileArchive } from '@phosphor-icons/react/dist/csr/FileArchive';
import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { FloppyDisk } from '@phosphor-icons/react/dist/csr/FloppyDisk';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { UsersThree } from '@phosphor-icons/react/dist/csr/UsersThree';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import type { EditorFile, EditorOverleafStatus, EditorReaderAnnotationSnapshot, ReaderAnnotationsAvailability, EditorPdfReconstructionSummary, EditorProject, EditorScope, EditorSync } from '../../models/latex-editor.ts';
import type { EditorReaderAnnotationSync } from '../../hooks/use-editor-reader-annotations.ts';
import type { HighlightReadProblem } from '../../services/user-highlight-service.ts';
import { AgentSessionContext } from '../../context/agent-session-context.ts';
import { desktopShortcut, platformKeys, primaryModifier, thisComputer } from '../../services/desktop.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { buildReaderPreview, openReaderSource } from '../../services/reader-latex-sync.ts';
import { warmOverleafProjects } from '../../services/overleaf-account.ts';
import { overleafAnswer } from '../../utils/profile-session-caches.ts';
import { toast } from 'sonner';
import { Button } from '../ui/button.tsx';
import { actionStart, sameAccount, toastError, toastForAccount, type ActionStart } from '../ui/toast.ts';
import { EmptyState } from '../ui/empty-state.tsx';
import { ProjectRail } from './project-rail.tsx';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '../ui/alert-dialog.tsx';
import { LatexSourceEditor, type LatexSourceHandle } from './latex-source-editor.tsx';
import { LatexPreview, type BuildOutcome, type FilePreview, type PreviewView } from './latex-preview.tsx';
import { OverleafDialog } from './overleaf-dialog.tsx';
import { SourceLines, SourceLoading, SourcePlaceholders } from './source-loading.tsx';
import { EditorBar } from './editor-bar.tsx';
import { PaneResizer } from './pane-resizer.tsx';
import { columnLayout, FILES_DEFAULT, FILES_MIN, PREVIEW_DEFAULT, PREVIEW_MIN, SEPARATOR } from './column-layout.ts';
import { buildBlockedByHighlights, buildHighlightsNotice, placementDialogCopy, placementRetryRuns, placementSummary, unplacedAnnotations, type UnplacedAnnotation } from './reader-placement.ts';
import { PlacementBanner, PlacementDialog, PlacementIndicator, type PlacementIndicatorHandle } from './reader-placement-ui.tsx';
import { AgentChatButton, type AgentToggle } from './agent-chat-button.tsx';
import { alignEditorColumns, prepareFileSlide, pushEditor, type EditorPush } from './agent-push.ts';
import { HistoryDialog } from './history-dialog.tsx';
import { ReconstructAction, type ReconstructSource } from './reconstruct-action.tsx';
import { useOverleafLive } from './use-overleaf-live.ts';
import { latexLogErrors, type LatexLogError } from './latex-log.ts';
import { base64Blob } from './editor-bytes.ts';
import { setAside, settleWrite, type EditorBuffer } from './editor-buffer.ts';
import { readEditorDrafts, writeEditorDrafts, type EditorDraft } from './editor-drafts.ts';
import './latex-editor.css';
import './desktop-editor.css';

type ProjectFile = EditorProject['files'][number];
/** A text file as it was read and as it is now. `draft` keeps the reader's text when they load a newer version over it. */
/**
 * `opened`: the project answered the opening itself, so it arrives where the opening's placeholders stand.
 * `arrival`: a notice to show as the project opens, about what preparing it found.
 */
type Load = { state: 'loading' } | { state: 'missing' } | { state: 'failed'; message: string } | { state: 'ready'; project: EditorProject; opened?: true; arrival?: string };

function failure(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

function missingFiguresNotice(count: number) {
  if (count === 0) return '';
  return count === 1
    ? '1 figure image could not be downloaded. The LaTeX and PDF of this version show a placeholder in its place.'
    : `${count} figure images could not be downloaded. The LaTeX and PDF of this version show a placeholder in place of each one.`;
}

function preparedPages({ totalPages, pageStart, pageEnd, scannedLikely }: EditorPdfReconstructionSummary) {
  const whole = pageStart === 1 && pageEnd === totalPages;
  const pages = whole ? `${totalPages} ${totalPages === 1 ? 'page' : 'pages'} of the PDF prepared.`
    : pageStart === pageEnd ? `Page ${pageStart} of ${totalPages} prepared from the PDF.`
      : `Pages ${pageStart}–${pageEnd} of ${totalPages} prepared from the PDF.`;
  return scannedLikely ? `${pages} The PDF looks scanned, with little or no selectable text, so your agent reads the page images.` : pages;
}

/** The versions whose missing figures were said: going back to one opens its project again. */
const toldMissing = new Set<string>();

/** How long after the last keystroke edits are saved. */
const AUTOSAVE_MS = 1000;

const SOURCE_NAMES: Record<EditorProject['source'], string> = { arxiv: 'arXiv source', import: 'Imported project', overleaf: 'Overleaf project', reconstruction: 'Agent reconstruction', version: 'My version' };

/**
 * The paper's LaTeX source in the Mac app, in place of the web's AI summary: the project's files,
 * the source in CodeMirror, and beside it the built PDF, the project's figures and the build's errors.
 * A version saved from Reader text has its own local project. Opening Original still shows the
 * authors' source or the reader's imported, reconstructed or linked project.
 */
interface EditorVisibility {
  /** Under another tab the editor stays mounted, unseen and out of reach, so its edits survive. */
  hidden: boolean;
  reviewHighlights?: boolean;
  readerVisible?: boolean;
  selectedReaderTab?: () => HTMLElement | null;
}

type ReaderFailure = { message: string; retry?: (withPointer: boolean) => void };

export default function LatexEditorPane({ scope, arxivId, title, hidden, reviewHighlights, readerVisible = true, selectedReaderTab, instant = false, agent, reconstruct = null, readerAnnotations = null, readerAnnotationsStatus = 'checking', readerAnnotationsProblem = null, readerAnnotationSync, readerAnnotationsReconnect, onOpenInReader, readerFailure }: {
  scope: EditorScope;
  arxivId?: string;
  title: string;
  /** Opened from the keyboard: the project arrives at once, without the fade. */
  instant?: boolean;
  agent: AgentToggle | null;
  onOpenInReader?: (buildId: string, withPointer: boolean) => Promise<void>;
  readerFailure?: ReaderFailure;
  /** The reader's own agent can rebuild the paper as LaTeX from its full text or its PDF (reconstruct-action.tsx). */
  reconstruct?: ReconstructSource | null;
  /** The reader's saved highlights and notes (PDFViewer), to name the ones waiting for a place. */
  readerAnnotations?: EditorReaderAnnotationSnapshot | null;
  /**
   * Whether the reader's saved highlights and notes are in: the source is not built before they
   * are, so a PDF never leaves them out. Until the viewer says, they count as still loading.
   */
  readerAnnotationsStatus?: ReaderAnnotationsAvailability;
  /** Why the account gave no highlights, when `readerAnnotationsStatus` is `unavailable`. */
  readerAnnotationsProblem?: HighlightReadProblem | null;
  /** Where the reader's highlights stand in the source: the reader's sync (PDFViewer) owns it. */
  readerAnnotationSync: EditorReaderAnnotationSync;
  /** Asks the reader's account again for its highlights (PDFViewer), when they could not be loaded. */
  readerAnnotationsReconnect?: () => void;
} & EditorVisibility) {
  const { uid, paperKey, sourceId } = scope;
  const [attempt, setAttempt] = useState(0);
  // Each answer is kept with the request it answers, so a new paper, account or retry shows loading at once.
  const request = `${uid}\n${paperKey}\n${sourceId ?? ''}\n${arxivId ?? ''}\n${attempt}`;
  const [answer, setAnswer] = useState<{ request: string; load: Load } | null>(null);
  const load: Load = answer?.request === request ? answer.load : { state: 'loading' };
  const setLoad = (next: Load) => setAnswer({ request, load: next });
  const [importing, setImporting] = useState<'folder' | 'zip' | null>(null);
  const [overleafOpen, setOverleafOpen] = useState(false);
  // Reaching for Link Overleaf lists a signed-in account's projects before the press.
  const reachOverleaf = () => { if (overleafAnswer.get(uid)?.connected) warmOverleafProjects(uid); };

  const onScreen = useEffectEvent(() => !hidden && readerVisible);
  useEffect(() => {
    let current = true;
    const settle = (next: Load) => { if (current) setAnswer({ request, load: next }); };
    const opened = (project: EditorProject) => {
      if (!current) return;
      const version = `${uid}\n${paperKey}\n${project.id}`;
      const arrival = toldMissing.has(version) ? '' : missingFiguresNotice(project.missingFigures?.length ?? 0);
      if (arrival && onScreen()) toldMissing.add(version);
      settle({ state: 'ready', project, opened: true, arrival });
    };
    const project = sourceId ? openReaderSource(latexEditor, { uid, paperKey }, sourceId, title)
      : latexEditor.open({ uid, paperKey }, arxivId);
    project.then(
      project => (project ? opened(project) : settle({ state: 'missing' })),
      (cause: unknown) => settle({ state: 'failed', message: failure(cause, 'The source project could not be opened.') }),
    );
    return () => { current = false; };
  }, [uid, paperKey, arxivId, request, sourceId, title]);

  // A retry or a successful import removes its own button. The Editor tab
  // remains reachable through the next loading state, even in another layout.
  const leaveStatus = (action: HTMLElement) => {
    if (action.ownerDocument.activeElement === action) selectedReaderTab?.()?.focus({ preventScroll: true });
  };
  const importProject = async (kind: 'folder' | 'zip', action: HTMLElement) => {
    const startedAt = actionStart();
    setImporting(kind);
    try {
      const project = await latexEditor.import({ uid, paperKey }, kind);
      if (project && sameAccount(startedAt)) {
        leaveStatus(action);
        setLoad({ state: 'ready', project });
      }
    } catch (cause) {
      toastError(failure(cause, 'The project could not be imported.'), { startedAt });
    } finally {
      setImporting(null);
    }
  };

  const agentButton = agent && <AgentChatButton agent={agent} />;
  // The opening bar and the open project's bar are separate elements, so focus on the opening
  // bar's agent chat is handed to the new bar's when the project arrives. A ref's cleanup runs
  // before React removes its element, while it still has focus. The hand-off lasts one commit:
  // the workspace's mount takes it before this pane's own layout effect clears it.
  const agentFocusHandoff = useRef(false);
  const openingAgent = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return undefined;
    return () => { agentFocusHandoff.current = node === node.ownerDocument.activeElement; };
  }, []);
  const agentFocused = useCallback(() => agentFocusHandoff.current, []);
  useLayoutEffect(() => { agentFocusHandoff.current = false; });

  if (load.state === 'ready') {
    // Keyed by account and paper too: another account never sees this one's open files or drafts in memory.
    return <Workspace key={`${uid}\n${paperKey}\n${load.project.id}`} agentFocused={agentFocused} arxivId={arxivId} overPlaceholders={load.opened === true && !instant} scope={scope} title={title} initial={load.project} agent={agent} hidden={hidden} reviewHighlights={reviewHighlights} readerVisible={readerVisible} selectedReaderTab={selectedReaderTab} instant={instant} arrival={load.arrival} readerAnnotations={readerAnnotations} readerAnnotationsStatus={readerAnnotationsStatus} readerAnnotationsProblem={readerAnnotationsProblem} readerAnnotationSync={readerAnnotationSync} readerAnnotationsReconnect={readerAnnotationsReconnect} onOpenInReader={onOpenInReader} readerFailure={readerFailure} />;
  }

  return (
    <section className={load.state === 'loading' ? 'le-pane' : 'le-pane le-pane--status'} aria-label="Editor" hidden={hidden} inert={hidden || !readerVisible} data-instant={instant || undefined}>
      {load.state === 'loading'
        ? <SourceLoading title={title} arxivId={arxivId} agent={agent} agentRef={openingAgent} />
        : agentButton && <div className="le-status-bar">{agentButton}</div>}
      {load.state === 'failed' && (
        <EmptyState
          className="le-empty"
          role="alert"
          icon
          art={<WarningCircle size={26} aria-hidden="true" />}
          title="The source could not be opened"
          actions={<Button onClick={event => {
            leaveStatus(event.currentTarget);
            setAttempt(count => count + 1);
          }}>Try again</Button>}
        >
          {load.message}
        </EmptyState>
      )}
      {load.state === 'missing' && (
        <EmptyState
          className="le-empty"
          title="No LaTeX source for this paper"
          actions={(
            <>
              <Button onClick={event => { void importProject('folder', event.currentTarget); }} disabled={importing !== null} focusableWhenDisabled aria-busy={importing === 'folder' || undefined}>
                <FolderOpen size={16} aria-hidden="true" />
                {importing === 'folder' ? 'Importing…' : 'Import a folder'}
              </Button>
              <Button variant="outline" onClick={event => { void importProject('zip', event.currentTarget); }} disabled={importing !== null} focusableWhenDisabled aria-busy={importing === 'zip' || undefined}>
                <FileArchive size={16} aria-hidden="true" />
                {importing === 'zip' ? 'Importing…' : 'Import a .zip'}
              </Button>
              <Button variant="outline" onPointerEnter={reachOverleaf} onFocus={reachOverleaf} onClick={() => setOverleafOpen(true)} disabled={importing !== null} focusableWhenDisabled>
                <UsersThree size={16} aria-hidden="true" />
                Link Overleaf
              </Button>
            </>
          )}
        >
          {arxivId
            ? 'PaperTok found no LaTeX source for this paper on arXiv. If you have the source, import it or link its Overleaf project.'
            : 'PaperTok looks for LaTeX source on arXiv, and this paper is not there. If you have the source, import it or link its Overleaf project.'}
        </EmptyState>
      )}
      {load.state === 'missing' && reconstruct && (
        <ReconstructAction
          scope={{ uid, paperKey }}
          source={reconstruct}
          onPrepared={(result, notAsked) => {
            const unsaved = result.figures.filter(figure => figure.status !== 'saved').length;
            const arrival = [
              // A PDF's notice stands over the source for as long as the project does (`le-provenance`).
              result.pdf ? preparedPages(result.pdf) : result.notice,
              unsaved && !result.pdf ? `${unsaved} ${unsaved === 1 ? 'image was' : 'images were'} not copied as usable files; figure-manifest.json says why.` : '',
              notAsked ? `Your agent was not asked to fill the project: ${notAsked}` : '',
            ].filter(Boolean).join(' ');
            setLoad({ state: 'ready', project: result.project, arrival });
          }}
        />
      )}
      <OverleafDialog
        open={overleafOpen}
        onOpenChange={setOverleafOpen}
        scope={{ uid, paperKey }}
        project={null}
        onProject={project => setLoad({ state: 'ready', project })}
      />
    </section>
  );
}

function Workspace({ agentFocused, arxivId, overPlaceholders, scope, title, initial, agent, hidden, reviewHighlights, readerVisible, selectedReaderTab, instant, arrival, readerAnnotations, readerAnnotationsStatus, readerAnnotationsProblem, readerAnnotationSync, readerAnnotationsReconnect, onOpenInReader, readerFailure }: {
  /** Whether the opening bar's agent chat had focus as it was removed (LatexEditorPane). */
  agentFocused: () => boolean;
  arxivId?: string;
  /** The project takes the place of the opening's placeholders, with the pointer (LatexEditorPane). */
  overPlaceholders: boolean;
  scope: EditorScope;
  readerAnnotations: EditorReaderAnnotationSnapshot | null;
  readerAnnotationsStatus: ReaderAnnotationsAvailability;
  readerAnnotationsProblem: HighlightReadProblem | null;
  readerAnnotationSync: EditorReaderAnnotationSync;
  readerAnnotationsReconnect?: () => void;
  instant: boolean;
  arrival?: string;
  title: string;
  initial: EditorProject;
  agent: AgentToggle | null;
  onOpenInReader?: (buildId: string, withPointer: boolean) => Promise<void>;
  readerFailure?: ReaderFailure;
} & EditorVisibility) {
  const { uid, paperKey, sourceId } = scope;
  const [project, setProject] = useState(initial);
  // Until its first file is read, the source column keeps the placeholder lines the opening drew
  // (source-loading.tsx), so the source replaces them in place, never an empty column.
  const [arrive, setArrive] = useState(() => initial.files.some(file => file.kind === 'text'));
  // The opening's placeholders stay over the project that takes their place for a moment and
  // dissolve (latex-editor.css), so the frame is never empty between the two. Once: they are gone
  // when the Editor's tab is shown again. A project imported or reconstructed had none before it.
  const [landing, setLanding] = useState(overPlaceholders);
  // Focus on the opening bar's agent chat stays on the agent chat: this bar's.
  const agentButton = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (agentFocused()) agentButton.current?.focus();
  }, [agentFocused]);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [openText, setOpenText] = useState<string | null>(null);
  const [dirty, setDirty] = useState<ReadonlySet<string>>(new Set());
  const [conflicts, setConflicts] = useState<ReadonlySet<string>>(new Set());
  // How many drafts each file has set aside, for the banner that offers them back.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, number>>(new Map());
  const countDrafts = (path: string, count: number) => setDrafts((current) => {
    if ((current.get(path) ?? 0) === count) return current;
    const next = new Map(current);
    if (count) next.set(path, count); else next.delete(path);
    return next;
  });
  const [status, setStatus] = useState(arrival ?? '');
  const [error, setError] = useState('');
  // Saving is automatic: what the bar says about it (autosave below).
  const [saveState, setSaveState] = useState<{ kind: 'idle' | 'saving' | 'saved' | 'failed' }>({ kind: 'idle' });
  const [building, setBuilding] = useState(false);
  const buildRunning = useRef(false);
  const buildNotice = useRef<string | number | undefined>(undefined);
  const [exporting, setExporting] = useState(false);
  const exportNotice = useRef<string | number | undefined>(undefined);
  const [build, setBuild] = useState<BuildOutcome | null>(null);
  const buildNow = useRef(build);
  const commitBuild = useCallback((next: BuildOutcome) => {
    buildNow.current = next;
    setBuild(next);
  }, []);
  const [savedBuild, setSavedBuild] = useState<{ state: 'loading' } | { state: 'ready' } | { state: 'failed'; message: string }>({ state: 'loading' });
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const undoRestore = useRef<{ build: BuildOutcome | null } | null>(null);
  const [openingInReader, setOpeningInReader] = useState(false);
  const [view, setView] = useState<PreviewView>('pdf');
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [shownFile, setShownFile] = useState<Extract<FilePreview, { url: string }> | null>(null);
  const assetUrls = useRef(new Set<string>());
  const assetGeneration = useRef(0);
  const assetRequest = useRef<{ file: ProjectFile; generation: number; failed: boolean } | null>(null);
  const [overleafOpen, setOverleafOpen] = useState(false);
  // `instant`: opened or closed from the keyboard, so it comes and goes at once.
  const [history, setHistory] = useState({ open: false, instant: false });
  const active = !hidden && readerVisible;
  if (!active && history.open) setHistory({ open: false, instant: true });
  // The Overleaf project linked to this paper, if any, and whether the account may write to it.
  const [overleaf, setOverleaf] = useState<EditorOverleafStatus | null>(null);
  const linked = Boolean(overleaf?.connected && overleaf.projectId);
  // Reaching for Overleaf lists the account's projects before the press, when the dialog will offer them.
  const reachOverleaf = () => { if (overleaf?.connected && !overleaf.projectId) warmOverleafProjects(uid); };
  const readOnly = linked && Boolean(overleaf?.readOnly);
  const buffers = useRef(new Map<string, EditorBuffer>());
  // The autosave (`save`, below): the pending timer, and the latest save for timers and closing to call.
  const autosaveTimer = useRef<number | undefined>(undefined);
  const saveNow = useRef<(manual?: boolean) => Promise<boolean>>(() => Promise.resolve(true));
  const editor = useRef<LatexSourceHandle | null>(null);
  const alive = useRef(true);
  const urls = useRef(new Set<string>());
  useEffect(() => {
    alive.current = true;
    const owned = urls.current;
    return () => {
      alive.current = false;
      if (buildNotice.current !== undefined) toast.dismiss(buildNotice.current);
      if (exportNotice.current !== undefined) toast.dismiss(exportNotice.current);
      owned.forEach(url => URL.revokeObjectURL(url));
      owned.clear();
    };
  }, []);
  const objectUrl = useCallback((blob: Blob) => {
    const url = URL.createObjectURL(blob);
    urls.current.add(url);
    return url;
  }, []);
  const dropUrl = useCallback((url: string | null | undefined) => {
    if (!url || !urls.current.delete(url)) return;
    URL.revokeObjectURL(url);
  }, []);

  // Retain at most the visible file and its replacement while that replacement is read and drawn.
  useEffect(() => {
    for (const url of assetUrls.current) {
      if (url === shownFile?.url || (preview && 'url' in preview && url === preview.url)) continue;
      dropUrl(url);
      assetUrls.current.delete(url);
    }
  }, [preview, shownFile, dropUrl]);

  useEffect(() => {
    let current = true;
    let reading = 0;
    const owner = { uid, paperKey };
    const restore = async (publication = false, attachment?: string) => {
      if (!current || !alive.current) return;
      // An attachment for an older version must not cancel an in-flight read of the current one.
      let asked = attachment ? reading : ++reading;
      const before = buildNow.current;
      try {
        const latest = await latexEditor.readerLatest({ ...owner, sourceId }, true);
        if (!current || !alive.current || asked !== reading) return;
        if (attachment) {
          if (latest?.buildId !== attachment) return;
          asked = ++reading;
        }
        const undone = (!latest || latest.hasPdf === false) && undoRestore.current?.build === before;
        const differentText = latest?.source === 'reader' && latest.buildId !== before?.buildId;
        if ((undone || differentText) && before?.pdfUrl && buildNow.current === before) {
          if (before.success) {
            buildNow.current = null;
            setBuild(null);
          } else {
            commitBuild({ ...before, pdfUrl: null, buildId: null, stale: false });
          }
          dropUrl(before.pdfUrl);
        }
        if (latest && before?.pdfUrl && before === buildNow.current && before.buildId === latest.buildId
          && Boolean(before.sourceChanged) !== latest.stale) {
          commitBuild({ ...before, sourceChanged: latest.stale });
        }
        if (latest && latest.hasPdf !== false && latest.buildId !== buildNow.current?.buildId) {
          // An explicit id reads the latest PDF without selecting it in Reader.
          if (!buildNow.current?.pdfUrl) setSavedBuild({ state: 'loading' });
          const pdf = await latexEditor.readerPdf(owner, latest.buildId);
          if (!current || !alive.current || asked !== reading) return;
          if (pdf?.buildId !== latest.buildId) throw new Error('The saved PDF is no longer available. Try again or build the source.');
          const previous = buildNow.current;
          if (previous === before || !previous?.pdfUrl) {
            const pdfUrl = objectUrl(base64Blob(pdf.pdfBase64, 'application/pdf'));
            // A build may finish while this read is out. Keep its verdict and log; a failed
            // build can still use the retained PDF, but must never become a reported success.
            commitBuild(previous && previous.log !== null && (!previous.pdfUrl || (!publication && !previous.success))
              ? { ...previous, pdfUrl, buildId: pdf.buildId, stale: !previous.success, sourceChanged: pdf.stale || latest.stale }
              : { pdfUrl, buildId: pdf.buildId, success: true, log: null, errors: [], stale: false, sourceChanged: pdf.stale || latest.stale });
            dropUrl(previous?.pdfUrl);
          }
        }
        undoRestore.current = null;
        setSavedBuild({ state: 'ready' });
      } catch (cause) {
        if (current && alive.current && asked === reading) setSavedBuild(buildNow.current !== before && buildNow.current?.pdfUrl
          ? { state: 'ready' }
          : { state: 'failed', message: failure(cause, 'The saved PDF could not be read.') });
      }
    };
    // Publication can finish while this pane is retained under Reader. Subscribe before
    // restoring so a publication during opening cannot leave the preview on an older build.
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => { if (current) stops.push(stop); else stop(); };
    Promise.all([
      latexEditor.onReaderOpened(owner, () => { void restore(true); }).then(keep),
      latexEditor.onReaderPdfAttached(owner, id => { void restore(true, id); }).then(keep),
      latexEditor.onReaderPublicationChanged(owner, event => {
        if (!current || !event.undone) return;
        undoRestore.current = { build: buildNow.current };
        void restore(true);
      }).then(keep),
    ]).then(
      () => { if (active) void restore(); },
      cause => { if (current && alive.current) setSavedBuild({ state: 'failed', message: failure(cause, 'Reader changes could not be followed. Try again.') }); },
    );
    return () => { current = false; stops.forEach(stop => stop()); };
  }, [uid, paperKey, sourceId, restoreAttempt, objectUrl, commitBuild, dropUrl, active]);

  const markDirty = (path: string, isDirty: boolean) => setDirty(current => {
    if (current.has(path) === isDirty) return current;
    const next = new Set(current);
    if (isDirty) next.add(path); else next.delete(path);
    return next;
  });
  const toggleIn = (setter: typeof setConflicts, path: string, on: boolean) => setter(current => {
    if (current.has(path) === on) return current;
    const next = new Set(current);
    if (on) next.add(path); else next.delete(path);
    return next;
  });

  // Unsaved edits are kept on this Mac for the account and paper (editor-drafts.ts), so closing the
  // reader, the window or the app loses none. A conflicted file, or a draft set aside for a newer
  // version, comes back set aside: restoring it is the reader's choice, never a silent save over others'.
  const conflictsNow = useRef(conflicts);
  useLayoutEffect(() => { conflictsNow.current = conflicts; });
  // Whether the unsaved work is kept on this Mac now. Over the budget or with storage full it is not,
  // and the bar says so for as long as that lasts, not once.
  const [keptOnMac, setKeptOnMac] = useState(true);
  const persistTimer = useRef<number | undefined>(undefined);
  // Drafts kept from an earlier visit and not yet given back to their file: read once, at opening.
  // Each is applied when its file is first read, by whatever reads it first; until then it is
  // kept as it was, so a file that cannot be read now loses nothing.
  const draftKey = sourceId ? 'version:' + paperKey : paperKey;
  // A draft from an earlier build comes back as a conflict if this file has changed.
  const draftOwner = sourceId ? 'my-version' : initial.id;
  const [keptAtOpen] = useState(() => readEditorDrafts(uid, draftKey, draftOwner));
  const unrecovered = useRef<Record<string, EditorDraft>>({ ...keptAtOpen });
  /**
   * A file's buffer as first read, with its kept draft given back: as unsaved edits when the file is
   * unchanged since, set aside when it is not. Says which, so the caller can mark it.
   */
  const firstBuffer = (path: string, read: EditorFile): { buffer: EditorBuffer; restored: boolean } => {
    const buffer: EditorBuffer = { saved: read.content, current: read.content, revision: read.revision, asides: [] };
    const draft = unrecovered.current[path];
    if (!draft) return { buffer, restored: false };
    delete unrecovered.current[path];
    buffer.asides = draft.asides.filter(text => text !== read.content);
    let restored = false;
    if (draft.text !== null && draft.text !== read.content) {
      // Typed on the version still on disk, and not waiting on a choice: it is the editor's text
      // again. Otherwise it comes back set aside, as the newest draft.
      if (!draft.conflict && draft.revision === read.revision) {
        buffer.current = draft.text;
        restored = true;
      } else buffer.asides = setAside(buffer, draft.text);
    }
    return { buffer, restored };
  };
  /** Marks a buffer that came back with kept work, and lets the bar and autosave know. */
  const markRecovered = (path: string, buffer: EditorBuffer, restored: boolean) => {
    if (restored) {
      markDirty(path, true);
      // Restored edits were typed on the version still on disk, so they save as any edit does.
      window.clearTimeout(autosaveTimer.current);
      autosaveTimer.current = window.setTimeout(() => { void saveNow.current(); }, AUTOSAVE_MS);
    }
    if (buffer.asides.length) countDrafts(path, buffer.asides.length);
  };

  const persistDrafts = useCallback(() => {
    window.clearTimeout(persistTimer.current);
    persistTimer.current = undefined;
    // Drafts not yet given back stay as they were kept; the open files' work is written over them.
    const files: Record<string, EditorDraft> = Object.fromEntries(Object.entries(unrecovered.current).filter(([path]) => !buffers.current.has(path)));
    for (const [path, buffer] of buffers.current) {
      // Both kinds of unsaved work are kept: the text in the editor, and every draft set aside.
      const text = buffer.current !== buffer.saved ? buffer.current : null;
      if (text === null && buffer.asides.length === 0) continue;
      files[path] = { revision: buffer.revision, text, asides: buffer.asides, ...(conflictsNow.current.has(path) ? { conflict: true as const } : {}) };
    }
    const kept = writeEditorDrafts(uid, draftKey, draftOwner, files);
    if (alive.current) setKeptOnMac(kept);
  }, [uid, draftKey, draftOwner]);
  const schedulePersist = () => {
    window.clearTimeout(persistTimer.current);
    persistTimer.current = window.setTimeout(persistDrafts, 300);
  };
  useEffect(() => {
    const flush = () => {
      if (persistTimer.current !== undefined) persistDrafts();
      // Closing the paper or the window saves what is edited; the kept draft covers a save that does not finish.
      if (autosaveTimer.current !== undefined) void saveNow.current();
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [persistDrafts]);


  // Whether a project is linked shows in the bar before the Overleaf dialog is ever opened. It is
  // read again when the account signs in to Overleaf or out of it, which Settings can do too.
  const overleafSignedIn = useSyncExternalStore(overleafAnswer.subscribe, () => overleafAnswer.get(uid)?.connected);
  useEffect(() => {
    if (sourceId) return;
    let current = true;
    latexEditor.overleafStatus({ uid, paperKey }).then(next => { if (current) setOverleaf(next); }, () => undefined);
    return () => { current = false; };
  }, [uid, paperKey, overleafSignedIn, sourceId]);

  const openRequest = useRef(0);
  const openFile = async (file: ProjectFile) => {
    setError('');
    // Only the file asked for last may take the editor: an earlier read answering late does not.
    const asked = ++openRequest.current;
    if (file.kind === 'text') {
      const kept = buffers.current.get(file.path);
      if (kept) {
        setOpenText(kept.current);
        setOpenPath(file.path);
        return;
      }
      try {
        const read = await latexEditor.read(scope, file.path);
        if (!alive.current) return;
        // Read meanwhile by another route, the buffer there is the one with the latest work.
        if (!buffers.current.has(file.path)) {
          const { buffer, restored } = firstBuffer(file.path, read);
          buffers.current.set(file.path, buffer);
          markRecovered(file.path, buffer, restored);
        }
        if (asked !== openRequest.current) return;
        setOpenText(buffers.current.get(file.path)!.current);
        setOpenPath(file.path);
      } catch (cause) {
        if (alive.current && asked === openRequest.current) setError(`${file.path} could not be read. ${failure(cause, '')}`.trim());
      }
      return;
    }
    setView('file');
    const previous = assetRequest.current;
    if (previous?.file.path === file.path && previous.generation === assetGeneration.current && !previous.failed) return;
    const request = { file, generation: assetGeneration.current, failed: false };
    assetRequest.current = request;
    setPreview({ path: file.path, state: file.kind === 'binary' ? 'unsupported' : 'loading' });
    if (file.kind === 'binary') {
      setShownFile(null);
      return;
    }
    try {
      const asset = await latexEditor.asset(scope, file.path);
      if (!alive.current || assetRequest.current !== request || request.generation !== assetGeneration.current) return;
      const url = objectUrl(base64Blob(asset.dataBase64, asset.mime));
      assetUrls.current.add(url);
      setPreview({ path: file.path, state: file.kind === 'pdf' ? 'pdf' : 'image', url });
    } catch (cause) {
      if (!alive.current || assetRequest.current !== request || request.generation !== assetGeneration.current) return;
      request.failed = true;
      setPreview({ path: file.path, state: 'failed', message: failure(cause, 'The file could not be read.') });
    }
  };

  // The root file opens first; without one, the first .tex file. Every file with kept work is read
  // with it, so its drafts come back (firstBuffer). A file the reader opened meanwhile keeps the editor.
  const openFirst = useEffectEvent(() => {
    const first = initial.files.find(file => file.path === initial.rootFile && file.kind === 'text')
      ?? initial.files.find(file => file.kind === 'text' && file.path.endsWith('.tex'))
      ?? initial.files.find(file => file.kind === 'text');
    const keptPaths = Object.keys(keptAtOpen).filter(path => initial.files.some(file => file.path === path && file.kind === 'text'));
    const paths = [...new Set([...(first ? [first.path] : []), ...keptPaths])];
    if (!paths.length) return undefined;
    const asked = openRequest.current;
    const startedAt = actionStart();
    let current = true;
    void Promise.all(paths.map(path => latexEditor.read(scope, path).then(read => ({ path, read }), (cause: unknown) => ({ path, cause })))).then((reads) => {
      if (!current || !alive.current) return;
      const back: string[] = [];
      for (const item of reads) {
        if (!('read' in item)) {
          if (item.path === first?.path && asked === openRequest.current) setError(`${item.path} could not be read. ${failure(item.cause, '')}`.trim());
          continue;
        }
        if (buffers.current.has(item.path)) continue;
        const { buffer, restored } = firstBuffer(item.path, item.read);
        buffers.current.set(item.path, buffer);
        markRecovered(item.path, buffer, restored);
        if (restored || buffer.asides.length) back.push(item.path);
      }
      const opening = first && buffers.current.get(first.path);
      if (first && opening && asked === openRequest.current) {
        setOpenText(opening.current);
        setOpenPath(first.path);
      }
      if (back.length) toastForAccount(startedAt, `Your unsaved edits to ${back.length === 1 ? back[0] : `${back.length} files`} are back from your last visit.`);
      setArrive(false);
    });
    return () => { current = false; };
  });
  useEffect(() => openFirst(), []);

  const onChange = (path: string, text: string) => {
    const buffer = buffers.current.get(path);
    if (!buffer) return;
    buffer.current = text;
    markDirty(path, text !== buffer.saved);
    schedulePersist();
    // Saved a moment after the typing stops; the bar says so at once, with no motion.
    window.clearTimeout(autosaveTimer.current);
    autosaveTimer.current = window.setTimeout(() => { void saveNow.current(); }, AUTOSAVE_MS);
  };

  /** Applies native code's answer to a write of `sent` (editor-buffer.ts, settleWrite). */
  const takeWritten = (path: string, sent: string, written: EditorFile): 'saved' | 'conflict' | null => {
    const buffer = buffers.current.get(path);
    if (!buffer) return null;
    const outcome = settleWrite(buffer, sent, written);
    buffers.current.set(path, outcome.buffer);
    if (outcome.kind === 'conflict') {
      toggleIn(setConflicts, path, true);
      markDirty(path, true);
      setStatus(`${path} was saved with your collaborators’ edits while you kept typing. Choose which version to keep.`);
    } else {
      if (outcome.show !== null) editor.current?.reload(path, outcome.show);
      const shown = buildNow.current;
      if (sourceId && shown?.pdfUrl && !shown.sourceChanged) commitBuild({ ...shown, sourceChanged: true });
      markDirty(path, outcome.buffer.current !== outcome.buffer.saved);
    }
    schedulePersist();
    return outcome.kind;
  };

  /**
   * Writes every edited file, against the revision each was typed on (settleWrite decides what a
   * merged answer means). Resolves false when a file was not saved or waits on the reader's choice.
   */
  const writeDirty = async (manual?: ActionStart) => {
    const paths = [...buffers.current].filter(([path, buffer]) => buffer.current !== buffer.saved && !conflictsNow.current.has(path)).map(([path]) => path);
    if (!paths.length) return conflictsNow.current.size === 0;
    if (alive.current) setSaveState({ kind: 'saving' });
    let ok = true;
    let conflicted = false;
    for (const path of paths) {
      const buffer = buffers.current.get(path);
      if (!buffer) continue;
      const content = buffer.current;
      try {
        const written = await latexEditor.write(scope, { path, content, revision: buffer.revision });
        if (takeWritten(path, content, written) === 'conflict') conflicted = true;
      } catch (cause) {
        ok = false;
        // A write is refused when the file changed since it was read: that is a conflict to settle, not an error.
        const onDisk = await latexEditor.read(scope, path).catch(() => null);
        if (onDisk && onDisk.revision !== buffer.revision) {
          conflicted = true;
          toggleIn(setConflicts, path, true);
          schedulePersist();
        } else if (alive.current) setError(`${path} could not be saved. ${failure(cause, '')}`.trim());
      }
    }
    const saved = ok && !conflicted && conflictsNow.current.size === 0;
    if (alive.current) {
      setSaveState({ kind: ok ? 'saved' : 'failed' });
      if (ok) setError('');
      if (manual && saved) toastForAccount(manual, paths.length === 1 ? `Saved ${paths[0]}` : `Saved ${paths.length} files`, { type: 'success' });
    }
    return saved;
  };

  // One write at a time. A save asked for while one runs waits for it, and saves whatever is edited
  // by then; asked for again before it starts, it is the same save.
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const nextSave = useRef<Promise<boolean> | null>(null);
  const save = (manual = false): Promise<boolean> => {
    window.clearTimeout(autosaveTimer.current);
    if (nextSave.current) return nextSave.current;
    const startedAt = manual ? actionStart() : undefined;
    const run = saveQueue.current.then(() => {
      nextSave.current = null;
      return writeDirty(startedAt);
    });
    nextSave.current = run;
    saveQueue.current = run.catch(() => false);
    return run;
  };
  useLayoutEffect(() => { saveNow.current = save; });

  // The reader's highlights in this source (reader-placement.ts): undefined while they are read, and
  // the one being placed. Syncing and reading them is the reader's (PDFViewer); placing what the Mac
  // app could not is here, and its answer goes back to the reader.
  const { sync: placement, error: placementFailure, retry: readPlacement, placing: startPlacement, placed: takePlacement } = readerAnnotationSync;
  // Review highlights opens the list on entry. A manual choice lasts until the reader leaves this tab.
  const [listChoice, setPlacementList] = useState<{ open: boolean; instant: boolean } | null>(null);
  const placementList = listChoice ?? { open: Boolean(active && reviewHighlights), instant };
  if (hidden && listChoice) setPlacementList(null);
  else if (!readerVisible && placementList.open) setPlacementList({ open: false, instant: true });
  const [placing, setPlacing] = useState<{ annotation: UnplacedAnnotation; busy: boolean; error: string | null } | null>(null);
  const unplaced = placement ? unplacedAnnotations(placement, readerAnnotations) : [];
  const placementState = placementSummary(placement, placementFailure !== null, readerAnnotationsStatus);
  // A Try again under way, and the highlights it started from. It runs while the highlights are
  // read again (their state checking, or the same as when it was pressed), and ends when they
  // settle or fail again, so its button stays where focus is (`trying` in the indicator).
  const [tryFrom, setTryFrom] = useState<{ sync: typeof placement } | null>(null);
  const trying = tryFrom !== null && placementRetryRuns(placementState, placement, tryFrom.sync);
  if (tryFrom && !trying) setTryFrom(null);
  // Highlights the account did not give (it could not be reached, or its watcher ended) are asked
  // of the account again; a refused read or send is asked of the Mac app again.
  const tryAgain = () => {
    setTryFrom({ sync: placement });
    if (readerAnnotationsStatus === 'unavailable' && readerAnnotationsReconnect) readerAnnotationsReconnect();
    else readPlacement();
  };
  const placementIndicator = useRef<PlacementIndicatorHandle | null>(null);
  // Set when a highlight is chosen in the list, which then closes onto the source, where its passage
  // is selected; read once by the dialog's `finalFocus`. A list merely closed returns focus.
  const closeOntoSource = useRef(false);
  // Whether the Editor is the tab on screen, for a notice's action pressed after the reader left it.
  const activeNow = useRef(active);
  useLayoutEffect(() => { activeNow.current = active; });
  // Placing ends where it started: on the bar's highlights, or the source when the bar has no button.
  const cancelPlacing = () => {
    setPlacing(null);
    setStatus('');
    if (!placementIndicator.current?.focus()) editor.current?.focus();
  };

  // A build asked for before the Mac app had a confirmed set of the reader's highlights, and the
  // refusal it showed: it runs once, as soon as a set arrives, with that refusal taken down.
  const buildOnHighlights = useRef<string | null>(null);
  const runBuild = async () => {
    if (buildRunning.current) return;
    const rootFile = project.rootFile ?? (openPath?.endsWith('.tex') ? openPath : null);
    if (!rootFile) {
      setError('This project has no main .tex file. Open the file that starts with \\documentclass, then build.');
      return;
    }
    // A PDF built before the Mac app ever had the reader's highlights would leave them out.
    const waiting = sourceId ? null : buildBlockedByHighlights(placement, readerAnnotationsStatus);
    if (waiting) {
      setError(waiting);
      // Refused only because no confirmed set has arrived: the build runs when one does (below).
      buildOnHighlights.current = placement?.reconciliationError ? null : waiting;
      return;
    }
    buildOnHighlights.current = null;
    // Saving belongs to this build too; a second press must not queue another compilation.
    const startedAt = actionStart();
    buildRunning.current = true;
    setBuilding(true);
    // An exiting Sonner toast still owns its ID. Each completed build gets a fresh one.
    if (buildNotice.current !== undefined) toast.dismiss(buildNotice.current);
    buildNotice.current = undefined;
    try {
      const saved = await save();
      if (!alive.current) return;
      if (!saved) {
        setStatus('The PDF was not built because some files are not saved.');
        return;
      }
      setStatus(`Building ${rootFile}…`);
      setView('pdf');
      const result = sourceId
        ? await buildReaderPreview(latexEditor, scope, sourceId, title)
        : await latexEditor.build(scope, project.rootFile ? undefined : rootFile);
      if (!result) throw new Error('My version changed. Reopen the paper to build the current source.');
      if (!alive.current) return;
      const errors = latexLogErrors(result.log);
      // A failed build keeps the last PDF that was made, and its id, and says it is the earlier one.
      const previous = buildNow.current;
      if (result.pdfBase64) dropUrl(previous?.pdfUrl);
      commitBuild(result.pdfBase64
        ? { pdfUrl: objectUrl(base64Blob(result.pdfBase64, 'application/pdf')), success: result.success, log: result.log, errors, stale: false, buildId: result.buildId ?? null }
        : { pdfUrl: previous?.pdfUrl ?? null, success: result.success, log: result.log, errors, stale: Boolean(previous?.pdfUrl), buildId: previous?.buildId ?? null });
      if (result.pdfBase64) setSavedBuild({ state: 'ready' });
      if (!result.success) setView('log');
      const highlights = result.success && !sourceId ? buildHighlightsNotice(placement, readerAnnotationsStatus, result.unplacedAnnotations ?? 0, placementFailure !== null) : null;
      const left = result.success ? result.unplacedAnnotations ?? 0 : 0;
      if (result.success) {
        // Highlights the PDF left out are placed from the same list the bar's button opens, while
        // the Editor is the tab on screen; from another tab the action only closes the notice.
        buildNotice.current = toastForAccount(startedAt, 'PDF built', {
          type: 'success',
          description: highlights ?? undefined,
          action: left > 0 ? { label: left === 1 ? 'Place highlight' : 'Place highlights', onClick: (event) => {
            if (activeNow.current) setPlacementList({ open: true, instant: event.detail === 0 });
          } } : undefined,
        });
        setStatus('');
      } else setStatus(`The build failed${errors.length ? ` with ${errors.length} ${errors.length === 1 ? 'error' : 'errors'}` : ''}.`);
    } catch (cause) {
      if (alive.current) {
        setStatus('');
        buildNotice.current = toastError('The PDF could not be built.', { startedAt, description: failure(cause, '') || undefined });
      }
    } finally {
      buildRunning.current = false;
      if (alive.current) setBuilding(false);
    }
  };

  const resumeBuild = useEffectEvent(() => {
    const refusal = buildOnHighlights.current;
    if (refusal === null) return;
    buildOnHighlights.current = null;
    setError(current => (current === refusal ? '' : current));
    void runBuild();
  });
  const confirmedHighlights = placement?.hasVerifiedSnapshot === true;
  useEffect(() => {
    if (confirmedHighlights) resumeBuild();
  }, [confirmedHighlights]);

  const runExport = async () => {
    if (exporting) return;
    const startedAt = actionStart();
    if (exportNotice.current !== undefined) toast.dismiss(exportNotice.current);
    exportNotice.current = undefined;
    if (!(await save())) {
      setStatus('The project was not exported because some files are not saved.');
      return;
    }
    setExporting(true);
    setStatus('');
    setError('');
    try {
      const exported = await latexEditor.export(scope);
      if (exported && alive.current) {
        exportNotice.current = toastForAccount(startedAt, `Exported ${exported.filename} with its figures and other files.`, { type: 'success' });
      }
    } catch (cause) {
      if (alive.current) exportNotice.current = toastError(`The project could not be exported. ${failure(cause, '')}`.trim(), { startedAt });
    } finally {
      if (alive.current) setExporting(false);
    }
  };

  /** Loads a file's current version from disk. A draft that would be lost is kept, so it can come back. */
  const loadFromDisk = async (path: string) => {
    const buffer = buffers.current.get(path);
    if (!buffer) return;
    const read = await latexEditor.read(scope, path);
    if (!alive.current) return;
    // The reader's text is set aside as the newest draft; drafts set aside before stay behind it.
    if (buffer.current !== buffer.saved) buffer.asides = setAside(buffer, buffer.current);
    countDrafts(path, buffer.asides.length);
    buffer.saved = read.content;
    buffer.current = read.content;
    buffer.revision = read.revision;
    editor.current?.reload(path, read.content);
    if (path === openPath) setOpenText(read.content);
    markDirty(path, false);
    toggleIn(setConflicts, path, false);
    schedulePersist();
  };

  /**
   * Brings back a set-aside draft (`index` 0 is the newest). Unsaved text in the editor takes its
   * place among the drafts, so restoring never loses either.
   */
  const restoreDraft = (path: string, index: number) => {
    const buffer = buffers.current.get(path);
    const chosen = buffer?.asides[index];
    if (!buffer || chosen === undefined) return;
    const rest = buffer.asides.filter((_, at) => at !== index);
    buffer.asides = buffer.current !== buffer.saved ? [buffer.current, ...rest] : rest;
    buffer.current = chosen;
    editor.current?.reload(path, chosen);
    markDirty(path, buffer.current !== buffer.saved);
    countDrafts(path, buffer.asides.length);
    schedulePersist();
    toastForAccount(actionStart(), `Your draft of ${path} is back`, { description: 'It saves over the newer version as you edit.' });
  };
  const [discarding, setDiscarding] = useState<string | null>(null);
  const discardDrafts = (path: string) => {
    const buffer = buffers.current.get(path);
    if (!buffer) return;
    buffer.asides = [];
    countDrafts(path, 0);
    schedulePersist();
    toastForAccount(actionStart(), `The set-aside drafts of ${path} were discarded.`, { type: 'success' });
  };

  /** Keeps the reader's text over the newer version: it is written against the revision now on disk. */
  const keepMine = async (path: string) => {
    const buffer = buffers.current.get(path);
    if (!buffer) return;
    const startedAt = actionStart();
    try {
      const onDisk = await latexEditor.read(scope, path);
      const sent = buffer.current;
      const written = await latexEditor.write(scope, { path, content: sent, revision: onDisk.revision });
      if (!alive.current) return;
      if (takeWritten(path, sent, written) === 'conflict') return;
      toggleIn(setConflicts, path, false);
      setStatus('');
      toastForAccount(startedAt, `Saved your version of ${path}`, { type: 'success' });
    } catch (cause) {
      if (alive.current) setError(`${path} could not be saved. ${failure(cause, '')}`.trim());
    }
  };

  // Another writer changed the project (the agent, an Overleaf collaborator, a sync): clean files take
  // the new text, edited ones become conflicts the reader settles.

  const refresh = async (next?: EditorProject) => {
    // File size is not a revision. Reselect reads new bytes; source autosaves do not reread figures.
    assetGeneration.current += 1;
    const selected = assetRequest.current;
    setPreview(current => current?.state === 'loading' && current.path === selected?.file.path
      ? { path: current.path, state: 'failed', message: 'The project changed while this file was opening. Try again.' }
      : current);
    const listed = next ?? await (sourceId ? openReaderSource(latexEditor, scope, sourceId, title)
      : latexEditor.open(scope)).catch(() => null);
    if (!alive.current) return;
    if (listed) setProject(listed);
    for (const path of [...buffers.current.keys()]) {
      if (listed && !listed.files.some(file => file.path === path)) continue;
      // A save or another reload that lands while this read is out is newer than its answer.
      const asked = buffers.current.get(path)?.revision;
      const read = await latexEditor.read(scope, path).catch(() => null);
      const buffer = buffers.current.get(path);
      if (!alive.current || !read || !buffer || buffer.revision !== asked || read.revision === buffer.revision) continue;
      if (buffer.current === buffer.saved) {
        buffer.saved = read.content;
        buffer.current = read.content;
        buffer.revision = read.revision;
        editor.current?.receive(path, read.content);
      } else {
        setConflicts(current => (current.has(path) ? current : new Set([...current, path])));
        schedulePersist();
      }
    }
  };
  const onProjectChanged = useEffectEvent(() => {
    void refresh();
    if (sourceId) setRestoreAttempt(attempt => attempt + 1);
  });

  /**
   * Places the highlight being placed on the source's selection. Edits are saved first, and the
   * place is written against the file's and the highlights' revisions, so nothing lands on text
   * that changed meanwhile. A refusal keeps the selection and the edits; the highlights are read
   * again so a retry uses their current revision.
   */
  const placeHere = async () => {
    if (!placing || placing.busy) return;
    const { annotation } = placing;
    const fail = (error: string) => { if (alive.current) setPlacing(current => (current ? { ...current, busy: false, error } : current)); };
    const range = editor.current?.selectionRange() ?? null;
    const selectedSource = openPath ? buffers.current.get(openPath)?.current : undefined;
    if (!openPath || !range || selectedSource === undefined) {
      fail('Select the passage in the source first.');
      return;
    }
    if (!placement) {
      fail('Your highlights are still being read. Try again in a moment.');
      return;
    }
    const startedAt = actionStart();
    setPlacing({ annotation, busy: true, error: null });
    if (!(await save())) {
      fail('Your edits could not be saved, so nothing was placed. The bar says why.');
      return;
    }
    const buffer = buffers.current.get(openPath);
    // A live save can return merged text: its new revision does not validate the old offsets.
    if (!buffer || buffer.current !== buffer.saved || buffer.current !== selectedSource) {
      fail('The file changed while it saved. Select the passage again, then choose Place here.');
      return;
    }
    const started = startPlacement();
    try {
      const next = await latexEditor.placeReaderAnnotation({ uid, paperKey }, {
        id: annotation.id,
        path: openPath,
        startUtf16: range.from,
        endUtf16: range.to,
        expectedRevision: buffer.revision,
        expectedAnnotationsRevision: placement.revision,
      });
      if (!alive.current) return;
      // Place here leaves with the banner: focus stays in the source, where the passage was selected.
      editor.current?.focus();
      takePlacement(next, started);
      setPlacing(null);
      setStatus('');
      toastForAccount(startedAt, `Highlight placed in ${openPath}`, { type: 'success' });
      // The file now holds the highlight's mark: read it again while it is clean.
      await refresh(next.project ?? undefined);
    } catch (cause) {
      fail(failure(cause, 'The highlight could not be placed there.'));
      readPlacement();
    }
  };

  // Joining live editing joins each open file's shared document: its files are read again, so edits
  // made here start from the version collaborators have. Edited files keep their drafts, which the
  // next save rebases.
  const live = useOverleafLive(scope, linked, () => { void refresh(); });

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let current = true;
    latexEditor.onChanged({ uid, paperKey, sourceId }, () => onProjectChanged()).then(
      stop => { if (current) unlisten = stop; else stop(); },
      () => undefined,
    );
    return () => { current = false; unlisten?.(); };
  }, [uid, paperKey, sourceId]);

  const onSynced = (sync: EditorSync) => {
    void refresh(sync.project);
    if (sync.conflicts.length) setConflicts(current => new Set([...current, ...sync.conflicts.filter(path => buffers.current.has(path))]));
  };

  const goTo = (path: string | undefined, line: number) => {
    const target = path ? project.files.find(file => file.path === path || file.path.endsWith(`/${path}`)) : null;
    if (target && target.path !== openPath) {
      void openFile(target).then(() => requestAnimationFrame(() => editor.current?.goToLine(line)));
    } else {
      editor.current?.goToLine(line);
    }
  };
  const errorAt = (logError: LatexLogError) => {
    if (logError.line !== undefined) goTo(logError.path ?? project.rootFile ?? undefined, logError.line);
  };

  // ⌘S and ⌘↩ anywhere in the editor, not only in the source: the file list, the preview and the bar
  // take them too. In the source CodeMirror's keymap has already handled them (latex-extensions.ts).
  const paneKeys = (event: KeyboardEvent<HTMLElement>) => {
    // Escape from the source or the banner ends a placement; the source's own Escape (a selection,
    // the find panel) comes first.
    // It stops here: the Reader is a dialog that closes on any Escape reaching the document. An
    // Escape that belongs to a composition is the input method's (WebKit reports it with key code
    // 229 once the composition has ended).
    if (event.key === 'Escape' && placing && !placing.busy && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229 && event.target instanceof Element && event.target.closest('.le-source-column')) {
      event.preventDefault();
      event.stopPropagation();
      cancelPlacing();
      return;
    }
    if (event.defaultPrevented || !primaryModifier(event) || event.altKey || event.shiftKey || event.repeat) return;
    const key = event.key.toLowerCase();
    if (key === 'f' && editor.current && event.target instanceof Element && event.currentTarget.contains(event.target) &&
        !event.target.closest('input, textarea, [contenteditable="true"], .le-find')) {
      event.preventDefault();
      editor.current.find();
    } else if (key === 's') { event.preventDefault(); void save(true); }
    else if (key === 'enter') { event.preventDefault(); void runBuild(); }
  };

  const unsavedCount = dirty.size;
  // The columns' widths are this visit's: dragged, keyed or reset, and the files folded away.
  const [wanted, setWanted] = useState({ files: FILES_DEFAULT, preview: PREVIEW_DEFAULT, filesOpen: true });
  // The editor's own width, which the agent's column has already taken from: the columns fit it,
  // not the window. Until it is first measured, the widths asked for are drawn as asked.
  const [bodyWidth, setBodyWidth] = useState<number | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  // Under 416px the rail would leave fewer than 24 characters per line.
  // Choose the starting layout once so later resizing respects the reader's toggle.
  useLayoutEffect(() => {
    const width = body.current?.clientWidth ?? 0;
    if (width > 0 && width < 416) setWanted(current => ({ ...current, filesOpen: false }));
  }, []);
  // The agent's panel opens and closes at the editor's right edge. What stands beside that edge
  // travels with the panel (agent-push.ts). `paneRight` is where the edge was last laid out.
  const pane = useRef<HTMLElement | null>(null);
  const paneRight = useRef<number | null>(null);
  const agentPush = useRef<EditorPush | null>(null);
  const columns = useId();
  const filesId = `${columns}-files`;
  const previewId = `${columns}-preview`;
  const [filesMotion, setFilesMotion] = useState(false);
  const filesButton = useRef<HTMLButtonElement | null>(null);
  const beforeFold = useRef<ReturnType<typeof prepareFileSlide> | null>(null);
  const columnMotion = useRef<Animation[]>([]);
  const toggleFiles = (withPointer: boolean) => {
    const animate = withPointer && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    beforeFold.current = animate && body.current ? prepareFileSlide(body.current) : null;
    columnMotion.current.forEach(animation => animation.cancel());
    columnMotion.current = [];
    if (wanted.filesOpen && document.getElementById(filesId)?.contains(document.activeElement)) filesButton.current?.focus({ preventScroll: true });
    setFilesMotion(withPointer);
    setWanted(current => ({ ...current, filesOpen: !current.filesOpen }));
  };
  useLayoutEffect(() => {
    columnMotion.current = beforeFold.current?.(wanted.filesOpen) ?? [];
    agentPush.current?.joinFold(columnMotion.current);
    beforeFold.current = null;
  }, [wanted.filesOpen]);
  useEffect(() => () => columnMotion.current.forEach(animation => animation.cancel()), []);
  useEffect(() => {
    const element = body.current;
    if (!element) return undefined;
    const observer = new ResizeObserver(([entry]) => {
      setBodyWidth(Math.round(entry.contentRect.width));
      // The agent's column, dragged wider or narrower, moves the editor's edge too.
      paneRight.current = pane.current?.offsetWidth ?? null;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const agentOpen = agent?.open ?? false;
  const agentPanel = useEffectEvent(() => (agent ? document.getElementById(agent.id) : null));
  const travelsWithAgent = useEffectEvent(() => active && agent?.instant === false && !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    const before = paneRight.current;
    const right = element.offsetWidth;
    paneRight.current = right;
    // Fit the grid in this commit. With the old preview width CodeMirror
    // could measure a sliver of source before ResizeObserver stacked the panes.
    if (right > 0) setBodyWidth(right);
    if (before === null || before === right) return;
    if (travelsWithAgent()) {
      agentPush.current = pushEditor(element, agentPanel(), right - before, agentOpen, agentPush.current);
    } else {
      agentPush.current?.stop();
      agentPush.current = null;
    }
  }, [agentOpen]);
  // Under another tab nothing travels: a travel under way ends where it belongs.
  useLayoutEffect(() => {
    if (active) return;
    agentPush.current?.stop();
    agentPush.current = null;
  }, [active]);
  useEffect(() => () => agentPush.current?.stop(), []);
  // With an agent session the rail holds the project, not the source's files alone (project-rail.tsx).
  const rail = useContext(AgentSessionContext) ? 'project' : 'files';
  // What the grid draws is what the separators announce and reach (column-layout.ts).
  const columnsFor = (widths: typeof wanted) => {
    const fitted = columnLayout(bodyWidth ?? Number.POSITIVE_INFINITY, widths);
    return [
      ...(widths.filesOpen ? [`${fitted.files}px`, `${SEPARATOR}px`] : []),
      'minmax(0, 1fr)',
      ...(fitted.preview !== null ? [`${SEPARATOR}px`, `${fitted.preview}px`] : []),
    ].join(' ');
  };
  const layout = columnLayout(bodyWidth ?? Number.POSITIVE_INFINITY, wanted);
  const gridColumns = columnsFor(wanted);
  const previousFit = useRef<{ width: number; files: number; preview: number | null } | null>(null);
  useLayoutEffect(() => {
    if (bodyWidth === null || !pane.current) return;
    const before = previousFit.current;
    const after = { width: bodyWidth, files: layout.files, preview: layout.preview };
    previousFit.current = after;
    if (before && before.width !== bodyWidth && active) alignEditorColumns(pane.current, before, after, agentPush.current);
  }, [bodyWidth, layout.files, layout.preview, active]);
  // An edge being dragged draws its width on the grid at once; the width is kept when it is let go
  // (pane-resizer.tsx). `null` gives the grid back the widths the editor holds.
  const drawColumns = (dragged: Partial<typeof wanted> | null) => {
    if (body.current) body.current.style.gridTemplateColumns = dragged ? columnsFor({ ...wanted, ...dragged }) : gridColumns;
  };
  const loadHistory = useCallback(() => latexEditor.history({ uid, paperKey, sourceId }), [uid, paperKey, sourceId]);
  // A restore replaces every file: it waits for edits to be saved and for others' edits to stop arriving.
  const historyBlocked = readOnly ? 'You have read-only access to this Overleaf project, so a version cannot be restored here.'
    : conflicts.size > 0 ? 'Some files are waiting for your choice between two versions. Settle them first.'
      : unsavedCount > 0 || saveState.kind === 'saving' ? 'Your latest edits are still being saved. Restore once the bar says Saved.'
        : live.state === 'live' || live.state === 'sending' || live.state === 'connecting' ? 'Live editing with Overleaf is on. Stop it in Overleaf first, so a restore is not sent to your collaborators as you make it.'
          : null;
  // What the bar says about saving. It changes in place, without motion: it follows every keystroke.
  const saveLabel = readOnly ? { state: 'read-only', text: 'Read-only' }
    : !keptOnMac ? { state: 'failed', text: `Not kept on ${thisComputer()}` }
      : conflicts.size > 0 ? { state: 'conflict', text: 'Waiting for your choice' }
      : saveState.kind === 'saving' ? { state: 'saving', text: 'Saving…' }
        : saveState.kind === 'failed' ? { state: 'failed', text: 'Not saved' }
          : unsavedCount > 0 ? { state: 'edited', text: 'Edited' }
            : saveState.kind === 'saved' ? { state: 'saved', text: 'Saved' }
              : { state: 'idle', text: '' };
  const openConflict = openPath !== null && conflicts.has(openPath);
  const openAsides = openPath !== null ? drafts.get(openPath) ?? 0 : 0;
  const openDraft = openAsides > 0;
  const locked = readOnly || openConflict || Boolean(sourceId && openingInReader);
  const sourceOpen = openPath !== null && openText !== null;
  // CodeMirror draws the file's first lines in the commit that mounts it, so the placeholders give
  // way to them with no empty frame between.
  const sourceWaiting = arrive && !sourceOpen;

  return (
    <section className="le-pane" aria-label="Editor" hidden={hidden} inert={!active} data-instant={instant || undefined} onKeyDown={paneKeys} ref={pane}>
      <EditorBar
        agent={agent}
        agentRef={agentButton}
        title={title}
        meta={(
          <>
            <span>{SOURCE_NAMES[project.source]}</span>
            {saveLabel.text && <span className="le-save-state" data-state={saveLabel.state} title={`Edits save on ${thisComputer()} as you type (${desktopShortcut('⌘S')} saves at once)`}>
              {saveLabel.text}
            </span>}
          </>
        )}
        project={{
          rail: { open: wanted.filesOpen, id: filesId, button: filesButton, toggle: toggleFiles },
          actions: (
            <>
              <PlacementIndicator summary={sourceId ? null : placementState} trying={trying} still={!active} handle={placementIndicator} onOpen={byPointer => setPlacementList({ open: true, instant: !byPointer })} onRetry={tryAgain} />
              {saveState.kind === 'failed' && !readOnly && (
                <Button variant="outline" size="sm" onClick={() => { void save(true); }}>
                  <FloppyDisk size={15} aria-hidden="true" />
                  Try saving again
                </Button>
              )}
            </>
          ),
          live: linked ? live : null,
          reachOverleaf,
          openOverleaf: sourceId ? undefined : () => setOverleafOpen(true),
          openHistory: atOnce => setHistory({ open: true, instant: atOnce }),
          exporting,
          runExport: () => { void runExport(); },
          building,
          runBuild: () => { void runBuild(); },
        }}
      />

      <div
        ref={body}
        className="le-body"
        data-layout={layout.stacked ? 'stacked' : 'columns'}
        data-files-motion={filesMotion || undefined}
        style={{ gridTemplateColumns: gridColumns }}
      >
        <div className="le-files-col" id={filesId} data-closed={!wanted.filesOpen || undefined} inert={!wanted.filesOpen} aria-hidden={!wanted.filesOpen} style={!wanted.filesOpen ? { width: columnLayout(bodyWidth ?? Number.POSITIVE_INFINITY, { ...wanted, filesOpen: true }).files } : undefined}>
          <ProjectRail scope={scope} project={project} open={openPath} unsaved={dirty} onOpen={file => { void openFile(file); }} agent={agent} />
        </div>
        {wanted.filesOpen && (
          <PaneResizer
            label={`Width of the ${rail}`}
            controls={filesId}
            side="start"
            width={layout.files}
            min={FILES_MIN}
            max={layout.filesMax}
            defaultWidth={FILES_DEFAULT}
            onDrag={files => drawColumns(files === null ? null : { files })}
            onCommit={files => setWanted(current => ({ ...current, files }))}
          />
        )}
        <div className="le-source-column" aria-busy={sourceWaiting || undefined}>
          {/* The open file, at the height of the files' and the preview's heads, so the three columns
              start their content on one line. The folder steps back; the file's name does not. */}
          <div className="le-col-head le-source-head">
            {openPath !== null && (
              <span className="le-source-path" title={openPath}>
                {openPath.includes('/') && <span className="le-source-dir">{openPath.slice(0, openPath.lastIndexOf('/') + 1)}</span>}
                <span className="le-source-name">{openPath.slice(openPath.lastIndexOf('/') + 1)}</span>
              </span>
            )}
            {openPath !== null && openPath === project.rootFile && <span className="le-file-tag">main</span>}
            {sourceOpen && (
              <Button variant="ghost" size="icon-sm" className="le-source-find" onClick={() => editor.current?.find()}
                aria-label="Find in source" aria-keyshortcuts={platformKeys('Meta+f')} title={`Find in source (${desktopShortcut('⌘F')})`}>
                <MagnifyingGlass size={15} aria-hidden="true" />
              </Button>
            )}
          </div>
          {project.source === 'reconstruction' && project.reconstructionKind === 'pdf' && (
            <p className="le-provenance" role="note">Rebuilt from the PDF, not the authors’ LaTeX. Check it against the original.</p>
          )}
          {readOnly && <p className="le-banner" role="note">You have read-only access to this Overleaf project. Edits cannot be saved.</p>}
          {placing && (
            <PlacementBanner
              annotation={placing.annotation}
              busy={placing.busy}
              error={placing.error}
              onPlace={() => { void placeHere(); }}
              onCancel={cancelPlacing}
            />
          )}
          {openConflict && openPath && (
            <div className="le-banner le-banner--conflict" role="alert">
              <p>{openPath} changed outside the editor (your agent, Overleaf or a sync) while you had unsaved edits.</p>
              <div className="le-banner-actions">
                <Button size="sm" onClick={() => { void loadFromDisk(openPath); }}>Load the new version</Button>
                <Button size="sm" variant="outline" onClick={() => { void keepMine(openPath); }}>Keep my version</Button>
              </div>
              <p className="le-banner-hint">Loading the new version keeps your draft, so you can bring it back.</p>
            </div>
          )}
          {openDraft && openPath && !openConflict && (
            <div className="le-banner" role="status">
              <p>{openAsides > 1 ? `${openAsides} drafts of ${openPath} were set aside for newer versions.` : `Your draft of ${openPath} was set aside for the newer version.`}</p>
              <div className="le-banner-actions">
                <Button size="sm" variant="outline" onClick={() => restoreDraft(openPath, 0)}>Restore my draft</Button>
                {openAsides > 1 && <Button size="sm" variant="ghost" onClick={() => restoreDraft(openPath, 1)}>Restore the earlier draft</Button>}
                <Button size="sm" variant="ghost" onClick={() => setDiscarding(openPath)}>Discard</Button>
              </div>
            </div>
          )}
          <AlertDialog open={discarding !== null} onOpenChange={(next) => { if (!next) setDiscarding(null); }}>
            <AlertDialogContent className="le-discard" overlayClassName="le-dialog-scrim">
              <AlertDialogTitle render={<h2 />}>Discard the set-aside drafts?</AlertDialogTitle>
              <AlertDialogDescription>
                The drafts of {discarding} that were set aside for newer versions are deleted from {thisComputer()}. The text in the editor stays as it is.
              </AlertDialogDescription>
              <div className="le-note-actions le-reconstruct-foot">
                <Button variant="outline" onClick={() => setDiscarding(null)}>Cancel</Button>
                <Button variant="destructive" onClick={() => { if (discarding) discardDrafts(discarding); setDiscarding(null); }}>Discard drafts</Button>
              </div>
            </AlertDialogContent>
          </AlertDialog>
          {sourceOpen ? (
            <LatexSourceEditor
              handle={editor}
              path={openPath}
              text={openText}
              readOnly={locked}
              onChange={onChange}
              onSave={() => { void save(true); }}
              onBuild={() => { void runBuild(); }}
            />
          ) : sourceWaiting ? (
            <div className="le-source-waiting" aria-hidden="true"><SourceLines /></div>
          ) : (
            <p className="le-note-line le-source-empty">{project.files.some(file => file.kind === 'text') ? 'Choose a file to edit.' : 'This project has no text files to edit.'}</p>
          )}
        </div>
        {layout.preview !== null && (
          <PaneResizer
            label="Width of the preview"
            controls={previewId}
            side="end"
            width={layout.preview}
            min={PREVIEW_MIN}
            max={layout.previewMax}
            defaultWidth={PREVIEW_DEFAULT}
            onDrag={preview => drawColumns(preview === null ? null : { preview })}
            onCommit={preview => setWanted(current => ({ ...current, preview }))}
          />
        )}
        <div className="le-preview-col" id={previewId}>
        <LatexPreview
          view={view}
          onViewChange={setView}
          build={build && sourceId && unsavedCount ? { ...build, sourceChanged: true } : build}
          building={building}
          restore={savedBuild.state === 'ready' ? null : savedBuild.state === 'loading' ? savedBuild : {
            ...savedBuild,
            retry: () => { setSavedBuild({ state: 'loading' }); setRestoreAttempt(count => count + 1); },
          }}
          file={preview}
          shownFile={shownFile}
          onFileReady={url => {
            if (preview && 'url' in preview && preview.url === url) setShownFile(preview);
          }}
          onFileFailed={(url, message) => {
            if (!preview || !('url' in preview) || preview.url !== url) return;
            if (assetRequest.current) assetRequest.current.failed = true;
            setPreview({ path: preview.path, state: 'failed', message });
          }}
          onRetryFile={() => {
            const file = assetRequest.current?.file;
            if (file) void openFile(file);
          }}
          errorsAt={errorAt}
          openingInReader={openingInReader}
          onOpenInReader={(buildId, withPointer) => {
            if (sourceId && (building || saveState.kind === 'saving' || conflictsNow.current.size
              || [...buffers.current.values()].some(file => file.current !== file.saved)
              || buildNow.current?.buildId !== buildId || buildNow.current.sourceChanged || buildNow.current.stale)) {
              toastError('Build the latest edits before opening My version in Reader.');
              return;
            }
            const startedAt = actionStart();
            setOpeningInReader(true);
            const opening = onOpenInReader ? onOpenInReader(buildId, withPointer) : latexEditor.showInReader(scope, buildId);
            opening.catch((cause: unknown) => {
              if (alive.current) toastError(`This version could not be shown in the Reader. ${failure(cause, '')}`.trim(), { startedAt });
            }).finally(() => { if (alive.current) setOpeningInReader(false); });
          }}
        />
        </div>
        {landing && <SourcePlaceholders arxivId={arxivId} onGone={() => setLanding(false)} />}
      </div>

      <p className="visually-hidden" role="status">{status}</p>
      {/* Reserve space for short status messages; long messages and alerts can wrap. */}
      <div className="le-foot">
        {readerFailure && <div className="le-foot-line le-error" role="alert">
          {readerFailure.message}
          {readerFailure.retry && <Button variant="ghost" size="sm" onClick={event => readerFailure.retry?.(event.detail > 0)}>Try opening again</Button>}
        </div>}
        <p className="le-foot-line" aria-hidden="true">{status}</p>
        {!keptOnMac && (
          <p className="le-foot-line le-error" role="alert">
            Your unsaved edits are too large to keep on {thisComputer()} in case the app closes. They save to the project as usual; keep the app open until the bar says Saved.
          </p>
        )}
        {error && <p className="le-foot-line le-error" role="alert">{error}</p>}
      </div>

      <PlacementDialog
        open={placementList.open}
        instant={placementList.instant}
        onOpenChange={(open, byPointer) => setPlacementList({ open, instant: !byPointer })}
        copy={placementDialogCopy(placement, placementFailure !== null, readerAnnotationsStatus, readerAnnotationsProblem)}
        unplaced={unplaced}
        failure={placementFailure}
        retry={placementState?.state === 'failed' && placementState.retry === true}
        trying={trying}
        problem={placement?.reconciliationError ? { message: placement.reconciliationError, kind: placement.reconciliationErrorKind ?? 'source' } : null}
        finalFocus={() => {
          const onto = closeOntoSource.current;
          closeOntoSource.current = false;
          // The bar's button goes once the highlights ask nothing more: focus then goes to the
          // source, as it does when placing ends.
          if (!active) return readerVisible ? selectedReaderTab?.() ?? false : false;
          const opener = pane.current?.querySelector<HTMLButtonElement>('.le-bar button.le-placement');
          if (!onto && opener) return opener;
          return pane.current?.querySelector<HTMLElement>('.le-source-column .cm-content') ?? selectedReaderTab?.() ?? true;
        }}
        onTryAgain={tryAgain}
        onRetry={readPlacement}
        onChoose={(annotation) => {
          closeOntoSource.current = true;
          setPlacementList({ open: false, instant: placementList.instant });
          setPlacing({ annotation, busy: false, error: null });
          // Focus goes to the source; the banner over it is said once.
          setStatus(`Select where “${annotation.quote}” belongs in the source, then choose Place here.`);
          // A highlight with a known file opens it, so its passage can be selected there.
          const file = annotation.path ? project.files.find(item => item.path === annotation.path) : null;
          if (file && file.path !== openPath) void openFile(file);
        }}
      />
      <HistoryDialog
        open={history.open}
        finalFocus={active ? undefined : readerVisible && selectedReaderTab}
        instant={history.instant}
        onOpenChange={(open, byPointer) => setHistory({ open, instant: !byPointer })}
        load={loadHistory}
        blocked={historyBlocked}
        restore={async (version) => {
          const restored = await latexEditor.restoreVersion(scope, version.id);
          await refresh(restored);
        }}
      />
      {!sourceId && <OverleafDialog
        open={overleafOpen}
        onOpenChange={setOverleafOpen}
        scope={scope}
        project={project}
        onProject={next => { void refresh(next); }}
        onSynced={onSynced}
        onStatus={setOverleaf}
        known={overleaf}
        prepare={save}
        live={linked ? live : null}
      />}
    </section>
  );
}
