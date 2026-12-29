import { createElement, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { copyText } from '../../utils/clipboard.ts';
import { getPublicListUrl } from '../../utils/public-navigation.ts';
import { shareOrCopyLink } from '../../utils/share-link.ts';
import { Input } from '../ui/input.tsx';
import { actionStart, afterOverlaysSince, confirmCopy, sameAccount, toastError, toastForAccount, type ActionStart } from '../ui/toast.ts';

type ShareAction =
  | { title?: string; shareId: string | null | undefined }
  | { title?: string; publish: () => Promise<string | undefined> }
  | { unpublish: () => Promise<void> };

/** A public list and its owner's Share button use the same clipboard fallback. */
export function useListSharing(listId: string | null | undefined, fromDrawer = false) {
  const { trackEvent } = useAnalyticsConsent();
  const [busy, setBusy] = useState(false);
  const latest = useRef<ActionStart | null>(null);
  const notice = useRef<{ id: string | number; keep: boolean } | null>(null);

  function clearEphemeralNotice() {
    if (!notice.current || notice.current.keep) return;
    toast.dismiss(notice.current.id);
    notice.current = null;
  }

  useLayoutEffect(() => () => {
    latest.current = null;
    clearEphemeralNotice();
    notice.current = null;
    setBusy(false);
  }, [listId]);

  async function run(action: ShareAction) {
    if (!listId || busy) return;
    clearEphemeralNotice();
    const startedAt = actionStart({ leaving: Number(fromDrawer) });
    latest.current = startedAt;
    const current = () => latest.current === startedAt && sameAccount(startedAt);
    setBusy(true);
    const loading = 'shareId' in action ? undefined : toast.loading('Updating public link…');
    if (loading !== undefined) notice.current = { id: loading, keep: false };
    let url: string | null = null;
    try {
      if ('unpublish' in action) {
        await action.unpublish();
        if (current()) {
          const id = toastForAccount(startedAt, 'The list is private again', { type: 'success' });
          if (id !== undefined) notice.current = { id, keep: true };
        }
        return;
      }

      const shareId = 'publish' in action ? await action.publish() : action.shareId;
      if (!current()) return;
      url = getPublicListUrl(shareId);
      if (!url) throw new Error('A public link could not be created.');
      const outcome = await shareOrCopyLink({
        url,
        title: action.title,
        // A native sheet may refuse after its list or account has changed.
        copy: value => current() ? copyText(value) : undefined,
      });
      if (!current() || outcome === 'aborted') return;
      const method = outcome === 'shared' ? 'native' : 'clipboard';
      void trackEvent('share', { method, content_type: 'list', surface: 'lists' });
      const id = outcome === 'shared'
        ? toastForAccount(startedAt, 'Public link shared', { type: 'success' })
        : confirmCopy('Public link copied');
      if (id !== undefined) notice.current = { id, keep: true };
    } catch (error) {
      console.error(url ? 'Could not copy the public link' : 'Could not change the public link', error);
      afterOverlaysSince(startedAt, () => {
        if (!current()) return;
        const id = url
          ? toastError('Could not copy the public link. Select it below.', {
              description: createElement(Input, {
                'aria-label': 'Public link',
                value: url,
                readOnly: true,
                onFocus: event => event.currentTarget.select(),
                // Sonner would treat dragging across the URL as a swipe to dismiss.
                onPointerDown: event => event.stopPropagation(),
              }),
            })
          : toastError('The public link could not be changed', { description: 'Try again.' });
        notice.current = { id, keep: false };
      });
    } finally {
      if (loading !== undefined) toast.dismiss(loading);
      if (latest.current === startedAt) setBusy(false);
    }
  }

  return { busy, run };
}
