import { useCallback, useSyncExternalStore } from 'react';
import { AGENT_PANEL_WIDTH_MAX, AGENT_PANEL_WIDTH_MIN } from '../../utils/agent-settings.ts';
import { NOTES_WIDTH_MAX, NOTES_WIDTH_MIN } from '../../utils/reader-preferences.ts';

type Panel = 'agent' | 'notes';

// At 720px the reader can already fit a 320px inspector beside the paper.
// Keep that much paper even when the reader explicitly widens both panels.
const PAPER_MIN = 720 - AGENT_PANEL_WIDTH_MIN;

export function panelsFit(stage: number, agent: number, notes: number, rem: number, autoNotes = false) {
  // The reading measure determines whether two inspectors are available,
  // regardless of which one is currently open. A drag cannot change it.
  const measure = stage - AGENT_PANEL_WIDTH_MIN - NOTES_WIDTH_MIN;
  // Only the automatic width can yield room on reopening (viewer-notes.css).
  const needed = agent + (autoNotes ? NOTES_WIDTH_MIN : notes);
  return measure >= 44 * rem + 64 && stage - needed >= PAPER_MIN;
}

export function panelWidthLimit(kind: Panel, viewport: number, available = Infinity) {
  const room = Math.floor(available - PAPER_MIN);
  return kind === 'agent'
    ? Math.max(AGENT_PANEL_WIDTH_MIN, Math.min(AGENT_PANEL_WIDTH_MAX, Math.floor(viewport * 0.45), room))
    : Math.max(NOTES_WIDTH_MIN, Math.min(NOTES_WIDTH_MAX, Math.round(viewport * 0.4), room));
}

// Click and Enter cycle through automatic, widest and narrowest. When chat
// already limits the automatic width to the maximum, skip that repeated step.
export function nextNotesWidth(stored: number | null, widest: number, automaticWidth?: number) {
  if ((stored ?? automaticWidth ?? 0) >= widest) return NOTES_WIDTH_MIN;
  return stored === null ? widest : null;
}

// A viewport resize can change the allowed range without changing the panel
// itself. The other inspector and the sidebar can change it independently.
export function usePanelWidthLimit(panel: HTMLElement | null, kind: Panel) {
  const stage = panel?.closest<HTMLElement>('.pdf-stage');
  const other = kind === 'agent' ? '.vn-side' : '.ag-panel';
  const listen = useCallback((changed: () => void) => {
    const observer = new ResizeObserver(changed);
    if (stage) {
      observer.observe(stage, { box: 'border-box' });
      const sibling = stage.querySelector(other);
      if (sibling) observer.observe(sibling, { box: 'border-box' });
    }
    window.addEventListener('resize', changed);
    return () => {
      window.removeEventListener('resize', changed);
      observer.disconnect();
    };
  }, [stage, other]);
  return useSyncExternalStore(listen, () => {
    const available = stage?.matches('[data-agent-open][data-notes-open]') ? stage.getBoundingClientRect().width
      - (stage.querySelector(other)?.getBoundingClientRect().width ?? 0) : Infinity;
    return panelWidthLimit(kind, window.innerWidth, available);
  });
}
