import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { toastError } from '../ui/toast.ts';
import type { Paper } from '../../models/paper.ts';
import type { PaperMenuAction } from '../feed/paper-menu.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { useConnectionReturn } from '../../hooks/use-connection-return.ts';
import { usePageRestored } from '../../hooks/use-page-restored.ts';
import { connectZotero, sendToZotero, zoteroCitation, zoteroStatus, type ZoteroStatus } from '../../services/zotero-service.ts';
import { getUiErrorMessage } from '../../utils/error-messages.ts';
import { zoteroAnswer } from '../../utils/profile-session-caches.ts';
import { auth } from '../../services/firebase.ts';
import { ZoteroMark } from './zotero-mark.tsx';

const sentDate = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

/** The action, plus what a button needs to draw it: a send under way, and whether it was sent before. */
export type ZoteroAction = Omit<PaperMenuAction, 'onSelect'> & { onSelect: () => void; busy: boolean; sent: boolean };

/**
 * "Send to Zotero" for a signed-in reader: an entry of a card's options, or the
 * reader's button. The paper's Zotero status is asked for only once `wanted`
 * (a card's menu open, or the button shown), so a feed of cards does not ask
 * once per card. Whether the account is connected is the account's answer
 * (`zoteroAnswer`), which every answer here records, so a menu opens on it;
 * until there is one the entry names Zotero without saying either way.
 * If the check fails, the reader can still try to send the paper.
 */
export function useZoteroAction(paper: Paper, uid: string | null | undefined, wanted: boolean): ZoteroAction | null {
  const { trackEvent } = useAnalyticsConsent();
  const [status, setStatus] = useState<ZoteroStatus | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const userId = uid || '';
  const session = auth.currentUser?.uid === userId ? auth.currentUser : null;
  const [scope, setScope] = useState({ paperId: paper.id, session });
  if (scope.paperId !== paper.id || scope.session !== session) {
    setScope({ paperId: paper.id, session });
    setBusy(false);
    setStatus(null);
    setCheckFailed(false);
  }
  // The flag alone: every card subscribes, and a new answer object with the
  // same flag must not redraw them all.
  const accountConnected = useSyncExternalStore(zoteroAnswer.subscribe, () => (scope.session ? zoteroAnswer.get(userId)?.connected : undefined));
  const connected = status?.connected ?? accountConnected;

  const active = useRef<{ scope: typeof scope; asked: boolean; working: boolean; busyUntil: number; toastId?: string | number } | null>(null);
  useLayoutEffect(() => {
    const action: NonNullable<typeof active.current> = { scope, asked: false, working: false, busyUntil: 0 };
    active.current = action;
    return () => {
      active.current = null;
      if (action.toastId !== undefined) toast.dismiss(action.toastId);
    };
  }, [scope]);

  const trip = useConnectionReturn(userId, 'Zotero', () => zoteroStatus(paper.id), next => {
    zoteroAnswer.startChange(userId)({ ...next, sentAt: null });
    setStatus(next);
    return next.connected;
  }, paper.id);

  useEffect(() => {
    const action = active.current;
    if (!wanted || !scope.session || !scope.paperId || !action || action.asked) return;
    action.asked = true;
    const recordAccount = zoteroAnswer.startChange(userId);
    zoteroStatus(scope.paperId).then(next => {
      if (active.current !== action || auth.currentUser !== scope.session) return;
      recordAccount({ ...next, sentAt: null });
      setStatus(last => last ?? next);
    }, () => {
      if (active.current === action) setCheckFailed(true);
    });
  }, [scope, userId, wanted]);

  usePageRestored(() => {
    if (active.current) active.current.working = false;
    setBusy(false);
  });

  if (!session || !paper.id) return null;

  // Menu and toast callbacks can outlive the paper or account that supplied them.
  function currentAction() {
    return auth.currentUser === session && active.current?.scope === scope ? active.current : null;
  }

  async function connect() {
    const action = currentAction();
    if (!action || action.working) return;
    if (trip.openInBrowser()) return;
    action.working = true;
    setBusy(true);
    try {
      await connectZotero(userId, zoteroCitation(paper));
    } catch (error) {
      if (currentAction() !== action) return;
      action.working = false;
      setBusy(false);
      toastError(getUiErrorMessage(error, 'ZOTERO_FAILED'));
    }
  }

  function busyMessage(until: number) {
    const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    return `Zotero is busy right now. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
  }

  /** A retry is offered once: a send that fails again only says why. */
  async function send(retry = false) {
    const action = currentAction();
    if (!action || action.working) return;
    if (trip.waiting) { trip.check(); return; }
    if (Date.now() < action.busyUntil) { toastError(busyMessage(action.busyUntil)); return; }
    if (connected === false) { await connect(); return; }
    action.working = true;
    setBusy(true);
    const sending = toast.loading('Sending to Zotero…');
    action.toastId = sending;
    const recordSettings = zoteroAnswer.startChange(userId);
    try {
      const { sentAt, highlights } = await sendToZotero(zoteroCitation(paper));
      if (currentAction() !== action) return;
      setStatus({ connected: true, username: status?.username ?? null, sentAt });
      void trackEvent('zotero_send', { result: 'sent' });
      toast.success(highlights ? `Sent to Zotero with ${highlights} ${highlights === 1 ? 'highlight' : 'highlights'}.` : 'Sent to Zotero.', { id: sending });
    } catch (error) {
      if (currentAction() !== action) return;
      toast.dismiss(sending);
      void trackEvent('zotero_send', { result: 'failed' });
      const code = (error as { code?: string }).code;
      if (code === 'ZOTERO_NOT_CONNECTED') {
        const disconnected = { connected: false, username: null, sentAt: null };
        setStatus(disconnected);
        // Settings must not keep showing a connection Zotero has just refused.
        recordSettings(disconnected);
        toastError(getUiErrorMessage(code), { action: { label: 'Reconnect Zotero', onClick: () => { void connect(); } } });
      } else if (code === 'ZOTERO_RATE_LIMITED') {
        action.busyUntil = Date.now() + ((error as { retryAfter?: number | null }).retryAfter ?? 60) * 1000;
        toastError(busyMessage(action.busyUntil));
      } else {
        toastError(getUiErrorMessage(error, 'ZOTERO_FAILED'), retry ? {} : { action: { label: 'Try again', onClick: () => { void send(true); } } });
      }
    } finally {
      if (currentAction() === action) {
        action.working = false;
        action.toastId = undefined;
        setBusy(false);
      }
    }
  }

  // Neither connected nor not, and no failed check to fall back on: a press
  // could only send or connect, which the neutral name does not promise.
  const checking = !trip.waiting && connected === undefined && !status?.sentAt && !checkFailed;
  const [label, hint] = trip.waiting
    ? ['Check Zotero connection', 'Choose Connect under Zotero in your browser, then return here to send this paper']
    : connected === false
    ? ['Connect Zotero', 'Connect your Zotero library to send this paper']
    : status?.sentAt
      ? ['Send to Zotero again', `Last sent ${sentDate.format(new Date(status.sentAt))}`]
      : connected === true
        ? ['Send to Zotero', 'Adds it to your library, with your highlights']
        : checkFailed
          ? ['Send to Zotero', 'Could not check your Zotero connection']
          : ['Zotero', 'Checking your Zotero connection…'];
  return {
    id: 'zotero', label, hint, Icon: ZoteroMark, disabled: checking,
    onSelect: () => { if (!checking) void send(); }, busy, sent: Boolean(status?.sentAt),
  };
}
