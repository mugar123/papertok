import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Timestamp } from 'firebase/firestore';
import type { EditorReaderPublicationEvent, EditorScope } from '../models/latex-editor.ts';
import { readerAnnotationChanges, restoreUserHighlightChanges } from '../services/user-highlight-service.ts';
import type { SavedReaderAnnotations, UserHighlight, UserHighlightChanges } from '../services/user-highlight-service.ts';

type Status = 'idle' | 'restoring' | 'confirming' | 'rebuilding' | 'failed' | 'undone';
type Binding = { key: string; changeId: string; receipt: UserHighlightChanges | null; reason: string | null; previousBuildId: string | null | undefined };
type Operation = {
  key: string; changeId: string; receipt: UserHighlightChanges; controller: AbortController;
  canonicalDone: boolean; blocked: boolean; since: number; confirmed: SavedReaderAnnotations | null;
  restoredRevision?: string;
  previousBuildId: string | null | undefined; withPointer: boolean;
  wait?: { resolve: (snapshot: SavedReaderAnnotations) => void; reject: (error: Error) => void };
};

const sameContent = (left: UserHighlight, right: UserHighlight) => {
  const keys = Object.keys(left).filter(key => key !== 'createdAt');
  return keys.length === Object.keys(right).filter(key => key !== 'createdAt').length
    && keys.every(key => left[key as keyof UserHighlight] === right[key as keyof UserHighlight]);
};
const laterStamp = (current: unknown, previous: unknown) => current instanceof Timestamp
  && (!(previous instanceof Timestamp) || current.seconds > previous.seconds
    || (current.seconds === previous.seconds && current.nanoseconds > previous.nanoseconds));
const sameSnapshotContent = (left: SavedReaderAnnotations | null, right: SavedReaderAnnotations) => left?.status === 'ready'
  && left.uid === right.uid && left.paperId === right.paperId && left.annotations.length === right.annotations.length
  && left.annotations.every(row => {
    const other = right.annotations.find(candidate => candidate.id === row.id);
    return other && sameContent(row, other);
  });

function restoredRows(snapshot: SavedReaderAnnotations | null, operation: Operation) {
  if (!snapshot || snapshot.status !== 'ready' || snapshot.uid !== operation.receipt.uid
    || snapshot.paperId !== operation.receipt.paperId || snapshot.annotations.length >= 200) return false;
  return operation.receipt.changes.every(change => {
    const row = snapshot.annotations.find(candidate => candidate.id === change.id);
    if (!change.before) return !row;
    return row && sameContent(row, change.before) && laterStamp(row.createdAt, change.before.createdAt)
      && laterStamp(row.createdAt, change.after?.createdAt);
  });
}

const restorationPublication = (publication: EditorReaderPublicationEvent, active: Operation, latest: SavedReaderAnnotations | null) =>
  !publication.undone && publication.buildId && publication.publication.kind === 'annotations' && active.canonicalDone
  && active.restoredRevision && publication.annotationsRevision === active.restoredRevision && active.confirmed && sameSnapshotContent(latest, active.confirmed);

/** Correlates confirmed account rows with the immutable annotation revision of a displayed build. */
export function useReaderAnnotationUndo({ scope, savedSnapshot, publication, rebuild }: {
  scope: EditorScope | null;
  savedSnapshot: SavedReaderAnnotations | null;
  /** Supplied only after this publication's document is committed in Reader. */
  publication: EditorReaderPublicationEvent | null;
  /** Resolves after the confirmed snapshot is synchronized, compiled and committed in Reader. */
  rebuild: (request: { scope: EditorScope; snapshot: SavedReaderAnnotations; signal: AbortSignal; previousBuildId: string | null | undefined; withPointer: boolean }) => Promise<void>;
}) {
  const key = scope ? JSON.stringify([scope.uid, scope.paperKey]) : '';
  const live = useRef('');
  const latest = useRef<{ snapshot: SavedReaderAnnotations | null; sequence: number }>({ snapshot: null, sequence: 0 });
  const baseline = useRef<SavedReaderAnnotations | null>(null);
  const snapshots = useRef(new Map<string, SavedReaderAnnotations | null>());
  const [registered, setRegistered] = useState(0);
  const [binding, setBinding] = useState<Binding | null>(null);
  const [progress, setProgress] = useState<{ key: string; changeId: string; status: Status; error: string | null; blocked: boolean; canonicalRestored: boolean; restorationRevision?: string }>({ key: '', changeId: '', status: 'idle', error: null, blocked: false, canonicalRestored: false });
  const operation = useRef<Operation | null>(null);
  const running = useRef<Promise<boolean> | null>(null);
  const boundPublication = useRef('');

  useLayoutEffect(() => {
    live.current = key;
    latest.current = { snapshot: null, sequence: 0 };
    baseline.current = null;
    snapshots.current.clear();
    boundPublication.current = '';
    operation.current?.controller.abort();
    operation.current = null;
    running.current = null;
    return () => { live.current = ''; operation.current?.controller.abort(); };
  }, [key]);

  useLayoutEffect(() => {
    if (!key || !savedSnapshot || savedSnapshot.uid !== scope?.uid) return;
    const active = operation.current;
    if (savedSnapshot.status !== 'ready') {
      if (active?.wait && savedSnapshot.status === 'unavailable') active.wait.reject(new Error('The saved annotations could not be confirmed. Reconnect and try again.'));
      return;
    }
    latest.current = { snapshot: savedSnapshot, sequence: latest.current.sequence + 1 };
    if (!baseline.current) baseline.current = savedSnapshot;
    if (!active || active.key !== key || !active.canonicalDone) return;
    if (active.confirmed && !sameSnapshotContent(savedSnapshot, active.confirmed)) {
      active.blocked = true;
      setProgress({ key, changeId: active.changeId, status: 'failed', error: 'These annotations changed again before the Reader was rebuilt.', blocked: true, canonicalRestored: true, restorationRevision: active.restoredRevision });
      active.controller.abort();
    }
    if (active.wait && latest.current.sequence > active.since && restoredRows(savedSnapshot, active)) active.wait.resolve(savedSnapshot);
  }, [key, savedSnapshot, scope?.uid]);

  const registerSnapshot = useCallback((revision: string, captured: SavedReaderAnnotations) => {
    if (!key || live.current !== key || !revision || captured.status !== 'ready' || captured.uid !== scope?.uid
      || captured.paperId !== latest.current.snapshot?.paperId) return;
    const active = operation.current;
    if (active?.canonicalDone && active.confirmed && restoredRows(captured, active)
      && !readerAnnotationChanges(active.confirmed, captured) && active.restoredRevision !== revision) {
      active.restoredRevision = revision;
      setProgress(previous => previous.key === key && previous.changeId === active.changeId ? { ...previous, restorationRevision: revision } : previous);
      setRegistered(value => value + 1);
    }
    if (snapshots.current.get(revision) === captured) return;
    if (snapshots.current.has(revision)) {
      const previous = snapshots.current.get(revision);
      // An immutable revision cannot identify two different canonical snapshots.
      if (previous && readerAnnotationChanges(previous, captured)) {
        snapshots.current.set(revision, null);
        setRegistered(value => value + 1);
      }
      return;
    }
    snapshots.current.set(revision, captured);
    // Older builds remain readable, but an evicted correlation cannot authorize an undo.
    while (snapshots.current.size > 8) snapshots.current.delete(snapshots.current.keys().next().value!);
    setRegistered(value => value + 1);
  }, [key, scope?.uid]);

  const observePublication = useCallback((event: EditorReaderPublicationEvent) => {
    const active = operation.current;
    if (!running.current || !active || active.key !== key || active.controller.signal.aborted
      || (!event.undone && event.publication.changeId === active.changeId)
      || restorationPublication(event, active, latest.current.snapshot)) return;
    active.blocked = true;
    setProgress({ key, changeId: active.changeId, status: 'failed', error: 'A newer Reader version replaced this change. The older undo was stopped.', blocked: true, canonicalRestored: active.canonicalDone, restorationRevision: active.restoredRevision });
    active.controller.abort();
  }, [key]);

  useLayoutEffect(() => {
    if (!key || !publication || boundPublication.current === publication.publication.changeId) return;
    const captured = publication.annotationsRevision ? snapshots.current.get(publication.annotationsRevision) : undefined;
    const active = operation.current;
    const kind = publication.publication.kind;
    if (active && restorationPublication(publication, active, latest.current.snapshot)) {
      baseline.current = latest.current.snapshot;
      boundPublication.current = publication.publication.changeId;
      return;
    }
    observePublication(publication);
    if (running.current) return;
    if (!publication.buildId || publication.undone) return;
    const receipt = kind === 'annotations' && captured ? readerAnnotationChanges(baseline.current, captured) : null;
    const reason = kind === 'mixed' ? 'This version combines source edits and annotations. They cannot be undone together yet.'
      : kind === 'source' ? 'This change belongs to the source history.'
        : !captured ? 'The saved annotations for this version are not available in this session.'
          : !receipt ? 'The earlier saved annotations for this change are not available.' : null;
    setBinding({ key, changeId: publication.publication.changeId, receipt, reason, previousBuildId: publication.publication.previousBuildId });
    setProgress({ key, changeId: publication.publication.changeId, status: 'idle', error: null, blocked: false, canonicalRestored: false });
    operation.current = null;
    if (captured) {
      baseline.current = captured;
      boundPublication.current = publication.publication.changeId;
    } else if (kind !== 'annotations') baseline.current = null;
  }, [key, publication, registered, observePublication]);

  const current = binding?.key === key ? binding : null;
  const currentProgress = progress.key === key && progress.changeId === current?.changeId ? progress : null;
  const status = currentProgress?.status ?? 'idle';
  const undo = useCallback((withPointer = false): Promise<boolean> => {
    if (running.current) return running.current;
    if (!scope || !current?.receipt || live.current !== key || status === 'undone') return Promise.resolve(false);
    const previous = operation.current;
    const active: Operation = previous?.key === key && previous.changeId === current.changeId ? { ...previous, withPointer, controller: new AbortController() } : {
      key, changeId: current.changeId, receipt: current.receipt, controller: new AbortController(), canonicalDone: false,
      blocked: false, since: latest.current.sequence, confirmed: null,
      previousBuildId: current.previousBuildId, withPointer,
    };
    if (active.blocked) return Promise.resolve(false);
    operation.current = active;
    const valid = () => live.current === key && operation.current === active && !active.controller.signal.aborted;
    const update = (next: Status, error: string | null = null) => {
      if (valid()) setProgress({ key, changeId: active.changeId, status: next, error, blocked: active.blocked, canonicalRestored: active.canonicalDone, restorationRevision: active.restoredRevision });
    };
    const run = async () => {
      try {
        if (!active.canonicalDone) {
          update('restoring');
          const result = await restoreUserHighlightChanges(active.receipt);
          if (result === 'restored') active.canonicalDone = true;
          if (!valid()) {
            if (live.current === key && operation.current === active && active.canonicalDone) {
              setProgress(previous => previous.key === key && previous.changeId === active.changeId ? { ...previous, canonicalRestored: true } : previous);
            }
            return false;
          }
          if (result !== 'restored') {
            active.blocked = result === 'changed';
            throw new Error(result === 'changed' ? 'These annotations changed again. Their newer edits were kept.' : 'The saved annotations could not be restored. Try again.');
          }
        }
        update('confirming');
        const observed = latest.current;
        const confirmed = observed.sequence > active.since && restoredRows(observed.snapshot, active) ? observed.snapshot!
          : await new Promise<SavedReaderAnnotations>((resolve, reject) => {
            const timer = setTimeout(() => finish(undefined, new Error('The saved annotations have not been confirmed yet. Try again.')), 10_000);
            function cancelled() { finish(); }
            function finish(snapshot?: SavedReaderAnnotations, error?: Error) {
              clearTimeout(timer);
              active.controller.signal.removeEventListener('abort', cancelled);
              active.wait = undefined;
              if (snapshot) resolve(snapshot);
              else reject(error ?? new Error('The Reader changed before the undo finished.'));
            }
            active.wait = { resolve: snapshot => finish(snapshot), reject: error => finish(undefined, error) };
            active.controller.signal.addEventListener('abort', cancelled, { once: true });
          });
        if (!valid()) return false;
        active.confirmed = confirmed;
        update('rebuilding');
        await rebuild({ scope, snapshot: confirmed, signal: active.controller.signal, previousBuildId: active.previousBuildId, withPointer: active.withPointer });
        if (!valid()) return false;
        if (!sameSnapshotContent(latest.current.snapshot, confirmed)) throw new Error('These annotations changed again before the Reader was rebuilt.');
        baseline.current = confirmed;
        update('undone');
        return true;
      } catch (cause) {
        update('failed', cause instanceof Error ? cause.message : 'The annotation change could not be undone.');
        return false;
      }
    };
    const promise = run().finally(() => { if (running.current === promise) running.current = null; });
    running.current = promise;
    return promise;
  }, [scope, current, key, status, rebuild]);

  return {
    registerSnapshot,
    observePublication,
    changeId: current?.changeId ?? null,
    annotationId: current?.receipt?.changes[0]?.id,
    annotation: current?.receipt?.changes[0]?.after ?? current?.receipt?.changes[0]?.before ?? undefined,
    canUndo: Boolean(current?.receipt) && !currentProgress?.blocked && (status === 'idle' || status === 'failed'),
    reason: current?.reason ?? null,
    status,
    busy: status === 'restoring' || status === 'confirming' || status === 'rebuilding',
    canonicalRestored: currentProgress?.canonicalRestored ?? false,
    restorationRevision: currentProgress?.canonicalRestored ? currentProgress.restorationRevision : undefined,
    error: currentProgress?.error ?? null,
    undo,
  };
}
