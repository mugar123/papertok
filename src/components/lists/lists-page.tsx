import { useDesktopPaperNotes } from '../../hooks/use-desktop-paper-notes.ts';
import { isDesktop, thisComputer } from '../../services/desktop.ts';
import type { QuerySnapshot } from 'firebase/firestore';
import type { Paper } from '../../models/paper.ts';
import type { ReaderMenu } from '../feed/paper-menu.tsx';
import type { ListSnapshot, OwnList } from '../../utils/own-lists.ts';
import type { MetadataRequest } from '../../utils/list-paper-metadata-plan.ts';
import type { SyncState } from '../../services/public-list-sync.ts';
import type { PublicPaperInput } from '../../services/public-list-payload.ts';
import type { ComponentProps, KeyboardEvent as ReactKeyboardEvent, MouseEvent, ReactElement } from 'react';
import type { Icon } from '@phosphor-icons/react/lib';
import type { SessionCache } from '../../utils/session-cache.ts';
import { startTransition, useEffectEvent, useImperativeHandle, useState, useEffect, useId, useLayoutEffect, useMemo, useCallback, useRef, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { readAccountLists } from '../../services/account-warmup.ts';
import { auth, db } from '../../services/firebase.ts';
import {
  collection,
  getDoc,
  getDocs,
  getDocsFromCache,
  query,
  where,
  documentId,
  doc,
  deleteDoc,
  deleteField,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  arrayRemove,
  limit,
} from 'firebase/firestore';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { useAuth } from '../../context/auth-context.tsx';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { useFeed } from '../../context/feed-context.tsx';
import { useLanguage } from '../../context/language-context.tsx';
import { getPaperFieldClassification } from '../../utils/paper-topic-tags.ts';
import { getIcon } from '../../utils/icons.ts';
import CreateListDialog from './create-list-dialog.tsx';
import { removePaperFromList } from './remove-paper-from-list.ts';
import { pendingSaveNotice } from './picker-undo-toast.ts';
import { paperSaves } from '../../hooks/quick-save-operation.ts';
import { removePaperFromMarkList } from './remove-paper-from-mark-list.ts';
import { removeRowOnce, rowRemovalKey } from './remove-row-once.ts';
import { focusMovedOut, rowAfterOverlay, rowsTakingFocus } from './rows-taking-focus.ts';
import { writeNewList } from './write-new-list.ts';
import { createIndexReturn } from './lists-index-return.ts';
import { linkedListNeedsRead, linkedListView, type LinkedListAnswer } from './linked-list.ts';
import { readOpenedWrite } from '../../utils/agent-open-seed.ts';
import { useReaderReturn } from '../../hooks/use-reader-return.ts';
import { moveListPaper, subscribeListMembership } from '../../services/paper-list-membership.ts';
import useQuickSave, { paperSaveTarget } from '../../hooks/use-quick-save.ts';
import { interactionMarksOf } from '../../utils/interaction-aliases.ts';
import SaveToListModal from './save-to-list-modal.tsx';
import { FolderArt, FolderInfo, LibraryIndex, LibraryToolbar, ListGlyph, PaperAnnotation, PaperTools, PublicMark } from './mac-library.tsx';
import { FolderMenuItems } from './list-folder-menu.tsx';
import { dropItems, filterPapers, initialFilter, initialListRowBatch, inSavedOrder, LIST_ROW_BATCH, moveItems, PRIVATE_LIST_IDS, type DropPosition } from './mac-library-model.ts';
import { useLibraryDrag } from './use-library-drag.ts';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { BookmarkSimple } from '@phosphor-icons/react/dist/csr/BookmarkSimple';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import ListAbstract from './list-abstract.tsx';
import ListNote from './list-note.tsx';
import { ListRowAuthors, PaperListRow } from './list-row.tsx';
import { PaperCopyItems } from '../feed/paper-copy-items.tsx';
import { hasMenuSelection } from '../layout/desktop-text-selection.ts';
import { ContextMenu, ContextMenuContent, ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../ui/dialog.tsx';
import { Button } from '../ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '../ui/alert-dialog.tsx';
import RailMenu from '../feed/rail-menu.tsx';
import { Drawer, DrawerClose, DrawerContent, DrawerHandle, DrawerTitle } from '../ui/drawer.tsx';
import { EASE_DRAWER, EASE_OUT, animateSize } from '../../utils/motion-curves.ts';
import useIsPhone from '../../hooks/use-is-phone.ts';
import { usePageTransitionCustomValue } from '../../hooks/use-page-transition-custom.ts';
import { useAfterPageArrival, useIsPageArriving } from '../../hooks/use-page-arrival.ts';
import Petri from '../onboarding/petri.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { actionStart, sameAccount, toastError, toastForAccount } from '../ui/toast.ts';
import { resolveListColor } from '../../utils/list-colors.ts';
import ScientificText from '../scientific-text.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { isPlaceholderPaperTitle } from '../../utils/paper-display-title.ts';
import { copyHoldsField, listPaper, listPaperNeedsFieldRead, listPaperNeedsRead, mergeListPaperCopies, paperFromMetadataDoc } from '../../utils/list-paper-copies.ts';
import { ArrowUp } from '@phosphor-icons/react/dist/csr/ArrowUp';
import { ArrowDown } from '@phosphor-icons/react/dist/csr/ArrowDown';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { DotsThree } from '@phosphor-icons/react/dist/csr/DotsThree';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { DownloadSimple } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { GlobeHemisphereWest } from '@phosphor-icons/react/dist/csr/GlobeHemisphereWest';
import { LinkBreak } from '@phosphor-icons/react/dist/csr/LinkBreak';
import { Lock } from '@phosphor-icons/react/dist/csr/Lock';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { ShareNetwork } from '@phosphor-icons/react/dist/csr/ShareNetwork';
import { Trash } from '@phosphor-icons/react/dist/csr/Trash';
import { Warning } from '@phosphor-icons/react/dist/csr/Warning';
import { useListSharing } from './use-list-sharing.ts';
import { timeAgo } from '../../utils/time-ago.ts';
import { downloadCitationFile } from '../../utils/reading-library.ts';
import { decodeFirestoreDocId, encodeFirestoreDocId } from '../../utils/firestore-doc-id.ts';
import { hydrateLegacyArxivPapers } from '../../services/liked-paper-records.ts';
import { listPapersAwaitingField, nextListFieldRound, readPaperFields, settleFieldRound } from '../../services/list-paper-fields.ts';
import { storePaperField } from '../../services/stored-paper-field.ts';
import { getUiErrorMessage } from '../../utils/error-messages.ts';
import {
  PUBLIC_LIST_LIMITS,
  publishPublicList,
  readPublicList,
  unpublishPublicList,
} from '../../services/public-list-service.ts';
import {
  cancelPublicListSync,
  queuePublicListSync,
  retryPublicListSync,
  subscribeToPublicListSync,
} from '../../services/public-list-sync.ts';
import {
  listNeedsPublicSync,
  publicListSyncKey,
  toEpochMillis,
} from '../../utils/public-list-freshness.ts';
import { getPublicPaperPath } from '../../utils/public-navigation.ts';
import PaperCard from '../feed/paper-card.tsx';
import PaperOverlay from '../feed/paper-overlay.tsx';
import { DEFAULT_STALL_MS, isReadTimeout, patientRead } from '../../utils/bounded-read.ts';
import {
  ownListsAreFresh,
  ownListsCache, reviseOwnLists, libraryChanges,
  readListPapers,
  rememberFieldAnswers,
  rememberListPapers,
  rememberOwnLists,
  rememberSavedAnswers,
  savedAnswered,
  savedAnswersOf,
  subscribeSavedAnswers,
} from '../../utils/profile-session-caches.ts';
import { OWN_LISTS_PAGE_SIZE, mergeCreatedLists, snapshotIsAuthoritative } from '../../utils/own-lists.ts';
import { getListOrderKey, readListOrder, readListRows, readStoredLists, saveListRows, saveStoredLists } from '../../utils/user-scoped-storage.ts';
import { documentIsAuthoritative, queryIsAuthoritative } from '../../utils/cache-authority.ts';
import {
  PAPER_METADATA_BATCH_SIZE,
  answeredIds,
  planMetadataRequests,
  planRetryRequests,
} from '../../utils/list-paper-metadata-plan.ts';
import './lists-page.css';

/**
 * How long a read may take before it is allowed to draw a placeholder.
 *
 * Under roughly a third of a second a wait reads as instantaneous, so a
 * placeholder that appears immediately is not a loading state — it is a flash
 * on every healthy visit, which is worse than the wait it describes.
 */
const LIST_PLACEHOLDER_DELAY_MS = 320;
const PAPER_METADATA_LOAD_DEADLINE_MS = 4_000;
/**
 * The ceiling on the whole open, as opposed to on one request.
 *
 * Every other deadline here bounds a single read, and a read that passes its
 * deadline deliberately keeps running so it can still paint the row when it
 * lands. That is right, and it left the fan-out as a whole bounded by nothing:
 * a request that never settles is a row that shimmers forever.
 *
 * Twenty seconds, because it must not fire on anything that is merely slow.
 * A healthy open measures under a third of a second, and Firestore reports a
 * stalled channel as `unavailable` at about ten — so this only ever bites when
 * something has gone wrong in a way the SDK itself has not noticed.
 *
 * What happens at expiry is the part that matters: the rows stop waiting AND
 * the banner appears. Stopping the wait without the banner is the bug this
 * screen just had — a row falling back to its raw id as though the answer were
 * "this paper has no metadata". The banner is what keeps it "we could not find
 * out", which is the one thing the rows alone cannot say.
 */
const PAPER_METADATA_TOTAL_BUDGET_MS = 20_000;
const FOLDER_BACK = 'M0 3 Q0 0 3 0 H30 Q33 0 34 3 L36 7 Q37 9 40 9 H97 Q100 9 100 12 V97 Q100 100 97 100 H3 Q0 100 0 97 Z';
const FOLDER_POCKET = 'M0 3 Q0 0 3 0 H33 Q36 0 38 3 L42 10 Q44 13 47 13 H97 Q100 13 100 16 V97 Q100 100 97 100 H3 Q0 100 0 97 Z';

type ListMenuAction = { id: string; label: string; hint: string; Icon: Icon; disabled?: boolean; onSelect: () => void };

/**
 * A list's overflow actions: a dropdown on desktop, and on a phone a drawer of
 * the paper options' hinted rows, where a thumb has room to read what each does.
 */
function ListMenu({ title, trigger, actions }: { title: string; trigger: ReactElement; actions: ListMenuAction[] }) {
  const isPhone = useIsPhone() && !isDesktop();
  if (isPhone) {
    return (
      <RailMenu
        title={title}
        trigger={trigger}
        sheet={actions.map(({ id, label, hint, Icon, disabled, onSelect }) => (
          <li key={id}>
            <DrawerClose className="pc-menu-item" data-action={id} disabled={disabled} onClick={onSelect}>
              <span className="pc-menu-item-icon">
                <Icon size={20} aria-hidden="true" />
              </span>
              <span>
                <span className="pc-menu-item-label">{label}</span>
                <span className="pc-menu-item-hint">{hint}</span>
              </span>
            </DrawerClose>
          </li>
        ))}
      />
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent align="end" aria-label={title}>
        <FolderMenuItems actions={actions} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// The Mac toolbar belongs to the current route. A nested presence boundary
// would keep the old toolbar mounted while the paper took its place.
function ListViews({ children, onExitComplete }: { children: ReactElement; onExitComplete: () => void }) {
  if (isDesktop()) return children;
  return <AnimatePresence initial={false} mode="wait" onExitComplete={onExitComplete}>{children}</AnimatePresence>;
}

function PaperRowSkeletonBars({ compact }: { compact: boolean }) {
  return (
    <>
      <span className="lists-skeleton-bar lists-skeleton-bar--cat" />
      <span className="lists-skeleton-bar lists-skeleton-bar--title" />
      <span className="lists-skeleton-bar lists-skeleton-bar--meta" />
      {!compact && <>
        <span className="lists-skeleton-bar lists-skeleton-bar--abstract" />
        <span className="lists-skeleton-bar lists-skeleton-bar--abstract" />
        <span className="lists-skeleton-bar lists-skeleton-bar--abstract lists-skeleton-bar--abstract-extra" />
        <span className="lists-skeleton-bar lists-skeleton-bar--more" />
      </>}
    </>
  );
}

/**
 * The Public badge doubles as the sync indicator, and that is the whole
 * replacement for the Update button.
 *
 * The button answered one question — is the public link current? — by making
 * the owner press it and find out. The badge answers the same question without
 * ever asking for a click: it says what the background sync is doing, and goes
 * quiet again when there is nothing to say.
 */
function publicBadgeState(status: string | undefined) {
  if (status === 'pending' || status === 'syncing') return 'syncing';
  if (status === 'synced') return 'synced';
  if (status === 'error') return 'stale';
  return 'public';
}



/** A paper in one list: what the row's remove dialog and phone sheet act on. */
type RowTarget = { listId: string; listName?: string; paperId: string; paper: Partial<Paper> };

/** A row of the open list, by the id the paper is stored under. */
const rowElement = (papers: HTMLElement | null, paperId: string) => Array.from(papers?.children ?? [])
  .find((node): node is HTMLElement => node instanceof HTMLElement && node.dataset.paperId === paperId);
/** A row's remove control, its Actions button on a phone. */
const rowControl = (papers: HTMLElement | null, paperId: string | null | undefined) => (paperId == null ? undefined : rowElement(papers, paperId))
  ?.querySelector<HTMLElement>('[data-removal-focus]');

type MenuAnchor = Element | { getBoundingClientRect: () => DOMRect };

function PaperActions({ paper, commands, anchor, close, restoreFocus }: {
  paper: Partial<Paper>;
  commands: { label: string; shortcut?: string; Icon: Icon; disabled?: boolean; run: () => void }[];
  anchor?: MenuAnchor;
  close: () => void;
  restoreFocus: () => HTMLElement | false;
}) {
  const label = 'Actions for ' + paper.title;
  const items = <>
    {commands.map(({ label, Icon, disabled, run, shortcut }) =>
      <ContextMenuItem key={label} aria-keyshortcuts={shortcut} disabled={disabled} onClick={run}><Icon size={16} />{label}</ContextMenuItem>)}
    <hr role="separator" className="mx-2 my-1 border-[var(--border-subtle)]" />
    <PaperCopyItems paper={paper} />
  </>;
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button data-removal-focus="" size="icon-sm" variant="ghost"
        onClick={event => event.stopPropagation()} aria-label={label}><DotsThree size={20} weight="bold" /></Button>} />
      <DropdownMenuContent align="end" aria-label={label} onClick={event => event.stopPropagation()}>
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
    {anchor && <ContextMenu defaultOpen onOpenChangeComplete={open => { if (!open) close(); }}>
      <ContextMenuContent anchor={anchor} sideOffset={2} aria-label={label}
        onClick={event => event.stopPropagation()}
        finalFocus={restoreFocus}>
        {items}
      </ContextMenuContent>
    </ContextMenu>}
  </>;
}

function offerUndo(uid: string, message: string, undo: () => void | Promise<void>, options?: {
  description?: string;
  move?: { queue: string; notice: ReturnType<typeof pendingSaveNotice>; latest: boolean };
}) {
  const owner = auth.currentUser;
  if (owner?.uid !== uid) return;
  const move = options?.move;
  let used = false;
  const onClick = () => {
    if (used || auth.currentUser !== owner) return;
    used = true;
    const startedAt = actionStart();
    const run = async (latest: () => boolean) => {
      if (auth.currentUser !== owner || !sameAccount(startedAt)) return;
      await undo();
      if (auth.currentUser === owner && latest()) toastForAccount(startedAt, 'Change undone.', { duration: 1800 });
    };
    const result = move ? paperSaves.after(move.queue, run) : Promise.resolve().then(() => run(() => true));
    result.catch(() => {
      if (auth.currentUser === owner) toastError('Could not undo this change.', { startedAt, description: 'Check the latest version of your lists.' });
    });
  };
  if (move) move.notice.confirm(message, { duration: 8000, undo: move.latest ? onClick : undefined });
  else toastForAccount(uid, message, { description: options?.description, duration: 8000, action: { label: 'Undo', onClick } });
}

// A personal ordering never rewrites the shared list or its membership.
function useLibraryOrder(uid: string | undefined, listId?: string) {
  const load = () => ({ uid, listId, order: uid ? readListOrder(uid, listId) : [] });
  const [saved, setSaved] = useState(load);
  if (saved.uid !== uid || saved.listId !== listId) setSaved(load());

  useEffect(() => {
    if (!uid) return;
    const key = getListOrderKey(uid, listId);
    const refresh = () => setSaved({ uid, listId, order: readListOrder(uid, listId) });
    libraryChanges.addEventListener(key, refresh);
    return () => libraryChanges.removeEventListener(key, refresh);
  }, [uid, listId]);

  function move(ids: string[], selected: Set<string>, destination: -1 | 1 | DropPosition) {
    if (!uid || auth.currentUser?.uid !== uid) return;
    const order = typeof destination === 'number' ? moveItems(ids, selected, destination) : dropItems(ids, selected, destination);
    if (order.every((id, i) => ids[i] === id)) return;
    try {
      const key = getListOrderKey(uid, listId);
      const previous = localStorage.getItem(key);
      const next = JSON.stringify(order);
      localStorage.setItem(key, next);
      libraryChanges.dispatchEvent(new Event(key));
      offerUndo(uid, listId ? 'Paper moved.' : selected.size === 1 ? 'List moved.' : 'Lists moved.', () => {
        if (localStorage.getItem(key) !== next) throw new Error('Order changed');
        if (previous === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previous);
        libraryChanges.dispatchEvent(new Event(key));
      });
    } catch {
      toastError(`The order could not be saved on ${thisComputer()}.`);
    }
  }
  return { order: saved.order, move };
}

export type ListVisit = { filter: typeof initialFilter; paperId: string; ids: readonly string[]; titleTop?: number };

// Keep a screen ahead of the reader. Mounting every placeholder while the
// library loads makes the first answer replace hundreds of rows in one frame.
function PaperRows({ ids, children, through, initialBatch = LIST_ROW_BATCH, showAll }: {
  ids: readonly string[];
  children: (id: string) => ReactElement;
  through: number;
  initialBatch?: number;
  showAll: React.Ref<() => void>;
}) {
  const [budget, setBudget] = useState(through + initialBatch);
  const foot = useRef<HTMLDivElement>(null);
  useImperativeHandle(showAll, () => () => setBudget(Infinity), []);
  const count = Math.max(budget, through + initialBatch);
  const present = useIsPresent();
  const more = count < ids.length && typeof IntersectionObserver !== 'undefined';
  useEffect(() => {
    if (!present || !more) return undefined;
    // Let the browser compute the end of the document against the full list.
    const revealEnd = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.key === 'End' || (event.metaKey && event.key === 'ArrowDown'))) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="dialog"]')) return;
      flushSync(() => setBudget(Infinity));
    };
    window.addEventListener('keydown', revealEnd);
    return () => window.removeEventListener('keydown', revealEnd);
  }, [more, present]);
  useEffect(() => {
    if (!present || !more || !foot.current) return undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) startTransition(() => setBudget(current => Math.max(current, count + LIST_ROW_BATCH)));
    }, { rootMargin: `0px 0px ${window.innerHeight}px` });
    observer.observe(foot.current);
    return () => observer.disconnect();
  }, [count, more, present]);
  return <>
    <AnimatePresence initial={false} mode="popLayout">{(more ? ids.slice(0, count) : ids).map(children)}</AnimatePresence>
    {more && <div ref={foot} aria-hidden="true" />}
  </>;
}

export default function ListsPage({ onOpenPdf, onEditPaper, visits }: { visits?: SessionCache<ListVisit>; onOpenPdf: (paper: Paper, menu: ReaderMenu) => void; onEditPaper: (paper: Paper, finalFocus?: ComponentProps<typeof SaveToListModal>['finalFocus'], organize?: boolean) => void }) {
  const inMacApp = isDesktop();
  const menu = useDesktopMenu();
  const { user } = useAuth();
  const editCardPaper = (paper: Paper) => onEditPaper(paper, undefined, true);
  const saveCard = useQuickSave(editCardPaper, 'lists');
  const activeUid = useRef(user?.uid);
  useEffect(() => { activeUid.current = user?.uid; }, [user?.uid]);
  const location = useLocation();
  const navigate = useNavigate();
  const backToPaper = useReaderReturn();
  const isPageArriving = useIsPageArriving();
  // The list the address names (`/lists/:listId`), which the page opens as it
  // reopens the list a return from a paper names in the history entry.
  const { listId: linkedListId } = useParams();
  const targetOpenId: string | undefined = linkedListId ?? location.state?.openListId;
  const present = useIsPresent();
  // Back can interrupt the exit and reuse this instance. Consume the row
  // once so a later return from an author restores its own scroll position.
  const visit = useMemo(() => present ? visits?.get(location.key) : undefined, [present, visits, location.key]);
  useLayoutEffect(() => {
    if (visit) visits?.delete(location.key);
  }, [location.key, visit, visits]);
  const { historyDirection = 0 } = usePageTransitionCustomValue();
  const [entry] = useState({ key: location.key, returning: historyDirection < 0 });
  const { language, locale } = useLanguage();
  const {
    unmarkAsRead,
    interactionIdFor, libraryCopyFor, saveStateFor,
    toggleLike,
    markNotInterested,
    markAsRead,
    trackViewTime,
    trackSkip,
    personalLibrary,
    personalLibraryReady, desktopNotes,
    ensurePersonalLibrary, lastLibraryBatch, ensureReadLater, readLaterStatus,
    libraryPapers,
    toggleReadLater,
    likedPaperIds,
    savedPaperIds,
    readPaperIds,
  } = useFeed();

  // The paper open in the card overlay below: one that has no address on the
  // public paper page, so the card is painted from the stored copy instead.
  const [overlayPaper, setOverlayPaper] = useState<Paper | null>(null);
  const closeOverlayPaper = useCallback(() => setOverlayPaper(null), []);

  // The paper the overlay is SHOWING, which outlives the one selected. Closing
  // sets `overlayPaper` to null to start the leave; if the card went with it,
  // the surface would spend its 200ms exit fading out over nothing. This is
  // dropped when the leave actually ends (`onExitComplete`).
  //
  // Adjusted during render rather than in an effect: a paper opened while
  // another is still leaving has to take over in the same commit, or the
  // window shows the wrong paper for a frame.
  const [shownPaper, setShownPaper] = useState<Paper | null>(null);
  if (overlayPaper && overlayPaper !== shownPaper) {
    setShownPaper(overlayPaper);
  }

  const getInteractionState = useCallback((paper: Partial<Paper>) => interactionMarksOf(
    paper, { liked: likedPaperIds, saved: savedPaperIds, read: readPaperIds }, interactionIdFor,
  ), [interactionIdFor, likedPaperIds, readPaperIds, savedPaperIds]);

  // The library read already includes liked and read papers. Give it the
  // first pass before asking both collections for the same missing titles.
  const [libraryWait, setLibraryWait] = useState<'loading' | 'stalled' | 'retrying' | 'unavailable'>('loading');
  const sidebarList = inMacApp && targetOpenId !== undefined && PRIVATE_LIST_IDS.has(targetOpenId);
  const readingLater = sidebarList && targetOpenId === '__read_later__';
  const membershipReady = readingLater ? readLaterStatus === 'ready' : personalLibraryReady;
  const waitingForLibrary = inMacApp && !membershipReady && (readingLater
    ? readLaterStatus !== 'failed'
    : libraryWait === 'loading' || libraryWait === 'retrying');
  // A large library can take several rounds. Start the list's own lookup
  // only after a gap in server answers, or it competes with the same read.
  useEffect(() => {
    if (!waitingForLibrary || readingLater) return undefined;
    let timer: number;
    function checkProgress() {
      const last = lastLibraryBatch();
      const remaining = last === undefined ? 0 : DEFAULT_STALL_MS - (performance.now() - last);
      if (remaining > 0) timer = window.setTimeout(checkProgress, remaining);
      else setLibraryWait(libraryWait === 'retrying' ? 'unavailable' : 'stalled');
    }
    timer = window.setTimeout(checkProgress, DEFAULT_STALL_MS);
    return () => clearTimeout(timer);
  }, [lastLibraryBatch, libraryWait, waitingForLibrary, readingLater]);
  /**
   * Seeded from the session cache, not from nothing.
   *
   * This screen wrote `rememberOwnLists` on every visit and never read it back,
   * which made it the one screen the cache was built for that did not use it.
   * The cost was visible: Favorites, Read later and Reading history are
   * synthesised from contexts already in memory, so three cards painted in the
   * first frame and the owner's own lists appeared seconds later when the read
   * resolved — the grid growing under someone already reading it.
   *
   * The save modal next door has seeded from this cache since it was written
   * (`useState(() => seededLists ?? [])`). Same cache, same key, same rule here.
   */
  /**
   * Two seeds, in order of freshness: the session cache first, then what this
   * device stored last time. The cache covers re-entry within a tab; storage
   * covers the first visit after a reload, which is the one where the seam
   * showed — three synthesised cards painting instantly and the owner's own
   * lists dropping in behind them.
   */
  const [seededLists] = useState(() => user?.uid
    ? (ownListsCache.get(user.uid) ?? readStoredLists(user.uid))
    : null);
  const [lists, setLists] = useState(() => seededLists ?? []);
  const { order: listOrder, move: saveFolderMove } = useLibraryOrder(inMacApp ? user?.uid : undefined);
  const orderedLists = useMemo(() => inSavedOrder(lists, listOrder, list => list.id), [lists, listOrder]);
  const moveList = (selected: Set<string>, destination: -1 | 1 | DropPosition) =>
    saveFolderMove(orderedLists.map(list => list.id), selected, destination);

  useEffect(() => {
    if (!isDesktop() || !user?.uid) return;
    return subscribeListMembership((uid, update) => {
      if (uid === user.uid) setLists(update);
    });
  }, [user?.uid]);
  useEffect(() => {
    if (!inMacApp || !user) return;
    const refresh = () => {
      const current = ownListsCache.get(user.uid);
      if (current) setLists(current);
    };
    libraryChanges.addEventListener(user.uid, refresh);
    return () => libraryChanges.removeEventListener(user.uid, refresh);
  }, [inMacApp, user]);

  function updateFolders(uid: string, update: (current: OwnList[]) => OwnList[]) {
    if (auth.currentUser?.uid !== uid) return;
    const current = ownListsCache.get(uid) ?? lists;
    const next = update(current);
    reviseOwnLists(uid, next);
    saveStoredLists(uid, next);
  }

  // Seeded, for the same reason the lists are. Leaving a list to read a paper
  // and coming back used to re-fetch every document the tab had in its hands
  // seconds earlier — Firestore's own cache cannot cover it, because this app
  // deliberately runs the in-memory one with no persistence (firebase.js).
  const [savedPapers, setSavedPapers] = useState(
    () => (user?.uid ? readListPapers(user.uid) : null) ?? {},
  );
  const [loading, setLoading] = useState(inMacApp && !sidebarList && Boolean(user) && !seededLists);
  // Placeholder tiles for the cold case, and only for it. Seeding from the
  // session cache covers a revisit and the IndexedDB read covers this device,
  // so what is left is a first visit — where three system cards alone look like
  // a finished grid right up until the owner's own lists shove them aside.
  const [placeholdersDue, setPlaceholdersDue] = useState(false);
  /**
   * The papers whose metadata is still on its way, by id.
   *
   * A single "is this list loading" flag could not express what actually
   * happens here. `openList` gives each request four seconds and then returns —
   * but a request that merely ran out of time is still running, and the handler
   * that merges it when it lands is deliberate (counting those as failures is
   * what used to put "some metadata could not be loaded" on screen for data
   * that arrived a second later). The flag was cleared at the deadline, so from
   * that moment every paper still in flight rendered the "nothing is coming"
   * placeholder: its raw arXiv id. On Favorites — the biggest list, ten
   * concurrent queries — that was the whole list.
   *
   * A row now waits while its own id is in this set, so the late window the
   * loader already supports is visible rather than contradicted.
   */
  const [pendingPaperIds, setPendingPaperIds] = useState(() => new Set<string>());
  /**
   * The papers of the open list whose `savedPapers` read is still out. A row
   * already painted from a copy without a field or a date keeps the line they
   * take while it is, so the row does not grow when the document lands.
   * `pendingPaperIds` cannot say it: a row stops waiting at the first
   * collection's answer.
   */
  const [awaitingSavedIds, setAwaitingSavedIds] = useState(() => new Set<string>());
  // The provider requests each paper has cost this opening. Null until
  // openList prepares the document reads, including on a restored view.
  const [fieldAttempts, setFieldAttempts] = useState<ReadonlyMap<string, number> | null>(null);
  const fieldRoundList = useRef<string | null>(null);
  // True while the round after a failure waits; the timer belongs to one opening.
  const [fieldRetryWaiting, setFieldRetryWaiting] = useState(false);
  const fieldRetryTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(fieldRetryTimer.current), []);
  const [metadataError, setMetadataError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  // What the sync engine is doing, keyed by list. It is not this page's state
  // to own: the save-and-organize modal queues syncs too, and they have to
  // outlive whichever screen started them, so the page subscribes instead.
  const [syncStates, setSyncStates] = useState<Record<string, SyncState>>({});
  // What visitors actually see, per list. One read of the public document when
  // a published list is opened, and it earns its place twice: it is the only
  // honest source for "N papers are not in the public link yet", and it is
  // what lets a list damaged by an earlier sync repair itself on open — the
  // dirty stamp cannot, because a bad sync marks itself as done.
  const [publicSnapshots, setPublicSnapshots] = useState<Record<string, { paperCount: number | null }>>({});
  // Consume the sidebar request on arrival. A write can finish after Back,
  // when replacing the current entry would take the reader away from Home.
  const fromSidebar = inMacApp && present && location.state?.createList === true;
  const [creating, setCreating] = useState<{ entry: string; pending?: boolean } | null>(null);
  if (fromSidebar && creating?.entry !== location.key) {
    setCreating({ entry: location.key, pending: true });
  } else if (inMacApp && creating && (!present || creating.entry !== location.key)) {
    // Open only on the replacement entry. The same index component can stay
    // mounted on Back to /lists, which must dismiss the form instead.
    setCreating(present && creating.pending ? { entry: location.key } : null);
  }
  const consumedRequest = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!fromSidebar || consumedRequest.current === location.key) return;
    consumedRequest.current = location.key;
    void navigate('/lists', { replace: true, state: null });
  }, [fromSidebar, location.key, navigate]);
  const openCreate = () => setCreating({ entry: location.key });
  // The list the edit window is open on, or null. Holding the list rather than
  // its id keeps the window's preset off a lookup that can miss mid-refresh.
  const [editing, setEditing] = useState<OwnList | null>(null);
  const [paperMenu, setPaperMenu] = useState<{ listId: string; paperId: string; anchor: MenuAnchor } | null>(null);
  const movePopup = useRef<HTMLDivElement>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [moving, setMoving] = useState<RowTarget | null>(null);
  const [removing, setRemoving] = useState<RowTarget | null>(null);
  const [createdListId, setCreatedListId] = useState<string | null>(null);
  const [foldersArrived, setFoldersArrived] = useState(false);
  const [removalOpen, setRemovalOpen] = useState(false);
  // Rows whose removal the server has not answered yet, by `rowRemovalKey`.
  const [pendingRemovals, setPendingRemovals] = useState<ReadonlySet<string>>(() => new Set());
  const [deletingList, setDeletingList] = useState<OwnList | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const isPhone = useIsPhone() && !isDesktop();
  const [rowSheet, setRowSheet] = useState<RowTarget | null>(null);
  const [rowSheetOpen, setRowSheetOpen] = useState(false);
  const [rowSheetStep, setRowSheetStep] = useState<'menu' | 'remove' | 'edit'>('menu');
  // The sheet names itself after the visible step's title by id. Base UI
  // labels a drawer with the last title that mounted and clears that label
  // when a title unmounts, and the leaving step unmounts after its exit
  // animation, once the arriving step's title has mounted: the sheet would be
  // left with no name.
  const rowSheetTitleId = useId();
  const rowSheetFrom = useRef<number | null>(null);
  const rowSheetStepRef = useRef<HTMLElement | null>(null);
  const setRowSheetStepRef = (node: HTMLElement | null) => { if (node) rowSheetStepRef.current = node; };
  const rowSheetCancelRef = useRef<HTMLButtonElement | null>(null);
  const editGuardRef = useRef<((eventDetails?: unknown) => void) | null>(null);
  // The open list's rows as last rendered, and which row took over from each
  // row that has left it since it opened (`rowsTakingFocus`).
  const papersRef = useRef<HTMLDivElement | null>(null);
  const showAllRows = useRef<() => void>(null);
  const listHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const focusHeading = useCallback((heading: HTMLHeadingElement | null) => {
    listHeadingRef.current = heading;
    if (inMacApp) heading?.focus({ preventScroll: true });
  }, [inMacApp]);
  const shownRows = useRef<{ listId: string | null; paperIds: readonly string[] }>({ listId: null, paperIds: [] });
  const rowTakers = useRef<ReadonlyMap<string, string | null>>(new Map());
  // The row the remove dialog, the row sheet, the Edit window or the card was
  // last opened from. Not `removing` or `rowSheet`: those clear as the overlay
  // finishes closing, which is when it hands focus back. `shown` is the open
  // list as it was then, and `element` the row: a row that leaves and comes
  // back while the overlay is open is a new element, and the control focus
  // came from left with the old one.
  const overlayRow = useRef<(RowTarget & { shown: typeof shownRows.current; element?: HTMLElement; opener?: HTMLElement }) | null>(null);
  const removalPopupRef = useRef<HTMLDivElement | null>(null);
  const rowSheetPopupRef = useRef<HTMLDivElement | null>(null);
  // Whether this session has had one authoritative answer about which lists
  // exist. Until it has, `lists` is a seed or a guess, and persisting it could
  // overwrite what this device knew with an emptiness nobody confirmed.
  const listsHeardFromServer = useRef(false);
  const metadataRequestId = useRef(0);
  const metadataAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => metadataAbortRef.current?.abort(), []);
  // The ceiling on the whole metadata fan-out; a new open cancels the last one's.
  const metadataBudgetTimer = useRef<number | null>(null);
  const failedMetadataRequests = useRef(new Map<string, MetadataRequest[]>());
  const prefersReducedMotion = useReducedMotion();

  const displayLists = useMemo<OwnList[]>(() => {
    const favoriteIds = Array.from(likedPaperIds || []);
    const readIds = Array.from(readPaperIds || [])
      .sort((a, b) => (new Date(personalLibrary[b]?.readAt || 0) as Date & number) - (new Date(personalLibrary[a]?.readAt || 0) as Date & number));
    const readLaterIds = Object.values(personalLibrary)
      .filter((record) => record.readLater)
      .sort((a, b) => (new Date(b.updatedAt || 0) as Date & number) - (new Date(a.updatedAt || 0) as Date & number))
      .map((record) => record.paperId);
    return [
      { id: '__favorites__', name: 'Favorites', emoji: 'Heart', paperIds: favoriteIds, createdAt: 'default' },
      { id: '__read_later__', name: 'Read later', emoji: 'BookOpen', paperIds: readLaterIds, createdAt: 'default' },
      { id: '__read__', name: 'Reading history', emoji: 'Eye', paperIds: readIds, createdAt: 'default' },
      ...orderedLists,
    ];
  }, [likedPaperIds, orderedLists, personalLibrary, readPaperIds]);

  const getPaper = useCallback((paperId: string) => {
    // `libraryPapers` last of the three, because it is the broadest and the
    // least specific: it is whatever the mount's bounded read happened to
    // fetch, and either of the other two is a deliberate fetch of this paper.
    return listPaper(personalLibrary[paperId]?.paper, savedPapers[paperId], libraryPapers[paperId]);
  }, [libraryPapers, personalLibrary, savedPapers]);

  // The Mac sidebar already knows the system list. Keep its header and tools
  // in place while the rows load, even if membership is still unknown.
  function cachedTarget() {
    const target = displayLists.find(list => list.id === targetOpenId);
    if (!target) return null;
    if (inMacApp && PRIVATE_LIST_IDS.has(target.id)) return target.id;
    if (PRIVATE_LIST_IDS.has(target.id) && !personalLibraryReady) return null;
    if (visit) return target.id;
    const titlesReady = (target.paperIds ?? []).every(id => {
      const paper = getPaper(id);
      return paper?.title && paper.title !== id;
    });
    return titlesReady ? target.id : null;
  }
  const [expandedList, setExpandedList] = useState<string | null>(cachedTarget);
  const sharing = useListSharing(expandedList, isPhone);

  const [folderQuery, setFolderQuery] = useState('');
  const viewUid = inMacApp ? user?.uid : undefined;
  const loadView = () => ({ uid: viewUid, rows: viewUid ? readListRows(viewUid) : false });
  const [folderView, setFolderView] = useState(loadView);
  if (folderView.uid !== viewUid) setFolderView(loadView());
  function setFolderRows(rows: boolean) {
    setFolderView({ uid: viewUid, rows });
    if (viewUid && auth.currentUser?.uid === viewUid) saveListRows(viewUid, rows);
  }
  const [filter, setFilter] = useState(visit?.filter ?? initialFilter);
  const previewListId = expandedList ?? (targetOpenId && targetOpenId !== '__read_later__' ? targetOpenId : null);
  const membership = displayLists.find(list => list.id === expandedList)?.paperIds;
  const previewMembership = displayLists.find(list => list.id === previewListId)?.paperIds;
  const manualOrder = inMacApp && previewListId && previewListId !== '__read__' ? previewListId : null;
  const { order: paperOrder, move: savePaperMove } = useLibraryOrder(manualOrder ? user?.uid : undefined, manualOrder ?? undefined);
  const activeIds = useMemo(() => membership && inSavedOrder(membership, paperOrder, id => id), [membership, paperOrder]);
  const previewIds = useMemo(() => previewMembership && inSavedOrder(previewMembership, paperOrder, id => id), [previewMembership, paperOrder]);
  const initialRowBatch = inMacApp
    ? initialListRowBatch(typeof window !== 'undefined' ? window.innerHeight : undefined)
    : LIST_ROW_BATCH;
  // Favorites and custom lists have a stable order immediately, even before
  // `openList` flips `expandedList`; history needs read dates.
  const firstPreviewRows = useEffectEvent(() => inMacApp && previewListId && previewListId !== '__read__'
    ? previewIds?.slice(0, initialRowBatch) : undefined);
  const visibleListIds = useEffectEvent(() => activeIds ?? previewIds);
  useEffect(() => {
    if (!readingLater || !present) return;
    const retry = () => { void ensureReadLater(); };
    retry();
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [ensureReadLater, readingLater, present]);
  useEffect(() => {
    if (!present || readingLater) return;
    const rows = firstPreviewRows();
    let active = true;
    void ensurePersonalLibrary?.(inMacApp ? {
      paperId: rows?.[0],
      paperIds: rows,
      onBatch(records) {
        if (!active || !user?.uid || auth.currentUser?.uid !== user.uid) return;
        const wantedIds = visibleListIds() ?? rows;
        if (!wantedIds?.length) return;
        const wanted = new Set(wantedIds);
        const copies: Record<string, Partial<Paper>> = {};
        for (const { id, data } of records) {
          if (!wanted.has(id)) continue;
          const paper = paperFromMetadataDoc('interaction', id, data);
          if (paper.title && !isPlaceholderPaperTitle(paper.title, id)) copies[id] = paper;
        }
        if (!Object.keys(copies).length) return;
        rememberListPapers(user.uid, copies, 'interaction');
        setSavedPapers(current => mergeListPaperCopies(current, copies, 'interaction'));
      },
    } : undefined);
    return () => { active = false; };
  }, [ensurePersonalLibrary, inMacApp, present, readingLater, user?.uid]);
  const canMovePaper = Boolean(expandedList && manualOrder) && present && (!readingLater || membershipReady)
    && (activeIds?.length ?? 0) > 1 && !filter.query.trim() &&
    !filter.tag && !filter.notes && filter.sort === 'List order';
  const dragPaper = useLibraryDrag(canMovePaper ? manualOrder : null, (ids, position) => {
    if (activeIds) savePaperMove(activeIds, ids, position);
  });
  const deviceNotes = useDesktopPaperNotes(desktopNotes, activeIds, personalLibraryReady);
  const listNotes = useMemo(() => {
    if (!deviceNotes || !desktopNotes) return null;
    return new Map(activeIds?.map(id => {
      const paper = { ...getPaper(id), id };
      const owner = desktopNotes.idFor(paper, interactionIdFor(paper) ?? id);
      return [id, deviceNotes.notes.get(owner)];
    }));
  }, [activeIds, desktopNotes, deviceNotes, getPaper, interactionIdFor]);

  useEffect(() => {
    if (!user?.uid || auth.currentUser?.uid !== user.uid) return;
    const entries: Record<string, Partial<Paper>> = {};
    for (const [id, entry] of Object.entries(personalLibrary)) {
      if (entry.paper) entries[id] = entry.paper;
    }
    const loaded = mergeListPaperCopies({}, libraryPapers, 'interaction');
    const copies = mergeListPaperCopies(loaded, entries, 'interaction');
    rememberListPapers(user.uid, copies, 'interaction');
  }, [libraryPapers, personalLibrary, user?.uid]);

  /**
   * The papers of the open list that no copy gives a field, which a provider
   * can be asked in bounded rounds, after the saved-document read has
   * answered, including confirmed absence. Old favorites may only have an
   * interaction record. Recovered fields enter the device cache and any
   * existing saved document; no saved document is created for a favorite.
   */
  // The session cache owns which saved reads have answered. Subscribing lets
  // the round see an answer that changes no other state: a confirmed absence
  // that lands after the budget stopped its row waiting.
  const savedAnswers = useSyncExternalStore(subscribeSavedAnswers, () => savedAnswersOf(user?.uid));
  // Every row still waiting for a field this opening, which keeps its
  // placeholder, and the round of them asked next.
  const fieldAwaiting = useMemo(() => {
    const uid = user?.uid;
    const list = displayLists.find(entry => entry.id === expandedList);
    const papers: Record<string, Partial<Paper>> = {};
    if (!uid || !list || !fieldAttempts) return papers;
    for (const paperId of list.paperIds || []) {
      if (pendingPaperIds.has(paperId) || awaitingSavedIds.has(paperId)) continue;
      const paper = getPaper(paperId);
      if (paper) papers[paperId] = paper;
    }
    return listPapersAwaitingField(uid, papers, { savedAnswers, attempts: fieldAttempts });
  }, [awaitingSavedIds, displayLists, expandedList, fieldAttempts, getPaper, pendingPaperIds, savedAnswers, user?.uid]);
  const fieldRound = useMemo(() => nextListFieldRound(fieldAwaiting), [fieldAwaiting]);

  // One bounded round at a time, once the list's own reads have settled.
  useEffect(() => {
    const uid = user?.uid;
    const askedIds = Object.keys(fieldRound);
    if (!uid || !expandedList || !fieldAttempts || askedIds.length === 0 || fieldRoundList.current === expandedList
      || fieldRetryWaiting || pendingPaperIds.size > 0 || awaitingSavedIds.size > 0) return;
    fieldRoundList.current = expandedList;
    const opening = metadataRequestId.current;
    // A rejection is a programming error; it still spends the round's requests.
    void readPaperFields(fieldRound).catch(() => ({ fields: {}, failed: askedIds, retryAfterMs: null })).then((answer) => {
      if (activeUid.current !== uid || auth.currentUser?.uid !== uid) return;
      const { fields } = answer;
      const settled = settleFieldRound(fieldAttempts, fieldRound, answer);
      rememberFieldAnswers(uid, settled.answered);
      // The field alone, over the copy held by now. A document that landed
      // since with a field of its own keeps it.
      const filled = (held: Record<string, Partial<Paper>>) => Object.fromEntries(Object.entries(fields).flatMap(([paperId, field]) => {
        const copy = held[paperId] ?? fieldRound[paperId];
        if (copyHoldsField(copy)) return [];
        return [[paperId, { ...(copy.sources ? copy : paperLegacyAdapter({ ...copy, id: paperId })), ...field }]];
      }));
      rememberListPapers(uid, filled(readListPapers(uid) ?? {}), 'saved');
      Object.entries(fields).forEach(([paperId, field]) => {
        storePaperField(uid, paperId, field).catch(error => console.error('Error storing a paper\'s field:', error));
      });
      // Another account's lists may be on screen by now; its copies are its own.
      if (activeUid.current !== uid) return;
      setSavedPapers((current) => {
        const papers = filled(current);
        return Object.keys(papers).length > 0 ? { ...current, ...papers } : current;
      });
      // Another opening owns its own queue, even when it opens this list again.
      if (metadataRequestId.current !== opening) return;
      fieldRoundList.current = null;
      setFieldAttempts(settled.attempts);
      if (settled.waitMs === 0) return;
      setFieldRetryWaiting(true);
      // A newer opening or closing the list clears this timer.
      fieldRetryTimer.current = setTimeout(() => setFieldRetryWaiting(false), settled.waitMs);
    });
  }, [awaitingSavedIds, expandedList, fieldAttempts, fieldRetryWaiting, fieldRound, pendingPaperIds, user?.uid]);

  useEffect(() => subscribeToPublicListSync((key, state) => {
    setSyncStates((current) => {
      if (!state) {
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      }
      if (current[key]?.status === state.status && current[key]?.code === state.code) {
        return current;
      }
      return { ...current, [key]: state };
    });
    // Record the sync on the local copy of the list. `publicSyncedAt` is the
    // Worker's field and the Worker has just written it — reading it back
    // would cost a document. Stamping it here keeps the freshness check
    // comparing two times from the SAME clock for the rest of the session,
    // instead of one from Firestore against one from Cloudflare.
    if (state?.status === 'synced' && state.listId) {
      setLists((current) => current.map((entry) => (
        entry.id === state.listId ? { ...entry, publicSyncedAt: new Date() } : entry
      )));
      // Straight from the Worker, so the note and the mismatch check do not
      // need a second read of the document that was just written.
      if (Number.isInteger(state.result?.paperCount)) {
        setPublicSnapshots((current) => ({
          ...current, [state.listId!]: { paperCount: state.result!.paperCount },
        }));
      }
    }
  }), []);

  // Only the turning-on is state, and it happens in the timer. Turning off is
  // derived below, because writing it here would set state synchronously in an
  // effect body and cascade a render on every load that beats the threshold —
  // which is most of them.
  useEffect(() => {
    if (!loading || lists.length > 0) return undefined;
    const timer = setTimeout(() => setPlaceholdersDue(true), LIST_PLACEHOLDER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loading, lists.length]);

  useEffect(() => {
    // Built-in lists get their papers from the library and need no folder query.
    if (!present || sidebarList) return undefined;
    let active = true;
    // The retry loop outlives the promise; leaving the screen must end it.
    const controller = new AbortController();

    const loadData = async () => {
      if (!user) {
        if (active) setLists([]);
        if (active) setLoading(false);
        return;
      }
      // A quick return from a card can trust the same recent snapshot as the list picker.
      if (visit && !reloadToken && ownListsAreFresh(user.uid) && seededLists === ownListsCache.get(user.uid)) {
        setLoading(false);
        return;
      }
      if (active) {
        setLoading(true);
        setError(null);
      }
      /**
       * Returns false when the snapshot is not worth believing.
       *
       * `patientRead` below covers a read that is slow or that never comes
       * back. It cannot cover a read that answers instantly with nothing:
       * with the backend unreachable `getDocs` resolves against the in-memory
       * cache, so a perfectly fulfilled empty success arrives — and believing
       * it painted an account's custom lists out of existence, measured at 0
       * documents in 0.3 ms, with no error state shown at all. Records in
       * hand are records; an *absence* only counts when the server is the one
       * reporting it.
       */
      const applySnapshot = (snapshot: ListSnapshot) => {
        if (!active) return false;
        if (!snapshotIsAuthoritative(snapshot)) return false;
        let customLists = isDesktop() ? ownListsCache.get(user.uid) : undefined;
        if (!customLists) {
          customLists = [];
          snapshot.forEach(item => customLists!.push({ id: item.id, ...item.data() }));
          rememberOwnLists(user.uid, customLists);
        }
        setLists(customLists);
        // The gate on persisting: from here on this session has heard from the
        // server at least once, so `lists` is worth writing to disk — including
        // after a create, a rename or a delete.
        listsHeardFromServer.current = true;
        return true;
      };

      try {

        // A bounded page, never the whole collection: this and the save modal
        // were the last two raw `collection(...)` reads in the client.
        const listsRef = query(
          collection(db, 'users', user.uid, 'lists'),
          limit(OWN_LISTS_PAGE_SIZE),
        );

        // FeedContext already owns Favorites, Read and Read later. Custom lists
        // paint from IndexedDB first while one network refresh runs behind them.
        try {
          const cached = await getDocsFromCache(listsRef);
          applySnapshot(cached);
        } catch {
          // First visit on this device: nothing cached yet.
        }

        // This screen used to bound the read itself: one 2.5-second deadline,
        // and a `throw` when it expired. That deadline was the banner. A read
        // that has not answered yet says nothing about whether it will, and
        // 2.5 seconds is well inside normal — the auth gate alone measures up
        // to 470 ms, and the first read after Firestore closes its idle
        // stream at sixty seconds pays a whole handshake. So the banner fired
        // on healthy accounts, then cleared itself when the answer landed a
        // moment later: a false alarm that argued with itself.
        //
        // `patientRead` replaces it. A timeout keeps the read alive and
        // re-asks; only a real refusal is an error, and the ceiling says
        // "still trying" rather than "could not be updated".
        const answered = await patientRead<ListSnapshot>(() => readAccountLists(user.uid), {
          attempts: 3,
          label: 'custom lists',
          // A cache-served emptiness is not an answer, and the stream kick
          // behind `patientRead` produces exactly one for the read it
          // flushes. Refused here, it becomes a retry on the rebuilt stream
          // instead of the "could not be loaded" the `throw` below would say.
          isAnswer: snapshotIsAuthoritative,
          signal: controller.signal,
          onLateResult: (lateSnapshot) => {
            if (!active) return;
            if (applySnapshot(lateSnapshot)) {
              setError(null);
              setLoading(false);
            }
          },
        });
        if (!applySnapshot(answered)) {
          // Answered, but only by the cache, and with nothing in it. That is
          // "could not load", not "you have no lists".
          throw new Error('Custom lists could not be loaded.');
        }
        if (active) setError(null);
      } catch (err) {
        if (!active) return;
        if (isReadTimeout(err)) {
          // The budget is spent; the retry loop and `onLateResult` are not.
          console.warn('The custom lists did not answer in time', err);
          setError('LISTS_LOAD_STALLED');
          return;
        }
        console.error('Error loading lists:', err);
        setError('LISTS_LOAD_FAILED');
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadData();
    return () => {
      active = false;
      controller.abort();
    };
  }, [user, reloadToken, seededLists, visit, present, sidebarList]);

  /**
   * Reads the `savedPapers` documents of papers the open list already shows
   * with no field. Apart from the list's own reads: these rows are painted,
   * and the document can only add a field, so a read that fails raises
   * nothing and is made again on the next opening. A read past its deadline
   * is still running, and its rows keep waiting until it lands or the
   * opening's total budget releases them; an answer that lands after the
   * budget still counts (`savedAnswers`).
   */
  const readFieldDocuments = useCallback((uid: string, paperIds: string[], requestId: number, signal: AbortSignal) => {
    // The field round waits for this set to empty.
    const release = (ids: string[]) => {
      if (metadataRequestId.current !== requestId || ids.length === 0) return;
      setAwaitingSavedIds((current) => {
        if (!ids.some(paperId => current.has(paperId))) return current;
        const next = new Set(current);
        ids.forEach(paperId => next.delete(paperId));
        return next;
      });
    };
    const { requests, unfetchable } = planMetadataRequests({ missingIds: paperIds, batchSize: PAPER_METADATA_BATCH_SIZE });
    release(unfetchable);
    requests.filter(request => request.source === 'saved').forEach((request) => {
      const settle = (snapshot: QuerySnapshot) => {
        // A newer opening, a closed list or a left screen owns no answer.
        if (signal.aborted || metadataRequestId.current !== requestId) return;
        if (auth.currentUser?.uid === uid) {
          const loaded: Record<string, Partial<Paper>> = {};
          snapshot.forEach((item) => {
            const paperId = decodeFirestoreDocId(item.id);
            loaded[paperId] = paperFromMetadataDoc('saved', paperId, item.data());
          });
          rememberSavedAnswers(uid, answeredIds(request.paperIds, Object.keys(loaded), snapshot.metadata.fromCache));
          rememberListPapers(uid, loaded, 'saved');
          setSavedPapers(current => (Object.keys(loaded).length > 0 ? mergeListPaperCopies(current, loaded, 'saved') : current));
        }
        release(request.paperIds);
      };
      const documents = query(
        collection(db, 'users', uid, 'savedPapers'),
        where(documentId(), 'in', request.paperIds.map(encodeFirestoreDocId)),
      );
      patientRead(() => getDocs(documents), {
        attempts: 1,
        ms: PAPER_METADATA_LOAD_DEADLINE_MS,
        label: 'list field documents',
        isAnswer: queryIsAuthoritative,
        signal,
        onLateResult: settle,
      }).then(settle, (error: unknown) => {
        // Past its deadline the read is still running: `onLateResult` settles it.
        if (isReadTimeout(error)) return;
        // A refusal would repeat unseen.
        console.warn('List field documents could not be read:', error);
        release(request.paperIds);
      });
    });
  }, []);

  const openList = useCallback(async (list: OwnList, retryFailedOnly = false) => {
    const requestId = ++metadataRequestId.current;
    setExpandedList(list.id);
    setMetadataError(null);

    const paperIds = [...new Set(
      (list.paperIds || []).filter((paperId) => typeof paperId === 'string' && paperId),
    )];
    // The mount's library read now keeps what it fetches, so most lists open
    // with nothing missing at all — which is the difference between a list that
    // paints instantly and one that goes back out for every paper it holds.
    const missingIds = paperIds.filter((paperId) => listPaperNeedsRead(
      [personalLibrary[paperId]?.paper, savedPapers[paperId], libraryPapers[paperId]],
      savedAnswered(user?.uid, paperId),
    ));
    // Painted from a copy with a date and no field: the document may hold one.
    const fieldReadIds = user ? paperIds.filter((paperId) => listPaperNeedsFieldRead(
      [personalLibrary[paperId]?.paper, savedPapers[paperId], libraryPapers[paperId]],
      savedAnswered(user.uid, paperId),
    )) : [];
    // Whatever the last list left waiting is not this list's business.
    setPendingPaperIds(new Set());
    setAwaitingSavedIds(new Set(fieldReadIds));
    fieldRoundList.current = null;
    setFieldAttempts(new Map());
    clearTimeout(fieldRetryTimer.current);
    setFieldRetryWaiting(false);

    // The retry loops behind this opening's reads, the field documents' and
    // the fan-out's below, outlive their promises; a newer open, closing the
    // list or leaving the screen must end the previous one's.
    metadataAbortRef.current?.abort();
    const metadataAbort = new AbortController();
    metadataAbortRef.current = metadataAbort;

    /**
     * The same set, in the closure.
     *
     * The budget below has to know whether anything is STILL waiting, and it
     * fires long after `openList` has returned — so it cannot ask React for the
     * current state, and an updater is no place to decide whether to raise a
     * banner. `dropPending` is the single funnel through which rows stop
     * waiting, so it keeps both copies in step.
     */
    const stillPending = new Set(missingIds);

    // Deliberately NOT cleared when openList returns: a request past its own
    // deadline is still running and can still paint its rows, and this is the
    // ceiling on that window too, for the field documents as well. A previous
    // open's timer is cancelled by the ref below, and a fire that finds
    // nothing waiting does nothing.
    clearTimeout(metadataBudgetTimer.current!);
    if (user) {
      metadataBudgetTimer.current = setTimeout(() => {
        if (metadataRequestId.current !== requestId) return;
        setAwaitingSavedIds(current => (current.size === 0 ? current : new Set()));
        if (stillPending.size === 0) return;
        stillPending.clear();
        setPendingPaperIds(new Set());
        setMetadataError('LIST_METADATA_LOAD_FAILED');
      }, PAPER_METADATA_TOTAL_BUDGET_MS);
      readFieldDocuments(user.uid, fieldReadIds, requestId, metadataAbort.signal);
    }

    if (missingIds.length === 0) {
      failedMetadataRequests.current.delete(list.id);
      return;
    }

    if (!user) return;
    setPendingPaperIds(new Set(missingIds));

    /** Stops a superseded open from clearing the rows of the current one. */
    const dropPending = (ids: string[]) => {
      if (metadataRequestId.current !== requestId || ids.length === 0) return;
      ids.forEach((paperId) => stillPending.delete(paperId));
      setPendingPaperIds((current) => {
        if (!ids.some((paperId) => current.has(paperId))) return current;
        const next = new Set(current);
        ids.forEach((paperId) => next.delete(paperId));
        return next;
      });
    };

    /** Stops a row keeping its field's line once its `savedPapers` read is settled. */
    const dropAwaitingSaved = (ids: string[]) => {
      if (metadataRequestId.current !== requestId || ids.length === 0) return;
      setAwaitingSavedIds((current) => {
        if (!ids.some((paperId) => current.has(paperId))) return current;
        const next = new Set(current);
        ids.forEach((paperId) => next.delete(paperId));
        return next;
      });
    };

    try {
      const retryRequests = retryFailedOnly
        ? (failedMetadataRequests.current.get(list.id) || [])
        : [];
      failedMetadataRequests.current.delete(list.id);

      // The batching lives in list-paper-metadata-plan.ts, where it can be tested:
      // a batch one value over Firestore's cap is not caught by the SDK, and a
      // legacy arXiv id carrying a slash rejects the entire query it rides in.
      const { requests: requestDefinitions, unfetchable } = retryRequests.length > 0
        ? planRetryRequests({ failedRequests: retryRequests, missingIds })
        : planMetadataRequests({ missingIds, batchSize: PAPER_METADATA_BATCH_SIZE });

      // Nothing is ever going to answer for these, so they must not sit under a
      // skeleton waiting for a request that was never made.
      dropPending(unfetchable);

      /**
       * How many requests still cover each paper, so a row stops waiting only
       * when nothing is left that could answer for it.
       *
       * Every batch is asked of two collections. Dropping an id the moment one
       * of them came back empty would put the placeholder under a paper the
       * other request was about to deliver.
       */
      const outstanding = new Map<string, number>();
      requestDefinitions.forEach((requestDefinition) => {
        requestDefinition.paperIds.forEach((paperId) => {
          outstanding.set(paperId, (outstanding.get(paperId) || 0) + 1);
        });
      });
      // Retrying re-asks only the batches that failed, so anything the retry
      // does not cover has nothing left coming for it. Without this those rows
      // would wait on a request that is never going to be made.
      dropPending(missingIds.filter((paperId) => !outstanding.has(paperId)));
      // Added to the field documents' rows, some of which may be released already.
      setAwaitingSavedIds((current) => new Set([...current, ...requestDefinitions
        .filter((requestDefinition) => requestDefinition.source === 'saved')
        .flatMap((requestDefinition) => requestDefinition.paperIds)]));

      const settleRequest = (requestDefinition: MetadataRequest) => {
        const exhausted: string[] = [];
        requestDefinition.paperIds.forEach((paperId) => {
          const left = (outstanding.get(paperId) ?? 1) - 1;
          outstanding.set(paperId, left);
          if (left <= 0) exhausted.push(paperId);
        });
        dropPending(exhausted);
        if (requestDefinition.source === 'saved') dropAwaitingSaved(requestDefinition.paperIds);
      };

      // The ids some copy with a title came back for: what is left goes to
      // arXiv when it is a legacy arXiv id.
      const namedIds = new Set<string>();
      // What this open's reads brought, merged as the screen's state merges it,
      // to tell which ids are settled (`listPaperNeedsRead`).
      let arrived: Record<string, Partial<Paper>> = {};
      const isResolved = (paperId: string) => !listPaperNeedsRead(
        [personalLibrary[paperId]?.paper, savedPapers[paperId], arrived[paperId], libraryPapers[paperId]],
        savedAnswered(user.uid, paperId),
      );
      const mergeSnapshot = (requestDefinition: MetadataRequest, snapshot: QuerySnapshot) => {
        if (metadataRequestId.current !== requestId) return;
        const { source } = requestDefinition;
        const loadedPapers: Record<string, Partial<Paper>> = {};
        snapshot.forEach((item) => {
          const data = item.data();
          // Decoded: the document is named by the encoded id, the row by the
          // paper id the list holds.
          const paperId = decodeFirestoreDocId(item.id);
          const paper = paperFromMetadataDoc(source, paperId, data);
          loadedPapers[paperId] = paper;
          if (paper.title && paper.title !== paperId) {
            namedIds.add(paperId);
          }
        });
        // An answer only once its documents reach the screen: a superseded
        // open's are dropped above, and recording them would block the read.
        if (source === 'saved') {
          rememberSavedAnswers(user.uid, answeredIds(requestDefinition.paperIds, Object.keys(loadedPapers), snapshot.metadata.fromCache));
        }

        if (Object.keys(loadedPapers).length === 0) return;
        arrived = mergeListPaperCopies(arrived, loadedPapers, source);
        // A row with data in hand stops waiting immediately; it does not sit
        // under a skeleton until the other collection also reports back.
        dropPending(Object.keys(loadedPapers));
        // Kept for the rest of the session, so leaving this list to read a
        // paper and coming back costs nothing.
        if (auth.currentUser?.uid !== user.uid) return;
        rememberListPapers(user.uid, loadedPapers, source);
        // savedPapers contains the canonical document and must win even if
        // the lighter interaction record finishes later; the record's
        // retraction stands either way.
        setSavedPapers((current) => mergeListPaperCopies(current, loadedPapers, source));
      };

      const runRequest = async (requestDefinition: MetadataRequest): Promise<{ status: string; value?: QuerySnapshot; reason?: { code?: string; message?: string } }> => {
        const sourceCollection = requestDefinition.source === 'saved'
          ? 'savedPapers'
          : 'interactions';
        const metadataQuery = query(
          collection(db, 'users', user.uid, sourceCollection),
          where(documentId(), 'in', requestDefinition.paperIds.map(encodeFirestoreDocId)),
        );

        /**
         * No local-cache leg here, and it took two reversals to be sure.
         *
         * It was justified while the mount fetched paper documents and threw
         * most of them away: this read then found them still sitting in
         * Firestore's memory cache, which — measured against the emulator, not
         * assumed — does retain them, across other query traffic, for a
         * DIFFERENT `in` filter over a subset. That was a real hit rate.
         *
         * `ensurePersonalLibrary` now keeps what it fetches, so those documents
         * arrive as `libraryPapers` and never reach `missingIds` at all. What is
         * left for a cache leg to find is a document this session has never
         * fetched — which is exactly what a cache cannot have. It would only
         * buy a second `mergeSnapshot` racing the first.
         */
        /**
         * One `patientRead` per batch. It used to be a bare `getDocs` under a
         * four-second deadline, and against a listen stream that had died
         * under the client the read never answered: every row sat under its
         * skeleton until the total budget said "some metadata could not be
         * loaded", for papers the server would have returned in 130 ms on a
         * fresh stream. `patientRead` kicks the stream at DEFAULT_STALL_MS
         * and asks again; `isAnswer` refuses the empty cache answer the kick
         * flushes — an ABSENCE only counts when the server reports it, and
         * settling on a local one would put the raw arXiv id under every row.
         * A batch past its deadline is still running: `onLateResult` merges
         * and settles it when it lands, exactly as before.
         */
        const settleLate = (lateSnapshot: QuerySnapshot) => {
          mergeSnapshot(requestDefinition, lateSnapshot);
          settleRequest(requestDefinition);
          if (
            metadataRequestId.current === requestId
            && missingIds.every(isResolved)
          ) {
            failedMetadataRequests.current.delete(list.id);
            setMetadataError(null);
          }
        };
        return patientRead(() => getDocs(metadataQuery), {
          attempts: 1,
          ms: PAPER_METADATA_LOAD_DEADLINE_MS,
          label: `list metadata (${requestDefinition.source})`,
          isAnswer: queryIsAuthoritative,
          signal: metadataAbort.signal,
          onLateResult: settleLate,
        }).then((snapshot) => {
          // Documents in hand are documents whatever their provenance; a
          // server saying "no such document" is an answer too, and the row
          // it covers stops waiting.
          mergeSnapshot(requestDefinition, snapshot);
          settleRequest(requestDefinition);
          return { status: 'fulfilled', value: snapshot };
        }, (reason) => {
          // Still running past its deadline: the rows it covers keep waiting
          // until it lands or the total budget gives up on them.
          if (isReadTimeout(reason)) return { status: 'timed_out' };
          settleRequest(requestDefinition);
          return { status: 'rejected', reason };
        });
      };

      // Every source/batch has its own deadline and paints as soon as it
      // resolves. One slow Firestore query can no longer hold back the others.
      const requestResults = await Promise.allSettled(
        requestDefinitions.map((requestDefinition) => runRequest(requestDefinition)),
      );
      if (metadataRequestId.current !== requestId) return;

      // A batch that merely ran out of time is still in flight, and the
      // handler above already merges it when it lands. Counting it as a
      // failure is what put "some metadata could not be loaded" on screen for
      // data that arrived a second later.
      const failedRequests = requestResults.flatMap((result, index) => {
        const timedOut = result.status === 'fulfilled' && result.value?.status === 'timed_out';
        if (!timedOut && (result.status === 'rejected' || result.value?.status !== 'fulfilled')) {
          // `settleWithin` resolves with the reason rather than throwing it, so
          // without this every cause reaches the owner as the same sentence and
          // reaches the console as nothing at all. A batch one value over
          // Firestore's cap fails as `invalid-argument` on every attempt and is
          // otherwise indistinguishable from a flaky channel.
          const definition = requestDefinitions[index];
          const reason = result.status === 'rejected' ? result.reason : result.value?.reason;
          console.warn(
            `List metadata request failed (${definition.source}, ${definition.paperIds.length} ids):`,
            reason?.code ?? (result as PromiseFulfilledResult<{ status: string }>).value?.status ?? 'unknown',
            reason?.message ?? '',
          );
          return [definition];
        }
        return [];
      });
      /**
       * The safety net under the per-id accounting.
       *
       * `outstanding` is a counter, and a counter that misses a decrement is a
       * row that shimmers forever — the failure mode with no natural end, and
       * the one worth being paranoid about. So after the burst the question is
       * asked the other way round: which ids could STILL be answered?
       *
       *   timed out      — the read is genuinely still running, and its late
       *                    handler will merge and settle when it lands.
       *
       * An empty answer off the local cache never reaches here any more:
       * `patientRead` refuses it (`isAnswer`) and asks again. Anything else
       * has had its answer, whatever the answer was. If the
       * counter says otherwise, the counter is wrong and this frees the row.
       * The total budget is what bounds the two cases above.
       */
      const stillAnswerable = new Set(
        requestResults.flatMap((result, index) => {
          const status = result.status === 'fulfilled' ? result.value?.status : 'rejected';
          return status === 'timed_out' ? requestDefinitions[index].paperIds : [];
        }),
      );
      dropPending(missingIds.filter((paperId) => !stillAnswerable.has(paperId)));

      // An id whose copies have no field or date stays unresolved until its
      // savedPapers read answers, so a failed one raises the banner and Retry.
      const unresolvedIds = missingIds.filter((paperId) => !isResolved(paperId));

      // A legacy arXiv id (`hep-th/0603001`) saved or liked before document
      // names were encoded has no document to answer for it. arXiv names it;
      // a superseded open paints nothing.
      // A row already named by a copy in hand is not asked of arXiv.
      const legacyMissing = missingIds.filter((paperId) => !namedIds.has(paperId)
        && !stillAnswerable.has(paperId)
        && ![personalLibrary[paperId]?.paper, savedPapers[paperId], libraryPapers[paperId]]
          .some((copy) => copy?.title && copy.title !== paperId));
      if (legacyMissing.length > 0) {
        setPendingPaperIds((current) => {
          const next = new Set(current);
          legacyMissing.forEach((paperId) => next.add(paperId));
          return next;
        });
        hydrateLegacyArxivPapers(legacyMissing).then(({ records }) => {
          if (metadataRequestId.current !== requestId) return;
          const named: Record<string, Partial<Paper>> = {};
          records.forEach(({ id, data }) => { named[id] = { ...data.paper, id }; });
          if (Object.keys(named).length > 0) {
            if (auth.currentUser?.uid !== user.uid) return;
            rememberListPapers(user.uid, named, 'interaction');
            setSavedPapers((current) => mergeListPaperCopies(current, named, 'interaction'));
          }
          dropPending(legacyMissing);
        }).catch(() => dropPending(legacyMissing));
      }

      if (failedRequests.length > 0 && unresolvedIds.length > 0) {
        failedMetadataRequests.current.set(list.id, failedRequests);
        setMetadataError('LIST_METADATA_LOAD_FAILED');
      } else {
        // Either everything resolved, or what is missing is merely late and
        // the merge handler above is still waiting for it. Neither is an error.
        failedMetadataRequests.current.delete(list.id);
        setMetadataError(null);
      }
    } catch (metadataLoadError) {
      console.error('Error loading list paper metadata:', metadataLoadError);
      if (metadataRequestId.current === requestId) {
        setMetadataError('LIST_METADATA_LOAD_FAILED');
        // Nothing is coming: a throw here means the requests were never
        // dispatched, and rows left in the pending set would wait forever.
        setPendingPaperIds(new Set());
        setAwaitingSavedIds(new Set());
      }
    }
  }, [libraryPapers, personalLibrary, readFieldDocuments, savedPapers, user]);

  // The cards show each list's first two papers, and only `openList` used to
  // fetch a list's papers: ask the same two collections for the previews
  // nothing has answered yet, once each, so a fresh load paints no blank sheet.
  const previewAsked = useRef(new Set<string>());
  const previewAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const asked = previewAsked.current;
    previewAbortRef.current = controller;
    return () => {
      controller.abort();
      asked.clear();
    };
  }, []);
  useEffect(() => {
    if (!user?.uid || (inMacApp && expandedList)) return;
    const userId = user.uid;
    const missingIds = [...new Set(displayLists.flatMap((list) => (list.paperIds || []).slice(0, 2)))]
      .filter((paperId) => paperId && !getPaper(paperId)?.title && !previewAsked.current.has(`${userId}:${paperId}`));
    const signal = previewAbortRef.current?.signal;
    if (missingIds.length === 0 || !signal) return;
    missingIds.forEach((paperId) => previewAsked.current.add(`${userId}:${paperId}`));
    planMetadataRequests({ missingIds, batchSize: PAPER_METADATA_BATCH_SIZE }).requests
      .forEach((request) => {
        const previewQuery = query(
          collection(db, 'users', userId, request.source === 'saved' ? 'savedPapers' : 'interactions'),
          where(documentId(), 'in', request.paperIds.map(encodeFirestoreDocId)),
        );
        patientRead(() => getDocs(previewQuery), {
          attempts: 1,
          ms: PAPER_METADATA_LOAD_DEADLINE_MS,
          label: 'list card previews',
          isAnswer: queryIsAuthoritative,
          signal,
        }).then((snapshot) => {
          const loaded: Record<string, Partial<Paper>> = {};
          const returned = new Set<string>();
          snapshot.forEach((item) => {
            const paperId = decodeFirestoreDocId(item.id);
            returned.add(paperId);
            const paper = paperFromMetadataDoc(request.source, paperId, item.data());
            if (paper.title && paper.title !== paperId) loaded[paperId] = paper;
          });
          if (signal.aborted) return;
          // Answered: kept below, or confirmed absent. An untitled document
          // is not kept, so a list's open still reads it.
          if (request.source === 'saved') {
            rememberSavedAnswers(userId, answeredIds(request.paperIds, returned, snapshot.metadata.fromCache)
              .filter((paperId) => loaded[paperId] || !returned.has(paperId)));
          }
          if (Object.keys(loaded).length === 0) return;
          if (auth.currentUser?.uid !== userId) return;
          rememberListPapers(userId, loaded, request.source);
          setSavedPapers((current) => mergeListPaperCopies(current, loaded, request.source));
        }, (error) => {
          if (signal.aborted) return;
          request.paperIds.forEach((paperId) => previewAsked.current.delete(`${userId}:${paperId}`));
          console.error('List card previews did not load', error);
        });
      });
  }, [displayLists, expandedList, getPaper, inMacApp, user?.uid]);

  // Coming back from a paper restores the list that was open. Once per id: the
  // state survives in the history entry, so coming back after closing the list
  // must not snap it open again.
  const [indexReturn] = useState(() => createIndexReturn(window));
  const autoOpenedListId = useRef<string | null>(null);
  const openedSystemIds = useRef<readonly string[]>([]);
  useEffect(() => {
    const targetId = targetOpenId;
    if (!targetId || (waitingForLibrary && PRIVATE_LIST_IDS.has(targetId))) return undefined;
    // `displayLists`, not `lists`: Favorites, Read later and Reading history
    // are assembled here rather than stored, and they must restore too.
    const target = displayLists.find((entry) => entry.id === targetId);
    if (!target) return undefined;
    const refreshing = autoOpenedListId.current === targetId;
    // A cold sidebar visit can open a cached subset before the library arrives.
    // Ask for metadata again only when a new paper joins the open system list.
    if (refreshing) {
      if (!inMacApp || !PRIVATE_LIST_IDS.has(targetId)) return undefined;
      const previous = new Set(openedSystemIds.current);
      if (!target.paperIds?.some(id => !previous.has(id))) {
        openedSystemIds.current = target.paperIds ?? [];
        return undefined;
      }
    }
    const timeoutId = setTimeout(() => {
      // Claimed here rather than before the timer: the contexts this list is
      // built from hydrate in several passes, and every pass re-runs this
      // effect and cancels the pending open. Marking it early meant the
      // retry was refused and the list never opened at all.
      autoOpenedListId.current = targetId;
      openedSystemIds.current = target.paperIds ?? [];
      if (!refreshing) {
        if (!inMacApp || !PRIVATE_LIST_IDS.has(targetId)) setFilter(visit?.filter ?? initialFilter);
        indexReturn.resume(targetId, location.state?.indexTop);
      }
      void openList(target);
    }, 0);
    return () => clearTimeout(timeoutId);
  }, [displayLists, location.state, targetOpenId, openList, indexReturn, inMacApp, visit, waitingForLibrary]);

  /**
   * The list the address names, asked for by itself when the page's own read
   * ended without it (linked-list.ts). Found, it joins the page's lists and
   * the effect above opens it. The answer is kept with the list and the load
   * it followed, so "Try again" asks once more.
   */
  const [linkedAnswer, setLinkedAnswer] = useState<{ listId: string; load: number; answer: LinkedListAnswer } | null>(null);
  const linkedView = linkedListView({
    listId: linkedListId,
    held: displayLists.some(entry => entry.id === linkedListId),
    loading,
    answer: linkedAnswer && linkedAnswer.listId === linkedListId && linkedAnswer.load === reloadToken ? linkedAnswer.answer : null,
  });
  const linkedNeedsRead = linkedListNeedsRead(linkedView, loading);
  useEffect(() => {
    const uid = user?.uid;
    if (!linkedNeedsRead || !uid || !linkedListId) return undefined;
    const controller = new AbortController();
    const read = async () => inMacApp
      ? (await import('../../services/desktop-library-query.ts')).readLinkedList(uid, linkedListId)
      : getDoc(doc(db, 'users', uid, 'lists', linkedListId));
    const settle = (snapshot: Awaited<ReturnType<typeof read>>) => {
      // A newer address, a left screen or another account owns no answer.
      if (controller.signal.aborted || auth.currentUser?.uid !== uid) return;
      if (!snapshot.exists()) {
        setLinkedAnswer({ listId: linkedListId, load: reloadToken, answer: 'missing' });
        return;
      }
      // This is a read, not a publication receipt. A newer cached list may
      // already have stopped sharing by the time the linked read arrives.
      setLists(current => current.some(row => row.id === snapshot.id)
        ? current : [...current, { id: snapshot.id, ...snapshot.data() }]);
    };
    patientRead(read, {
      label: 'linked list',
      onStall: inMacApp ? null : undefined,
      // A list the local cache does not hold is not a list that does not exist.
      isAnswer: documentIsAuthoritative,
      signal: controller.signal,
      onLateResult: settle,
    }).then(settle, (readError: unknown) => {
      if (controller.signal.aborted) return;
      console.warn('The linked list could not be read', readError);
      setLinkedAnswer({ listId: linkedListId, load: reloadToken, answer: 'failed' });
    });
    return () => controller.abort();
  }, [linkedNeedsRead, linkedListId, reloadToken, user?.uid, inMacApp]);

  /**
   * A paper in a list opens its card, not the PDF: the card is the whole
   * paper (abstract, actions, related work) and carries a "Read article"
   * button of its own, so nothing is lost and everything else is gained.
   *
   */
  const openPaperCard = (paper: Partial<Paper>, paperId: string) => {
    // The public paper page when the paper has an address there — a DOI, an
    // arXiv id, the OpenAlex, PubMed or OpenReview id it was keyed by — with the stored
    // copy riding along so the page paints at once. A paper with no such
    // address (a Semantic Scholar hash saved before the adapter kept the DOI,
    // a Scopus eid) is still the paper the reader saved: its card opens right
    // here, in the same overlay the search and the explorer use, painted from
    // the stored copy. No URL is invented for it — one nobody could load is
    // worse than none — and the PDF viewer is never handed the raw id as an
    // arXiv id, which built a PDF link nothing served.
    const path = getPublicPaperPath(paper) || getPublicPaperPath(paper.id);
    if (!path) {
      setOverlayPaper(paper as Paper);
      return;
    }
    // `stored`: this copy is what the list saved, not the paper — the page
    // shows its skeleton until the providers answer and keeps the copy only
    // as the fallback (PublicPaperPage).
    // If metadata above this row arrives while the paper is open, restoring
    // just the window scroll offset would put a different title under the pointer.
    const titleTop = inMacApp ? rowElement(papersRef.current, paperId)
      ?.querySelector('.list-row-title-btn')?.getBoundingClientRect().top : undefined;
    visits?.set(location.key, { paperId, filter, ids: shownRows.current.paperIds, titleTop });
    void navigate(path, { state: { paper, stored: true, storedBy: user?.uid, ...(inMacApp && { fromLibrary: true }) } });
  };

  useEffect(() => () => clearTimeout(metadataBudgetTimer.current!), []);

  /**
   * Keeps the stored copy in step with the screen.
   *
   * One write point rather than a call in every handler that mutates a list:
   * creating, renaming, recolouring, deleting and adding or removing a paper
   * all end at `setLists`, and a persisted copy that misses one of them is a
   * deleted list coming back to life on the next reload — which is worse than
   * not persisting at all.
   */
  useEffect(() => {
    if (!user?.uid) return;
    if (!listsHeardFromServer.current && !(isDesktop() && seededLists)) return;
    if (isDesktop()) {
      if (auth.currentUser?.uid !== user.uid || ownListsCache.get(user.uid) === lists) return;
      reviseOwnLists(user.uid, lists);
    }
    saveStoredLists(user.uid, lists);
  }, [user?.uid, lists, seededLists]);

  const listViewMotion = (detail: boolean) => {
    if (inMacApp) {
      const still = prefersReducedMotion || document.documentElement.hasAttribute('data-keyboard') || location.key === entry.key || isPageArriving();
      return {
        initial: still ? false : { opacity: 0.8, x: detail ? 8 : -8 },
        animate: { opacity: 1, x: 0, transition: { duration: still ? 0 : 0.14, ease: EASE_OUT } },
      };
    }
    const resting = { opacity: 1, x: 0, scale: 1 };
    const stationary = prefersReducedMotion || isPageArriving();
    const away = {
      opacity: 0,
      x: stationary ? 0 : detail ? 18 : -10,
      scale: stationary || !detail ? 1 : 0.99,
    };
    return {
      initial: away,
      animate: { ...resting, transition: { duration: prefersReducedMotion ? 0.12 : 0.28, ease: EASE_DRAWER } },
      exit: { ...away, transition: { duration: 0.12, ease: 'easeIn' as const } },
      style: { transformOrigin: 'left top' },
    };
  };

  function folderActions(list: OwnList, group?: Set<string>): ListMenuAction[] {
    const moving = group ?? new Set([list.id]);
    const filteredIndex = !expandedList && Boolean(folderQuery.trim());
    const canMove = (by: -1 | 1) => !filteredIndex && orderedLists.some((item, index) => {
      const neighbor = orderedLists[index + by];
      return neighbor && moving.has(item.id) && !moving.has(neighbor.id);
    });
    const moves: ListMenuAction[] = inMacApp ? [
      { id: 'earlier', label: 'Move earlier', hint: 'Move one place toward the first folder', Icon: ArrowLeft,
        disabled: !canMove(-1), onSelect: () => moveList(moving, -1) },
      { id: 'later', label: 'Move later', hint: 'Move one place toward the last folder', Icon: ArrowRight,
        disabled: !canMove(1), onSelect: () => moveList(moving, 1) },
    ] : [];
    if (group) return moves;
    return [
      { id: 'edit', label: 'Edit list', hint: 'Name, icon and colour', Icon: PencilSimple, onSelect: () => setEditing(list) },
      ...moves,
      { id: 'delete', label: 'Delete list', hint: 'Its papers stay saved', Icon: Trash, onSelect: () => { setDeletingList(list); setDeleteOpen(true); } },
    ];
  }

  const enterList = (list: OwnList) => {
    setFilter(initialFilter);
    indexReturn.leave(list.id);
    if (inMacApp) window.scrollTo({ top: 0, behavior: 'instant' });
    autoOpenedListId.current = list.id;
    openedSystemIds.current = list.paperIds ?? [];
    // Establish the return entry before a paper opens: replacing it during
    // that navigation would discard the key used to remember its scroll.
    void navigate(location.pathname, {
      replace: true,
      state: { openListId: list.id, indexTop: indexReturn.top() },
    });
    void openList(list);
  };

  // A ref callback rather than `onExitComplete`: it runs when the index is committed.
  // It sits on the block held back until the folders are released, so a return
  // during that hold waits for the list names instead of spending the position.
  const returnToIndex = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    if (inMacApp && shownRows.current.listId && indexReturn.top() === null) {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    indexReturn.arrive(listId => node.querySelector<HTMLElement>(`[data-list-id="${CSS.escape(listId)}"]`)
      ?? node.querySelector<HTMLElement>('.ml-head input[type="search"]'));
  }, [inMacApp, indexReturn]);

  const closeExpandedList = () => {
    // Drop the restore marker so a later visit stays on the index.
    if (linkedListId) {
      void navigate('/lists', { replace: true, state: null });
      // Keep the outgoing section intact until its page transition finishes.
      if (inMacApp) return;
    } else if (location.state?.openListId) {
      void navigate(location.pathname, { replace: true, state: null });
    }
    autoOpenedListId.current = null;
    metadataRequestId.current += 1;
    metadataAbortRef.current?.abort();
    clearTimeout(fieldRetryTimer.current);
    setFieldRetryWaiting(false);
    setExpandedList(null);
    setPendingPaperIds(new Set());
    setMetadataError(null);
  };

  // The sidebar and history can return to the index without unmounting this route.
  const [lastAddress, setLastAddress] = useState(location.key);
  if (inMacApp && lastAddress !== location.key) {
    setLastAddress(location.key);
    const section = targetOpenId ? cachedTarget() : null;
    if (targetOpenId !== expandedList && expandedList !== section) {
      setExpandedList(section);
      setFieldAttempts(null);
      setFilter(visit?.filter ?? initialFilter);
      setFieldRetryWaiting(false);
      setPendingPaperIds(new Set());
      setMetadataError(null);
    }
  }
  useEffect(() => {
    if (!inMacApp || targetOpenId) return;
    autoOpenedListId.current = null;
    metadataRequestId.current += 1;
    metadataAbortRef.current?.abort();
    clearTimeout(fieldRetryTimer.current);
  }, [inMacApp, targetOpenId]);

  // The open list's arrow. A list opened from the Mac app's reader, by a link in the agent's
  // chat, goes back to the paper, which reopens where it was left (hooks/use-reader-return.ts);
  // My lists stays in the sidebar.
  const listBack = backToPaper
    ? { label: 'Back to the paper', title: 'Back to the paper', onClick: backToPaper }
    : { label: 'Back to My lists', title: 'My lists', onClick: closeExpandedList };

  const fromChat = inMacApp && Boolean(linkedListId) && (Boolean(backToPaper) || location.state?.fromAgent === true);
  const macBackButton = sidebarList || fromChat ? null : (
    <Button variant="ghost" size="sm" aria-label={listBack.label} onClick={listBack.onClick}>
      <ArrowLeft /><span className="ml-action-label">{listBack.title}</span>
    </Button>
  );

  // The dialog owns the form and its busy/error states; this owns the write.
  // Letting the failure through is the contract: CreateListDialog keeps itself
  // open and says so, instead of the caller guessing what to render.
  const handleCreateList = async (name: string, icon: string, color: string, { isPublic = false } = {}) => {
    const uid = user?.uid;
    if (!uid) return;
    const listId = `list_${Date.now()}`;
    const newList = { id: listId, name, emoji: icon, color, paperIds: [], createdAt: new Date().toISOString() };
    // Public from the start: published empty; the Worker writes the share id
    // onto the list. A failed publish leaves it private, and says so.
    const created = await writeNewList(newList, {
      isPublic,
      current: () => auth.currentUser?.uid === uid,
      write: (list) => setDoc(doc(db, 'users', uid, 'lists', listId), list),
      publish: () => publishPublicList({ listId, title: name, language: 'en', papers: [] }),
    });
    if (!created) return;
    // The sidebar outlives this page. Revise the owner's current snapshot,
    // including any server reply that already contains this id.
    if (inMacApp) updateFolders(uid, current => mergeCreatedLists(current, [newList]));
    else setLists((prev) => [...prev, newList]);
    setFolderQuery('');
    setCreatedListId(listId);
  };

  // Capture only the fields being edited. Undo must leave membership and
  // publication settings alone, even if another device changed them.
  async function editFolders(ids: string[], edit: { color: string; name?: string; emoji?: string }) {
    const uid = user!.uid;
    const refs = ids.map(id => doc(db, 'users', uid, 'lists', id));
    const previous = await runTransaction(db, async tx => {
      const snapshots = await Promise.all(refs.map(ref => tx.get(ref)));
      const before = new Map<string, Partial<OwnList>>();
      for (const snapshot of snapshots) {
        const data = snapshot.data();
        if (!data) throw new Error('List unavailable');
        const changes = Object.entries(edit).filter(([key, value]) => data[key] !== value);
        if (!changes.length) continue;
        before.set(snapshot.id, Object.fromEntries(changes.map(([key]) => [key, data[key]])));
        tx.update(snapshot.ref, { ...edit, updatedAt: serverTimestamp() });
      }
      return before;
    });
    if (!previous.size) return;
    function paint(restore: boolean) {
      const updatedAt = new Date();
      updateFolders(uid, current => current.map(item => previous.has(item.id)
        ? { ...item, ...(restore ? previous.get(item.id) : edit), updatedAt } : item));
    }
    paint(false);
    const message = edit.name !== undefined ? 'List updated.' : previous.size === 1 ? 'List colour updated.' : 'List colours updated.';
    offerUndo(uid, message, async () => {
      await runTransaction(db, async tx => {
        const snapshots = await Promise.all(refs.filter(ref => previous.has(ref.id)).map(ref => tx.get(ref)));
        for (const snapshot of snapshots) {
          const fields = previous.get(snapshot.id)!;
          const changed = Object.entries(edit).some(([key, value]) => key in fields && snapshot.get(key) !== value);
          if (!snapshot.exists() || changed) throw new Error('List changed');
          const restore = Object.entries(fields).map(([key, value]) => [key, value ?? deleteField()]);
          tx.update(snapshot.ref, { ...Object.fromEntries(restore), updatedAt: serverTimestamp() });
        }
      });
      paint(true);
    });
  }

  const handleEditList = async (listId: string, fields: { name: string; icon: string; color: string }) => {
    if (PRIVATE_LIST_IDS.has(listId)) return;
    const edit = { name: fields.name, emoji: fields.icon, color: fields.color };
    if (inMacApp) return editFolders([listId], edit);
    const editedAt = new Date();

    await updateDoc(doc(db, 'users', user!.uid, 'lists', listId), {
      ...edit,
      updatedAt: serverTimestamp(),
    });

    setLists((prev) => prev.map(item => (
      item.id === listId ? { ...item, ...edit, updatedAt: editedAt } : item
    )));
  };

  const deleteLists = async (ids: string[]) => {
    const uid = user!.uid;
    const removed = new Map<string, OwnList>();
    const failed: string[] = [];
    let unpublished = false;
    for (const id of ids) {
      if (auth.currentUser?.uid !== uid) return ids;
      const list = lists.find(item => item.id === id);
      if (!list || PRIVATE_LIST_IDS.has(id)) continue;
      try {
        if (list.publicShareId) {
          await unpublishPublicList(list.publicShareId, id);
          cancelPublicListSync(publicListSyncKey(uid, id));
          unpublished = true;
          if (auth.currentUser?.uid !== uid) return ids;
        }
        const ref = doc(db, 'users', uid, 'lists', id);
        if (inMacApp) {
          const saved = await runTransaction(db, async tx => {
            const snapshot = await tx.get(ref);
            if (!snapshot.exists()) throw new Error('List unavailable');
            tx.delete(ref);
            return { ...snapshot.data(), id };
          });
          removed.set(id, saved);
        } else {
          await deleteDoc(ref);
          setLists(current => current.filter(item => item.id !== id));
        }
      } catch {
        failed.push(id);
      }
    }
    if (auth.currentUser?.uid !== uid) return ids;
    if (removed.size) {
      updateFolders(uid, current => current.filter(item => !removed.has(item.id)));
      offerUndo(uid, removed.size === 1 ? 'List deleted.' : removed.size + ' lists deleted.', async () => {
        await runTransaction(db, async tx => {
          const refs = [...removed.keys()].map(id => doc(db, 'users', uid, 'lists', id));
          const snapshots = await Promise.all(refs.map(ref => tx.get(ref)));
          if (snapshots.some(snapshot => snapshot.exists())) throw new Error('List already exists');
          for (const ref of refs) tx.set(ref, removed.get(ref.id)!);
        });
        updateFolders(uid, current => inSavedOrder([...current.filter(item => !removed.has(item.id)), ...removed.values()], lists.map(item => item.id), item => item.id));
      }, unpublished ? { description: 'Undo restores lists privately. Old public links stay inactive.' } : undefined);
    }
    if (failed.length) toastError(ids.length === 1 ? 'The list could not be deleted.' : 'Some lists could not be deleted.');
    const deleted = (id: string) => inMacApp ? removed.has(id) : ids.includes(id) && !failed.includes(id);
    if (expandedList && deleted(expandedList)) {
      if (inMacApp) closeExpandedList();
      else setExpandedList(null);
    }
    if (!inMacApp && linkedListId && deleted(linkedListId)) void navigate('/lists', { replace: true, state: null });
    return failed;
  };

  const applySelection = async (ids: string[], color?: string) => {
    if (!color) return deleteLists(ids);
    try {
      await editFolders(ids, { color });
      return [];
    } catch {
      if (auth.currentUser?.uid === user?.uid) toastError('Could not change the colour. Try again.');
      return ids;
    }
  };

  // Firestore retries transient failures itself and rejects only a write that
  // cannot succeed (list deleted elsewhere, rule refusal), so "Try again" would
  // fail the same way.
  const reportRemovalFailed = (removeError: unknown) => {
    console.error('Error removing paper from list:', removeError);
    toastError('The paper could not be removed', { description: 'Reload the page to see this list as it is saved.' });
  };
  // Favorites, Read later and Reading history move a row only once the server
  // accepts, so after a refusal the list on screen is already the saved one.
  const reportMarkRemovalFailed = (removeError: unknown) => {
    console.error('Error removing paper from list:', removeError);
    toastError('The paper could not be removed');
  };

  const handleRemoveFromCustomList = (listId: string, paperId: string, onRemoved: () => void) => removePaperFromList(listId, paperId, {
    write: () => updateDoc(doc(db, 'users', user!.uid, 'lists', listId), {
      paperIds: arrayRemove(paperId),
      // The mark the background sync looks for (P25). Every edit leaves
      // it; nothing else here decides when the public copy is rebuilt.
      updatedAt: serverTimestamp(),
    }),
    apply: update => { setLists(update); onRemoved(); },
    onFailed: reportRemovalFailed,
  });

  const switchRowSheetStep = (step: 'menu' | 'remove' | 'edit') => {
    rowSheetFrom.current = rowSheetStepRef.current?.closest<HTMLElement>('[data-slot="drawer-content"]')?.offsetHeight ?? null;
    setRowSheetStep(step);
  };

  useLayoutEffect(() => {
    const from = rowSheetFrom.current;
    rowSheetFrom.current = null;
    if (from == null) return;
    if (rowSheetStep === 'remove') rowSheetCancelRef.current?.focus();
    else rowSheetStepRef.current?.querySelector<HTMLElement>('input, textarea, button')?.focus();
    const sheet = rowSheetStepRef.current?.closest<HTMLElement>('[data-slot="drawer-content"]');
    if (!sheet || prefersReducedMotion) return;
    animateSize(sheet, 'height', from, 240, EASE_DRAWER, { overflow: 'hidden' });
  }, [rowSheetStep, prefersReducedMotion]);

  const rowKey = (listId: string, paperId: string) => rowRemovalKey(user?.uid ?? '', listId, paperId);
  const rowSheetRemovalPending = rowSheet !== null && pendingRemovals.has(rowKey(rowSheet.listId, rowSheet.paperId));

  const changePaperList = ({ listId, listName, paperId, paper }: RowTarget, destination?: OwnList) => {
    const uid = user!.uid;
    removeRowOnce(pendingRemovals, setPendingRemovals, rowKey(listId, paperId), async () => {
      const startedAt = actionStart();
      const current = () => auth.currentUser?.uid === uid && sameAccount(startedAt);
      if (!current()) return;
      const row = { ...paper, id: paperId } as Paper;
      const { save: { identity, queue }, listPaperIds } = paperSaveTarget(uid, row, { interactionIdFor, libraryCopyFor, desktopNotes, saveStateFor }, startedAt);
      const name = destination ? destination.name || 'another list' : listName || 'this list';
      const notice = pendingSaveNotice(identity, startedAt, destination ? `Moving to ${name}…` : `Removing from ${name}…`);
      try {
        await paperSaves.after(queue, async latest => {
          if (!current()) return;
          const undo = await moveListPaper(uid, row, listId, destination?.id, listPaperIds());
          if (!current()) return;
          const message = destination ? `Moved to ${name}` : `Removed from ${name}`;
          offerUndo(uid, message, undo, { move: { queue, notice, latest: latest() } });
        });
      } catch {
        if (current()) notice.fail(destination ? 'Could not move the paper.' : 'Could not remove the paper.');
      }
    });
  };

  const removePaper = ({ listId, listName, paperId, paper }: RowTarget) => {
    if (inMacApp && !PRIVATE_LIST_IDS.has(listId)) return changePaperList({ listId, listName, paperId, paper });
    const onRemoved = () => { if (user) toastForAccount(user.uid, 'Removed from ' + (listName || 'this list')); };
    removeRowOnce(pendingRemovals, setPendingRemovals, rowKey(listId, paperId), () => (
      removePaperFromMarkList(listId, paperId, paper as Paper, {
        unmarkAsRead, toggleLike: (row, options) => toggleLike(row, undefined, options), toggleReadLater, onRemoved, onFailed: reportMarkRemovalFailed,
      }) ?? handleRemoveFromCustomList(listId, paperId, onRemoved)
    ));
  };

  const focusAfterMenu = (id: string) => {
    const focused = document.activeElement;
    if (focused && focused !== document.body && !focused.closest('[role=menu]')) return false;
    return rowElement(papersRef.current, id)?.querySelector<HTMLElement>('.list-row-title-btn') ?? false;
  };
  // Where focus goes from a row that has left the open list: the control of
  // the row that took its place, or the list heading when no row is left to
  // take it.
  const removedRowFocus = (paperId: string) => rowControl(papersRef.current, rowTakers.current.get(paperId)) ?? listHeadingRef.current;
  // Records the row an overlay opens from (`overlayRow`).
  const openFromRow = (target: RowTarget) => {
    const element = rowElement(papersRef.current, target.paperId);
    const active = document.activeElement;
    const opener = inMacApp && active instanceof HTMLElement && element?.contains(active) ? active : undefined;
    overlayRow.current = { ...target, shown: shownRows.current, element, opener };
    return target;
  };

  // A row leaves once its removal is accepted, here or from another device.
  // Focus still on the row would fall to the page when it goes. The remove
  // dialog, the row sheet, the desktop Edit window and the card opened from a
  // row hand focus over as they close (`focusAfterRowOverlay`).
  const recordFor = useCallback((id: string) => listNotes ? listNotes.get(id) : personalLibrary[id], [listNotes, personalLibrary]);
  const filtered = useMemo(() => inMacApp && expandedList
    ? filterPapers(activeIds ?? [], getPaper, recordFor, filter) : null,
  [activeIds, expandedList, filter, getPaper, inMacApp, recordFor]);
  const openPaperIds = filtered?.visible ?? activeIds;
  const returnRow = useMemo(() => visit && openPaperIds && expandedList === targetOpenId
    ? rowAfterOverlay(visit.paperId, visit.ids, openPaperIds, id => Boolean(getPaper(id))) : null,
  [expandedList, getPaper, openPaperIds, targetOpenId, visit]);
  // A return from another route, such as an author's page, has only a scroll
  // offset. Make the whole list available to the route's scroll restoration.
  const returning = entry.returning && location.key === entry.key;
  const through = !inMacApp || (present && returning && !returnRow) ? Infinity
    : returnRow && openPaperIds ? openPaperIds.indexOf(returnRow) : 0;
  const restored = useRef<string | null>(null);
  useEffect(() => {
    if (!present) restored.current = null;
    if (!returnRow || restored.current === location.key || !getPaper(returnRow)) return undefined;
    // RouteAnnouncer focuses the page first. Leave any later interaction alone.
    const frame = requestAnimationFrame(() => {
      const button = rowElement(papersRef.current, returnRow)?.querySelector<HTMLElement>('.list-row-title-btn');
      if (!button) return;
      restored.current = location.key;
      const focused = document.activeElement;
      if (focused !== document.body && focused?.id !== 'main-content' && focused !== listHeadingRef.current) return;
      button.focus({ preventScroll: true });
      const top = visit?.paperId === returnRow ? visit.titleTop : undefined;
      if (top !== undefined && top >= Number.parseFloat(getComputedStyle(button).scrollMarginTop)) {
        const rect = button.getBoundingClientRect();
        if (top + rect.height <= window.innerHeight) {
          window.scrollBy({ top: rect.top - top, behavior: 'instant' });
          return;
        }
      }
      button.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    });
    return () => cancelAnimationFrame(frame);
  }, [getPaper, location.key, present, returnRow, visit]);
  useLayoutEffect(() => {
    const before = shownRows.current;
    const paperIds = openPaperIds ?? [];
    shownRows.current = { listId: expandedList, paperIds };
    if (before.listId !== expandedList) {
      const sidebarChange = PRIVATE_LIST_IDS.has(before.listId ?? '') || PRIVATE_LIST_IDS.has(expandedList ?? '');
      if (inMacApp && sidebarChange && !visit && !document.activeElement?.closest('.ml-index')) {
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
      rowTakers.current = new Map();
      return;
    }
    const takers = rowsTakingFocus(rowTakers.current, before.paperIds, paperIds, (paperId) => Boolean(getPaper(paperId)));
    if (takers === rowTakers.current) return;
    rowTakers.current = takers;
    const left = (paperId: string) => takers.has(paperId) && !paperIds.includes(paperId);
    const focused = document.activeElement;
    const holder = papersRef.current?.contains(focused) ? focused?.closest<HTMLElement>('[data-paper-id]')?.dataset.paperId : undefined;
    if (holder !== undefined && left(holder)) removedRowFocus(holder)?.focus();
    // A sheet left on the menu or the remove step would act on a paper that is
    // gone: Remove would like it again in Favorites. The edit step stays open:
    // closing it would discard a note being written, and it hands focus over
    // on close.
    if (rowSheetOpen && rowSheetStep !== 'edit' && rowSheet?.listId === expandedList && left(rowSheet.paperId)) setRowSheetOpen(false);
  }, [expandedList, openPaperIds, getPaper, inMacApp, rowSheet, rowSheetOpen, rowSheetStep, visit]);

  // An overlay opened from a row gives focus back to the row's own control
  // while the row keeps its place or, once it has left it, to the control of
  // the row now at that place (`rowAfterOverlay`). The removal can be accepted
  // while the overlay is still closing. Refs only: the Edit window keeps the
  // callback it was given when it opened. `overlay` is the closing window:
  // focus the reader has moved out of it, into Search opened during the close
  // for one, stays where it is (`focusMovedOut`).
  const focusAfterRowOverlay = (overlay: HTMLElement | null) => {
    if (focusMovedOut(document.activeElement, document.body, overlay)) return false;
    const row = overlayRow.current;
    const shown = shownRows.current;
    if (!row || row.shown.listId !== shown.listId) return true;
    const hasControl = (paperId: string) => Boolean(rowControl(papersRef.current, paperId));
    const target = rowAfterOverlay(row.paperId, row.shown.paperIds, shown.paperIds, hasControl);
    // The opener is still there, unless the row left and came back as a new element.
    if (target === row.paperId && row.element?.isConnected !== false) {
      if (row.opener?.isConnected && !row.opener.closest('[inert], :disabled')) return row.opener;
      if (inMacApp) return row.element?.querySelector<HTMLElement>('.list-row-title-btn') ?? true;
      return true;
    }
    return rowControl(papersRef.current, target) ?? listHeadingRef.current ?? true;
  };

  // The open card's toggles take a mark off at once, as they do in the feed.
  // A refused write puts it back, so a paper opened from Favorites or Reading
  // history returns to its row, and the toast says why. The card can be open
  // from any list, so the message names the mark, not a removal.
  const toggleLikeInCard = (paper: Paper) => {
    if (!likedPaperIds.has(interactionIdFor(paper)!)) return toggleLike(paper);
    return toggleLike(paper, undefined, { throwOnError: true }).catch(() => {
      toastError('The like could not be removed');
    });
  };
  const unmarkReadInCard = (paperOrId: Paper | string) => (
    unmarkAsRead(paperOrId, { throwOnError: true }).catch(() => {
      toastError('The read mark could not be removed');
    })
  );

  const setListShareId = (listId: string, publicShareId: string | null | undefined) => {
    setPublicSnapshots((current) => {
      if (!(listId in current)) return current;
      const next = { ...current };
      delete next[listId];
      return next;
    });
    setLists(current => current.map(list => {
      if (list.id !== listId) return list;
      // `publicSyncedAt` too: publishing wrote the public document in the same
      // commit, so without it the freshness check would read a fresh
      // `updatedAt` against nothing and queue a sync of what was just written.
      if (publicShareId) return { ...list, publicShareId, publicSyncedAt: new Date() };
      // Falls through to the private branch below; either way what we knew
      // about the public copy no longer describes anything.
      const privateList = { ...list };
      delete privateList.publicShareId;
      return privateList;
    }));
  };

  const handlePublishList = (list: OwnList, papers: PublicPaperInput[]) => sharing.run({
    title: list.name,
    publish: async () => {
      const result = await publishPublicList({
        listId: list.id,
        title: list.name,
        description: list.description,
        language: 'en',
        papers,
      });
      if (result.shareId && auth.currentUser?.uid === user?.uid) setListShareId(list.id, result.shareId);
      return result.shareId;
    },
  });

  const handleShareList = (list: OwnList) => sharing.run({ title: list.name, shareId: list.publicShareId });

  const handleUnpublishList = (list: OwnList) => {
    const confirmed = globalThis.confirm?.(
      'Stop sharing this list? Its public link will no longer work.',
    );
    if (confirmed === false) return;

    void sharing.run({
      unpublish: async () => {
        await unpublishPublicList(list.publicShareId!, list.id);
        if (!user || auth.currentUser?.uid !== user.uid) return;
        // A queued sync would try to update a link that no longer exists.
        cancelPublicListSync(publicListSyncKey(user.uid, list.id));
        setListShareId(list.id, null);
      },
    });
  };

  /**
   * The only thing that starts a sync, and the reason the Update button could
   * go away without leaving a hole.
   *
   * Every edit does one thing: stamp `updatedAt`. This asks the list itself
   * whether the last edit is newer than the last sync the Worker committed,
   * and rebuilds the public copy when it is. That indirection is what makes
   * recovery free — a sync lost to a closed tab, a dead connection or a spent
   * daily quota leaves the list dirty in Firestore, and simply opening it
   * later reconciles it, which is exactly the job the button used to do by
   * hand.
   *
   * It waits for the papers and refuses to run on a metadata failure. The
   * Worker's merge preserves an already-published paper for every id the
   * payload does not hydrate — but only an already-published one, so syncing a
   * half-loaded list would quietly drop whatever was added while the load was
   * broken.
   */
  /**
   * What the public copy actually holds, read once when a published list is
   * opened. Best-effort: a failed read leaves the check to the dirty stamp.
   */
  useEffect(() => {
    if (!expandedList) return undefined;
    const list = lists.find((entry) => entry.id === expandedList);
    if (!list?.publicShareId || expandedList in publicSnapshots) return undefined;

    let active = true;
    readPublicList(list.publicShareId)
      .then((document) => {
        if (!active) return;
        setPublicSnapshots((current) => ({
          ...current,
          [list.id]: { paperCount: Number.isInteger(document?.paperCount) ? document!.paperCount : null },
        }));
      })
      .catch((readError) => {
        // Not knowing is not the same as knowing it is wrong: leave the entry
        // absent so the check falls back to the dirty stamp alone.
        console.warn('The public copy of this list could not be checked:', readError);
      });
    return () => { active = false; };
  }, [expandedList, lists, publicSnapshots]);

  /**
   * The two things that start a sync.
   *
   * **The edit stamp.** Every edit sets `updatedAt` and stops there; this
   * compares it with the `publicSyncedAt` the Worker wrote and rebuilds the
   * public copy when the edit is newer. That is what makes recovery free: a
   * sync lost to a closed tab, a dead connection or a spent daily quota is
   * replayed the next time the list is opened, with no click.
   *
   * **The count.** The stamp alone is not enough, and that gap cost a real
   * shared list two papers: a sync that published the WRONG thing still marks
   * itself done, so the list looks clean for ever. When the public copy holds
   * fewer papers than this screen could publish, it is rebuilt. Holding more
   * is fine — those are papers published earlier that this device cannot
   * hydrate right now, and the merge keeps them.
   *
   * It waits for the papers and refuses to run on a metadata failure: syncing
   * a half-loaded list would republish it short.
   */
  const queuedSyncs = useRef(new Map<string, string>());
  useEffect(() => {
    // A restored view can paint before openList establishes pending reads.
    if (!user || !expandedList || fieldAttempts === null) return;
    // Never from a seed. A list read back from this device's storage carries
    // the name it had when the tab last closed, and republishing THAT would
    // push a stale title onto the page strangers read — the seed is for
    // painting, not for deciding what the world sees. The read that confirms
    // the lists sets this, and setting `lists` re-runs the effect.
    if (!listsHeardFromServer.current) return;
    const list = lists.find((entry) => entry.id === expandedList);
    if (!list?.publicShareId) return;
    // The pending set, not the loading flag. The flag went false when the
    // four-second deadline elapsed, not when the papers landed, so this guard
    // released while reads were still in flight — and a sync that fires then
    // republishes the list short, which is the thing the guard exists to stop.
    if (pendingPaperIds.size > 0 || metadataError) return;

    // `listPaperId` ALONGSIDE the paper's own id, never over it: the public
    // copy is joined on the stored id (R8), but the paper's identity lives in
    // its own id — the legacy adapter folds the arXiv id in there and emits no
    // `arxivId`, so overwriting it strips the identity on the way out. A paper
    // whose metadata never arrived has no title to publish.
    const papers = (list.paperIds || [])
      .map((paperId) => {
        const paper = getPaper(paperId);
        return paper?.title && paper.title !== paperId
          ? { ...paper, listPaperId: paperId }
          : null;
      })
      .filter(Boolean);

    const publishedCount = publicSnapshots[list.id]?.paperCount;
    const behind = Number.isInteger(publishedCount) && publishedCount! < papers.length;
    if (!listNeedsPublicSync(list) && !behind) return;

    // One request per state of the list, however many renders it causes.
    const signature = `${toEpochMillis(list.updatedAt)}:${publishedCount ?? '?'}:${papers.length}`;
    if (queuedSyncs.current.get(list.id) === signature) return;
    queuedSyncs.current.set(list.id, signature);

    queuePublicListSync({
      key: publicListSyncKey(user.uid, list.id),
      shareId: list.publicShareId,
      listId: list.id,
      title: list.name,
      description: list.description,
      language: 'en',
      // Advisory only — the Worker reads the membership from the private list.
      paperIds: list.paperIds || [],
      papers: papers as PublicPaperInput[],
    });
  }, [
    expandedList, fieldAttempts, getPaper, language, lists, metadataError, pendingPaperIds,
    publicSnapshots, user,
  ]);

  const papersCount = (count: number) => `${count} ${count === 1 ? 'paper' : 'papers'}`;

  // Rows do not move inside a route that is already arriving.
  // Layout animation also stops when the route leaves. The page underneath becomes
  // fixed and the window scrolls to the top for the page arriving, so framer
  // measures every row as having moved by the old scroll. Measured on a phone
  // with the list scrolled 600px: the tapped row jumped 600px down and slid
  // back over 200ms while the paper page covered it.
  const rowMotion = {
    ...(inMacApp && { initial: false as const }),
    layout: present && !isPageArriving() && !(inMacApp && prefersReducedMotion),
    layoutDependency: inMacApp ? activeIds : undefined,
    exit: { opacity: 0, transform: inMacApp ? 'none' : 'translateX(18px)' },
    transition: { duration: inMacApp ? prefersReducedMotion ? 0 : 0.14 : 0.2, ease: EASE_OUT },
  };
  const cardMotion = {
    layout: present,
    exit: { opacity: 0, transform: 'scale(0.97)' },
    transition: { duration: 0.2, ease: EASE_OUT },
  };


  // Derived, never stored: the placeholders must vanish the instant real cards
  // exist, and a stale `true` left over from a failed load is harmless — by
  // then the wait is already known to be long.
  const showListPlaceholders = placeholdersDue && loading && lists.length === 0;

  // The index waits for the owner's lists and for the paper on each folder's
  // front sheet, so the header, the folders and their sheets arrive together.
  // Never past the threshold under which a wait reads as instantaneous, and
  // never again once they are shown.
  // Mac folders have a cover of their own and can show the title as soon as it arrives.
  const previewsReady = inMacApp || personalLibraryReady && !(loading && lists.length === 0) && displayLists.every((list) => {
    const front = list.paperIds?.[0];
    return !front || Boolean(getPaper(front)?.title);
  });
  const [foldersReleased, setFoldersReleased] = useState(previewsReady);
  // Ready at mount, the index rides the page's own arrival; held, it makes one
  // arrival of its own when it is let go, header and folders as one block.
  const [startedHeld] = useState(!previewsReady);
  // Asked as the block is let go: a page still entering owns the movement,
  // and the block only fades in on it.
  const [indexResumed, setIndexResumed] = useState(false);
  if (previewsReady && !foldersReleased) {
    setFoldersReleased(true);
    setIndexResumed(isPageArriving());
  }
  useEffect(() => {
    if (foldersReleased) return undefined;
    const timer = setTimeout(() => {
      setFoldersReleased(true);
      setIndexResumed(isPageArriving());
    }, LIST_PLACEHOLDER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [foldersReleased, isPageArriving]);
  // Each folder's papers rise out of it once the page has landed: the page
  // owns the travel, the sheets only finish it.
  const afterPageArrival = useAfterPageArrival();
  const [sheetsRise, setSheetsRise] = useState(false);
  useEffect(() => {
    if (inMacApp) return undefined;
    let active = true;
    void Promise.resolve(afterPageArrival()).then(() => {
      if (active) setSheetsRise(true);
    });
    return () => {
      active = false;
    };
  }, [afterPageArrival, inMacApp]);

  // A restore target absent from the initial cache still needs its first read,
  // and a list the address names may need a read of its own after that.
  const pendingOpen = Boolean(
    targetOpenId
    && !expandedList
    && (loading || linkedView === 'waiting' || displayLists.some((entry) => entry.id === targetOpenId)),
  );
  // What the agent's tool answered for the list it wrote, when the reader opened it from the chat.
  const openedList = readOpenedWrite(location.state, 'list', linkedListId);
  // The address names a list the account does not have, or one that could not be asked for.
  const linkedListAbsent = !expandedList && !pendingOpen && (linkedView === 'missing' || linkedView === 'unavailable');

  const deleteListTitle = deletingList ? `Delete "${deletingList.name}"?` : 'Delete this list?';
  const deleteListDescription = [
    'Your papers, notes and tags stay saved.',
    deletingList?.publicShareId && 'The public link will stop working.',
    inMacApp ? 'Undo restores the list privately.' : 'This cannot be undone.',
  ].filter(Boolean).join(' ');
  const confirmDeleteList = () => {
    void deleteLists([deletingList!.id]);
    setDeleteOpen(false);
  };

  const ListPage = inMacApp ? 'main' : 'div';
  return (
    <ListPage className={inMacApp ? "lists-page ml-page" : "lists-page"} data-papers={inMacApp && expandedList ? true : undefined}
      data-library-section={sidebarList || fromChat || undefined}
      onDoubleClick={inMacApp ? (event: MouseEvent) => event.stopPropagation() : undefined}
      onClickCapture={inMacApp ? (event: MouseEvent) => {
        if (event.detail > 1 && event.target instanceof Element && event.target.closest('.ml-shelf, .lists-expanded-papers')) {
          event.stopPropagation();
        }
      } : undefined}>
      {/* Only on the index. This line reports the LIST COLLECTION refresh, and
          showing it over an open list put a second spinner on screen next to
          the one that was actually about the papers being looked at. */}
      {/* `lists.length === 0` as well: a revalidation running behind a grid the
          owner is already reading is not a loading state, and announcing it
          puts a spinner over a finished screen. Same rule as the save modal. */}
      {loading && !expandedList && lists.length === 0 && (
        <div className="lists-inline-status is-loading" aria-live="polite">
          <div className="lists-loading-spinner" />
          <span>{'Updating personal lists...'}</span>
        </div>
      )}
      {error && !readingLater && (
        // 'stalled' is not an alarm: the read behind it is still running and
        // can still refresh the cards on its own, so it keeps `aria-busy` and
        // stays out of `role="alert"`. Only a real refusal is an error.
        <div
          className={`lists-inline-status${error === 'LISTS_LOAD_STALLED' ? '' : ' is-error'}`}
          role={error === 'LISTS_LOAD_STALLED' ? 'status' : 'alert'}
          aria-busy={error === 'LISTS_LOAD_STALLED'}
        >
          <span>{getUiErrorMessage(error, 'LISTS_LOAD_FAILED')}</span>
          <button className="lists-retry-btn" onClick={() => setReloadToken(token => token + 1)}>
            {'Try again'}
          </button>
        </div>
      )}

      <ListViews onExitComplete={() => { window.scrollTo({ top: 0, behavior: 'instant' }); setFoldersArrived(true); }}>
      {expandedList ? (
        <motion.div key={inMacApp ? expandedList : "list"} className="lists-expanded" {...listViewMotion(true)}>
          {(() => {
            const list = displayLists.find((l) => l.id === expandedList);
            const backButton = (
              <Button
                variant="ghost"
                size="icon"
                className="lists-back-btn"
                onClick={listBack.onClick}
                aria-label={listBack.label}
                title={listBack.title}
              >
                <ArrowLeft size={18} />
              </Button>
            );
            if (!list) return inMacApp ? <LibraryToolbar>{macBackButton}</LibraryToolbar> : <div className="lists-expanded-bar">{backButton}</div>;
            const exportPapers = () => (list.paperIds || []).map(getPaper).filter(paper => paper !== undefined);
            // `listPaperId` from the first publish onwards: it becomes
            // `sourceId` on the public paper, and it is what lets every later
            // sync recognise this paper as one it already published.
            const isCustomList = !PRIVATE_LIST_IDS.has(list.id);
            // The desktop header follows the matching sidebar shortcut.
            const historyIcon = inMacApp && list.id === '__read__';
            const readLaterIcon = inMacApp && list.id === '__read_later__';
            const listAccent = historyIcon ? 'var(--accent-teal)' : readLaterIcon ? 'var(--accent-save)' : resolveListColor(list);
            const listTotal = list.paperIds?.length ?? 0;
            const unknownMembership = inMacApp && !isCustomList && (readingLater || !listTotal) && !membershipReady;
            const canExport = (isCustomList || (!waitingForLibrary && !unknownMembership))
              && list.paperIds?.some(id => getPaper(id) !== undefined);
            const loadingPapers = pendingPaperIds.size > 0 || (!isCustomList && waitingForLibrary);
            const publicPapers = !isCustomList ? [] : (list.paperIds || [])
              .map(paperId => ({ paperId, paper: getPaper(paperId) }))
              .filter(({ paperId, paper }) => paper?.title && paper.title !== paperId)
              .map(({ paperId, paper }) => ({ ...paper, listPaperId: paperId }));
            const shareBusy = sharing.busy;
            const syncKey = user && isCustomList ? publicListSyncKey(user.uid, list.id) : null;
            const syncState = syncKey ? syncStates[syncKey] : null;
            const badgeState = publicBadgeState(syncState?.status);
            // How many papers of this list the public link does NOT carry.
            // The Worker's own count when we have it, the hydration gap when
            // we do not — never a guess dressed as a fact.
            const publishedCount = publicSnapshots[list.id]?.paperCount;
            const missingFromPublic = list.publicShareId
              ? Math.max(0, listTotal - (Number.isInteger(publishedCount)
                ? publishedCount!
                : publicPapers.length))
              : 0;
            const exportActions: ListMenuAction[] = canExport ? [
              { id: 'bibtex', label: 'BibTeX (.bib)', hint: 'For LaTeX and BibTeX managers' },
              { id: 'ris', label: 'RIS (.ris)', hint: 'For Zotero, EndNote and Mendeley' },
            ].map(({ id, label, hint }) => ({ id, label, hint, Icon: DownloadSimple,
              onSelect: () => downloadCitationFile(exportPapers(), id, `papertok-${list.name}`) })) : [];
            const listActions: ListMenuAction[] = isCustomList ? [
              list.publicShareId
                ? { id: 'share', label: 'Share', hint: 'Send or copy the public link', Icon: ShareNetwork, disabled: shareBusy, onSelect: () => { void handleShareList(list); } }
                : { id: 'publish', label: 'Publish & share', hint: 'Anyone with the link can read it', Icon: GlobeHemisphereWest, disabled: shareBusy || pendingPaperIds.size > 0, onSelect: () => { void handlePublishList(list, publicPapers); } },
              ...(list.publicShareId && !shareBusy
                ? [{ id: 'unpublish', label: 'Stop sharing', hint: 'The public link stops working', Icon: LinkBreak, onSelect: () => handleUnpublishList(list) }]
                : []),
              ...folderActions(list),
            ] : [];
            const actions = fromChat && isCustomList ? (
              <ListMenu title="List actions"
                trigger={<Button variant="ghost" size="icon" aria-label="List actions"><DotsThree size={18} weight="bold" aria-hidden /></Button>}
                actions={[...exportActions, ...listActions]} />
            ) : (canExport || isCustomList) && (
                    <div className="lists-export-actions">
                      {inMacApp && isCustomList && <Button variant="ghost" size="sm" onClick={() => setEditing(list)}><PencilSimple /><span className="ml-action-label">Edit list</span></Button>}
                      {canExport && (
                        <ListMenu
                          title={'Export citations'}
                          trigger={(
                            <Button variant={inMacApp ? 'ghost' : 'outline'}>
                              <DownloadSimple size={15} aria-hidden="true" />
                              {inMacApp ? <span className="ml-action-label">Export citations</span> : 'Export'}
                              <CaretDown size={13} aria-hidden="true" />
                            </Button>
                          )}
                          actions={exportActions}
                        />
                      )}
                      {isCustomList && (() => {
                        const trigger = (
                          <Button variant={inMacApp ? 'ghost' : 'outline'} size="icon" aria-label={'List actions'}>
                            <DotsThree size={18} weight="bold" aria-hidden="true" />
                          </Button>
                        );
                        if (inMacApp) {
                          const share = listActions[0];
                          return <>
                            <Button variant="ghost" size="sm" title={share.hint} aria-description={share.hint}
                              disabled={share.disabled} focusableWhenDisabled={shareBusy} aria-busy={shareBusy} onClick={share.onSelect}>
                              <ShareNetwork /><span className={share.id === 'publish' ? undefined : 'ml-action-label'}>{share.label}</span>
                            </Button>
                            <ListMenu title="List actions" trigger={trigger} actions={listActions.filter(action => action !== share && action.id !== 'edit')} />
                          </>;
                        }
                        return <ListMenu title={'List actions'} trigger={trigger} actions={listActions} />;
                      })()}
                    </div>
                  );
            const badgeLabel = {
              public: 'Public',
              syncing: 'Updating…',
              synced: 'Up to date',
              stale: 'Out of date',
            }[badgeState];
            const listMeta = (isCustomList || inMacApp) && (
              <p className="lists-expanded-meta">
                {inMacApp && !unknownMembership && <FolderInfo list={list} showCount={false} />}
                {list.publicShareId ? (
                  <span
                    className={`lists-badge lists-badge--public is-${badgeState}`}
                    aria-live="polite"
                  >
                    {badgeState === 'syncing'
                      ? <span className="lists-badge-spinner" aria-hidden="true" />
                      : badgeState === 'synced'
                        ? <Check size={11} aria-hidden="true" />
                        : badgeState === 'stale'
                          ? <Warning size={11} aria-hidden="true" />
                          : <GlobeHemisphereWest size={11} aria-hidden="true" />}
                    {' '}{badgeLabel}
                  </span>
                ) : (
                  <span className="lists-badge">
                    <Lock size={11} aria-hidden="true" /> {'Private'}
                  </span>
                )}
              </p>
            );
            return (
              <>
                {inMacApp ? isCustomList && !fromChat && <LibraryToolbar>
                  {macBackButton}
                  {actions}
                </LibraryToolbar> : <div className="lists-expanded-bar">{backButton}</div>}
                <header
                  className={`lists-expanded-header${listAccent ? '' : ' lists-expanded-header--uncoloured'}`}
                  style={listAccent ? { '--list-accent': listAccent } : undefined}
                >
                  <div className="lists-expanded-titleblock" {...menu('List actions', (_, afterClose) => (
                    <>
                      {list.name && <ContextMenuCopy value={list.name}>Copy list name</ContextMenuCopy>}
                      <FolderMenuItems actions={exportActions} defer={afterClose} />
                      {isCustomList && <>
                        <hr role="separator" />
                        <FolderMenuItems actions={listActions} defer={afterClose} />
                      </>}
                    </>
                  ))}>
                    {inMacApp && isCustomList ? <FolderArt list={list} mini /> : <span className="lists-expanded-icon" aria-hidden="true">
                      {(() => {
                        const Icon = historyIcon ? ClockCounterClockwise : readLaterIcon ? BookmarkSimple : getIcon(list.emoji!);
                        return <Icon size={22} />;
                      })()}
                    </span>}
                    <div className="lists-expanded-copy">
                      <h1 ref={focusHeading} tabIndex={inMacApp ? 0 : -1} aria-keyshortcuts={inMacApp ? 'Shift+F10' : undefined}
                        className="lists-expanded-title">{inMacApp ? list.name || 'Untitled list' : list.name} {!inMacApp && <span className="lists-expanded-count">({list.paperIds?.length ?? 0})</span>}</h1>
                      {inMacApp && listMeta}
                    </div>
                  </div>
                  {(!inMacApp || !isCustomList || fromChat) && actions}
                  {inMacApp && !isCustomList && !canExport && loadingPapers && <span className="ml-export-waiting" aria-hidden />}
                </header>
                {!inMacApp && listMeta}
                {/* A sync only surfaces once it has already retried itself.
                    Nothing was lost when it does: the edit is in Firestore and
                    the list stays marked dirty, so opening it later would fix
                    this on its own — the button is here to save the wait. */}
                {list.publicShareId && syncState?.status === 'error' && (
                  <div className="lists-share-status is-error" role="alert">
                    <span>{getUiErrorMessage(syncState.code, 'PUBLIC_LIST_SYNC_FAILED')}</span>
                    <button className="lists-retry-btn" onClick={() => retryPublicListSync(syncKey)}>
                      {'Try again'}
                    </button>
                  </div>
                )}
                {/* The number the owner had to open a second account to
                    discover. A public copy shorter than the list is a fact
                    worth saying out loud, not a discrepancy to be found. */}
                {isCustomList && (list.publicShareId
                  ? missingFromPublic > 0 && (
                    <p className="lists-share-limit-note">
                      {`${missingFromPublic} of ${listTotal} papers are not in the public link yet.`}
                      {listTotal > PUBLIC_LIST_LIMITS.papers && (` Public links include up to ${PUBLIC_LIST_LIMITS.papers} papers.`)}
                    </p>
                  )
                  : (!inMacApp || !loadingPapers) && publicPapers.length < listTotal && (
                    <p className="lists-share-limit-note">
                      {`Publishing would include ${publicPapers.length} of ${listTotal} papers: the rest have no details saved yet.`}
                    </p>
                  ))}
                {/* No spinner here. The skeleton rows below ARE the loading
                    state — they say the same thing in the shape of the content
                    that is coming, and they do not move the layout when it
                    lands. The announcement they used to borrow from this line
                    now lives on the papers container itself. */}
                {readingLater && readLaterStatus === 'failed' && (
                  <div className="lists-metadata-status is-error" role="alert">
                    <span>Read later could not be updated.</span>
                    <Button variant="outline" size="sm" onClick={() => {
                      listHeadingRef.current?.focus({ preventScroll: true });
                      void ensureReadLater();
                    }}>Try again</Button>
                  </div>
                )}
                {metadataError && (
                  <div className="lists-metadata-status is-error" role="alert">
                    <span>{getUiErrorMessage(metadataError, 'LIST_METADATA_LOAD_FAILED')}</span>
                    <button className="lists-retry-btn" onClick={() => { void openList(list, true); }}>
                      {'Try again'}
                    </button>
                  </div>
                )}
                {filtered && <PaperTools filter={filter} change={setFilter} count={unknownMembership ? null : listTotal}
                  tags={filtered.tags} notes={filtered.notes} matches={filtered.visible.length}
                  loading={loadingPapers} />}
                <div
                  ref={papersRef}
                  onPointerDown={inMacApp ? event => dragPaper.onPointerDown(event, showAllRows.current) : undefined}
                  onClickCapture={inMacApp ? dragPaper.onClickCapture : undefined}
                  className="lists-expanded-papers"
                  aria-busy={loadingPapers ? 'true' : undefined}
                  aria-label={loadingPapers
                    ? ('Loading papers in this list...')
                    : undefined}
                >
                  <PaperRows ids={openPaperIds ?? []} through={through} initialBatch={initialRowBatch} showAll={showAllRows}>
                  {paperId => {
                    const awaitingDate = waitingForLibrary && list.id === '__read__' && !personalLibrary[paperId]?.readAt;
                    const paper = awaitingDate ? undefined : getPaper(paperId);
                    const pending = awaitingDate || pendingPaperIds.has(paperId) || !fieldAttempts;
                    const record = recordFor(paperId);
                    if (!paper) return (
                      // While metadata is in flight the row is a shimmer with
                      // the finished row's silhouette; the status line above
                      // carries the accessible announcement.
                      <motion.div
                        {...rowMotion}
                        key={paperId}
                        data-reorder-id={canMovePaper ? paperId : undefined}
                        data-placeholder=""
                        className="list-row lists-paper-item--skeleton"
                        aria-hidden={pending ? 'true' : undefined}
                      >
                        {/* This paper's own id, not the list's loading flag.
                            The flag went false at the deadline while the read
                            behind it was still running, so every row still in
                            flight fell through to its raw id. */}
                        {pending ? (
                          <div className="lists-paper-skeleton">
                            <PaperRowSkeletonBars compact={inMacApp} />
                          </div>
                        ) : (
                          <p className="list-row-title lists-paper-placeholder">
                            {'The title could not be loaded'}
                          </p>
                        )}
                      </motion.div>
                    );
                    const removalPending = pendingRemovals.has(rowKey(list.id, paperId));
                    const row = { listId: list.id, listName: list.name, paperId, paper };
                    const showPaper = () => {
                      openFromRow(row);
                      openPaperCard(paper, paperId);
                    };
                    const editPaper = (organize = false) => {
                      openFromRow(row);
                      onEditPaper({ ...paper, id: paperId } as Paper, focusAfterRowOverlay, organize);
                    };
                    const menu = paperMenu?.listId === list.id && paperMenu.paperId === paperId ? paperMenu : null;
                    const commands = inMacApp ? [
                      { label: 'Open paper', shortcut: 'Meta+O', Icon: ArrowSquareOut, run: showPaper },
                      { label: 'Edit note and tags', shortcut: 'Meta+E', Icon: NotePencil, run: () => editPaper() },
                      { label: 'Organize paper', shortcut: 'Shift+Meta+S', Icon: Folder, run: () => editPaper(true) },
                      ...(isCustomList ? [{ label: 'Move to another list…', Icon: ArrowRight, disabled: removalPending || lists.length < 2,
                        run: () => { setMoving(openFromRow(row)); setMoveOpen(true); } }] : []),
                      ...(canMovePaper && activeIds ? [
                        { label: 'Move up', shortcut: 'Meta+ArrowUp', Icon: ArrowUp, disabled: activeIds[0] === paperId, run: () => savePaperMove(activeIds, new Set([paperId]), -1) },
                        { label: 'Move down', shortcut: 'Meta+ArrowDown', Icon: ArrowDown, disabled: activeIds.at(-1) === paperId, run: () => savePaperMove(activeIds, new Set([paperId]), 1) },
                      ] : []),
                      { label: 'Remove from list', shortcut: 'Meta+Backspace', Icon: Trash, disabled: removalPending, run: () => {
                        setRemoving(openFromRow(row));
                        setRemovalOpen(true);
                      } },
                    ] : [];
                    const showMenu = (event: MouseEvent | ReactKeyboardEvent) => {
                      const keyboard = 'key' in event;
                      if (keyboard && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                      if (!keyboard && event.type === 'click' && (!event.ctrlKey || event.button !== 0 || !event.detail)) return;
                      const target = event.target;
                      if (event.defaultPrevented || !(target instanceof Element) || !event.currentTarget.contains(target) ||
                          target.closest('a') || hasMenuSelection(event.nativeEvent)) return;
                      const owner = target.closest('[data-desktop-menu]');
                      if (owner && owner !== event.currentTarget) return;
                      event.preventDefault();
                      event.stopPropagation();
                      const point = keyboard ? null : new DOMRect(event.clientX, event.clientY);
                      setPaperMenu({ listId: list.id, paperId, anchor: point ? { getBoundingClientRect: () => point } : target });
                    };
                    return (
                      <PaperListRow {...rowMotion} key={paperId}
                        data-paper-id={paperId}
                        data-reorder-id={canMovePaper ? paperId : undefined}
                        aria-busy={removalPending || undefined}
                        paper={paper}
                        // A paper with no field or date after all loses the line.
                        metaPlaceholder={awaitingSavedIds.has(paperId) || paperId in fieldAwaiting
                          ? <span className="lists-skeleton-bar lists-skeleton-bar--cat" aria-hidden="true" />
                          : undefined}
                        onOpen={event => {
                          if (inMacApp && (event.ctrlKey || event.detail > 1)) return;
                          showPaper();
                        }}
                        onOrganize={inMacApp ? () => editPaper(true) : undefined}
                        onContextMenu={inMacApp ? showMenu : undefined}
                        onClickCapture={inMacApp ? showMenu : undefined}
                        onKeyDown={inMacApp ? showMenu : undefined}
                        actions={(
                          <>
                          {/* The stored id, not the merged paper's: the list
                              and the library key this paper by `paperId`, and
                              the modal's membership check and note record
                              must look under the same key (R8: ids differ by
                              entry route). */}
                          {isPhone ? (
                            // Renamed, and drawn as a spinner, while the removal
                            // is pending: the sheet has closed, so this button
                            // is the row's only cue. Not dimmed like the
                            // desktop Trash button: it still opens the sheet,
                            // whose Edit works, so its glyph keeps full contrast.
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              data-removal-focus=""
                              aria-haspopup="dialog"
                              aria-label={removalPending ? `Actions for ${paper.title}, removing from list...` : `Actions for ${paper.title}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setRowSheet(openFromRow({ listId: list.id, listName: list.name, paperId, paper }));
                                setRowSheetStep('menu');
                                setRowSheetOpen(true);
                              }}
                            >
                              {removalPending
                                ? <CircleNotch size={20} weight="bold" className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                                : <DotsThree size={20} weight="bold" aria-hidden="true" />}
                            </Button>
                          ) : inMacApp ? (
                            <PaperActions paper={paper} commands={commands} anchor={menu?.anchor}
                              close={() => setPaperMenu(null)} restoreFocus={() => focusAfterMenu(paperId)} />
                          ) : (
                            <>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                editPaper();
                              }}
                              aria-label={'Edit note and tags'}
                              title={'Edit note and tags'}
                            >
                              <PencilSimple size={16} aria-hidden="true" />
                            </Button>
                            {/* Marked rather than disabled while the removal is
                                pending: the dialog hands focus back here, and
                                the new name tells a screen reader the removal is
                                under way. A disabled button lets the click
                                through to the row, which would open the card.
                                Only the icon is dimmed: dimming the button
                                would dim the focus ring the dialog hands back. */}
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              data-removal-focus=""
                              aria-disabled={removalPending || undefined}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (removalPending) return;
                                setRemoving(openFromRow({ listId: list.id, listName: list.name, paperId, paper }));
                                setRemovalOpen(true);
                              }}
                              aria-label={removalPending ? 'Removing from list...' : 'Remove from list'}
                              title={removalPending ? 'Removing from list...' : 'Remove from list'}
                            >
                              <Trash size={16} aria-hidden="true" className={removalPending ? 'opacity-50' : undefined} />
                            </Button>
                            </>
                          )}
                          </>
                        )}
                      >
                          {(paper.authors?.length ?? 0) > 0 && (
                            <ListRowAuthors
                              byline
                              paper={paper}
                            />
                          )}
                          {!inMacApp && <ListAbstract paper={paper} />}
                          {record && Boolean(record.note || record.tags?.length) && (
                            inMacApp ? <PaperAnnotation note={record.note} tags={record.tags} filter={filter} change={setFilter} edit={() => editPaper()} />
                              : <ListNote note={record.note} tags={record.tags} />
                          )}
                      </PaperListRow>
                    );
                  }}
                  </PaperRows>
                  {!listTotal && loadingPapers && <div className="lists-opening">
                    <div className="lists-skeleton-row"><PaperRowSkeletonBars compact={inMacApp} /></div>
                  </div>}
                  {!listTotal && !loadingPapers && !(readingLater && unknownMembership) && (unknownMembership ? (
                    <div className="lists-metadata-status is-error" role="status">
                      <span>This list hasn’t finished loading.</span>
                      {libraryWait === 'unavailable'
                        ? <button className="lists-retry-btn" onClick={() => window.location.reload()}>Reload PaperTok</button>
                        : <button className="lists-retry-btn" onClick={() => {
                          setLibraryWait('retrying');
                          void ensurePersonalLibrary();
                        }}>Try again</button>}
                    </div>
                  ) : (
                    <EmptyState
                      as="h3"
                      art={<Petri pose="blankPage" className="lists-empty-petri" />}
                      title={'This list is empty'}
                    >
                      {inMacApp && list.id === '__favorites__' ? 'Select the heart on a paper to add it to Favorites.'
                        : inMacApp && list.id === '__read__' ? 'Papers you read will appear here.'
                        : 'Add papers to it from the feed with "Save and organize".'}
                    </EmptyState>
                  ))}
                </div>
              </>
            );
          })()}
        </motion.div>
      ) : pendingOpen ? (
        <motion.div key={inMacApp ? targetOpenId : "list"} {...listViewMotion(true)}>
          {/* A list the agent wrote, opened from its chat: its name and size as the
              tool answered them, until the list itself is read. */}
          {inMacApp ? (
            <LibraryToolbar>{macBackButton}</LibraryToolbar>
          ) : openedList?.name && (
            <div className="lists-expanded-bar">
              <Button variant="ghost" size="icon" className="lists-back-btn" onClick={listBack.onClick} aria-label={listBack.label} title={listBack.title}>
                <ArrowLeft size={18} />
              </Button>
            </div>
          )}
          {openedList?.name && (
            <header className="lists-expanded-header lists-expanded-header--uncoloured">
              <div className="lists-expanded-titleblock">
                {/* The list's icon is not in the tool's answer: its place is kept. */}
                <span className="lists-expanded-icon lists-expanded-icon--pending" aria-hidden="true" />
                <div className="lists-expanded-copy">
                  <h1 className="lists-expanded-title">
                    {openedList.name}
                    {openedList.paperCount !== undefined && <> <span className="lists-expanded-count">({openedList.paperCount})</span></>}
                  </h1>
                </div>
              </div>
            </header>
          )}
          <div className="lists-opening" aria-busy="true" aria-label={'Opening list...'}>
            {/* The same lines the finished rows have, so opening a list settles
                into its content instead of swapping silhouettes. */}
            {Array.from({ length: Math.min(openedList?.paperCount ?? 4, 6) }, (_, slot) => (
              <div key={slot} className="lists-skeleton-row">
                <PaperRowSkeletonBars compact={inMacApp} />
              </div>
            ))}
          </div>
        </motion.div>
      ) : linkedListAbsent ? (
        <motion.div key="absent" className="lists-expanded" {...listViewMotion(true)}>
          <EmptyState
            as="h1"
            role={linkedView === 'unavailable' ? 'alert' : 'status'}
            art={<Petri pose="blankPage" className="lists-empty-petri" />}
            title={linkedView === 'missing' ? 'List not found' : 'This list could not be loaded'}
            actions={(
              <>
                {linkedView === 'unavailable' && (
                  <Button variant="outline" onClick={() => setReloadToken(token => token + 1)}>{'Try again'}</Button>
                )}
                <Button onClick={() => { void navigate('/lists', { replace: true, state: null }); }}>{'Go to My lists'}</Button>
              </>
            )}
          >
            {linkedView === 'missing'
              ? 'It may have been deleted, or it belongs to another account.'
              : 'Check your connection and try again.'}
          </EmptyState>
        </motion.div>
      ) : (
        <motion.div key="index" {...listViewMotion(false)}>
          {foldersReleased && (
          <div ref={returnToIndex} className={startedHeld && !foldersArrived ? `lists-index-arrive${indexResumed ? ' is-resumed' : ''}` : undefined}>
          {inMacApp ? <LibraryIndex query={folderQuery} setQuery={setFolderQuery} rows={folderView.rows} setRows={setFolderRows}
            createdId={createdListId} lists={orderedLists} paperFor={getPaper} actions={folderActions}
            pending={loading || Boolean(error)} create={openCreate} move={moveList} apply={applySelection}
            open={enterList} /> : <>
          <header className="lists-header">
            <div className="lists-header-row">
              <h1>{'My lists'}</h1>

                <Button className="lists-create-btn" onClick={openCreate}>
                  <Plus size={16} aria-hidden="true" />
                  {'New list'}
                </Button>
            </div>
            <p>{'Organize, annotate and share the papers you keep.'}</p>
          </header>
          <div className="lists-grid" data-sheets={foldersArrived ? undefined : sheetsRise ? 'rise' : 'waiting'}>
            <AnimatePresence initial={false} mode="popLayout">
            {displayLists.map((list, index) => {
              const isCustomList = !PRIVATE_LIST_IDS.has(list.id);
              const name = list.name || 'Untitled list';
              const accent = resolveListColor(list);
              const behindIds = (list.paperIds || []).slice(0, 2).reverse();
              const isNew = list.id === createdListId;
              const folder = (
                <div className="list-card-preview">
                  <svg className="list-card-folder" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d={FOLDER_BACK} /></svg>
                  {behindIds.map((paperId, index) => {
                    const paper = getPaper(paperId);
                    const category = paper && getPaperFieldClassification(paper)?.label;
                    return (
                      <div key={paperId} className="list-card-sheet" data-pos={index + 2 - behindIds.length} aria-hidden="true">
                        {category && <span className="list-card-sheet-cat">{category}</span>}
                        {paper?.title && <span className="list-card-sheet-title"><ScientificText>{paper.title}</ScientificText></span>}
                      </div>
                    );
                  })}
                  <div className="list-card-cover">
                    <svg className="list-card-pocket" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d={FOLDER_POCKET} vectorEffect="non-scaling-stroke" /></svg>
                    <h3 className="list-card-name">
                      <button
                        type="button"
                        className="list-card-name-btn"
                        data-list-id={list.id}
                      >
                        {name}
                      </button>
                    </h3>
                    {(list.paperIds?.length ?? 0) === 0 && (
                      <p className="list-card-preview-empty">{'Nothing saved yet.'}</p>
                    )}
                    <div className="list-card-footer">
                      <span className="list-card-count">
                        {papersCount(list.paperIds?.length || 0)}
                        {(list.paperIds?.length ?? 0) > 0 && timeAgo(list.updatedAt as Parameters<typeof timeAgo>[0], locale) && ` · Updated ${timeAgo(list.updatedAt as Parameters<typeof timeAgo>[0], locale)}`}
                      </span>
                      {list.publicShareId && (
                        <span className="lists-badge lists-badge--public">
                          <GlobeHemisphereWest size={11} aria-hidden="true" /> {'Public'}
                        </span>
                      )}
                    </div>
                    {isCustomList && (
                      <div className="list-card-tools">
                        <button
                          className="list-card-tool"
                          onClick={(e) => { e.stopPropagation(); setEditing(list); }}
                          aria-label={`Edit ${list.name}`}
                          title={'Edit list'}
                        >
                          <PencilSimple size={13} aria-hidden="true" />
                        </button>
                        <button
                          className="list-card-tool list-card-tool--danger"
                          onClick={(e) => { e.stopPropagation(); setDeletingList(list); setDeleteOpen(true); }}
                          aria-label={`Delete ${list.name}`}
                          title={'Delete list'}
                        >
                          <Trash size={13} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
              return (
              <motion.div
                {...cardMotion}
                initial={isNew ? { opacity: 0, transform: 'scale(0.97)' } : false}
                animate={{ opacity: 1, transform: 'scale(1)' }}
                transition={isNew ? { ...cardMotion.transition, delay: 0.14 } : cardMotion.transition}
                key={list.id}
                className={`list-card${accent ? '' : ' list-card--uncoloured'}`}
                onClick={event => {
                  if (event.target instanceof Element && event.target.closest('.list-card-tools')) return;
                  enterList(list);
                }}
                style={{ ...(accent && { '--list-accent': accent }), '--card-index': Math.min(index, 3) }}
              >
                {folder}
              </motion.div>
              );
            })}
            </AnimatePresence>
            {showListPlaceholders && [0, 1].map((slot) => (
              <div
                key={`list-placeholder-${slot}`}
                className="list-card list-card--placeholder"
                aria-hidden="true"
              >
                <div className="list-card-preview">
                  <svg className="list-card-folder" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d={FOLDER_BACK} /></svg>
                  <div className="list-card-cover">
                    <svg className="list-card-pocket" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d={FOLDER_POCKET} vectorEffect="non-scaling-stroke" /></svg>
                    <span className="lists-skeleton-bar lists-skeleton-bar--title" />
                    <span className="lists-skeleton-bar lists-skeleton-bar--meta" />
                  </div>
                </div>
              </div>
            ))}
          </div>
          </>}
          </div>
          )}
        </motion.div>
      )}
      </ListViews>

      {/* The card for a saved paper that has no public paper page — see
          `openPaperCard`. Same takeover the search and the explorer use,
          painted from the stored copy, with the feed's own actions wired so a
          like or a read here lands where one from the feed would. */}
      <PaperOverlay
        open={Boolean(overlayPaper)}
        onClose={closeOverlayPaper}
        onExitComplete={() => setShownPaper(null)}
        finalFocus={(overlay) => focusAfterRowOverlay(overlay)}
       
        fromLibrary={inMacApp}
        label={'Paper details'}
      >
        {shownPaper && (
          <PaperCard
            paper={shownPaper}
            {...getInteractionState(shownPaper)}
            onLike={inMacApp ? toggleLike : toggleLikeInCard}
            onOpenFavorites={expandedList === '__favorites__' ? closeOverlayPaper : undefined}
            onNotInterested={(paper) => { void markNotInterested(paper); closeOverlayPaper(); }}
            onMarkAsRead={markAsRead}
            onUnmarkAsRead={unmarkReadInCard}
            onOpenPdf={(paper, _surface, menu) => onOpenPdf?.(paper, menu)}
            onSaveToList={(paper, surface, destination) => destination ? saveCard(paper, surface, destination) : editCardPaper(paper)}
            onPickList={isDesktop() ? editCardPaper : undefined}
            getInteractionState={getInteractionState}
            trackViewTime={trackViewTime}
            trackSkip={trackSkip}
            analyticsSurface="lists"
          />
        )}
      </PaperOverlay>

      {/* Outside the AnimatePresence on purpose: Edit is reachable from a card
          in the grid AND from inside an open list, and a window that lived in
          one branch would unmount the moment the other took over. */}
      {isPhone && (
        <Drawer
          open={rowSheetOpen}
          onOpenChange={(nextOpen, eventDetails) => {
            if (!nextOpen && rowSheetStep === 'edit' && editGuardRef.current) {
              editGuardRef.current(eventDetails);
              return;
            }
            setRowSheetOpen(nextOpen);
          }}
          onOpenChangeComplete={(isOpen) => {
            if (!isOpen) { setRowSheet(null); setRowSheetStep('menu'); editGuardRef.current = null; }
          }}
        >
          <DrawerContent
            className={`pc-share-sheet lists-row-sheet${rowSheetStep === 'edit' ? ' save-modal--sheet' : ''}`}
            aria-labelledby={`${rowSheetTitleId}-${rowSheetStep}`}
            ref={rowSheetPopupRef}
            finalFocus={() => focusAfterRowOverlay(rowSheetPopupRef.current)}
          >
            <DrawerHandle />
            <AnimatePresence initial={false} mode="popLayout">
            <motion.div
              key={rowSheetStep}
              ref={setRowSheetStepRef}
              initial={{
                opacity: 0,
                filter: prefersReducedMotion ? 'none' : 'blur(4px)',
                transform: prefersReducedMotion ? 'translateY(0px)' : 'translateY(16px)',
              }}
              animate={{
                opacity: 1,
                filter: prefersReducedMotion ? 'none' : 'blur(0px)',
                transform: 'translateY(0px)',
                transition: { duration: 0.24, ease: EASE_DRAWER },
              }}
              exit={{
                opacity: 0,
                filter: prefersReducedMotion ? 'none' : 'blur(4px)',
                transition: { duration: 0.16, ease: EASE_OUT },
              }}
            >
              {rowSheetStep === 'menu' ? (
                <>
                  <DrawerTitle id={`${rowSheetTitleId}-menu`} render={<h3 />} className="pc-share-sheet-title">{'More actions'}</DrawerTitle>
                  <ul className="pc-share-list">
                    <li>
                      <button type="button" className="pc-share-row" onClick={() => switchRowSheetStep('edit')}>
                        <PencilSimple size={20} aria-hidden="true" />
                        {'Edit note and tags'}
                      </button>
                    </li>
                    <li>
                      {/* Only the icon is dimmed, so the focus ring and the
                          label that says the removal is under way keep their
                          contrast. */}
                      <button
                        type="button"
                        className="pc-share-row"
                        aria-disabled={rowSheetRemovalPending || undefined}
                        onClick={() => { if (!rowSheetRemovalPending) switchRowSheetStep('remove'); }}
                      >
                        <Trash size={20} aria-hidden="true" className={rowSheetRemovalPending ? 'opacity-50' : undefined} />
                        {rowSheetRemovalPending ? 'Removing from list...' : 'Remove from list'}
                      </button>
                    </li>
                  </ul>
                </>
              ) : rowSheetStep === 'edit' ? (
                <SaveToListModal
                  embedded
                  titleId={`${rowSheetTitleId}-edit`}
                  paper={{ ...rowSheet!.paper, id: rowSheet!.paperId } as Paper}
                  closeGuardRef={editGuardRef}
                  onClose={() => setRowSheetOpen(false)}
                />
              ) : (
                <div className="lists-remove-sheet">
                  <Petri pose="letGo" className="lists-remove-petri" />
                  <DrawerTitle id={`${rowSheetTitleId}-remove`} render={<h3 />} className="lists-remove-title">
                    {`Remove from ${rowSheet?.listName || 'this list'}?`}
                  </DrawerTitle>
                  <p className="lists-remove-paper"><ScientificText>{rowSheet?.paper?.title || ''}</ScientificText></p>
                  <div className="lists-remove-actions">
                    <DrawerClose ref={rowSheetCancelRef} render={<Button variant="outline" />}>{'Cancel'}</DrawerClose>
                    <Button onClick={() => { removePaper(rowSheet!); setRowSheetOpen(false); }}>{'Remove'}</Button>
                  </div>
                </div>
              )}
            </motion.div>
            </AnimatePresence>
          </DrawerContent>
        </Drawer>
      )}

      <Dialog open={moveOpen} onOpenChange={setMoveOpen} onOpenChangeComplete={open => { if (!open) setMoving(null); }}>
        {moving && (
          <DialogContent ref={movePopup} className="ml-destinations" finalFocus={() => focusAfterRowOverlay(movePopup.current)}>
            <DialogTitle>Move to another list</DialogTitle>
            <DialogDescription><ScientificText>{moving.paper.title}</ScientificText></DialogDescription>
            {orderedLists.filter(item => item.id !== moving.listId).map(item =>
              <Button key={item.id} variant="ghost" onClick={() => {
                changePaperList(moving, item);
                setMoveOpen(false);
              }}>
                <ListGlyph list={item} /><span>{item.name || 'Untitled list'}</span>
                {item.publicShareId && <PublicMark />}
              </Button>)}
          </DialogContent>
        )}
      </Dialog>
      <AlertDialog
        open={removalOpen}
        onOpenChange={setRemovalOpen}
        onOpenChangeComplete={(isOpen) => { if (!isOpen) setRemoving(null); }}
      >
        <AlertDialogContent className="lists-remove-dialog" ref={removalPopupRef} finalFocus={() => focusAfterRowOverlay(removalPopupRef.current)}>
          <Petri pose="letGo" className="lists-remove-petri" />
          <AlertDialogTitle>{`Remove from ${removing?.listName || 'this list'}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            <ScientificText>{removing?.paper?.title || ''}</ScientificText>
          </AlertDialogDescription>
          <div className="lists-remove-actions">
            <AlertDialogCancel>{'Cancel'}</AlertDialogCancel>
            <Button onClick={() => { removePaper(removing!); setRemovalOpen(false); }}>
              {'Remove'}
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>

      {isPhone ? (
        <Drawer
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onOpenChangeComplete={(isOpen) => { if (!isOpen) setDeletingList(null); }}
        >
          <DrawerContent className="pc-share-sheet">
            <DrawerHandle />
            <div className="lists-remove-sheet lists-delete-sheet">
              <Petri pose="letGo" className="lists-remove-petri" />
              <DrawerTitle render={<h3 />} className="lists-remove-title">{deleteListTitle}</DrawerTitle>
              <p className="lists-remove-paper">{deleteListDescription}</p>
              <div className="lists-remove-actions">
                <DrawerClose render={<Button variant="outline" />}>{'Cancel'}</DrawerClose>
                <Button onClick={confirmDeleteList}>{'Delete'}</Button>
              </div>
            </div>
          </DrawerContent>
        </Drawer>
      ) : (
        <AlertDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onOpenChangeComplete={(isOpen) => { if (!isOpen) setDeletingList(null); }}
        >
          <AlertDialogContent className="lists-remove-dialog lists-delete-dialog">
            <Petri pose="letGo" className="lists-remove-petri" />
            <AlertDialogTitle>{deleteListTitle}</AlertDialogTitle>
            <AlertDialogDescription>{deleteListDescription}</AlertDialogDescription>
            <div className="lists-remove-actions">
              <AlertDialogCancel>{'Cancel'}</AlertDialogCancel>
              <Button variant={inMacApp ? 'destructive' : 'default'} onClick={confirmDeleteList}>{'Delete'}</Button>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      )}

      <CreateListDialog
        open={creating !== null && !creating.pending}
        onClose={() => setCreating(current => current === creating ? null : current)}
        onCreate={handleCreateList}
      />
      <CreateListDialog
        open={Boolean(editing)}
        list={editing}
        previewPaper={inMacApp && editing?.paperIds?.[0] ? getPaper(editing.paperIds[0]) : undefined}
        onClose={() => setEditing(null)}
        onSave={handleEditList}
      />
    </ListPage>
  );
}
