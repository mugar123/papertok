import type { useReaderAnnotationUndo as useAnnotationUndo } from '../../src/hooks/use-reader-annotation-undo.ts';

type Given = Parameters<typeof useAnnotationUndo>[0];

/**
 * What the viewer last gave the hook. The hook tests establish when restored notes are confirmed;
 * a viewer test runs the viewer's own `rebuild`, the step that follows, on its own.
 */
export const given: { current: Given | null } = { current: null };

const idle: ReturnType<typeof useAnnotationUndo> = {
  changeId: '',
  canUndo: false,
  canonicalRestored: false,
  restorationRevision: undefined,
  busy: false,
  status: 'idle',
  reason: null,
  error: null,
  annotationId: undefined,
  annotation: undefined,
  registerSnapshot() {},
  observePublication() {},
  undo: () => Promise.resolve(false),
};

export const useReaderAnnotationUndo: typeof useAnnotationUndo = props => {
  given.current = props;
  return idle;
};
