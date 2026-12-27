import { Timestamp } from 'firebase/firestore';
import { type RefObject, useCallback, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { EditorReaderAnnotations, EditorReaderAnnotationSnapshot, EditorScope } from '../models/latex-editor.ts';
import { latexEditor } from '../services/latex-editor.ts';
import { editorReaderCanonicalSnapshot } from '../services/editor-reader-annotations.ts';
import type { AgentNoteLocation } from '../models/agent-bridge.ts';
import type { SavedReaderAnnotations, UserHighlight } from '../services/user-highlight-service.ts';

export type PendingNoteLocation = { row: UserHighlight; location: AgentNoteLocation; replacedAt?: unknown };
type NoteLocations = Map<string, PendingNoteLocation> | null;
type Publication = { snapshot: EditorReaderAnnotationSnapshot | null; error: Error | null; savedSnapshot?: SavedReaderAnnotations | null; noteLocations?: RefObject<NoteLocations> };
type State = { scope: string; sync: EditorReaderAnnotations | undefined; error: string | null };

/** The Mac app's word on the reader's highlights in this paper's source, as the Reader and the editor show it. */
export interface EditorReaderAnnotationSync {
  /** Undefined while the Mac app is asked, null without an account and paper. */
  sync: EditorReaderAnnotations | null | undefined;
  error: string | null;
  /** Asks again: sends the saved highlights again when the last send failed or found no project, else reads. */
  retry: () => void;
  /** Marks the start of a highlight placed in the editor: answers asked before it are older than its own. */
  placing: () => EditorReaderPlacement;
  /** Takes the Mac app's answer to the placement `placing` marked, unless an answer asked after it is already shown. */
  placed: (next: EditorReaderAnnotations, placement: EditorReaderPlacement) => void;
}

/** A placement's start, for one account and paper. */
export interface EditorReaderPlacement { readonly key: string; readonly at: number }

// Native refusals explain how to recover. A JavaScript TypeError can expose internal field names.
const message = (cause: unknown) => cause instanceof Error && !(cause instanceof TypeError) && cause.message
  ? cause.message : 'Your reader notes and highlights could not reach the editor.';

/** Publishes saved Reader annotations and retains the native placement result for this paper: its only copy. */
export function useEditorReaderAnnotations(scope: EditorScope | null, { snapshot, error, savedSnapshot, noteLocations }: Publication, onSavedChange?: () => void, localSave: UserHighlight | null = null, onSynchronized?: (revision: string, snapshot: SavedReaderAnnotations) => void): EditorReaderAnnotationSync {
  const uid = scope?.uid;
  const paperKey = scope?.paperKey;
  const key = uid && paperKey ? JSON.stringify([uid, paperKey]) : '';
  const [state, setState] = useState<State | null>(null);
  const previous = useRef<{ key: string; signature: string; pending: boolean; publishedRevision: string | null } | null>(null);
  const saved = useRef<{ key: string; row: UserHighlight; pending: boolean } | null>(null);
  const savedChange = useEffectEvent(() => onSavedChange?.());
  const synchronized = useEffectEvent((revision: string, captured: SavedReaderAnnotations) => onSynchronized?.(revision, captured));
  // The current publication's way to ask again and to take a placement's answer.
  const controls = useRef<{ key: string; again: () => void; placing: () => EditorReaderPlacement; placed: (next: EditorReaderAnnotations, placement: EditorReaderPlacement) => void } | null>(null);
  // Numbers the reads, sends and placements of one account and paper across the effect's runs, so a
  // placement started before a run cannot discard that run's answers. `shown` is the number of the
  // answer on screen; a change of account or paper makes every earlier number older than it.
  const order = useRef({ key: '', asked: 0, shown: 0 });

  // A new account, paper or grant starts without the preceding reader's suggestions.
  useImperativeHandle<NoteLocations, NoteLocations>(noteLocations, () => key ? new Map() : null, [key]);

  // Publication must be registered before the committed Reader can start an agent turn.
  useLayoutEffect(() => {
    if (!uid || !paperKey) { previous.current = null; saved.current = null; return undefined; }
    if (localSave && (saved.current?.key !== key || saved.current.row !== localSave)) saved.current = { key, row: localSave, pending: true };
    const signature = !error && snapshot ? JSON.stringify([...snapshot.annotations].sort((a, b) => a.id.localeCompare(b.id))) : null;
    if (signature !== null) previous.current = {
      key, signature,
      pending: previous.current?.key === key && (previous.current.pending || previous.current.signature !== signature),
      publishedRevision: previous.current?.key === key && previous.current.signature === signature ? previous.current.publishedRevision : null,
    };
    const target = { uid, paperKey };
    let active = true;
    // The editor consumes each location only after synchronizing the confirmed rows. A failed
    // synchronization can retry, while a later source read must never repeat an attempted placement.
    function* suggestions() {
      const queue = noteLocations?.current;
      if (!queue || !savedSnapshot) return;
      for (const [id, { row, location, replacedAt }] of queue) {
        if (!active) return;
        const confirmed = savedSnapshot.annotations.find(item => item.id === id);
        if (!confirmed && replacedAt === undefined) continue;
        if (replacedAt instanceof Timestamp && confirmed?.createdAt instanceof Timestamp && replacedAt.isEqual(confirmed.createdAt)) continue;
        queue.delete(id);
        if (confirmed?.kind === 'ai' && confirmed.paperId === row.paperId && confirmed.sectionId === row.sectionId
          && confirmed.quote === row.quote && confirmed.note === row.note && !confirmed.endSectionId
          && (confirmed.occurrence ?? 0) === (row.occurrence ?? 0)) yield { ...location, id };
      }
    }
    // Aborted when this run is replaced: its send still being prepared is no failure to keep.
    const replaced = new AbortController();
    if (order.current.key !== key) order.current = { key, asked: order.current.asked, shown: order.current.asked };
    const sequence = order.current;
    let stop: (() => void) | null = null;
    let sent: EditorReaderAnnotationSnapshot | null = null;
    const receive = (pending: Promise<EditorReaderAnnotations>, published = false) => {
      const asked = ++sequence.asked;
      // The visible revision still needs its verified token map while the next source read runs.
      setState(previous => ({ scope: key, sync: previous?.scope === key ? previous.sync : undefined, error: null }));
      void pending.then(
        sync => {
          // A listener refresh may overtake this result without changing the saved snapshot.
          // Its immutable revision still identifies these rows for a build already in flight.
          if (active && published && sent?.canonicalRevision && previous.current?.signature === signature && !sync.reconciliationError
            && savedSnapshot?.status === 'ready' && savedSnapshot.uid === uid
            && savedSnapshot.paperId === snapshot?.paperId) synchronized(sync.revision, savedSnapshot);
          if (active && asked === sequence.asked) {
            sequence.shown = asked;
            setState({ scope: key, sync, error: null });
          }
          if (active && published && !sync.reconciliationError) {
            const receipt = saved.current?.key === key && saved.current.pending ? saved.current.row : null;
            const includesSave = receipt && snapshot?.annotations.some(row => row.id === receipt.id && row.quote === receipt.quote
              && (row.note ?? '') === (receipt.note ?? '') && row.color === (receipt.color ?? 'yellow'));
            if (previous.current?.key === key && previous.current.signature === signature && (previous.current.pending || includesSave)) {
              previous.current.pending = false;
              if (includesSave && saved.current) saved.current.pending = false;
              // A save receipt can place a note in LaTeX after the listener published the same rows.
              if (previous.current.publishedRevision !== sync.revision) {
                previous.current.publishedRevision = sync.revision;
                savedChange();
              }
            }
          }
        },
        cause => { if (active && (asked === sequence.asked || published)) setState(previous => ({ scope: key, sync: previous?.scope === key ? previous.sync : undefined, error: message(cause) })); },
      );
    };
    const refresh = () => {
      if (!active) return;
      receive(latexEditor.flushReaderAnnotations(target).then(() => active
        ? latexEditor.readerAnnotations(target)
        : Promise.reject(new Error('The reader is no longer open.'))));
    };
    const send = error || !snapshot ? null : savedSnapshot ? () => latexEditor.syncReaderAnnotations(target, async () => {
      if (!active) throw new Error('The saved annotation snapshot changed before synchronization.');
      sent = await editorReaderCanonicalSnapshot(savedSnapshot, uid, snapshot.paperId);
      if (!active) throw new Error('The saved annotation snapshot changed before synchronization.');
      if (!sent) throw new Error('The saved annotations could not be matched to this paper.');
      return sent;
    }, replaced.signal, noteLocations && suggestions()) : () => {
      sent = snapshot;
      return latexEditor.syncReaderAnnotations(target, snapshot);
    };
    // A send the Mac app refused, or one it kept for a paper with no project yet (where it may drop
    // it before the project exists), is sent again when the project changes or the reader retries.
    let sends = 0;
    let resend = false;
    const publish = (start: NonNullable<typeof send>) => {
      const asked = ++sends;
      const pending = start();
      void pending.then(sync => { if (asked === sends) resend = sync.project === null; }, () => { if (asked === sends) resend = true; });
      receive(pending, true);
    };
    const again = () => {
      if (!active) return;
      if (resend && send) publish(send);
      else refresh();
    };
    controls.current = {
      key, again,
      // Answers to reads and sends asked before the placement started are dropped.
      placing: () => ({ key, at: active ? ++sequence.asked : 0 }),
      placed: (next, placement) => {
        if (!active || placement.key !== key || placement.at <= sequence.shown) return;
        sequence.shown = placement.at;
        setState({ scope: key, sync: next, error: null });
      },
    };
    if (send) publish(send);
    else refresh();
    latexEditor.onChanged(target, again).then(unlisten => {
      if (!active) { unlisten(); return; }
      stop = unlisten;
      // Re-read changes saved while the listener was being registered, without republishing.
      refresh();
    }, cause => {
      if (active) {
        sequence.asked += 1;
        setState(previous => ({ scope: key, sync: previous?.scope === key ? previous.sync : undefined, error: message(cause) }));
      }
    });
    return () => { active = false; replaced.abort(); stop?.(); };
  }, [uid, paperKey, key, snapshot, error, localSave, savedSnapshot, noteLocations]);

  const retry = useCallback(() => { if (controls.current?.key === key) controls.current.again(); }, [key]);
  const placing = useCallback(() => controls.current?.key === key ? controls.current.placing() : { key, at: 0 }, [key]);
  const placed = useCallback((next: EditorReaderAnnotations, placement: EditorReaderPlacement) => { if (controls.current?.key === key) controls.current.placed(next, placement); }, [key]);
  if (!key) return { sync: null, error: null, retry, placing, placed };
  const current = state?.scope === key ? state : null;
  return { sync: current?.sync, error: error ? message(error) : current?.error ?? null, retry, placing, placed };
}
