import { doubleClickInterval } from '../../utils/double-click.ts';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { Folders } from '@phosphor-icons/react/dist/csr/Folders';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { toast } from 'sonner';
import type { AgentSessionValue, AgentTurnPaper } from '../../context/agent-session-context.ts';
import { AGENT_NAMES } from '../../context/agent-session-context.ts';
import { useLanguage } from '../../context/language-context.tsx';
import { useAgentWritePrefetch } from '../../hooks/use-agent-write-prefetch.ts';
import { useCustomFeeds } from '../../hooks/use-custom-feeds.ts';
import type { AgentId } from '../../models/agent-bridge.ts';
import { AGENT_PROMPT_MAX_CHARS, NO_PROJECT_ID } from '../../models/agent-bridge.ts';
import type { Paper } from '../../models/paper.ts';
import type { ReaderAnnotationsAvailability } from '../../models/latex-editor.ts';
import { MAX_HISTORY, chosenModel, offerPresentation, undoneVersions } from '../../services/agent-session.ts';
import type { AgentLink } from '../../utils/agent-links.ts';
import { openedWriteState } from '../../utils/agent-open-seed.ts';
import { agentPaperKey, paperMarkdown } from '../../utils/agent-paper-markdown.ts';
import { AGENT_PANEL_WIDTH_DEFAULT, AGENT_PANEL_WIDTH_MIN, nextAgentPanelWidth } from '../../utils/agent-settings.ts';
import { usePanelWidthLimit } from '../pdf/reader-panel-width.ts';
import type { AgentWrite } from '../../utils/agent-tools.ts';
import { paperAccents, removedWrites } from '../../utils/agent-tools.ts';
import { areaAccentForPaper } from '../../utils/area-accent.ts';
import { copyText } from '../../utils/clipboard.ts';
import { CustomFeedError, parseCustomFeeds } from '../../utils/custom-feeds.ts';
import type { FullText } from '../../utils/full-text.ts';
import { getPaperKey } from '../../utils/public-navigation.ts';
import { afterFirstPaint } from '../../utils/start-on-first-frame.ts';
import { chatControl, chatPlace, readerPlace, type ChatPlace } from '../pdf/reader-place.ts';
import { cachedReferencePaper, loadReferencePaper, prefetchReferencePaper } from '../pdf/use-reference-paper.ts';
import ScientificText from '../scientific-text.ts';
import { Button } from '../ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import { PromptInput } from './orbui/prompt-input.tsx';
import { actionStart, toastError } from '../ui/toast.ts';
import type { AgentColumnHold } from './agent-column.ts';
import { holdAgentColumn } from './agent-column.ts';
import type { AnswerNotes } from './agent-answer-note.tsx';
import { PassagePrompt, type PassageDraft } from './passage-prompt.tsx';
import AgentLog from './agent-log.tsx';
import { AgentModelMenu } from './agent-model-menu.tsx';
import AgentProjectsWindow from './agent-projects-window.tsx';
import type { AgentStatusAction, AgentStatusView } from './agent-status.ts';
import { agentAvailability } from './agent-status.ts';
import AgentTitleField from './agent-title-field.tsx';
import './agent-panel.css';
import './orbui/orbui.css';

const RESIZE_STEP = 16;
const REFERENCE_LABEL = {
  full: 'Original full text',
  partial: 'My version',
  cut: 'Original excerpt',
  abstract: 'Original abstract',
  none: 'No original text',
};
/** A press that travels no farther than this is a click on the panel's edge, not a drag. */
const CLICK_SLOP = 3;
/** How long after the last key on the edge the whole paper is set at its new width. */
const KEYS_SETTLE_MS = 400;
/** The keys that move the panel's edge. */
const RESIZE_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

// The bridge takes 200 (src-tauri/src/agent/validate.rs, TITLE_CHARS); a title longer than this no longer fits the header.
const CHAT_TITLE_MAX = 120;

/**
 * The panel's resize handle, dragged to make it wider or narrower. The chat and
 * the paper beside it follow the edge at every frame, wrapped to the width they
 * are given; the paper sets only the blocks in view until the edge is let go
 * (agent-column.ts), so a long paper keeps up and is never covered by the panel.
 * It is dragged by one pointer at a time. Nothing needs the drag: a click steps
 * the width through a few sizes (nextAgentPanelWidth), the arrow keys move the
 * edge a step, Home and End go to the narrowest and the widest, and a double
 * click goes back to the default.
 */
function AgentResizer({ panel, controls, onCommit }: { panel: HTMLElement | null; controls: string; onCommit: (width: number) => void }) {
  // Measured when a press needs it. What the handle announces is the width its observer reports:
  // measured at every render instead, it laid out the whole document each time, a long paper's text
  // included, 55ms in the commit that restores the reader.
  const measure = useCallback(() => (panel ? Math.round(panel.getBoundingClientRect().width) : 0), [panel]);
  const size = useRef(0);
  const watch = useCallback((changed: () => void) => {
    if (!panel) return () => {};
    const observer = new ResizeObserver(([entry]) => {
      size.current = Math.round(entry.borderBoxSize[0].inlineSize);
      changed();
    });
    observer.observe(panel, { box: 'border-box' });
    return () => observer.disconnect();
  }, [panel]);
  const width = useSyncExternalStore(watch, () => size.current);
  // The stage is taken from the handle when a drag starts; the width is written to it (show), and
  // the pointer that started the drag is the only one followed.
  const drag = useRef<{ pointer: number; stage: HTMLElement; was: string; x: number; direction: number; from: number; to: number; moved: boolean; frame: number; column: AgentColumnHold | null } | null>(null);
  // A drag that keeps nothing gives the stage back the width it had: one shown but never kept
  // would stay over the width the settings hold, which a narrow window may only be showing less of.
  const giveBack = (state: { stage: HTMLElement; was: string }) => {
    if (state.was) state.stage.style.setProperty('--agent-user-w', state.was);
    else state.stage.style.removeProperty('--agent-user-w');
  };
  // A click's step waits out a double click's second press, which resets the width instead.
  const step = useRef(0);
  // Keys pressed one after another share a hold: the paper is set whole once they stop. `shown` is
  // the width the last of them showed, which the panel's observer reports only a frame later; a drag,
  // a click or a double click meanwhile gives another, and the next key measures the panel again.
  const keys = useRef<{ column: AgentColumnHold; timer: number; shown: number | null } | null>(null);
  const forgetShown = () => {
    if (keys.current) keys.current = { ...keys.current, shown: null };
  };
  // Unmounting the handle must release a pending keyboard resize before
  // the reader measures the column with the chat closed.
  useLayoutEffect(() => () => {
    window.clearTimeout(step.current);
    if (keys.current) {
      window.clearTimeout(keys.current.timer);
      keys.current.column.release();
      keys.current = null;
    }
    const state = drag.current;
    drag.current = null;
    if (state) {
      cancelAnimationFrame(state.frame);
      state.stage.removeAttribute('data-agent-resizing');
      if (state.column) {
        giveBack(state);
        state.column.release();
      }
    }
  }, []);
  const widest = usePanelWidthLimit(panel, 'agent');
  const within = (value: number) => Math.round(Math.min(widest, Math.max(AGENT_PANEL_WIDTH_MIN, value)));
  // The stage takes a width on the spot: the panel, the text beside it and what the stage centres
  // over the text read it (agent-panel.css). Kept, the settings write the same width (onCommit).
  const show = (stage: HTMLElement, value: number) => stage.style.setProperty('--agent-user-w', `${value}px`);
  // A width given at once, by a click, a double click or a key: the paper is set once around the line read.
  const setAt = (stage: HTMLElement | null, value: number) => {
    forgetShown();
    if (stage) {
      const column = holdAgentColumn(stage);
      show(stage, value);
      column.release();
    }
    onCommit(value);
  };
  // Moving the handle to the left grows a panel pinned to the right.
  const direction = (handle: HTMLElement) => handle.offsetLeft < 0 ? -1 : 1;
  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    const stage = event.currentTarget.closest<HTMLElement>('.pdf-stage');
    if (drag.current || !event.isPrimary || event.button !== 0 || !stage) return;
    window.clearTimeout(step.current);
    step.current = 0;
    forgetShown();
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.setAttribute('data-dragging', '');
    stage.setAttribute('data-agent-resizing', '');
    // In the units a drag gives: at 45% of a window the panel can show a fraction of a pixel more
    // than the widest whole width, and a drag back to the start must count as no change.
    const from = within(measure());
    drag.current = { pointer: event.pointerId, stage, was: stage.style.getPropertyValue('--agent-user-w'), x: event.clientX, direction: direction(event.currentTarget), from, to: from, moved: false, frame: 0, column: null };
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointer) return;
    state.moved ||= Math.abs(event.clientX - state.x) > CLICK_SLOP;
    if (!state.moved) return;
    state.to = within(state.from + state.direction * (event.clientX - state.x));
    if (state.frame) return;
    state.frame = requestAnimationFrame(() => {
      state.frame = 0;
      if (drag.current !== state) return;
      state.column ??= holdAgentColumn(state.stage);
      show(state.stage, state.to);
      state.column.follow();
    });
  };
  const end = (event: ReactPointerEvent<HTMLDivElement>, keep: boolean) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointer) return;
    // The release may be farther than the last delivered pointermove.
    if (keep) move(event);
    drag.current = null;
    cancelAnimationFrame(state.frame);
    event.currentTarget.removeAttribute('data-dragging');
    state.stage.removeAttribute('data-agent-resizing');
    if (keep && state.moved && state.to !== state.from) {
      // Where the edge was let go, then the whole paper set once there.
      const column = state.column ?? holdAgentColumn(state.stage);
      show(state.stage, state.to);
      column.release();
      onCommit(state.to);
      return;
    }
    if (state.column) {
      // Called off, or let go where it began.
      giveBack(state);
      state.column.release();
    }
    if (!keep || state.moved) return;
    const stage = state.stage;
    step.current = window.setTimeout(() => setAt(stage, nextAgentPanelWidth(measure(), widest)), doubleClickInterval());
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!RESIZE_KEYS.has(event.key)) return;
    // The width shown, in the units a step gives: what the last of these keys showed, else what the panel measures.
    const base = keys.current?.shown ?? within(measure());
    const delta = RESIZE_STEP * direction(event.currentTarget);
    const to = event.key === 'ArrowLeft' ? within(base - delta)
      : event.key === 'ArrowRight' ? within(base + delta)
        : event.key === 'Home' ? AGENT_PANEL_WIDTH_MIN
          : widest;
    event.preventDefault();
    // A click's step still waiting would land after the key and undo it: the key is the newer intent.
    window.clearTimeout(step.current);
    const stage = event.currentTarget.closest<HTMLElement>('.pdf-stage');
    // Already that wide, as a window too narrow for the width kept shows it: nothing is written,
    // so the width kept comes back when the window allows it.
    if (drag.current || to === base) return;
    if (stage) {
      const column = keys.current?.column ?? holdAgentColumn(stage);
      if (keys.current) window.clearTimeout(keys.current.timer);
      show(stage, to);
      column.follow();
      keys.current = {
        column,
        shown: to,
        timer: window.setTimeout(() => {
          column.release();
          if (keys.current?.column === column) keys.current = null;
        }, KEYS_SETTLE_MS),
      };
    }
    onCommit(to);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Agent chat width"
      aria-controls={controls}
      aria-valuenow={width}
      aria-valuemin={AGENT_PANEL_WIDTH_MIN}
      aria-valuemax={Math.max(widest, width)}
      aria-valuetext={`${width} pixels`}
      tabIndex={0}
      className="ag-handle"
      title="Drag or click to resize. Double-click to reset."
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={event => end(event, true)}
      onPointerCancel={event => end(event, false)}
      onLostPointerCapture={event => end(event, false)}
      onDoubleClick={event => {
        // A second rapid drag can also produce a native dblclick on release.
        if (event.detail && !step.current) return;
        window.clearTimeout(step.current);
        setAt(event.currentTarget.closest<HTMLElement>('.pdf-stage'), within(AGENT_PANEL_WIDTH_DEFAULT));
      }}
      onKeyDown={key}
    />
  );
}

// Drafts belong to this mounted Reader, conversation and text edition.
// Only attaching or explicitly removing a passage in the same conversation
// carries text between the regular composer and the quoted question.
function useComposerDraft(base: string, scope?: string) {
  const key = JSON.stringify([base, scope]);
  const [field, setField] = useState(() => ({ key, base, scope, text: '', detached: false, parked: new Map<string, string>() }));
  if (field.key !== key) {
    const parked = new Map(field.parked);
    const restored = parked.get(key);
    const carry = field.base === base && ((!field.scope && scope && restored === undefined) || (field.detached && !scope));
    if (field.text && !carry) parked.set(field.key, field.text);
    parked.delete(key);
    setField({ key, base, scope, text: carry ? field.text : restored ?? '', detached: false, parked });
  }
  return {
    draft: field.text,
    setDraft: (text: string) => setField(previous => ({ ...previous, text })),
    detach: () => setField(previous => ({ ...previous, detached: true })),
  };
}

/**
 * The reader's agent shares the inspector edge with Notes.
 * The conversation lives in the
 * session (context/agent-session-provider.tsx), so it is still there, and may
 * still be answering, when the paper is opened again.
 */
export default function AgentPanel({ id, open, instant, arrive, session, paper, doc, answerNotes, passageDraft, draftOwner, summaryLevel, originalDoc = null, latestBuildId, sourceId, abstractShown, showingEditedSource = false, editedPdfOnly = false, readerAnnotations, readerVisible = true, readerNoticesVisible = readerVisible, onClose, onLeaveTo, onOpenCard, onMoved, uncovered = 0 }: {
  id: string;
  open: boolean;
  /** How many times Back has uncovered the viewer, which waited under a page opened from it (pdf-viewer.tsx). */
  uncovered?: number;
  /** The shortcut opened or closed it: no travel. */
  instant: boolean;
  /** The pointer opened it: the empty chat arrives piece by piece. */
  arrive: boolean;
  session: AgentSessionValue;
  paper: Partial<Paper> & Pick<Paper, 'id' | 'title'>;
  summaryLevel?: AgentTurnPaper['summaryLevel'];
  /**
   * Undefined while the Reader checks for text, null when none is available.
   * For a PDF-only version the agent reads the original paper.
   */
  doc: FullText | null | undefined;
  answerNotes?: AnswerNotes;
  passageDraft?: PassageDraft;
  draftOwner?: string;
  /** Original published Reader full text, used as a complete Reader-native base if `doc` contains `pdf-only` placeholders. */
  originalDoc?: FullText | null;
  latestBuildId?: string;
  sourceId?: string;
  /** The viewer starts that text with its abstract, which the reader's setting decides. */
  abstractShown: boolean;
  /** The selected native document is the local edited version. */
  showingEditedSource?: boolean;
  /** That edited version has no Reader text and is shown as its PDF (`EditedVersion.pdfOnly`). */
  editedPdfOnly?: boolean;
  readerAnnotations?: ReaderAnnotationsAvailability;
  /** A parked Reader keeps its chat mounted but must not open a dialog over another page. */
  readerVisible?: boolean;
  /** The Reader's own notices (paper or Listen tab) are currently visible on screen. */
  readerNoticesVisible?: boolean;
  /** Closes the panel and returns focus to the dock's button. */
  onClose: (withPointer: boolean) => void;
  /**
   * Closes the paper for another page of the app: a list or a feed is a page of its own. `chat`
   * is this chat as it is left: the page's Back arrow reopens the paper with it.
   */
  onLeaveTo: (path: string, chat: ChatPlace, state?: Record<string, unknown>) => void;
  /** Leaves the paper for another paper's card, which has the same way back. */
  onOpenCard: (path: string, chat: ChatPlace) => void;
  /** It has finished opening or closing: called once its slide has ended, or once drawn when it had none. */
  onMoved?: () => void;
}) {
  const { locale } = useLanguage();
  const prefetch = useAgentWritePrefetch();
  const { feeds, status: feedsStatus, createFeed, deleteFeed } = useCustomFeeds();
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  // The same element, for the slide below to mark.
  const panelElement = useRef<HTMLElement | null>(null);
  const mountPanel = useCallback((node: HTMLElement | null) => {
    panelElement.current = node;
    setPanel(node);
  }, []);
  // WebKit starts a transition's clock in the commit that sets the new state, and the viewer sets
  // the paper's column in that commit too: on a long paper the slide had ended before it was drawn.
  // Until the first frame after it is opened or closed has been drawn, the panel keeps the look it
  // had (`data-hold`, agent-panel.css); then it slides from there. A change while it slides turns
  // the slide around where it stands, as a transition does.
  const shownOpen = useRef(open);
  const sliding = useRef(false);
  const moved = useEffectEvent(() => onMoved?.());
  // Read as `open` changes: the viewer turns `instant` off again two frames later.
  const atOnce = useEffectEvent(() => instant);
  useLayoutEffect(() => {
    const element = panelElement.current;
    if (!panel || !element || shownOpen.current === open) return undefined;
    shownOpen.current = open;
    let current = true;
    if (atOnce()) delete element.dataset.hold;
    else if (!sliding.current) element.dataset.hold ??= open ? 'hidden' : 'open';
    const stop = afterFirstPaint(() => {
      delete element.dataset.hold;
      sliding.current = true;
      // Reading them starts the transitions the release just set.
      void Promise.allSettled((element.getAnimations?.() ?? []).map(slide => slide.finished)).then(() => {
        if (!current) return;
        sliding.current = false;
        moved();
      });
    });
    return () => {
      current = false;
      stop();
    };
  }, [open, panel]);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const projectButton = useRef<HTMLButtonElement | null>(null);
  const paperKey = agentPaperKey(paper);
  const draftBase = JSON.stringify([session.chat.id, draftOwner ?? [paperKey, showingEditedSource, sourceId, summaryLevel]]);
  const { draft, setDraft, detach } = useComposerDraft(draftBase, passageDraft?.scope);
  const [projectsOpen, setProjectsOpen] = useState(false);
  // What this panel itself has to say, beside the session's end-of-turn line.
  const [said, setSaid] = useState({ text: '', n: 0 });
  const say = (text: string) => setSaid(current => ({ text, n: current.n + 1 }));

  const { chat, running, agents, settings, projects, projectId } = session;
  // One answer runs at a time, and it may be in a chat the reader left for this paper's.
  const elsewhere = session.runningElsewhere;
  const runningHere = running && elsewhere === null;
  const elsewhereAgent = session.threads.find(thread => thread.id === elsewhere)?.agent;
  const elsewhereHint = elsewhere ? `${elsewhereAgent ? AGENT_NAMES[elsewhereAgent] : 'Your agent'} is answering in another chat` : undefined;
  const project = projects.find(candidate => candidate.id === projectId);
  const enabled = useMemo(() => agents.list.filter(status => settings.enabledAgents[status.id]), [agents.list, settings.enabledAgents]);
  const availability = agentAvailability(agents, session.agent);
  const lock = availability?.lock;
  const loadingText = doc === undefined;
  const waiting = loadingText ? 'Loading paper text…' : null;
  const accents = useMemo(() => paperAccents(chat.messages), [chat.messages]);
  const removed = useMemo(() => removedWrites(chat.messages), [chat.messages]);
  const reference = useMemo(() => paperMarkdown({
    title: paper.title, abstract: paper.abstract, doc: doc ?? null, abstractShown,
  }), [paper.title, paper.abstract, doc, abstractShown]);

  // Back from a page a link in this chat opened (pdf/reader-place.ts): the chat is shown as it
  // was left, and focus returns to the link that was pressed. The place is dropped when the
  // panel closes, when the reader moves on to another chat, or when that chat cannot be shown.
  const [returned, setReturned] = useState(() => readerPlace(window.history.state, paper.id)?.chat ?? null);
  const resumed = returned?.id === chat.id ? returned : null;
  const resumedHere = resumed !== null;
  // The chat that was left has been on screen, or was asked for and did not come.
  const [settled, setSettled] = useState(resumedHere);
  if (resumedHere && !settled) setSettled(true);
  if (returned && (!open || (settled && !resumedHere))) setReturned(null);
  const focusPanel = useEffectEvent(() => {
    if (!open) return;
    const log = input.current?.closest('.ag-panel')?.querySelector('.ag-log');
    ((resumed && log && chatControl(log, resumed.control)) || input.current)?.focus({ preventScroll: true });
  });
  // Focus normally preserves both the paper and the conversation's reading
  // position. In a very short window the panel itself also scrolls. Reveal
  // the focused row there, leaving the log's own offset to its reader.
  useEffect(() => {
    const aside = panelElement.current;
    if (!open || !aside) return undefined;
    const reveal = () => {
      const active = document.activeElement;
      if (!active || active === aside || !aside.contains(active) || aside.scrollHeight <= aside.clientHeight) return;
      (active.closest('.ag-log') ?? active).scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    };
    aside.addEventListener('focusin', reveal);
    window.addEventListener('resize', reveal);
    return () => {
      aside.removeEventListener('focusin', reveal);
      window.removeEventListener('resize', reveal);
    };
  }, [open]);
  useEffect(() => {
    focusPanel();
  }, [open]);
  // Each time Back uncovers a viewer that waited under the page a link in this chat opened
  // (`uncovered`, pdf-viewer.tsx), the chat is as it was left, and focus returns to that link, as
  // when the panel mounts on the way back. The route announcer leaves it there (route-announcer.tsx).
  const refocus = useEffectEvent(() => {
    const place = readerPlace(window.history.state, paper.id)?.chat;
    const log = input.current?.closest('.ag-panel')?.querySelector('.ag-log');
    if (open && place?.id === chat.id && log) chatControl(log, place.control)?.focus({ preventScroll: true });
  });
  useEffect(() => {
    if (uncovered) refocus();
  }, [uncovered]);
  // The chat that was left may not be the one on screen: the reader opened the panel beside
  // another paper meanwhile, and the session gave that paper a chat of its own (showBeside,
  // below). It is asked for again, and focus goes to its link once it is here.
  // The panel cannot go to that chat's project while an answer runs in another (agent-session.ts,
  // openChatIn): the chat is asked for when the answer ends, and the composer says what it waits for.
  const waited = useRef(false);
  const reopenReturned = useEffectEvent(() => {
    if (!open || !returned || resumedHere || settled) return;
    if (running && returned.project !== projectId) {
      waited.current = true;
      return;
    }
    // After the wait, a chat the reader has put on screen meanwhile is not taken from them.
    if (waited.current && chat.messages.length > 0) {
      setSettled(true);
      return;
    }
    const asked = () => setSettled(true);
    session.openChatIn(returned.project, returned.id).then(asked, asked);
  });
  useEffect(() => {
    reopenReturned();
  }, [running]);
  useEffect(() => {
    if (resumedHere) focusPanel();
  }, [resumedHere]);
  // Each time the panel opens, the session decides whether the chat it holds is this paper's
  // (services/agent-session.ts, showBeside); before the paint, so another paper's chat is never
  // seen here. If the viewer's paper changes under the open panel, the chat on screen stays.
  // Back from a page a link in a chat opened, that chat is named, so it stays if it is on screen.
  const showBeside = useEffectEvent(() => session.showBeside(agentPaperKey(paper), returned?.id));
  useLayoutEffect(() => {
    if (open) showBeside();
  }, [open]);
  const cardOffer = !summaryLevel && !running && offerPresentation(session.readerOffer, {
    panelOpen: open && readerVisible,
    panelChatId: chat.id,
    besidePaperKey: paperKey,
    readerPaperKey: readerNoticesVisible ? paperKey : null,
  }) === 'card' ? session.readerOffer : null;
  const offerShown = session.readerOfferShown;
  const cardReply = cardOffer?.replyId;
  useEffect(() => {
    if (cardReply) offerShown(cardReply, 'card');
  }, [cardReply, offerShown]);
  // A change to My version is confirmed beside the paper it changed, as its offer is.
  // One taken back before the chat was last closed is read from the chat itself.
  const readerChangesHere = useMemo(() => {
    if (summaryLevel) return [];
    const held = session.readerChanges.filter(made => made.paperKey === paperKey);
    return [...held, ...undoneVersions(chat, paperKey).filter(version => !held.some(made => made.replyId === version.replyId))];
  }, [session.readerChanges, chat, paperKey, summaryLevel]);

  const turnPaper = (): AgentTurnPaper => {
    const publicKey = getPaperKey(paper);
    return {
      key: agentPaperKey(paper),
      publicKey,
      title: paper.title,
      ...(summaryLevel && { summaryLevel }),
      ...(paper.arxivId ? { arxivId: paper.arxivId } : {}),
      ...(showingEditedSource ? { displayedContent: editedPdfOnly ? 'edited-pdf' as const : 'edited-local' as const } : {}),
      ...(readerAnnotations ? { readerAnnotations } : {}),
      ...(doc ? { doc } : {}),
      ...(originalDoc ? { originalDoc } : {}),
      ...(latestBuildId ? { latestBuildId } : {}),
      ...(sourceId ? { sourceId } : {}),
      file: reference,
    };
  };
  const send = (prompt: string) => {
    if (!prompt.trim() || availability) return;
    // One answer runs at a time: a prompt that cannot go yet waits in the field.
    if (running || loadingText) {
      setDraft(prompt);
      return;
    }
    if (passageDraft) {
      if (passageDraft.ask(prompt)) setDraft('');
      return;
    }
    session.send(prompt, turnPaper());
    setDraft('');
  };

  // A paper is looked up as its page looks it up; only the latest press opens one.
  const lookup = useRef(0);
  const [opening, setOpening] = useState<{ key: string; thread: string; paper: string } | null>(null);
  if (opening && (!open || !readerVisible || opening.thread !== chat.id || opening.paper !== paperKey)) setOpening(null);
  useLayoutEffect(() => () => { lookup.current += 1; }, [open, chat.id, paperKey, readerVisible]);
  // This chat as `from`, the link or button pressed in it, takes the reader to another page.
  const placeAt = (from: HTMLElement) => chatPlace(panel?.querySelector('.ag-log') ?? null, { id: chat.id, project: projectId }, from);
  // A lookup answers later: the card opens with the panel and the viewer as they are by then.
  const openFound = useRef<(path: string, from: HTMLElement, pressed: ChatPlace['control']) => void>(() => {});
  useEffect(() => {
    openFound.current = (path, from, pressed) => {
      const current = placeAt(from);
      onOpenCard(path, { ...current, control: current.control ?? pressed });
    };
  });
  const leaveFor = (path: string, from: HTMLElement, state?: Record<string, unknown>) => {
    // A paper still being looked up no longer opens: the reader is going elsewhere.
    lookup.current += 1;
    setOpening(null);
    onLeaveTo(path, placeAt(from), state);
  };
  const prepareLink = (link: Exclude<AgentLink, { kind: 'external' }>) => {
    if (link.kind === 'list' || link.kind === 'feed') prefetch(link);
    else if (link.kind === 'paper' && link.key !== getPaperKey(paper)) prefetchReferencePaper(link.key);
  };
  const openLink = (link: Exclude<AgentLink, { kind: 'external' }>, from: HTMLElement) => {
    if (link.kind !== 'paper') {
      if (link.kind === 'feed') prefetch(link);
      leaveFor(link.path, from);
      return;
    }
    const mine = lookup.current + 1;
    lookup.current = mine;
    if (link.key === getPaperKey(paper)) {
      // This press also supersedes any other paper still loading.
      setOpening(null);
      toast('Already open in the reader', { id: 'agent-current-paper' });
      return;
    }
    if (cachedReferencePaper(link.key)) {
      setOpening(null);
      onOpenCard(link.path, placeAt(from));
      return;
    }
    // Streaming can replace a card with an inline anchor while the lookup
    // runs. Retain the pressed occurrence, but read scroll at departure.
    const pressed = placeAt(from).control;
    setOpening({ key: link.key, thread: chat.id, paper: paperKey });
    // The paper's card: its page paints at once from this lookup, which it reads too (public-paper-page.tsx).
    loadReferencePaper(link.key, { retryMissing: true }).then((found) => {
      if (lookup.current !== mine) return;
      setOpening(null);
      if (found) openFound.current(link.path, from, pressed);
      else toast.error('PaperTok could not find that paper.');
    }, () => {
      if (lookup.current !== mine) return;
      setOpening(null);
      toast.error('That paper could not be opened. Try again.');
    });
  };

  const act = (action: AgentStatusAction, view: AgentStatusView) => {
    if (action.id === 'check') session.checkAgents();
    else if (action.id === 'retry') {
      if (elsewhereHint) say(`${elsewhereHint}.`);
      else if (waiting) say(waiting);
      else session.send('', turnPaper(), { retry: true });
    }
    else if (action.id === 'use') {
      session.chooseAgent(action.agent);
      say(`${AGENT_NAMES[action.agent]} answers now.`);
      input.current?.focus({ preventScroll: true });
    } else if (action.id === 'default_model') {
      session.chooseModel(action.agent, null);
      say(`${AGENT_NAMES[action.agent]} answers with its default model now.`);
    } else if (view.command) {
      copyText(view.command).then(() => {
        toast.success('Command copied.');
      }, () => toast.error('The command could not be copied. Select it and copy it by hand.'));
    }
  };

  // Undo deletes the list or feed the call made, with the app's own deletes.
  const undo = async (messageId: string, toolId: string, write: AgentWrite) => {
    const startedAt = actionStart();
    let deleted: Record<string, unknown> | undefined;
    try {
      if (write.kind === 'list') deleted = await session.removeList(write.id);
      else {
        const feed = feeds.find(candidate => candidate.id === write.id);
        // Deleted unread, it could not be created again.
        if (!feed && feedsStatus !== 'ready') throw new Error('The feeds are still loading.');
        deleted = feed && { ...feed };
        await deleteFeed(write.id);
      }
    } catch {
      if (write.kind === 'feed') toastError('The feed could not be removed', { description: 'Try again.', startedAt });
      else toastError('The list could not be removed', { description: 'If you shared it, delete it from My lists.', startedAt });
      return;
    }
    session.markUndone(messageId, toolId, deleted);
    say(write.kind === 'feed' ? 'Feed removed.' : 'List removed.');
  };

  // The same list or feed under the id it had, so links to it work again.
  const redo = async (messageId: string, toolId: string, write: AgentWrite, deleted: Record<string, unknown>) => {
    const startedAt = actionStart();
    try {
      if (write.kind === 'list') await session.restoreList(write.id, deleted);
      else {
        const [feed] = parseCustomFeeds([deleted]);
        if (!feed) throw new Error('The feed could not be read back.');
        await createFeed(feed, write.id);
      }
    } catch (error) {
      const code = error instanceof CustomFeedError ? error.code : null;
      toastError(`The ${write.kind} could not be created again`, {
        description: code === 'taken' ? 'Another feed has its name now.' : code === 'feed-limit' ? 'Your account has no room for another feed.' : 'Try again.', startedAt,
      });
      return;
    }
    session.markRestored(messageId, toolId);
    say(write.kind === 'feed' ? 'Feed created again.' : 'List created again.');
  };

  // Each agent's first row is its own default, with the value ''. The menu skips the row already chosen.
  const chooseModel = (agent: AgentId, model: string) => {
    session.chooseModel(agent, model || null);
    const named = agents.list.find(status => status.id === agent)?.models?.find(candidate => candidate.id === model)?.name;
    say(`${named ?? AGENT_NAMES[agent]} answers now.`);
  };

  // Escape here never reaches the paper: it stops a turn under way, else closes the panel.
  // A menu or a dialog of the panel's is drawn elsewhere in the document and keeps its own Escape.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (runningHere) session.stop();
    else onClose(false);
  };

  const busyHint = runningHere ? 'Stop the answer first' : undefined;
  // That line leaves when the answer ends: focus resting on its button goes to the field.
  const elsewhereLine = useCallback((line: HTMLParagraphElement | null) => () => {
    if (line?.contains(document.activeElement)) input.current?.focus({ preventScroll: true });
  }, []);
  // What answers the next prompt: the reader's pick, else the agent's own default when it names one.
  const picked = chosenModel(agents.list, settings, session.agent);
  const answering = picked ?? agents.list.find(status => status.id === session.agent)?.models?.find(model => model.isDefault) ?? null;
  const modelLabel = answering?.name ?? (session.agent ? 'Default model' : agents.status === 'checking' ? 'Looking…' : 'No agent');
  const named = projects.filter(candidate => candidate.editable);
  const when = (iso: string) => new Date(iso).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

  return (
    <aside
      id={id}
      className="ag-panel"
      aria-label="Agent chat"
      data-hidden={open ? undefined : ''}
      data-instant={instant ? '' : undefined}
      inert={!open}
      ref={mountPanel}
      onKeyDown={onKeyDown}
    >
      <header className="ag-head">
        {/* Open while a turn runs, for the notes and documents; only the switch waits for the answer. */}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="sm" className="ag-project" ref={projectButton} aria-label={`Project: ${project?.name ?? 'No project'}`} title={project?.name ?? 'No project'} />}
          >
            <Folder size={16} aria-hidden="true" />
            <CaretDown size={12} aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="ag-menu" positionerClassName="ag-menu-positioner" aria-label="Project">
            <DropdownMenuRadioGroup value={projectId} onValueChange={(next: string) => session.chooseProject(next)}>
              {named.map(candidate => (
                <DropdownMenuRadioItem key={candidate.id} value={candidate.id} disabled={running} title={busyHint ?? elsewhereHint} closeOnClick>
                  <Folder size={16} aria-hidden="true" />
                  <span className="ag-menu-label">{candidate.name}</span>
                </DropdownMenuRadioItem>
              ))}
              {named.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuRadioItem value={NO_PROJECT_ID} disabled={running} title={busyHint ?? elsewhereHint} closeOnClick>
                <span className="ag-menu-label">No project</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => setProjectsOpen(true)}>
              <Folders size={16} aria-hidden="true" />
              All projects…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <h2 className="ag-title">
          <AgentTitleField
            key={chat.id}
            value={chat.title || 'New chat'}
            label="Rename chat"
            maxLength={CHAT_TITLE_MAX}
            onSave={next => session.renameChat(projectId, chat.id, next).catch(() => {
              toast.error('The chat could not be renamed.');
            })}
          />
        </h2>
        <div className="ag-utils">
          <Button variant="ghost" size="icon-sm" disabled={runningHere} focusableWhenDisabled aria-label="New chat" title={busyHint ?? 'New chat'} onClick={() => {
            session.newChat();
            say('New chat.');
            input.current?.focus({ preventScroll: true });
          }}>
            <Plus size={16} aria-hidden="true" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger disabled={runningHere} render={<Button variant="ghost" size="icon-sm" focusableWhenDisabled aria-label="Chat history" title={busyHint ?? 'Chat history'} />}>
              <ClockCounterClockwise size={16} aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent className="ag-menu" positionerClassName="ag-menu-positioner" align="end" aria-label="Chat history">
              {session.threads.length === 0 && <DropdownMenuItem disabled>No chats in this project yet</DropdownMenuItem>}
              {session.threads.slice(0, MAX_HISTORY).map(thread => (
                <DropdownMenuItem key={thread.id} aria-current={thread.id === chat.id || undefined} onClick={() => { void session.openChat(thread.id); }}>
                  <span className="ag-menu-label">{thread.title}</span>
                  <span className="ag-menu-meta">{thread.id === chat.id ? 'Open' : thread.id === elsewhere ? 'Answering' : thread.pendingReaderOffer ? 'Version ready' : when(thread.updatedAt)}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button variant="ghost" size="icon-sm" aria-label="Close agent chat" title="Close (Esc)" onClick={event => onClose(event.detail > 0)}>
            <X size={16} aria-hidden="true" />
          </Button>
        </div>
      </header>

      {/* An offer is asked here only while this panel shows its chat beside its paper; else the Reader asks it (pdf-viewer.tsx), and neither does while an answer is written. */}
      <AgentLog
        answerNotes={answerNotes}
        passagePrompt={passageDraft && (
          <PassagePrompt
            key={passageDraft.scope}
            draft={{
              ...passageDraft,
              ask: prompt => passageDraft.ask(prompt, Boolean(draft)),
              highlight: () => passageDraft.highlight(Boolean(draft)),
              dismiss: () => {
                // Only an explicit Remove passage detaches the typed words.
                detach();
                passageDraft.dismiss();
              },
            }}
            disabled={Boolean(availability || running || loadingText)}
            focusInput={() => input.current?.focus({ preventScroll: true })}
            translate={() => {
              // Translation is a paper action. Questions about the excerpt
              // use the separate read-only passage request.
              if (!draft) passageDraft.dismiss();
              session.send('Translate this paper into Spanish.', turnPaper());
            }}
          />
        )}
        key={chat.id}
        chat={chat}
        running={runningHere}
        agents={agents}
        enabled={enabled}
        pickedModels={session.settings.models}
        availability={availability}
        arrive={arrive}
        resumeTop={resumed?.top}
        links={{ accents, opening: opening?.key ?? null, removed, onOpen: openLink, onIntent: prepareLink }}
        locale={locale}
        onSuggest={(prompt) => {
          input.current?.focus({ preventScroll: true });
          send(prompt);
        }}
        onAction={act}
        onOpenWrite={(write, from) => {
          if (write.kind === 'feed') prefetch(write);
          leaveFor(write.path, from, openedWriteState(write));
        }}
        onUndo={undo}
        onRedo={redo}
        readerOffer={cardOffer}
        onAnswerReaderOffer={(reply, choice, pointer) => session.answerReaderOffer(reply, choice, pointer, { paper, doc: originalDoc })}
        onAskAgentAboutReaderOffer={(replyId) => { if (!availability && !waiting) session.askAgentAboutOffer(replyId, turnPaper()); }}
        onCancelReaderOffer={session.cancelReaderOffer}
        onLeaveReaderOffer={() => input.current?.focus({ preventScroll: true })}
        readerChanges={readerChangesHere}
        onGoToReaderChange={session.goToReaderChange}
        onUndoReaderChange={session.undoReaderChange}
      />

      <footer className="ag-foot">
        <p className="ag-context" style={{ '--area-accent': areaAccentForPaper(paper) }}>
          <FileText size={16} aria-hidden="true" />
          <span className="visually-hidden">Paper context: </span>
          <span className="ag-context-title"><ScientificText>{paper.title}</ScientificText></span>
          <span className="ag-context-scope" role="status">{loadingText ? waiting : showingEditedSource && !editedPdfOnly ? 'My version' : REFERENCE_LABEL[reference.scope]}</span>
        </p>
        {elsewhere && (
          <p className="ag-elsewhere" ref={elsewhereLine}>
            <span id={`${id}-elsewhere`}>{elsewhereHint}. You can ask here when it ends.</span>
            <Button variant="outline" size="sm" onClick={() => {
              void session.openChat(elsewhere);
              // A mouse press does not focus a button in WebKit, so the line's cleanup has nothing to move.
              input.current?.focus({ preventScroll: true });
            }}>
              Show that chat
            </Button>
          </p>
        )}
        <PromptInput
          modelMenu={(
            <AgentModelMenu
              enabled={enabled}
              current={session.agent}
              pickedModels={settings.models}
              label={modelLabel}
              disabled={runningHere || enabled.length === 0}
              title={busyHint ?? 'Model'}
              onChoose={chooseModel}
            />
          )}
          id={`${id}-input`}
          ref={input}
          value={draft}
          maxLength={AGENT_PROMPT_MAX_CHARS}
          disabled={availability !== null || Boolean(waiting) || running || Boolean(passageDraft?.paused)}
          lock={lock}
          hint={elsewhereHint}
          describedBy={elsewhere ? `${id}-elsewhere` : undefined}
          isGenerating={runningHere}
          onValueChange={setDraft}
          onSubmit={send}
          onStop={session.stop}
        />
      </footer>

      {open && <AgentResizer panel={panel} controls={id} onCommit={session.setPanelWidth} />}

      {/* One polite line when a turn ends, not one per token; then this panel's own confirmations. */}
      <p className="visually-hidden" role="status"><span key={`turn-${session.announcement.n}`}>{session.announcement.text}</span></p>
      <p className="visually-hidden" role="status"><span key={`said-${said.n}`}>{said.text}</span></p>

      {projectsOpen && <AgentProjectsWindow session={session} locale={locale} finalFocus={projectButton} onClosed={() => setProjectsOpen(false)} />}
    </aside>
  );
}
