import type { EditorReaderAnnotationSnapshot, EditorReaderAnnotations, ReaderAnnotationsAvailability } from '../../models/latex-editor.ts';
import type { HighlightReadProblem } from '../../services/user-highlight-service.ts';

type SyncedAnnotation = EditorReaderAnnotations['annotations'][number];

/** A reader highlight the Mac app could not place in the source on its own, as the editor lists it. */
export type UnplacedAnnotation = {
  id: string;
  status: Exclude<SyncedAnnotation['status'], 'applied'>;
  path: string | null;
  reason: string | null;
  /**
   * The highlighted words, the reader's note and the highlight's colour: the reader's fresh
   * snapshot's when it has the highlight, else what the Mac app kept when it synced it.
   */
  quote: string;
  note: string | null;
  color: SyncedAnnotation['color'];
};

const STATUS: Record<UnplacedAnnotation['status'], string> = {
  unmatched: 'Not found in the source',
  ambiguous: 'Found in more than one place',
  'needs-placement': 'Needs a place in the source',
};

export const unplacedStatus = (annotation: Pick<UnplacedAnnotation, 'status'>) => STATUS[annotation.status];

/**
 * The highlights still waiting for a place, in the reader's order when its snapshot has them, else
 * the Mac app's, each named by its words and note.
 */
export function unplacedAnnotations(sync: EditorReaderAnnotations, snapshot: EditorReaderAnnotationSnapshot | null = null): UnplacedAnnotation[] {
  const known = new Map((snapshot?.annotations ?? []).map((annotation, index) => [annotation.id, { annotation, index }]));
  return sync.annotations
    .filter((item): item is SyncedAnnotation & { status: UnplacedAnnotation['status'] } => item.status !== 'applied')
    .map((item) => {
      const reader = known.get(item.id)?.annotation;
      return {
        id: item.id,
        status: item.status,
        path: item.path ?? null,
        reason: item.reason?.trim() || null,
        quote: reader?.quote ?? item.quote,
        note: (reader ? reader.note : item.note)?.trim() || null,
        color: reader?.color ?? item.color,
      };
    })
    .sort((a, b) => (known.get(a.id)?.index ?? Infinity) - (known.get(b.id)?.index ?? Infinity));
}

/**
 * What the bar says about the reader's highlights in the source. `retry`: the bar offers Try again
 * beside it, because the highlights could not be loaded.
 */
export type PlacementSummary =
  | { state: 'checking'; text: string }
  | { state: 'failed'; text: string; retry?: true }
  | { state: 'placed'; text: string }
  | { state: 'saved'; text: string }
  | { state: 'pending'; text: string; count: number };

/** Whether the reader has the latest highlights from its account now: offline, it has the last saved ones. */
const current = (availability: ReaderAnnotationsAvailability) => availability === 'ready' || availability === 'partial';

/** What the Mac app's reconciliation error is about; one from a Mac app that does not say is a repair. */
const problemKind = (sync: EditorReaderAnnotations) => sync.reconciliationErrorKind ?? 'source';

/**
 * The bar's word on the highlights. Editing never waits for them: the Mac app keeps the last set
 * the reader confirmed, and offline it builds with that. Only a source that has never had a
 * confirmed set, or highlights waiting for a place, ask something of the reader. While the account
 * is still being asked, retries included, the bar waits; once it is offline or the retries are spent
 * (the highlights could not be loaded) it offers Try again.
 */
export function placementSummary(sync: EditorReaderAnnotations | null | undefined, failed: boolean, availability: ReaderAnnotationsAvailability = 'ready'): PlacementSummary | null {
  // The Mac app's own refusal says what blocks the build, even when a later read failed.
  if (sync?.reconciliationError) {
    // Whatever the rows say, the Mac app placed nothing: the source needs repair, matching ran out
    // of time (nothing is damaged; each highlight can be placed by hand), or live editing held them
    // back (its message says what to do).
    const kind = problemKind(sync);
    if (kind === 'timeLimit') return { state: 'pending', text: 'Highlights to place by hand', count: sync.annotations.filter(item => item.status !== 'applied').length };
    if (kind === 'liveCollaboration') return { state: 'failed', text: 'Highlights wait on live editing' };
    return { state: 'failed', text: 'Highlights need repair' };
  }
  if (failed) return { state: 'failed', text: 'Highlights could not be loaded', retry: true };
  if (sync === undefined) return { state: 'checking', text: 'Checking highlights…' };
  if (sync === null) return null;
  const count = sync.annotations.filter(item => item.status !== 'applied').length;
  if (!sync.hasVerifiedSnapshot) {
    if (availability === 'unavailable') return { state: 'failed', text: 'Highlights could not be loaded', retry: true };
    // Until the account answers, the reader has nothing to send; once it has, its send is under way.
    return { state: 'checking', text: availability === 'checking' ? 'Waiting for your account…' : 'Loading highlights…' };
  }
  if (count > 0) return { state: 'pending', text: count === 1 ? '1 highlight to place' : `${count} highlights to place`, count };
  if (sync.annotations.length === 0) return null;
  // While the account is checked the confirmed set stands; only one that did not answer leaves it as last saved.
  if (availability === 'unavailable') return { state: 'saved', text: 'Highlights as last saved' };
  return { state: 'placed', text: sync.annotations.length === 1 ? '1 highlight in the source' : `${sync.annotations.length} highlights in the source` };
}

/** The placement dialog's title and description, and the line it shows when it has nothing to list. */
export type PlacementDialogCopy = { title: string; description: string; empty?: string };

/** Why the account gave no highlights, as the first sentence of the dialog's description. */
function accountProblem(problem: HighlightReadProblem | null | undefined) {
  if (problem?.kind === 'offline') return 'This Mac is offline';
  if (problem?.kind === 'no-answer') return 'Your account did not answer after several tries';
  if (problem?.kind === 'signed-out') return 'The account these highlights belong to is not the one signed in';
  if (problem?.kind === 'error') {
    const code = problem.code ? ` (${problem.code})` : '';
    return problem.code === 'permission-denied' || problem.code === 'unauthenticated'
      ? `Your account refused the request${code}`
      : `Reading them from your account failed${code}`;
  }
  return 'Your account did not answer';
}

/**
 * What the placement dialog says, after what it shows: the bar's state and the Mac app's error.
 * `problem`: why the account gave no highlights, when it did not.
 */
export function placementDialogCopy(sync: EditorReaderAnnotations | null | undefined, failed: boolean, availability: ReaderAnnotationsAvailability = 'ready', problem: HighlightReadProblem | null = null): PlacementDialogCopy {
  const summary = placementSummary(sync, failed, availability);
  if (summary?.state === 'failed' && summary.retry) {
    return failed
      ? { title: 'Highlights could not be loaded', description: 'Editor did not receive your highlights from the Reader.' }
      : { title: 'Highlights could not be loaded', description: `${accountProblem(problem)}, so Editor does not have your highlights yet. The PDF cannot be built without them.` };
  }
  const kind = sync?.reconciliationError ? problemKind(sync) : null;
  if (kind === 'liveCollaboration') {
    return { title: 'Highlights wait on live Overleaf editing', description: 'Live Overleaf editing kept your highlights out of the source. Do what the message says, then check again.' };
  }
  if (kind === 'timeLimit') {
    return { title: 'Finding highlights took too long', description: 'Nothing in the source was changed. Place each highlight by hand: choose it, then select where it belongs in the source.' };
  }
  if (kind === 'source') {
    return { title: 'Highlights need repair', description: 'The PDF cannot be built until the source is fixed. Change it as the message says, or restore an earlier version from History, then check again.' };
  }
  if (sync === undefined) return { title: 'Checking highlights', description: 'Editor is reading which of your highlights are in the source.' };
  if (summary?.state === 'checking') return { title: 'Waiting for your highlights', description: 'Editor has not received your highlights from your account yet.' };
  if (summary?.state === 'pending') {
    return { title: 'Highlights to place', description: 'Your highlights from the reader are marked in the source, and their notes become footnotes in the built PDF. These could not be placed on their own. Choose one, then select where it belongs in the source.' };
  }
  return { title: 'Highlights in the source', description: 'Your highlights from the reader are marked in the source, and their notes become footnotes in the built PDF.', empty: 'Every highlight has its place in the source.' };
}

/** What the Reader's notice says of the highlights: `retry` when they could not be loaded and can be asked for again. */
export type PlacementNotice = { title: string; detail?: string; retry?: true };

/**
 * The Reader's notice on the highlights, or null when they ask nothing of the reader. A failed load
 * is told in the dialog's words, without the error's own text or code: Editor's dialog has the reason.
 * The Mac app's reconciliation error is written for the reader, so it is the detail.
 */
export function placementNotice(sync: EditorReaderAnnotations | null | undefined, failed: boolean, availability: ReaderAnnotationsAvailability = 'ready', problem: HighlightReadProblem | null = null): PlacementNotice | null {
  const summary = placementSummary(sync, failed, availability);
  if (summary?.state !== 'failed' && summary?.state !== 'pending') return null;
  if (summary.state === 'failed' && summary.retry) {
    const { title, description } = placementDialogCopy(sync, failed, availability, problem?.kind === 'error' ? { kind: 'error' } : problem);
    return { title, detail: description, retry: true };
  }
  return { title: summary.text, ...(sync?.reconciliationError ? { detail: sync.reconciliationError } : {}) };
}

/**
 * Whether a Try again pressed when the Mac app's answer was `from` is still under way: the
 * highlights are being read, or their answer is the one it started from.
 */
export const placementRetryRuns = (summary: PlacementSummary | null, sync: EditorReaderAnnotations | null | undefined, from: EditorReaderAnnotations | null | undefined) =>
  summary?.state !== 'failed' && (summary?.state === 'checking' || sync === from);

/**
 * Why the source cannot be built for the reader's highlights, or null when it can: their marks in the
 * source need repair, matching ran out of time, live editing is on, or the Mac app has never had a
 * confirmed set of them. The Mac app refuses too; this says so before a build is tried. Highlights
 * waiting for a place do not hold a build back: the PDF is built without them, and
 * `buildHighlightsNotice` says so. A build refused only for want of a confirmed set runs once the
 * set arrives (`latex-editor-pane.tsx`).
 */
export function buildBlockedByHighlights(sync: EditorReaderAnnotations | null | undefined, availability: ReaderAnnotationsAvailability): string | null {
  if (sync?.reconciliationError) {
    return problemKind(sync) === 'source'
      ? `The highlights in the source need repair before the PDF can be built. ${sync.reconciliationError}`
      : `The PDF was not built. ${sync.reconciliationError}`;
  }
  if (!sync || sync.hasVerifiedSnapshot) return null;
  return availability === 'unavailable'
    ? 'Your saved notes and highlights have not reached the editor yet, and could not be loaded now. The PDF builds when they arrive. Reconnect, or choose Try again in the bar.'
    : 'Your saved notes and highlights have not reached the editor yet. The PDF builds when they arrive, so it carries them.';
}

/** What a built PDF says of the highlights it left out for want of a place in the source; null for none. */
export const builtWithoutHighlights = (unplaced: number) => unplaced === 1 ? 'Built without 1 highlight that still needs a place.'
  : unplaced > 1 ? `Built without ${unplaced} highlights that still need a place.` : null;

/**
 * What a version says of highlights it was built without once they have their place: it is the
 * version that is behind, not the highlights; null for none.
 */
export const builtBeforeHighlights = (placed: number) => placed === 1 ? 'Built before 1 highlight was placed.'
  : placed > 1 ? `Built before ${placed} highlights were placed.` : null;

/**
 * A note for a built PDF: the highlights it left out for want of a place in the source (`unplaced`, from
 * the build), then whether it was made with the last saved highlights while the reader could not check
 * for newer ones, or could not hand them to the Mac app (`failed`).
 */
export function buildHighlightsNotice(sync: EditorReaderAnnotations | null | undefined, availability: ReaderAnnotationsAvailability, unplaced = 0, failed = false): string | null {
  const notes = [
    builtWithoutHighlights(unplaced),
    sync?.hasVerifiedSnapshot && sync.annotations.length > 0 && (failed || !current(availability))
      ? 'Built with your highlights as last saved. Newer ones from the reader were not checked.' : null,
  ].filter(note => note !== null);
  return notes.length ? notes.join(' ') : null;
}
