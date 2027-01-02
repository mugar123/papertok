import { doubleClickInterval } from '../../utils/double-click.ts';
import type { CSSProperties, FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, Ref, SyntheticEvent } from 'react';
import type { Paper } from '../../models/paper.ts';
import type { ReaderMenu } from '../feed/paper-menu.tsx';
import { createPortal, flushSync } from 'react-dom';
import { Suspense, useContext, useEffect, useEffectEvent, useImperativeHandle, useMemo, useState, useRef, useCallback, useSyncExternalStore, useLayoutEffect } from 'react';
import { useEditorReaderAnnotations } from '../../hooks/use-editor-reader-annotations.ts';
import { usePlacementNotice } from '../editor/use-placement-notice.ts';
import { AnimatePresence, motion } from 'framer-motion';
import { desktopShortcut, externalLinkDestination, isDesktop, listen, platformKeys } from '../../services/desktop.ts';
import { useNavigate } from 'react-router-dom';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { PaperCopyItems } from '../feed/paper-copy-items.tsx';
import { paperShortcuts } from '../feed/paper-actions.ts';
import { usePaperShortcuts } from '../feed/paper-shortcuts.ts';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { DesktopNavigationContext } from '../../context/desktop-navigation-context.ts';
import { ReaderActiveContext, ReaderCloseContext, useReaderClose } from '../../context/reader-close-context.ts';
import { usePopupOpenOnMount } from '../../hooks/use-popup-open-on-mount.ts';
import { usePdfArrival, useReaderLoadingExit, useReaderTabSwitch, useReaderMotion } from '../../hooks/use-reader-motion.ts';
import { useReaderInstitutions } from '../../hooks/use-reader-institutions.ts';
import { useBylineImages } from '../../hooks/use-byline-images.ts';
import { pdfZoomShortcut, usePdfZoom } from '../../hooks/use-pdf-zoom.ts';
import { usePageTransitionCustomValue } from '../../hooks/use-page-transition-custom.ts';
import { startOnFirstFrame } from '../../utils/start-on-first-frame.ts';
import { EASE_OUT, MOTION_BASE_S } from '../../utils/motion-curves.ts';
import { useFeed } from '../../context/feed-context.tsx';
import { CaretLeft } from '@phosphor-icons/react/dist/csr/CaretLeft';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { FilePdf } from '@phosphor-icons/react/dist/csr/FilePdf';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { SidebarSimple } from '@phosphor-icons/react/dist/csr/SidebarSimple';
import { TextAlignLeft } from '@phosphor-icons/react/dist/csr/TextAlignLeft';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx';
import { Button } from '../ui/button.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { ToggleGroupItem } from '../ui/toggle-group.tsx';
import { readShowAbstract, subscribeShowAbstract } from '../../utils/reader-preferences.ts';
import './pdf-viewer.css';
import './desktop-reader.css';
import '../reader/paper-reader.css';
import '../reader/annotations.css';
import { safeDoiUrl, safeExternalUrl } from '../../utils/external-url.ts';
import { pdfLinksForPaper, pdfRelayUrl } from '../../utils/paper-open-targets.ts';
import { getFullText, recentFullText } from '../../services/full-text-service.ts';
import { passagePrefix, type FullText } from '../../utils/full-text.ts';
import { ReaderReturnControls } from './reader-return-controls.tsx';
import { readerPlace, saveReaderPlace, type ChatPlace } from './reader-place.ts';
import { coveredByReaderPage, isReaderPageRoute, liveRoute } from './cited-paper-route.ts';
import ScientificText from '../scientific-text.ts';
import { PaperByline } from './paper-byline.tsx';
import ReaderDocument from './reader-document.tsx';
import { suspendTabStops } from './reader-tab-stops.ts';
import { usePassageChat } from './use-passage-chat.ts';
import { readerContent } from './reader-content.ts';
import { captureReaderDocument, replaceReaderDocument, undoTransition, type ReaderDocumentSnapshot } from './reader-document-motion.ts';
import { changeIsInAbstract, goToReaderChange, scrollReaderPassage, type ReaderChangeLocation } from './reader-change-location.ts';
import { useReaderChangeMessages } from './use-reader-change-messages.ts';
import { useReaderAnnotationUndo } from '../../hooks/use-reader-annotation-undo.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { OutlineList, OutlineRail } from './full-text-outline.tsx';
import { useOutline } from './use-outline.ts';
import { ReadingDock } from './reading-dock.tsx';
import ViewerLoading from './viewer-loading.tsx';
import { EditedPdfBuild } from './edited-pdf-build.tsx';
import { NewTabHint } from './new-tab-hint.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { useAuth } from '../../context/auth-context.tsx';
import { usePaperOpening } from '../layout/recent-papers.ts';
import { analyticsSessionContext } from '../../services/analytics-session.ts';
import { documentVisibility, startViewerTracking, viewerOutcome } from './viewer-outcome.ts';
import { HighlightActions, NotesSidebar, PassageEditor, PassageEditorPresence, UnsavedNotice } from './viewer-notes.tsx';
import { NoteComposer } from './note-composer.tsx';
import { PassageHandles } from './passage-handles.tsx';
import { passageClipboardText, passageFormulas } from './passage-clipboard.ts';
import type { PassageSelection } from './passage-range.ts';
import { annotationRange, blockPassage, clickedUnit, draftLocation, draftRange, highlightedParts, highlightedText, passageAt, passageBlock, passageFromRange, pdfPassageLookup, selectedPassage, type Anchored } from './passage-range.ts';
import { PassageMenuItems } from './passage-menu.tsx';
import { HighlightMenuItems } from './highlight-menu-items.tsx';
import { extendSelectionPastEdges, isInsideRange, menuSelection } from '../layout/desktop-text-selection.ts';
import { AGENT_PROMPT_MAX_CHARS } from '../../models/agent-bridge.ts';
import { agentAvailability } from '../agent/agent-status.ts';
import type { AgentPassage } from '../../models/reader-passage.ts';
import type { PassageAnnotation, PassageSelection as NoteSelection } from '../../hooks/use-passage-annotations.ts';
import UsesCount from '../reader/uses-count.tsx';
import { narrowWindow, useNoteCards } from './use-note-cards.ts';
import { ownNote, passageWords, readerSelection, useNotesWidthStyle, usePaintedPassages, useTouchSelection, useViewerNotes } from './use-viewer-notes.ts';
import { fullTextListen } from './read-aloud.ts';
import { ReadingTabs, ReadingToggleGroup, type ReadingView } from './reading-tabs.tsx';
import { VersionSwitch } from './version-switch.tsx';
import { canRewritePaper } from '../../services/paper-rewrite-service.ts';
import { canAnnotatePassage, MIN_ANNOTATABLE_CHARS } from '../../services/paper-annotation-service.ts';
import { copyText } from '../../utils/clipboard.ts';
import { exceedsQuoteLimit, highlightColor, isModelHighlight, passageQuote, recolorUserHighlight, type HighlightColor } from '../../services/user-highlight-service.ts';
import { editorReaderAnnotationSnapshot, editorReaderCanonicalSnapshot, readerAnnotationsAvailability } from '../../services/editor-reader-annotations.ts';
import { isUnreadableBuild, type EditorReaderPublicationEvent } from '../../models/latex-editor.ts';
import { connectionIsFrugal, lazyWithPreload } from '../../utils/lazy-preload.ts';
import { AgentSessionContext } from '../../context/agent-session-context.ts';
import { AGENT_NAMES } from '../../context/agent-session-context.ts';
import { addingProgress, offerPresentation, passagePrompt } from '../../services/agent-session.ts';
import { useAgentAnnotations } from './use-agent-annotations.ts';
import { usePdfMarks, type PdfPagesView } from './use-pdf-marks.ts';
import { enoughLetters } from '../../utils/passage-locator.ts';
import { agentPaperKey, paperMarkdown, unmarkableParts } from '../../utils/agent-paper-markdown.ts';
import { useEditedVersion } from '../editor/use-edited-version.ts';
import { useLiveEditorBuild } from '../editor/use-live-editor-build.ts';
import { editorLibrary } from '../../services/editor-library.ts';
import { toastError } from '../ui/toast.ts';
import { toast } from 'sonner';
import { getPaperKey } from '../../utils/public-navigation.ts';
import { AgentFollow } from './agent-follow.tsx';
import { AgentPanel, EditedReader, LatexEditorPane, PdfPages } from './desktop-reader-parts.ts';
import { reachable, useReaderAgentPanel } from '../agent/use-reader-agent-panel.ts';

const PaperReader = lazyWithPreload(() => import('../reader/paper-reader.tsx'));

const AGENT_PANEL_ID = 'viewer-agent';

/** The formulas in a passage of the text on screen, which its note field offers to write. */
function formulasIn(root: HTMLElement | null, passage: Anchored | null | undefined) {
  const range = root && passage ? annotationRange(root, passage) : null;
  return range ? passageFormulas(range) : [];
}

const PAPER_API_BASE_URL = import.meta.env?.VITE_PAPER_API_BASE_URL?.replace(/\/$/, '') || '';

/**
 * A full-screen Base UI Dialog (ui/dialog.jsx). app.tsx mounts the viewer and
 * unmounts it on `onClose`, so the viewer owns its open state: closing flips
 * it, the primitive plays the exit in pdf-viewer.css, and the parent is told
 * from `onOpenChangeComplete(false)` once that has finished. The primitive
 * also owns what the old overlay did by hand — the focus trap, Escape, the
 * scroll lock and the restore to the button that opened it.
 */
/** The viewer's tabs in the bar's order, which sets the side a view arrives from. */
const VIEW_ORDER: readonly ReadingView[] = ['paper', 'listen', 'summary', 'source'];

function listenUnavailableReason(uid: string, doc: FullText | null | undefined, textFailed: boolean, hasPassages: boolean, pdfOnlyVersion: boolean) {
  if (!uid) return 'Sign in to listen.';
  if (doc === undefined) return 'Loading the paper’s text.';
  if (textFailed) return 'The paper’s text could not be loaded.';
  if (!doc) return pdfOnlyVersion ? 'This version has no Reader text to read aloud.' : 'No full text is available to read aloud.';
  if (doc.source !== 'editor' && !/^en\b/i.test(doc.lang ?? '')) return 'Listen is available for English text only.';
  if (!hasPassages) return 'This paper has no passages to read aloud.';
  return '';
}

/** Keeps the wheel off the page under a viewer being uncovered (the sheet in PDFViewer). */
function stopWheel(node: HTMLDivElement | null) {
  if (!node) return undefined;
  const stop = (event: WheelEvent) => event.preventDefault();
  node.addEventListener('wheel', stop, { passive: false });
  return () => node.removeEventListener('wheel', stop);
}

/** How long Back waits for the page over a parked viewer to slide off before waking it anyway. */
const UNCOVER_BACKSTOP_MS = 1500;

export default function PDFViewer({ paper, menu, onOrganize, readerToolbar, onClose, onReturnToFeed, onPark, closeRef = null, releaseRef = null, initialView = 'paper' }: { paper: Paper; menu: ReaderMenu; onOrganize?: () => void; readerToolbar?: HTMLElement | null; onClose: () => void; onReturnToFeed?: () => void; onPark?: (unpark: () => void, discard: () => void) => boolean; closeRef?: Ref<() => void> | null; releaseRef?: Ref<(() => void) | null> | null; /** The tab the viewer opens on: `editor` opens the Mac app's editor of the paper's source (its sidebar's projects). Read once, at mount. */ initialView?: 'paper' | 'editor' }) {
  const { paper: readerPaper, settled: institutionsSettled, identified: bylineIdentified } = useReaderInstitutions(paper);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [showFallback, setShowFallback] = useState(false);
  const navigation = useContext(DesktopNavigationContext);
  const { direction } = usePageTransitionCustomValue();
  // A viewer restored by Back or Forward is the one that was left, its text included (below).
  // Restored by Back from a page opened from it (a cited paper, an author), it was there all
  // along: it is uncovered (`reveal`, paper-reader.css) rather than opened again. Going forward
  // it is back in one frame.
  const [restored] = useState(() => Boolean(navigation?.isRestoringLayer('pdf')));
  const [arrival, setArrival] = useState<'enter' | 'reveal' | null>(() => {
    if (!isDesktop()) return null;
    if (!restored) return 'enter';
    return direction === -1 ? 'reveal' : null;
  });
  // The page can enter on mount. Waiting for a starting style would build the reader twice.
  const { open, setOpen, requestClose } = usePopupOpenOnMount(false);
  // Parked under a page opened from it (desktop-navigation.ts, `park`): closed, but kept with its
  // text, layout and place, so Back uncovers it at once instead of setting a long paper again.
  const [parked, setParked] = useState(false);
  // Kept rendered from parking until it is open again: the primitive still marks the popup `hidden`
  // for a commit or two after Back opens it, and laid out from nothing the paper would cost again
  // what parking saved (paper-reader.css).
  const [kept, setKept] = useState(false);
  // How many times Back has uncovered it: what was focused in it is focused again after each.
  const [uncovered, setUncovered] = useState(0);
  // Seen again but not yet awake: the first of Back's two steps (`unpark`, below).
  const [uncovering, setUncovering] = useState(false);
  // Closed by a page opened from it (a cited paper, an author, a topic), the viewer holds under
  // that page while the page travels over it (paper-reader.css) instead of leaving. The route it
  // opened over tells that
  // close apart from the X, Escape or Back, which leave the route where it was. Read from history:
  // a viewer mounted inside a route (an author's, a search's) keeps the location it was rendered
  // for while that route leaves.
  const [{ key: openedOver, state: origin }] = useState(liveRoute);
  const fromAgent = origin && typeof origin === 'object' && 'fromAgent' in origin && origin.fromAgent === true;
  const [heldUnder, setHeldUnder] = useState(false);
  if (!open && !heldUnder && coveredByReaderPage(liveRoute(), openedOver, direction)) setHeldUnder(true);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const navigating = !heldUnder && !parked && !uncovering;
  const pageLayer = !readerToolbar || !navigating ? undefined : open ? (arrival === 'enter' ? 'enter' : undefined) : 'leave';
  useReaderMotion(open, popup, isDesktop() && !readerToolbar && navigating, arrival === 'enter');
  useLayoutEffect(() => {
    if (heldUnder) return startOnFirstFrame(() => popup, 'hold');
    return arrival === 'reveal' ? startOnFirstFrame(() => popup, 'reveal') : undefined;
  }, [heldUnder, arrival, popup]);
  const desktop = isDesktop();
  // The Mac app's drawn PDFs, the Original's and My version's, share one zoom (use-pdf-zoom.ts).
  const pdfZoom = usePdfZoom('reader');
  const menuFor = useDesktopMenu();
  const { user, readingPreferences } = useAuth();
  // The tab chosen, and the side the view it shows arrives from: a tab to the right comes in from
  // the right. The view left goes at once, so two texts never show through each other.
  // A switch made from the keyboard (`instant`) shows its view without the arrival.
  const [tab, setTab] = useState<{ view: ReadingView; from: number; turn: number; instant: boolean; reviewHighlights?: boolean }>(() => {
    // Opened on the editor from its list, the editor is there at once: the viewer's own opening is the motion.
    const editor = initialView === 'editor' && isDesktop();
    return { view: editor ? 'source' : 'paper', from: 0, turn: 0, instant: editor };
  });
  const [versionMotion, setVersionMotion] = useState<'instant' | 'switch' | 'revision' | 'revert'>('instant');
  const navigationTurn = useRef(0);
  const tabNow = useRef(tab.view);
  useLayoutEffect(() => { tabNow.current = tab.view; }, [tab.view]);
  // Whether the pointer chose the view on screen: a PDF it brought over the text arrives with motion
  // (`usePdfArrival`), one a key or another tab brought is there at once.
  const [viewByPointer, setViewByPointer] = useState(false);
  const choose = (view: ReadingView, by: { keyboard: boolean; reviewHighlights?: boolean } = { keyboard: false }) => {
    navigationTurn.current += 1;
    if (view === 'paper') setVersionMotion('instant');
    setViewByPointer(false);
    setTab(current => (current.view === view ? current
      : { view, from: Math.sign(VIEW_ORDER.indexOf(view) - VIEW_ORDER.indexOf(current.view)), turn: current.turn + 1, instant: by.keyboard, reviewHighlights: by.reviewHighlights }));
  };
  // The Mac app offers the editor in the same slot as the web summary.
  const canSummarize = !isDesktop() && Boolean(user) && canRewritePaper(paper);
  const canEditSource = isDesktop() && Boolean(user);
  const uid = user?.uid ?? '';
  const editorPaperKey = uid ? agentPaperKey(paper) : '';
  const editorScope = useMemo(() => (uid ? { uid, paperKey: editorPaperKey } : null), [uid, editorPaperKey]);
  const agentSession = useContext(AgentSessionContext);
  // The last thing the session said while this Reader was not the one to say it (below), or before it opened.
  const [unsaid, setUnsaid] = useState(() => agentSession?.announcement);
  const offeredWithPointer = agentSession?.readerOffer?.status === 'adding' && agentSession.readerOffer.paperKey === editorScope?.paperKey
    ? agentSession.readerOffer.withPointer === true : true;
  const [view, setView] = useState<'text' | 'pdf'>('text');
  useLayoutEffect(() => { navigationTurn.current++; }, [open, parked, heldUnder, view]);
  const [loadedFullText, setFullText] = useState<FullText | null | undefined>(() => recentFullText(paper));
  // On Mac, the visible byline images get a brief head start while the paper opens.
  // Passing null lets the web reader show the text immediately.
  const bylineImagesReady = useBylineImages(readerPaper, desktop ? loadedFullText : null, bylineIdentified);
  const originalFullText = institutionsSettled && bylineImagesReady ? loadedFullText : undefined;
  const readerDocument = useRef<ReaderDocument>(null);
  const edited = useEditedVersion(desktop ? editorScope : null, (withPointer = offeredWithPointer) => {
    setView('text');
    if (tab.view !== 'listen') choose('paper', { keyboard: !withPointer });
    setVersionMotion(withPointer ? 'revision' : 'instant');
  }, view === 'pdf', (target, current) => {
    const doc = target ?? originalFullText;
    return doc ? readerDocument.current?.prepare(doc, current) : undefined;
  }, paper.title, () => {
    // Stopping the only thing the PDF view had to show goes back to the text.
    setViewByPointer(false);
    setView('text');
  });
  const editedPdfPanel = useRef<HTMLDivElement>(null);
  // My version is shown once a build of it is loaded, with its text or, without Reader text, as its
  // PDF. While a newer revision loads, the version already being read stays.
  const editedShowing = edited.showing && Boolean(edited.kept);
  const editedPdfOnly = editedShowing && Boolean(edited.kept?.pdfOnly);
  // The build without Reader text whose notice has been said (edited-reader.tsx): once while this
  // Reader is open, not at every return from Original.
  const [pdfOnlySaid, setPdfOnlySaid] = useState<string | null>(null);
  const pdfOnlyNoticeKey = JSON.stringify([uid, editorScope?.paperKey, edited.kept?.buildId]);
  // A version without Reader text has none: the Original's text is never shown under its name.
  const fullText = editedShowing ? edited.kept?.doc ?? null : originalFullText;
  // Once read in the Mac app, the Original's text stays laid out under a My version shown as its
  // PDF, out of sight and out of reach (`data-under-pdf`), so going back to Original mounts nothing
  // again, which stalls on a long paper. Never mounted for a reader who opened on that PDF:
  // laying it out behind their back would stall the pages they are reading.
  const [textKept, setTextKept] = useState(false);
  if (desktop && fullText && !editedShowing && !textKept) setTextKept(true);
  const textUnderPdf = textKept && editedPdfOnly ? originalFullText : null;
  const mountedText = fullText ?? textUnderPdf;
  // In the Mac app a text is mounted over several frames (reader-document.tsx): what reads all of it
  // waits for `textFilled`, or mounts the rest at once with `fillText`. The text's first part is in
  // the page once `textScroll` is set.
  const [filledText, setFilledText] = useState<FullText | null>(null);
  const textFilled = !desktop || (Boolean(mountedText) && filledText === mountedText);
  const fillText = useCallback(() => readerDocument.current?.complete(), []);
  // The text could not be asked for, which is not the same as there being none.
  const [textFailed, setTextFailed] = useState(false);
  const [textAttempt, setTextAttempt] = useState(0);
  const showsText = Boolean(fullText) && view === 'text';
  const [textScroll, setTextScroll] = useState<HTMLDivElement | null>(null);
  // In the Mac app the loading sheet shown while the text was awaited stays over the text's first
  // part until that part is painted, and leaves from over it (use-reader-motion.ts). The text itself
  // is never faded in.
  const loadingSheet = useRef<HTMLDivElement>(null);
  const [textAwaited, setTextAwaited] = useState(false);
  if (desktop && textAwaited !== (fullText === undefined) && !(textAwaited && fullText)) setTextAwaited(fullText === undefined);
  const sheetLeaving = textAwaited && Boolean(fullText);
  const sheetLeft = useCallback(() => setTextAwaited(false), []);
  useReaderLoadingExit(loadingSheet, sheetLeaving && Boolean(textScroll), sheetLeft);
  const readyBuildId = editedShowing ? edited.kept?.buildId : undefined;
  const preferAbstract = useSyncExternalStore(subscribeShowAbstract, readShowAbstract);
  const [changeDestination, setChangeDestination] = useState<{ buildId: string; location: ReaderChangeLocation; withPointer: boolean; switching: boolean; signal: AbortSignal; done: (error?: Error) => void } | null>(null);
  const [openedAbstract, setOpenedAbstract] = useState<{ uid: string; paperKey: string; buildId?: string } | null>(null);
  // A local jump may reveal a hidden abstract without changing the saved
  // preference. Once the global switch is enabled it owns visibility again.
  if (openedAbstract && preferAbstract) setOpenedAbstract(null);
  const targetInAbstract = useMemo(() => Boolean(changeDestination && editedShowing && fullText
    && edited.kept?.buildId === changeDestination.buildId && changeIsInAbstract(fullText, changeDestination.location)),
  [changeDestination, editedShowing, edited.kept?.buildId, fullText]);
  const abstractShown = preferAbstract || targetInAbstract || Boolean(openedAbstract
    && openedAbstract.uid === uid && openedAbstract.paperKey === editorScope?.paperKey && openedAbstract.buildId === readyBuildId);
  const outline = useOutline(fullText, textScroll, abstractShown, textFilled, fillText);
  const [titleInText, setTitleInText] = useState(true);
  // The place in the text when the text leaves, as it does for a My version without Reader text,
  // kept with the document it was read in. React runs a ref's cleanup before it removes the
  // element, while the text is still laid out and before this commit's layout effects, so the
  // document noted after the last commit is the one leaving. When that same document is mounted
  // again, the passage is found as a version switch finds it; another paper's text, or another
  // version's, opens at its own place.
  const textLeft = useRef<{ doc: FullText; place: ReaderDocumentSnapshot } | null>(null);
  const textShown = useRef<FullText | null>(null);
  const textScrollRef = useCallback((element: HTMLDivElement | null) => {
    setTextScroll(element);
    if (!element) return undefined;
    return () => {
      textLeft.current = textShown.current ? { doc: textShown.current, place: captureReaderDocument(element) } : null;
      setTextScroll(null);
      setTitleInText(true);
    };
  }, []);
  // Opening another paper releases the parked reader. Back can still show the byline at once.
  // A scroll offset or a link deeper in the article needs the full layout before restoring focus.
  const fillsInFrames = useCallback(() => {
    if (textLeft.current) return false;
    const place = readerPlace(window.history.state, paper.id);
    return place ? place.top === 0 && place.headerLink === true : !restored;
  }, [restored, paper.id]);
  useLayoutEffect(() => { textShown.current = fullText ?? null; });
  useLayoutEffect(() => {
    const left = textLeft.current;
    if (!textScroll || !left) return;
    textLeft.current = null;
    // The effect above has already noted the document this commit mounted.
    // Text kept under a PDF (`textUnderPdf`) still has the scroll of the document read in it:
    // another version's text opens at its top.
    replaceReaderDocument(textScroll, left.doc === textShown.current ? left.place : { ...left.place, top: 0 }, { transition: 'instant' });
  }, [textScroll]);
  useEffect(() => {
    const title = textScroll && readerContent(textScroll).querySelector('.ft-title');
    if (!textScroll || !title) return;
    // Handed over as soon as the title starts to slide under the bar, not once it has gone.
    const observer = new IntersectionObserver(([entry]) => setTitleInText(entry.intersectionRatio >= 0.99), { root: textScroll, threshold: [0, 0.99] });
    observer.observe(title);
    return () => observer.disconnect();
  }, [textScroll, fullText]);
  const tucked = showsText && titleInText;
  const showsPdf = !editedShowing && (fullText === null || view === 'pdf');
  // My version's own PDF, chosen, or in place of the text it does not have. Forced as `showsPdf` is
  // for an Original without text: `view` keeps the reader's choice for the next version with text.
  const showsEditedPdf = editedShowing && (editedPdfOnly || view === 'pdf');

  const readerOffer = agentSession?.readerOffer ?? null;

  useEffect(() => {
    const controller = new AbortController();
    void getFullText(paper, controller.signal).then(({ doc, failed }) => {
      if (controller.signal.aborted) return;
      setFullText(doc);
      setTextFailed(failed);
    });
    return () => controller.abort();
  }, [paper, textAttempt]);
  const retryText = () => {
    setFullText(undefined);
    setTextFailed(false);
    setTextAttempt(attempt => attempt + 1);
  };

  // Que exista un PDF y que se pueda enmarcar son dos preguntas distintas, y
  // fundirlas hacía que el visor negara un PDF que tenía delante. `fullTextUrl`
  // es el que hay; `pdfUrl`, el que además admite el iframe.
  const { fullTextUrl, embedUrl: pdfUrl, relaySourceUrl } = pdfLinksForPaper(paper);

  // Touch browsers and Electron draw PDF pages through the bounded
  // Worker relay. Other desktop browsers can use their embedded PDF viewer.
  // Refused or unavailable PDFs retain the external-browser fallback.
  const coarsePointer = useMemo(() => {
    try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; }
  }, []);
  const usePageRenderer = coarsePointer || desktop;
  const canEmbed = Boolean(pdfUrl) && !usePageRenderer && showsPdf;
  // The Mac app keeps the Original's PDF once it has been opened, under its text and under My
  // version: going back to it is then a change of view, not another download.
  const [pdfOpened, setPdfOpened] = useState(false);
  if (desktop && showsPdf && !pdfOpened) setPdfOpened(true);
  const relayUrl = usePageRenderer && (showsPdf || pdfOpened) ? pdfRelayUrl(relaySourceUrl, PAPER_API_BASE_URL) : '';
  const [relayFailed, setRelayFailed] = useState(false);
  // The relay delivered a PDF, but this device could draw no page of it.
  const [drawFailed, setDrawFailed] = useState(false);
  const drawsPages = Boolean(relayUrl) && !relayFailed && !drawFailed;
  const handleRelayUnavailable = useCallback(() => setRelayFailed(true), []);
  const handlePagesUndrawable = useCallback(() => setDrawFailed(true), []);
  const [pagesDrawn, setPagesDrawn] = useState(false);
  const handlePagesDrawn = useCallback(() => setPagesDrawn(true), []);

  const { trackPdfBounce } = useFeed();
  const startTimeRef = useRef<number | null>(null);
  // Back to a paper a link took the reader away from (reader-place.ts), in the Mac app.
  const [returnedTo] = useState(() => (isDesktop() ? readerPlace(window.history.state, paper.id) : null));

  // The X and Escape land here, so the bounce is counted once, whichever it was.
  const handleClose = useCallback(() => {
    // Back again while it is being uncovered: it was never opened again, so it simply goes.
    if (uncovering) {
      onClose();
      return;
    }
    if (!open) return;
    // A quick Back starts the slide at the visible frame, even during the short opening fade.
    if (pageLayer === 'enter' && !coveredByReaderPage(liveRoute(), openedOver, direction)) {
      for (const animation of popup?.getAnimations?.() ?? []) {
        if (animation.playState === 'running' && 'animationName' in animation &&
          (animation.animationName === 'pageEnterTravel' || animation.animationName === 'pageCover')) animation.commitStyles();
      }
    }
    if (startTimeRef.current !== null && Date.now() - startTimeRef.current < 5000) {
      void trackPdfBounce(paper);
    }
    requestClose();
  }, [uncovering, onClose, open, pageLayer, openedOver, direction, popup, paper, requestClose, trackPdfBounce]);
  const afterClose = useRef<(() => void) | null>(null);
  const leaveThen = useCallback((then: () => void) => {
    if (!open) return;
    afterClose.current = then;
    handleClose();
  }, [handleClose, open]);
  // Another page of the app, from a link in the agent's chat. The paper's place and the chat's
  // are noted first (reader-place.ts) and the page is told it came from the reader
  // (`fromReader`): its Back arrow, like the window's Back, reopens the paper where it was left,
  // with the chat beside it. Focus goes into the page that opens (`#main-content`, where
  // route-announcer.tsx puts it too), not back to a card that is gone with the page it was on.
  const navigate = useNavigate();
  const leavingTo = useRef(false);
  const leaveTo = useCallback((path: string, chat: ChatPlace, state?: Record<string, unknown>) => {
    if (!open) return;
    leavingTo.current = true;
    const from = { ...saveReaderPlace(textScroll, paper.id, -1, chat), fromAgent: true };
    // A list uses the same handover as a cited paper: it arrives over the reader,
    // which stays mounted for Back. Closing first would expose the previous feed.
    if (isReaderPageRoute({ pathname: path.split(/[?#]/)[0], state: from })) {
      void navigate(path, { state: { ...state, ...from } });
      return;
    }
    handleClose();
    void navigate(path, { state: { ...state, ...from, pageMotion: 'still' } });
  }, [handleClose, navigate, open, paper.id, textScroll]);
  // A paper's card: the page a cited paper opens from the text (reader-link.tsx), reached the
  // same way, so the two share one transition. The route changes at once, and the viewer holds
  // under the card while it travels in, as under a cited paper (`heldUnder`, above).
  const openCard = useCallback((path: string, chat: ChatPlace) => {
    if (!open) return;
    leavingTo.current = true;
    void navigate(path, { state: { ...saveReaderPlace(textScroll, paper.id, -1, chat), fromAgent: true } });
  }, [navigate, open, paper.id, textScroll]);

  // A bounce is a paper closed within five seconds of being opened. One the reader comes back
  // to was not opened again, so it starts no count: going from its chat to one paper after
  // another is not a string of bounces.
  useEffect(() => {
    if (!returnedTo) startTimeRef.current = Date.now();
  }, [returnedTo]);

  /**
   * The same way out, published for the browser's Back button: the owner arms
   * `useOverlayHistory` with whatever this ref holds, so Back counts the
   * bounce and plays the leave exactly as the X does, instead of unmounting
   * this node with `open` still true (use-overlay-history.ts).
   */
  useImperativeHandle(closeRef, () => handleClose, [handleClose]);
  const readerClose = useReaderClose(handleClose);
  // Held under a page opened from it, parked under that page or uncovered but not awake yet, it can
  // only be let go: the paper the reader opens next gets a viewer of its own (app.tsx, `openPdf`).
  // Closing on its own (the X, Escape), it is not: let go, it would step back off its history entry
  // while the next paper records one, and that step could land on the new entry and close it. A paper
  // opened during that leave, which only a feed card's delayed open can reach, is then lost, as it
  // was before viewers were let go.
  useImperativeHandle<(() => void) | null, (() => void) | null>(releaseRef, () => (heldUnder || parked || uncovering ? onClose : null), [heldUnder, parked, uncovering, onClose]);
  // A parked viewer let go another way (above) must not be discarded again later: `onClose` would then
  // close the viewer that replaced it.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  // Apunta a lo que el lector está viendo cuando hay iframe, y al PDF que no
  // cabe en él cuando no lo hay.
  const externalUrl = pdfUrl
    || fullTextUrl
    || safeDoiUrl(paper.doi)
    || (/^[A-Z]\d+$/i.test(String(paper.id || '')) ? `https://openalex.org/${paper.id}` : '');
  const dockUrl = (showsText && safeExternalUrl(fullText?.sourceUrl)) || externalUrl;
  const shouldShowFallback = showsPdf && (!pdfUrl || showFallback);

  // Fallback timeout
  useEffect(() => {
    if (!canEmbed) return undefined;
    const fallbackTimer = setTimeout(() => {
      if (!iframeLoaded) setShowFallback(true);
    }, 8000);

    return () => {
      clearTimeout(fallbackTimer);
    };
  }, [iframeLoaded, canEmbed]);

  // viewer_open on mount, viewer_content on the first outcome, viewer_time on unmount.
  // A change of consent or account while open drops the session (viewer-outcome.ts):
  // `consent` and `uid` drop it at once, and `analyticsSessionContext` checks again at each send.
  const { trackEvent, consent } = useAnalyticsConsent();
  const sendViewerEvent = useEffectEvent((name: Parameters<typeof trackEvent>[0], params: Record<string, unknown>, stillValid: () => boolean) => {
    void trackEvent(name, params, stillValid);
  });
  const trackerRef = useRef<ReturnType<typeof startViewerTracking> | null>(null);
  useEffect(() => {
    trackerRef.current?.check();
  }, [consent, uid]);
  useEffect(() => {
    // Parked under a page opened from it, the paper is not being read: its time ends there, as when
    // the viewer went, and starts again when Back uncovers it.
    if (parked) return undefined;
    const tracker = startViewerTracking({ now: Date.now, visibility: documentVisibility, context: analyticsSessionContext, send: sendViewerEvent });
    trackerRef.current = tracker;
    return () => {
      tracker.stop();
      trackerRef.current = null;
    };
  }, [paper.id, parked]);
  useEffect(() => {
    trackerRef.current?.showText(showsText);
  }, [showsText, parked]);
  const outcome = viewerOutcome({
    textSource: originalFullText === undefined || originalFullText?.source === 'editor' ? undefined : originalFullText?.source ?? null,
    textFailed,
    coarsePointer,
    hasPdf: Boolean(fullTextUrl),
    embeddable: Boolean(pdfUrl),
    relayable: Boolean(pdfRelayUrl(relaySourceUrl, PAPER_API_BASE_URL)),
    iframeLoaded,
    embedTimedOut: showFallback,
    pagesDrawn,
    relayFailed,
    drawFailed,
    hasLink: Boolean(externalUrl),
  });
  useEffect(() => {
    if (outcome) trackerRef.current?.settle(outcome);
  }, [outcome]);

  const notesOn = Boolean(uid) && showsText;
  const readerVisible = open && !heldUnder && !parked && !uncovering;
  usePaperOpening(uid, paper, desktop && readerVisible && tab.view === 'paper');
  const textOnScreen = readerVisible && notesOn && (tab.view === 'paper' || tab.view === 'listen');
  const notes = useViewerNotes(paper, uid, readingPreferences?.aiExplanationLevel ?? 'university', textOnScreen);
  const annotationPaperId = paper.id || paper.doi || paper.arxivId || '';
  const annotationInput = useMemo(() => {
    try {
      return { snapshot: editorReaderAnnotationSnapshot(notes.savedSnapshot, uid, annotationPaperId), error: null };
    } catch (cause) {
      return { snapshot: null, error: cause instanceof Error ? cause : new Error('The saved reader annotations could not be read.') };
    }
  }, [notes.savedSnapshot, uid, annotationPaperId]);
  const readerAnnotations = readerAnnotationsAvailability(notes.savedSnapshot, annotationInput.snapshot);
  const annotationsNow = useRef(annotationInput);
  useLayoutEffect(() => { annotationsNow.current = annotationInput; }, [annotationInput]);
  const readyChange = edited.kept?.publication;
  const readySourceRevision = edited.kept?.sourceRevision;
  const readyAnnotationsRevision = edited.kept?.annotationsRevision;
  const readyPublication = useMemo<EditorReaderPublicationEvent | null>(() => readyChange && readyBuildId && readySourceRevision
    ? { publication: readyChange, buildId: readyBuildId, sourceRevision: readySourceRevision,
      annotationsRevision: readyAnnotationsRevision, undone: false } : null,
  [readyChange, readyBuildId, readySourceRevision, readyAnnotationsRevision]);
  // The version an Undo pressed with the pointer restores: only that document arrives with its motion.
  const [restoring, setRestoring] = useState<{ paper: string; build: string | null } | null>(null);
  const annotationUndo = useReaderAnnotationUndo({ scope: desktop ? editorScope : null, savedSnapshot: notes.savedSnapshot ?? null,
    publication: readyPublication,
    rebuild: async ({ scope, snapshot, signal, previousBuildId, withPointer }) => {
      const saved = editorReaderAnnotationSnapshot(snapshot, scope.uid, annotationPaperId);
      if (!saved) throw new Error('The restored notes have not reached this Reader yet.');
      const expected = JSON.stringify(saved);
      const requireCurrent = () => {
        if (signal.aborted) throw new Error('The open paper or account changed.');
        if (annotationsNow.current.error || JSON.stringify(annotationsNow.current.snapshot) !== expected) throw new Error('The annotations changed while Undo was preparing the Reader. Their newer edits were kept.');
      };
      requireCurrent();
      const placed = await latexEditor.syncReaderAnnotations(scope, async () => {
        requireCurrent();
        const canonical = await editorReaderCanonicalSnapshot(snapshot, scope.uid, annotationPaperId);
        requireCurrent();
        if (!canonical?.canonicalRevision) throw new Error('The saved notes could not be verified. Reconnect and try again.');
        return canonical;
      });
      requireCurrent();
      if (placed.reconciliationError || !placed.hasVerifiedSnapshot || placed.annotations.some(row => row.status !== 'applied')) throw new Error(placed.reconciliationError || 'The restored notes could not be placed in the source. Open Editor to review them.');
      annotationUndo.registerSnapshot(placed.revision, snapshot);
      const source = await latexEditor.sourceState(scope);
      requireCurrent();
      if (!source) throw new Error('The source project is no longer available.');
      const built = await latexEditor.build(scope, source.rootFile);
      requireCurrent();
      if (!built.success || !built.buildId) throw new Error('The restored notes could not be compiled. Try again.');
      const latest = await latexEditor.readerLatest(scope);
      requireCurrent();
      if (!latest || latest.buildId !== built.buildId || latest.stale || isUnreadableBuild(latest)) throw new Error(latest?.readerError || 'The source changed while the restored notes were compiling. Try again.');
      const build = previousBuildId === null ? null : latest.buildId;
      setVersionMotion(withPointer ? 'revert' : 'instant');
      setRestoring(withPointer ? { paper: scope.paperKey, build } : null);
      if (!await edited.openInReader(build, withPointer, false)) throw new Error('The version on screen changed. Try again.');
      requireCurrent();
    },
  });
  const annotationUndoPending = annotationUndo.busy || (annotationUndo.canUndo && annotationUndo.canonicalRestored && annotationUndo.status !== 'undone');
  const agentEditingSource = Boolean(editorScope && agentSession?.editingPaperKey === editorScope.paperKey);
  const liveBuild = useLiveEditorBuild(desktop ? editorScope : null, {
    visible: !annotationUndoPending && (tab.view === 'paper' || tab.view === 'listen') && open && !parked && !heldUnder,
    editing: agentEditingSource && !agentSession?.editingSourceId,
    onBuilt: (id, cause) => {
      if (cause === 'annotations') {
        if (edited.refreshAnnotations(id)) setVersionMotion('instant');
        return;
      }
      setView('text');
      setVersionMotion(offeredWithPointer ? 'revision' : 'instant');
      edited.showEdited(id, true);
    },
  });
  const annotationSync = useEditorReaderAnnotations(desktop ? editorScope : null, {
    ...annotationInput, savedSnapshot: notes.savedSnapshot ?? null,
    noteLocations: agentSession?.settings.permissions.editPaperSource && !edited.editorSourceId ? notes.noteLocations : undefined,
  }, () => { if (!annotationUndoPending) liveBuild.annotationsChanged(); }, notes.lastSave, annotationUndo.registerSnapshot);
  const pendingDestination = useRef<typeof changeDestination>(null);
  useLayoutEffect(() => {
    if (!changeDestination) return undefined;
    const finish = (error?: Error) => {
      changeDestination.done(error);
      if (pendingDestination.current === changeDestination) pendingDestination.current = null;
      setChangeDestination(current => current === changeDestination ? null : current);
    };
    if (!open || parked || heldUnder || tab.view !== 'paper' || view !== 'text' || !editedShowing || !fullText || edited.kept?.buildId !== changeDestination.buildId) {
      finish(new Error('The Reader view changed before the passage was shown.'));
      return undefined;
    }
    if (!textScroll || !textFilled) return undefined;
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    if (changeDestination.signal.aborted) { finish(); return undefined; }
    changeDestination.signal.addEventListener('abort', interrupt);
    void goToReaderChange(textScroll, changeDestination.location, changeDestination.withPointer, controller.signal, changeDestination.switching).then(
      () => {
        if (controller.signal.aborted) { if (changeDestination.signal.aborted) finish(); return; }
        if (targetInAbstract && editorScope) setOpenedAbstract({ ...editorScope, buildId: changeDestination.buildId });
        finish();
      },
      cause => finish(cause instanceof Error ? cause : new Error('The passage could not be shown.')),
    );
    return () => {
      changeDestination.signal.removeEventListener('abort', interrupt);
      controller.abort();
      changeDestination.done(new Error('The Reader view changed before the passage was shown.'));
    };
  }, [changeDestination, textScroll, textFilled, open, parked, heldUnder, tab.view, view, editedShowing, fullText, edited.kept?.buildId, targetInAbstract, editorScope]);
  useEffect(() => () => {
    pendingDestination.current?.done(new Error('The open paper or account changed.'));
    pendingDestination.current = null;
  }, [editorScope]);
  const annotationPassage = annotationSync.sync?.annotations.find(row => row.id === annotationUndo.annotationId)?.passageToken;
  const changedAnnotation = useMemo(() => annotationUndo.annotation && { ...annotationUndo.annotation, sourcePassage: annotationPassage },
    [annotationUndo.annotation, annotationPassage]);
  // A build this Reader could not show is not waited for under Adding… (agent-session.ts,
  // `reportReaderShowFailure`). Said once per failure: a retry of the same build is said again only if it fails again.
  const reportShowFailure = agentSession?.reportReaderShowFailure;
  const { failedBuild, error: failedWith, failureAttempt } = edited;
  const failedPaper = editorScope?.paperKey;
  useEffect(() => {
    if (failedBuild && failedWith && failedPaper) reportShowFailure?.({ paperKey: failedPaper, buildId: failedBuild, error: failedWith });
  }, [failedBuild, failedWith, failureAttempt, failedPaper, reportShowFailure]);
  // Only an annotation refresh can carry positional anchors across
  // builds. Resolve them for display, keeping the stored note ID and
  // the exact question we sent to the agent untouched.
  const textPrefix = fullText ? passagePrefix(fullText) : '';
  const inDisplayedBuild = useMemo(() => {
    const earlier = edited.passageBuilds?.map(buildId => passagePrefix({ source: 'editor', sourceUrl: buildId }));
    return <T extends Pick<PassageAnnotation, 'sectionId' | 'quote' | 'endSectionId'>>(passage: T) => {
      const prefix = earlier?.find(id => passage.sectionId.startsWith(id) || passage.endSectionId?.startsWith(id));
      return prefix ? draftLocation(passage, prefix, textPrefix) : passage;
    };
  }, [edited.passageBuilds, textPrefix]);
  const passages = useMemo(() => {
    if (!editedShowing) return notes.passages;
    const tokens = new Map(annotationSync.sync?.annotations.map(row => [row.id, row.passageToken]));
    return notes.passages.map(passage => {
      const token = tokens.get(passage.id);
      // A source wrapper carries the original anchor, including when
      // the agent appends a note to its own translated highlight.
      return token ? { ...passage, sourcePassage: token } : inDisplayedBuild(passage);
    });
  }, [editedShowing, notes.passages, annotationSync.sync, inDisplayedBuild]);
  const touchPassage = useTouchSelection(notesOn && coarsePointer && !notes.pending ? textScroll : null, fullText);
  const [notesOpen, setNotesOpen] = useState(false);
  const notesWidthStyle = useNotesWidthStyle();
  const [aiOnly, setAiOnly] = useState(false);
  const enoughTextToAsk = canAnnotatePassage(notes.pending?.text ?? notes.pending?.quote);
  // The passage while its handles are dragged; it becomes the pending one when they are let go.
  const [selectionMenu, setSelectionMenu] = useState(false);
  const { passageEditor } = notes;
  const [dragged, setDragged] = useState<PassageSelection | null>(null);
  const dismissPassage = () => {
    setDragged(null);
    notes.dismiss();
  };
  // The Mac app writes a note in its card in Notes; a touch screen and the web, in the popover at the words.
  const panelNotes = desktop && !coarsePointer;
  // The Mac app's tools (Notes, New highlight and New note): with one on, a selection that is let go
  // is highlighted in `ink`, or gets a note. The ink is also the colour of the next highlight made
  // any other way.
  const [ink, setInk] = useState<HighlightColor>('yellow');
  const [tool, setTool] = useState<'highlight' | 'note' | null>(null);
  const highlighter = tool === 'highlight';
  /** The passages marked since the highlighter was last picked up, which its status says; null before the first time. */
  const [strokes, setStrokes] = useState<number | null>(null);
  const cards = useNoteCards({ notes, passages, inDisplayedBuild, root: textScroll, ink, listOpen: notesOpen && !aiOnly, showList });
  /** The passage taken from the text: with the editor beside its words, or with its note's field in Notes. */
  const taken: NoteSelection | null = notes.pending ?? cards.composing;
  // Its handles go with it, and with them the drag they would have ended.
  if (dragged && !taken) setDragged(null);
  // Another account starts without the one before's view, tool or ink.
  const [notesAccount, setNotesAccount] = useState(uid);
  if (notesAccount !== uid) {
    setNotesAccount(uid);
    setAiOnly(false);
    setTool(null);
    setStrokes(null);
    setInk('yellow');
  }
  // The highlight under the mouse, painted a shade darker.
  const [hoveredPassage, setHoveredPassage] = useState<string | null>(null);
  // The bar the podcast's round button is placed in.
  const [topbar, setTopbar] = useState<HTMLDivElement | null>(null);
  // The Mac toolbar and sidebar stay interactive. The page and any card behind the reader do not.
  useLayoutEffect(() => {
    if (!readerToolbar || !open) return;
    const covered = document.querySelectorAll<HTMLElement>(':is(#main-content, .paper-overlay[data-open], .similar-layer--shell[data-open]):not([inert])');
    for (const element of covered) element.inert = true;
    return () => { for (const element of covered) element.inert = false; };
  }, [readerToolbar, open]);
  // The portalled bar disappears before the paper finishes leaving. Keep
  // keyboard focus in the still-mounted viewer until the primitive restores
  // the row that opened it, even when the close button itself had focus.
  useLayoutEffect(() => {
    if (readerToolbar && !open && topbar?.hidden && topbar.contains(document.activeElement)) {
      popup?.focus({ preventScroll: true });
    }
  }, [readerToolbar, open, topbar, popup]);
  // A guest has no marks, but in the Mac app the selection is painted with them.
  const [actions, setActions] = useState<{ passage: PassageAnnotation; anchor: { getBoundingClientRect: () => DOMRect }; origin: HTMLElement; afterDelete?: HTMLElement | null } | null>(null);
  const editing = actions && passages.find(p => p.id === actions.passage.id);
  // A note's field holds the version on screen while the reader is typing in it, not for as long as it is open.
  const editingPassage = Boolean(notes.pending || editing || dragged || cards.writing);
  const holdLiveUpdates = edited.holdLiveUpdates;
  useLayoutEffect(() => {
    if (desktop && editingPassage) return holdLiveUpdates();
  }, [desktop, editingPassage, editorScope, holdLiveUpdates]);
  // The words being noted are painted in the colour they will be saved in (viewer-notes.css).
  const { composingColor, picked: pickedCard } = cards;
  useEffect(() => {
    if (!composingColor) return undefined;
    document.documentElement.dataset.passageColor = composingColor;
    return () => { delete document.documentElement.dataset.passageColor; };
  }, [composingColor]);
  const notedPassage = cards.saved ?? cards.composing;
  const noteFormulas = useMemo(() => formulasIn(textScroll, notedPassage), [textScroll, notedPassage]);
  const quoteParts = useMemo(() => desktop && textScroll && textFilled ? (passage: Anchored) => highlightedParts(textScroll, passage) : undefined,
    [desktop, textScroll, textFilled]);
  const painted = useMemo(() => pickedCard ? [...passages, pickedCard] : passages, [passages, pickedCard]);
  const painter = usePaintedPassages(textScroll, painted, dragged ?? taken, editing?.id ?? pickedCard?.id ?? notes.active, hoveredPassage, fullText);
  const [annotationDocument, setAnnotationDocument] = useState(fullText);
  if (annotationDocument !== fullText) {
    setAnnotationDocument(fullText);
    setActions(null);
    setDragged(null);
    setHoveredPassage(null);
    notes.dismiss();
  }
  const showPassageAbstract = ({ sectionId, quote, sourcePassage }: Pick<PassageAnnotation, 'sectionId' | 'quote' | 'sourcePassage'>) => {
    if (!desktop || abstractShown || !editorScope || !fullText) return;
    if (!changeIsInAbstract(fullText, { passage: sectionId, quote, sourcePassage })) return;
    // A Notes click resolves its range in this event. Mount this version's
    // abstract first, without changing how the next paper opens.
    flushSync(() => setOpenedAbstract({ ...editorScope, buildId: readyBuildId }));
  };
  const showText = useCallback(() => setView('text'), []);
  // The highlights on the pages of the PDF on screen: the paper's own, or My version's.
  const [originalPages, setOriginalPages] = useState<PdfPagesView | null>(null);
  const [editedPages, setEditedPages] = useState<PdfPagesView | null>(null);
  const pdfPages = showsText || editedPdfOnly ? null : editedShowing ? editedPages : originalPages;
  const pdfMarks = usePdfMarks({
    pages: desktop && uid && fullText && textScroll ? pdfPages : null, wanted: passages.length > 0 || Boolean(agentSession?.running),
    root: textScroll, passages, active: notes.active, textPainter: painter, document: fullText, fill: fillText,
  });
  const agentMarks = useAgentAnnotations({ session: agentSession, paper, doc: fullText ?? null, abstractShown, root: fullText && (showsText || pdfMarks) ? textScroll : null, pdf: pdfMarks, textHidden: Boolean(fullText) && !showsText && !pdfMarks, showText, uid, notes: { ...notes, passages }, painter, goTo: revealAnnotation, fill: fillText });
  const removePassage = (passage: PassageAnnotation) => {
    // What was written on it and not saved goes with it, and comes back with it if the account keeps it.
    const restore = cards.discard(passage.id);
    void agentMarks.removePassage(passage).then(removed => { if (!removed) restore(); });
  };
  // A note in the panel goes to its passage and marks it, as in the reader; on a phone the
  // notes cover the text, so they close to show it.
  const goToNote = (passage: Anchored & { id: string }, focus = false) => {
    if (focus && pdfMarks) {
      agentMarks.unfollow();
      if (pdfMarks.goTo(passage.id)) {
        if (window.matchMedia('(max-width: 719px)').matches) setNotesOpen(false);
        notes.pickId(passage.id);
        return;
      }
      // It has no place on the PDF's pages: it is in the text.
      flushSync(() => setView('text'));
    }
    if (focus) showPassageAbstract(passage);
    fillText();
    const range = textScroll && annotationRange(textScroll, passage);
    const block = range && passageBlock(range.startContainer);
    if (!block) {
      if (desktop) toastError('This passage is unavailable in the version on screen.');
      return;
    }
    if (desktop && focus) agentMarks.unfollow();
    const overlay = window.matchMedia('(max-width: 719px)').matches;
    const focusBlock = () => {
      if (block.isConnected && !block.closest('[hidden], [inert], [aria-hidden="true"]')) block.focus({ preventScroll: true });
    };
    if (overlay && desktop && focus) {
      // The overlay makes the paper inert via CSS. Uncover the text and
      // transfer focus before the next paint, while the quote still owns it.
      flushSync(() => setNotesOpen(false));
      focusBlock();
    } else {
      if (overlay) setNotesOpen(false);
      if (focus) requestAnimationFrame(focusBlock);
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (desktop && textScroll) {
      scrollReaderPassage(textScroll, block, range, reduced ? 'instant' : 'smooth', !focus);
    } else {
      const cell = block.matches('.ft-table') ? range.startContainer.parentElement?.closest('th, td, figcaption') : null;
      (cell ?? block).scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center', inline: 'nearest' });
    }
    notes.pickId(passage.id);
  };
  // "View PDF" in the text is not a press on the switch: its PDF is there at once, by key or pointer.
  const showPdf = useCallback(() => { setViewByPointer(false); setView('pdf'); }, []);
  const pendingClick = useRef<number | undefined>(undefined);
  const cancelClick = () => window.clearTimeout(pendingClick.current);
  // A press in the text that closed the editor, or that the highlighter marked a passage with:
  // its click does nothing more.
  const closedEditor = useRef(false);
  const inked = useRef(false);
  const { stage, agent, toggleAgent, showAgent, settleAgentColumn, changeNotesOpen } = useReaderAgentPanel({
    panelId: AGENT_PANEL_ID, topbar, initiallyOpen: returnedTo?.chat !== undefined,
    shortcut: Boolean(agentSession && open && tab.view !== 'summary'),
    notesOpen,
    onNotesChange: next => {
      cancelClick();
      if (!next) notes.pickId(null);
      setTool(null);
      setNotesOpen(next);
    },
  });
  const highlightAt = (event: ReactMouseEvent<HTMLElement>) => desktop
    ? painter.current?.at(event.target, event.clientX, event.clientY) ?? null
    : passageAt(event.target, passages, event.clientX, event.clientY)?.id ?? null;
  useEffect(() => {
    if (desktop && notesOn && !coarsePointer) return painter.current?.trackHover();
  }, [desktop, notesOn, coarsePointer, painter, textScroll, fullText]);
  const pointAtHighlight = (event: ReactMouseEvent<HTMLDivElement>) => {
    setHoveredPassage(highlightAt(event));
  };
  // Opening Notes may make the chat inert in the very same commit. Hand
  // focus to the saved passage before paint, including after a filter change.
  const pendingNoteFocus = useRef<string | null>(null);
  const focusNote = useCallback((id: string) => {
    const sidebar = stage.current?.querySelector('#viewer-notes:not([inert])');
    const quote = sidebar?.querySelector<HTMLElement>(`[data-passage-id="${CSS.escape(id)}"] .vn-goto`);
    (quote ?? sidebar?.querySelector<HTMLElement>('.vn-side-title'))?.focus({ preventScroll: true });
    if (desktop && quote) {
      // A repeated Go to can find the selected note outside the viewport.
      // Show its body too, keeping the quote in view even for very long notes.
      quote.closest('.vn-item')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      quote.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [desktop, stage]);
  useLayoutEffect(() => {
    const id = pendingNoteFocus.current;
    if (!id || !notesOpen || tab.view !== 'paper' || !showsText) return;
    pendingNoteFocus.current = null;
    focusNote(id);
  }, [notesOpen, notes.active, aiOnly, focusNote, tab.view, showsText]);
  const showNoteInSidebar = (passage: PassageAnnotation) => {
    const changeFilter = aiOnly && !isModelHighlight(passage, desktop);
    notes.pickId(passage.id);
    if (changeFilter) setAiOnly(false);
    if (desktop && (!notesOpen || changeFilter || tabNow.current !== 'paper' || !showsText)) pendingNoteFocus.current = passage.id;
    else if (desktop) focusNote(passage.id);
    else requestAnimationFrame(() => focusNote(passage.id));
    changeNotesOpen(true);
  };
  // A chat card refers to a saved passage. Open the same sidebar as a click
  // on its mark, then locate the words once the panel has taken its space.
  function revealAnnotation(passage: PassageAnnotation, withPointer = false): void {
    if (desktop) agentMarks.unfollow();
    // The same chat stays available in Editor and Listen. Its saved mark
    // belongs to the paper, even if Notes is already open under another tab.
    showPassageAbstract(passage);
    if (tabNow.current !== 'paper') choose('paper', { keyboard: !withPointer });
    setView('text');
    showNoteInSidebar(passage);
    if (!window.matchMedia('(max-width: 719px)').matches) {
      requestAnimationFrame(() => {
        if (!stage.current?.querySelector('#viewer-notes:not([inert])') || !textScroll?.isConnected
          || textScroll.closest('[inert], [hidden], [aria-hidden="true"]')) return;
        if (desktop) return goToNote(passage);
        const range = annotationRange(textScroll, passage);
        const box = range?.getBoundingClientRect?.();
        const view = textScroll.getBoundingClientRect();
        // Keep the passage still when it already clears the sticky controls.
        if (!box || box.top < view.top + 12 || box.bottom > view.bottom - 72) goToNote(passage);
      });
    }
  }
  const readerChanges = useReaderChangeMessages({ scope: desktop ? editorScope : null, publication: readyPublication,
    doc: fullText ?? null, original: originalFullText ?? null, session: agentSession,
    // A version without Reader text is on screen once its PDF is read; one whose PDF then cannot
    // be drawn shows its error, and is not confirmed after that.
    pdfOnlyBuild: editedPdfOnly && edited.pdf.url && !edited.pdf.error ? readyBuildId ?? null : null,
    annotations: {
      ...annotationUndo, annotation: changedAnnotation,
      openNote: (id, withPointer) => {
        const passage = passages.find(item => item.id === id);
        if (!passage || !fullText) return false;
        revealAnnotation(passage, withPointer);
        return true;
      },
    },
    navigation: () => navigationTurn.current,
    reveal: async (location, buildId, withPointer, signal) => {
      pendingDestination.current?.done(new Error('Another passage was requested.'));
      pendingDestination.current = null;
      const turn = navigationTurn.current;
      const switching = tab.view === 'paper' && !editedShowing;
      if (switching) setVersionMotion(withPointer ? 'switch' : 'instant');
      const ready = await edited.openForChange(buildId, signal);
      if (signal.aborted) return;
      if (turn !== navigationTurn.current) return;
      if (!ready) throw new Error('The Reader view changed before the passage was ready.');
      if (tabNow.current !== 'paper') choose('paper', { keyboard: !withPointer });
      setView('text');
      await new Promise<void>((resolve, reject) => {
        const destination = { buildId, location, withPointer, switching, signal, done: (error?: Error) => { if (error) reject(error); else resolve(); } };
        pendingDestination.current = destination;
        setChangeDestination(destination);
      });
    },
    restore: async (result, withPointer) => {
      if (tabNow.current !== 'listen') choose('paper', { keyboard: !withPointer });
      setView('text');
      setVersionMotion(withPointer ? 'revert' : 'instant');
      setRestoring(withPointer && editorScope ? { paper: editorScope.paperKey, build: result.selected?.buildId ?? null } : null);
      if (!await edited.restore(result)) throw new Error('The open paper or account changed.');
    },
  });
  const readerError = readerChanges.error ?? edited.error;
  const retryReader = readerChanges.error ? readerChanges.retry : edited.retryOpen;
  const dismissReaderError = () => {
    if (readerChanges.error) readerChanges.dismissError();
    if (edited.error) edited.dismissError();
  };
  // Brings the whole list of Notes on screen, for a note to be written in it (use-note-cards.ts).
  function showList() {
    setAiOnly(false);
    setTool(null);
    setActions(null);
    if (!notesOpen) changeNotesOpen(true);
  }
  /** Highlights words selected in the text. `quiet`: the reader watched the mark land and needs no notice of it. */
  const highlightWords = (found: PassageSelection, color: HighlightColor, { quiet, onShown }: { quiet?: boolean; onShown?: () => void } = {}) => {
    if (!panelNotes) {
      void notes.save('', color, passages, found);
      return;
    }
    const { range } = found;
    if (range.collapsed || !range.startContainer.isConnected || !range.endContainer.isConnected) return;
    if (exceedsQuoteLimit(found.quote, found.endQuote)) {
      toastError('This selection is too long to highlight. Select a shorter passage.', { id: 'highlight-too-long' });
      return;
    }
    const block = passageBlock(range.startContainer);
    void notes.mark(passageWords(found), '', color, { visiblePassages: passages, root: textScroll, quiet, onShown: () => {
      window.getSelection()?.removeAllRanges();
      // A reader who asked for it in Notes stays there.
      if (!document.activeElement?.closest('#viewer-notes')) block?.focus({ preventScroll: true });
      onShown?.();
    } });
  };
  const openHighlightAt = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!window.getSelection()?.isCollapsed || event.detail > 1 || closedEditor.current || inked.current || (desktop && (event.ctrlKey || editing || notes.pending))) return;
    const id = highlightAt(event);
    // The note tool's click writes on the highlight under it, or goes on with the note marked there.
    if (tool === 'note' && id && (id === pickedCard?.id || passages.some(item => item.id === id && item.kind !== 'ai'))) {
      cards.resume(id, (event.target as Element).closest<HTMLElement>('[data-passage]'));
      return;
    }
    const reveal = () => {
      notes.pickId(id);
      if (aiOnly && notes.passages.some(passage => passage.id === id && !isModelHighlight(passage, desktop))) setAiOnly(false);
    };
    // In a narrow window Notes stepped aside for the tool (`pickTool`): a click does not bring it back.
    if (tool && !notesOpen) return;
    // Once Notes is open, scrolling the paragraph can move the mark between the two presses.
    if (!id || (desktop && notesOpen)) {
      reveal();
      return;
    }
    const block = (event.target as Element).closest('[data-passage]');
    const openSidebar = () => {
      reveal();
      changeNotesOpen(true);
      requestAnimationFrame(() => {
        if (window.matchMedia('(max-width: 719px)').matches) document.querySelector<HTMLElement>('#viewer-notes .vn-side-title')?.focus();
        else block?.scrollIntoView({ block: 'nearest' });
      });
    };
    // Opening Notes moves the article. Keep the second press over the same words.
    if (desktop) pendingClick.current = window.setTimeout(openSidebar, doubleClickInterval());
    else openSidebar();
  };
  // What a tool selected becomes a highlight in its ink, or gets a note, when it is let go.
  const markSelection = () => {
    const passage = textScroll && selectedPassage(textScroll);
    if (!passage) {
      // The title, the authors, the footnotes and the references are not passages.
      const selection = window.getSelection();
      if (!selection?.toString().trim()) return;
      selection.removeAllRanges();
      toast(tool === 'note' ? 'You can’t add a note to this part of the paper.' : 'You can’t highlight this part of the paper.', { id: 'not-a-passage' });
      return;
    }
    inked.current = true;
    if (tool === 'note') {
      cards.write(passage, passageBlock(passage.range.startContainer));
      return;
    }
    // Counted once the mark is on the page: a stroke that is refused is not said.
    highlightWords(passage, ink, { quiet: true, onShown: () => {
      setStrokes(count => (count ?? 0) + 1);
      painter.current?.inkNext();
    } });
  };
  // A drag's listener on the window outlives the render that began it: the tool may have been
  // put down, or its ink changed, by the time the button is let go.
  const strokeNow = useRef(() => {});
  useLayoutEffect(() => { strokeNow.current = () => { if (tool) markSelection(); }; });
  // In the Mac app Enter selects the paragraph, then does what the mouse would with it: the tool
  // in hand takes it, and without one its menu opens, as from the keyboard's menu key.
  const enterOnParagraph = (block: HTMLElement) => {
    const passage = blockPassage(block);
    if (!passage) return;
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(passage.range);
    if (tool) markSelection();
    else block.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }));
  };
  // New highlight and New note take the words already selected. Without any they pick their tool up.
  const pickTool = (next: 'highlight' | 'note', on: boolean) => {
    if (!on) {
      setTool(null);
      return;
    }
    cancelClick();
    setActions(null);
    const selected = textScroll && selectedPassage(textScroll);
    if (selected) {
      setTool(null);
      if (next === 'highlight') highlightWords(selected, ink);
      else cards.write(selected, passageBlock(selected.range.startContainer));
      return;
    }
    setTool(next);
    setStrokes(next === 'highlight' ? 0 : null);
    cards.leave();
    window.getSelection()?.removeAllRanges();
    // In a narrow window Notes covers the text: it steps aside for the text to be taken.
    if (narrowWindow()) {
      flushSync(() => setNotesOpen(false));
      textScroll?.focus({ preventScroll: true });
    }
  };
  const editHighlightAt = (event: ReactMouseEvent<HTMLDivElement>, id = highlightAt(event)) => {
    if (!id || notes.pending || editing) return;
    const passage = passages.find(item => item.id === id);
    if (!passage && id !== pickedCard?.id) return;
    event.preventDefault();
    event.stopPropagation();
    cancelClick();
    if (!passage) {
      // The words of a card that is not saved have no colour to change yet: its field opens.
      cards.resume(id, (event.target as Element).closest<HTMLElement>('[data-passage]'));
      return;
    }
    window.getSelection()?.removeAllRanges();
    const point = new DOMRect(event.clientX, event.clientY, 0, 0);
    const origin = (event.target as Element).closest<HTMLElement>('[tabindex]') ?? event.currentTarget;
    if (!notesOpen) notes.pickId(null);
    setActions({ passage, anchor: { getBoundingClientRect: () => point }, origin });
  };
  // Read aloud: the paper's prose in PaperTok's voice, for a signed-in reader of an English text.
  const spoken = useMemo(() => (fullText ? fullTextListen(fullText, { withAbstract: abstractShown }) : null), [fullText, abstractShown]);
  const listenReason = listenUnavailableReason(uid, fullText, !editedShowing && textFailed, Boolean(spoken?.queue.length), editedPdfOnly);
  const listenable = !listenReason;
  // The Mac app's editor lists the papers its projects belong to: the paper opened here is noted
  // there with its details, once per account and paper. A failure is said, and the paper reads on.
  useEffect(() => {
    if (!desktop || !editorScope) return undefined;
    let current = true;
    editorLibrary.remember(editorScope, paper).catch((cause: unknown) => {
      if (current) toastError('This paper could not be added to your editor’s list.', { description: cause instanceof Error && cause.message ? cause.message : undefined });
    });
    return () => { current = false; };
  }, [desktop, editorScope, paper]);
  const showListen = desktop || listenable;
  // The same list while the same tabs apply: the tabs measure their layout when it changes.
  const listenOffered = showListen;
  const tabs = useMemo(() => VIEW_ORDER.filter(item => item === 'paper'
    || (item === 'summary' ? canSummarize : item === 'source' ? canEditSource : listenOffered)), [canSummarize, canEditSource, listenOffered]);
  // A tab that is no longer offered (the text turned to the PDF, say) falls back to the paper.
  const shown = tabs.includes(tab.view) && (tab.view !== 'listen' || listenable) ? tab.view : 'paper';
  // A tool is put down when the text it works on leaves the screen.
  if (tool && !(notesOn && readerVisible && shown === 'paper')) setTool(null);
  useEffect(() => cancelClick, [textScroll, shown, uid, fullText]);
  const summaryOpen = shown === 'summary';
  const sourceOpen = shown === 'source';
  // Toggling inert on the text makes WebKit restyle every formula when the reader parks and
  // again when Back wakes it. Keep the text laid out and take its controls out of Tab instead.
  const parkedText = parked && shown === 'paper' && showsText;
  useLayoutEffect(() => {
    if (parked && popup?.contains(document.activeElement)) {
      document.getElementById('main-content')?.focus({ preventScroll: true });
    }
    if (parkedText && popup) return suspendTabStops(popup);
    return undefined;
  }, [parked, parkedText, popup]);
  const readerNoticesVisible = readerVisible && (shown === 'paper' || shown === 'listen');
  // The version the agent offered for this paper is asked in the Reader while the chat does not show
  // its card (agent-session.ts, `offerPresentation`), and not while an answer is being written: it
  // waits for that answer to end.
  const offerNotice = desktop && agentSession && !agentSession.running && offerPresentation(readerOffer, {
    panelOpen: agent.open && readerVisible,
    panelChatId: agentSession.chat.id,
    besidePaperKey: agentPaperKey(paper),
    readerPaperKey: readerNoticesVisible ? editorScope?.paperKey ?? null : null,
  }) === 'notice' ? readerOffer : null;
  // The notice on screen shows the offer, and the session says so the first time (agent-session.ts,
  // `readerOfferShown`). A Reader parked, covered, closed or under the editor shows nothing, and says
  // nothing of it: the offer is said once its notice is in sight.
  const noticeReply = readerNoticesVisible ? offerNotice?.replyId : undefined;
  const offerShown = agentSession?.readerOfferShown;
  useEffect(() => {
    if (noticeReply) offerShown?.(noticeReply, 'notice');
  }, [noticeReply, offerShown]);
  // This Reader says what concerns its paper (`inReader`) while it is on screen with its agent panel
  // closed: open, the panel says it; parked or covered, the Reader is inert. What was said while it
  // was not the one to say it stays unsaid here, so waking it or closing the panel repeats nothing.
  const announcement = agentSession?.announcement;
  const readerSpeaks = readerVisible && !agent.open;
  if (!readerSpeaks && unsaid !== announcement) setUnsaid(announcement);
  const readerSays = readerSpeaks && announcement && announcement !== unsaid && announcement.inReader === editorScope?.paperKey ? announcement : null;
  // Where focus goes when a Reader notice leaves with it: the selected version; else the text, while
  // it is shown; else, with the PDF in its place, the selected tab of the bar, or the bar's first
  // control as the viewer's own first focus is. Never something hidden or out of reach.
  const noticeFocusTarget = () => [
    topbar?.querySelector<HTMLElement>('.pdf-version-item[aria-pressed="true"]'),
    showsText && shown === 'paper' ? textScroll : null,
    topbar?.querySelector<HTMLElement>('[data-view][aria-pressed="true"]'),
    topbar?.querySelector<HTMLElement>('button, a[href]'),
  ].find(reachable) ?? null;
  // The Text / PDF switch, the text, its contents and its notes leave when the text does, as for a
  // My version without Reader text, whichever action showed it. A removed element fires no blur, so
  // focus on the switch or in the stage is tracked from focus events. Once one has gone and focus
  // fell to the page, it is handed on as a leaving notice hands it.
  const viewSwitch = desktop && Boolean(fullText) && (editedShowing || Boolean(fullTextUrl));
  const hasAgent = agentSession !== null;
  const switchFormat = (pointer: boolean) => {
    setViewByPointer(pointer);
    setView(showsText ? 'pdf' : 'text');
  };
  usePaperShortcuts(stage, readerVisible && shown === 'paper' && !actions && !notes.pending, {
    organize: onOrganize,
    pdf: viewSwitch && showsText ? showPdf : undefined,
    text: viewSwitch && !showsText ? () => switchFormat(false) : undefined,
  });
  const makeReaderActions = () => (
    <>
      {viewSwitch && <ContextMenuItem aria-keyshortcuts={showsText ? paperShortcuts.pdf : paperShortcuts.text} onClick={event => switchFormat(event.detail > 0)}>
        {showsText ? <><FilePdf size={15} />Show PDF</> : <><TextAlignLeft size={15} />Show text</>}
      </ContextMenuItem>}
      {hasAgent && <ContextMenuItem aria-keyshortcuts="Meta+J" onClick={event => toggleAgent(event.detail > 0 ? 'pointer' : 'keyboard')}>
        <ChatCircle size={15} />{agent.open ? 'Hide chat' : 'Open chat'}
      </ContextMenuItem>}
      <PaperCopyItems paper={paper} />
    </>
  );
  // Menus take the current actions on demand. A change in the notes or chat
  // panel need not make PdfPages walk every page of the paper again.
  const currentReaderActions = useRef(makeReaderActions);
  useLayoutEffect(() => { currentReaderActions.current = makeReaderActions; });
  const readerActions = useCallback(() => currentReaderActions.current(), []);
  const textActions = menuFor('Reader actions', makeReaderActions, { handlesSelection: true });
  const focusedWithText = useRef(false);
  const trackFocusWithText = {
    onFocus: () => { focusedWithText.current = true; },
    onBlur: (event: ReactFocusEvent<HTMLElement>) => { if (!event.currentTarget.contains(event.relatedTarget)) focusedWithText.current = false; },
  };
  // The drawn PDF on view takes the zoom's keys from anywhere in the bar or the stage. Its control
  // is in the stage, so a switch to the text hands its focus on as above; when it goes otherwise
  // (another tab, a PDF that fails), the focus goes to the Text / PDF switch, or as a notice's does.
  const zoomShown = desktop && shown === 'paper' && ((showsPdf && drawsPages) || (showsEditedPdf && Boolean(edited.pdf.url) && !edited.pdf.error));
  const zoomFocusAfter = () => [topbar?.querySelector<HTMLElement>('.pdf-view-switch [aria-pressed="true"]'), noticeFocusTarget()].find(reachable) ?? null;
  const handOnFromText = useEffectEvent(() => { noticeFocusTarget()?.focus({ preventScroll: true }); });
  useLayoutEffect(() => {
    const active = document.activeElement;
    // Focus left in the text is out of reach too once the PDF lies over it.
    const underPdf = !showsText && Boolean(active && textScroll?.contains(active));
    // Open in Reader keeps the built preview mounted. Give its active
    // control a destination before the browser blurs the hidden pane.
    const leftEditor = desktop && shown === 'paper' && active?.closest('.le-pane[inert]') && stage.current?.contains(active);
    if (!underPdf && !leftEditor && (!focusedWithText.current || (active && active !== document.body))) return;
    focusedWithText.current = false;
    handOnFromText();
  }, [viewSwitch, fullText, showsText, textScroll, shown, desktop, stage]);
  useReaderTabSwitch(stage, shown, tab.instant, desktop);
  // A version without Reader text arrives as its PDF with the version's own motion; any other PDF, with the press that chose it.
  const pdfOnScreen = shown !== 'paper' ? null : showsEditedPdf ? 'edited' : showsPdf ? 'original' : null;
  usePdfArrival(stage, pdfOnScreen, parked || (pdfOnScreen === 'edited' && editedPdfOnly ? versionMotion === 'instant' : !viewByPointer), desktop);
  // Once opened, the editor stays mounted under the other tabs, so unsaved edits and undo history survive a switch.
  const sourceId = edited.editorSourceId;
  const annotationWarning = usePlacementNotice({
    scope: JSON.stringify([uid, editorScope?.paperKey]),
    annotations: annotationSync, availability: readerAnnotations, problem: notes.savedSnapshot?.problem ?? null,
    // Reader-generated projects are separate from the source that owns these highlights.
    relevant: !sourceId && (editedShowing || annotationSync.sync?.project !== null),
    reconnect: notes.resubscribe,
  });
  const sourceScope = useMemo(() => editorScope && (sourceId ? { ...editorScope, sourceId } : editorScope),
    [editorScope, sourceId]);
  const [keptScope, setKeptScope] = useState<typeof sourceScope>(null);
  const latexOpen = sourceOpen && edited.editorReady;
  if (latexOpen && keptScope !== sourceScope) setKeptScope(sourceScope);
  // A change of edition retires that workspace. Opening a hidden Editor must never
  // fetch the original arXiv project when the reader only wants to read the paper.
  const sourceKept = keptScope === sourceScope;
  const agentDocument = !edited.selectionReady || edited.loading ? undefined
    : editedShowing && !editedPdfOnly ? edited.kept?.doc : loadedFullText;
  const warmEditor = () => { void LatexEditorPane.preload().catch(() => undefined); };
  const warmPdf = showsText && (editedShowing ? !edited.pdf.url : !pdfOpened) ? ({ currentTarget }: SyntheticEvent) => {
    void PdfPages.preload().catch(() => undefined);
    void import('./pdf-worker.ts').then(({ preparePdfWorker }) => {
      // A click can open the document before its focus event's import resolves.
      if (currentTarget.isConnected && currentTarget.getAttribute('aria-pressed') !== 'true') preparePdfWorker();
    }).catch(() => undefined);
  } : undefined;
  type OpenedProject = { uid: string; paperKey: string; sourceId: string | null; showEditor: boolean };
  const showSource = useEffectEvent((target: OpenedProject) => {
    if (target.showEditor === true && edited.editorReady && !edited.loading && editorScope
      && target.uid === editorScope.uid && target.paperKey === editorScope.paperKey && target.sourceId === (sourceId ?? null)) choose('source');
  });
  useEffect(() => {
    if (!desktop || !editorScope) return undefined;
    let current = true;
    let unlisten: (() => void) | null = null;
    listen<OpenedProject>('editor-project-opened', ({ payload }) => {
      if (current) showSource(payload);
    }).then(stop => { if (current) unlisten = stop; else stop(); }, () => undefined);
    return () => { current = false; unlisten?.(); };
  }, [desktop, editorScope]);
  // Rebuilding the paper as LaTeX is a turn of the reader's own agent, sent beside this paper as
  // its panel's own turns are (agent-panel.tsx): the chat shows it, and Stop stops it.
  const readyAgent = agentSession?.agents.list.find(item => item.id === agentSession.agent && item.state === 'ready')
    ?? agentSession?.agents.list.find(item => item.state === 'ready');
  const reconstructAgentName = readyAgent ? AGENT_NAMES[readyAgent.id] : 'Your agent';
  const reconstructBlocked = !agentSession ? null
    : agentSession.agents.status === 'checking' ? 'Looking for your agent.'
      : !readyAgent ? 'Set up your agent in Settings › Agents first.'
        : !agentSession.settings.permissions.editPaperSource ? 'Your agent is not allowed to edit LaTeX. Turn on Edit the open paper in Settings › Agents.'
          : agentSession.running ? 'Your agent is answering. Try again when it has finished.'
            : null;
  // Known before the PDF's tab is opened, so the offer does not depend on a visit to it.
  const pdfReconstructionUrl = pdfRelayUrl(relaySourceUrl, PAPER_API_BASE_URL);
  const sendReaderRequest = (prompt: string, passage?: AgentPassage, withPointer = false) => {
    if (!agentSession) return;
    showAgent(withPointer, !agent.open && passage && textScroll ? annotationRange(textScroll, passage) : null);
    agentSession.showBeside(editorPaperKey);
    agentSession.send(prompt, {
      key: editorPaperKey,
      publicKey: getPaperKey(paper),
      title: paper.title,
      readerAnnotations,
      ...(paper.arxivId ? { arxivId: paper.arxivId } : {}),
      ...(passage && sourceId && { sourceId }),
      ...(passage && editedShowing && { displayedContent: 'edited-local' }),
      ...(passage && { doc: agentDocument }),
      file: paperMarkdown({ title: paper.title, abstract: paper.abstract, doc: fullText ?? null, abstractShown }),
    }, passage ? { passage } : undefined);
  };
  const askAboutPassage = (selected: NoteSelection, question: string, withPointer: boolean) => {
    if (!agentSession || !agentDocument || agentSession.running) return false;
    const { sectionId, quote, occurrence, endSectionId, endQuote, text } = selected;
    const passage: AgentPassage = {
      sectionId, quote, buildId: readyBuildId ?? null,
      ...(occurrence && { occurrence }),
      ...(endSectionId && endQuote && { endSectionId, endQuote }),
      ...(text && text !== quote && { text }),
    };
    const prompt = question.trim() || 'Explain this passage in the context of the paper.';
    if (passagePrompt(prompt, passage).length > AGENT_PROMPT_MAX_CHARS) {
      toastError('Select a shorter passage or ask a shorter question.');
      return false;
    }
    const unavailable = agentAvailability(agentSession.agents, agentSession.agent);
    if (unavailable) {
      toastError(unavailable.lock || unavailable.title);
      return false;
    }
    window.getSelection()?.removeAllRanges();
    dismissPassage();
    sendReaderRequest(prompt, passage, withPointer);
    return true;
  };
  // A question typed while the Reader opens belongs to the first edition it
  // actually shows. Keep that key on return, even after visiting Original.
  const draftPaper = JSON.stringify([uid, editorPaperKey]);
  const [openingEditions, rememberOpening] = useState(() => new Map<string, string | undefined>());
  if (desktop && editorScope && edited.selectionReady && !edited.loading && !openingEditions.has(draftPaper)) {
    rememberOpening(new Map(openingEditions).set(draftPaper, edited.passageEdition));
  }
  const opening = !edited.selectionReady || openingEditions.get(draftPaper) === edited.passageEdition;
  const draftOwner = JSON.stringify([draftPaper, opening ? true : edited.passageEdition]);
  const passageChat = usePassageChat({
    root: notesOn && readerVisible && shown === 'paper' && agentDocument ? textScroll : null,
    owner: draftOwner,
    prefix: textPrefix,
    thread: agentSession?.chat.id,
    onLocate: selection => {
      if (!fullText || !textScroll || !readerVisible) return null;
      agentMarks.unfollow();
      showPassageAbstract(selection);
      if (tabNow.current !== 'paper') choose('paper', { keyboard: true });
      setView('text');
      if (agent.open && stage.current && stage.current.clientWidth < 720) toggleAgent('keyboard');
      fillText();
      return textScroll;
    },
    onOpen: (pointer, range) => {
      window.getSelection()?.removeAllRanges();
      dismissPassage();
      showAgent(pointer, agent.open ? null : range);
      agentSession?.showBeside(editorPaperKey);
    },
    onAsk: (selection, question) => askAboutPassage(selection, question, false),
    onHighlight: (selection, color) => highlightWords(selection, color),
  });
  // Ask AI about a saved highlight: its words go to the chat beside the paper, ready for a question.
  const asksAgent = Boolean(desktop && agentSession && agentDocument && shown === 'paper');
  const askAboutSaved = (passage: PassageAnnotation, withPointer: boolean) => {
    const range = textScroll && annotationRange(textScroll, passage);
    const found = textScroll && range ? passageFromRange(textScroll, range) : null;
    if (found) setActions(null);
    const asked = found !== null && passageChat.discuss(readerSelection(found), withPointer, highlightColor(passage), true);
    if (!asked) toastError('This passage is not in the text on screen.');
    return asked;
  };
  // PDF.js knows the words that were selected, but only the current Reader text owns note anchors.
  // Build its index on the first selection menu. Switching versions invalidates an open menu.
  const pdfIndex = useRef<{ version: number; find: ReturnType<typeof pdfPassageLookup>; outside: string[] } | null>(null);
  useLayoutEffect(() => {
    pdfIndex.current = null;
  }, [editorScope, paper, fullText, textScroll, readyBuildId, agentDocument, abstractShown, readerVisible, pdfOnScreen,
    agentSession?.send, agentSession?.chat.id, agentSession?.agent, agentSession?.running, agentSession?.agents]);
  const pdfSelectionMenu = (event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>) => {
    if (!readerVisible || !pdfOnScreen || event.currentTarget.dataset.pdf !== pdfOnScreen ||
      !uid || !agentSession || agentSession.running || !fullText || fullText !== agentDocument || !textScroll) return;
    const native = menuSelection(event.nativeEvent);
    if (!native || !event.currentTarget.contains(native.range.commonAncestorContainer) || exceedsQuoteLimit(native.text)) return;
    const { startContainer, startOffset, endContainer, endOffset } = native.range;
    if (![startContainer, endContainer].every(node => (node instanceof Element ? node : node.parentElement)?.closest('.textLayer'))) return;
    const quote = native.text.replace(/\s+/g, ' ').trim();
    const letters = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
    const needle = letters(quote);
    if (!enoughLetters(needle)) return;
    fillText();
    const version = painter.current?.textVersion() ?? -1;
    if (pdfIndex.current?.version !== version) {
      const outside = unmarkableParts({ title: paper.title, abstract: paper.abstract, doc: fullText, abstractShown });
      pdfIndex.current = { version, find: pdfPassageLookup(textScroll), outside: outside.map(part => letters(part.markdown)) };
    }
    const index = pdfIndex.current;
    // A second match in a title, hidden abstract, footnote or reference is ambiguous too.
    if (index.outside.some(part => part.includes(needle))) return;
    const found = index.find(quote);
    if (!found) return;
    const selected = readerSelection(found);
    const key = 'key' in event;
    const anchor = key ? [...native.range.getClientRects()].find(rect => rect.width && rect.height) : undefined;
    const stillSelected = () => {
      const selection = window.getSelection();
      const current = selection?.rangeCount ? selection.getRangeAt(0) : null;
      return current && current.startContainer === startContainer && current.endContainer === endContainer &&
        current.startOffset === startOffset && current.endOffset === endOffset && selection?.toString() === native.text;
    };
    const actions = menuFor('Passage actions', (_trigger, afterClose) => (
      <PassageMenuItems selection={{ ...selected, text: native.text }} onVisible={setSelectionMenu}
        onExplain={pointer => stillSelected() && afterClose(() => {
          if (pdfIndex.current !== index || !stillSelected()) return;
          const range = annotationRange(textScroll, found);
          if (!range || passageClipboardText(range) !== selected.text || !askAboutPassage(selected, '', pointer)) return;
          showText();
          const block = passageBlock(range.startContainer);
          requestAnimationFrame(() => {
            if (block?.isConnected && !block.closest('[inert], [data-reader-staged]')) scrollReaderPassage(textScroll, block, range, 'instant');
          });
        })} />
    ), { handlesSelection: true, anchor });
    if (key) actions?.onKeyDown(event);
    else actions?.onContextMenu(event);
  };
  const pdfSelectionEvents = desktop && pdfOnScreen ? {
    onContextMenuCapture: pdfSelectionMenu,
    onDoubleClickCapture: pdfSelectionMenu,
    onClickCapture: (event: ReactMouseEvent<HTMLElement>) => {
      if (event.ctrlKey && event.button === 0 && event.detail) pdfSelectionMenu(event);
    },
    onKeyDownCapture: (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) pdfSelectionMenu(event);
    },
  } : undefined;
  const passageContextMenu = (event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>) => {
    cancelClick();
    const text = textScroll;
    const target = event.target;
    if (!(target instanceof Element) || !text?.contains(target) || target.closest('.vn-pop-positioner')) return;
    if (editing) {
      event.preventDefault();
      return;
    }
    const key = 'key' in event;
    let pending = taken;
    const native = menuSelection(event.nativeEvent)?.range;
    const picked = native ? passageFromRange(text, native) ?? undefined : undefined;
    const block = passageBlock(target) ?? text;
    // The note being written stays in Notes: the keys act on what is selected on the page.
    if (key && panelNotes && picked) pending = null;
    if (pending && !key && !target.closest('.vn-handle') && !painter.current?.at(target, event.clientX, event.clientY, 'pending')) {
      // The pending wash fills the line height. During its first paint use the range itself.
      const current = annotationRange(text, pending);
      if (!current || !isInsideRange(event.nativeEvent, current)) {
        // The popover only passes a press outside its selection when its draft is empty.
        if (!panelNotes) dismissPassage();
        else if (cards.leaveIntact()) block.focus({ preventScroll: true });
        pending = null;
      }
    }
    const selected = pending ?? (picked && readerSelection(picked));
    const actionsFor = (run: () => void) => () => { if (block.isConnected && text.isConnected) run(); };
    if (selected) {
      // A short selection and both handles stay visible above or below the popup.
      const bounds = (selected.anchor ?? annotationRange(text, selected))?.getBoundingClientRect?.();
      const anchor = bounds && bounds.height > 0 && bounds.height < window.innerHeight / 3
        ? new DOMRect(key ? bounds.left : event.clientX, bounds.top - 8, 0, bounds.height + 16) : undefined;
      const actions = menuFor('Passage actions', (_trigger, afterClose) => (
        <PassageMenuItems selection={selected} onVisible={setSelectionMenu}
          onNote={notesOn ? () => afterClose(actionsFor(() => {
            if (panelNotes && pending && cards.openId) cards.resume(cards.openId);
            else if (pending) passageEditor.current?.focus();
            else if (picked && panelNotes) cards.write(picked, block);
            else if (picked) {
              notes.pickPassage(picked, block);
              window.getSelection()?.removeAllRanges();
            }
          })) : undefined}
          onHighlight={notesOn ? () => afterClose(actionsFor(() => {
            // On the words being noted, it takes what is written with it. The menu is still giving the
            // focus back, and the field that goes hands it to its card.
            const noted = panelNotes && pending && cards.openId;
            if (noted) window.setTimeout(() => cards.save(cards.drafts.read(noted)?.note.trim() ?? ''));
            else if (pending) notes.highlightPending(pending, passageEditor.current?.save);
            else if (picked) highlightWords(picked, ink);
          })) : undefined}
          onExplain={notesOn && agentSession && !agentSession.running && agentDocument
            ? pointer => afterClose(actionsFor(() => askAboutPassage(selected, '', pointer))) : undefined}
          onAsk={asksAgent ? pointer => afterClose(actionsFor(() => { passageChat.discuss(selected, pointer, ink); })) : undefined}
        />
      ), { handlesSelection: true, anchor });
      if (key) actions?.onKeyDown(event);
      else actions?.onContextMenu(event);
      return;
    }
    if (native || target.closest('button, img, input, textarea')) return;
    if (!key) {
      const id = painter.current?.at(target, event.clientX, event.clientY, 'context');
      const saved = id && passages.find(item => item.id === id);
      if (saved) {
        const point = new DOMRect(event.clientX, event.clientY, 0, 0);
        const actions = menuFor('Highlight actions', (_trigger, afterClose) => (
          <HighlightMenuItems passage={saved} text={highlightedText(text, saved)}
            onShowNote={() => afterClose(actionsFor(() => showNoteInSidebar(saved)))}
            onNote={panelNotes && saved.kind !== 'ai' ? () => afterClose(actionsFor(() => cards.writeOn(saved, block))) : undefined}
            onAsk={asksAgent ? pointer => afterClose(actionsFor(() => askAboutSaved(saved, pointer))) : undefined}
            onChangeColor={() => afterClose(actionsFor(() => {
              setActions({ passage: saved, origin: block, anchor: { getBoundingClientRect: () => point } });
            }))}
            onDelete={() => afterClose(actionsFor(() => removePassage(saved)))}
          />
        ), { handlesSelection: true });
        actions?.onContextMenu(event);
        return;
      }
    }
    if (target.closest('a')) return;
    if (key) textActions?.onKeyDown(event);
    else textActions?.onContextMenu(event);
  };
  const stageStyle = agentSession ? { ...notesWidthStyle, '--agent-user-w': `${agentSession.settings.panelWidth}px` } as CSSProperties : notesWidthStyle;
  useEffect(() => {
    if (!canSummarize || fullText === undefined || connectionIsFrugal()) return;
    const prepare = () => { void PaperReader.preload().catch(() => undefined); };
    if ('requestIdleCallback' in window) {
      const idle = window.requestIdleCallback(prepare);
      return () => window.cancelIdleCallback(idle);
    }
    const timer = setTimeout(prepare, 1000);
    return () => clearTimeout(timer);
  }, [canSummarize, fullText]);
  // A tab no longer offered once the paper's text is in (the text turned to the PDF) is left for the paper.
  if (fullText !== undefined && shown !== tab.view) setTab({ view: 'paper', from: 0, turn: tab.turn, instant: true });

  // The field of the note being written, in its card in Notes (the Mac app).
  const composer = cards.openId && cards.passage && (
    <NoteComposer drafts={cards.drafts} id={cards.openId} passage={cards.passage}
      savedNote={cards.saved ? ownNote(cards.saved) : ''}
      busy={Boolean(cards.saved?.saving)}
      tooLong={!cards.saved && exceedsQuoteLimit(cards.passage.quote, cards.passage.endQuote)}
      formulas={noteFormulas}
      onWriting={cards.setWriting}
      onSave={cards.save}
      onClose={cards.close}
    />
  );
  // What was not saved and the reader has not been told: its cards say it in Notes, a notice anywhere else.
  const untold = cards.unsaved.filter(item => item.untold);

  const citedSummary = onReturnToFeed && showsPdf && !drawsPages && (
    <article className="ft-article cited-paper-summary">
      <PaperByline paper={readerPaper} />
      {paper.abstract && <section className="ft-abstract"><h2 className="ft-kicker">Abstract</h2><p lang={paper.language}><ScientificText>{paper.abstract}</ScientificText></p></section>}
    </article>
  );

  // Back uncovers the paper as the page slides away. Restore the controls and focus on the
  // link that opened the page only once it has gone. Another Back can still close the viewer.
  const unpark = () => {
    // Focus left in the page sliding off, which is about to go, comes off it: keys would act there.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest('.page-transition[data-over-reader]')) focused.blur();
    setHeldUnder(false);
    setArrival('reveal');
    setUncovering(true);
  };
  const wake = useCallback(() => {
    setUncovering(false);
    setParked(false);
    setKept(true);
    setUncovered(count => count + 1);
    setOpen(true);
  }, [setOpen]);
  // It wakes when the page over it has slid off (the end of that page's leave, page-transition.css),
  // not when its own brightening ends: that starts a commit or two before the page moves, and woke
  // the paper in the middle of the slide, which then lost its frames. The backstop is for a leave that
  // never ends (a window in the background).
  useEffect(() => {
    if (!uncovering) return undefined;
    const slidOff = (event: AnimationEvent) => {
      if (event.target instanceof Element && event.target.matches('.page-transition[data-over-reader][data-page-motion="leave"]')) wake();
    };
    document.addEventListener('animationend', slidOff, true);
    // A page that leaves another way (a fade, when the router cannot tell the direction) ends no slide:
    // it wakes once the page leaving over it has gone. Only that page counts once it is seen leaving
    // (`data-leave-direction`): a reader opened over a page itself opened from a reader keeps that
    // page under it. Until then, any page opened from a reader does, as a page marked late would
    // otherwise wake the paper in the middle of the slide.
    let frame = 0;
    let seenLeaving = false;
    const gone = () => {
      const leaving = document.querySelector('.page-transition[data-over-reader][data-leave-direction]');
      if (leaving) seenLeaving = true;
      if (seenLeaving ? !leaving : !document.querySelector('.page-transition[data-over-reader]')) wake();
      else frame = requestAnimationFrame(gone);
    };
    frame = requestAnimationFrame(gone);
    const backstop = setTimeout(wake, UNCOVER_BACKSTOP_MS);
    return () => {
      document.removeEventListener('animationend', slidOff, true);
      cancelAnimationFrame(frame);
      clearTimeout(backstop);
    };
  }, [uncovering, wake]);

  const showVersions = edited.available && (shown === 'paper' || shown === 'listen');
  const hasTools = showVersions || (viewSwitch && shown === 'paper');
  const covering = heldUnder && !parked;
  const controls = (
    <div className="pdf-topbar" ref={setTopbar} hidden={Boolean(readerToolbar) && !open && !uncovering && !covering}
      inert={Boolean(readerToolbar) && !open} data-exit={covering ? 'hold' : undefined} data-window-drag="">
      {onReturnToFeed && !fromAgent ? <ReaderReturnControls back={handleClose} close={onReturnToFeed} shell={Boolean(readerToolbar)} /> : <DialogClose render={<Button variant="ghost" size="icon-sm" />} aria-label={'Close paper'} title={'Close'}>
        {readerToolbar ? <><CaretLeft size={14} weight="bold" aria-hidden /><span className="reader-page-label">Paper</span></> : <X size={18} aria-hidden="true" />}
      </DialogClose>}

      {/* The bar names the paper once the article's own title has scrolled
          away, rising in from below; it leaves the way it came. Where the paper
          has other tabs (an AI summary, Listen), the bar holds them instead. */}
      {tabs.length > 1 ? <ReadingTabs current={shown} warmEditor={warmEditor} views={tabs} listenReason={desktop ? listenReason : undefined} onChange={choose} /> : <AnimatePresence initial={false}>
        {!tucked && (
          <motion.h3
            key="title"
            className="pdf-title"
            initial={{ opacity: 0, transform: 'translateY(40%)' }}
            animate={{ opacity: 1, transform: 'translateY(0%)' }}
            exit={{ opacity: 0, transform: 'translateY(40%)' }}
            transition={{ duration: MOTION_BASE_S, ease: EASE_OUT }}
          >
            {paper.title}
          </motion.h3>
        )}
      </AnimatePresence>}

      {/* The Mac app reads a paper as text first. Where it also has a PDF, the bar's far
          end switches between the two; the other tabs put their own controls there. */}
      <div className="pdf-view-tools" hidden={!hasTools}>
      {/* The reader's own version, when they built one: the original is always one press away. */}
      {edited.available && (
        <VersionSwitch
          shown={editedShowing ? 'edited' : 'original'}
          pending={!editedShowing && edited.version ? 'edited' : null}
          instant={parked || versionMotion === 'instant'}
          hidden={!showVersions}
          onChoose={(version, { keyboard }) => {
            navigationTurn.current++;
            setVersionMotion(keyboard ? 'instant' : 'switch');
            setViewByPointer(!keyboard);
            setView('text');
            if (version === 'edited') edited.showEdited();
            else edited.showOriginal();
          }}
        />
      )}
      {viewSwitch && (
        <ReadingToggleGroup
          current={view}
          instant={parked || shown !== 'paper' || !viewByPointer}
          className="pdf-view-switch"
          data-hidden={shown !== 'paper' || undefined}
          inert={shown !== 'paper'}
          aria-label="Paper view"
          onValueChange={([next], { event }) => {
            if (next !== 'text' && next !== 'pdf') return;
            // A click with no count came from a key (or assistive technology).
            setViewByPointer(event instanceof MouseEvent && event.detail > 0);
            setView(next);
          }}
          {...trackFocusWithText}
        >
          <ToggleGroupItem value="text"><TextAlignLeft size={14} aria-hidden="true" />Text</ToggleGroupItem>
          <ToggleGroupItem value="pdf" onPointerEnter={warmPdf} onFocus={warmPdf}><FilePdf size={14} aria-hidden="true" />PDF</ToggleGroupItem>
        </ReadingToggleGroup>
      )}
      </div>
      {readerToolbar && hasAgent && (
        <button type="button" className="pdf-window-chat" aria-label="Toggle agent chat"
          aria-pressed={agent.open} aria-controls={AGENT_PANEL_ID} aria-keyshortcuts={platformKeys('Meta+j')}
          title={`${agent.open ? 'Hide' : 'Open'} chat (${desktopShortcut('⌘J')})`}
          onClick={event => toggleAgent(event.detail > 0 ? 'pointer' : 'keyboard')}>
          <SidebarSimple size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  );

  return (
    <ReaderCloseContext.Provider value={readerClose}>
    <ReaderActiveContext.Provider value={readerVisible}>
    {/* Keep clicks and wheel events off both the reader and the page beneath until the slide ends. */}
    {uncovering && createPortal(<div className="pdf-uncover-sheet" aria-hidden="true" ref={stopWheel} />, document.body)}
    <Dialog
      open={open}
      modal={!readerToolbar}
      disablePointerDismissal={Boolean(readerToolbar)}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return;
        if (readerToolbar && details.reason === 'escape-key' && document.documentElement.dataset.sidebar === 'overlay') {
          details.cancel();
          details.allowPropagation();
          return;
        }
        // Escape lets go of the words selected in the text, leaves the note being written and puts
        // the tool down, in that order, before it closes the paper.
        const onText = readerVisible && showsText && shown === 'paper';
        const writing = onText && cards.openId;
        const selection = window.getSelection();
        const selected = desktop && onText && selection && !selection.isCollapsed && textScroll?.contains(selection.anchorNode);
        if (details.reason === 'escape-key' && (selected || writing || tool)) {
          details.cancel();
          if (selected) selection.removeAllRanges();
          else if (writing) cards.close();
          else setTool(null);
          return;
        }
        handleClose();
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (nextOpen) {
          setKept(false);
          return;
        }
        // Covered by a page opened from it, the viewer keeps its panes and citation tray for
        // Back. Reading aloud stops (`canListen`) and the agent's tour lets the view go, as when
        // the reader scrolls.
        if (heldUnder && onPark) {
          setParked(true);
          setKept(true);
          if (agentMarks.following) agentMarks.unfollow();
          if (onPark(unpark, () => { if (live.current) onClose(); })) return;
          setParked(false);
          setKept(false);
        }
        onClose();
        afterClose.current?.();
      }}
    >
      <DialogContent
        ref={setPopup}
        className="pdf-overlay"
        overlayClassName="pdf-scrim"
        showClose={false}
        closeLabel={'Close paper'}
        aria-label={'Paper viewer'}
        finalFocus={() => {
          // A connected card restores focus to its own Back control. The
          // viewer's previous trigger can belong to a hidden result below it.
          if (!heldUnder && !leavingTo.current) return !menu.hasGraphCard?.();
          // Quick search has handed focus to the title bar. Sending it back
          // to main now would move the caret into the first result.
          if (heldUnder && liveRoute().pathname === '/search') return false;
          return document.getElementById('main-content') ?? false;
        }}
        // Back lets the citation tray or About this paper place focus when it reopens.
        // A reader woken with focus already in it keeps focus. Otherwise focus goes to the
        // first control of its bar, named here: the primitive's own search for it checked every
        // focusable element of the paper, every passage of it for a signed-in reader.
        initialFocus={() => {
          if (document.querySelector('.ft-tray[data-arrival="reveal"], .pc-about--reader[data-open]')) return false;
          if (popup?.contains(document.activeElement)) return false;
          const first = topbar?.querySelector<HTMLElement>('button, a[href]')
            ?? readerToolbar?.querySelector<HTMLElement>('.pdf-topbar:not([hidden]) :is(button, a[href])');
          if (readerToolbar && document.activeElement?.closest('[inert]')) first?.focus({ preventScroll: true });
          return first ?? true;
        }}
        data-page-layer={pageLayer}
        data-exit={heldUnder ? 'hold' : undefined}
        data-arrival={arrival === 'reveal' ? 'reveal' : undefined}
        data-parked={kept || undefined}
        inert={parked && !parkedText}
        aria-hidden={parkedText || undefined}
        onFocusCapture={event => {
          if (!event.currentTarget.contains(event.target)) return;
          if (parkedText) {
            event.target.blur();
          } else if (readerToolbar && !event.relatedTarget) {
            // Sonner can restore focus during a blur, with no related target.
            // Base UI only resumes a non-modal portal's tab stops when it sees
            // focus arrive from outside. Notify the portal, not the control.
            const portal = event.currentTarget.closest('[data-slot="dialog-portal"]');
            portal?.dispatchEvent(new FocusEvent('focusin', { relatedTarget: document.body }));
          }
        }}
        data-shell={readerToolbar ? '' : undefined}
        data-tools={hasTools || undefined}
        aria-modal={parked ? undefined : !readerToolbar}
        data-opened-over={isDesktop() ? openedOver : undefined}
        data-uncovering={uncovering || undefined}
        keepMounted={Boolean(onPark)}
        asleep={parked}
      >
        {/* Menus and dialogs portalled out of the viewer keep their keys. */}
        <div className="pdf-viewer" onKeyDown={zoomShown ? event => {
          const target = event.target;
          if (target instanceof Node && (event.currentTarget.contains(target) || topbar?.contains(target))) pdfZoomShortcut(event, pdfZoom);
        } : undefined}>
          {readerToolbar ? createPortal(controls, readerToolbar) : controls}

          {/* Under the AI summary tab the paper stays mounted, so its place waits, but out of reach. */}
          <div className="pdf-stage" ref={stage} style={stageStyle} data-notes-open={(notesOn && notesOpen) || undefined} data-agent-open={(hasAgent && agent.open) || undefined} data-arrive={(shown === 'paper' && tab.turn > 0 && !tab.instant) || undefined} data-covered={shown !== 'paper' ? shown : undefined} data-instant={(tab.instant && tab.turn > 0) || undefined} inert={summaryOpen} {...trackFocusWithText}>
            {sourceOpen && !edited.editorReady && <ViewerLoading label="Loading the editor..." />}
            {sourceKept && sourceScope && (
              <Suspense fallback={latexOpen ? <ViewerLoading label="Loading the editor..." /> : null}>
                <LatexEditorPane
                  scope={sourceScope}
                  onOpenInReader={async (buildId, withPointer) => { await edited.openInReader(buildId, withPointer, true, sourceId); }}
                  readerFailure={readerError ? { message: readerError, ...(retryReader ? { retry: retryReader } : {}) } : undefined}
                  readerAnnotations={annotationInput.snapshot}
                  readerAnnotationsStatus={readerAnnotations}
                  readerAnnotationsProblem={notes.savedSnapshot?.problem ?? null}
                  readerAnnotationSync={annotationSync}
                  readerAnnotationsReconnect={notes.resubscribe}
                  arxivId={sourceId ? undefined : paper.arxivId}
                  title={paper.title}
                  hidden={!latexOpen}
                  reviewHighlights={latexOpen && !sourceId && tab.reviewHighlights}
                  readerVisible={readerVisible}
                  selectedReaderTab={() => topbar?.querySelector<HTMLElement>('[data-view][aria-pressed="true"]') ?? null}
                  instant={tab.instant}
                  agent={hasAgent ? { id: AGENT_PANEL_ID, open: agent.open, instant: agent.instant, onToggle: withPointer => toggleAgent(withPointer ? 'pointer' : 'keyboard') } : null}
                  reconstruct={agentSession ? {
                    title: paper.title,
                    abstract: paper.abstract,
                    doc: originalFullText,
                    license: paper.license,
                    textFailed,
                    pdf: originalPages?.doc || pdfReconstructionUrl ? {
                      existingDoc: originalPages?.doc ?? null,
                      pdfUrl: pdfReconstructionUrl || null,
                      sourceUrl: relaySourceUrl || fullTextUrl || null,
                      pageCount: originalPages?.doc?.numPages ?? null,
                    } : null,
                    blocked: reconstructBlocked,
                    agentName: reconstructAgentName,
                    send: sendReaderRequest,
                    onRetryText: retryText,
                    onReadPaper: () => choose('paper'),
                  } : null}
                />
              </Suspense>
            )}
            {agentSession && (
              <Suspense fallback={null}>
                <AgentPanel
                  id={AGENT_PANEL_ID}
                  open={agent.open}
                  instant={agent.instant}
                  arrive={agent.arrive}
                  session={agentSession}
                  draftOwner={draftOwner}
                  passageDraft={passageChat.passageDraft}
                  answerNotes={agentDocument && notesOn && shown === 'paper' ? {
                    paperKey: editorPaperKey, buildId: readyBuildId ?? null,
                    passageBuilds: edited.passageBuilds, passages: notes.passages,
                    answerLimit: notes.answerLimit, readStatus: notes.readStatus, reconnect: notes.resubscribe,
                    save: async (passage, note, previous, location) => {
                      fillText();
                      const range = textScroll && annotationRange(textScroll, passage);
                      if (!range || (passage.endSectionId && passageBlock(range.endContainer)?.dataset.passage !== passage.endSectionId)
                        || (passage.text !== undefined && passageClipboardText(range) !== passage.text)) {
                        toastError('This passage has changed. Select it again to add a note.');
                        return;
                      }
                      await notes.saveAnswer(passage, note, previous, agentSession.settings.permissions.editPaperSource && !sourceId ? location : undefined);
                    },
                    show: note => revealAnnotation(passages.find(item => item.id === note.id) ?? note),
                    locate: (passage, pointer) => {
                      const target = inDisplayedBuild(passage);
                      if (passage.buildId !== (readyBuildId ?? null)) {
                        showPassageAbstract(target);
                        fillText();
                        if (!textScroll || !draftRange(textScroll, target)) {
                          toastError('This passage is unavailable in the version on screen.');
                          return;
                        }
                      }
                      passageChat.locate(target, pointer);
                    },
                  } : undefined}
                  paper={paper}
                  doc={agentDocument}
                  latestBuildId={edited.latestBuildId}
                  sourceId={sourceId}
                  showingEditedSource={editedShowing}
                  editedPdfOnly={editedPdfOnly}
                  readerAnnotations={readerAnnotations}
                  readerVisible={readerVisible}
                  readerNoticesVisible={readerNoticesVisible}
                  abstractShown={abstractShown}
                  onClose={withPointer => { if (agent.open) toggleAgent(withPointer ? 'pointer' : 'keyboard'); }}
                  onLeaveTo={leaveTo}
                  onOpenCard={openCard}
                  onMoved={settleAgentColumn}
                  uncovered={uncovered}
                />
              </Suspense>
            )}
            {!editedShowing && textFailed && (
              <div className="pdf-text-failed" role="status">
                <p>The text of this paper could not be loaded right now.</p>
                <Button variant="outline" size="sm" onClick={retryText}>Try again</Button>
              </div>
            )}
            {(fullText === undefined || sheetLeaving) && (
              <ViewerLoading label="Loading paper..." ref={loadingSheet} waits={desktop} leaving={sheetLeaving}
                paperTitle={desktop && !restored && shown === 'paper' ? paper.title : undefined} />
            )}

            {notesOn && !coarsePointer && textScroll && taken && (
              <PassageHandles
                root={textScroll}
                acrossPassages={desktop}
                onMenu={desktop ? passageContextMenu : undefined}
                onCancel={cards.close}
                clipboardText={taken.text}
                range={() => annotationRange(textScroll, dragged ?? taken)}
                onMove={(range) => setDragged(passageFromRange(textScroll, range))}
                onEnd={(range) => {
                  setDragged(null);
                  const passage = range && passageFromRange(textScroll, range);
                  if (!passage) return;
                  if (panelNotes) cards.adjust(passage);
                  else notes.pickPassage(passage, notes.origin);
                }}
              />
            )}
            {mountedText && (
              // In the Mac app the text stays laid out under the PDF (`data-under-pdf`); elsewhere it
              // leaves the page, as it did before. Kept under a My version without Reader text, the
              // Original's text is no one's text (`kept`): it gives up its ref, so nothing reads or
              // marks it meanwhile.
              <div className="ft-scroll" hidden={!desktop && !showsText} data-under-pdf={desktop && !showsText ? (fullText ? '' : 'kept') : undefined} inert={shown !== 'paper' || !showsText} tabIndex={shown === 'paper' && showsText ? 0 : -1} role="region" aria-label="Paper text" aria-hidden={shown !== 'paper' || !showsText || undefined} ref={fullText ? textScrollRef : undefined}
                data-highlighter={highlighter ? ink : undefined}
                data-note-tool={tool === 'note' ? '' : undefined}
                style={!desktop && notesOn && hoveredPassage ? { cursor: 'pointer' } : undefined}
                onScroll={actions && actions.anchor !== actions.origin ? () => setActions(null) : undefined}
                onContextMenu={desktop ? passageContextMenu : undefined}
                onMouseDown={desktop ? event => {
                  // Without notes the selection is all the engine's; it is only held on the text past its edges.
                  const text = event.currentTarget;
                  // A press on the scrollbar, which macOS draws in the last 16px beside the text or
                  // over it, is not one in the text.
                  const onScrollbar = event.target === text && event.nativeEvent.offsetX >= text.offsetWidth - 16;
                  if (!notesOn) {
                    if (event.button === 0 && !event.ctrlKey && !onScrollbar) extendSelectionPastEdges(text);
                    return;
                  }
                  cancelClick();
                  if (event.button === 2 || event.ctrlKey || (event.detail === 2 && highlightAt(event))) event.preventDefault();
                  if (event.button !== 0 || event.ctrlKey) return;
                  const target = event.target as Element;
                  closedEditor.current = false;
                  inked.current = false;
                  if (onScrollbar) return;
                  // A press in the text starts over: it closes the popover, whose own close on the
                  // click that follows would take a passage selected by this press with it. In Notes,
                  // a note with words in it stays open.
                  closedEditor.current = notes.pending !== null;
                  if (closedEditor.current) dismissPassage();
                  cards.leaveIntact();
                  // WebKit ends a paragraph at each formula, so its own third click takes a piece of one.
                  const unit = event.detail >= 3 ? clickedUnit(target) : null;
                  if (unit) {
                    event.preventDefault();
                    window.getSelection()?.selectAllChildren(unit);
                  }
                  // Keep drags over the controls in the text, including over the portalled toolbar.
                  const viewer = text.closest('.pdf-overlay');
                  viewer?.setAttribute('data-selecting', '');
                  readerToolbar?.setAttribute('data-selecting', '');
                  const held = new window.AbortController();
                  const letGo = () => {
                    held.abort();
                    viewer?.removeAttribute('data-selecting');
                    readerToolbar?.removeAttribute('data-selecting');
                  };
                  window.addEventListener('mouseup', (up) => {
                    letGo();
                    // Let go of outside the text, the tool has still taken what it selected.
                    if (up.button === 0 && !(up.target instanceof Node && text.contains(up.target))) strokeNow.current();
                  }, { capture: true, signal: held.signal });
                  extendSelectionPastEdges(text);
                  // A link or a figure dragged out of the text, or another window coming forward, ends with no mouseup.
                  window.addEventListener('dragstart', letGo, { capture: true, signal: held.signal });
                  window.addEventListener('blur', letGo, { signal: held.signal });
                } : undefined}
                // In the Mac app a selection stays a selection when it is let go; its menu and the
                // tools are what make a passage of it.
                onMouseUp={notesOn && !coarsePointer ? event => {
                  if (event.button !== 0) return;
                  if (!desktop) notes.pick(textScroll);
                  else if (!tool || event.ctrlKey || (event.detail === 2 && highlightAt(event))) return;
                  // The word a second click took waits for a third, which takes the paragraph in its place.
                  else if (event.detail === 2) pendingClick.current = window.setTimeout(() => strokeNow.current(), doubleClickInterval());
                  else markSelection();
                } : undefined} onDoubleClick={desktop && notesOn ? editHighlightAt : undefined} onClick={notesOn ? openHighlightAt : undefined} onMouseMove={notesOn && !desktop && !coarsePointer ? pointAtHighlight : undefined} onMouseLeave={desktop ? undefined : () => setHoveredPassage(null)} onKeyUp={notesOn && !coarsePointer && !desktop ? (event) => { if (event.key === 'Shift') notes.pick(textScroll); } : undefined} onKeyDown={desktop || notesOn ? (event) => {
                const block = event.target as HTMLElement;
                if (desktop && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
                  passageContextMenu(event);
                  return;
                }
                if (!notesOn || !block.matches('[data-passage]') || event.key !== 'Enter') return;
                event.preventDefault();
                if (notes.pending || editing) return;
                if (panelNotes) enterOnParagraph(block);
                else notes.pickBlock(block);
              } : undefined}>
                <ReaderDocument nativeLayout={desktop} fillsInFrames={fillsInFrames} onFilled={desktop ? setFilledText : undefined} ref={readerDocument} scroller={textScroll} transition={parked ? 'instant' : undoTransition(versionMotion, fullText, restoring, editorScope?.paperKey)} readerActive={shown === 'paper' && showsText} key={`${uid}:${paper.id}`} doc={mountedText} onViewPdf={showPdf} paper={readerPaper} showAbstract={abstractShown} passageHint={uid ? 'viewer-passage-hint' : undefined} held={heldUnder} parked={parked} uncovered={uncovered} />
              </div>
            )}
            {/* Not under the editor: its links would be keyboard stops behind it. */}
            {fullText && showsText && !sourceOpen && (!desktop || shown === 'paper') && <OutlineRail {...outline} inert={desktop && !readerVisible} />}
            {desktop && (edited.showing || edited.loading || liveBuild.status !== 'idle' || offerNotice || readerError || annotationWarning) && (
              <Suspense fallback={null}>
                <EditedReader
                  key={JSON.stringify([uid, editorScope?.paperKey])}
                  parked={!open || parked || Boolean(heldUnder) || (shown !== 'paper' && shown !== 'listen')} version={editedShowing ? edited.kept : null}
                  pdfOnlySaid={pdfOnlySaid === pdfOnlyNoticeKey} onPdfOnlySaid={() => setPdfOnlySaid(pdfOnlyNoticeKey)}
                  editing={agentEditingSource}
                  returnFocus={noticeFocusTarget}
                  readerError={readerError && retryReader && !offerNotice ? {
                    message: readerError,
                    retrying: readerChanges.error ? readerChanges.retrying : edited.retrying,
                    onRetry: retryReader,
                    onDismiss: dismissReaderError,
                  } : undefined}
                  offer={offerNotice && agentSession ? {
                    agent: AGENT_NAMES[offerNotice.agent],
                    kind: offerNotice.kind,
                    status: offerNotice.status,
                    inChat: offerNotice.markdown !== undefined,
                    ...(offerNotice.status === 'adding' ? addingProgress(offerNotice) : {}),
                    failure: offerNotice.failure?.code ?? (offerNotice.status === 'failed' ? 'other' : undefined),
                    restored: offerNotice.restored,
                    onAdd: withPointer => agentSession.answerReaderOffer(offerNotice.replyId, 'reader', withPointer),
                    onKeep: () => {
                      if (offerNotice.failure?.code === 'not_shown' && failedBuild === offerNotice.buildId) edited.dismissError();
                      agentSession.answerReaderOffer(offerNotice.replyId, 'chat');
                    },
                    onCancel: () => agentSession.cancelReaderOffer(offerNotice.replyId),
                    // The panel opens on the chat that asked it, beside this paper, where its card says
                    // why it was not added and what can still be done; focus goes to the panel's field.
                    onShowChat: () => {
                      if (agent.open) stage.current?.querySelector<HTMLElement>(`#${AGENT_PANEL_ID}-input`)?.focus({ preventScroll: true });
                      else toggleAgent('keyboard');
                      agentSession.showBeside(agentPaperKey(paper));
                      void agentSession.openChatIn(offerNotice.projectId, offerNotice.chatId);
                    },
                  } : undefined}
                  onUpdateReader={async (withPointer, signal) => {
                    setVersionMotion(withPointer ? 'revision' : 'instant');
                    if (await edited.updateFromSource(signal)) setView('text');
                  }}
                  liveBuild={liveBuild} loading={edited.loading}
                  annotationWarning={annotationWarning}
                  onOpenEditor={withPointer => choose('source', { keyboard: !withPointer, reviewHighlights: true })}
                  onShowNewest={withPointer => { setView('text'); setVersionMotion(withPointer ? 'revision' : 'instant'); edited.showNewest(); }}
                  onShown={edited.markShown}
                />
              </Suspense>
            )}
            {agentSession && (() => {
              const reply = agentSession.chat.messages.at(-1);
              const agentName = reply?.role === 'agent' ? AGENT_NAMES[reply.agent] : 'Your agent';
              const highlighting = agentSession.running && agentMarks.made > 0;
              return (
                <>
                  {/* Mounted before it has anything to say, so the first highlight is announced; the chat announces the rest when the answer ends. */}
                  <p className="visually-hidden" role="status">{highlighting ? `${agentName} is highlighting the paper.` : agentMarks.touring ? 'Following the highlights.' : ''}</p>
                  {/* What the session says of this paper's Reader while the panel, closed and inert, cannot
                      (`readerSays`): a version asked here, or added. Here rather than with the notices, which
                      come and go with the offer. Keyed, so the same words said again are heard again. */}
                  <p className="visually-hidden" role="status">
                    {readerSays ? <span key={`said-${readerSays.n}`}>{readerSays.text}</span> : null}
                  </p>
                  <AgentFollow visible={agentMarks.canFollow && agentMarks.made > 0 && !agentMarks.following && (showsText || pdfMarks !== null) && shown === 'paper'}
                    agent={agentName} made={agentMarks.made} onFollow={agentMarks.follow} returnFocus={() => pdfMarks?.scroller ?? textScroll} />
                </>
              );
            })()}
            {notesOn && <NotesSidebar id="viewer-notes" open={notesOpen} passages={passages}
              quoteParts={quoteParts} highlightText={desktop && textScroll ? passage => highlightedText(textScroll, passage) : undefined} readStatus={notes.readStatus} onReconnect={notes.resubscribe} active={notes.active} aiOnly={aiOnly} onAiOnlyChange={setAiOnly} thinking={notes.busy === 'asking' ? { at: 0, label: 'Reading the passage…' } : null} onGoTo={passage => goToNote(passage, true)} onActions={desktop ? (passage, button, afterDelete) => {
              notes.pickId(passage.id);
              setActions({ passage, origin: button, anchor: button, afterDelete });
            } : undefined} onRemove={removePassage} onClose={() => changeNotesOpen(false)}
              tools={panelNotes ? { on: tool, ink, onTool: pickTool, onInk: setInk } : undefined}
              cards={panelNotes ? { ...cards, composer, onGoTo: passage => goToNote(passage, true) } : undefined}
              onAsk={asksAgent ? askAboutSaved : undefined} />}
            {readerVisible && popup && <UnsavedNotice failures={untold} listed={panelNotes && textOnScreen && shown === 'paper' && notesOpen && !aiOnly} reader={popup}
              onRetry={() => cards.retryAll(untold)} onTold={cards.drafts.tell} />}
            {notesOn && shown === 'paper' && actions && editing && textScroll && (
              <HighlightActions key={editing.id} passage={editing} anchor={actions.anchor} returnFocus={actions.origin}
                onNote={panelNotes && editing.kind !== 'ai' ? () => cards.writeOn(editing, actions.origin.closest('.vn-side') ? null : actions.origin) : undefined}
                onAsk={asksAgent ? pointer => askAboutSaved(editing, pointer) : undefined}
                onColor={color => recolorUserHighlight(uid, editing.id, color)}
                onCopy={async () => {
                  const text = highlightedText(textScroll, editing);
                  if (!text) throw new Error('The full passage is unavailable.');
                  await copyText(text);
                }}
                onDelete={() => {
                  setActions(null);
                  removePassage(actions.passage);
                  return actions.afterDelete?.isConnected ? actions.afterDelete : actions.origin;
                }}
                onClose={() => setActions(current => current === actions ? null : current)}
              />
            )}
            <PassageEditorPresence>{notesOn && !panelNotes && notes.pending?.anchor && (
              <PassageEditor ref={passageEditor}
                menuOpen={selectionMenu} sheet={coarsePointer}
                key={desktop ? undefined : `${notes.pending.sectionId}:${notes.pending.quote}`}
                quote={notes.pending.text ?? passageQuote(notes.pending)}
                selectionTooLong={exceedsQuoteLimit(notes.pending.quote, notes.pending.endQuote)}
                clipboardText={notes.pending.text}
                anchor={notes.pending.anchor}
                busy={notes.busy !== 'idle'}
                error={notes.failed !== null}
                initialNote={notes.failed?.note ?? ''}
                initialColor={notes.failed?.color}
                returnFocus={notes.origin ?? textScroll}
                onSave={(note, color) => { void notes.save(note, color, passages); }}
                askAgent={desktop && agentSession ? {
                  onAsk: (question, pointer) => {
                    if (!notes.pending) return false;
                    if (question.trim()) return askAboutPassage(notes.pending, question, pointer);
                    // Nothing asked yet: the passage waits in the chat for the reader's own words.
                    return passageChat.discuss(notes.pending, pointer, 'yellow');
                  },
                  disabled: agentSession.running || !agentDocument,
                  title: agentSession.running ? 'Your agent is answering.' : 'Ask your agent about this passage',
                } : undefined}
                ask={desktop ? undefined : {
                  price: notes.quota?.unlimited ? null
                    : notes.quota?.dailyLimit
                      ? <UsesCount left={notes.quota.remainingUses} limit={notes.quota.dailyLimit} />
                      : notes.canAsk ? '1 use' : 'no uses',
                  disabled: !enoughTextToAsk || !notes.canAsk,
                  title: !enoughTextToAsk ? `Select at least ${MIN_ANNOTATABLE_CHARS} characters to ask AI.` : notes.canAsk ? undefined : 'Today’s AI uses have run out.',
                  onAsk: (question) => {
                    setNotesOpen(true);
                    void notes.ask(question);
                  },
                }}
                onCancel={dismissPassage}
              />
            )}</PassageEditorPresence>
            {/* In a narrow window Notes stepped aside (`pickTool`): the way out is here. */}
            {tool && !notesOpen && (
              <Button variant="outline" size="sm" className="vn-touch-highlight" onClick={() => {
                // The button goes with the tool: the focus returns to the text it was working on.
                textScroll?.focus({ preventScroll: true });
                setTool(null);
              }}>
                {highlighter ? <Highlighter size={16} weight="fill" aria-hidden="true" /> : <NotePencil size={16} weight="fill" aria-hidden="true" />}
                {highlighter ? 'Done highlighting' : 'Cancel note'}
              </Button>
            )}
            {touchPassage && (
              <Button
                className="vn-touch-highlight"
                onClick={() => {
                  notes.pickPassage(touchPassage, textScroll);
                  window.getSelection()?.removeAllRanges();
                }}
              >
                <Highlighter size={18} aria-hidden="true" />
                Highlight
              </Button>
            )}
            {/* Described by every passage of the text for as long as the reader is signed in, whichever
                view is on screen: a hint that came and went with the view rewrote every block of a long
                paper at each press of Text or PDF. Out of the page while there is no text to annotate. */}
            {Boolean(uid) && <p id="viewer-passage-hint" className="visually-hidden" hidden={!notesOn}>{panelNotes ? 'Press Enter for actions on this passage.' : 'Press Enter to highlight this passage or add a note to it.'}</p>}
            {/* Mounted before a tool is picked up, so picking it up is announced. A stroke has no
                notice to announce it (use-viewer-notes.ts): the count says each one. */}
            {desktop && notesOn && (
              <p className="visually-hidden" role="status">
                {tool === 'note' ? 'Select text or click a highlight to write a note. Press Escape to cancel.'
                  : !highlighter ? (strokes === null ? '' : 'Highlighter off.')
                    : strokes ? `${strokes} ${strokes === 1 ? 'passage' : 'passages'} highlighted.`
                      : 'Highlighter on. Drag over the text to highlight it. Press Escape to put it down.'}
              </p>
            )}

            {/* The tools are the loaded paper's: none of them shows while it is asked for. */}
            {fullText !== undefined && (
            <ReadingDock
              title={paper.title} paper={paper} scroll={showsText ? textScroll : null}
              document={editedShowing && edited.kept ? { key: `${uid}:${editorScope?.paperKey}:${edited.kept.sourceRevision}`, lang: fullText?.lang, localOnly: true } : undefined}
              spoken={spoken} topbar={topbar} canListen={listenable && !parked} listening={shown === 'listen'} arrivalFrom={tab.from * 16}
              notes={notesOn ? { id: 'viewer-notes', open: notesOpen, count: notes.passages.length + cards.loose.length, onOpenChange: changeNotesOpen } : null}
              agent={hasAgent ? { id: AGENT_PANEL_ID, open: agent.open, onToggle: withPointer => toggleAgent(withPointer ? 'pointer' : 'keyboard') } : null}
              originalUrl={dockUrl}
              zoom={zoomShown ? pdfZoom : null} zoomFocusAfter={zoomFocusAfter}
              menu={{ paper: readerPaper, doc: originalFullText, fromCard: menu, onLeave: leaveThen, crossing: covering || uncovering }}
              contents={showsText && outline.items.length > 0 ? close => <OutlineList {...outline} onPick={close} /> : null}
            />
            )}

            {edited.kept && (edited.pdf.url || showsEditedPdf) && (
              <div className="pdf-view-layer" data-pdf="edited" ref={editedPdfPanel} role="group" aria-label="PDF of My version" tabIndex={-1} {...pdfSelectionEvents} hidden={!showsEditedPdf || shown !== 'paper'} inert={!showsEditedPdf || shown !== 'paper'}>
                {edited.pdf.build ? (
                  <EditedPdfBuild error={edited.pdf.build.error} panel={editedPdfPanel} onCancel={edited.cancelPdf} onRetry={edited.retryPdf} />
                ) : edited.pdf.error ? (
                  <EmptyState title="Your version’s PDF could not be opened" role="status" style={{ margin: 'auto' }} actions={
                    <Button variant="outline" onClick={edited.retryPdf}>Try again</Button>
                  }>{edited.pdf.error}</EmptyState>
                ) : edited.pdf.url ? (
                  <Suspense fallback={<ViewerLoading label="Loading your version’s PDF…" />}>
                    <PdfPages key={edited.pdf.url} readerActions={readerActions} src={edited.pdf.url} title={`${paper.title}: My version`}
                      onUnavailable={edited.pdfUnavailable} onUndrawable={edited.pdfUnavailable} onPages={setEditedPages}
                      arrive={!parked && (editedPdfOnly ? versionMotion !== 'instant' : desktop && viewByPointer)}
                      paused={!showsEditedPdf || shown !== 'paper'} zoom={desktop ? pdfZoom : null} />
                  </Suspense>
                ) : <ViewerLoading label="Loading your version’s PDF…" />}
              </div>
            )}

            {/* Keep the PDF's page, scroll and loading state, but take every surface out of sight and
                reach under covered tabs, and under the text and My version once the Mac app has
                opened it (`pdfOpened`); meanwhile its pages draw nothing (`paused`). */}
            <div className="pdf-view-layer" data-pdf="original" {...pdfSelectionEvents} hidden={shown !== 'paper' || !showsPdf} inert={shown !== 'paper' || !showsPdf}>
              {/* Over the iframe, which takes its place while it loads unseen. */}
              {canEmbed && !iframeLoaded && !showFallback && (
                <ViewerLoading label={'Loading PDF...'} />
              )}

              {/* Touch: the pages, drawn here */}
              {drawsPages && (
                <Suspense fallback={(
                  <ViewerLoading label={'Loading PDF...'} />
                )}>
                  <PdfPages readerActions={readerActions} src={relayUrl} title={paper.title} onUnavailable={handleRelayUnavailable} onUndrawable={handlePagesUndrawable} onDrawn={handlePagesDrawn} onPages={setOriginalPages}
                    arrive={desktop && viewByPointer && !parked} paused={shown !== 'paper' || !showsPdf} zoom={desktop ? pdfZoom : null} />
                </Suspense>
              )}

              {/* Touch hand-off: a PDF exists but cannot be drawn here, so the
                  browser's own viewer, the one that can page it, gets it. */}
              {usePageRenderer && showsPdf && !drawsPages && fullTextUrl && (
                <div className="pdf-fallback pdf-handoff" tabIndex={citedSummary ? 0 : undefined}>
                  {citedSummary}
                  <p role="status">{relayFailed || drawFailed
                    ? 'The PDF could not be loaded in the app.'
                    : 'This PDF can be opened in your browser.'}</p>
                  <a href={fullTextUrl} target="_blank" rel="noopener noreferrer" className="pdf-fallback-link">
                    {'Open the full PDF →'}
                    <NewTabHint />
                  </a>
                </div>
              )}

              {/* Fallback message. On touch it still owns the no-PDF case — the
                  hand-off card above only ever replaces it when there IS a PDF to
                  hand off. */}
              {shouldShowFallback && !(usePageRenderer && fullTextUrl) && !iframeLoaded && (
                <div className="pdf-fallback" tabIndex={citedSummary ? 0 : undefined}>
                  {citedSummary}
                  <p>{!fullTextUrl
                    ? ('No open-access PDF is available.')
                    : !pdfUrl
                      ? ('This PDF is hosted somewhere that refuses to be embedded — it opens in its own tab.')
                      : ('The PDF could not be loaded in the app.')}</p>
                  {externalUrl && <a href={externalUrl} target="_blank" rel="noopener noreferrer" className="pdf-fallback-link">
                    {fullTextUrl
                      ? ('Open the full PDF →')
                      : (`Open original source ${externalLinkDestination()} →`)}
                  </a>}
                </div>
              )}

              {/* PDF iframe */}
              {canEmbed && <iframe
                src={pdfUrl}
                className={`pdf-iframe ${iframeLoaded ? 'pdf-iframe--loaded' : ''}`}
                title={`PDF: ${paper.title}`}
                referrerPolicy="no-referrer"
                onLoad={() => setIframeLoaded(true)}
              />}
            </div>
          </div>
        </div>
        {summaryOpen && (
          <div className="pdf-summary">
            <Suspense fallback={null}>
              {institutionsSettled ? <PaperReader embedded paper={readerPaper} card={{ paper, menu }} onClose={handleClose} onLeave={leaveThen} /> : <ViewerLoading label="Loading paper..." />}
            </Suspense>
          </div>
        )}
      </DialogContent>
    </Dialog>
    </ReaderActiveContext.Provider>
    </ReaderCloseContext.Provider>
  );
}
