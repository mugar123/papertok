import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { EditorLiveStatus, EditorScope } from '../../models/latex-editor.ts';
import { latexEditor } from '../../services/latex-editor.ts';

/** What the toolbar and the Overleaf dialog say about live collaboration, and how to start or stop it. */
export type OverleafLive = {
  state: 'unknown' | 'off' | 'connecting' | 'live' | 'sending' | 'error';
  label: string;
  error: string | null;
  documents: number;
  busy: boolean;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
};

export function liveState(status: EditorLiveStatus | null): Pick<OverleafLive, 'state' | 'label'> {
  if (!status) return { state: 'unknown', label: 'Checking live editing…' };
  if (status.connected) {
    const documents = status.documents === 1 ? '1 file' : `${status.documents} files`;
    return status.pending
      ? { state: 'sending', label: `Live · sending edits · ${documents}` }
      : { state: 'live', label: `Live · ${documents}` };
  }
  if (status.error) return { state: 'error', label: 'Live editing stopped' };
  if (status.pending) return { state: 'connecting', label: 'Connecting live…' };
  return { state: 'off', label: 'Not live' };
}

/**
 * Live collaboration with the linked Overleaf project. It only starts when the reader connects:
 * from then on their saved edits go to Overleaf as they are made, and collaborators' edits arrive
 * as project changes (`editor-project-changed`). Manual Sync stays for a project that is not live.
 */
export function useOverleafLive(scope: EditorScope, linked: boolean, onJoined: () => void): OverleafLive {
  const { uid, paperKey } = scope;
  const joined = useRef(onJoined);
  useLayoutEffect(() => { joined.current = onJoined; });
  const [status, setStatus] = useState<EditorLiveStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (!linked) return undefined;
    let current = true;
    let unlisten: (() => void) | null = null;
    latexEditor.overleafLiveStatus({ uid, paperKey }).then(next => { if (current) setStatus(next); }, (cause: unknown) => {
      if (current) setFailure(cause instanceof Error ? cause.message : 'Live editing status is not available.');
    });
    latexEditor.onCollaborationChanged({ uid, paperKey }, next => { if (current) setStatus(next); }).then(
      stop => { if (current) unlisten = stop; else stop(); },
      () => undefined,
    );
    return () => { current = false; unlisten?.(); };
  }, [uid, paperKey, linked]);

  const run = useCallback(async (action: 'connect' | 'disconnect') => {
    setBusy(true);
    setFailure(null);
    try {
      const next = action === 'connect'
        ? await latexEditor.overleafLiveConnect({ uid, paperKey })
        : await latexEditor.overleafLiveDisconnect({ uid, paperKey });
      setStatus(next);
      if (action === 'connect' && next.connected) joined.current();
    } catch (cause) {
      setFailure(cause instanceof Error && cause.message ? cause.message : 'Overleaf did not answer.');
    } finally {
      setBusy(false);
    }
  }, [uid, paperKey]);

  const { state, label } = liveState(status);
  return {
    state,
    label,
    error: failure ?? status?.error ?? null,
    documents: status?.documents ?? 0,
    busy,
    connect: () => run('connect'),
    disconnect: () => run('disconnect'),
  };
}
