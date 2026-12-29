import type { EditorProjectEntry, EditorScope, StoredEditorProjectEntry } from '../models/latex-editor.ts';
import { paperLegacyAdapter } from '../models/paper.ts';
import { agentPaperKey } from '../utils/agent-paper-markdown.ts';
import { serializeLibraryPaper } from '../utils/reading-library.ts';
import { latexEditor } from './latex-editor.ts';

interface LibraryState {
  projects: EditorProjectEntry[];
  status: 'loading' | 'ready' | 'error';
  error: string | null;
}
const empty: LibraryState = { projects: [], status: 'loading', error: null };
const subscribers = new Set<() => void>();
let account: string | null = null;
let generation = 0;
let state = empty;
let pending: Promise<void> | null = null;
let refreshAgain = false;

function publish(next: LibraryState) {
  state = next;
  subscribers.forEach(listener => listener());
}

function projectEntry(entry: StoredEditorProjectEntry): EditorProjectEntry {
  // The library snapshot keeps its provider identifiers and unknown evidence; the legacy
  // adapter supplies the existing Paper shape, not new scientific claims.
  const paper: EditorProjectEntry['paper'] = {
    ...paperLegacyAdapter(entry.paper),
    pmid: entry.paper.pmid,
    openReviewId: entry.paper.openReviewId,
    publicationType: entry.paper.publicationType,
    publicationStatus: entry.paper.publicationStatus,
    peerReviewed: entry.paper.peerReviewed,
    workingPaper: entry.paper.workingPaper,
    language: entry.paper.language,
    openCopy: entry.paper.openCopy ?? null,
    citationCount: entry.paper.citationCount,
    citationCountKnown: entry.paper.citationCountKnown,
  };
  if (!entry.paper.id || !entry.paper.title || agentPaperKey(paper) !== entry.paperKey || !Number.isFinite(Date.parse(entry.updatedAt))) {
    throw new Error('A saved editor project has invalid paper details. Reopen its original paper to refresh them.');
  }
  return { paperKey: entry.paperKey, paper, updatedAt: entry.updatedAt };
}

async function refresh(uid: string): Promise<void> {
  if (account !== uid) throw new Error('The editor account changed.');
  if (pending) {
    refreshAgain = true;
    return pending;
  }
  const started = generation;
  const operation = async () => {
    try {
      do {
        refreshAgain = false;
        const entries = await latexEditor.projects(uid);
        if (started !== generation) return;
        publish({ projects: entries.map(projectEntry), status: 'ready', error: null });
      } while (refreshAgain);
    } catch (cause) {
      if (started === generation) publish({ ...state, status: 'error', error: cause instanceof Error ? cause.message : 'Your editor projects could not be read. Try again.' });
      throw cause;
    } finally {
      if (started === generation) pending = null;
    }
  };
  pending = operation();
  return pending;
}

/** One account's native project index, warmed before either sidebar or page opens. */
export const editorLibrary = {
  subscribe(listener: () => void) {
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
  },
  getState: (uid: string | null): LibraryState => uid && uid === account ? state : empty,
  start(uid: string | null): () => void {
    generation += 1;
    const started = generation;
    account = uid;
    pending = null;
    refreshAgain = false;
    publish(empty);
    let unlisten: (() => void) | null = null;
    if (uid) {
      // Register first so a save during the initial read triggers another read.
      void latexEditor.onLibraryChanged(uid, () => { void refresh(uid).catch(() => undefined); }).then(stop => {
        if (started !== generation) { stop(); return; }
        unlisten = stop;
        void refresh(uid).catch(() => undefined);
      }, (cause: unknown) => {
        if (started === generation) publish({ ...state, status: 'error', error: cause instanceof Error ? cause.message : 'Editor project updates are unavailable. Try reopening PaperTok.' });
      });
    }
    return () => {
      unlisten?.();
      if (started !== generation) return;
      generation += 1;
      account = null;
      pending = null;
      refreshAgain = false;
      publish(empty);
    };
  },
  refresh,
  async remember(scope: EditorScope, paper: EditorProjectEntry['paper']): Promise<void> {
    if (agentPaperKey(paper) !== scope.paperKey) throw new Error('This paper does not match the editor project.');
    await latexEditor.rememberPaper(scope, {
      ...serializeLibraryPaper(paper),
      pmid: paper.pmid,
      openReviewId: paper.openReviewId,
      publicationType: paper.publicationType,
      publicationStatus: paper.publicationStatus,
      peerReviewed: paper.peerReviewed,
      workingPaper: paper.workingPaper,
      language: paper.language,
      openAccess: paper.openAccessPdfUrl ? true : paper.openAccess,
      openCopy: paper.openCopy ?? undefined,
      citationCount: paper.citationCount,
      citationCountKnown: paper.citationCountKnown,
    });
  },
};
