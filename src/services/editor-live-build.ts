import { isUnreadableBuild, type EditorScope, type EditorSourceState } from '../models/latex-editor.ts';
import { latexEditor } from './latex-editor.ts';

export interface EditorLiveBuildState {
  status: 'idle' | 'waiting' | 'building' | 'failed';
  error: string | null;
  /**
   * The last build this controller showed, when it left some of the reader's highlights out for want
   * of a place in the source, and how many. It stays until this controller shows another build.
   */
  leftOut?: { buildId: string; highlights: number };
}

/** Keeps a paper's queued edits across Reader visibility changes until its owner disposes it. */
export function createEditorLiveBuild(scope: EditorScope, onBuilt: (buildId: string) => void, onState: (state: EditorLiveBuildState) => void) {
  let disposed = false;
  let visible = true;
  let editing = false;
  let busy = false;
  let dirty = false;
  let attempted: string | null = null;
  let failure: string | null = null;
  let observedBuild: string | null = null;
  let sourceEvent = false;
  let annotationsChanged = false;
  let baseline: Promise<EditorSourceState | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let shownLeftOut: EditorLiveBuildState['leftOut'];
  const report = (status: EditorLiveBuildState['status'], error: string | null = null) => {
    if (status === 'failed' || status === 'idle') failure = error;
    if (!disposed) onState({ status, error, ...(shownLeftOut ? { leftOut: shownLeftOut } : {}) });
  };
  const schedule = (work: () => Promise<void>) => {
    if (disposed || !visible || busy) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void work(); }, 700);
    report('waiting');
  };
  async function run() {
    if (disposed || !visible || busy || !dirty) return;
    busy = true;
    dirty = false;
    const changed = sourceEvent;
    sourceEvent = false;
    const annotations = annotationsChanged;
    annotationsChanged = false;
    // Some saved highlights still wait for a place in the source.
    let leftOut = false;
    const defer = () => {
      dirty = true;
      sourceEvent ||= changed;
      annotationsChanged ||= annotations;
    };
    const paused = () => {
      if (!visible && !disposed) defer();
      return disposed || !visible;
    };
    try {
      if (editing && annotations) { defer(); return; }
      if (annotations) {
        await latexEditor.flushReaderAnnotations(scope);
        if (paused()) return;
        const source = await latexEditor.sourceState(scope);
        if (paused()) return;
        // A paper with no source project keeps the annotation in the account only. Opening Editor
        // creates the project and places it; saving a highlight never does.
        if (!source) { report('idle'); return; }
        const placed = await latexEditor.readerAnnotations(scope);
        if (paused()) return;
        if (placed.reconciliationError) throw new Error(placed.reconciliationError);
        if (!placed.hasVerifiedSnapshot) throw new Error('Your saved notes and highlights have not reached the editor yet. Try again once they are loaded.');
        // Highlights without a place are left out of the build; the Reader's bar lists them.
        leftOut = placed.annotations.some(row => row.status !== 'applied');
      }
      const start = changed || annotations ? null : await baseline;
      const [source, before] = await Promise.all([latexEditor.sourceState(scope), latexEditor.readerLatest(scope)]);
      if (paused()) return;
      if (dirty) { defer(); return; }
      if (!source || (!changed && !annotations && (!start || source.revision === start.revision))) { report('idle'); return; }
      // Native text already shows the Reader's highlights. Only source edits need a TeX preview.
      if (before?.source === 'reader' && annotations && !changed) { report('idle'); return; }
      if (before && before.source !== 'reader' && !before.stale) {
        // Highlights still without a place, and the source already built: that build is not a new version.
        if (leftOut) { report('idle'); return; }
        // Merely asking the agent a question must not replace the original with an old build.
        const publish = before.buildId !== observedBuild;
        if (publish && isUnreadableBuild(before)) {
          if (editing) { defer(); return; }
          report('failed', before.readerError ?? null);
          return;
        }
        observedBuild = before.buildId;
        if (publish) {
          // A build made elsewhere says nothing here about the highlights it left out.
          shownLeftOut = undefined;
          onBuilt(before.buildId);
        }
        baseline = Promise.resolve(source);
        report('idle');
        return;
      }
      // Agent saves may be incomplete until the turn ends. Completed builds can still be adopted above.
      if (editing) { defer(); return; }
      // Failed source is not compiled repeatedly just because another project event arrived.
      if (attempted === source.revision) {
        report(failure ? 'failed' : 'idle', failure);
        return;
      }
      attempted = source.revision;
      report('building');
      const result = await latexEditor.build(scope, source.rootFile);
      if (disposed) return;
      if (!result.success || !result.buildId || !result.sourceRevision) {
        const current = await latexEditor.sourceState(scope);
        if (disposed) return;
        if (editing || current?.revision !== source.revision) {
          defer();
          attempted = null;
          return;
        }
        if (!visible) defer();
        report('failed', 'The changes could not be compiled. Open Editor and build to see the errors.');
        return;
      }
      // TeX may have waited for another job and captured a newer save than the one we requested.
      attempted = result.sourceRevision;
      const after = await latexEditor.readerLatest(scope);
      if (paused()) return;
      if (editing || dirty) { defer(); return; }
      // Undo can remove the last saved build between compilation and this read.
      if (!after) { report('idle'); return; }
      if (after.source === 'reader') {
        // The compiled preview belongs to Editor. Native text has its own revision, so check the
        // source itself for a save during TeX, including one whose event has not arrived yet.
        const current = await latexEditor.sourceState(scope);
        if (paused()) return;
        if (current && current.revision !== result.sourceRevision) { defer(); return; }
        baseline = Promise.resolve(current);
        report('idle');
        return;
      }
      if (after.stale) {
        // Writes can continue during TeX. Only the current source replaces the Reader.
        defer();
        attempted = null;
        return;
      }
      if (isUnreadableBuild(after)) {
        report('failed', after.readerError ?? null);
        return;
      }
      // A manual or agent build may have overtaken this one.
      observedBuild = after.buildId;
      baseline = Promise.resolve({ rootFile: after.rootFile, revision: after.currentSourceRevision });
      // Only this build's answer counts the highlights it left out.
      const highlights = after.buildId === result.buildId ? result.unplacedAnnotations ?? 0 : 0;
      shownLeftOut = highlights > 0 ? { buildId: after.buildId, highlights } : undefined;
      onBuilt(after.buildId);
      report('idle');
    } catch (cause) {
      if (!visible || editing || sourceEvent || annotationsChanged) { defer(); return; }
      annotationsChanged ||= annotations;
      report('failed', cause instanceof Error && cause.message ? cause.message : 'The changes could not be compiled.');
    } finally {
      busy = false;
      if (dirty && !disposed && !editing) schedule(run);
    }
  }
  const queue = () => {
    dirty = true;
    schedule(run);
  };
  return {
    changed(sourceWrite = false) {
      if (disposed || (!editing && !sourceWrite)) return;
      sourceEvent ||= sourceWrite;
      queue();
    },
    annotationsChanged() {
      if (disposed) return;
      annotationsChanged = true;
      queue();
    },
    reconcile() {
      if (disposed || !editing) return;
      queue();
    },
    setVisible(active: boolean) {
      if (disposed || visible === active) return;
      visible = active;
      if (!active && timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (active && dirty) schedule(run);
    },
    setEditing(active: boolean) {
      if (disposed || editing === active) return;
      editing = active;
      if (active) {
        // Keep earlier queued edits when another turn starts before Reader returns.
        if (!dirty && !busy) {
          // Capture existing drafts before the turn: asking a question must not publish them.
          baseline = latexEditor.sourceState(scope);
          // An unavailable baseline is reported by the final check, unless a confirmed save supersedes it.
          void baseline.catch(() => {});
        }
        report('idle');
        return;
      }
      // Check the final revision even if the last save event is still being delivered.
      queue();
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
    },
  };
}
