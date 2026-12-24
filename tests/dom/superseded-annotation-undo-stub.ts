import type { useReaderAnnotationUndo as useAnnotationUndo } from '../../src/hooks/use-reader-annotation-undo.ts';

// The hook tests establish this terminal state; the viewer must release its live-build suppression.
const superseded: ReturnType<typeof useAnnotationUndo> = {
  changeId: 'superseded-change',
  canUndo: false,
  canonicalRestored: true,
  restorationRevision: undefined,
  busy: false,
  status: 'failed',
  reason: null,
  error: 'A newer Reader version replaced this change. The older undo was stopped.',
  annotationId: undefined,
  annotation: undefined,
  registerSnapshot() {},
  observePublication() {},
  undo: () => Promise.resolve(false),
};

export const useReaderAnnotationUndo: typeof useAnnotationUndo = () => superseded;
