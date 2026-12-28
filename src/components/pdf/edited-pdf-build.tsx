import { useCallback, type RefObject } from 'react';

import { Button } from '../ui/button.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import ViewerLoading from './viewer-loading.tsx';

/**
 * My version's PDF while it is prepared, and when it could not be: `error` says why. Focus on Cancel
 * or Try again goes to `panel` when the control leaves with its state; without focus on them nothing
 * takes it.
 */
export function EditedPdfBuild({ error, panel, onCancel, onRetry }: {
  error: string | null; panel: RefObject<HTMLElement | null>; onCancel: () => void; onRetry: () => void;
}) {
  // A ref's cleanup runs before React removes its element, while it still has the focus.
  const handOn = useCallback((control: HTMLButtonElement) => () => {
    if (control === document.activeElement) panel.current?.focus({ preventScroll: true });
  }, [panel]);
  if (error === null) {
    return <ViewerLoading key="preparing" label="Preparing your version’s PDF…" action={<Button ref={handOn} variant="outline" size="sm" onClick={onCancel}>Cancel</Button>} />;
  }
  return (
    <EmptyState key="failed" className="pdf-build-failed" title="Your version’s PDF could not be prepared" role="alert"
      actions={<Button ref={handOn} variant="outline" onClick={onRetry}>Try again</Button>}>
      {error} You can still read its text.
    </EmptyState>
  );
}
