import { invoke, isDesktop, listen } from './desktop.ts';
import type { EditorReaderOriginalUnits } from '../models/latex-editor.ts';
import type { ReaderPassages } from '../utils/reader-passages.ts';
import type { EditorPublicationCode, EditorPublicationFailure, EditorReaderNativePublication, EditorReaderPublication, EditorReaderPublicationEvent, EditorReaderPublicationProgress, EditorReaderUndo, StoredEditorPaper, StoredEditorProjectEntry } from '../models/latex-editor.ts';
import { isEditorPublicationCode } from '../models/latex-editor.ts';
import type { EditorReaderAnnotationPlacement, EditorReaderAnnotations, EditorReaderAnnotationSnapshot, EditorReaderDocument, EditorDetectedLanguages, EditorReaderPreflight, EditorPreamble, EditorPlannedReplacement, EditorReaderVersionUnits, EditorSourceState } from '../models/latex-editor.ts';
import type { EditorHistory, EditorReaderBuild, EditorReaderPdf, EditorReaderPublished, EditorReaderTemplate, EditorReconstruction, EditorReconstructionInput, EditorOverleafThread, EditorLiveStatus, EditorAnnotations, EditorAnnotation, EditorAsset, EditorBuild, EditorExport, EditorFile, EditorOverleafProject, EditorOverleafSession, EditorOverleafStatus, EditorProject, EditorScope, EditorSync } from '../models/latex-editor.ts';

let account: string | null = null;
let accountReady: Promise<void> = Promise.resolve();
let generation = 0;
const readerAnnotationWrites = new Map<string, Promise<EditorReaderAnnotations | undefined>>();

const annotationScope = ({ uid, paperKey }: EditorScope) => JSON.stringify([uid, paperKey]);

/** A version the Mac app did not publish, with why (`code`) and, when LaTeX said something, what (`detail`). */
export class ReaderPublicationError extends Error {
  readonly code: EditorPublicationCode;
  readonly detail?: string;
  constructor({ code, message, detail }: EditorPublicationFailure) {
    super(message);
    this.name = 'ReaderPublicationError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** A coded refusal from a newer Mac app may name a reason this one does not know yet: it is told as `other`. */
function publicationError(cause: unknown): ReaderPublicationError | null {
  if (typeof cause !== 'object' || cause === null || !('code' in cause) || !('message' in cause)) return null;
  const { code, message } = cause;
  if (typeof code !== 'string' || typeof message !== 'string') return null;
  const detail = 'detail' in cause && typeof cause.detail === 'string' && cause.detail ? cause.detail : undefined;
  return new ReaderPublicationError({ code: isEditorPublicationCode(code) ? code : 'other', message, ...(detail ? { detail } : {}) });
}

async function command<T>(name: string, args: Record<string, unknown>): Promise<T> {
  if (!isDesktop()) throw new Error('The editor is available in the PaperTok Mac app.');
  const started = generation;
  await accountReady;
  if (started !== generation || !account || args.uid !== account) throw new Error('The editor account changed. Reopen this paper.');
  const answer = await invoke<T>(name, args).catch((cause: unknown) => {
    // Rust commands serialize their actionable errors as strings, and a Reader publication's as a coded failure.
    throw typeof cause === 'string' ? new Error(cause) : publicationError(cause) ?? cause;
  });
  if (started !== generation) throw new Error('The editor account changed. Reopen this paper.');
  return answer;
}

// A paper without an editor project still has a highlights reply with project set to null.
async function annotationCommand(name: string, args: Record<string, unknown>) {
  const answer = await command<EditorReaderAnnotations | null>(name, args);
  if (!answer || answer.project === undefined || !Array.isArray(answer.annotations)
    || typeof answer.revision !== 'string' || typeof answer.hasVerifiedSnapshot !== 'boolean') {
    throw new Error('Editor could not confirm the highlights for this paper. Try again.');
  }
  return answer;
}

/** Native commands validate filesystem, project and active-account boundaries before access. */
export const latexEditor = {
  setAccount(uid: string | null, pendingSaves?: Promise<void>): Promise<void> {
    account = uid;
    generation += 1;
    readerAnnotationWrites.clear();
    // A failed previous activation must not prevent a later account from signing in.
    accountReady = accountReady.catch(() => undefined).then(async () => {
      if (pendingSaves) await pendingSaves;
      await invoke<void>('editor_set_account', { uid });
    });
    return accountReady;
  },
  open: (scope: EditorScope, arxivId?: string) => command<EditorProject | null>('editor_open', { ...scope, arxivId }),
  projects: (uid: string) => command<StoredEditorProjectEntry[]>('editor_projects', { uid }),
  rememberPaper: (scope: EditorScope, paper: StoredEditorPaper) => command<void>('editor_remember_paper', { ...scope, paper }),
  onLibraryChanged: (uid: string, changed: () => void) => listen<{ uid: string }>('editor-library-changed', ({ payload }) => {
    if (payload.uid === uid) changed();
  }),
  prepareReconstruction: (scope: EditorScope, input: EditorReconstructionInput) => command<EditorReconstruction>('editor_prepare_reconstruction', { ...scope, input }),
  import: (scope: EditorScope, kind: 'folder' | 'zip') => command<EditorProject | null>('editor_import', { ...scope, kind }),
  read: (scope: EditorScope, path: string) => command<EditorFile>('editor_read', { ...scope, path }),
  write: (scope: EditorScope, file: EditorFile) => command<EditorFile>('editor_write', { ...scope, path: file.path, content: file.content, expectedRevision: file.revision }),
  asset: (scope: EditorScope, path: string) => command<EditorAsset>('editor_asset', { ...scope, path }),
  build: (scope: EditorScope, rootFile?: string) => command<EditorBuild>('editor_build', { ...scope, rootFile }),
  publishReaderVersion: (scope: EditorScope, publication: EditorReaderPublication) => command<EditorReaderPublished>('editor_publish_reader_version', { ...scope, ...publication }),
  publishReaderNative: (scope: EditorScope, publication: EditorReaderNativePublication) => command<EditorReaderPublished>('editor_publish_reader_native', { ...scope, ...publication }),
  prepareReaderSource: (scope: EditorScope, buildId: string, source?: { tex: string; assets: { path: string; src: string }[] }) =>
    command<EditorProject | null>('editor_prepare_reader_source', { ...scope, buildId, source }),
  buildReaderSource: (scope: EditorScope, buildId: string, background: boolean) =>
    command<EditorBuild | null>('editor_build_reader_source', { ...scope, buildId, background }),
  /** The LaTeX arXiv has of the paper; null when it has none. Kept with the versions after the first download. */
  readerTemplate: ({ uid, paperKey }: EditorScope, arxivId: string) =>
    command<EditorReaderTemplate | null>('editor_reader_template', { uid, paperKey, arxivId }),
  /** Builds the version with `files` in place of the paper's own. Saved only when it builds; null when the version changed or has its PDF. */
  buildReaderTemplate: ({ uid, paperKey }: EditorScope, buildId: string, files: EditorReaderTemplate['files']) =>
    command<EditorBuild | null>('editor_build_reader_template', { uid, paperKey, buildId, files }),
  storeReaderPdf: (scope: EditorScope, buildId: string, pdfBase64: string) =>
    command<boolean>('editor_store_reader_pdf', { ...scope, buildId, pdfBase64 }),
  /** Asks the publication of `requestId` to stop before it changes My version; it then rejects with `cancelled`, or completes if it was already saving. */
  cancelReaderPublication: ({ uid }: EditorScope, requestId: string) => command<void>('editor_cancel_reader_publication', { uid, requestId }),
  readerPdf: (scope: EditorScope, buildId?: string) => command<EditorReaderPdf | null>('editor_reader_pdf', { ...scope, buildId }),
  readerDocument: (scope: EditorScope, buildId?: string) => command<EditorReaderDocument | null>('editor_reader_document', { ...scope, buildId }),
  detectLanguages: (scope: EditorScope, texts: string[]) => command<EditorDetectedLanguages>('editor_detect_languages', { ...scope, texts }),
  readerLatest: (scope: EditorScope, compiled = false) => command<EditorReaderBuild | null>('editor_reader_latest', { ...scope, ...(compiled && { compiled }) }),
  readerSelected: (scope: EditorScope) => command<EditorReaderBuild | null>('editor_reader_selected', { ...scope }),
  /** Null while the paper's project is not on disk, or has no root file. */
  readerVersionUnits: (scope: EditorScope, edits: EditorPlannedReplacement[], rootFile?: string) =>
    command<EditorReaderVersionUnits | null>('editor_reader_version_units', { ...scope, rootFile, edits }),
  readerOriginalUnits: (scope: EditorScope, rootFile?: string) =>
    command<EditorReaderOriginalUnits | null>('editor_reader_original_units', { ...scope, rootFile }),
  readerAttachPassages: (scope: EditorScope, buildId: string, sourceRevision: string, passages: ReaderPassages) =>
    command<EditorReaderBuild>('editor_reader_attach_passages', { ...scope, buildId, sourceRevision, passages }),
  readerPreambleMacros: (scope: EditorScope, rootFile?: string) =>
    command<EditorPreamble | null>('editor_reader_preamble_macros', { ...scope, rootFile }),
  sourceState: (scope: EditorScope) => command<EditorSourceState | null>('editor_source_state', { ...scope }),
  /**
   * Converts the paper's source without changing it: up to about two minutes when nothing is cached;
   * rejects when the check could not run. `cachedOnly` reads only a verdict already found for the
   * current source, at once, and never starts a check: null when there is none.
   */
  readerPreflight: (scope: EditorScope, cachedOnly: boolean) => command<EditorReaderPreflight | null>('editor_reader_preflight', { ...scope, cachedOnly }),
  showInReader: (scope: EditorScope, buildId?: string, expectedSourceRevision?: string, latestOnly = false) => command<EditorReaderBuild>('editor_show_in_reader', { ...scope, buildId, expectedSourceRevision, ...(latestOnly && { latestOnly }) }),
  readerOriginal: (scope: EditorScope) => command<void>('editor_reader_original', { ...scope }),
  undoReaderChange: (scope: EditorScope, changeId: string, expectedSourceRevision: string) => command<EditorReaderUndo>('editor_reader_undo', { ...scope, changeId, expectedSourceRevision }),
  history: (scope: EditorScope) => command<EditorHistory>('editor_history', { ...scope }),
  restoreVersion: (scope: EditorScope, versionId: string) => command<EditorProject>('editor_restore_version', { ...scope, versionId }),
  export: (scope: EditorScope) => command<EditorExport | null>('editor_export', { ...scope }),
  /** The folder that holds the paper's source on this Mac. */
  folder: (scope: EditorScope) => command<string>('editor_folder', { ...scope }),
  /** Opens in Finder the folder named after the paper: its PDF, its highlights and notes, and its LaTeX. */
  reveal: ({ uid, paperKey }: EditorScope) => command<void>('editor_reveal', { uid, paperKey }),
  annotations: (scope: EditorScope) => command<EditorAnnotations>('editor_annotations_read', { ...scope }),
  saveAnnotations: (scope: EditorScope, annotations: EditorAnnotation[], revision: string) => command<EditorAnnotations>('editor_annotations_write', { ...scope, annotations, expectedRevision: revision }),
  /**
   * Queues a snapshot for the Mac app. `superseded`: aborted by the caller when this send is no
   * longer its newest. A send stopped before the Mac app received it still rejects for its caller,
   * and is no failure for later reads or the agent's launch barrier only when a newer send for the
   * same paper is queued behind it; without one it stays a failure.
   */
  syncReaderAnnotations(scope: EditorScope, snapshot: EditorReaderAnnotationSnapshot | (() => Promise<EditorReaderAnnotationSnapshot>), superseded?: AbortSignal, suggestions?: Iterable<Omit<EditorReaderAnnotationPlacement, 'expectedAnnotationsRevision'>>): Promise<EditorReaderAnnotations> {
    const key = annotationScope(scope);
    const started = generation;
    const previous = readerAnnotationWrites.get(key) ?? Promise.resolve();
    let sent = false;
    const pending = previous.catch(() => undefined).then(async () => {
      if (started !== generation) throw new Error('The editor account changed. Reopen this paper.');
      // Register preparation in the same barrier as delivery so an agent cannot overtake hashing.
      const prepared = typeof snapshot === 'function' ? await snapshot() : snapshot;
      if (started !== generation) throw new Error('The editor account changed. Reopen this paper.');
      if (superseded?.aborted) throw new Error('This annotation snapshot was withdrawn before it was sent.');
      sent = true;
      let current = await annotationCommand('editor_reader_annotations_sync', { ...scope, snapshot: prepared });
      if (!suggestions || superseded?.aborted || scope.sourceId || !prepared.canonicalRevision || !current.project
        || current.reconciliationError || !current.hasVerifiedSnapshot) return current;
      // Placing one note updates the revision but skips matching the others. Only a full scan
      // distinguishes an unmatched quote from an ambiguous one or a mark the user removed.
      let scanned = current.annotations;
      for (const suggestion of suggestions) {
        const row = prepared.annotations.find(item => item.id === suggestion.id && item.kind === 'ai');
        const pending = scanned.find(item => item.id === suggestion.id);
        if (!row || !pending || row.quote !== pending.quote || row.note !== pending.note || pending.status !== 'unmatched') continue;
        try {
          current = await latexEditor.placeReaderAnnotation(scope, { ...suggestion, expectedAnnotationsRevision: current.revision, suggested: true });
        } catch (cause) {
          if (started !== generation) throw cause;
          // A stale suggestion leaves the confirmed note available for manual placement.
          current = await latexEditor.readerAnnotations(scope);
          scanned = current.annotations;
        }
        if (superseded?.aborted || !current.project || current.reconciliationError || !current.hasVerifiedSnapshot) break;
      }
      return current;
    });
    const barrier = pending.catch((cause: unknown) => {
      if (!sent && superseded?.aborted && readerAnnotationWrites.get(key) !== barrier) return undefined;
      throw cause;
    });
    readerAnnotationWrites.set(key, barrier);
    // Keep a failure for the agent's launch barrier; a newer snapshot can retry it.
    void barrier.then(() => {
      if (readerAnnotationWrites.get(key) === barrier) readerAnnotationWrites.delete(key);
    }, () => undefined);
    return pending;
  },
  async flushReaderAnnotations(scope: EditorScope): Promise<void> {
    const started = generation;
    const key = annotationScope(scope);
    let pending = readerAnnotationWrites.get(key);
    while (pending) {
      await pending;
      pending = readerAnnotationWrites.get(key);
    }
    if (started !== generation || account !== scope.uid) throw new Error('The editor account changed. Reopen this paper.');
  },
  readerAnnotations: (scope: EditorScope) => annotationCommand('editor_reader_annotations_read', { ...scope }),
  placeReaderAnnotation: (scope: EditorScope, placement: EditorReaderAnnotationPlacement & { suggested?: true }) => annotationCommand('editor_place_reader_annotation', { ...scope, placement }),
  overleafStatus: (scope: EditorScope) => command<EditorOverleafStatus>('editor_overleaf_status', { ...scope }),
  /** The account's Overleaf session, without a paper. A file read on this Mac unless a sign-in is finishing. */
  overleafAccount: (uid: string) => command<EditorOverleafSession>('editor_overleaf_account', { uid }),
  /** Opens the sign-in window, or brings it forward when it is already open. */
  overleafLogin: (uid: string) => command<void>('editor_overleaf_login', { uid }),
  overleafCancelLogin: (uid: string) => command<void>('editor_overleaf_cancel_login', { uid }),
  overleafLogout: (uid: string) => command<void>('editor_overleaf_logout', { uid }),
  overleafProjects: (uid: string) => command<EditorOverleafProject[]>('editor_overleaf_projects', { uid }),
  overleafLink: (scope: EditorScope, projectId: string) => command<EditorProject>('editor_overleaf_link', { ...scope, projectId }),
  overleafSync: (scope: EditorScope) => command<EditorSync>('editor_overleaf_sync', { ...scope }),
  overleafComments: (scope: EditorScope) => command<EditorOverleafThread[]>('editor_overleaf_comments', { ...scope }),
  overleafReply: (scope: EditorScope, threadId: string, content: string) => command<void>('editor_overleaf_reply', { ...scope, threadId, content }),
  overleafLiveConnect: (scope: EditorScope) => command<EditorLiveStatus>('editor_overleaf_live_connect', { ...scope }),
  overleafLiveDisconnect: (scope: EditorScope) => command<EditorLiveStatus>('editor_overleaf_live_disconnect', { ...scope }),
  overleafLiveStatus: (scope: EditorScope) => command<EditorLiveStatus>('editor_overleaf_live_status', { ...scope }),
  onCollaborationChanged: (scope: EditorScope, changed: (status: EditorLiveStatus) => void) => listen<EditorScope & { status: EditorLiveStatus }>('editor-collaboration-changed', ({ payload }) => {
    if (payload.uid === scope.uid && payload.paperKey === scope.paperKey) changed(payload.status);
  }),
  onChanged: (scope: EditorScope, changed: (sourceWrite?: boolean) => void) => listen<EditorScope & { sourceWrite?: boolean }>('editor-project-changed', ({ payload }) => {
    if (payload.uid === scope.uid && payload.paperKey === scope.paperKey && payload.sourceId === scope.sourceId) changed(payload.sourceWrite === true);
  }),
  onReaderOpened: (scope: EditorScope, opened: (buildId: string) => void) => listen<EditorScope & { buildId: string }>('editor-reader-opened', ({ payload }) => {
    if (payload.uid === scope.uid && payload.paperKey === scope.paperKey) opened(payload.buildId);
  }),
  onReaderPublicationChanged: (scope: EditorScope, changed: (event: EditorReaderPublicationEvent) => void) => listen<EditorScope & EditorReaderPublicationEvent>('editor-reader-publication-changed', ({ payload }) => {
    if (payload.uid === scope.uid && payload.paperKey === scope.paperKey) changed(payload);
  }),
  onReaderPublicationProgress: (scope: EditorScope, progressed: (progress: EditorReaderPublicationProgress) => void) => listen<EditorScope & EditorReaderPublicationProgress>('editor-reader-publication-progress', ({ payload }) => {
    if (payload.uid === scope.uid && payload.paperKey === scope.paperKey) progressed({ requestId: payload.requestId, stage: payload.stage });
  }),
  onReaderPdfAttached: (scope: EditorScope, attached: (buildId: string) => void) => listen<EditorScope & { buildId: string }>('editor-reader-pdf-attached', ({ payload }) => {
    if (payload.uid === scope.uid && payload.paperKey === scope.paperKey) attached(payload.buildId);
  }),
};
