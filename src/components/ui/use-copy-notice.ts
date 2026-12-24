import { useLayoutEffect, useRef } from 'react';
import { toast } from 'sonner';
import { actionStart, afterOverlaysSince, confirmCopy, toastError, type ActionStart } from './toast.ts';

/** A clipboard write may finish after the reader has closed or changed the source. */
export function useCopyNotice(source: unknown) {
  const latest = useRef<ActionStart | null>(null);
  const notice = useRef<{ id: string | number; copied: boolean } | null>(null);

  function clearError() {
    if (!notice.current || notice.current.copied) return;
    toast.dismiss(notice.current.id);
    notice.current = null;
  }

  useLayoutEffect(() => () => {
    latest.current = null;
    clearError();
    notice.current = null;
  }, [source]);

  return async (write: () => Promise<void>, failure: string, confirmation?: string) => {
    const startedAt = actionStart();
    latest.current = startedAt;
    clearError();
    function report(copied: boolean) {
      afterOverlaysSince(startedAt, () => {
        if (latest.current !== startedAt) return;
        if (!copied && notice.current) toast.dismiss(notice.current.id);
        const id = copied ? confirmCopy(confirmation) : toastError(failure);
        notice.current = { id, copied };
      });
    }
    try {
      await write();
    } catch {
      report(false);
      return;
    }
    report(true);
  };
}
