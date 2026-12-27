import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { EditorScope } from '../../models/latex-editor.ts';
import { createEditorLiveBuild, type EditorLiveBuildState } from '../../services/editor-live-build.ts';
import { latexEditor } from '../../services/latex-editor.ts';

type BuildCause = 'source' | 'annotations';

const IDLE: EditorLiveBuildState = { status: 'idle', error: null };

/** Saved edits update the visible Reader for the active turn's paper and account. */
export function useLiveEditorBuild(scope: EditorScope | null, { visible, editing, onBuilt }: {
  visible: boolean;
  editing: boolean;
  onBuilt: (buildId: string, cause: BuildCause) => void;
}) {
  const uid = scope?.uid;
  const paperKey = scope?.paperKey;
  const key = uid && paperKey ? JSON.stringify([uid, paperKey]) : '';
  const [state, setState] = useState<{ key: string; value: EditorLiveBuildState }>({ key: '', value: IDLE });
  if (state.key !== key) setState({ key, value: IDLE });
  const controller = useRef<ReturnType<typeof createEditorLiveBuild> | null>(null);
  const built = useEffectEvent((owner: string, id: string, cause: BuildCause) => {
    if (visible && key === owner) onBuilt(id, cause);
  });
  const isEditing = useEffectEvent(() => editing);
  const isVisible = useEffectEvent(() => visible);
  useLayoutEffect(() => {
    if (!key || !uid || !paperKey) return undefined;
    const owner = { uid, paperKey };
    let active = true;
    // A note also schedules a PDF build. It must not choose a different
    // document for the reader. A source save in the same batch takes priority.
    let pending: BuildCause | null = null;
    // The note receipt follows placement in LaTeX. Only a later change
    // can identify a missed source save within the same turn.
    const revision = () => latexEditor.sourceState(owner).then(source => source?.revision, () => undefined);
    let turn: { afterNote?: ReturnType<typeof revision>; changed?: Promise<boolean> } | undefined;
    type Check = { id: string; changed?: Promise<boolean>; sourceWrite: boolean };
    let checking: Check | null = null;
    const confirm = async (check: Check) => {
      try {
        const changed = await check.changed;
        if (checking !== check) return;
        const latest = await latexEditor.readerLatest(owner);
        if (checking !== check) return;
        checking = null;
        if (latest?.buildId !== check.id || latest.stale) return;
        // A fresh build has no publication until the Mac selects it.
        const kind = latest.publication?.kind;
        const source = check.sourceWrite || (kind ? kind !== 'annotations' : changed);
        built(key, check.id, source ? 'source' : 'annotations');
      } catch (error) {
        if (checking !== check) return;
        checking = null;
        setState({ key, value: { status: 'failed', error: error instanceof Error ? error.message : 'The new version could not be verified.' } });
      }
    };
    const current = createEditorLiveBuild(owner, id => {
      const cause = pending ?? 'source';
      pending = null;
      checking = cause === 'annotations' && turn ? { id, changed: turn.changed, sourceWrite: false } : null;
      if (checking) void confirm(checking);
      else built(key, id, cause);
    }, value => {
      // The controller retries failed note syncs when a later turn ends,
      // even if that turn only asked a question and never saved source.
      if (value.status === 'failed' || (value.status === 'idle' && !isEditing())) {
        if (value.status === 'idle' || pending === 'source') pending = null;
        turn = undefined;
      }
      setState({ key, value });
    });
    const controls = {
      ...current,
      setVisible(next: boolean) {
        current.setVisible(next);
        // The controller reports each ID only once. Invalidate the check
        // on hide and verify the same candidate against the latest on return.
        if (!checking) return;
        if (!next) checking = { ...checking };
        else void confirm(checking);
      },
      setEditing(next: boolean) {
        if (next) {
          turn ??= {};
          if (pending === 'annotations') turn.afterNote ??= revision();
          turn.changed = undefined;
        } else if (turn?.afterNote && pending === 'annotations') {
          turn.changed = Promise.all([turn.afterNote, revision()]).then(([start, end]) => Boolean(start && end && start !== end));
        }
        current.setEditing(next);
      },
      annotationsChanged() {
        pending ??= 'annotations';
        if (turn && isEditing() && pending === 'annotations') turn.afterNote = revision();
        current.annotationsChanged();
      },
    };
    controller.current = controls;
    current.setVisible(isVisible());
    controls.setEditing(isEditing());
    let stop: (() => void) | null = null;
    latexEditor.onChanged(owner, sourceWrite => {
      if (!active) return;
      // This can be the delayed signal for the build being verified. The
      // controller will not announce that build ID a second time.
      if (sourceWrite) {
        pending = 'source';
        if (checking) checking.sourceWrite = true;
      }
      current.changed(sourceWrite);
    }).then(unlisten => {
      if (!active) { unlisten(); return; }
      stop = unlisten;
      // Reconcile edits saved while the native listener was being registered.
      current.reconcile();
    }, (cause: unknown) => {
      if (active) setState({ key, value: { status: 'failed', error: cause instanceof Error ? cause.message : 'Live updates could not start.' } });
    });
    return () => {
      active = false;
      checking = null;
      current.dispose();
      stop?.();
      if (controller.current === controls) controller.current = null;
    };
  }, [key, uid, paperKey]);
  useLayoutEffect(() => { controller.current?.setVisible(visible); }, [visible]);
  useLayoutEffect(() => { controller.current?.setEditing(editing); }, [editing]);
  return { ...(visible && state.key === key ? state.value : IDLE), annotationsChanged: () => controller.current?.annotationsChanged() };
}
