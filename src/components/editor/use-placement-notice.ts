import { useState } from 'react';
import type { EditorReaderAnnotationSync } from '../../hooks/use-editor-reader-annotations.ts';
import type { EditorReaderAnnotations, ReaderAnnotationsAvailability } from '../../models/latex-editor.ts';
import type { HighlightReadProblem } from '../../services/user-highlight-service.ts';
import { placementNotice, placementRetryRuns, placementSummary, type PlacementNotice } from './reader-placement.ts';

/** The highlights notice as the Reader shows it. `onRetry`: only for highlights that could not be loaded. */
export interface HighlightsNotice {
  title: string;
  detail?: string;
  retrying?: boolean;
  onRetry?: () => void;
}

/**
 * The Reader's notice on the highlights in this paper's source (`placementNotice`). While its Try
 * again runs the notice keeps its words, so it neither leaves nor drops the focus until the
 * highlights settle or fail again. `scope`: the account and paper; a retry never outlives them.
 */
export function usePlacementNotice({ scope, annotations: { sync, error, retry }, availability, problem, relevant, reconnect }: {
  scope: string;
  annotations: Pick<EditorReaderAnnotationSync, 'sync' | 'error' | 'retry'>;
  availability: ReaderAnnotationsAvailability;
  problem: HighlightReadProblem | null;
  /** Whether the source on screen is the one that holds these highlights. */
  relevant: boolean;
  /** Asks the account for the highlights again. */
  reconnect: () => void;
}): HighlightsNotice | null {
  const [attempt, setAttempt] = useState<{ scope: string; sync: EditorReaderAnnotations | null | undefined; notice: PlacementNotice } | null>(null);
  const failed = error !== null;
  const retrying = attempt !== null && relevant && attempt.scope === scope
    && placementRetryRuns(placementSummary(sync, failed, availability), sync, attempt.sync);
  if (attempt && !retrying) setAttempt(null);
  const notice = retrying ? attempt.notice : relevant ? placementNotice(sync, failed, availability, problem) : null;
  if (!notice) return null;
  return {
    title: notice.title,
    detail: notice.detail,
    ...(notice.retry && {
      retrying,
      onRetry: () => {
        setAttempt({ scope, sync, notice });
        if (availability === 'unavailable') reconnect();
        if (failed) retry();
      },
    }),
  };
}
