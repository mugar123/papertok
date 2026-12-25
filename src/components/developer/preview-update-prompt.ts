import type { UpdateStep } from '../../services/developer-releases-service.ts';
import type { DesktopUpdaterState } from '../../types/desktop.d.ts';

interface UpdateToast {
  tone: 'ready' | 'failed';
  message: string;
  duration: number;
  action: { label: string; run: () => void };
}

type Notice = Pick<UpdateToast, 'tone' | 'message'> & { label: string; step: UpdateStep };

const sameState = (a: DesktopUpdaterState | null, b: DesktopUpdaterState | null) => (
  a?.channel === b?.channel && a?.status === b?.status && a?.availableVersion === b?.availableVersion && a?.error === b?.error
);

/**
 * Downloads each Preview update once, without asking, and says when it is ready
 * to install or did not work. Being disabled ends the session: the next account
 * downloads with its own token and never sees a failure of the one before.
 */
export function previewUpdatePrompt({ update, show, dismiss }: {
  update: (step: UpdateStep) => Promise<void>;
  show: (toast: UpdateToast) => void;
  dismiss: () => void;
}) {
  let enabled = false;
  let state: DesktopUpdaterState | null = null;
  let session = 0;
  /** The version whose automatic download was already asked for. */
  let attempted: string | undefined;
  /** Whether a step was run from here, so a failed startup check stays silent. */
  let asked = false;
  /** A step the app never answered, and the state it was asked in. */
  let stalled: { step: UpdateStep; at: DesktopUpdaterState | null } | null = null;
  let shown: string | null = null;
  /** The state while nobody has access. A failure in it is not the next account's, which starts with its own check. */
  let left: DesktopUpdaterState | null = null;

  function run(step: UpdateStep) {
    asked = true;
    stalled = null;
    const startedIn = session;
    const at = state;
    update(step).catch((error: unknown) => {
      console.warn(`Preview update step '${step}' failed`, error);
      if (startedIn !== session) return;
      stalled = { step, at };
      render();
    });
  }

  function notice(): Notice | null {
    if (!enabled) return null;
    if (stalled && stalled.at === state) {
      return { tone: 'failed', message: 'PaperTok could not start the update. Try again.', label: 'Retry', step: stalled.step };
    }
    if (state?.channel !== 'preview') return null;
    if (state.status === 'downloaded' && state.availableVersion) {
      return { tone: 'ready', message: `PaperTok Preview ${state.availableVersion} is ready to install`, label: 'Restart to update', step: 'install' };
    }
    if (state.status === 'error' && state !== left && (state.availableVersion || asked)) {
      // The app needs a new download after a failed install too.
      return { tone: 'failed', message: state.error ?? 'The update did not work. Try again.', label: 'Retry', step: 'download' };
    }
    return null;
  }

  function render() {
    const next = notice();
    const key = next && `${next.tone}:${next.step}:${next.message}`;
    if (key === shown) return;
    shown = key;
    if (!next) {
      dismiss();
      return;
    }
    const { tone, message, label, step } = next;
    show({
      tone,
      message,
      duration: Infinity,
      action: {
        label,
        run: () => {
          // Sonner removes a toast whose action is pressed, so the same failure has to be shown again.
          shown = null;
          run(step);
        },
      },
    });
  }

  return {
    /** For a toast that something else put away while its update still waits. */
    reshow() {
      shown = null;
      render();
    },
    receive(nowEnabled: boolean, next: DesktopUpdaterState | null) {
      // Each final state arrives twice, as an event and as the call's answer. Keeping the first
      // object lets a step asked in it still match `stalled.at` after the second.
      if (!sameState(state, next)) state = next;
      if (!nowEnabled) {
        if (enabled) session += 1;
        // Also a failure that lands after access ended, from a download that was still running.
        left = state;
        attempted = undefined;
        asked = false;
        stalled = null;
      }
      enabled = nowEnabled;
      if (enabled && state) {
        const { channel, status, availableVersion } = state;
        if (status === 'not-available' || status === 'downloaded') asked = false;
        if (channel === 'preview' && status === 'available' && availableVersion && availableVersion !== attempted) {
          attempted = availableVersion;
          run('download');
        }
      }
      render();
    },
  };
}
