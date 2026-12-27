import { useEffect, useId, useRef, useState } from 'react';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import type { EditorHistory } from '../../models/latex-editor.ts';
import { thisComputer } from '../../services/desktop.ts';
import { dayKey, dayLabel } from '../../utils/day-label.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import { Working } from '../ui/working.tsx';
import { actionStart, toastError, toastForAccount } from '../ui/toast.ts';
import { compareWithCurrent } from './history-compare.ts';

type ProjectVersion = EditorHistory['versions'][number];

const CLOCK = new Intl.DateTimeFormat('en', { timeStyle: 'short' });
const FULL = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
const MEGABYTES = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });

function when(createdAt: string) {
  const at = new Date(createdAt);
  if (Number.isNaN(at.valueOf())) return { full: createdAt, clock: createdAt, day: '', iso: undefined, at: null };
  return { full: FULL.format(at), clock: CLOCK.format(at), day: dayKey(at), iso: at.toISOString(), at };
}

/** The version's reason as the Mac app gives it, as a sentence start. */
const reasonText = (version: ProjectVersion) => (version.initial ? 'First version' : version.reason ? version.reason[0].toUpperCase() + version.reason.slice(1) : 'Saved version');

function sizeText(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${MEGABYTES.format(bytes / (1024 * 1024))} MB`;
}

function failure(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

/** Versions newest first, in runs that share a calendar day, so a day's date is said once. */
function byDay(versions: ProjectVersion[], readAt: number) {
  const days: { key: string; label: string; versions: ProjectVersion[] }[] = [];
  for (const version of versions) {
    const at = when(version.createdAt);
    const last = days.at(-1);
    if (last && last.key === at.day) last.versions.push(version);
    else days.push({ key: at.day, label: dayLabel(at.at, readAt), versions: [version] });
  }
  return days;
}

/**
 * The source project's earlier versions, newest first, and beside them what the chosen one holds:
 * its files, which of them differ from the source as it is now, and Restore. Restoring keeps the
 * project as it is now as a version of its own, so a restore can itself be undone from here. It is
 * refused while the editor has unsaved edits or is editing live with Overleaf: either would mix
 * the restored files with text the history does not hold.
 */
export function HistoryDialog({ open, instant = false, finalFocus, onOpenChange, load, restore, blocked }: {
  open: boolean;
  /** Opened from the keyboard: it comes and goes at once, as About this paper does (about-paper-dialog.tsx). */
  instant?: boolean;
  finalFocus?: boolean | (() => HTMLElement | null);
  /** `byPointer`: the pointer closed it, so its leave plays. */
  onOpenChange: (open: boolean, byPointer: boolean) => void;
  load: () => Promise<EditorHistory>;
  /** Restores a version; resolves once the project holds it. */
  restore: (version: ProjectVersion) => Promise<void>;
  /** Why restoring is not possible now, or null. */
  blocked: string | null;
}) {
  // `readAt` dates Today and Yesterday from when the list was read, not from each render.
  const [history, setHistory] = useState<(EditorHistory & { readAt: number }) | null>(null);
  const versions = history?.versions ?? null;
  // The version on view beside the list; until one is chosen, the newest that can be restored.
  const [chosen, setChosen] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const ids = useId();
  const showRestoreOutcome = useRef(false);
  if (!open && error) setError('');

  useEffect(() => {
    if (!open) return undefined;
    let current = true;
    load().then(
      next => { if (current) { setHistory({ ...next, versions: [...next.versions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), readAt: Date.now() }); setError(''); } },
      (cause: unknown) => { if (current) setError(failure(cause, 'The history could not be read.')); },
    );
    return () => { current = false; showRestoreOutcome.current = false; };
  }, [open, load, attempt]);

  const restoreVersion = async (version: ProjectVersion) => {
    const startedAt = actionStart();
    showRestoreOutcome.current = true;
    // It stays on view once the list is read again, with focus on its Restore.
    setChosen(version.id);
    setBusy(version.id);
    setError('');
    try {
      await restore(version);
      if (showRestoreOutcome.current) {
        toastForAccount(startedAt, `Restored the version of ${when(version.createdAt).full}`, {
          type: 'success',
          description: 'The previous version stays in this list.',
        });
      }
      setAttempt(count => count + 1);
    } catch (cause) {
      if (showRestoreOutcome.current) toastError(failure(cause, 'The version could not be restored.'), { startedAt });
    } finally {
      setBusy(null);
    }
  };

  const unread = versions === null;
  const current = versions?.find(version => version.current);
  const viewed = versions?.find(version => version.id === chosen) ?? versions?.find(version => !version.current) ?? versions?.[0];
  const detailId = `${ids}-detail`;
  return (
    <Dialog open={open} onOpenChange={(next, details) => {
      // A restore under way keeps the dialog: its answer belongs here.
      if (busy) {
        details.cancel();
        return;
      }
      const { event } = details;
      onOpenChange(next, 'detail' in event && typeof event.detail === 'number' && event.detail > 0);
    }}>
      <DialogContent className="le-history" overlayClassName="le-history-scrim" data-instant={instant || undefined} initialFocus={titleRef} finalFocus={finalFocus}>
        <div className="le-history-head">
          <DialogTitle ref={titleRef} tabIndex={-1}>Version history</DialogTitle>
        </div>
        {blocked && <p className="le-banner le-banner--conflict">{blocked}</p>}
        <div className="le-history-body" aria-busy={(unread && !error) || busy !== null}>
          {unread && !error && <p className="le-history-note le-history-wide" role="status"><Working>Reading the history…</Working></p>}
          {unread && error && (
            <div className="le-history-failed le-history-wide">
              <p className="le-error" role="alert">{error}</p>
              <Button variant="outline" size="sm" onClick={() => {
                titleRef.current?.focus({ preventScroll: true });
                setError('');
                setAttempt(count => count + 1);
              }}>Try again</Button>
            </div>
          )}
          {versions?.length === 0 && <p className="le-history-note le-history-wide">No versions yet. Versions are kept on {thisComputer()} as the project is saved.</p>}
          {history && viewed && (
            <>
              <div className="le-history-versions" role="region" aria-label="Versions">
                {byDay(history.versions, history.readAt).map((day, index) => (
                  <section key={`${day.key}-${index}`} className="le-history-day" aria-labelledby={`${ids}-day-${index}`}>
                    <h3 id={`${ids}-day-${index}`} className="le-history-day-label">{day.label}</h3>
                    <ol className="le-history-list">
                      {day.versions.map((version) => {
                        const at = when(version.createdAt);
                        return (
                          <li key={version.id}>
                            <button type="button" className="le-history-row" aria-current={version.id === viewed.id ? 'true' : undefined} aria-controls={detailId} onClick={() => setChosen(version.id)}>
                              <time className="le-history-time" dateTime={at.iso}>{at.clock}</time>
                              <span className="le-history-label">{reasonText(version)}</span>
                              {version.current && <span className="le-history-current">Current</span>}
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                  </section>
                ))}
              </div>
              <VersionDetail
                key={viewed.id}
                id={detailId}
                version={viewed}
                current={current}
                blocked={blocked !== null}
                busy={busy}
                onRestore={() => { void restoreVersion(viewed); }}
              />
            </>
          )}
        </div>
        <div className="le-history-foot">
          {!unread && error && <p className="le-error" role="alert">{error}</p>}
          {history && history.versions.length > 0 && (
            <p className="le-history-retention">This Mac keeps the newest {history.retention.recentLimit} versions, up to {sizeText(history.retention.byteLimit)} in all.</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** What one version holds, and the way back to it. */
function VersionDetail({ id, version, current, blocked, busy, onRestore }: {
  id: string;
  version: ProjectVersion;
  current: ProjectVersion | undefined;
  blocked: boolean;
  /** The version being restored, if one is. */
  busy: string | null;
  onRestore: () => void;
}) {
  const at = when(version.createdAt);
  const reason = reasonText(version);
  const files = version.files.length;
  const compared = compareWithCurrent(version, current);
  const changed = compared ? compared.differs.size + compared.onlyHere.size + compared.addedSince.length : 0;
  const headingId = `${id}-heading`;
  return (
    <section id={id} className="le-history-detail" aria-labelledby={headingId}>
      <h3 id={headingId} className="le-history-when">{at.full}</h3>
      <p className="le-history-reason">
        {reason}{' '}
        <span className="le-history-holds">{files} {files === 1 ? 'file' : 'files'}, {sizeText(version.totalBytes)}</span>
      </p>
      {compared && (
        <p className="le-history-differs" data-same={changed === 0 || undefined}>
          {changed === 0 ? 'The same as the source now.' : `${changed} ${changed === 1 ? 'file differs' : 'files differ'} from the source now.`}
        </p>
      )}
      <div className="le-history-files" role="region" aria-label="Files in this version" tabIndex={0}>
        <ul>
          {version.files.map(file => (
            <li key={file.path}>
              <span className="le-history-path">{file.path}</span>
              {compared?.differs.has(file.path) && <span className="le-history-mark">Differs</span>}
              {compared?.onlyHere.has(file.path) && <span className="le-history-mark">Not in the source now</span>}
              <span className="le-history-size">{sizeText(file.size)}</span>
            </li>
          ))}
          {compared?.addedSince.map(path => (
            <li key={`added ${path}`} data-absent>
              <span className="le-history-path">{path}</span>
              <span className="le-history-mark">Added since</span>
            </li>
          ))}
        </ul>
      </div>
      {!version.current && (
        <div className="le-history-action">
          <p className="le-history-note">
            {compared && compared.addedSince.length > 0
              ? `Restoring removes the ${compared.addedSince.length === 1 ? 'file' : `${compared.addedSince.length} files`} added since. The source as it is now stays in this list.`
              : 'The source as it is now stays in this list.'}
          </p>
          <Button className="le-history-restore" size="sm" disabled={blocked || busy !== null} focusableWhenDisabled aria-busy={busy === version.id || undefined} aria-label={`Restore the version of ${at.full}: ${reason}${busy === version.id ? ', restoring…' : ''}`} onClick={onRestore}>
            <ClockCounterClockwise size={15} aria-hidden="true" />
            <Working>{busy === version.id ? 'Restoring…' : 'Restore'}</Working>
          </Button>
        </div>
      )}
    </section>
  );
}
