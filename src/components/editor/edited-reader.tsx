import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { FilePdf } from '@phosphor-icons/react/dist/csr/FilePdf';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { XCircle } from '@phosphor-icons/react/dist/csr/XCircle';
import { toast } from 'sonner';
import { Button } from '../ui/button.tsx';
import { actionStart, sameAccount, toastForAccount } from '../ui/toast.ts';
import { Working } from '../ui/working.tsx';
import type { EditorPublicationCode } from '../../models/latex-editor.ts';
import type { EditorLiveBuildState } from '../../services/editor-live-build.ts';
import { refusalWords } from '../../services/reader-refusals.ts';
import type { EditedVersion } from './use-edited-version.ts';
import type { HighlightsNotice } from './use-placement-notice.ts';
import { useNoticeRoom } from './reader-notice-room.ts';
import { builtBeforeHighlights } from './reader-placement.ts';
import './edited-reader.css';

/** What brings the Reader up to the source: its latest changes, or a newer build already made. */
type Reason = 'stale' | 'newer';

/** An update the reader asked for, for one paper and the build shown when it was asked. */
interface Request {
  key: string;
  reason: Reason;
  status: 'pending' | 'failed';
  error?: string;
}

const MESSAGES: Record<Reason, string> = {
  stale: 'New source edits.',
  newer: 'A newer version is ready.',
};
const ACTIONS: Record<Reason, { idle: string; pending: string }> = {
  stale: { idle: 'Update Reader', pending: 'Updating Reader…' },
  newer: { idle: 'Show the newest', pending: 'Showing the newest…' },
};

const refusal = (cause: unknown) => (cause instanceof Error && cause.message ? cause.message : 'The Reader could not be updated.');

const PDF_NOTICE_STAYS_MS = 6000;

/**
 * Keep decisions and recovery controls inside the Reader so its keys and focus reach them.
 * Offer an update when the source has changed or a newer build is ready, unless the document
 * is loading, a build or agent edit is under way or an automatic build failed. Sonner announces
 * a version without Reader text once per build (`pdfOnlySaid`).
 *
 * The update is the reader's press: it says whether a pointer made it, waits while the update
 * runs, and a refusal stays with Try again until the reader tries again or dismisses it. The
 * button keeps its place through all three, so focus stays on it. An update belongs to one paper
 * and the build shown when it was asked. Another paper, leaving My version, a parked Reader or
 * leaving the Reader aborts it through its signal; a new build does not, since the update that
 * asked for it may still be finishing, but nothing it answers for the older build is shown, and a
 * press for the new build takes its place.
 *
 * A version the agent offered for the Reader is asked here, first of the notices, while the chat
 * does not show its card (agent-session.ts, `offerPresentation`), also before the paper has a My
 * version. The session owns the offer; the notice only shows it and passes the reader's answer on.
 */
export default function EditedReader({ version, parked = false, loading = false, onShowNewest, onShown, liveBuild = null, annotationWarning = null, onOpenEditor, onUpdateReader, editing = false, updateKey = '', returnFocus, offer, readerError, pdfOnlySaid = false, onPdfOnlySaid }: {
  version: EditedVersion | null;
  /**
   * The notice of this version shown as its PDF has been said and has left. This component is
   * gone while Original is read, so whoever shows it remembers (`onPdfOnlySaid`, as it leaves).
   */
  pdfOnlySaid?: boolean;
  onPdfOnlySaid?: () => void;
  parked?: boolean;
  loading?: boolean;
  /** Shows the newest build when there is no `onUpdateReader`. */
  onShowNewest: (withPointer: boolean) => void;
  onShown?: (buildId: string) => void;
  liveBuild?: EditorLiveBuildState | null;
  /** What the highlights in the source ask of the reader (use-placement-notice.ts). */
  annotationWarning?: HighlightsNotice | null;
  onOpenEditor?: (withPointer: boolean) => void;
  /**
   * Brings the Reader up to the paper's latest source, for a stale source or a newer build. Rejects
   * with a sentence for the reader when it cannot; `signal` aborts once the update no longer applies.
   */
  onUpdateReader?: (withPointer: boolean, signal: AbortSignal) => Promise<void>;
  /** The agent is editing this paper's source: more changes are coming, so nothing is offered. */
  editing?: boolean;
  /** The account and paper shown. An update asked for one never answers for another. */
  updateKey?: string;
  /** Where focus goes when a notice leaves with its control focused. */
  returnFocus?: () => HTMLElement | null;
  readerError?: {
    message: string;
    retrying: boolean;
    onRetry(withPointer: boolean): void;
    onDismiss(): void;
  };
  /**
   * The agent's offered version, asked here: `agent` is its name as the app shows it, `label` what
   * the button says while it is added, and `canCancel` whether Cancel, which takes the place of
   * Keep in chat (Discard for a version its answer does not show, `inChat`, and Dismiss for one
   * in My version already) meanwhile, can still
   * stop it (`onCancel`). `failure` says why a failed one failed, and
   * `restored` that it was asked again from its chat, so its failure was said when it happened.
   * `onAdd` takes whether a pointer pressed it, also for Try again; `onShowChat` opens the chat
   * that asked it, where its card says why it failed.
   */
  offer?: {
    agent: string;
    kind: 'translation' | 'explanation' | 'rewrite';
    status: 'asking' | 'adding' | 'failed';
    inChat: boolean;
    label?: string;
    canCancel?: boolean;
    failure?: EditorPublicationCode;
    restored?: boolean;
    onAdd(withPointer: boolean): void;
    onKeep(): void;
    onCancel?(): void;
    onShowChat(): void;
  };
}) {
  const shown = useEffectEvent(() => { if (version) onShown?.(version.buildId); });
  // A version is on screen with its document, or as its PDF when it has no Reader text.
  useEffect(() => { if (!parked && (version?.doc || version?.pdfOnly)) shown(); }, [parked, version?.buildId, version?.doc, version?.pdfOnly]);

  const key = `${updateKey}\n${version?.buildId ?? ''}`;
  const [request, setRequest] = useState<Request | null>(null);
  const asking = useRef<{ control: AbortController; key: string } | null>(null);
  const showsVersion = version !== null;
  // Another paper, leaving My version, a parked Reader or leaving the Reader ends an update.
  useEffect(() => () => {
    asking.current?.control.abort();
    asking.current = null;
    setRequest(null);
  }, [updateKey, showsVersion, parked]);
  const current = request?.key === key ? request : null;
  const pdfOnly = Boolean(version?.pdfOnly && version.recovery !== 'pending');
  const saidPdf = useRef<string | null>(null);
  const pdfNoticeLeft = useEffectEvent((build: string) => {
    if (build !== key || parked || !pdfOnly) return;
    saidPdf.current = build;
    onPdfOnlySaid?.();
  });
  useEffect(() => {
    if (!pdfOnly || parked || pdfOnlySaid || saidPdf.current === key) return;
    const owner = actionStart();
    let active = true;
    const finish = () => {
      if (!active || !sameAccount(owner)) return;
      active = false;
      pdfNoticeLeft(key);
    };
    const id = toastForAccount(owner, 'My version is shown as a PDF.', {
      description: 'Reader text is unavailable.',
      icon: <FilePdf size={16} aria-hidden="true" />,
      duration: PDF_NOTICE_STAYS_MS,
      onAutoClose: finish,
      onDismiss: item => { if (!item.delete) finish(); },
    });
    return () => {
      // Changing papers or parking the Reader can interrupt the notice before it was read.
      if (!active || id === undefined) return;
      active = false;
      toast.dismiss(id);
    };
  }, [key, parked, pdfOnly, pdfOnlySaid]);
  // A build the app made by itself says, while it is on screen, how many highlights it left out.
  // Said once nothing waits for a place any more (the warning has the count while something does):
  // by then the highlights are placed, and it is this version that was built without them.
  const leftOut = liveBuild?.leftOut && liveBuild.leftOut.buildId === version?.buildId ? builtBeforeHighlights(liveBuild.leftOut.highlights) : null;

  const update = async (reason: Reason, withPointer: boolean) => {
    // One update at a time for the build shown; one still running for an older build gives way.
    if (!onUpdateReader || asking.current?.key === key) return;
    asking.current?.control.abort();
    const control = new AbortController();
    asking.current = { control, key };
    setRequest({ key, reason, status: 'pending' });
    try {
      await onUpdateReader(withPointer, control.signal);
      if (asking.current?.control !== control) return;
      asking.current = null;
      setRequest(null);
    } catch (cause) {
      if (asking.current?.control !== control || control.signal.aborted) return;
      asking.current = null;
      setRequest({ key, reason, status: 'failed', error: refusal(cause) });
    }
  };
  const ask = (reason: Reason, withPointer: boolean) => {
    if (onUpdateReader) void update(reason, withPointer);
    else if (reason === 'newer') onShowNewest(withPointer);
  };

  const failed = liveBuild?.status === 'failed';
  const updating = loading || liveBuild?.status === 'building' || liveBuild?.status === 'waiting';
  // Changes still being made offer nothing yet, and neither does a build the app could not finish.
  const offered: Reason | null = updating || editing || !version ? null
    : version.newer ? 'newer'
      : version.stale && !failed ? 'stale' : null;
  // The reader's own update stays until it ends, whatever else is happening meanwhile.
  const reason = current?.reason ?? offered;
  const pending = current?.status === 'pending';
  const refused = current?.status === 'failed' ? current.error : undefined;

  // A notice that goes with the focus on one of its controls hands the focus on. A removed element
  // fires no blur, so where the focus was is kept from focus events and checked after each change.
  const notices = useRef<HTMLDivElement | null>(null);
  const primary = useRef<HTMLButtonElement | null>(null);
  const focusedInside = useRef(false);
  const handOn = useEffectEvent(() => { returnFocus?.()?.focus({ preventScroll: true }); });
  useLayoutEffect(() => {
    if (!focusedInside.current || notices.current?.contains(document.activeElement)) return;
    focusedInside.current = false;
    if (!document.activeElement || document.activeElement === document.body) handOn();
  });
  useLayoutEffect(() => () => {
    if (notices.current?.contains(document.activeElement)) handOn();
  }, []);

  // At the top of the paper, the text begins below the notices rather than under them.
  const [status, setStatus] = useState<HTMLElement | null>(null);
  useNoticeRoom(status);
  // Dismiss is described by its notice's sentence.
  const refusalId = useId();
  const offerTextId = useId();
  const readerErrorId = useId();
  const highlightsId = useId();

  if (!version && !updating && !annotationWarning && !offer && !readerError) return null;
  const adding = offer?.status === 'adding';
  const unadded = offer?.status === 'failed';
  // A version published but not shown, or published before, is in My version all the same; only
  // one not shown can be tried again, which shows it.
  const inMyVersion = unadded && (offer.failure === 'not_shown' || offer.failure === 'already_added');
  const retry = offer?.failure === 'not_shown';
  const notAdded = unadded && offer.failure ? refusalWords(offer.failure, offer.inChat)?.reason : undefined;
  return (
    <aside className="le-reader-status" ref={setStatus} hidden={parked} data-display-error={Boolean(readerError || retry) || undefined} aria-label="Editor updates">
      {/* Keep the format available to assistive technology after the toast leaves. */}
      {(version?.doc || version?.pdfOnly) && (
        <span className="visually-hidden">
          {pdfOnly
            ? 'You are reading your edited version as a PDF. Reader text is unavailable. The published original is unchanged.'
            : 'You are reading your edited version. The published original is unchanged.'}
        </span>
      )}
      {updating && !failed && <p className="visually-hidden" role="status">Preparing your latest changes…</p>}
      <div
        className="le-reader-notices"
        ref={notices}
        onFocus={() => { focusedInside.current = true; }}
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) focusedInside.current = false; }}
      >
        {offer && (
          <div className="le-reader-notice" key="offer" data-display-error={retry || undefined} data-tone={unadded ? 'refused' : undefined} aria-busy={adding || undefined}>
            <div className="le-notice-body">
              <BookOpenText className="le-notice-glyph" size={16} aria-hidden="true" />
              {unadded
                // A failure asked again from its chat was said when it happened.
                ? (
                    <p className="le-notice-text" role={offer.restored ? undefined : 'alert'} key="alert" id={offerTextId}>
                      {inMyVersion ? `${offer.agent}’s ${offer.kind} is in My version, but the Reader has not shown it.`
                        // Why, in the words its card uses; the chat has the rest.
                        : `${offer.agent}’s ${offer.kind} could not be added.${notAdded ? ` ${notAdded}` : ''}`}
                    </p>
                  )
                : retry && adding
                  // Keep the failure sentence in place while retrying, with a distinct key so a repeated failure remounts and announces.
                  ? <p className="le-notice-text" key="retrying" id={offerTextId}>{`${offer.agent}’s ${offer.kind} is in My version, but the Reader has not shown it.`}</p>
                // Not a live region: the session says once that it was asked, and where (agent-session.ts).
                : <p className="le-notice-text" key="status" id={offerTextId}>{`${offer.agent}’s ${offer.kind} is ready.`}</p>}
            </div>
            <div className="le-notice-actions">
              {/* One button through asking, adding and failing, so focus stays on it. */}
              <Button
                variant="outline"
                size="sm"
                className="le-notice-action"
                disabled={adding}
                focusableWhenDisabled
                aria-busy={adding || undefined}
                onClick={(event) => { if (unadded && !retry) offer.onShowChat(); else offer.onAdd(event.detail > 0); }}
              >
                {adding ? <Working>{offer.label ?? 'Adding…'}</Working> : retry ? 'Try again' : unadded ? 'Show in chat' : 'Add to Reader'}
              </Button>
              {/* Keep in chat, Discard or Dismiss, and Cancel while it is added: one button, so focus stays on it.
                  Its sentence tells it from the Dismiss of a refused update beside it. */}
              <Button
                variant="ghost"
                size="sm"
                className="le-notice-action"
                disabled={adding && !offer.canCancel}
                focusableWhenDisabled
                aria-describedby={offerTextId}
                onClick={() => { if (adding) offer.onCancel?.(); else offer.onKeep(); }}
              >
                {retry ? 'Dismiss' : adding ? 'Cancel' : offer.inChat ? 'Keep in chat' : inMyVersion ? 'Dismiss' : 'Discard'}
              </Button>
            </div>
          </div>
        )}
        {readerError && (
          <div className="le-reader-notice" key="reader-error" data-display-error="" data-tone="refused" aria-busy={readerError.retrying || undefined}>
            <div className="le-notice-body">
              <XCircle className="le-notice-glyph" size={16} weight="fill" aria-hidden="true" />
              <p className="le-notice-text" id={readerErrorId} key={readerError.retrying ? 'retrying' : 'alert'} role={readerError.retrying ? undefined : 'alert'}>{readerError.message}</p>
            </div>
            <div className="le-notice-actions">
              <Button variant="outline" size="sm" className="le-notice-action"
                disabled={readerError.retrying} focusableWhenDisabled aria-busy={readerError.retrying || undefined}
                onClick={event => readerError.onRetry(event.detail > 0)}>
                {readerError.retrying ? <Working>Trying again…</Working> : 'Try again'}
              </Button>
              <Button variant="ghost" size="sm" className="le-notice-action"
                disabled={readerError.retrying} focusableWhenDisabled aria-describedby={readerErrorId}
                onClick={readerError.onDismiss}>Dismiss</Button>
            </div>
          </div>
        )}
        {reason && (
          <div className="le-reader-notice" key={reason} data-tone={refused ? 'refused' : undefined} aria-busy={pending || undefined}>
            <div className="le-notice-body">
              {refused ? <XCircle className="le-notice-glyph" size={16} weight="fill" aria-hidden="true" />
                : pending ? <CircleNotch className="le-notice-glyph le-notice-spin" size={16} aria-hidden="true" />
                  : <ArrowsClockwise className="le-notice-glyph" size={16} aria-hidden="true" />}
              {refused
                ? <p className="le-notice-text" role="alert" key="alert" id={refusalId}>{refused}</p>
                : <p className="le-notice-text" role="status" key="status">{MESSAGES[reason]}</p>}
            </div>
            {(onUpdateReader || reason === 'newer') && (
              <div className="le-notice-actions">
                <Button
                  ref={primary}
                  variant="outline"
                  size="sm"
                  className="le-notice-action"
                  disabled={pending}
                  focusableWhenDisabled
                  aria-busy={pending || undefined}
                  onClick={event => ask(reason, event.detail > 0)}
                >
                  {pending ? <Working>{ACTIONS[reason].pending}</Working> : refused ? 'Try again' : ACTIONS[reason].idle}
                </Button>
                {refused && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="le-notice-dismiss"
                    aria-label="Dismiss"
                    aria-describedby={refusalId}
                    title="Dismiss"
                    onClick={() => {
                      // The notice may stay, offering the update again: focus goes to its button.
                      primary.current?.focus();
                      setRequest(null);
                    }}
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
        {version?.recovery && (
          <p className="visually-hidden" role="status" key="recovery">
            {status && version.recovery === 'recovered' && 'My version is now shown as Reader text.'}
          </p>
        )}
        {/* One notice for one fact: the warning below has the count and the way to place them. */}
        {leftOut && !annotationWarning && (
          <div className="le-reader-notice" key="left-out">
            <div className="le-notice-body">
              <Highlighter className="le-notice-glyph" size={16} aria-hidden="true" />
              <p className="le-notice-text" role="status">{leftOut}</p>
            </div>
          </div>
        )}
        {annotationWarning && (
          <div className="le-reader-notice" key="annotations" data-detailed={annotationWarning.detail ? '' : undefined}
            data-tone={annotationWarning.onRetry ? 'refused' : undefined} aria-busy={annotationWarning.retrying || undefined}>
            <div className="le-notice-body">
              <Highlighter className="le-notice-glyph" size={16} aria-hidden="true" />
              {/* A retry changes the key, so the same failure is announced again when it returns. */}
              <div className="le-notice-copy" id={highlightsId} key={annotationWarning.retrying ? 'retrying' : 'said'}
                role={annotationWarning.retrying ? undefined : annotationWarning.onRetry ? 'alert' : 'status'}>
                <p className="le-notice-text">{annotationWarning.title}</p>
                {annotationWarning.detail && <p className="le-notice-detail">{annotationWarning.detail}</p>}
              </div>
            </div>
            {(annotationWarning.onRetry || onOpenEditor) && (
              <div className="le-notice-actions">
                {annotationWarning.onRetry && (
                  <Button variant="outline" size="sm" className="le-notice-action" aria-describedby={highlightsId}
                    disabled={annotationWarning.retrying} focusableWhenDisabled aria-busy={annotationWarning.retrying || undefined}
                    onClick={annotationWarning.onRetry}>
                    {annotationWarning.retrying ? <Working>Trying again…</Working> : 'Try again'}
                  </Button>
                )}
                {onOpenEditor && (
                  <Button variant={annotationWarning.onRetry ? 'ghost' : 'outline'} size="sm" className="le-notice-action" onClick={event => onOpenEditor(event.detail > 0)}>
                    {annotationWarning.onRetry ? 'Open Editor' : 'Review highlights'}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
