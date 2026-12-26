import { passageEditorAnchor } from '../../utils/passage-editor-anchor.ts';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode, Ref } from 'react';
import type { Paper } from '../../models/paper.ts';
import type { ReaderMenu } from '../feed/paper-menu.tsx';
import type { RewriteSection, ClientRewriteMeta } from '../../services/paper-rewrite-service.ts';
import type { PassageAnnotation, PassageEditorHandle, PassageSelection } from '../../hooks/use-passage-annotations.ts';
import type { ReadingLevel } from '../../utils/user-settings.ts';
interface PaperReaderProps {
  card?: { paper: Paper; menu: ReaderMenu };
  paper: Partial<Paper>; onClose: () => void;
  closeRef?: Ref<() => void> | null;
  /** The level to open at instead of the reader's default (the summary history opens the one it lists). */
  initialLevel?: ReadingLevel;
  /** Drawn inside the paper viewer as its AI summary tab, rather than as a dialog of its own. */
  embedded?: boolean;
  /** Inside the viewer, how a menu action leaves: the viewer closes, then the action runs. */
  onLeave?: (then: () => void) => void;
}
export type ReaderCopy = typeof COPY.en;
import { Suspense, useCallback, useContext, useEffect, useEffectEvent, useId, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { isDesktop } from '../../services/desktop.ts';
import { usePopupOpenOnMount } from '../../hooks/use-popup-open-on-mount.ts';
import { useReaderMotion } from '../../hooks/use-reader-motion.ts';
import { useReaderInstitutions } from '../../hooks/use-reader-institutions.ts';
import { ReaderCloseContext, useReaderClose } from '../../context/reader-close-context.ts';
import { ArrowClockwise } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { Flask } from '@phosphor-icons/react/dist/csr/Flask';
import { GraduationCap } from '@phosphor-icons/react/dist/csr/GraduationCap';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { Plant } from '@phosphor-icons/react/dist/csr/Plant';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import {
  canRewritePaper,
  refreshAIUses,
  getCachedRewrite,
  lastKnownAIUses,
  PAPER_REWRITE_LEVELS,
  PaperRewriteError,
  rewriteCacheKey,
  noteAIUsesLeft,
  subscribeAIUses,
  rewritePaper,
} from '../../services/paper-rewrite-service.ts';
import type { HighlightColor } from '../../services/user-highlight-service.ts';
import { FULL_TEXT_LEVEL, exceedsQuoteLimit, highlightColor, indexHighlightsByParagraph, isModelHighlight, passageQuote, passageSegments, recolorUserHighlight } from '../../services/user-highlight-service.ts';
import ScientificText from '../scientific-text.ts';
import { usePassageAnnotations } from '../../hooks/use-passage-annotations.ts';
import {
  answerSlot,
  buildSectionOrder,
  sortAnnotations,
} from '../../utils/annotation-order.ts';
import { copyText } from '../../utils/clipboard.ts';
import { normalizeLatexText, proseSourceOffset } from '../../utils/latex.ts';
import { HIGHLIGHT_MIN_QUOTE_LENGTH, buildRangeAnchor, buildSelectionAnchor, resolveHighlightRanges, type HighlightInput } from '../../utils/text-highlights.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { analyticsSessionContext } from '../../services/analytics-session.ts';
import { documentVisibility } from '../pdf/viewer-outcome.ts';
import { AgentSessionContext, type AgentTurnPaper } from '../../context/agent-session-context.ts';
import { AGENT_PROMPT_MAX_CHARS } from '../../models/agent-bridge.ts';
import { MAX_SUMMARY_OCCURRENCE, type AgentPassage } from '../../models/reader-passage.ts';
import { passagePrompt } from '../../services/agent-session.ts';
import { agentPaperKey, paperMarkdown } from '../../utils/agent-paper-markdown.ts';
import { getPaperKey } from '../../utils/public-navigation.ts';
import { agentAvailability } from '../agent/agent-status.ts';
import type { PassageDraft } from '../agent/passage-prompt.tsx';
import { useReaderAgentPanel } from '../agent/use-reader-agent-panel.ts';
import { PaperCopyItems } from '../feed/paper-copy-items.tsx';
import { isInsideRange, menuSelection } from '../layout/desktop-text-selection.ts';
import { AgentPanel } from '../pdf/desktop-reader-parts.ts';
import { PassageMenuItems } from '../pdf/passage-menu.tsx';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { actionStart, toastError, toastForAccount } from '../ui/toast.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { HighlightMenuItems } from '../pdf/highlight-menu-items.tsx';
import { startReaderTime } from './reader-time.ts';
import { safeDoiUrl, safeExternalUrl } from '../../utils/external-url.ts';
import { journalExplorerLink } from '../../utils/explorer-paths.ts';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../ui/button.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import Petri from '../onboarding/petri.tsx';
import { Dialog, DialogContent } from '../ui/dialog.tsx';
import { Toggle } from '../ui/toggle.ts';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.tsx';
import { HighlightActions, NotesSidebar, PassageEditor, PassageEditorPresence } from '../pdf/viewer-notes.tsx';
import { ReadingDock } from '../pdf/reading-dock.tsx';
import { OutlineList, OutlineRail } from '../pdf/full-text-outline.tsx';
import { PassageHandles } from '../pdf/passage-handles.tsx';
import { deleteError, SAVE_ERROR, useNotesWidthStyle } from '../pdf/use-viewer-notes.ts';
import { occurrenceBefore } from '../pdf/passage-range.ts';
import { useOutlineActive } from '../pdf/use-outline.ts';
import { PaperAuthors } from '../pdf/paper-byline.tsx';
import ViewerLoading from '../pdf/viewer-loading.tsx';
import { ReadingTabs, type ReadingView } from '../pdf/reading-tabs.tsx';
import { acceptedConferenceText } from '../../utils/paper-status.ts';
import HighlightedScientificText from './highlighted-scientific-text.tsx';
import UsesCount from './uses-count.tsx';
import ThinkingDots from './thinking-dots.tsx';
import '../ui/tag.css';
import '../pdf/pdf-viewer.css';
import './paper-reader.css';
import './annotations.css';
import { EASE_OUT, EASE_OUT_EXPO, MOTION_BASE_S } from '../../utils/motion-curves.ts';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.tsx';

const outlineTarget = (sectionIndex: number) => `rd-section-${sectionIndex}`;
const AGENT_PANEL_ID = 'summary-agent';
const SUMMARY_HISTORY_TABS: readonly ReadingView[] = ['listen', 'summary'];

/** The pending passage as it is drawn: from its first provisional mark to its last. */
function pendingRange(scroll: HTMLElement) {
  const marks = scroll.querySelectorAll('.rd-mark--pending');
  if (!marks.length) return null;
  const range = document.createRange();
  range.setStartBefore(marks[0]);
  range.setEndAfter(marks[marks.length - 1]);
  return range;
}
const SELECTION_SETTLE_MS = 200;

const paragraphAround = (node: Node | null) => {
  const element = node?.nodeType === Node.ELEMENT_NODE ? node as Element : node?.parentElement;
  return element?.closest<HTMLElement>('.rd-p[data-section]') || null;
};

// A drag can end on the empty side of a paragraph break or on a container.
// Find both selected text nodes without changing the browser's selection.
function summaryTextRange(range: Range) {
  const root = range.commonAncestorContainer;
  if (root.nodeType === Node.TEXT_NODE) return range;
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let first: Node | null = null;
  let last: Node | null = null;
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : undefined;
    if (!node.textContent?.slice(from, to).trim()) continue;
    first ??= node;
    last = node;
  }
  if (!first || !last) return null;
  const selected = range.cloneRange();
  if (first !== range.startContainer) selected.setStart(first, 0);
  if (last !== range.endContainer) selected.setEnd(last, last.textContent!.length);
  return selected;
}

const LEVEL_ICONS = { beginner: Plant, university: GraduationCap, researcher: Flask } as const;

const COPY = {
  en: {
    title: 'AI summary',
    close: 'Close reader',
    level: 'Level',
    writing: 'Writing the summary',
    writingHint: 'Sections appear as they are written.',
    cached: 'Free to reopen',
    cachedTitle: 'A summary written earlier, reused: no AI use was spent.',
    adaptationTag: 'AI summary',
    original: 'View the original paper',
    adaptation: 'AI summary written from the full text. It does not replace the original article.',
    stages: {
      saved: 'Looking for your saved summary',
      source: 'Downloading the paper',
      reading: 'The model is reading the paper',
      writing: 'Writing the summary',
    },
    retry: 'Try again',
    incomplete: 'The summary stopped before finishing. You can try again.',
    reusedNote: 'Written earlier and reused, so it spent no AI use. Writing it again spends one.',
    writeAgain: 'Write it again',
    writeAgainFailed: (reason: string) => `${reason}. The summary above was not replaced.`,
    writeAgainIncomplete: 'The new summary stopped before finishing',
    sections: 'sections',
    annotations: 'Annotations',
    toggleAnnotations: 'Show annotations',
    toggleAiMarks: 'Show AI highlights',
    aiMarks: 'AI highlights',
    highlight: 'Highlight',
    settings: 'Settings',
    annotateParagraphInstructions: 'Press Enter to open annotation options for this paragraph: highlight it, write a note on it, or ask the AI to explain it.',
    annotateParagraphBadge: 'Enter: annotate',
    oneUse: '1 use',
    noUsesLeftShort: 'no uses',
    noUsesLeft: 'Today’s AI uses have run out.',
    reading: 'Reading the passage',
    originMine: 'Yours',
    originAi: 'AI',
    noteLabel: (number: number) => `Note ${number}`,
  },
};

/**
 * One failure, two lines: what happened, and what it means for the reader. A
 * single sentence had to carry both and ended up carrying neither — the old
 * screen was one grey line in the middle of an empty page, and it read as the
 * app giving up rather than as a thing that failed for a reason.
 */
const ERROR_COPY = {
  en: {
    AI_REWRITE_NEEDS_FULL_TEXT: {
      title: 'There is no paper to read',
      body: 'The full text could not be loaded. It may be paywalled, or the source may be down.',
    },
    AI_AUTH_REQUIRED: {
      title: 'You need to sign in',
      body: 'AI summaries are a feature for signed-in accounts.',
    },
    AI_QUOTA_EXHAUSTED: {
      title: 'Today’s uses have run out',
      body: 'AI uses come back tomorrow. In the meantime, the original paper is still where it was.',
    },
    AI_QUOTA_EXHAUSTED_PROVIDER: {
      title: 'The service has used up today’s quota',
      body: 'The ceiling is the model provider’s, not yours: your own uses are untouched. It usually frees up before long.',
    },
    AI_NOT_CONFIGURED: {
      title: 'AI summaries are not available',
      body: 'This feature is not switched on here yet. It is not the paper’s fault.',
    },
    AI_TIMEOUT: {
      title: 'It took too long',
      body: 'The model stopped answering halfway through. Retrying usually does it.',
    },
    AI_BUSY: {
      title: 'The service is busy',
      body: 'Too many requests at once. Wait a moment and try again.',
    },
    AI_INVALID_PAPER: {
      title: 'This paper cannot be summarized',
      body: 'The PDF does not carry enough text to summarize. Usually a scan, or a one-page article.',
    },
    AI_INVALID_RESPONSE: {
      title: 'The model answered in another format',
      body: 'It replied, but not in a shape the reader can lay out. Retrying almost always fixes it.',
    },
    AI_EMPTY_RESPONSE: {
      title: 'The model returned nothing',
      body: 'Usually an oversized PDF, or a provider limit. Retrying is sometimes enough.',
    },
    AI_CANCELLED: {
      title: 'Rewrite cancelled',
      body: 'It stopped before any writing began.',
    },
    AI_REQUEST_TOO_LARGE: {
      title: 'This paper is too large to rewrite',
      body: 'It does not fit in a single request to the model. The original is still where it was.',
    },
    AI_INVALID_REQUEST_UPSTREAM: {
      title: 'The model refused this paper',
      body: 'Not a service failure: with this document the answer would be the same. Try another level, or the original.',
    },
    AI_UNAVAILABLE: {
      title: 'The paper could not be rewritten',
      body: 'Something broke between the reader and the model. Retrying usually does it.',
    },
    AI_SAVED_SUMMARY_READ_FAILED: {
      title: 'Could not check for a saved summary',
      body: 'No AI use was spent. Trying again checks once more, and writes a new summary only if none is saved.',
    },
  },
};

/**
 * Not a worker code. A rewrite written again that stops before the end replaces
 * nothing, in the account or the worker's cache, so the reader puts back the
 * summary it would have replaced and says why under it.
 */
const WRITE_AGAIN_INCOMPLETE = 'AI_WRITE_AGAIN_INCOMPLETE';

/**
 * A failed annotation is not a failed rewrite.
 *
 * The rail borrowed `ERROR_COPY` at first, and every string in there is about
 * the paper being rewritten — so asking the model about one sentence and having
 * it fail told the reader "the paper could not be rewritten", about a paper
 * sitting rewritten on the screen in front of them. Same codes, same tone, one
 * line each: the rail is a 320px column, not an error page.
 */
const ANNOTATION_ERROR_COPY = {
  en: {
    AI_NOT_CONFIGURED: 'Asking the AI is not available yet.',
    AI_AUTH_REQUIRED: 'Sign in to ask the AI.',
    AI_QUOTA_EXHAUSTED: 'Today’s AI uses have run out.',
    AI_BUSY: 'The service is busy. Try again in a moment.',
    AI_TIMEOUT: 'The explanation took too long. You can ask again.',
    AI_EMPTY_RESPONSE: 'The model returned nothing about this passage.',
    AI_INVALID_REQUEST: 'Select a little more text to ask about it.',
    AI_UNAVAILABLE: 'This passage could not be explained.',
  },
};

const ERROR_POSES = {
  AI_QUOTA_EXHAUSTED: 'thinking',
  AI_TIMEOUT: 'thinking',
  AI_BUSY: 'thinking',
  AI_CANCELLED: 'thinking',
  AI_SAVED_SUMMARY_READ_FAILED: 'thinking',
  AI_UNAVAILABLE: 'upset',
  AI_INVALID_RESPONSE: 'upset',
  AI_EMPTY_RESPONSE: 'upset',
  AI_AUTH_REQUIRED: 'lost',
  AI_NOT_CONFIGURED: 'lost',
  AI_INVALID_PAPER: 'lost',
  AI_REWRITE_NEEDS_FULL_TEXT: 'lost',
  AI_REQUEST_TOO_LARGE: 'lost',
  AI_INVALID_REQUEST_UPSTREAM: 'lost',
} as const;

/**
 * Codes where pressing the button again cannot possibly help — the allowance is
 * spent, there is no session, the feature is off, the PDF has no text. Offering
 * a retry there spends a click to reprint the same screen, which is worse than
 * offering nothing. `AI_REWRITE_NEEDS_FULL_TEXT` is deliberately absent: the
 * worker sends it both for a paywall and for a mirror that timed out, and the
 * second one is worth another go.
 */
const UNRETRYABLE_ERRORS = new Set([
  'AI_QUOTA_EXHAUSTED',
  'AI_AUTH_REQUIRED',
  'AI_NOT_CONFIGURED',
  'AI_INVALID_PAPER',
  // The paper does not shrink, and the model's no is deterministic.
  'AI_REQUEST_TOO_LARGE',
  'AI_INVALID_REQUEST_UPSTREAM',
]);

/**
 * How long the reveal needs before the flag that draws it can come off: the
 * last staggered paragraph starts at `MAX_STAGGER_STEPS × 70ms` and runs for
 * 620ms, plus a margin so the flag never disappears mid-wipe.
 */
const REVEAL_SETTLE_MS = 1_500;
/** Past this many paragraphs the stagger stops growing, or a long section would
 *  still be revealing itself when the next one lands. */
const MAX_STAGGER_STEPS = 6;

/** Uneven on purpose: five bars of equal length read as a table, not as prose,
 *  and the short last line is most of what makes a block look like a paragraph. */
/* Five lines fill a laptop's measure and leave the bottom half of a phone
   empty. The tail past the fifth is drawn for every screen and hidden again
   above 640px, so the desktop ghost is the exact block it always was. */
const GHOST_LINES = Object.freeze([
  '100%', '97%', '99%', '93%', '61%',
  '100%', '96%', '98%', '91%', '58%',
]);

/*
 * The reader's own entrance and exit, the floating chrome a beat behind, are
 * CSS, on the `[data-open]` / `[data-closed]` attributes the Base UI Dialog
 * sets (see `.rd[data-open]` in paper-reader.css).
 */

/**
 * The panel's own coming and going, independent of the reader's.
 *
 * Asymmetric on purpose: arriving is an offer and takes its time, leaving is an
 * answer and should be out of the way before you notice. The transitions live
 * inside each target rather than on the element, which is what lets the two
 * directions differ at all.
 *
 * Passed to `animate` as objects, never as variant labels, so the panel animates
 * whenever its own state changes and nothing above it can override that.
 */
/**
 * Turns a DOM selection into an anchor in the paragraph's *source*.
 *
 * `selection.toString()` cannot do this once maths is involved. KaTeX renders
 * each formula twice — a visual copy and a clipped MathML copy — so the browser
 * hands back `x2x^2x2` for a `$x^2$` the source spells with dollars and a caret,
 * and the quote matches nothing on the way back. What does survive is where the
 * selection starts and ends, which every rendered run carries in `data-start` /
 * `data-end`. Maths is taken whole: there is no offset inside `x²` that means
 * anything in `$x^2$`.
 */
function anchorFromSelection(range: Range | null, paragraphNode: HTMLElement | null, paragraphText: string, minimum = HIGHLIGHT_MIN_QUOTE_LENGTH) {
  if (!range || !paragraphNode) return null;
  const normalizedParagraph = normalizeLatexText(paragraphText);
  let start = Infinity;
  let end = -Infinity;

  for (const node of paragraphNode.querySelectorAll<HTMLElement>('[data-start]')) {
    if (!range.intersectsNode(node)) continue;
    const nodeStart = Number(node.dataset.start);
    const nodeEnd = Number(node.dataset.end);
    if (!Number.isFinite(nodeStart) || !Number.isFinite(nodeEnd)) continue;

    if (node.dataset.math !== undefined) {
      start = Math.min(start, nodeStart);
      end = Math.max(end, nodeEnd);
      continue;
    }

    // A text run holds exactly one text node, and its characters follow the
    // normalized source in order — one for one except where `displayProse`
    // painted a `\%` as a single `%` — so the range's own offsets refine the
    // ends once walked back through the escapes.
    const textNode = node.firstChild;
    const length = nodeEnd - nodeStart;
    const runSource = normalizedParagraph.slice(nodeStart, nodeEnd);
    const from = range.startContainer === textNode ? proseSourceOffset(runSource, range.startOffset) : 0;
    const to = range.endContainer === textNode ? proseSourceOffset(runSource, range.endOffset) : length;
    start = Math.min(start, nodeStart + from);
    end = Math.max(end, nodeStart + to);
  }

  if (!Number.isFinite(start) || end <= start) return null;
  const built = buildRangeAnchor(paragraphText, start, end, minimum);
  // Offsets travel alongside the quote so a re-entry guard can tell two
  // identical substrings in the same paragraph apart — the quote alone cannot.
  if (!built) return null;
  const text = normalizedParagraph.slice(start, end).trim();
  const occurrence = occurrenceBefore(normalizedParagraph, text, start);
  return { ...built, start, end, occurrence, text };
}

function selectionError(selection: PassageSelection) {
  if (selection.quote.length < HIGHLIGHT_MIN_QUOTE_LENGTH) {
    return `Select at least ${HIGHLIGHT_MIN_QUOTE_LENGTH} characters in the first paragraph to save or ask AI. You can still copy this passage.`;
  }
  if ((selection.occurrence ?? 0) > MAX_SUMMARY_OCCURRENCE) return 'This passage repeats too often. Include more of the sentence to identify it.';
}

const KIND_LABELS = {
  en: { abstract: 'Abstract', intro: 'Introduction', background: 'Background', methods: 'Methods', results: 'Results', discussion: 'Discussion', conclusion: 'Conclusion', other: 'Section' },
};

function InfoTag({ className, info, children }: { className: string; info: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger render={<button type="button" className={className} />}>{children}</PopoverTrigger>
      <PopoverContent side="bottom" align="start" className="rd-info-pop">
        <p>{info}</p>
      </PopoverContent>
    </Popover>
  );
}

function JournalLink({ journal, onClose, onLeave }: {
  journal: NonNullable<ReturnType<typeof journalExplorerLink>>;
  onClose: () => void;
  onLeave?: (then: () => void) => void;
}) {
  const navigate = useNavigate();
  return <Link to={journal.path} className="rd-tag rd-tag--link" onClick={(event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (onLeave) {
      event.preventDefault();
      onLeave(() => { void navigate(journal.path); });
    } else onClose();
  }}>{journal.name}</Link>;
}

export default function PaperReader({ paper, card, onClose, closeRef = null, initialLevel, embedded = false, onLeave }: PaperReaderProps) {
  const { paper: readerPaper, settled: institutionsSettled } = useReaderInstitutions(paper, !embedded);
  const { user, readingPreferences } = useAuth();
  const uid = user?.uid;
  const { trackEvent, consent } = useAnalyticsConsent();
  const prefersReducedMotion = useReducedMotion();
  const desktop = isDesktop();
  const menu = useDesktopMenu();
  const session = useContext(AgentSessionContext);
  const navigate = useNavigate();
  const [selectionMenu, setSelectionMenu] = useState(false);
  const passageEditor = useRef<PassageEditorHandle>(null);
  const copy = COPY.en;
  const kindLabels = KIND_LABELS.en;
  // One shared id: every paragraph's `aria-describedby` on the keyboard
  // route points at the same hidden sentence rather than each rendering its
  // own copy of it.
  const paragraphHintId = useId();

  const [level, setLevel] = useState(() => initialLevel ?? readingPreferences.aiExplanationLevel);
  const [sections, setSections] = useState<RewriteSection[]>([]);
  const [revealingSections, setRevealingSections] = useState<Set<RewriteSection>>(() => new Set());
  const [meta, setMeta] = useState<ClientRewriteMeta | null>(null);
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState<Pick<PaperRewriteError, 'code' | 'quota'> | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const notesWidthStyle = useNotesWidthStyle();
  const [aiNotesOnly, setAiNotesOnly] = useState(false);
  // Set when a mouse-up turned the selection into a pending passage (pickSelection), so the
  // click that follows it does not open the notes and close the editor that just opened.
  const selectionTaken = useRef<number | null>(null);
  const contextPress = useRef(false);
  // The passage while its handles are dragged; it becomes the pending one when they are let go.
  const [draggedRange, setDraggedRange] = useState<Range | null>(null);
  const [showAiMarks, setShowAiMarks] = useState(true);
  /**
   * The day's AI allowance, read without spending any of it. `meta.remainingUses`
   * only exists once a rewrite is under way — after it has already cost a use,
   * and never on a cache hit or a failure — so the reader asks for the number
   * itself and then keeps it up to date from whatever the stream reports.
   */
  const [seededQuota] = useState(() => lastKnownAIUses(uid));
  const quota = useSyncExternalStore(subscribeAIUses, () => lastKnownAIUses(uid));
  const [stage, setStage] = useState('source');
  const abortRef = useRef<AbortController | null>(null);
  // The reader's own scroll container, so a touch selection outside it (e.g.
  // in a dialog rendered elsewhere in the tree) is never mistaken for one of
  // its paragraphs.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const scrollRefCallback = useCallback((element: HTMLDivElement | null) => {
    scrollRef.current = element;
    setScrollElement(element);
  }, []);
  /**
   * The rewrite this reader has already asked for, keyed the way the rewrite
   * cache keys itself. The object arriving as `paper` is rebuilt upstream when
   * the open-access copy resolves (`readablePaper` in PaperCard), and until this
   * ref existed that new identity re-ran the effect below: the sections already
   * streamed were thrown away, the reader dropped back to `streaming`, and a
   * second of the ten daily uses went on the very same paper.
   */
  const requestedRewriteRef = useRef('');
  /**
   * The reader closes itself and only then tells the card.
   *
   * The card mounts it as `{showReader && createPortal(…)}`, so calling
   * `onClose` deletes the node in the same commit. Owning `open` here means
   * the Base UI Dialog gets to play its leave first — it holds the node until
   * the `[data-closed]` animation ends — and `onOpenChangeComplete(false)` is
   * the one moment the card is told. The card keeps its one-line mount.
   */
  const afterClose = useRef<(() => void) | null>(null);
  const { open, requestClose: closeDialog } = usePopupOpenOnMount(desktop && !embedded);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  useReaderMotion(open, popup, desktop && !embedded);
  // Inside the viewer there is no dialog of its own to play a leave: closing is the viewer's.
  const requestClose = useCallback(() => (embedded ? onClose() : closeDialog()), [embedded, onClose, closeDialog]);
  const readerOpenTracked = useRef(false);
  useEffect(() => {
    if (readerOpenTracked.current) return;
    readerOpenTracked.current = true;
    void trackEvent('reader_open', { surface: 'reader' });
  }, [trackEvent]);
  /**
   * The one way out, published for the browser's Back button.
   *
   * The card arms `useOverlayHistory` with whatever this ref holds, so Back
   * ends up in `requestClose` — the same function the X, Escape and
   * `onOpenChange(false)` already travel through — instead of deleting this
   * node with `open` still true, which would cut the leave short and leave
   * Base UI's scroll lock and `inert` sitting on the page behind it, with
   * nothing left to unwind them (use-overlay-history.ts).
   * `useImperativeHandle` rather than a hand-written `closeRef.current = …`:
   * it publishes in the layout phase, before the frame the card arms on, and
   * clears itself on unmount — and a prop is not ours to mutate by hand.
   */
  useImperativeHandle(closeRef, () => requestClose, [requestClose]);
  const readerClose = useReaderClose(requestClose);
  // Where focus lands on open: the way back, as it always was
  // (`data-dialog-initial-focus`, now the popup's `initialFocus`).
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  // Where focus goes when "Write it again" takes its own button off the page.
  const titleRef = useRef<HTMLHeadingElement | null>(null);

  const supportsRewrite = canRewritePaper(paper);
  const paperId = paper?.id || paper?.doi || paper?.arxivId || '';
  const agentPaper = desktop && uid && paperId && paper.title ? { ...paper, id: paperId, title: paper.title } : null;
  const agentSession = agentPaper ? session : null;
  // The journal's name opens its Explorer page (ENG-123).
  const journal = journalExplorerLink(paper);
  const acceptedAt = acceptedConferenceText(paper);

  const load = useCallback(async (targetLevel: string, {
    force = false,
    // The summary on screen when the reader asked to write it again. It is
    // still the saved one until a complete new rewrite replaces it, so a
    // request that fails or stops before the end puts it back instead of an
    // error page or a partial paper.
    rewriteOf = null as { sections: RewriteSection[]; meta: ClientRewriteMeta } | null,
  } = {}) => {
    const regenerate = Boolean(rewriteOf);
    setRevealingSections(new Set());
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = performance.now();

    // A cached level swaps in without a loading state at all.
    const cached = !force && !regenerate && getCachedRewrite(paper, targetLevel, 'en');
    if (cached) {
      setSections(cached.sections);
      setMeta({ ...cached.meta, cached: true });
      setStatus('ready');
      setError(null);
      void trackEvent('paper_rewrite_result', {
        level: targetLevel, surface: 'reader', result: 'success', cached: true, duration_ms: performance.now() - startedAt,
      });
      return;
    }

    setSections([]);
    setMeta(null);
    setError(null);
    setStage('source');
    setStatus('streaming');
    // A copy replayed from the account or the worker's cache arrives whole.
    let replayed = false;
    // A summary saved in the account comes back without a Worker request, so
    // its result is cached. A Worker cache replay was still a request.
    let requested = false;

    try {
      const result = await rewritePaper(paper, targetLevel, {
        language: 'en',
        force,
        regenerate,
        uid,
        signal: controller.signal,
        // Counted when the request leaves rather than when loading starts: a
        // summary saved in the account never reaches the worker and spends
        // nothing, and a retry, which does spend a use, is still counted.
        onRequest: () => {
          requested = true;
          setStage('source');
          void trackEvent('paper_rewrite', { level: targetLevel, surface: 'reader', paper_id: paper.id });
        },
        onMeta: (nextMeta) => {
          replayed = nextMeta.cached === true;
          setMeta(nextMeta);
          // The reservation has already happened by the time this arrives, so it
          // is the freshest count there is — fresher than what the reader asked
          // for when it opened.
          if (uid && typeof nextMeta.remainingUses === 'number') noteAIUsesLeft(uid, nextMeta.remainingUses);
        },
        // `reveal` is what separates a section that was just written from one
        // that was already there. Only the fresh one gets the wipe; a cached
        // rewrite arrives all at once and must not stage a whole paper's worth
        // of animation nobody asked to watch.
        onSection: (section) => {
          setSections(current => [...current, section]);
          if (!replayed) setRevealingSections(current => new Set([...current, section]));
        },
        onProgress: ({ stage: nextStage }) => setStage(nextStage),
      });
      void trackEvent('paper_rewrite_result', {
        level: targetLevel, surface: 'reader', result: result.incomplete ? 'incomplete' : 'success',
        cached: !requested, duration_ms: performance.now() - startedAt,
      });
      if (result.incomplete && rewriteOf) {
        setSections(rewriteOf.sections);
        setMeta(rewriteOf.meta);
        setError({ code: WRITE_AGAIN_INCOMPLETE, quota: null });
        setStatus('ready');
        return;
      }
      setStatus(result.incomplete ? 'incomplete' : 'ready');
    } catch (caught) {
      void trackEvent('paper_rewrite_result', {
        level: targetLevel, surface: 'reader', result: controller.signal.aborted ? 'cancelled' : 'error',
        cached: false, duration_ms: performance.now() - startedAt,
        error_code: caught instanceof PaperRewriteError ? caught.code : 'AI_UNAVAILABLE',
      });
      if (caught instanceof PaperRewriteError && caught.code === 'AI_CANCELLED') return;
      if (caught instanceof PaperRewriteError && caught.code === 'AI_QUOTA_EXHAUSTED') {
        void trackEvent('ai_limit_reached', { feature: 'rewrite', scope: caught.quota?.scope });
      }
      // The whole error, not only its code: `quota.scope` is what tells the
      // reader's own ceiling from the provider's, and those need opposite advice.
      setError(caught instanceof PaperRewriteError
        ? { code: caught.code, quota: caught.quota }
        : { code: 'AI_UNAVAILABLE', quota: null });
      if (rewriteOf) {
        setSections(rewriteOf.sections);
        setMeta(rewriteOf.meta);
        setStatus('ready');
      } else {
        setStatus('error');
      }
      // Most failures hand the use back, and the worker does it after the count
      // on the `meta` line was already sent. Re-reading is the only way the chip
      // can show the refund rather than a use the reader never actually spent.
      // Without a request, as when the saved summary could not be read, there
      // is nothing to refund.
      if (requested && uid) void refreshAIUses(uid, controller.signal);
    }
  }, [paper, trackEvent, uid]);

  useEffect(() => {
    // The two ways the PDF can change are not the same thing. Going from no
    // readable PDF to one is a request that never happened, and the gate below
    // holds the key unclaimed until then, so it fires the moment the open-access
    // copy produces a URL. One readable PDF swapping for a better one is not:
    // the key ignores `pdfUrl`, so that re-run recognises its own request and
    // leaves the stream in flight alone.
    if (!supportsRewrite) return undefined;
    const requestKey = rewriteCacheKey(paper, level, 'en');
    if (requestedRewriteRef.current === requestKey) return undefined;
    // Deferred so the request starts after this render commits. The key is
    // claimed inside the timer rather than before it: an effect torn down
    // before its timer fires has requested nothing, and must leave the rewrite
    // pending, not swallowed.
    const timerId = setTimeout(() => {
      requestedRewriteRef.current = requestKey;
      void load(level);
    }, 0);
    return () => clearTimeout(timerId);
  }, [level, load, paper, supportsRewrite]);

  useEffect(() => () => abortRef.current?.abort(), []);

  /**
   * The feed behind an open reader is invisible and still expensive.
   *
   * `.rd` is opaque and covers the viewport, but the feed underneath stays in
   * the layout tree, so every style recalculation walks it as well — measured
   * at 8.5ms with it and 3.9ms without, on a 2900-element page. That matters
   * far more than it sounds: framer-motion animates by writing inline styles
   * every frame, so each of those frames was paying for a document nobody could
   * see, and 8.5ms of recalculation does not fit in a 16.7ms frame alongside
   * paint. `content-visibility: hidden` skips the subtree's layout while
   * preserving its rendering state — the feed's scroll position survives, which
   * `display: none` would have thrown away.
   *
   * Delayed until the entrance has finished, and dropped the instant the exit
   * begins: the reader grows out of the card behind it and collapses back into
   * it, and that card has to be there for both.
   */
  const [settled, setSettled] = useState(false);
  // Derived, not cleared: closing has to lift the cover in the same commit that
  // starts the exit, and a setState in an effect would arrive a render late —
  // one frame of the reader shrinking over a page with no feed behind it.
  const coversFeed = open && settled;

  useEffect(() => {
    if (!open) return undefined;
    const timer = setTimeout(() => setSettled(true), prefersReducedMotion ? 140 : 380);
    return () => clearTimeout(timer);
  }, [open, prefersReducedMotion]);

  // Time with the reader on screen, sent when it closes (reader-time.ts).
  // Keyed on the paper's identity: a new object for the same paper is not a
  // second reading. A change of consent or account while open drops it:
  // `consent` and `uid` drop it at once, and `analyticsSessionContext` checks
  // again at each send.
  const reportReaderTime = useEffectEvent((seconds: number, id: string, stillValid: () => boolean) => {
    void trackEvent('reader_time', { level, seconds, paper_id: id }, stillValid);
  });
  const readerTimeRef = useRef<ReturnType<typeof startReaderTime> | null>(null);
  useEffect(() => {
    readerTimeRef.current?.check();
  }, [consent, uid]);
  useEffect(() => {
    const session = startReaderTime({
      now: Date.now,
      visibility: documentVisibility,
      context: analyticsSessionContext,
      send: (seconds, stillValid) => reportReaderTime(seconds, paperId, stillValid),
    });
    readerTimeRef.current = session;
    return () => {
      session.stop();
      readerTimeRef.current = null;
    };
  }, [paperId]);

  useEffect(() => {
    if (!coversFeed) return undefined;
    document.body.setAttribute('data-reader-open', '');
    return () => document.body.removeAttribute('data-reader-open');
  }, [coversFeed]);

  /**
   * Takes the reveal flag back off once the wipe has finished. The mask that
   * draws it stays on the paragraph for as long as the flag does, and a mask is
   * a rasterised layer: leaving one on every paragraph of a long rewrite costs
   * memory and softens the type on some GPUs for an effect that is over.
   */
  useEffect(() => {
    if (revealingSections.size === 0) return undefined;
    const timerId = setTimeout(() => setRevealingSections(new Set()), REVEAL_SETTLE_MS);
    return () => clearTimeout(timerId);
  }, [revealingSections]);

  useEffect(() => {
    if (!uid) return undefined;
    const controller = new AbortController();
    void refreshAIUses(uid, controller.signal);
    return () => controller.abort();
  }, [uid]);

  const touch = useMemo(() => {
    try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; }
  }, []);

  const annotations = usePassageAnnotations({
    uid,
    paper,
    paperId,
    level,
    language: 'en',
    trackEvent,
  });

  const { begin: beginAnnotation } = annotations;
  const { stage: readerStage, agent, toggleAgent, showAgent, settleAgentColumn, changeNotesOpen } = useReaderAgentPanel({
    panelId: AGENT_PANEL_ID, topbar: popup, shortcut: Boolean(agentSession && open),
    notesOpen,
    onNotesChange: next => {
      if (!next) setPicked(null);
      setNotesOpen(next);
    },
  });
  const stageStyle = agentSession
    ? { ...notesWidthStyle, '--agent-user-w': `${agentSession.settings.panelWidth}px` } as CSSProperties
    : notesWidthStyle;
  const [annotationOrigin, setAnnotationOrigin] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<{ passage: PassageAnnotation; anchor: HTMLElement; origin: HTMLElement; afterDelete?: HTMLElement | null } | null>(null);
  const editing = actions && annotations.annotations.find(item => item.id === actions.passage.id);
  const [failedNote, setFailedNote] = useState<{ note: string; color: HighlightColor } | null>(null);
  const dismissPassage = () => {
    setDraggedRange(null);
    setFailedNote(null);
    annotations.dismiss();
  };

  const outlineItems = useMemo(() => sections.map((section, index) => ({
    target: outlineTarget(index),
    depth: 0,
    title: section.heading || section.originalHeading?.trim() || kindLabels[section.kind as keyof typeof kindLabels] || kindLabels.other,
  })), [sections, kindLabels]);
  const outline = useOutlineActive(outlineItems, scrollElement);
  const [titleInView, setTitleInView] = useState(true);
  useEffect(() => {
    const title = titleRef.current;
    if (!scrollElement || !title) return;
    const observer = new IntersectionObserver(([entry]) => setTitleInView(entry.intersectionRatio >= 0.99), { root: scrollElement, threshold: [0, 0.99] });
    observer.observe(title);
    return () => observer.disconnect();
  }, [scrollElement]);

  /**
   * A selection stops being a selection and becomes a decision.
   *
   * Everything the three outcomes could need is captured here, in one go, at
   * the moment the selection is decided (mouse-up, raised by the document
   * listener below): the quote, where it is
   * anchored, the paragraph around it (the model cannot explain "that
   * quantity" without the sentence that named it), and the rectangle to hang
   * the menu off. Capturing it all up front is what lets the browser's own
   * selection be cleared immediately — the reader paints its own provisional
   * mark instead, so the highlight you are deciding about is one you can
   * already see.
   */
  const summaryAnchor = useCallback((
    range: Range,
    sectionId: string,
    paragraphIndex: number,
    paragraphText: string,
    paragraphNode: HTMLElement,
    end?: { paragraphIndex: number; text: string; node: HTMLElement; between: string[] },
  ): PassageSelection | null => {
    if (!uid) return null;
    // Offsets first, the selected string only as a fallback: the string is
    // wrong wherever the selection touched a formula, but it is still the right
    // answer for anything the offset walk could not map.
    const mapped = anchorFromSelection(range, paragraphNode, paragraphText, end ? 1 : HIGHLIGHT_MIN_QUOTE_LENGTH);
    const anchor = mapped ?? (paragraphNode.contains(range.commonAncestorContainer) ? buildSelectionAnchor(range.toString()) : null);
    if (!anchor) return null;
    const endAnchor = end ? anchorFromSelection(range, end.node, end.text, 1) : null;
    if (end && !endAnchor) return null;
    const spans = end && endAnchor ? { end, endAnchor } : null;
    const rect = range.getBoundingClientRect();
    return {
      sectionId,
      paragraphIndex,
      quote: anchor.quote,
      quoteStart: mapped?.start,
      quoteEnd: mapped?.end,
      ...(!spans && mapped ? { occurrence: mapped.occurrence, text: mapped.text } : {}),
      ...(spans ? {
        endParagraphIndex: spans.end.paragraphIndex,
        endQuote: spans.endAnchor.quote,
        text: [mapped?.text ?? passageQuote(anchor), ...spans.end.between.map(normalizeLatexText), spans.endAnchor.text].join('\n\n'),
      } : {}),
      context: spans ? [paragraphText, ...spans.end.between, spans.end.text].join('\n\n') : paragraphText,
      anchor: passageEditorAnchor(paragraphNode, rect),
    };
  }, [uid]);

  /** The source text of a paragraph, by the ids its `<p>` carries. */
  const paragraphTextFor = useCallback((sectionId: string | undefined, paragraphIndex: number) => {
    const section = sections.find(item => String(item.id) === String(sectionId));
    const text = section?.paragraphs?.[paragraphIndex];
    return typeof text === 'string' ? text : null;
  }, [sections]);

  // A font command may be literal in its paragraph even if the quote alone
  // would unwrap it. Copy and validate the same ranges the reader paints.
  const highlightText = (passage: PassageSelection & { level: string }) => {
    const segments = passageSegments(passage, passage.level === level ? paragraphTextFor : undefined);
    if (segments.length !== (passage.endParagraphIndex ?? passage.paragraphIndex) - passage.paragraphIndex + 1) return null;
    if (passage.level !== level) return segments.map(segment => passageQuote(segment)).join('\n\n');
    const words: string[] = [];
    for (const { paragraphIndex, quote } of segments) {
      const text = paragraphTextFor(passage.sectionId, paragraphIndex);
      if (!text) return null;
      const edge = !passage.endQuote ? undefined : paragraphIndex === passage.paragraphIndex ? 'suffix' : 'prefix';
      const [range] = resolveHighlightRanges(text, [{ quote, edge, occurrence: edge ? undefined : passage.occurrence ?? 0 }]);
      if (!range) return null;
      words.push(normalizeLatexText(text).slice(range.start, range.end));
    }
    return words.join('\n\n');
  };

  const annotateParagraph = (paragraph: HTMLElement) => {
    const sectionId = paragraph.dataset.section!;
    const paragraphIndex = Number(paragraph.dataset.paragraph);
    const paragraphText = paragraphTextFor(sectionId, paragraphIndex);
    if (paragraphText === null) return false;
    const normalized = normalizeLatexText(paragraphText);
    const anchor = buildRangeAnchor(paragraphText, 0, normalized.length);
    if (!anchor) return false;
    const rect = paragraph.getBoundingClientRect();
    setFailedNote(null);
    setAnnotationOrigin(paragraph);
    setActions(null);
    beginAnnotation({
      sectionId,
      paragraphIndex,
      quote: anchor.quote,
      text: normalized.trim(),
      quoteStart: 0,
      quoteEnd: normalized.length,
      context: paragraphText,
      anchor: passageEditorAnchor(paragraph, rect),
    });
    return true;
  };

  // Read the selection itself. A drag can end on a margin or a heading,
  // outside either paragraph, so mouseup belongs to the document.
  const selectionFromRange = useCallback((native: Range) => {
    if (!scrollRef.current?.contains(native.commonAncestorContainer)) return null;
    const range = summaryTextRange(native);
    if (!range) return null;
    const paragraph = paragraphAround(range.startContainer);
    const last = paragraphAround(range.endContainer);
    // Headings and passages across sections have no summary anchor. Keep native Copy.
    if (!paragraph || !last || last.dataset.section !== paragraph.dataset.section) return null;
    const sectionId = paragraph.dataset.section!;
    const paragraphIndex = Number(paragraph.dataset.paragraph);
    const text = paragraphTextFor(sectionId, paragraphIndex);
    if (text === null) return null;
    if (last === paragraph) return summaryAnchor(range, sectionId, paragraphIndex, text, paragraph);
    const lastIndex = Number(last.dataset.paragraph);
    const lastText = paragraphTextFor(sectionId, lastIndex);
    if (lastText === null) return null;
    const between = [];
    for (let index = paragraphIndex + 1; index < lastIndex; index += 1) between.push(paragraphTextFor(sectionId, index) ?? '');
    return summaryAnchor(range, sectionId, paragraphIndex, text, paragraph, { paragraphIndex: lastIndex, text: lastText, node: last, between });
  }, [summaryAnchor, paragraphTextFor]);
  const annotateRange = useCallback((range: Range) => {
    const selection = selectionFromRange(range);
    if (!selection) return false;
    setFailedNote(null);
    setAnnotationOrigin(desktop ? selection.anchor?.contextElement ?? null : null);
    beginAnnotation(selection);
    return true;
  }, [desktop, beginAnnotation, selectionFromRange]);
  const pickSelection = useCallback((event?: MouseEvent) => {
    if (event && (event.button !== 0 || (desktop && (event.ctrlKey || contextPress.current || annotations.pending || editing)))) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    if (!annotateRange(selection.getRangeAt(0))) return;
    // The editor takes the selection's place, and the click this mouse-up is about to
    // fire belongs to the selection, not to a mark under it.
    selection.removeAllRanges();
    selectionTaken.current = event?.timeStamp ?? null;
  }, [annotateRange, annotations.pending, desktop, editing]);
  useEffect(() => {
    if (touch) return undefined;
    document.addEventListener('mouseup', pickSelection);
    return () => document.removeEventListener('mouseup', pickSelection);
  }, [pickSelection, touch]);

  const [touchRange, setTouchRange] = useState<Range | null>(null);
  const waitsForTouch = touch && Boolean(uid) && !annotations.pending;
  useEffect(() => {
    if (!waitsForTouch) return undefined;
    const read = () => {
      const selection = window.getSelection();
      const range = selection && !selection.isCollapsed && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      const inText = range && scrollRef.current?.contains(range.commonAncestorContainer)
        && (paragraphAround(range.startContainer) || paragraphAround(range.endContainer))
        && selection!.toString().trim().length >= HIGHLIGHT_MIN_QUOTE_LENGTH;
      setTouchRange(inText ? range.cloneRange() : null);
    };
    let timer = 0;
    const later = () => { clearTimeout(timer); timer = window.setTimeout(read, SELECTION_SETTLE_MS); };
    document.addEventListener('selectionchange', later);
    return () => { clearTimeout(timer); document.removeEventListener('selectionchange', later); };
  }, [waitsForTouch]);
  const highlightTouchSelection = () => {
    if (!touchRange) return;
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(touchRange);
    setTouchRange(null);
    pickSelection();
  };

  const sectionOrder = useMemo(() => buildSectionOrder(sections), [sections]);
  const orderedAnnotations = useMemo(
    () => sortAnnotations(annotations.annotations.filter(item => desktop ? item.level === level : item.level !== FULL_TEXT_LEVEL), sectionOrder),
    [annotations.annotations, desktop, level, sectionOrder],
  );
  // The highlight the reader clicked, as in the viewer: it opens the notes at its entry.
  // Derived against the list, so a deleted one simply drops out.
  const activeNote = orderedAnnotations.some(item => item.id === picked) ? picked : null;
  const highlightAt = (target: Element) => {
    const mark = target.closest<HTMLElement>('[data-highlight-id]');
    if (!mark || (mark.classList.contains('rd-mark--ai') && !showAiMarks)) return null;
    const passage = orderedAnnotations.find(item => item.id === mark.dataset.highlightId);
    return passage ? { mark, passage } : null;
  };
  const showInNotes = (passage: PassageAnnotation, mark?: HTMLElement, focus = false) => {
    setPicked(passage.id);
    if (desktop && !isModelHighlight(passage, desktop)) setAiNotesOnly(false);
    changeNotesOpen(true);
    requestAnimationFrame(() => {
      if (focus || window.matchMedia('(max-width: 719px)').matches) {
        const panel = readerStage.current?.querySelector('#reader-notes:not([inert])');
        const target = panel?.querySelector<HTMLElement>(`[data-passage-id="${CSS.escape(passage.id)}"] .vn-goto`);
        (target ?? panel?.querySelector<HTMLElement>('.vn-side-title'))?.focus({ preventScroll: true });
      } else mark?.closest('[data-passage]')?.scrollIntoView({ block: 'nearest' });
    });
  };

  const askAgent = (selected: PassageSelection, question: string, pointer: boolean, range?: Range) => {
    if (!agentSession || !agentPaper || agentSession.running) return false;
    const { sectionId, paragraphIndex, quote, endParagraphIndex, endQuote } = selected;
    const text = selected.text ?? passageQuote(selected);
    const passage: AgentPassage = {
      sectionId, quote, buildId: null,
      ...(selected.occurrence && { occurrence: selected.occurrence }),
      summary: { level, paragraphIndex, ...(endParagraphIndex !== undefined && { endParagraphIndex }) },
      ...(endQuote && { endQuote }), ...(text !== quote && { text }),
    };
    const prompt = question.trim() || 'Explain this passage from the summary.';
    if (passagePrompt(prompt, passage).length > AGENT_PROMPT_MAX_CHARS) {
      toastError('Select a shorter passage or ask a shorter question.');
      return false;
    }
    const unavailable = agentAvailability(agentSession.agents, agentSession.agent);
    if (unavailable) {
      toastError(unavailable.lock || unavailable.title);
      return false;
    }
    const turn: AgentTurnPaper = {
      key: agentPaperKey(agentPaper), publicKey: getPaperKey(agentPaper), title: agentPaper.title,
      summaryLevel: level,
      file: paperMarkdown({ title: agentPaper.title, abstract: agentPaper.abstract, doc: null, abstractShown: false }),
    };
    showAgent(pointer, !agent.open && scrollElement ? pendingRange(scrollElement) ?? range : null);
    window.getSelection()?.removeAllRanges();
    dismissPassage();
    agentSession.showBeside(turn.key);
    agentSession.send(prompt, turn, { passage });
    return true;
  };
  // A passage taken to the chat waits there for the reader's own question, as in Text.
  const [discussed, setDiscussed] = useState<{ selection: PassageSelection; quote: string; owner: string } | null>(null);
  const discussOwner = JSON.stringify([agentPaper && agentPaperKey(agentPaper), level]);
  const discuss = (selected: PassageSelection, pointer: boolean, range?: Range) => {
    if (!agentSession || !agentPaper) return false;
    // The editor's anchor is a live DOM range, which is not part of a chat.
    setDiscussed({ selection: { ...selected, anchor: undefined }, quote: selected.text ?? passageQuote(selected), owner: discussOwner });
    showAgent(pointer, !agent.open && scrollElement ? pendingRange(scrollElement) ?? range : null);
    window.getSelection()?.removeAllRanges();
    dismissPassage();
    agentSession.showBeside(agentPaperKey(agentPaper));
    return true;
  };
  const discussing = discussed?.owner === discussOwner ? discussed : null;
  /** Runs on the attached passage, unless a new summary has replaced its words. */
  const onDiscussed = (act: (selection: PassageSelection) => boolean, keepDraft?: boolean) => {
    if (!discussing || highlightText({ ...discussing.selection, level }) !== discussing.quote) {
      toastError('This passage has changed. Select it again.');
      return false;
    }
    const done = act(discussing.selection);
    if (done && !keepDraft) setDiscussed(null);
    return done;
  };
  const saveAnswer = async (passage: AgentPassage, note: string, previous: PassageAnnotation | null) => {
    const { summary } = passage;
    if (!summary || summary.level !== level) return;
    const selection = { ...passage, ...summary };
    // A regenerated summary can keep the same section and paragraph numbers.
    if (highlightText(selection) !== (passage.text ?? passage.quote)) {
      toastError('This passage has changed. Select it again to add a note.');
      return;
    }
    const startedAt = actionStart();
    const { saved, failed, message } = await annotations.saveAnswer(selection, note, previous);
    if (saved) toastForAccount(startedAt, 'Note saved', { type: 'success' });
    else if (failed) toastError(message ?? SAVE_ERROR, { startedAt });
  };

  // As in the viewer: a passage over the reader's own highlights in its paragraph replaces
  // them, keeping their notes.
  const saveAnnotation = async (note: string, color: HighlightColor, native?: PassageSelection) => {
    const startedAt = actionStart();
    const passage = native ?? annotations.pending;
    let overlaps: PassageAnnotation[] = [];
    if (passage && !passage.endQuote && passage.quoteStart !== undefined && passage.quoteEnd !== undefined) {
      const { sectionId, paragraphIndex, quoteStart, quoteEnd } = passage;
      const candidates = orderedAnnotations.filter(item => item.kind === 'user' && item.level === level && !item.endQuote
        && item.sectionId === sectionId && item.paragraphIndex === paragraphIndex);
      // Compare the selection with the same ranges the reader paints, including repeated and formatted words.
      const ranges = resolveHighlightRanges(paragraphTextFor(sectionId, paragraphIndex),
        candidates.map(({ id, quote, occurrence }) => ({ id, quote, occurrence: occurrence ?? 0 })));
      const covered = new Set(ranges.filter(range => range.start < quoteEnd && quoteStart < range.end).map(range => range.id));
      overlaps = candidates.filter(item => covered.has(item.id));
    }
    // As in the viewer: the mark is on the page before its write is answered, and the focus
    // goes back then, while it is still this passage's to give.
    const shown = () => {
      if (native) {
        window.getSelection()?.removeAllRanges();
        setAnnotationOrigin(native.anchor?.contextElement ?? null);
      }
      setFailedNote(null);
      (native?.anchor?.contextElement ?? annotationOrigin)?.focus({ preventScroll: true });
    };
    const edit = { selected: native, overlaps, onLateSave: () => {
      setFailedNote(null);
      passageEditor.current?.finishSave(note, color);
    } };
    const { saved, failed, message } = note
      ? await annotations.saveNote(note, color, shown, edit)
      : await annotations.highlight(color, shown, edit);
    if (message) { toastError(message, { startedAt }); return; }
    if (saved) {
      if (desktop) toastForAccount(startedAt, note ? 'Note saved' : 'Highlight saved', { type: 'success' });
      return;
    }
    // As in the viewer: the editor that reopened on this passage says so itself; another
    // passage's editor is left alone and a notice says what was lost.
    if (failed === 'reopened') setFailedNote({ note, color });
    else if (failed === 'elsewhere') toastError(SAVE_ERROR, { startedAt });
  };

  const removeAnnotation = async (passage: PassageAnnotation) => {
    const startedAt = actionStart();
    const removed = await annotations.remove(passage);
    if (removed !== true) toastError(deleteError(removed), { startedAt });
    else if (desktop) toastForAccount(startedAt, 'Highlight deleted', { type: 'success' });
  };

  const openPassageMenu = (event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>) => {
    const key = 'key' in event;
    if (key && event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
    const target = event.target;
    if (!(target instanceof Element) || !scrollElement?.contains(target) || target.closest('button:not(.vn-handle), a, input, textarea, .vn-pop-positioner')) return;
    if (editing) { event.preventDefault(); return; }
    // A Control-click can end with an unmodified mouseup and click. Neither is a selection.
    contextPress.current = !key;
    let pending = annotations.pending;
    if (pending && !key && !target.closest('.rd-mark--pending, .vn-handle')) {
      const current = pendingRange(scrollElement);
      if (!current || !isInsideRange(event.nativeEvent, current)) {
        dismissPassage();
        pending = null;
      }
    }
    const native = menuSelection(event.nativeEvent)?.range;
    const selected = pending ?? (agentSession && native && selectionFromRange(native));
    if (selected) {
      const bounds = selected.anchor?.getBoundingClientRect();
      const anchor = bounds && bounds.height > 0 && bounds.height < window.innerHeight / 3
        ? new DOMRect(key ? bounds.left : event.clientX, bounds.top - 8, 0, bounds.height + 16) : undefined;
      const usable = !selectionError(selected) && !exceedsQuoteLimit(selected.quote, selected.endQuote);
      const actions = menu('Passage actions', (_trigger, afterClose) => (
        <PassageMenuItems selection={{ ...selected, text: selected.text ?? passageQuote(selected) }} onVisible={setSelectionMenu}
          onNote={usable ? () => afterClose(() => {
            if (pending) passageEditor.current?.focus();
            else if (native) {
              annotateRange(native);
              window.getSelection()?.removeAllRanges();
            }
          }) : undefined}
          onHighlight={usable ? () => afterClose(() => {
            if (pending) annotations.highlightPending(pending, passageEditor.current?.save);
            else void saveAnnotation('', 'yellow', selected);
          }) : undefined}
          onExplain={usable && agentSession && !agentSession.running
            ? pointer => afterClose(() => askAgent(selected, '', pointer, native)) : undefined}
          onAsk={usable && agentSession ? pointer => afterClose(() => { discuss(selected, pointer, native); }) : undefined}
        />
      ), { handlesSelection: true, anchor });
      if (key) actions?.onKeyDown(event);
      else actions?.onContextMenu(event);
      return;
    }
    if (native) return;
    const saved = highlightAt(target);
    const paragraph = target.closest<HTMLElement>('.rd-p[data-annotatable]');
    if (saved && paragraph) {
      const { mark, passage } = saved;
      const actions = menu('Highlight actions', (_trigger, afterClose) => {
        const after = (run: () => void) => afterClose(() => { if (mark.isConnected) run(); });
        return <HighlightMenuItems passage={passage} text={highlightText(passage)}
          onShowNote={() => after(() => showInNotes(passage, mark, true))}
          onChangeColor={() => after(() => setActions({ passage, anchor: mark, origin: paragraph }))}
          onDelete={() => after(() => { void removeAnnotation(passage); })}
        />;
      }, { handlesSelection: true });
      if (key) actions?.onKeyDown(event);
      else actions?.onContextMenu(event);
    } else if (agentSession) {
      const actions = menu('Reader actions', () => (
        <>
          <ContextMenuItem aria-keyshortcuts="Meta+J" onClick={click => toggleAgent(click.detail > 0 ? 'pointer' : 'keyboard')}>
            <ChatCircle size={15} />{agent.open ? 'Hide chat' : 'Open chat'}
          </ContextMenuItem>
          <PaperCopyItems paper={paper} />
        </>
      ), { handlesSelection: true });
      if (key) actions?.onKeyDown(event);
      else actions?.onContextMenu(event);
    }
  };
  const openHighlightAt = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (desktop && event.ctrlKey)) return;
    // The click a mouse-up fires comes at once; a later one is the reader's own.
    const fromSelection = selectionTaken.current !== null && event.timeStamp - selectionTaken.current < 400;
    selectionTaken.current = null;
    if (fromSelection || event.detail > 1 || window.getSelection()?.isCollapsed === false) return;
    const saved = highlightAt(event.target as Element);
    if (saved) showInNotes(saved.passage, saved.mark);
    else setPicked(null);
  };
  // The place in the margin where the answer being written will be filed.
  const answerAt = useMemo(
    () => answerSlot(orderedAnnotations, annotations.askedAt, sectionOrder),
    [annotations.askedAt, sectionOrder, orderedAnnotations],
  );

  /**
   * Asking for an explanation is asking to read one, and the answer only ever
   * appears in the margin — so the margin comes out if it was put away (or
   * the sheet up, below 1100px), and a filter showing only your own notes
   * steps back to all of them. Left alone, each of those hid the answer the
   * reader had just spent a use on.
   */
  const clipboardText = desktop && annotations.pending ? annotations.pending.text ?? passageQuote(annotations.pending) : undefined;
  const { ask: askAnnotation } = annotations;
  const askAboutPassage = useCallback((question = '') => {
    setNotesOpen(true);
    return askAnnotation(question);
  }, [askAnnotation]);

  const leaveFor = (path: string, state?: Record<string, unknown>) => {
    const go = () => { void navigate(path, { state }); };
    if (embedded && onLeave) { onLeave(go); return; }
    afterClose.current = go;
    requestClose();
  };

  const userHighlightIndex = useMemo(() => {
    const edgeOf = (passage: { sectionId: string; paragraphIndex: number; endQuote?: string } | undefined, key: string) =>
      passage?.endQuote ? (key === `${passage.sectionId}:${passage.paragraphIndex}` ? 'suffix' : 'prefix') : undefined;
    const index: Map<string, HighlightInput[]> = indexHighlightsByParagraph(annotations.annotations, {
      level,
      language: 'en',
      paragraphText: paragraphTextFor,
    });
    // One transient state gets folded in here rather than stored: the pen
    // stroke on a mark that has just been made.
    for (const [key, bucket] of index) {
      index.set(key, bucket.map(item => {
        const stored = annotations.annotations.find(entry => entry.id === item.id);
        return {
          ...item, edge: edgeOf(stored, key), fresh: Boolean(stored?.fresh),
          // Storage omits the first occurrence. Multi-paragraph marks use the paragraph edges instead.
          occurrence: stored?.endQuote ? undefined : stored?.occurrence ?? 0,
          color: desktop && stored ? highlightColor(stored) : item.color,
        };
      }));
    }
    // The passage the menu is open on wears the pen already, provisionally.
    const waiting = annotations.pending;
    if (waiting) {
      for (const segment of passageSegments(waiting, paragraphTextFor)) {
        const key = `${waiting.sectionId}:${segment.paragraphIndex}`;
        index.set(key, [
          ...(index.get(key) || []),
          { id: 'pending', quote: segment.quote, occurrence: waiting.occurrence, edge: edgeOf(waiting, key), kind: 'user', source: 'user', pending: true },
        ]);
      }
    }
    return index;
  }, [annotations.annotations, annotations.pending, desktop, level, paragraphTextFor]);

  const originalUrl = safeExternalUrl(paper?.openAccessPdfUrl)
    || safeExternalUrl(paper?.pdfUrl)
    || safeExternalUrl(paper?.landingPageUrl)
    || safeDoiUrl(paper?.doi);


  /** Where the passage is, said in the reader's own vocabulary: "Método · §2". */
  const annotationLabel = useCallback((annotation: Pick<PassageAnnotation, 'sectionId' | 'paragraphIndex' | 'endParagraphIndex'>) => {
    const section = sections.find(item => String(item.id) === String(annotation.sectionId));
    const kind = kindLabels[section?.kind as keyof typeof kindLabels] || kindLabels.other;
    const first = Number(annotation.paragraphIndex) + 1;
    const last = annotation.endParagraphIndex === undefined ? first : Number(annotation.endParagraphIndex) + 1;
    return `${kind} · §${last > first ? `${first}–${last}` : first}`;
  }, [kindLabels, sections]);

  const notePins = useMemo(
    () => new Map(orderedAnnotations.filter(item => item.note).map((item, index) => {
      const kind = isModelHighlight(item, desktop) ? 'ai' : 'user';
      return [item.id, {
        number: index + 1,
        note: item.note!,
        kind,
        label: copy.noteLabel(index + 1),
        origin: kind === 'ai' ? copy.originAi : copy.originMine,
        where: annotationLabel(item),
      }];
    })),
    [annotationLabel, copy, desktop, orderedAnnotations],
  );
  const pinsByParagraph = useMemo(() => {
    const byParagraph = new Map<string, typeof notePins>();
    for (const annotation of orderedAnnotations) {
      const pin = notePins.get(annotation.id);
      if (!pin || (!showAiMarks && pin.kind === 'ai')) continue;
      const key = `${annotation.sectionId}:${annotation.endParagraphIndex ?? annotation.paragraphIndex}`;
      byParagraph.set(key, new Map([...(byParagraph.get(key) || []), [annotation.id, pin]]));
    }
    return byParagraph;
  }, [notePins, orderedAnnotations, showAiMarks]);

  /**
   * The rail sends the reader back to a passage. `block: 'center'` is the whole
   * answer: the mark is already the only coloured thing on the page, so putting
   * it in the middle of the screen puts it under the reader's eyes. It used to
   * glow on arrival as well, which mostly fired when nobody had asked.
   */
  const cancelSweepRef = useRef<(() => void) | null>(null);
  const goToPassage = useCallback((annotation: Pick<PassageAnnotation, 'sectionId' | 'paragraphIndex'> & { id?: string }, focus = false) => {
    const selector = `[data-section="${CSS.escape(String(annotation.sectionId))}"][data-paragraph="${Number(annotation.paragraphIndex)}"]`;
    const paragraph = scrollRef.current?.querySelector<HTMLElement>(selector);
    if (!paragraph) return;
    if (focus) requestAnimationFrame(() => paragraph.focus({ preventScroll: true }));
    paragraph.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'center',
    });
    const scroller = scrollRef.current;
    cancelSweepRef.current?.();
    if (prefersReducedMotion || !scroller || annotation.id === undefined) return;
    const { id } = annotation;
    const controller = new AbortController();
    const sweep = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      scroller.querySelectorAll<HTMLElement>(`[data-highlight-id="${CSS.escape(id)}"]`).forEach(mark => {
        mark.removeAttribute('data-arrived');
        void mark.offsetWidth;
        mark.setAttribute('data-arrived', '');
        mark.addEventListener('animationend', () => mark.removeAttribute('data-arrived'), { once: true });
      });
    };
    const startTop = scroller.scrollTop;
    scroller.addEventListener('scrollend', sweep, { signal: controller.signal });
    const timer = setTimeout(sweep, 800);
    controller.signal.addEventListener('abort', () => clearTimeout(timer));
    cancelSweepRef.current = () => controller.abort();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (scroller.scrollTop === startTop) sweep();
    }));
  }, [prefersReducedMotion]);
  const passageDraft: PassageDraft | undefined = discussing ? {
    scope: JSON.stringify([discussing.owner, discussing.selection.sectionId, discussing.selection.paragraphIndex, discussing.selection.endParagraphIndex, discussing.selection.quoteStart, discussing.quote]),
    paused: false,
    section: outlineItems[sections.findIndex(item => String(item.id) === String(discussing.selection.sectionId))]?.title ?? 'Selected passage',
    quote: discussing.quote,
    locate: pointer => { goToPassage(discussing.selection, !pointer); },
    ask: (prompt, keepDraft) => onDiscussed(selection => askAgent(selection, prompt, false), keepDraft),
    highlight: keepDraft => { onDiscussed(selection => { void saveAnnotation('', 'yellow', selection); return true; }, keepDraft); },
    dismiss: () => setDiscussed(null),
  } : undefined;
  useEffect(() => () => cancelSweepRef.current?.(), []);


  const gateError = supportsRewrite ? null : 'AI_REWRITE_NEEDS_FULL_TEXT';
  const shownStatus = gateError ? 'error' : status;
  const shownError = gateError || error?.code || null;
  /**
   * The same 429 means two opposite things. The reader's own ten uses run out
   * until tomorrow and there is nothing to do; the model provider's ceiling is
   * somebody else's and usually frees up in minutes — and it is the far more
   * common of the two. Told they had spent their allowance, readers who had
   * spent none of it stopped asking.
   */
  const providerQuota = shownError === 'AI_QUOTA_EXHAUSTED' && error?.quota?.scope === 'provider';
  const isStreaming = shownStatus === 'streaming';
  const errorCopy = ERROR_COPY.en[(providerQuota ? 'AI_QUOTA_EXHAUSTED_PROVIDER' : shownError) as keyof typeof ERROR_COPY.en]
    || ERROR_COPY.en.AI_UNAVAILABLE;
  const stageLabel = copy.stages[stage as keyof ReaderCopy['stages']] || copy.writing;
  const errorPose = providerQuota ? 'thinking' : ERROR_POSES[shownError as keyof typeof ERROR_POSES] || 'upset';
  const canRetry = supportsRewrite && (providerQuota || !UNRETRYABLE_ERRORS.has(shownError!));

  const usesQuota = quota && !quota.unlimited && quota.dailyLimit ? { left: quota.remainingUses, limit: quota.dailyLimit } : null;
  // The seed draws the pill but never refuses a use: it may be yesterday's.
  const quotaConfirmed = quota !== null && quota !== seededQuota;
  const canSpendUse = quotaConfirmed ? Boolean(quota.unlimited) || quota.remainingUses > 0 : true;
  // Only a signed-in reader can ask the worker at all, and their copy is the one
  // a new rewrite replaces. `error` here is a failed attempt to write it again,
  // which left the reused summary on screen.
  const canWriteAgain = Boolean(uid) && meta?.cached === true && shownStatus === 'ready';
  const writeAgainOpen = canSpendUse && (!error || canRetry);
  const writeAgain = () => {
    // The button leaves the page while the new rewrite streams in.
    titleRef.current?.focus();
    void load(level, { rewriteOf: { sections, meta: meta! } });
  };
  // A failed attempt brings the button back beside the reason the alert reads
  // out, so focus returns to it from the title it waited on.
  const writeAgainRef = useRef<HTMLButtonElement | null>(null);
  const writeAgainFailed = canWriteAgain && Boolean(error);
  useEffect(() => {
    if (writeAgainFailed && document.activeElement === titleRef.current) writeAgainRef.current?.focus();
  }, [writeAgainFailed]);
  // The error state's retry follows the same path: focus waits on the title
  // while the paper loads again, and comes back to the button if it fails again.
  const retryRef = useRef<HTMLButtonElement | null>(null);
  const retry = () => {
    titleRef.current?.focus();
    // A saved summary that could not be read is looked up again. A forced
    // retry skips that lookup and could write a new copy over the saved one.
    void load(level, { force: shownError !== 'AI_SAVED_SUMMARY_READ_FAILED' });
  };
  const retryOffered = shownStatus === 'error' && canRetry;
  useEffect(() => {
    if (retryOffered && document.activeElement === titleRef.current) retryRef.current?.focus();
  }, [retryOffered]);
  const { error: askError, clearError: clearAskError } = annotations;
  useEffect(() => {
    if (!askError) return;
    toastError(ANNOTATION_ERROR_COPY.en[askError as keyof typeof ANNOTATION_ERROR_COPY.en]
      || ANNOTATION_ERROR_COPY.en.AI_UNAVAILABLE);
    clearAskError();
  }, [askError, clearAskError]);

  /* As the viewer's AI summary tab, the reader is a region of the viewer's own dialog, which
     already owns the focus trap, Escape and the scrim; opened from a card, it is a dialog. */
  const shell = (body: ReactNode) => (embedded ? (
    <div className="rd rd--embedded" role="region" aria-label={copy.title}>{body}</div>
  ) : (
    /* A full-screen Base UI Dialog: modal (FeedContainer's scroll guard reads
       the `aria-modal` it sets), with pointer dismissal off because a surface
       that covers the viewport has no outside to press — and the selection
       menu is a portaled popover that must not read as one.
       The centred-sheet look of DialogContent is undone in `.rd` itself
       (paper-reader.css), which is also everything else the shell looks like. */
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next) requestClose(); }}
      onOpenChangeComplete={(next) => { if (!next) { onClose(); afterClose.current?.(); } }}
      modal
      disablePointerDismissal
    >
      <DialogContent
        ref={setPopup}
        className="rd inset-0 max-w-none translate-x-0 translate-y-0 rounded-none border-0 shadow-none"
        overlayClassName="rd-scrim"
        showClose={false}
        initialFocus={closeButtonRef}
        aria-label={copy.title}
      >
        {body}
      </DialogContent>
    </Dialog>
  ));

  return <ReaderCloseContext.Provider value={readerClose}>{shell(<>
          {/* As the viewer's tab, the viewer's own bar stays above the reader, its tabs and close included. */}
          {!embedded && <header className="rd-topbar" data-window-drag="">
            <Button
              ref={closeButtonRef}
              variant="ghost"
              size="icon-sm"
              onClick={requestClose}
              aria-label={copy.close}
              title={copy.close}
            >
              <X size={18} aria-hidden="true" />
            </Button>
            {desktop ? <ReadingTabs current="summary" views={SUMMARY_HISTORY_TABS} listenReason="Saved summaries have no audio." /> : <AnimatePresence initial={false}>
              {!titleInView && (
                <motion.p
                  key="title"
                  className="rd-topbar-title"
                  initial={{ opacity: 0, transform: 'translateY(40%)' }}
                  animate={{ opacity: 1, transform: 'translateY(0%)' }}
                  exit={{ opacity: 0, transform: 'translateY(40%)' }}
                  transition={{ duration: MOTION_BASE_S, ease: EASE_OUT }}
                >
                  <ScientificText>{paper?.title}</ScientificText>
                </motion.p>
              )}
            </AnimatePresence>}
          </header>}

        {/* The viewer's stage: the notes take the right of it, and the paper and its dock move over. */}
        {institutionsSettled ? <div ref={readerStage} className="pdf-stage rd-stage" style={stageStyle} data-notes-open={notesOpen || undefined} data-agent-open={(agentSession && agent.open) || undefined}>
        {agentSession && agentPaper && (
          <Suspense fallback={null}>
            <AgentPanel
              id={AGENT_PANEL_ID}
              open={agent.open}
              instant={agent.instant}
              arrive={agent.arrive}
              session={agentSession}
              paper={agentPaper}
              doc={null}
              passageDraft={passageDraft}
              abstractShown={false}
              summaryLevel={level}
              answerNotes={{
                paperKey: agentPaperKey(agentPaper), buildId: null, summaryLevel: level,
                passages: orderedAnnotations, answerLimit: annotations.answerLimit, readStatus: annotations.readStatus, reconnect: annotations.resubscribe,
                save: saveAnswer,
                show: note => {
                  setShowAiMarks(true);
                  goToPassage(note);
                  showInNotes(note, undefined, true);
                },
              }}
              onClose={pointer => { if (agent.open) toggleAgent(pointer ? 'pointer' : 'keyboard'); }}
              onLeaveTo={(path, _chat, state) => leaveFor(path, state)}
              onOpenCard={path => leaveFor(path)}
              onMoved={settleAgentColumn}
            />
          </Suspense>
        )}
        <div
          ref={scrollRefCallback}
          className="rd-scroll"
          onScroll={touch && !desktop ? annotations.dismiss : undefined}
          onMouseDownCapture={desktop ? event => {
            contextPress.current = false;
            const target = event.target as Element;
            if ((event.button === 2 || event.ctrlKey) && target.closest('.rd-p[data-annotatable]') && !target.closest('button, input')) event.preventDefault();
          } : undefined}
          onClickCapture={desktop ? event => {
            if (contextPress.current && event.detail > 0) {
              event.preventDefault();
              event.stopPropagation();
            }
          } : undefined}
          onContextMenu={desktop ? openPassageMenu : undefined}
          onKeyDown={desktop ? openPassageMenu : undefined}
          onClick={openHighlightAt}
        >
          <article className="rd-doc" data-ai-marks={showAiMarks ? undefined : 'hidden'}>
            {/* The one title in the app that used to be printed raw: every other
                surface sends it through the same renderer, so a paper called
                "the $\mu$-Deformed Model" arrived here still wearing its dollars. */}
            {(usesQuota || sections.length > 0 || paper?.year || journal || acceptedAt) && (
              <div className="rd-doc-tags">
                {usesQuota && (
                  <span className="rd-tag rd-tag--ai rd-uses" role="status">
                    <Sparkle size={12} aria-hidden="true" />
                    <UsesCount left={usesQuota.left} limit={usesQuota.limit} />
                  </span>
                )}
                {sections.length > 0 && (
                  <InfoTag className="rd-tag rd-tag--ai" info={[copy.adaptation, meta?.model].filter(Boolean).join(' · ')}>
                    <Sparkle size={12} aria-hidden="true" />
                    {copy.adaptationTag}
                  </InfoTag>
                )}
                {paper?.year && <span className="rd-tag">{paper.year}</span>}
                {acceptedAt && <span className="rd-tag">{acceptedAt}</span>}
                {journal && (
                  <JournalLink journal={journal} onClose={requestClose} onLeave={embedded ? onLeave : undefined} />
                )}
                {meta?.cached && <InfoTag className="rd-tag" info={copy.cachedTitle}>{copy.cached}</InfoTag>}
              </div>
            )}
            <h1 ref={titleRef} tabIndex={-1} className="rd-doc-title" lang="en"><ScientificText>{paper?.title}</ScientificText></h1>
            {/* The rule under the byline closes the head even with no authors to
                list, as when a summary reopens from the history. */}
            <div className="rd-doc-byline">
              {paper && <PaperAuthors paper={readerPaper} />}
            </div>

            {/* Pointed at by every paragraph's `aria-describedby` below,
                never read on its own: the keyboard route's instructions, for
                the one audience that cannot see a hint that only paints on
                focus. */}
            <p id={paragraphHintId} className="visually-hidden">{copy.annotateParagraphInstructions}</p>

            {shownStatus === 'error' ? (
              <EmptyState
                role="alert"
                className="rd-error-state"
                art={<Petri pose={errorPose} />}
                title={errorCopy.title}
                actions={(canRetry || originalUrl) && (
                  <>
                    {canRetry && (
                      <Button ref={retryRef} onClick={retry}>
                        <ArrowClockwise size={16} aria-hidden="true" />
                        {copy.retry}
                      </Button>
                    )}
                    {originalUrl && (
                      <Button variant="outline" render={<a href={originalUrl} target="_blank" rel="noopener noreferrer" />}>
                        {copy.original}
                        <ExternalLinkIcon size={16} aria-hidden="true" />
                      </Button>
                    )}
                  </>
                )}
              >
                {errorCopy.body}
                {shownError && <code className="rd-error-code">{shownError}</code>}
              </EmptyState>
            ) : (
              <>
                {sections.map((section, sectionIndex) => (
                  <section
                    key={section.id || sectionIndex}
                    id={outlineTarget(sectionIndex)}
                    className="rd-section"
                    data-reveal={revealingSections.has(section) ? '' : undefined}
                  >
                    <div className="rd-section-head">
                      <span className="rd-section-kind">
                        {section.originalHeading?.trim() || kindLabels[section.kind as keyof typeof kindLabels] || kindLabels.other}
                      </span>
                    </div>
                    {section.heading && <h2 className="rd-section-title">{section.heading}</h2>}
                    {section.paragraphs.map((paragraph, paragraphIndex) => {
                      /* Built whether or not they are switched on. Dropping
                         them from the plan took the `<mark>` elements out of the
                         paragraph, which set the text a pixel over on every
                         switch and gave the colour nothing to fade out of; now
                         the switch is a colour, and the words never move. */
                      const aiHighlights = (section.highlights || [])
                        .filter(item => item.paragraphIndex === paragraphIndex)
                        .map(item => ({ ...item, source: 'ai', proposed: true }));
                      const stored = userHighlightIndex.get(`${section.id}:${paragraphIndex}`) || [];
                      return (
                        <p
                          key={paragraphIndex}
                          className="rd-p"
                          data-passage={`${section.id}:${paragraphIndex}`}
                          data-section={section.id}
                          data-paragraph={paragraphIndex}
                          data-annotatable={uid ? '' : undefined}
                          data-hint={uid ? copy.annotateParagraphBadge : undefined}
                          style={{ '--i': Math.min(paragraphIndex, MAX_STAGGER_STEPS) }}
                          tabIndex={uid ? 0 : undefined}
                          aria-describedby={uid ? paragraphHintId : undefined}
                          onKeyDown={uid ? event => {
                            if (event.key !== 'Enter' || event.target !== event.currentTarget) return;
                            event.preventDefault();
                            if (!desktop || (!annotations.pending && !editing)) annotateParagraph(event.currentTarget);
                          } : undefined}
                        >
                          <HighlightedScientificText highlights={[...stored, ...aiHighlights]} pins={pinsByParagraph.get(`${section.id}:${paragraphIndex}`)}>
                            {paragraph}
                          </HighlightedScientificText>
                        </p>
                      );
                    })}
                  </section>
                ))}

                {/* The section being written, drawn before it exists. It lives at
                    the end of the document and every arriving section is inserted
                    in front of it, so what you watch is one ghost turning into
                    text while the next one grows underneath. */}
                <AnimatePresence>
                  {isStreaming && (
                  <motion.div
                    className="rd-ghost"
                    /* The last ghost has no section to turn into: the stream
                       simply ends. Without an exit of its own it blinked out one
                       frame after growing a fresh skeleton nobody would fill. */
                    exit={prefersReducedMotion
                      ? { opacity: 0, transition: { duration: 0.12 } }
                      : { opacity: 0, transform: 'translateY(-6px)', transition: { duration: 0.2, ease: EASE_OUT } }}
                  >
                    {sections.length === 0 ? (
                      <EmptyState
                        role="status"
                        aria-live="polite"
                        as="p"
                        art={<Petri pose="download" />}
                        title={<span key={stage} className="rd-ghost-stage">{stageLabel}</span>}
                      >
                        {copy.writingHint}
                      </EmptyState>
                    ) : (
                    <>
                    <p className="rd-ghost-head" role="status" aria-live="polite">
                      <ThinkingDots />
                      {/* Keyed by stage so the label is remounted, and its own
                          entrance animation replays, on every change of stage —
                          "downloading" does not jump into "reading". */}
                      <span key={stage} className="rd-ghost-stage">{stageLabel}</span>
                      <small>{`${sections.length} ${copy.sections}`}</small>
                    </p>
                    <AnimatePresence mode="wait">
                      <motion.div
                        key={sections.length}
                        className="rd-ghost-body"
                        aria-hidden="true"
                        initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, transform: 'translateY(-4px) scaleY(0.7)' }}
                        animate={{ opacity: 1, transform: 'translateY(0px) scaleY(1)' }}
                        exit={prefersReducedMotion
                          ? { opacity: 0, transition: { duration: 0.12 } }
                          : { opacity: 0, transform: 'translateY(-8px) scaleY(0.4)', transition: { duration: 0.18, ease: EASE_OUT } }}
                        transition={{ duration: prefersReducedMotion ? 0.12 : 0.26, ease: EASE_OUT_EXPO }}
                      >
                        <div className="rd-ghost-title" />
                        <div className="rd-ghost-lines">
                          {GHOST_LINES.map((width, index) => (
                            <i key={index} style={{ '--w': width, '--i': index }} />
                          ))}
                        </div>
                      </motion.div>
                    </AnimatePresence>
                    </>
                    )}
                  </motion.div>
                  )}
                </AnimatePresence>

                {canWriteAgain && (
                  <div className="rd-reused">
                    {writeAgainFailed
                      ? <p role="alert">{copy.writeAgainFailed(error?.code === WRITE_AGAIN_INCOMPLETE ? copy.writeAgainIncomplete : errorCopy.title)}</p>
                      : <p>{canSpendUse ? copy.reusedNote : copy.noUsesLeft}</p>}
                    <Button ref={writeAgainRef} variant="outline" size="sm" onClick={writeAgain} disabled={!writeAgainOpen} focusableWhenDisabled>
                      <ArrowClockwise size={14} aria-hidden="true" />
                      {copy.writeAgain}
                    </Button>
                  </div>
                )}

                {shownStatus === 'incomplete' && (
                  <p className="rd-notice" role="alert">
                    {copy.incomplete}
                    <Button size="sm" onClick={() => { void load(level, { force: true }); }}>
                      <ArrowClockwise size={14} aria-hidden="true" />
                      {copy.retry}
                    </Button>
                  </p>
                )}
              </>
            )}

          </article>

        </div>

        {outline.items.length > 0 && <OutlineRail {...outline} />}

        {/* As in the viewer: handles on the pending passage's ends move them a character at a
            time, and where they settle becomes the passage, through the selection's own path. */}
        {!touch && scrollElement && annotations.pending && (
          <PassageHandles
            acrossPassages={desktop}
            onMenu={desktop ? openPassageMenu : undefined}
            onCancel={() => {
              (annotationOrigin ?? scrollElement)?.focus({ preventScroll: true });
              dismissPassage();
            }}
            clipboardText={clipboardText}
            root={scrollElement}
            range={() => draggedRange ?? pendingRange(scrollElement)}
            onMove={setDraggedRange}
            onEnd={(range) => {
              setDraggedRange(null);
              if (range) annotateRange(range);
            }}
          />
        )}

        <NotesSidebar
          id="reader-notes"
          readStatus={annotations.readStatus}
          open={notesOpen}
          passages={orderedAnnotations}
          active={activeNote}
          aiOnly={aiNotesOnly}
          onAiOnlyChange={setAiNotesOnly}
          thinking={annotations.busy === 'asking' ? { at: answerAt ?? 0, label: copy.reading } : null}
          onGoTo={(passage) => {
            if (window.matchMedia('(max-width: 719px)').matches) setNotesOpen(false);
            setPicked(passage.id);
            goToPassage(passage, true);
          }}
          highlightText={highlightText}
          onActions={desktop && uid ? (passage, button, afterDelete) => {
            if (annotations.pending) return;
            setPicked(passage.id);
            setActions({ passage, anchor: button, origin: button, afterDelete });
          } : undefined}
          onRemove={passage => { void removeAnnotation(passage); }}
          onClose={() => changeNotesOpen(false)}
        />

        {waitsForTouch && touchRange && (
          <Button className="vn-touch-highlight" onClick={highlightTouchSelection}>
            <Highlighter size={18} aria-hidden="true" />
            {copy.highlight}
          </Button>
        )}

        <ReadingDock
          title={`${paper.title ?? 'Paper'} — AI summary`} paper={card?.paper}
          scroll={scrollElement} spoken={null} canListen={false}
          notes={{ id: 'reader-notes', open: notesOpen, count: orderedAnnotations.length, onOpenChange: changeNotesOpen }}
          agent={agentSession ? { id: AGENT_PANEL_ID, open: agent.open, onToggle: pointer => toggleAgent(pointer ? 'pointer' : 'keyboard') } : null}
          originalUrl={originalUrl}
          menu={card ? { paper: card.paper, fromCard: card.menu, onLeave: then => {
            if (embedded && onLeave) { onLeave(then); return; }
            afterClose.current = then;
            requestClose();
          } } : undefined}
          contents={outline.items.length > 0 ? close => <OutlineList {...outline} onPick={close} /> : null}
        >
          <Select
            items={PAPER_REWRITE_LEVELS.map(option => ({ value: option.id, label: option.label }))}
            value={level}
            onValueChange={(next) => {
              if (next && next !== level) {
                dismissPassage();
                setActions(null);
                setPicked(null);
                setLevel(next);
              }
            }}
          >
            <SelectTrigger size="sm" className="rd-dock-level" aria-label={`${copy.level}: ${PAPER_REWRITE_LEVELS.find(option => option.id === level)?.label ?? level}`} title={copy.level}>
              {(() => {
                const LevelIcon = LEVEL_ICONS[level];
                return LevelIcon && <LevelIcon size={18} aria-hidden="true" />;
              })()}
              <SelectValue />
            </SelectTrigger>
            <SelectContent side="top" align="center" alignItemWithTrigger={false}>
              {PAPER_REWRITE_LEVELS.map(option => {
                const LevelIcon = LEVEL_ICONS[option.id as keyof typeof LEVEL_ICONS];
                return (
                  <SelectItem key={option.id} value={option.id} disabled={isStreaming && level !== option.id}>
                    <LevelIcon size={15} aria-hidden="true" />
                    {option.label}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
          <Toggle
            className="pdf-dock-toggle"
            pressed={showAiMarks}
            onPressedChange={setShowAiMarks}
            aria-label={copy.aiMarks}
            title={copy.toggleAiMarks}
          >
            <Highlighter size={18} aria-hidden="true" />
            <span className="pdf-dock-label">{copy.aiMarks}</span>
          </Toggle>
        </ReadingDock>
        </div> : <ViewerLoading label="Loading paper..." />}

        {/* Over the selection, as in the paper viewer: highlight it, with a note
            and a colour if wanted, or have the AI explain it. */}
        {uid && actions && editing && !annotations.pending && (
          <HighlightActions key={editing.id} passage={editing} anchor={actions.anchor} returnFocus={actions.origin}
            onColor={color => recolorUserHighlight(uid, editing.id, color)}
            onCopy={async () => {
              const text = highlightText(editing);
              if (!text) throw new Error('The full passage is unavailable.');
              await copyText(text);
            }}
            onDelete={() => {
              setActions(null);
              void removeAnnotation(actions.passage);
              return actions.afterDelete?.isConnected ? actions.afterDelete : actions.origin;
            }}
            onClose={() => setActions(current => current === actions ? null : current)}
          />
        )}
        <PassageEditorPresence>{annotations.pending?.anchor && (
          <PassageEditor ref={passageEditor}
            key={desktop ? undefined : `${annotations.pending.sectionId}:${annotations.pending.paragraphIndex}:${annotations.pending.quote}`}
            quote={annotations.pending.text ?? passageQuote(annotations.pending)}
            selectionTooLong={exceedsQuoteLimit(annotations.pending.quote, annotations.pending.endQuote)}
            selectionError={selectionError(annotations.pending)}
            clipboardText={clipboardText}
            anchor={annotations.pending.anchor}
            busy={false}
            error={failedNote !== null}
            initialNote={failedNote?.note ?? ''}
            initialColor={failedNote?.color}
            returnFocus={annotationOrigin}
            sheet={touch}
            menuOpen={selectionMenu}
            askAgent={agentSession ? {
              onAsk: (question, pointer) => Boolean(annotations.pending && (question.trim() ? askAgent(annotations.pending, question, pointer) : discuss(annotations.pending, pointer))),
              disabled: agentSession.running,
              title: agentSession.running ? 'Your agent is answering.' : 'Ask your agent about this passage',
            } : undefined}
            ask={desktop ? undefined : {
              price: quota?.unlimited ? null
                : quota?.dailyLimit ? <UsesCount left={quota.remainingUses} limit={quota.dailyLimit} />
                  : canSpendUse ? copy.oneUse : copy.noUsesLeftShort,
              disabled: !canSpendUse,
              title: canSpendUse ? undefined : copy.noUsesLeft,
              onAsk: (question) => { void askAboutPassage(question); },
            }}
            onSave={(note, color) => { void saveAnnotation(note, color); }}
            onCancel={dismissPassage}
          />
        )}</PassageEditorPresence>
  </>)}</ReaderCloseContext.Provider>;
}
