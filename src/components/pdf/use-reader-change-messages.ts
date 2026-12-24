import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { AgentSessionValue } from '../../context/agent-session-context.ts';
import type { EditorReaderPublicationEvent, EditorReaderUndo, EditorScope } from '../../models/latex-editor.ts';
import type { ReaderChangeReport } from '../../services/agent-session.ts';
import type { FullText } from '../../utils/full-text.ts';
import { thisComputer } from '../../services/desktop.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { countPdfPassages, parseReaderBuild } from '../editor/editor-reader-document.ts';
import { changedReaderPassage, type ReaderChangeLocation } from './reader-change-location.ts';

type AnnotationUndo = {
  changeId: string | null; canUndo: boolean; reason?: string | null; error?: string | null;
  status?: string; canonicalRestored?: boolean;
  restorationRevision?: string;
  annotationId?: string;
  openNote?: (id: string, withPointer: boolean) => boolean;
  annotation?: { sectionId: string; quote: string; occurrence?: number; sourcePassage?: string };
  observePublication?: (event: EditorReaderPublicationEvent) => void;
  undo: (withPointer: boolean) => Promise<boolean>;
};
type Restore = Pick<EditorReaderUndo, 'selected' | 'latest'>;
type Change = {
  buildId: string; sourceRevision: string; location: ReaderChangeLocation | null;
  annotationId?: string;
  comparison?: { prior?: string | null; after: FullText; waiting?: Promise<string | null> };
  kind: 'source' | 'annotations' | 'mixed'; report: ReaderChangeReport; restore?: Restore; busy?: boolean;
};
type Problem = { key: string; message: string; changeId?: string; restore?: Restore; verification?: boolean; retrying?: boolean };
const CONTEXT_CHANGED = 'The open paper or account changed.';
const message = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback;

/** The chat owns messages; this open Reader owns their destinations and native recovery. */
export function useReaderChangeMessages({ scope, publication, doc, pdfOnlyBuild, original, session, annotations, navigation, reveal, restore }: {
  scope: EditorScope | null;
  publication: EditorReaderPublicationEvent | null;
  doc: FullText | null;
  /** The build of My version on screen as its PDF, having no Reader text; null otherwise. */
  pdfOnlyBuild: string | null;
  original: FullText | null;
  session: Pick<AgentSessionValue, 'reportReaderSelection' | 'reportReaderChange' | 'updateReaderChange' | 'attachReaderChanges' | 'editingPaperKey' | 'agent'> | null;
  annotations: AnnotationUndo;
  navigation: () => number;
  reveal: (location: ReaderChangeLocation, buildId: string, withPointer: boolean, signal: AbortSignal) => Promise<void>;
  restore: (result: Restore, withPointer: boolean) => Promise<void>;
}) {
  const key = scope ? JSON.stringify([scope.uid, scope.paperKey]) : '';
  const owner = useRef({ key, active: true, publication: 0, nativeChangeId: null as string | null, restoredBuildId: null as string | null });
  const records = useRef(new Map<string, Change>());
  const verifying = useRef<{ lease: typeof owner.current; changeId: string; generation: number } | null>(null);
  const previous = useRef<FullText | null>(original);
  // The last build confirmed as a PDF only: it has no text the change after it could be compared with.
  const lastPdfOnly = useRef<string | null>(null);
  const revealTurn = useRef(0);
  useLayoutEffect(() => { revealTurn.current++; }, [doc?.sourceUrl]);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [listenAttempt, setListenAttempt] = useState(0);
  useLayoutEffect(() => {
    const lease = { key, active: true, publication: 0, nativeChangeId: null as string | null, restoredBuildId: null as string | null };
    owner.current = lease;
    records.current.clear();
    previous.current = null;
    lastPdfOnly.current = null;
    return () => { lease.active = false; };
    // The Original may arrive later; report uses it when no earlier version was committed.
  }, [key]);
  const annotationNow = useEffectEvent(() => annotations);
  const captureBaseline = useEffectEvent(() => {
    // Legacy builds have no change receipt. They still provide the next edit's baseline on opening
    // or after verified restoration; a late document for another native selection does not.
    const lease = owner.current;
    if (lease.key === key && scope && !publication && doc?.source === 'editor' && (!lease.nativeChangeId
      || doc.sourceUrl === `papertok-editor://${lease.restoredBuildId}`)) previous.current = doc;
  });
  const invalidateEarlier = useEffectEvent((changeId: string) => {
    owner.current.publication++;
    for (const [id, earlier] of records.current) {
      if (id === changeId) continue;
      const reason = 'A later change has replaced this one.';
      records.current.set(id, { ...earlier, restore: undefined, report: { ...earlier.report, canUndo: false, reason } });
      session?.updateReaderChange(id, { canUndo: false, reason });
    }
  });
  // Wait for the checkpoint before offering a jump on a restored card.
  const comparePrior = useEffectEvent(async (record: Change, target: EditorScope, prior: string, after: FullText) => {
    const lease = owner.current;
    const generation = lease.publication;
    const { changeId } = record.report;
    const urls: string[] = [];
    try {
      const answer = await latexEditor.readerDocument(target, prior);
      if (!lease.active || generation !== lease.publication || records.current.get(changeId) !== record || !record.comparison) return null;
      if (!answer) return `The previous Reader version is no longer available on ${thisComputer()}.`;
      if (answer.buildId !== prior) return 'The saved Reader version does not match this change.';
      record.location = changedReaderPassage(parseReaderBuild(answer, urls), after);
      record.comparison = undefined;
      if (record.location) {
        record.report = { ...record.report, canReveal: true };
        session?.reportReaderChange(record.report);
      }
      return null;
    } catch (cause) {
      return message(cause, 'The changed passage could not be shown.');
    } finally { urls.forEach(url => URL.revokeObjectURL(url)); }
  });
  /** The Reader shows `buildId`: its document, or its PDF when it has no Reader text. */
  const displays = useEffectEvent((buildId: string | null) => Boolean(buildId) && (buildId === pdfOnlyBuild
    || (doc?.source === 'editor' && doc.sourceUrl === `papertok-editor://${buildId}`)));
  const report = useEffectEvent(() => {
    captureBaseline();
    if (!session || !scope || !publication || publication.undone || !publication.buildId || !displays(publication.buildId)) return null;
    // A PDF-only build has no passage to go to, nor a document to compare the next change with.
    const pdfOnly = publication.buildId === pdfOnlyBuild;
    const after = pdfOnly ? null : doc;
    const { changeId, kind } = publication.publication;
    if (owner.current.nativeChangeId && owner.current.nativeChangeId !== changeId) {
      return publication;
    }
    // Rebuilding the saved annotation snapshot completes Undo; it is not another edit to announce.
    if (kind === 'annotations' && annotations.restorationRevision && publication.annotationsRevision === annotations.restorationRevision
      && annotations.changeId !== changeId) { if (after) previous.current = after; return null; }
    let record = records.current.get(changeId);
    if (!record || Boolean(record.report.pdfOnly) !== pdfOnly) {
      if (!record) invalidateEarlier(changeId);
      owner.current.nativeChangeId = changeId;
      owner.current.restoredBuildId = null;
      const prior = publication.publication.previousBuildId;
      let baseline = original;
      // After a PDF-only build the change is compared with the last text the reader saw before it.
      if (prior && prior === lastPdfOnly.current) baseline = previous.current ?? original;
      else if (prior) baseline = previous.current?.sourceUrl === `papertok-editor://${prior}` ? previous.current : null;
      else if (prior === undefined && previous.current?.sourceUrl !== doc?.sourceUrl) baseline = previous.current ?? original;
      record = { buildId: publication.buildId, sourceRevision: publication.sourceRevision, kind,
        restore: record?.restore, busy: record?.busy,
        location: baseline && after ? changedReaderPassage(baseline, after) : null,
        comparison: baseline || !after ? undefined : { prior, after },
        report: { paperKey: scope.paperKey, changeId, buildId: publication.buildId,
          kind: kind === 'annotations' ? 'notes' : 'edit', title: kind === 'annotations' ? 'Notes and highlights updated' : 'Paper updated',
          author: session.editingPaperKey === scope.paperKey && session.agent ? session.agent : 'reader', canUndo: false,
          ...(publication.publication.includesEarlierEdits ? { includesEarlierEdits: true } : {}),
          ...(pdfOnly ? { pdfOnly: true } : after ? { pdfOnlyPassages: countPdfPassages(after) } : {}) } };
      records.current.set(changeId, record);
      if (after) previous.current = after;
      else if (pdfOnly) lastPdfOnly.current = publication.buildId;
      while (records.current.size > 20) records.current.delete(records.current.keys().next().value!);
    }
    if (record.comparison && !record.comparison.prior && original) {
      record.location = changedReaderPassage(original, record.comparison.after);
      record.comparison = undefined;
    }
    const annotation = kind === 'annotations' && annotations.changeId === changeId;
    if (annotation && annotations.annotation && !pdfOnly) {
      record.annotationId = annotations.annotationId;
      const { sectionId, quote, occurrence, sourcePassage } = annotations.annotation;
      record.location = { passage: sectionId, quote, occurrence, ...(sourcePassage ? { sourcePassage } : {}) };
      record.comparison = undefined;
    }
    if (record.comparison?.prior) {
      record.comparison.waiting ??= comparePrior(record, scope, record.comparison.prior, record.comparison.after);
    }
    record.report = { ...record.report,
      canReveal: Boolean(record.location),
      canUndo: Boolean(record.restore) || (annotation ? annotations.canUndo : publication.publication.canUndo),
      reason: record.restore ? undefined : annotation ? annotations.reason ?? undefined : publication.publication.reason };
    session.reportReaderChange(record.report);
    return null;
  });
  const verifyPublication = useEffectEvent((candidate: EditorReaderPublicationEvent) => {
    if (!scope) return;
    const lease = owner.current;
    const generation = lease.publication;
    const changeId = candidate.publication.changeId;
    if (verifying.current?.lease === lease && verifying.current.changeId === changeId && verifying.current.generation === generation) return;
    const verification = { lease, changeId, generation };
    verifying.current = verification;
    const current = () => lease.active && owner.current === lease && lease.publication === generation && verifying.current === verification;
    void latexEditor.readerSelected(scope).then(selected => {
      if (!current()) return;
      setProblem(existing => existing?.key === key && existing.verification ? null : existing);
      if (selected?.buildId === candidate.buildId && selected.publication?.changeId === changeId && selected.sourceRevision === candidate.sourceRevision) {
        lease.nativeChangeId = changeId;
        lease.restoredBuildId = null;
        report();
      }
    }).catch((cause: unknown) => {
      if (current()) setProblem({ key, changeId, message: message(cause, 'The displayed Reader change could not be verified. Try again.'), verification: true });
    });
  });
  const reconcileReport = useEffectEvent(() => {
    const pending = report();
    if (pending) {
      verifyPublication(pending);
      return true;
    }
    return false;
  });
  useEffect(() => { reconcileReport(); }, [key, publication, doc, pdfOnlyBuild, original, session?.reportReaderChange, annotations.changeId, annotations.canUndo, annotations.reason, annotations.annotation, annotations.restorationRevision]);

  const revealChange = useEffectEvent(async (changeId: string, withPointer: boolean) => {
    const lease = owner.current;
    const record = records.current.get(changeId);
    const turn = ++revealTurn.current;
    const intent = new window.AbortController();
    const interrupt = () => intent.abort();
    for (const event of ['pointerdown', 'keydown', 'wheel']) {
      document.addEventListener(event, interrupt, { capture: true, passive: true, signal: intent.signal });
    }
    const generation = lease.publication;
    const departure = navigation();
    const current = () => lease.active && owner.current === lease && generation === lease.publication
      && turn === revealTurn.current && departure === navigation() && !intent.signal.aborted;
    const interrupted = () => intent.signal.aborted ? null : lease.active && owner.current === lease ? 'The Reader view changed before the passage was ready.' : CONTEXT_CHANGED;
    try {
      // A saved note belongs to its panel in either version. For a deleted
      // annotation the former passage is still a valid destination.
      if (record?.annotationId && annotations.openNote?.(record.annotationId, withPointer)) return null;
      if (record?.comparison) {
        if (!record.comparison.waiting) return 'The previous Reader text is unavailable for comparison. Try again after it loads.';
        const error = await record.comparison.waiting;
        if (!current()) return interrupted();
        if (record.comparison && error) return error;
      }
      if (!record?.location) return 'This change has no text passage to jump to.';
      await reveal(record.location, record.buildId, withPointer, intent.signal);
      return lease.active && owner.current === lease ? null : CONTEXT_CHANGED;
    } catch (cause) { return intent.signal.aborted ? null : message(cause, 'The changed passage could not be shown.'); }
    finally { intent.abort(); }
  });
  const undoChange = useEffectEvent(async (changeId: string, withPointer: boolean): Promise<{ undone: true } | { undone: false; canUndo: boolean; message: string; reason?: string }> => {
    const record = records.current.get(changeId);
    const target = scope;
    const lease = owner.current;
    const version = lease.publication;
    const current = () => lease.active && owner.current === lease && (record?.kind === 'annotations' || lease.publication === version);
    if (!target || !record) return { undone: false, canUndo: false, message: 'Open the version containing this change first.' };
    if (record.busy) return { undone: false, canUndo: true, message: 'This change is still being restored.' };
    if (!record.restore && !record.report.canUndo) return { undone: false, canUndo: false, reason: record.report.reason, message: record.report.reason ?? 'This change cannot be undone.' };
    revealTurn.current++;
    record.busy = true;
    try {
      if (record.kind === 'annotations') {
        if (annotations.changeId !== changeId) return { undone: false, canUndo: false, message: 'A later annotation change has replaced this one.' };
        const undone = await annotations.undo(withPointer);
        if (!current()) return { undone: false, canUndo: false, message: CONTEXT_CHANGED };
        const latest = annotationNow();
        return undone ? { undone: true } : { undone: false, canUndo: latest.canUndo,
          reason: latest.reason ?? undefined, message: latest.error ?? 'The notes could not be restored. Try again.' };
      }
      const result = record.restore ?? await latexEditor.undoReaderChange(target, changeId, record.sourceRevision);
      if (!current()) return { undone: false, canUndo: false, message: CONTEXT_CHANGED };
      lease.restoredBuildId = result.selected?.buildId ?? null;
      if (!result.selected) previous.current = original;
      captureBaseline();
      record.restore = result;
      await restore(result, withPointer);
      if (!current()) return { undone: false, canUndo: false, message: CONTEXT_CHANGED };
      captureBaseline();
      record.restore = undefined;
      record.report = { ...record.report, canUndo: false, error: undefined };
      setProblem(existing => existing?.key === key && existing.changeId === changeId ? null : existing);
      return { undone: true };
    } catch (cause) {
      if (current()) record.report = { ...record.report, error: message(cause, 'This change could not be undone.') };
      return current() ? { undone: false, canUndo: true, message: record.report.error! }
        : { undone: false, canUndo: false, message: CONTEXT_CHANGED };
    } finally {
      record.busy = false;
      const stored = records.current.get(changeId);
      if (lease.active && owner.current === lease && stored && stored !== record) records.current.set(changeId, { ...stored, busy: false });
    }
  });
  const attach = session?.attachReaderChanges;
  useEffect(() => {
    if (!attach || !scope) return undefined;
    const lease = owner.current;
    return attach({ paperKey: scope.paperKey, displays, reveal: revealChange, undo: undoChange,
      report: () => { if (lease.active && owner.current === lease) reconcileReport(); } });
  }, [attach, scope]);
  const publicationChanged = useEffectEvent(async (event: EditorReaderPublicationEvent) => {
    annotations.observePublication?.(event);
    if (scope) session?.reportReaderSelection(scope.paperKey, event.undone ? event.selected?.buildId ?? null : event.buildId);
    const id = event.publication.changeId;
    if (id !== (owner.current.nativeChangeId ?? publication?.publication.changeId)) {
      invalidateEarlier(id);
      setProblem(existing => existing?.key === key && existing.changeId && existing.changeId !== id ? null : existing);
    }
    owner.current.nativeChangeId = id;
    owner.current.restoredBuildId = event.undone ? event.selected?.buildId ?? null : null;
    if (event.undone && event.selected === null) previous.current = original;
    if (event.undone) { revealTurn.current++; captureBaseline(); }
    const record = records.current.get(id);
    if (!event.undone) {
      if (publication?.publication.changeId === id && displays(event.buildId)) setProblem(existing => existing?.key === key && existing.verification ? null : existing);
      report();
      return;
    }
    if (record?.busy || !scope) return;
    const lease = owner.current;
    const version = lease.publication;
    let result: Restore | undefined;
    try {
      if (event.selected === undefined || event.latest === undefined) throw new Error('The previous Reader version was not supplied. Try again to reload it.');
      result = { selected: event.selected, latest: event.latest };
      if (record) record.restore = result;
      await restore(result, false);
      if (!lease.active || owner.current !== lease || lease.publication !== version) return;
      captureBaseline();
      if (record) records.current.set(id, { ...record, restore: undefined, report: { ...record.report, canUndo: false } });
      session?.updateReaderChange(id, { canUndo: false, undone: true });
    } catch (cause) {
      if (!lease.active || owner.current !== lease || lease.publication !== version) return;
      const error = message(cause, 'The previous Reader version could not be shown. Try again.');
      setProblem({ key, message: error, changeId: id, restore: result });
      if (record) {
        record.report = { ...record.report, canUndo: Boolean(result), error };
        session?.reportReaderChange(record.report);
      }
    }
  });
  const connectionChanged = useEffectEvent((connected: boolean, cause?: unknown) => {
    if (!connected) {
      const error = message(cause, 'Reader changes could not be followed. Try again.');
      setProblem({ key, message: error });
      const id = publication?.publication.changeId;
      const record = id ? records.current.get(id) : undefined;
      if (record && id) {
        const report = { ...record.report, error };
        records.current.set(id, { ...record, report });
        session?.reportReaderChange(report);
      }
    } else if (problem?.key === key && !problem.changeId && !problem.verification) {
      for (const [id, record] of records.current) {
        if (record.report.error === problem.message) {
          const report = { ...record.report, error: undefined };
          records.current.set(id, { ...record, report });
          session?.reportReaderChange(report);
        }
      }
      setProblem(null);
    }
    if (connected) {
      const startedVerification = owner.current.nativeChangeId && owner.current.nativeChangeId !== publication?.publication.changeId
        ? reconcileReport()
        : false;
      if (problem?.key === key && problem.verification && !startedVerification) setProblem(null);
    }
  });
  useEffect(() => {
    if (!scope) return undefined;
    const lease = owner.current;
    let active = true;
    let stop: (() => void) | null = null;
    void latexEditor.onReaderPublicationChanged(scope, event => { if (active && lease.active) void publicationChanged(event); }).then(unlisten => {
      if (active) {
        stop = unlisten;
        connectionChanged(true);
      } else unlisten();
    }, cause => {
      if (active && lease.active) connectionChanged(false, cause);
    });
    return () => { active = false; stop?.(); };
  }, [scope, key, listenAttempt]);
  const retry = useCallback(async () => {
    if (!scope || problem?.key !== key || problem.retrying) return;
    if (problem.changeId && (problem.verification ? publication?.publication.changeId !== problem.changeId : publication && publication.publication.changeId !== problem.changeId)) return;
    setProblem({ ...problem, retrying: true });
    if (problem.changeId && !problem.verification) {
      const { changeId } = problem;
      const lease = owner.current;
      const version = lease.publication;
      try {
        // An incomplete Undo event needs a fresh read of the Mac's choices. Never repeat Undo.
        let result = problem.restore;
        if (!result) {
          const [selected, latest] = await Promise.all([latexEditor.readerSelected(scope), latexEditor.readerLatest(scope)]);
          if (!lease.active || owner.current !== lease || lease.publication !== version) {
            if (lease.active && owner.current === lease) setProblem(existing => existing?.key === key && existing.changeId === changeId ? null : existing);
            return;
          }
          result = { selected, latest };
        }
        await restore(result, false);
        if (!lease.active || owner.current !== lease || lease.publication !== version) {
          if (lease.active && owner.current === lease) setProblem(existing => existing?.key === key && existing.changeId === changeId ? null : existing);
          return;
        }
        const record = records.current.get(changeId);
        if (record) records.current.set(changeId, { ...record, restore: undefined, report: { ...record.report, canUndo: false } });
        session?.updateReaderChange(changeId, { canUndo: false, undone: true });
        setProblem(null);
      } catch (cause) {
        if (lease.active && owner.current === lease) {
          if (lease.publication === version) setProblem({ ...problem, message: message(cause, 'The previous Reader version could not be shown. Try again.') });
          else setProblem(existing => existing?.key === key && existing.changeId === changeId ? null : existing);
        }
      }
    } else {
      verifying.current = null;
      setListenAttempt(attempt => attempt + 1);
    }
  }, [scope, problem, key, publication, restore, session]);
  const failure = problem?.key === key
    && (!problem.changeId || (problem.verification ? publication?.publication.changeId === problem.changeId : !publication || problem.changeId === publication.publication.changeId))
    ? problem : null;
  return {
    error: failure?.message ?? null,
    retry,
    retrying: Boolean(failure?.retrying),
    dismissError: () => setProblem(null),
  };
}
