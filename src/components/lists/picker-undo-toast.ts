import { toast, type ExternalToast } from 'sonner';
import { toastError, toastForAccount, type ActionStart } from '../ui/toast.ts';

let sequence = 0;
const noticePrefix = (paperId: string) => `save-to-list:${encodeURIComponent(paperId)}:`;

function paperNotices(paperId: string, notices = toast.getToasts()) {
  const prefix = noticePrefix(paperId);
  return notices.filter(shown => typeof shown.id === 'string' && shown.id.startsWith(prefix));
}

export function hasSaveAction(paperId: string) {
  return paperNotices(paperId).some(notice => 'action' in notice && Boolean(notice.action));
}

/** Add to list dismisses the notice before the picker can commit a newer save. */
export function isLatestSaveNotice(paperId: string, id: string | number | undefined, { destinationsOnly = false } = {}) {
  const latest = paperNotices(paperId, toast.getHistory()).findLast(notice => {
    if (!destinationsOnly || !('className' in notice)) return true;
    if (notice.className === 'pt-note-choice') return false;
    if (notice.className !== 'pt-list-choice') return true;
    // A conflict dismisses a loading notice. A refused write leaves an error in history.
    return notice.type === 'success'
      || (notice.type === 'loading' && toast.getToasts().some(active => active.id === notice.id));
  });
  return id !== undefined && latest?.id === id;
}

/** Sonner keeps exiting taps in getToasts(). Reusing their ID would hide the error with them. */
export function beginSaveNotice(paperId: string) {
  for (const notice of paperNotices(paperId)) {
    if (!('className' in notice && notice.className === 'pt-list-choice')) toast.dismiss(notice.id);
  }
  return `${noticePrefix(paperId)}${++sequence}`;
}

/** Retire Undo as soon as the reader chooses a list, even if its write must wait. */
function retireSaveActions(paperId: string) {
  const earlier = paperNotices(paperId);
  earlier.forEach((notice, index) => {
    if (index < earlier.length - 2 || !('title' in notice) || !['pt-save-notice', 'pt-list-choice', 'pt-note-choice'].includes(notice.className ?? '')) {
      toast.dismiss(notice.id);
    } else if (notice.action) {
      const show = notice.type === 'success' ? toast.success : toast;
      show(notice.title, { id: notice.id, action: undefined });
    }
  });
}

/**
 * Each press enters Sonner separately. Keep the two previous confirmations
 * behind it, without actions that could undo a later decision. An old button
 * can still be clicked until Sonner renders the change on its next frame.
 */
export function savePressNotice(paperId: string, action: { label: string; onClick: () => void }, source: 'bookmark' | 'list' = 'bookmark') {
  retireSaveActions(paperId);
  const id = `${noticePrefix(paperId)}${++sequence}`;
  let active = true;
  const retire = () => { active = false; };
  return {
    id,
    className: source === 'list' ? 'pt-list-choice' : 'pt-save-notice',
    action: {
      label: action.label,
      onClick: (event: Pick<Event, 'preventDefault'>) => {
        const latest = paperNotices(paperId).at(-1);
        if (!active || latest?.id !== id || !('action' in latest && latest.action)) {
          // Sonner would otherwise dismiss the confirmation on this stale click.
          event.preventDefault();
          return;
        }
        retire();
        action.onClick();
      },
    },
    onAutoClose: retire,
    onDismiss: retire,
  } satisfies ExternalToast;
}

/** A queued choice keeps its original place while later presses take the front. */
export function pendingSaveNotice(paperId: string, startedAt: ActionStart, title: string) {
  let undo: (() => void) | undefined;
  const notice = savePressNotice(paperId, { label: 'Undo', onClick: () => undo?.() }, 'list');
  toastForAccount(startedAt, title, { ...notice, action: undefined, type: 'loading' });
  const visible = () => paperNotices(paperId).some(shown => shown.id === notice.id);
  return {
    dismiss: () => toast.dismiss(notice.id),
    fail: (message: string) => toastError(message, { startedAt, id: visible() ? notice.id : undefined }),
    confirm(message: string, options: { description?: string; undo?: () => void; unchanged?: boolean; duration?: number; metadataOnly?: boolean } = {}) {
      if (!visible()) return;
      if (paperNotices(paperId).at(-1)?.id === notice.id) undo = options.undo;
      toastForAccount(startedAt, message, {
        ...notice, className: options.metadataOnly ? 'pt-note-choice' : notice.className,
        type: options.unchanged ? undefined : 'success', description: options.description,
        duration: options.duration, action: undo ? notice.action : undefined,
      });
    },
  };
}

export function destinationNotice(added: string[], removed: string[]) {
  const names = (items: string[]) => items.length <= 2 ? items.join(' and ') : `${items[0]} and ${items.length - 1} more`;
  const removal = removed.length ? `Removed from ${names(removed)}` : undefined;
  if (!added.length) return { title: removal ?? 'Changes saved' };
  return { title: `Saved to ${names(added)}`, description: removal };
}
