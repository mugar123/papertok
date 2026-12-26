import { useCallback, useEffect, useMemo, useState, type PropsWithChildren, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { LockKey } from '@phosphor-icons/react/dist/csr/LockKey';
import { useAuth } from '../../context/auth-context.tsx';
import { DesktopDeveloperContext, type DesktopDeveloper } from '../../context/desktop-developer-context.ts';
import { openDesktopLink } from '../../services/desktop-links.ts';
import { invoke, isDesktop, listen } from '../../services/desktop.ts';
import {
  readAppInfo, readUpdaterState, runPreviewUpdate, verifyDeveloper, type UpdateStep, type VerifiedDeveloper,
} from '../../services/developer-releases-service.ts';
import type { DesktopAppInfo, DesktopUpdaterState } from '../../types/desktop.d.ts';
import Petri from '../onboarding/petri.tsx';
import { Button } from '../ui/button.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { Toaster } from '../ui/sonner.tsx';
import { actionStart, afterOverlaysSince } from '../ui/toast.ts';
import { accessOutcomeOf, previewGateView, type AccessOutcome } from './developer-releases-helpers.ts';
import { previewUpdatePrompt } from './preview-update-prompt.ts';
import './preview-access-gate.css';

const PUBLIC_DOWNLOAD = `${(import.meta.env.VITE_PAPER_API_BASE_URL || 'https://api.papertok.app').replace(/\/+$/, '')}/desktop/stable/latest`;

/** The Worker's answer about one account, for one asking. */
type Check = { uid: string; attempt: number; outcome: AccessOutcome; developer: VerifiedDeveloper | null };

/**
 * Keeps PaperTok Preview for invited maintainers and beta testers. The web and
 * the public app pass straight through. In Preview a signed-out visitor reaches
 * the welcome, and a signed-in account sees nothing of the app until the Worker
 * confirms access: a refusal, an outage or a build that cannot say which channel
 * it is all stay closed, each with its way out.
 *
 * The answer belongs to the account it was asked about and is dropped the moment another
 * one, or nobody, is signed in. It is never stored. This decides what the window shows;
 * the Worker checks the account again on every request.
 */
export default function PreviewAccessGate({ children }: PropsWithChildren) {
  return isDesktop() ? <DesktopGate>{children}</DesktopGate> : children;
}

function DesktopGate({ children }: PropsWithChildren) {
  const { user, loading: authLoading } = useAuth();
  const uid = user?.uid ?? null;
  // Undefined until the app answers, null when it could not.
  const [appInfo, setAppInfo] = useState<DesktopAppInfo | null | undefined>(undefined);
  const [check, setCheck] = useState<Check | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (appInfo !== undefined) return undefined;
    let live = true;
    readAppInfo().then(info => { if (live) setAppInfo(info); }, (error: unknown) => {
      console.error('The desktop app could not be identified', error);
      if (live) setAppInfo(null);
    });
    return () => { live = false; };
  }, [appInfo]);

  // Dropped while rendering, so no frame shows Preview under an answer about someone else.
  if (check && check.uid !== uid) setCheck(null);
  const answer = check?.uid === uid && check?.attempt === attempt ? check : null;

  const channel = appInfo && appInfo.channel;
  useEffect(() => {
    if (channel !== 'preview' || !uid) return undefined;
    const asking = new AbortController();
    const settle = (outcome: AccessOutcome, developer: VerifiedDeveloper | null) => {
      if (!asking.signal.aborted) setCheck({ uid, attempt, outcome, developer });
    };
    verifyDeveloper(uid, asking.signal).then(
      developer => settle('authorized', developer),
      (error: unknown) => settle(accessOutcomeOf(error), null),
    );
    return () => asking.abort();
  }, [channel, uid, attempt]);

  const verifyAccess = useCallback(() => setAttempt(count => count + 1), []);
  const developer = answer?.developer ?? null;
  const { updaterState, updatePreview } = usePreviewUpdater(developer !== null, appInfo?.packaged === true);
  // Only a packaged build can replace itself.
  usePreviewUpdatePrompt(developer !== null && appInfo?.packaged === true, updaterState, updatePreview);
  useStableUpdater(channel === 'stable', appInfo?.packaged === true);
  const context = useMemo<DesktopDeveloper | null>(
    () => (appInfo && developer ? { appInfo, developer, updaterState, updatePreview, verifyAccess } : null),
    [appInfo, developer, updaterState, updatePreview, verifyAccess],
  );

  const view = previewGateView({ channel, uid, authLoading, outcome: answer?.outcome ?? null });
  switch (view) {
    case 'open':
      return <DesktopDeveloperContext.Provider value={context}>{children}</DesktopDeveloperContext.Provider>;
    case 'checking':
      return (
        <GateScreen>
          <div className="preview-gate-wait" role="status">
            <Petri pose="flask" className="petri-loader" />
            <p>{uid && channel === 'preview' ? 'Checking your access to PaperTok Preview…' : 'Opening PaperTok…'}</p>
          </div>
        </GateScreen>
      );
    case 'unidentified':
      return (
        <Closed title="PaperTok could not tell which version this is" retry={() => setAppInfo(undefined)}>
          {'It stays closed because it may be Preview. Try again, or reinstall the app if this continues.'}
        </Closed>
      );
    case 'denied':
      return (
        <Closed denied title="PaperTok Preview is invite-only">
          {user?.email
            ? `You are signed in as ${user.email}, which does not have access to PaperTok Preview. The public app is open to everyone.`
            : 'This account does not have access to PaperTok Preview. The public app is open to everyone.'}
        </Closed>
      );
    case 'signed-out':
      return (
        <Closed title="Your session could not be confirmed" retry={verifyAccess}>
          {'Try again, or sign out and sign in with an invited account.'}
        </Closed>
      );
    case 'unreachable':
      return (
        <Closed title="Your access could not be checked" retry={verifyAccess}>
          {'PaperTok Preview opens once the server confirms your access. Check your connection and try again.'}
        </Closed>
      );
  }
}

/** The updater's state for a confirmed developer, who gets one check on arrival so the sidebar can say an update is waiting. */
function usePreviewUpdater(confirmed: boolean, packaged: boolean) {
  const [updaterState, setUpdaterState] = useState<DesktopUpdaterState | null>(null);
  const updatePreview = useCallback(async (step: UpdateStep) => {
    const state = await runPreviewUpdate(step);
    if (state) setUpdaterState(state);
  }, []);

  useEffect(() => {
    if (!confirmed) return undefined;
    let live = true;
    // The app reports every change as an event; the first read must not undo one that came before it.
    let heard = false;
    let stop: (() => void) | undefined;
    const receive = (payload: unknown) => {
      const state = readUpdaterState(payload);
      if (!live || !state) return;
      heard = true;
      setUpdaterState(state);
    };
    const start = async () => {
      const unlisten = await listen<unknown>('desktop-updater-state', ({ payload }) => receive(payload));
      if (!live) {
        unlisten();
        return;
      }
      stop = unlisten;
      const current = readUpdaterState(await invoke<unknown>('desktop_updater_status'));
      if (!live) return;
      if (current && !heard) setUpdaterState(current);
      // An update already found, under way or downloaded needs no second look.
      if (packaged && (!current || ['idle', 'not-available', 'error'].includes(current.status))) await updatePreview('check');
    };
    start().catch((error: unknown) => console.warn('Preview could not look for updates', error));
    return () => {
      live = false;
      stop?.();
    };
  }, [confirmed, packaged, updatePreview]);

  return { updaterState, updatePreview };
}

/** Downloads Preview updates in the background and says when one is ready or failed (preview-update-prompt.ts). */
function usePreviewUpdatePrompt(
  enabled: boolean,
  state: DesktopUpdaterState | null,
  updatePreview: (step: UpdateStep) => Promise<void>,
) {
  const [prompt] = useState(() => {
    const created = previewUpdatePrompt({ update: updatePreview, ...previewUpdateToasts(() => created.reshow()) });
    return created;
  });
  useEffect(() => { prompt.receive(enabled, state); }, [prompt, enabled, state]);
}

/** `reshow` asks for the toast again once the dialogs that put it away have closed. */
function previewUpdateToasts(reshow: () => void): Pick<Parameters<typeof previewUpdatePrompt>[0], 'show' | 'dismiss'> {
  // One promise for every call, so toasts are shown and dismissed in the order asked.
  let sonner: Promise<typeof import('sonner')> | undefined;
  let count = 0;
  const currentId = () => `papertok-preview-update-${count}`;
  const withToast = (apply: (toast: typeof import('sonner').toast) => void) => {
    sonner ??= import('sonner');
    sonner.then(({ toast }) => { apply(toast); }).catch((error: unknown) => console.warn('The Preview update notice failed', error));
  };
  return {
    show: ({ tone, message, duration, action }) => withToast(toast => {
      toast.dismiss(currentId());
      // A leaving toast owns its ID until its exit ends and would take with it a retry that fails at once.
      count += 1;
      const id = currentId();
      const options = {
        id,
        duration,
        closeButton: true,
        action: { label: action.label, onClick: action.run },
        // Opening a dialog puts away every toast that stays (toast.ts), and this one is the only way
        // a beta tester has to install. Sonner marks `delete` on a toast dismissed by code; one closed
        // by its button or a swipe, or with no dialog open, was closed on purpose.
        onDismiss: (dismissed: { delete?: boolean }) => {
          const now = actionStart();
          if (dismissed.delete && id === currentId() && now.overlay > 0) afterOverlaysSince({ ...now, overlay: 0 }, reshow);
        },
      };
      if (tone === 'failed') toast.error(message, options);
      else toast(message, options);
    }),
    dismiss: () => withToast(toast => { toast.dismiss(currentId()); }),
  };
}

/** Checks for public Stable updates on startup and offers Download / Restart actions via toast. */
function useStableUpdater(isStable: boolean, packaged: boolean) {
  useEffect(() => {
    if (!isStable || !packaged) return undefined;
    let live = true;
    let stop: (() => void) | undefined;
    let notifiedAvailable: string | undefined;
    let notifiedDownloaded: string | undefined;

    const handleState = async (payload: unknown) => {
      const state = readUpdaterState(payload);
      if (!live || !state || state.channel !== 'stable') return;
      const { toast } = await import('sonner');
      if (!live) return;
      if (state.status === 'available' && state.availableVersion && notifiedAvailable !== state.availableVersion) {
        notifiedAvailable = state.availableVersion;
        toast(`PaperTok ${state.availableVersion} is available`, {
          id: 'papertok-stable-update',
          duration: 15_000,
          action: {
            label: 'Download',
            onClick: () => { void invoke('desktop_updater_download', {}).catch(console.warn); },
          },
        });
      } else if (state.status === 'downloaded' && state.availableVersion && notifiedDownloaded !== state.availableVersion) {
        notifiedDownloaded = state.availableVersion;
        toast(`PaperTok ${state.availableVersion} is ready to install`, {
          id: 'papertok-stable-update',
          duration: Infinity,
          action: {
            label: 'Restart to update',
            onClick: () => { void invoke('desktop_updater_install', {}).catch(console.warn); },
          },
        });
      }
    };

    const start = async () => {
      const unlisten = await listen<unknown>('desktop-updater-state', ({ payload }) => { void handleState(payload); });
      if (!live) {
        unlisten();
        return;
      }
      stop = unlisten;
      const current = readUpdaterState(await invoke<unknown>('desktop_updater_status'));
      if (!live) return;
      if (current) await handleState(current);
      if (!current || ['idle', 'not-available', 'error'].includes(current.status)) {
        const checked = await invoke<unknown>('desktop_updater_check', {});
        if (live) await handleState(checked);
      }
    };
    start().catch((error: unknown) => console.warn('Stable update check failed', error));
    return () => {
      live = false;
      stop?.();
    };
  }, [isStable, packaged]);
}

function GateScreen({ children }: { children: ReactNode }) {
  return (
    <>
      {/* The window has no title bar of its own to move it by (app.tsx). */}
      <div className="mac-titlebar" data-window-drag="" aria-hidden="true" />
      <main className="preview-gate">{children}</main>
      {/* The app brings its own once the gate opens. Here too, for a link that fails to open, and so
          its stylesheet is already in: React holds a commit back until a new one has loaded. */}
      <Toaster />
    </>
  );
}

function Closed({ title, children, denied = false, retry }: { title: string; children: string; denied?: boolean; retry?: () => void }) {
  const { user, signOut, error } = useAuth();
  const navigate = useNavigate();
  const [leaving, setLeaving] = useState(false);
  const [left, setLeft] = useState(false);

  const leave = async (switching: boolean) => {
    setLeaving(true);
    // The welcome opens its sign-in dialog when it finds this state (app.tsx), once the session is gone.
    if (switching) await navigate('/onboarding', { replace: true, state: { authRequired: true, returnTo: '/feed' } });
    await signOut();
    setLeaving(false);
    setLeft(true);
  };

  return (
    <GateScreen>
      <EmptyState
        as="h1"
        role="alert"
        icon={denied}
        art={denied ? <LockKey size={22} /> : <Petri pose="upset" />}
        title={title}
        actions={(
          <>
            {denied && <Button onClick={() => openDesktopLink(PUBLIC_DOWNLOAD)}>Download PaperTok</Button>}
            {retry && <Button onClick={retry}>Try again</Button>}
            {user && denied && (
              <Button variant="outline" disabled={leaving} focusableWhenDisabled onClick={() => { void leave(true); }}>Switch account</Button>
            )}
            {user && (
              <Button variant={denied ? 'ghost' : 'outline'} disabled={leaving} focusableWhenDisabled onClick={() => { void leave(false); }}>Sign out</Button>
            )}
          </>
        )}
      >
        {children}
      </EmptyState>
      {left && error && <p className="preview-gate-error" role="alert">You could not be signed out. Try again.</p>}
    </GateScreen>
  );
}
