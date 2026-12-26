import type { Paper } from './paper.ts';
import type { serializeLibraryPaper } from '../utils/reading-library.ts';
import type { HighlightColor, UserHighlight } from '../services/user-highlight-service.ts';
import type { findOpenAccessCopy } from '../services/unpaywall-service.ts';
import type { FullText } from '../utils/full-text.ts';
import type { ReaderPassages } from '../utils/reader-passages.ts';

/** Native editor IPC contract; matched by src-tauri/src/editor. */
export interface EditorScope { uid: string; paperKey: string; sourceId?: string }
interface EditorOpenCopy {
  accessSource: 'unpaywall' | 'crossref';
  hostType?: 'publisher' | 'repository';
  version?: 'submittedVersion' | 'acceptedVersion' | 'publishedVersion';
}
export type StoredEditorPaper = Omit<ReturnType<typeof serializeLibraryPaper>, 'publicationStatus'>
  & Pick<Partial<Paper>, 'pmid' | 'openReviewId' | 'publicationType' | 'publicationStatus' | 'peerReviewed'
    | 'workingPaper' | 'language' | 'openAccess' | 'citationCount' | 'citationCountKnown'>
  & { openCopy?: EditorOpenCopy };
export interface StoredEditorProjectEntry { paperKey: string; paper: StoredEditorPaper; updatedAt: string }
export interface EditorProjectEntry { paperKey: string; paper: Paper & { openCopy?: EditorOpenCopy | null }; updatedAt: string }

export function projectCopy(copy: Awaited<ReturnType<typeof findOpenAccessCopy>>): StoredEditorPaper['openCopy'] {
  if (!copy) return undefined;
  const { accessSource, hostType, version } = copy;
  if (accessSource !== 'unpaywall' && accessSource !== 'crossref') return undefined;
  // The access chip treats a missing version at the publisher as the published article.
  if (version !== undefined && version !== 'submittedVersion' && version !== 'acceptedVersion' && version !== 'publishedVersion') {
    return { accessSource };
  }
  return {
    accessSource,
    ...((hostType === 'publisher' || hostType === 'repository') && { hostType }),
    ...(version && { version }),
  };
}

export interface EditorProject {
  id: string;
  rootFile: string | null;
  files: { path: string; size: number; kind: 'text' | 'image' | 'pdf' | 'binary' }[];
  source: 'arxiv' | 'import' | 'overleaf' | 'reconstruction' | 'version';
}
export interface EditorReconstructionInput {
  title: string;
  markdown: string;
  scope: 'full';
  sourceUrl: string;
  license?: string;
  figures: { id: string; url?: string; caption?: string; unavailableReason?: string }[];
}
export interface EditorReconstruction {
  project: EditorProject;
  figures: { id: string; sourceUrl?: string; path?: string; status: 'saved' | 'unavailable' | 'unsupported'; reason?: string }[];
  notice: string;
}
export interface EditorFile { path: string; content: string; revision: string }
export type EditorReaderVersionUnit = { path: string; kind: 'prose' | 'frozen'; oldText: string; newText?: string };
export type EditorReaderVersionUnits = { complete: boolean; units: EditorReaderVersionUnit[] };
export type EditorReaderOriginalUnits = EditorReaderVersionUnits & { sourceRevision: string };
export interface EditorPlannedReplacement { path: string; expectedRevision: string; oldText: string; newText: string }
/** `passages`: used only if conversion gives no text when `passagesFallback` is true. */
export interface EditorReaderPublication { requestId: string; expectedRootFile: string; edits: EditorPlannedReplacement[]; passages?: ReaderPassages; passagesFallback?: boolean }
/** A complete Reader-native FullText build published directly without requiring LaTeX compilation. */
export interface EditorReaderNativePublication {
  requestId: string;
  expectedSourceRevision: string;
  /** The build being edited, or the latest build when a fresh edit of Original began. */
  expectedBase?: { saved: string } | { original: string | null };
  nextRevision: string;
  document: FullText & { explicitBreaks: true };
}
/**
 * Why a version did not reach My version; the native publication rejects with `EditorPublicationFailure`.
 * `passages_refused`: the Mac app's check refused the publication's passages before anything was written.
 */
export type EditorPublicationCode = 'template_unsupported' | 'source_unsupported' | 'paper_does_not_build' | 'build_failed' | 'script_unsupported' | 'conflict' | 'limit' | 'cancelled' | 'not_shown' | 'already_added' | 'passages_refused' | 'other';
const PUBLICATION_CODES: Record<EditorPublicationCode, true> = {
  template_unsupported: true, source_unsupported: true, paper_does_not_build: true, build_failed: true, script_unsupported: true, conflict: true, limit: true, cancelled: true, not_shown: true, already_added: true, passages_refused: true, other: true,
};
/** Whether `code` is a reason this app knows: one from a newer Mac app, or from a file, may not be. */
export const isEditorPublicationCode = (code: unknown): code is EditorPublicationCode => typeof code === 'string' && Object.hasOwn(PUBLICATION_CODES, code);
/**
 * Why a paper's own source cannot become My version at all, whatever the version (`EditorReaderPreflight`).
 * A template that cannot convert (`template_unsupported`) is not one: My version is then a PDF without Reader text.
 */
export type EditorConversionRefusal = Extract<EditorPublicationCode, 'source_unsupported' | 'paper_does_not_build'>;
const CONVERSION_REFUSALS: Record<EditorConversionRefusal, true> = { source_unsupported: true, paper_does_not_build: true };
export const isEditorConversionRefusal = (code: unknown): code is EditorConversionRefusal => typeof code === 'string' && Object.hasOwn(CONVERSION_REFUSALS, code);
export interface EditorPublicationFailure { code: EditorPublicationCode; message: string; detail?: string }
/** A stage a Reader publication has begun, said once each (`editor-reader-publication-progress`); a request answered from its receipt says none. */
export interface EditorReaderPublicationProgress { requestId: string; stage: 'compiling' | 'converting' | 'saving' }
export interface EditorAsset { dataBase64: string; mime: string }
/** The LaTeX a paper was published with: its main file and every file with text. */
export interface EditorReaderTemplate { rootFile: string; files: { path: string; content: string }[] }
export interface EditorBuild {
  success: boolean;
  pdfBase64?: string | null;
  log: string;
  buildId?: string | null;
  builtAt?: string | null;
  sourceRevision?: string | null;
  /**
   * How many of the reader's highlights the PDF leaves out because they have no place in the source
   * yet. Older Mac apps omit it and refuse such a build instead.
   */
  unplacedAnnotations?: number;
}
export interface EditorReaderBuild {
  buildId: string;
  builtAt: string;
  sourceRevision: string;
  annotationsRevision?: string;
  currentSourceRevision: string;
  stale: boolean;
  rootFile: string;
  source: EditorProject['source'] | 'reader';
  /** Whether the build has Reader text; false for a PDF-only build, and for an old or damaged build record. `readerError` says why. */
  textAvailable: boolean;
  /** Whether this build also has a compiled PDF attached; false for a Reader-native build until background LaTeX sync succeeds. Older Mac apps omit it (treated as true). */
  hasPdf?: boolean;
  /**
   * The build has a valid PDF and no Reader text, and is My version as a PDF only: its template could
   * not convert, or it is composed and its stored passages record cannot be read. `readerError` then
   * names the cause and is not shown. An old or damaged build record without text is not one. Older Mac
   * apps omit it.
   */
  pdfOnly?: boolean;
  readerError?: string | null;
  publication?: EditorReaderChange;
}
/**
 * The Mac app's answer to Add to Reader: the published build, and how many of the reader's highlights
 * it left out for want of a place in the source. Older Mac apps omit the count.
 */
export interface EditorReaderPublished extends EditorReaderBuild {
  composed: boolean;
  unplacedAnnotations?: number;
}
/** The build is shown as its PDF, having no Reader text (`pdfOnly`). */
export const isPdfOnlyBuild = (build: EditorReaderBuild) => build.pdfOnly === true;
/** The build has no Reader text and is not PDF only: it cannot be shown. One that omits both facts has text. */
export const isUnreadableBuild = (build: EditorReaderBuild) => build.textAvailable === false && !isPdfOnlyBuild(build);
/** `includesEarlierEdits`: built on the reader's earlier, unpublished source edits, which its Undo takes back too. */
export interface EditorReaderChange { changeId: string; kind: 'source' | 'annotations' | 'mixed'; previousBuildId?: string | null; canUndo: boolean; reason?: string; includesEarlierEdits?: boolean }
export interface EditorReaderPublicationEvent { publication: EditorReaderChange; buildId: string | null; sourceRevision: string; annotationsRevision?: string | null; selected?: EditorReaderBuild | null; latest?: EditorReaderBuild | null; undone: boolean }
export interface EditorReaderUndo { publication: EditorReaderChange; selected: EditorReaderBuild | null; latest: EditorReaderBuild | null; project?: EditorProject }
export interface EditorReaderPdf extends EditorReaderBuild { pdfBase64: string }
export interface EditorSourceState { rootFile: string; revision: string }
/**
 * Whether the paper's source, as it is, can become My version with Reader text; `reason` says why it cannot.
 * `template_unsupported` means it can still become a PDF only. A newer Mac app may name a reason this one
 * does not know (`isEditorConversionRefusal`).
 */
export interface EditorReaderPreflight { sourceRevision: string; convertible: boolean; reason?: EditorConversionRefusal | 'template_unsupported'; detail?: string }
/**
 * A build's Reader text: its source converted to a FullText document whose figure files are served
 * under `assetBase` (or to HTML with its files inside, in an older build), the published paper's
 * source document with accepted passages, or a complete Reader-native FullText document.
 */
export type EditorReaderDocument = EditorReaderBuild & (
  | { fullText: unknown; assetBase: string }
  | { html: string; assets: { path: string; mimeType: string; base64: string }[] }
  | { passages: ReaderPassages }
  | { native: unknown }
);
export type EditorDetectedLanguages = (string | null)[];
/**
 * The macros the paper's preamble defines (editor_reader_preamble_macros): `macros`, the ones the
 * Reader can expand; `opaque`, names defined in a form it cannot expand; `complete`, false when a
 * bound was reached or a file could not be read, so a definition may be missing.
 */
export type EditorPreamble = {
  macros: Record<string, { args: number; body: string }>;
  opaque: string[];
  /**
   * After stripping comments from a file it read for definitions, the Mac app found
   * a control word containing `nameref` or `titleref`, ignoring ASCII case.
   */
  nameReferences?: boolean;
  /**
   * True when `complete` relies on private computed `\csname` definitions whose prefix
   * isolation must also be verified against the proposed edits by a complete unit scan.
   */
  computedNames?: boolean;
  complete: boolean;
};
export interface EditorHistory {
  /** `hash`: the digest of a file's content, the same for two files that hold the same bytes. */
  versions: { id: string; createdAt: string; reason: string; files: { path: string; size: number; hash: string }[]; totalBytes: number; initial: boolean; current: boolean }[];
  retention: { recentLimit: number; byteLimit: number };
}
export interface EditorExport { filename: string; bytes: number }
export interface EditorAnnotation { id: string; path: string; quote: string; note: string; createdAt: string }
export interface EditorAnnotations { annotations: EditorAnnotation[]; revision: string }
export type EditorReaderAnnotation = Pick<UserHighlight, 'id' | 'quote' | 'note' | 'kind' | 'level' | 'language' | 'sectionId' | 'paragraphIndex' | 'occurrence' | 'endSectionId' | 'endParagraphIndex' | 'endQuote'> & { color: HighlightColor };
export interface EditorReaderAnnotationSnapshot {
  paperId: string;
  /** Exact confirmed canonical rows, including their Firestore timestamps. */
  canonicalRevision?: string;
  /** Only a confirmed, uncapped server read may remove annotations absent from the snapshot. */
  complete: boolean;
  annotations: EditorReaderAnnotation[];
}
export interface EditorReaderAnnotations {
  project: EditorProject | null;
  hasVerifiedSnapshot: boolean;
  reconciliationError?: string;
  /**
   * What `reconciliationError` is about, present exactly when it is: `source`, marks or LaTeX the
   * Mac app cannot read or match (a repair); `timeLimit`, matching ran out of time and nothing was
   * changed (each highlight can be placed by hand); `liveCollaboration`, live Overleaf editing
   * cannot take the change.
   */
  reconciliationErrorKind?: 'source' | 'timeLimit' | 'liveCollaboration';
  annotations: { id: string; quote: string; note?: string; color: HighlightColor; status: 'applied' | 'unmatched' | 'ambiguous' | 'needs-placement'; path?: string; reason?: string; passageToken?: string }[];
  revision: string;
}
export interface EditorReaderAnnotationPlacement {
  id: string;
  path: string;
  startUtf16: number;
  endUtf16: number;
  expectedRevision: string;
  expectedAnnotationsRevision: string;
}
export type ReaderAnnotationsAvailability = 'ready' | 'partial' | 'checking' | 'unavailable';
/** Who is signed in to Overleaf for this PaperTok account on this Mac. */
export interface EditorOverleafAccount {
  connected: boolean;
  name?: string | null;
  email?: string | null;
}
/** The account as the Mac app reads it. `signingIn`: the sign-in window is open and nobody has signed in through it yet. */
export interface EditorOverleafSession extends EditorOverleafAccount { signingIn?: boolean }
export interface EditorOverleafStatus extends EditorOverleafAccount {
  projectId?: string | null;
  projectName?: string | null;
  readOnly: boolean;
}
export interface EditorOverleafProject { id: string; name: string; accessLevel: string }
export interface EditorSync { project: EditorProject; conflicts: string[]; message: string }
export interface EditorLiveStatus { connected: boolean; pending: boolean; error: string | null; documents: number }
export interface EditorOverleafThread {
  id: string;
  messages: { id: string; content: string; authorName: string; authorEmail?: string | null; timestamp: number; mine: boolean }[];
  resolved: boolean;
  resolvedBy?: string | null;
  resolvedAt?: number | null;
}
