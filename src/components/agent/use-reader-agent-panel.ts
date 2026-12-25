import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { isDesktop, primaryModifier } from '../../services/desktop.ts';
import { prepareReaderSlide } from '../pdf/reader-panel-motion.ts';
import { panelsFit } from '../pdf/reader-panel-width.ts';

/** Whether focus can land on `element` in the view on screen: nothing hidden, inert or covered by another view. */
export const reachable = (element: HTMLElement | null | undefined): element is HTMLElement => {
  if (!element || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(element);
  return style.visibility === 'visible' && style.display !== 'none' && style.getPropertyValue('interactivity') !== 'inert';
};

export function useReaderAgentPanel({ panelId, topbar, initiallyOpen = false, shortcut, notesOpen, onNotesChange }: {
  panelId: string;
  topbar: HTMLElement | null;
  initiallyOpen?: boolean;
  shortcut: boolean;
  notesOpen: boolean;
  onNotesChange: (open: boolean) => void;
}) {
  const stage = useRef<HTMLDivElement | null>(null);
  // Back to a paper left by a link in its chat: the panel is there as the paper reopens, with no travel.
  const [agent, setAgent] = useState({ open: initiallyOpen, instant: initiallyOpen, arrive: false });
  // Opening one panel can close the other in the same commit. Measure just once,
  // before either column changes, and use the panel the reader requested.
  const pending = useRef<{ panel: 'agent' | 'notes'; move: ReturnType<typeof prepareReaderSlide>; open: boolean; instant: boolean } | null>(null);
  const travelling = useRef<{ panel: 'agent' | 'notes'; stop: () => void } | null>(null);
  const prepare = (panel: 'agent' | 'notes', open: boolean, instant: boolean, passage?: Range | null) => {
    if (!stage.current || !isDesktop()) return;
    pending.current ??= { panel, move: prepareReaderSlide(stage.current, panel, passage), open, instant };
  };
  const moveAgent = (next: typeof agent, passage?: Range | null) => {
    if (next.open !== agent.open) prepare('agent', next.open, next.instant, passage);
    setAgent(next);
  };
  const stopSlide = useCallback(() => {
    travelling.current?.stop();
    travelling.current = null;
  }, []);
  const settleAgentColumn = () => {
    if (travelling.current?.panel === 'agent') stopSlide();
  };
  useLayoutEffect(() => {
    const next = pending.current;
    if (!next) return;
    pending.current = null;
    stopSlide();
    const stop = next.move(next.open, next.instant);
    if (stop) travelling.current = { panel: next.panel, stop };
  }, [agent.open, notesOpen, stopSlide]);
  useEffect(() => stopSlide, [stopSlide]);
  const fitsBothPanels = () => {
    const width = (selector: string) => stage.current?.querySelector(selector)?.getBoundingClientRect().width ?? 0;
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const available = stage.current?.getBoundingClientRect().width || window.innerWidth;
    const autoNotes = !stage.current?.style.getPropertyValue('--notes-user-w');
    return panelsFit(available, width('.ag-panel'), width('.vn-side'), rem, autoNotes);
  };
  const changeNotesOpen = (open: boolean) => {
    if (open !== notesOpen) prepare('notes', open, false);
    // The notes and the agent share the window only while the text keeps its measure.
    if (open && agent.open && !fitsBothPanels()) moveAgent({ open: false, instant: true, arrive: false });
    onNotesChange(open);
  };
  const restoreAgentFocus = useRef(false);
  const agentTrigger = useRef<HTMLElement | null>(null);
  const triggerSelector = `button[aria-controls="${panelId}"]`;
  // A narrow Editor is inert until closing the chat has revealed it again.
  useLayoutEffect(() => {
    if (agent.open || !restoreAgentFocus.current) return;
    restoreAgentFocus.current = false;
    const trigger = [
      agentTrigger.current,
      ...(stage.current?.querySelectorAll<HTMLElement>(triggerSelector) ?? []),
      topbar?.querySelector<HTMLElement>(triggerSelector),
    ].find(candidate => candidate?.isConnected && reachable(candidate));
    agentTrigger.current = null;
    (trigger ?? topbar?.querySelector<HTMLElement>('button'))?.focus({ preventScroll: true });
  }, [agent.open, topbar, triggerSelector]);
  const toggleAgent = (how: 'pointer' | 'keyboard' | 'shortcut', passage?: Range | null) => {
    const open = !agent.open;
    const active = document.activeElement;
    if (open) agentTrigger.current = null;
    if (active instanceof HTMLElement && active.matches(triggerSelector) && (stage.current?.contains(active) || topbar?.contains(active))) {
      agentTrigger.current = active;
    }
    const replace = open && notesOpen && !fitsBothPanels();
    const instant = how !== 'pointer';
    if (replace) {
      // The incoming panel takes the old one's edge. Don't also start the
      // independent slide from outside the window.
      prepare('agent', true, instant, passage);
      onNotesChange(false);
    }
    restoreAgentFocus.current = !open;
    moveAgent({ open, instant: replace || instant, arrive: open && !instant }, passage);
  };
  const showAgent = (withPointer: boolean, passage?: Range | null) => {
    const focusInput = () => {
      const field = stage.current?.querySelector<HTMLElement>(`#${panelId}-input`);
      if (!reachable(field)) return false;
      field.focus({ preventScroll: true });
      return true;
    };
    // Hand off before the focused passage button unmounts. Otherwise the
    // viewer can reclaim focus on the next frame and take Escape with it.
    if (agent.open && focusInput()) return;
    if (!agent.open) toggleAgent(withPointer ? 'pointer' : 'keyboard', passage);
    requestAnimationFrame(focusInput);
  };
  // The focused panel stays open when a resize leaves too little room for both.
  const keepPanelRoom = useEffectEvent(() => {
    if (!agent.open || !notesOpen || fitsBothPanels()) return;
    if (stage.current?.querySelector('.ag-panel')?.contains(document.activeElement)) {
      changeNotesOpen(false);
    } else moveAgent({ open: false, instant: true, arrive: false });
  });
  useLayoutEffect(() => {
    const root = stage.current;
    if (!root || !agent.open || !notesOpen) return;
    const observer = new ResizeObserver(() => keepPanelRoom());
    for (const panel of root.querySelectorAll('.ag-panel, .vn-side')) observer.observe(panel);
    observer.observe(root);
    return () => observer.disconnect();
  }, [agent.open, notesOpen]);
  const agentArrives = agent.arrive;
  useEffect(() => {
    if (!agentArrives) return undefined;
    const settled = window.setTimeout(() => setAgent(current => ({ ...current, arrive: false })), 800);
    return () => window.clearTimeout(settled);
  }, [agentArrives]);
  const agentInstant = agent.instant;
  useEffect(() => {
    if (!agentInstant) return undefined;
    // Two frames: the state without its transition has to be painted before the transition comes back.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setAgent(current => ({ ...current, instant: false })));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [agentInstant]);
  // ⌘J opens and closes the agent on the spot, wherever the focus is in the viewer. Not in a viewer
  // closing or parked under a page opened from it: the key is that page's then.
  const onAgentShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.key.toLowerCase() !== 'j' || !primaryModifier(event) || event.altKey || event.shiftKey || event.repeat) return;
    if (event.target instanceof Element && event.target.closest('[aria-modal="true"]')?.contains(stage.current) === false) return;
    event.preventDefault();
    toggleAgent('shortcut');
  });
  useEffect(() => {
    if (!shortcut) return undefined;
    const listen = (event: KeyboardEvent) => onAgentShortcut(event);
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, [shortcut]);
  return { stage, agent, toggleAgent, showAgent, settleAgentColumn, changeNotesOpen };
}
