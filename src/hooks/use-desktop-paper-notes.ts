import { isDesktop } from '../services/desktop.ts';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Paper } from '../models/paper.ts';
import type { DesktopNotes } from '../services/desktop-paper-notes.ts';
import { DEFAULT_READ_TIMEOUT_MS } from '../utils/bounded-read.ts';

const subscribeToNothing = () => () => {};
const empty = () => null;

const noBookmarks: [string, string][] = [];

export function useOrganizerBookmarks(store: DesktopNotes) {
  return useSyncExternalStore(store?.subscribe ?? subscribeToNothing, () => store?.snapshot().bookmarkAliases ?? noBookmarks);
}

export function useDesktopPaperNotes(store: DesktopNotes, paperIds: readonly string[] | undefined, libraryReady: boolean) {
  const snapshot = useSyncExternalStore(store?.subscribe ?? subscribeToNothing, store?.snapshot ?? empty);
  useEffect(() => {
    if (!store || !paperIds?.length) return undefined;
    const refresh = () => {
      void store.readOutsideLibrary(paperIds).catch(error => console.warn('Could not refresh paper notes', error));
    };
    if (libraryReady) refresh();
    window.addEventListener('online', refresh);
    return () => window.removeEventListener('online', refresh);
  }, [store, paperIds, libraryReady]);
  return snapshot;
}

export function useOrganizerPaper(store: DesktopNotes, paper: Paper, preferred: string) {
  const snapshot = useSyncExternalStore(store?.subscribe ?? subscribeToNothing, store?.snapshot ?? empty);
  const id = store?.idFor(paper, preferred) ?? preferred;
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ store, paper, preferred, attempt }), [store, paper, preferred, attempt]);
  type Outcome = 'ready' | 'slow' | 'denied' | 'failed';
  const [outcome, setOutcome] = useState<{ request: typeof request; status: Outcome } | null>(null);
  // On the Mac a signed-in reader always has a store. Without one nothing will
  // ever answer, so the check has failed rather than being still under way.
  const status = !store && isDesktop() ? 'failed' : outcome?.request === request ? outcome.status : 'checking';
  useEffect(() => {
    if (!request.store) return undefined;
    let active = true;
    const setStatus = (status: Outcome) => setOutcome({ request, status });
    const timer = setTimeout(() => setStatus('slow'), DEFAULT_READ_TIMEOUT_MS);
    void request.store.readPaper(request.paper, request.preferred).then(() => {
      if (active) setStatus('ready');
    }, (error: unknown) => {
      if (active) setStatus(error && typeof error === 'object' && 'code' in error && error.code === 'permission-denied'
        ? 'denied' : 'failed');
    }).finally(() => clearTimeout(timer));
    const retry = () => setAttempt(value => value + 1);
    window.addEventListener('online', retry);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('online', retry);
    };
  }, [request]);
  const record = store?.knownPaper(paper, preferred);
  const savedId = record?.organizer?.savedId ?? id;
  const readLaterId = record?.organizer?.readLaterId ?? id;
  return {
    id, record, savedId, readLaterId, saved: snapshot?.notes.get(savedId)?.saved, readLater: snapshot?.notes.get(readLaterId)?.readLater,
    status, retry: () => setAttempt(value => value + 1),
  };
}
