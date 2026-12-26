import { getPaperFieldClassification } from '../../utils/paper-topic-tags.ts';
import { areaAccentForPaper } from '../../utils/area-accent.ts';
import { PaperNoteConflict, type PaperNoteEdit } from '../../services/desktop-paper-notes.ts';
import { paperSaves } from '../../hooks/quick-save-operation.ts';
import { paperSaveTarget } from '../../hooks/use-quick-save.ts';
import { enteringEditMenu } from '../../context/desktop-menu-context.ts';
import { useOrganizerPaper } from '../../hooks/use-desktop-paper-notes.ts';
import { desktopShortcut, isDesktop, primaryModifier } from '../../services/desktop.ts';
import { ListGlyph, PublicMark } from './mac-library.tsx';
import type { ComponentProps, KeyboardEvent, MutableRefObject, ReactNode } from 'react';
import type { Paper } from '../../models/paper.ts';
import type { OwnList } from '../../utils/own-lists.ts';

import { createElement, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { auth, db } from '../../services/firebase.ts';
import { writeSavedPaperCopy } from '../../services/saved-paper-store.ts';
import { submitAuthorSave } from '../../services/author-metrics-service.ts';
import { doc, setDoc } from 'firebase/firestore';
import { isReadTimeout, patientRead } from '../../utils/bounded-read.ts';
import {
  OWN_LISTS_PAGE_SIZE, listsHolding, mergeCreatedLists, readOwnLists, storedPaperIds,
} from '../../utils/own-lists.ts';
import { writeListMembership } from '../../services/paper-list-membership.ts';
import { publishPublicList } from '../../services/public-list-service.ts';
import {
  commitTagInput,
  diffListSelection,
  EMPTY_LIST_INTENT,
  hasUnsavedChanges,
  readLaterState,
  removeTag,
  resolveSelection,
  toggleListIntent,
} from '../../utils/save-organize-model.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { useFeed } from '../../context/feed-context.tsx';
import { useLanguage } from '../../context/language-context.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { getIcon } from '../../utils/icons.ts';
import CreateListDialog from './create-list-dialog.tsx';
import { saveModalCloseRequest } from './save-modal-close-request.ts';
import { writeNewList } from './write-new-list.ts';
import ScientificText from '../scientific-text.ts';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { BookOpen } from '@phosphor-icons/react/dist/csr/BookOpen';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { ListPlus } from '@phosphor-icons/react/dist/csr/ListPlus';
import { LockSimple } from '@phosphor-icons/react/dist/csr/LockSimple';
import { Minus } from '@phosphor-icons/react/dist/csr/Minus';
import { Note } from '@phosphor-icons/react/dist/csr/Note';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { Tag } from '@phosphor-icons/react/dist/csr/Tag';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { libraryTags, suggestTags } from '../../utils/tag-suggestions.ts';
import { areaLabelForPaper } from '../../utils/area-accent.ts';
import { Button } from '../ui/button.tsx';
import { toast } from 'sonner';
import { actionStart, sameAccount, toastError, toastForAccount } from '../ui/toast.ts';
import { Checkbox } from '../ui/checkbox.tsx';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import { Drawer, DrawerClose, DrawerContent, DrawerHandle, DrawerTitle } from '../ui/drawer.tsx';
import useIsPhone from '../../hooks/use-is-phone.ts';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import { Textarea } from '../ui/textarea.tsx';
import { destinationNotice, pendingSaveNotice } from './picker-undo-toast.ts';
import {
  ownListsAreFresh,
  ownListsCache,
  rememberOwnLists,
  reviseOwnLists,
} from '../../utils/profile-session-caches.ts';
import { readAccountLists } from '../../services/account-warmup.ts';
import { readStoredLists, saveStoredLists } from '../../utils/user-scoped-storage.ts';
import './save-to-list-modal.css';
import { Toggle } from '../ui/toggle.ts';
import { viewMorph } from '../../utils/view-morph.ts';
import { EASE_IN_OUT, animateSize } from '../../utils/motion-curves.ts';

/**
 * States where the lists are still on their way. 'slow' and 'offline' keep the
 * skeleton and the read behind it: only 'unavailable' is the screen giving up.
 */
const LISTS_WAITING = ['loading', 'slow', 'offline'];

/**
 * States where the skeleton has given way to words. 'stalled' is still a wait
 * — the retry loop runs behind it and `onLateResult` can still paint the
 * lists — but a skeleton with no end and no explanation reads as a hung
 * screen, so past the budget the modal says so and offers the button.
 */
const LISTS_STOPPED = ['stalled', 'unavailable'];

// The outgoing view can still be fading out when the next form receives focus.
// Expose only the active view's actions to the keyboard and accessibility tree.
function SaveView(props: ComponentProps<typeof motion.div>) {
  const present = useIsPresent();
  return <motion.div {...props} inert={!present} aria-hidden={isDesktop() && !present ? true : undefined} />;
}

// Keep the checkbox instances and their focus state when switching panes,
// editing a note or typing tags in a large collection.
const Destination = memo(function Destination({ list, selected, paperIds, desktop, locale, onToggle }: {
  list: OwnList;
  selected: boolean;
  paperIds: string[];
  desktop: boolean;
  locale: string;
  onToggle: (id: string) => void;
}) {
  const held = storedPaperIds(list, paperIds).length;
  const count = (list.paperIds?.length ?? 0) + (selected ? (held ? 0 : 1) : -held);
  return (
    <label className={`save-modal-row${selected ? ' is-selected' : ''}`}>
      <Checkbox className="save-modal-tick" checked={selected} onCheckedChange={() => onToggle(list.id)} />
      {desktop ? <ListGlyph list={list} /> : createElement(getIcon(list.emoji || 'Folder'), {
        className: 'save-modal-row-icon', size: 18, 'aria-hidden': true,
      })}
      <span className="save-modal-row-text">
        <span className="save-modal-row-name">{list.name || (desktop ? 'Untitled list' : list.name)}</span>
      </span>
      {desktop && list.publicShareId && <PublicMark />}
      <span className="save-modal-count">{desktop ? count.toLocaleString(locale) : count}</span>
    </label>
  );
});

/**
 * Confirm-on-save. Everything in this modal — list membership, Read later,
 * the note, the tags — is PENDING state until the one Save button commits it.
 * The old version mixed two save models in one window (checkboxes wrote
 * instantly, the note waited for its own button) and neither was the one a
 * person expects.
 *
 * Because nothing saves on touch, closing with pending changes must warn:
 * every close path (✕, backdrop, Escape) funnels through `requestClose`,
 * which swaps the save bar for a discard confirmation while changes exist.
 *
 * Structural contract (no test holds it; see docs/agents/papercuts.md): the ONLY
 * handlers that write are `handleCreateList` (its own explicit button; it
 * creates an EMPTY list — the paper joins it on Save) and `handleSave`, and
 * they are defined last, after every write-free handler.
 */

export default function SaveToListModal({
  paper,
  surface,
  onClose,
  embedded = false,
  notesOnly = false,
  titleId,
  closeGuardRef,
  finalFocus,
}: {
  paper: Paper;
  /** The surface of the card that opened the picker, which its save reports (forYouCardNotable). */
  surface?: string;
  onClose: () => void;
  embedded?: boolean;
  notesOnly?: boolean;
  /** The title's id, for a host sheet that labels itself with it (embedded). */
  titleId?: string;
  closeGuardRef?: MutableRefObject<((eventDetails: Parameters<NonNullable<ComponentProps<typeof Drawer>['onOpenChange']>>[1]) => void) | null>;
  /**
   * Asked on close where focus goes, given the closing window: an element,
   * true for the button that opened the window, or false to leave focus
   * alone. The lists page needs it when Save took the paper out of the open
   * list and that button leaves with its row.
   */
  finalFocus?: (overlay: HTMLElement | null) => HTMLElement | boolean;
}) {
  const { user } = useAuth();
  const [openedBy] = useState(() => user?.uid);
  const ownerChanged = isDesktop() && openedBy !== user?.uid;
  useEffect(() => { if (ownerChanged) onClose(); }, [onClose, ownerChanged]);
  const { language, locale } = useLanguage();
  const { trackEvent, markActivation } = useAnalyticsConsent();
  const feed = useFeed();
  const {
    markSaved, unmarkSaved, personalLibrary, desktopNotes, savedMarksPending, ensurePersonalLibrary, toggleReadLater,
    saveReadingMetadata, savedPaperIds, interactionIdFor, saveStateFor,
  } = feed;

  const currentOwner = () => {
    const startedAt = actionStart();
    const uid = user?.uid;
    return () => auth.currentUser?.uid === uid && sameAccount(startedAt);
  };

  // The note and tags for this paper live in the reading library, which is
  // loaded on demand rather than with the feed.
  useEffect(() => {
    if (!isDesktop()) void ensurePersonalLibrary?.();
  }, [ensurePersonalLibrary]);

  const uid = user?.uid;
  const seededLists = useMemo(() => uid ? ownListsCache.get(uid) ?? readStoredLists(uid) : null, [uid]);
  const [lists, setLists] = useState(() => seededLists ?? []);
  // A stored page can be truncated to fit on disk. Only a fresh page can
  // establish that removing this paper leaves it in no custom list.
  const [listsStatus, setListsStatus] = useState(() => seededLists === null ? 'loading'
    : isDesktop() && uid && !ownListsAreFresh(uid) ? 'cached' : 'ready');
  const [listsAttempt, setListsAttempt] = useState(0);
  const openedSeeded = seededLists !== null;

  // Server truth, and — kept apart from it — what the user did to it. Save
  // writes the diff between the two, both directions.
  //
  // These used to be two full sets, and the second one froze the moment the
  // user touched any checkbox: a membership arriving after that first touch
  // updated `initial` while `pending` stayed on the stale snapshot, so every
  // list the fresh read knew about and the cache did not became a REMOVAL
  // nobody asked for. `listIntent` holds only the rows the user disagreed
  // with the account about; everything else follows the membership, however
  // late it lands. See save-organize-model.ts.
  const interactionId = interactionIdFor(paper) ?? paper.id;
  const organizer = useOrganizerPaper(desktopNotes, paper, interactionId);
  const { bookmarkId, listPaperIds } = useMemo(() => {
    const target = paperSaveTarget(uid, paper, feed);
    return { bookmarkId: target.save.bookmarkId, listPaperIds: target.listPaperIds(organizer.record?.organizer) };
  }, [feed, paper, uid, organizer.record?.organizer]);
  const initialListIds = useMemo(() => listsHolding(lists, listPaperIds), [lists, listPaperIds]);
  const [listIntent, setListIntent] = useState<ReturnType<typeof toggleListIntent>>(EMPTY_LIST_INTENT);

  // Drafts are null until the user edits the field; while null, the field
  // shows the library baseline. This is what lets a library record that lands
  // AFTER the modal opens fill an untouched field — the old version seeded
  // once at mount, showed empty, and saving would have replaced a real note
  // with nothing.
  const [noteDraft, setNoteDraft] = useState<string | null>(null);
  const [tagsDraft, setTagsDraft] = useState<string[] | null>(null);
  const [tagInput, setTagInput] = useState('');
  const [readLaterDraft, setReadLaterDraft] = useState<boolean | null>(null);
  // Lists created in this window, kept so a read issued before they existed —
  // including a late answer from patientRead's healing loop — cannot take them
  // back off the screen and out of the shared cache. See mergeCreatedLists.
  const createdLists = useRef<OwnList[]>([]);
  const revealCreated = useRef(false);

  // The creation form stays folded behind its button until asked for.
  const [{ creatingList, withPointer }, setView] = useState({ creatingList: false, withPointer: false });
  const [saving, setSaving] = useState(false);
  // A ref beside the state, the same reason CreateListDialog keeps one: two
  // clicks can land before React re-renders and both would read a stale
  // `saving: false`. The list writes are idempotent, but `toggleReadLater` is
  // a toggle — running it twice puts Read later back where it started.
  const savingRef = useRef(false);
  // A list write can commit before Read later fails. Retry reads the new
  // membership, but the eventual confirmation and Undo cover both attempts.
  const createdBookmark = useRef<string | null>(null);
  const committedLists = useRef<{ queue: string; added: Map<string, OwnList>; removed: Map<string, OwnList> } | null>(null);
  const saveError = useRef<string | number | undefined>(undefined);
  const clearSaveError = useCallback(() => {
    if (saveError.current !== undefined) toast.dismiss(saveError.current);
    saveError.current = undefined;
  }, []);
  useEffect(() => clearSaveError, [clearSaveError]);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // app.tsx mounts this window and unmounts it on `onClose`, so the window
  // owns its open state: it starts open, closing flips it, and the parent is
  // only told once Base UI has finished playing the exit (see the Root's
  // `onOpenChangeComplete` below). Telling it any earlier would unmount the
  // window in the same frame and cut the exit short.
  // Mounted open: the dialog plays its entrance on mount, and ui/drawer holds
  // a drawer's first frame back itself so it arrives too.
  const [open, setOpen] = useState(true);
  const desktop = isDesktop();
  const macDialog = desktop && !embedded;
  const isPhone = useIsPhone() && !notesOnly && !macDialog;
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const readLaterRef = useRef<HTMLButtonElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const returnToEditor = useRef<HTMLElement | null>(null);
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // What the library says today: the dirty check and the save diff compare
  // against this, and untouched fields render it directly.
  const noteId = desktop ? organizer.id : paper.id;
  const baseline = useMemo(() => {
    const record = personalLibrary[noteId];
    const metadata = desktop ? organizer.record : record;
    return {
      note: metadata?.note ?? '',
      tags: metadata?.tags ?? [],
      readLater: desktop ? organizer.readLater ?? organizer.record?.readLater ?? Boolean(record?.readLater) : Boolean(record?.readLater),
    };
  }, [desktop, organizer.readLater, organizer.record, noteId, personalLibrary]);
  const checkingOwner = desktop && (!organizer.record?.organizer || organizer.status !== 'ready');
  const checkingNote = desktop && !organizer.record;
  const original = useRef<PaperNoteEdit | null>(null);
  const [noteConflict, setNoteConflict] = useState(false);
  const rememberOriginal = (field: 'note' | 'tags') => {
    if (!desktop) return;
    original.current ??= { id: noteId, before: {} };
    if (field === 'note') original.current.before.note ??= baseline.note;
    else original.current.before.tags ??= baseline.tags;
  };

  const note = noteDraft ?? baseline.note;
  const tags = tagsDraft ?? baseline.tags;
  const alreadySaved = Boolean(savedPaperIds?.has(bookmarkId)
    || (desktop && (savedPaperIds.has(organizer.savedId) || (savedMarksPending && organizer.saved))));
  const unknownDestinations = desktop && !organizer.record?.organizer;
  const { pending: pendingReadLater, edited: editedReadLater } = readLaterState({
    stored: baseline.readLater, draft: readLaterDraft, alreadySaved: notesOnly || alreadySaved || unknownDestinations,
  });

  const unknownReadLater = unknownDestinations && !baseline.readLater && readLaterDraft === null;

  // The ticks on screen: never stored, always derived. `known` bounds the
  // user's own ticks to lists that still exist — a list deleted on another
  // device must not be written to — and deliberately never bounds the
  // membership, which is why it is only supplied once the rows are real.
  const knownListIds = useMemo(
    () => (listsStatus === 'ready' ? lists.map((list) => list.id) : null),
    [listsStatus, lists],
  );
  const pendingListIds = useMemo(() => resolveSelection({
    membership: initialListIds, ...listIntent, known: knownListIds,
  }), [initialListIds, listIntent, knownListIds]);

  /**
   * The account's custom lists: a bounded page, `patientRead` for the stall,
   * and an emptiness that is only believed when the server said it (see the
   * history of this read in own-lists.ts).
   */
  useEffect(() => {
    if (!user || notesOnly) return undefined;
    let active = true;
    // The retry loop outlives the promise; closing the modal must end it.
    const controller = new AbortController();

    const fromFirestore = async () => readOwnLists(
      await readAccountLists(user.uid),
      paper.id,
    );

    const apply = ({ lists: userLists, authoritative, cached = false }: { lists: OwnList[]; authoritative: boolean; cached?: boolean }) => {
      if (!active || (isDesktop() && auth.currentUser?.uid !== user.uid)) return;
      if (!authoritative) {
        setListsStatus(isDesktop() && openedSeeded ? 'cached' : 'unavailable');
        return;
      }
      // A read issued before a list was created cannot contain it, and a late
      // answer can land minutes after the Create button was pressed. Merging
      // is what stops the snapshot from taking that list back off the screen
      // — and, worse, out of the shared cache stamped fresh on the next line.
      const merged = mergeCreatedLists(userLists, createdLists.current);
      setLists(merged);
      if (cached) reviseOwnLists(user?.uid, merged);
      else if (!isDesktop() || merged !== userLists) {
        rememberOwnLists(user?.uid, merged);
        saveStoredLists(user?.uid, merged);
      }
      // Only the membership moves. The ticks are derived from it plus what the
      // user did, so a late answer can no longer wipe a toggle, nor turn a
      // list it reveals into a removal.
      setListsStatus('ready');
    };

    // A cache hit keeps the previous server timestamp.
    const fromFreshCache = () => ({ lists: ownListsCache.get(user.uid)!, authoritative: true, cached: true });
    const readLists = (ownListsAreFresh(user.uid) ? fromFreshCache : fromFirestore);

    patientRead(readLists, {
      attempts: 3,
      label: 'lists',
      isAnswer: isDesktop() ? result => result.authoritative : undefined,
      signal: controller.signal,
      // A mute connection is a wait, not a verdict: saying the lists could not
      // be loaded, while the read behind it is still going, is the one thing
      // this screen must never do to somebody's own data.
      onSlow: (attemptNumber, info) => {
        if (active && !openedSeeded) setListsStatus(info?.offline ? 'offline' : 'slow');
      },
      onLateResult: apply,
    })
      .then(apply)
      .catch((err) => {
        // A revalidation that failed behind a painted view keeps the view.
        if (active && openedSeeded) {
          if (isDesktop()) setListsStatus('refresh-failed');
          console.warn('The lists could not be refreshed; the cached view stands', err);
          return;
        }
        if (isReadTimeout(err)) {
          // The budget is spent but the retry loop is not: say so, offer the
          // button, and keep `onLateResult` armed. An unlabelled skeleton that
          // never ends is indistinguishable from being hung, which is what
          // this state exists to stop.
          console.warn('The lists did not answer in time', err);
          if (active) setListsStatus('stalled');
          return;
        }
        console.error('Error loading lists:', err);
        if (active) setListsStatus('unavailable');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [user, paper.id, listsAttempt, openedSeeded, notesOnly]);

  /* --- Write-free pending-state handlers --------------------------------- */

  // Editing anything is an implicit "keep editing": it dismisses the discard
  // prompt and clears a stale save error.
  const beginEdit = useCallback(() => {
    setConfirmingDiscard(false);
    clearSaveError();
  }, [clearSaveError]);

  const toggleListSelection = useCallback((listId: string) => {
    beginEdit();
    setListIntent((previous) => toggleListIntent(previous, listId, initialListIds));
  }, [beginEdit, initialListIds]);

  const toggleReadLaterSelection = () => {
    beginEdit();
    setReadLaterDraft(!pendingReadLater);
  };

  const editNote = (value: string) => {
    beginEdit();
    rememberOriginal('note');
    setNoteDraft(value);
  };

  const commitPendingTag = () => {
    if (!tagInput.trim()) return;
    // `beginEdit` like every other editing handler: committing a chip with
    // Enter while the discard prompt is up is the user saying "keep editing",
    // and it must clear a stale save error too.
    beginEdit();
    rememberOriginal('tags');
    setTagsDraft(commitTagInput(tags, tagInput));
    setTagInput('');
  };

  const addSuggestedTag = (tag: string) => {
    beginEdit();
    rememberOriginal('tags');
    setTagsDraft(commitTagInput(tags, tag));
  };

  const removePendingTag = (tag: string) => {
    beginEdit();
    rememberOriginal('tags');
    setTagsDraft(removeTag(tags, tag));
  };

  const onTagInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (checkingNote || (desktop && event.nativeEvent.isComposing)) return;
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      commitPendingTag();
    } else if (event.key === 'Backspace' && tagInput === '' && tags.length > 0) {
      removePendingTag(tags[tags.length - 1]);
    }
  };

  // Tags to offer from the paper's own terms and the reader's other tags
  // (utils/tag-suggestions.ts); one taken leaves the row.
  const suggestedTags = useMemo(() => suggestTags(paper, {
    current: tags,
    userTags: libraryTags(personalLibrary),
    area: areaLabelForPaper(paper),
  }), [paper, tags, personalLibrary]);

  // A tag typed but not yet committed with Enter still counts: it joins the
  // save, and it counts as a change worth warning about.
  const effectiveTags = useMemo(() => commitTagInput(tags, tagInput), [tags, tagInput]);

  // Two questions, one comparison each. `hasWrites` is whether Save has
  // anything to commit, the proposed Read later included. `dirty` is whether
  // closing would lose something the user did, so an untouched proposal does
  // not count: dismissing a fresh modal must not ask about unsaved changes.
  const [hasWrites, dirty] = useMemo(() => {
    const initial = {
      listIds: [...initialListIds],
      note: baseline.note,
      tags: baseline.tags,
      readLater: baseline.readLater,
    };
    const pending = { listIds: [...pendingListIds], note, tags: effectiveTags };
    return [
      hasUnsavedChanges({ initial, pending: { ...pending, readLater: pendingReadLater } }),
      (unknownDestinations && readLaterDraft !== null) || hasUnsavedChanges({ initial, pending: { ...pending, readLater: editedReadLater } }),
    ];
  }, [initialListIds, pendingListIds, baseline, note, effectiveTags, pendingReadLater, editedReadLater, unknownDestinations, readLaterDraft]);

  // Keep the ticks editable while the organizer checks for a list entry
  // under another provider ID. Recompute membership before enabling Save.
  const checkingLists = Boolean(desktopNotes && checkingOwner && listIntent.checked.length);
  const needsOwner = checkingOwner && (checkingLists || !alreadySaved || pendingListIds.size === 0
    || readLaterDraft !== null || noteDraft !== null || tagsDraft !== null || tagInput.trim() !== '');

  /* --- Close paths, all through the guard -------------------------------- */

  /**
   * Every close path lands here once the discard guard has already decided
   * the window can go. Flipping `open` is all it takes: Base UI marks the
   * popup `data-closed`, waits for `dialogOut` to finish (or for nothing,
   * under `prefers-reduced-motion`, where the stylesheet sets the animation
   * to `none`), hands focus back to the button that opened the window (or to
   * `finalFocus`), and only then reports `onOpenChangeComplete(false)` — the
   * one place the parent is told.
   */
  const closeDialog = () => (embedded ? onClose() : setOpen(false));

  // The guard itself (save-modal-close-request.ts): the X answers an open discard
  // prompt, Escape and the scrim never do.
  const requestClose = (reason: string) => {
    const outcome = saveModalCloseRequest({ reason, saving, open, dirty, confirmingDiscard });
    if (outcome === 'confirmDiscard') {
      if (macDialog && !confirmingDiscard) {
        const active = document.activeElement;
        returnToEditor.current = active instanceof HTMLElement && active.closest('.save-modal-body') ? active : noteRef.current;
      }
      setConfirmingDiscard(true);
    }
    else if (outcome === 'close') closeDialog();
  };
  useLayoutEffect(() => {
    if (macDialog && confirmingDiscard && dirty) keepEditing.current?.focus();
  }, [macDialog, confirmingDiscard, dirty]);

  // Read the height the user sees, even halfway through the previous switch.
  // The layout cleanup stops that animation before we measure the new content.
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const switching = useRef<{ from?: number } | null>(null);
  const sheetOf = () => titleRef.current?.closest<HTMLElement>('[data-slot="drawer-content"], [data-slot="dialog-content"]');
  const switchView = (toCreate: boolean, pointer: boolean) => {
    if (!macDialog) switching.current = { from: sheetOf()?.offsetHeight };
    setView({ creatingList: toCreate, withPointer: pointer });
  };
  const leaveCreateView = (pointer = false) => switchView(false, pointer);
  useLayoutEffect(() => {
    if (creatingList || !revealCreated.current) return;
    // New destinations are appended. Reveal the checked row beside its
    // trigger without scrolling the rest of the form.
    const options = sheetOf()?.querySelector<HTMLElement>('.save-modal-options');
    if (options) options.scrollTop = options.scrollHeight;
    revealCreated.current = false;
  }, [creatingList]);
  useLayoutEffect(() => {
    // The Mac's New list is a dialog: Base UI moves focus in and back out.
    if (!switching.current || macDialog) return;
    const { from } = switching.current;
    switching.current = null;
    const sheet = sheetOf();
    const target = creatingList ? '#create-list-name' : '.save-modal-create-row';
    sheet?.querySelector<HTMLElement>(target)?.focus();
    if (!sheet || from === undefined || reduceMotion || !withPointer) return;
    const resize = animateSize(sheet, 'height', from, 240, EASE_IN_OUT);
    return () => resize?.cancel();
  }, [creatingList, macDialog, reduceMotion, withPointer]);

  // Base UI's own dismissals — Escape, a press on the scrim, the X — arrive as
  // a request to close, and the answer is never a direct close: the request
  // is refused (`cancel()`) and routed through the unsaved-changes guard, the
  // way the native dialog's `onCancel` was intercepted before.
  const onCancel = (eventDetails: Parameters<NonNullable<ComponentProps<typeof Dialog>['onOpenChange']>>[1] | Parameters<NonNullable<ComponentProps<typeof Drawer>['onOpenChange']>>[1]) => {
    eventDetails.cancel();
    requestClose(eventDetails.reason);
  };
  useLayoutEffect(() => {
    if (!closeGuardRef) return undefined;
    closeGuardRef.current = onCancel;
    return () => { closeGuardRef.current = null; };
  });

  // Once the exit has played. `onClose` unmounts this component (app.tsx), so
  // this is the single point from which the parent hears of a close, whatever
  // path asked for it.
  const handleOpenChangeComplete = (nextOpen: boolean) => {
    if (!nextOpen) onClose();
  };

  /* --- The two write sites, last by contract ------------------------------ */

  // The write, and only the write: CreateListDialog owns the form, the busy
  // state and the error. Letting this throw is what gives the owner a message —
  // it used to end at console.error, leaving an unchanged screen behind.
  const handleCreateList = async (name: string, icon: string, color: string, { isPublic = false } = {}) => {
    const uid = user?.uid;
    const current = currentOwner();
    if (!uid || !current()) return;
    const listId = `list_${Date.now()}`;
    // Created EMPTY: creating the list is this button's explicit act; the
    // paper joins it when Save commits the (auto-checked) selection.
    const newList = {
      id: listId, name, emoji: icon, color,
      paperIds: [], createdAt: new Date().toISOString(),
    };

    const listRef = doc(db, 'users', uid, 'lists', listId);
    // Public from the start: published empty, the Worker writes the share id
    // onto the list; Save's sync then fills it with this paper.
    // A failed publish leaves the list private, and says so.
    const created = await writeNewList(newList, {
      isPublic,
      current,
      write: (list) => setDoc(listRef, list),
      publish: () => publishPublicList({ listId, title: name, language: 'en', papers: [] }),
    });

    if (!created || !current()) return;
    createdLists.current = [...createdLists.current, newList];
    revealCreated.current = macDialog;
    setLists((previous) => mergeCreatedLists(previous, [newList]));
    // A list created here has to reach the cache too, or the next open inside
    // the freshness window would paint a list that no longer matches the
    // account. But ONLY when what is on screen is the account: this button is
    // live from the first frame, and writing `[...[], newList]` through while
    // the read was still on its way — or after it had failed — replaced every
    // screen's shared view of the collection with an array of one.
    const knownLists = ownListsCache.get(uid) ?? seededLists;
    if (listsStatus === 'ready' || (isDesktop() && knownLists)) {
      reviseOwnLists(user?.uid, mergeCreatedLists(knownLists ?? lists, [newList]));
      saveStoredLists(user?.uid, ownListsCache.get(uid));
    }
    setListIntent((previous) => toggleListIntent(previous, listId, initialListIds));
  };

  const handleSave = async () => {
    const uid = user?.uid;
    const current = currentOwner();
    if (!uid || !current() || savingRef.current || saving || needsOwner || !hasWrites) return;
    const waitForOwner = async (write: Promise<unknown>) => {
      await write;
      if (!current()) throw new DOMException('The account changed', 'AbortError');
    };
    savingRef.current = true;
    const startedAt = actionStart();
    const { save: { identity, queue }, listPaperIds: candidates } = paperSaveTarget(uid, paper, feed, startedAt);
    const notice = pendingSaveNotice(identity, startedAt, 'Saving changes…');
    const finalTags = effectiveTags;
    const before = original.current?.before;
    const edit: PaperNoteEdit | undefined = desktop ? {
      id: original.current?.id ?? noteId,
      before: {
        ...(before?.note !== undefined && note !== before.note && { note: before.note }),
        ...(before?.tags !== undefined && JSON.stringify(finalTags) !== JSON.stringify(before.tags) && { tags: before.tags }),
      },
    } : undefined;
    const metadataChanged = edit ? Object.keys(edit.before).length > 0
      : note !== baseline.note || JSON.stringify(finalTags) !== JSON.stringify(baseline.tags);
    let restoreMark: (() => Promise<void>) | undefined;
    saveRef.current?.focus();
    setSaving(true);
    clearSaveError();
    const commit = async (latest: () => boolean) => {
      if (!current()) return;
      // Earlier bookmark writes can finish before their React render. Read
      // the resulting marks and apply only the edits made in this picker.
      const owner = desktopNotes?.knownPaper(paper, interactionId)?.organizer;
      const saveOwner = { interactionId: saveStateFor(bookmarkId).saved ? bookmarkId : owner?.savedId ?? organizer.savedId };
      const readLaterOwner = { interactionId: owner?.readLaterId ?? organizer.readLaterId };
      const savedBefore = saveStateFor(saveOwner.interactionId).saved
        || Boolean(savedMarksPending && desktopNotes?.snapshot().notes.get(saveOwner.interactionId)?.saved);
      // The picker checks this paper again after the feed loads. Its store also receives queued writes.
      const laterBefore = desktopNotes?.snapshot().notes.get(readLaterOwner.interactionId)?.readLater
        ?? saveStateFor(readLaterOwner.interactionId).readLater ?? baseline.readLater;
      const later = readLaterDraft ?? (pendingReadLater !== baseline.readLater ? pendingReadLater : laterBefore);
      const readLaterChanged = later !== laterBefore;
      // A list created in this window while the read had not landed is
      // folded into the cache first, or the membership written below would
      // be recorded against a list the cache has never heard of.
      const cached = ownListsCache.get(uid);
      const currentLists = cached ? mergeCreatedLists(cached, createdLists.current) : lists;
      if (cached) reviseOwnLists(uid, currentLists);
      const listPaperIds = candidates(owner);
      const membership = listsHolding(currentLists, listPaperIds);
      const selected = resolveSelection({ membership, ...listIntent, known: knownListIds });
      const { toAdd, toRemove } = diffListSelection([...membership], [...selected]);
      const savesPaper = toAdd.length > 0 || (readLaterChanged && later);
      // Only a complete page can confirm that no other destination remains.
      const unsavesPaper = savedBefore && !savesPaper && (toRemove.length > 0 || readLaterChanged)
        && !later && selected.size === 0 && listsStatus === 'ready' && currentLists.length < OWN_LISTS_PAGE_SIZE;
      if (checkingOwner && !owner && ((savesPaper && !savedBefore) || unsavesPaper)) throw new Error('Paper owner unavailable');
      // A refused mark must leave the chosen destination available for retry.
      if (savesPaper || unsavesPaper) setReadLaterDraft(later);
      /**
       * The paper's document FIRST, before any list is told about it.
       *
       * The order used to be the other way round, and that is how a list ends
       * up holding an id with nothing behind it: the `arrayUnion` landed, the
       * `setDoc` was refused, and the row rendered as a bare arXiv id for
       * good — no later read can produce a document that was never written.
       * Writing the paper first means a refusal costs the owner an error
       * message and nothing else.
       *
       * Still sequential and still retry-safe: `setDoc` merges, `arrayUnion`
       * of a present id and `arrayRemove` of an absent one are no-ops, so
       * pressing Save again redoes only what is missing.
       */
      if (edit && metadataChanged) {
        if (edit.id !== noteId) throw new PaperNoteConflict();
        await waitForOwner(saveReadingMetadata(paper, { note, tags: finalTags }, edit));
      }
      if (savesPaper) {
        await waitForOwner(writeSavedPaperCopy(uid, paper, !savedBefore));
        if (!savedBefore) createdBookmark.current = queue;
        // The aggregate learns of the save only once the document exists.
        // The other order left an orphan whenever this write was refused:
        // "saved" everywhere, a paper in no list, and a Save that could
        // never succeed again because markSaved saw it as already saved.
        if (!checkingOwner || !savedBefore) {
          if (!savedBefore) restoreMark = () => unmarkSaved(paper, { rollback: true, ...saveOwner });
          await waitForOwner(markSaved(paper, { surface, throwOnError: true, ...saveOwner }));
        }
      } else if (unsavesPaper) {
        // Keep the last destination until the unmark succeeds. If the mark
        // is refused, there is still a change for Save to retry.
        restoreMark = () => markSaved(paper, { surface, restores: true, ...saveOwner });
        await waitForOwner(unmarkSaved(paper, { throwOnError: true, ...saveOwner }));
      }

      // `updatedAt` rides along on every list write. It is what tells a
      // later visit that an edit happened here, so a sync lost to a closed
      // tab or a dead connection can still be found and replayed (P25).
      const listById = (listId: string) => currentLists.find(entry => entry.id === listId) ?? { id: listId };
      const changes = committedLists.current?.queue === queue ? committedLists.current : {
        queue, added: new Map<string, OwnList>(), removed: new Map<string, OwnList>(),
      };
      const writeLists = async (ids: string[], added: boolean) => {
        if (!ids.length) return;
        const [applied, reversed] = added ? [changes.added, changes.removed] : [changes.removed, changes.added];
        const affected = ids.map(id => reversed.get(id) ?? listById(id));
        await waitForOwner(writeListMembership({ uid, paper, lists: affected, listPaperIds, added, language }));
        for (const list of affected) if (!reversed.delete(list.id)) applied.set(list.id, list);
        committedLists.current = changes;
      };
      await writeLists(toAdd, true);
      if (toAdd.length) restoreMark = undefined;
      await writeLists(toRemove, false);

      if (readLaterChanged) await waitForOwner(toggleReadLater(paper, later, { throwOnError: true, ...readLaterOwner }));
      restoreMark = undefined;
      if (!desktop && metadataChanged) await waitForOwner(saveReadingMetadata(paper, { note, tags: finalTags }));

      const paperDetail = { paper_id: paper.id };
      const added = [...changes.added.keys()];
      const removed = [...changes.removed.keys()];
      added.forEach(() => { void trackEvent('save_change', { action: 'add', surface: 'lists', ...paperDetail }); });
      removed.forEach(() => { void trackEvent('save_change', { action: 'remove', surface: 'lists', ...paperDetail }); });
      const firstSave = createdBookmark.current === queue;
      if (firstSave && (later || selected.size > 0)) submitAuthorSave(uid, paper.id);
      createdBookmark.current = null;
      committedLists.current = null;
      if (savesPaper || added.length) void markActivation();

      closeDialog();
      const undo = async () => {
        if (auth.currentUser?.uid !== uid || !current()) return false;
        if (edit && metadataChanged) {
          const undoEdit = {
            id: edit.id,
            before: {
              ...(edit.before.note !== undefined && { note: note.trim() }),
              ...(edit.before.tags !== undefined && { tags: [...new Set(finalTags.map(tag => tag.trim()).filter(Boolean))].slice(0, 12) }),
            },
          };
          await waitForOwner(saveReadingMetadata(paper, edit.before, undoEdit));
        }
        await waitForOwner(writeListMembership({ uid, paper, lists: [...changes.added.values()], listPaperIds, added: false, language }));
        await waitForOwner(writeListMembership({ uid, paper, lists: [...changes.removed.values()], listPaperIds, added: true, language }));
        if (readLaterChanged) await waitForOwner(toggleReadLater(paper, laterBefore, { throwOnError: true, ...readLaterOwner }));
        if (!desktop && metadataChanged) await waitForOwner(saveReadingMetadata(paper, { note: baseline.note, tags: baseline.tags }));
        if (firstSave && !unsavesPaper) await waitForOwner(unmarkSaved(paper, { rollback: true, throwOnError: true, ...saveOwner }));
        // Puts back what the unsave took from the counts (`restores`).
        if (unsavesPaper && !firstSave) await waitForOwner(markSaved(paper, { surface, restores: true, throwOnError: true, ...saveOwner }));
        return true;
      };
      const listName = (listId: string) => listById(listId).name || 'a list';
      const { title, description } = destinationNotice(
        [...(readLaterChanged && later ? ['Read later'] : []), ...added.map(listName)],
        [...(readLaterChanged && !later ? ['Read later'] : []), ...removed.map(listName)],
      );
      notice.confirm(title, {
        description,
        metadataOnly: !readLaterChanged && added.length === 0 && removed.length === 0,
        undo: latest() ? () => {
          paperSaves.after(queue, async last => {
            if (await undo() && current() && last()) {
              toastForAccount(startedAt, 'Save undone', { type: 'success' });
            }
          }).catch(() => { if (current()) toastError('Could not undo this change', { startedAt }); });
        } : undefined,
      });
    };
    try {
      await paperSaves.after(queue, async latest => {
        try {
          await commit(latest);
        } catch (error) {
          // A later tap must start from the restored mark.
          if (current() && restoreMark) {
            createdBookmark.current = null;
            await restoreMark();
          }
          throw error;
        }
      });
    } catch (err) {
      if (!current()) return;
      console.error('Save and organize could not commit everything:', err);
      if (committedLists.current?.queue === queue) {
        const updated = ownListsCache.get(uid);
        if (updated) setLists(mergeCreatedLists(updated, createdLists.current));
      }
      if (err instanceof PaperNoteConflict) {
        notice.dismiss();
        setNoteConflict(true);
      } else saveError.current = notice.fail('Some changes could not be saved. Press Save to retry.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const copy = {
    title: 'Save and organize',
    close: 'Close',
    saveTo: 'Save to',
    readLaterOn: 'Read later',
    readLaterOff: 'Read later',
    loadingLists: 'Loading lists...',
    listsSlow: 'This is taking longer than usual. Still trying.',
    listsOffline: 'There seems to be no connection. Still trying.',
    listsStalled: 'Your lists are taking unusually long. We are still trying — your papers are safe.',
    listsUnavailable: 'Your lists could not be loaded. They are still there.',
    retry: 'Try again',
    newListCta: 'Create a new list',
    noteAndTags: 'Note and tags',
    private: 'Private',
    privateNote: 'Note',
    notePlaceholder: 'Ideas, questions, or conclusions...',
    tags: 'Tags',
    tagPlaceholder: 'Type a tag and press Enter',
    removeTagLabel: (tag: string) => `Remove ${tag}`,
    back: 'Back',
    newList: 'New list',
    addTagLabel: (tag: string) => `Add tag ${tag}`,
    suggestedTags: 'Suggested tags',
    save: 'Save',
    saving: 'Saving...',
    discardTitle: 'You have unsaved changes.',
    discard: 'Discard',
    keepEditing: 'Keep editing',
  };

  // Read later is a destination like any other: the first row of the same
  // ruled group as the lists, at the same size.
  const readLaterRow = (
    <Toggle
      ref={readLaterRef}
      className={`save-modal-row${pendingReadLater || unknownReadLater ? ' is-selected' : ''}`}
      pressed={pendingReadLater}
      aria-pressed={unknownReadLater ? 'mixed' : pendingReadLater}
      onPressedChange={toggleReadLaterSelection}
    >
      <span className="save-modal-tick" aria-hidden="true">
        {unknownReadLater ? <Minus size={13} weight="bold" /> : <Check size={13} weight="bold" />}
      </span>
      <BookOpen className="save-modal-row-icon" size={18} aria-hidden="true" />
      <span className="save-modal-row-text">
        <span className="save-modal-row-name">
          {pendingReadLater ? copy.readLaterOn : copy.readLaterOff}
        </span>
      </span>
    </Toggle>
  );

  // On a phone the window is a bottom drawer. On the web, creating a list is a
  // second view of the same window (with a way back), not a window over it. The
  // Mac app opens My lists' own New list dialog over the organizer.
  const Root = isPhone ? Drawer : Dialog;
  // Which way "forward" (into the new-list form) travels: from the right in
  // the dialog, from above in the phone's sheet (see the morph below).
  const viewForward = isPhone ? -1 : 1;
  const Close = isPhone ? DrawerClose : DialogClose;
  const Title = isPhone ? DrawerTitle : DialogTitle;

  const finalFocusFromSheet = finalFocus && (() => finalFocus(sheetOf() ?? null));
  const frame = (children: ReactNode) => (isPhone ? (
    <DrawerContent className="save-modal--sheet" finalFocus={finalFocusFromSheet}>
      {children}
    </DrawerContent>
  ) : (
    <DialogContent
      className={notesOnly ? 'save-modal ml-editor' : macDialog ? 'save-modal ml-organize' : 'save-modal'}
      initialFocus={notesOnly ? noteRef : macDialog ? readLaterRef : undefined}
      onKeyDown={event => {
        if ((notesOnly || macDialog) && !creatingList && primaryModifier(event) && event.key === 'Enter' && !event.nativeEvent.isComposing && !noteConflict && !confirmingDiscard) {
          event.preventDefault();
          if (hasWrites && !saving && !needsOwner) void handleSave();
        }
      }}
      overlayClassName="save-modal-scrim"
      showClose={notesOnly}
      closeLabel={copy.close}
      finalFocus={finalFocusFromSheet}
    >
      {children}
    </DialogContent>
  ));

  const paperTitle = (
    <p className="save-modal-paper-title" title={macDialog ? paper.title : undefined} lang={macDialog ? paper.language : undefined}
      style={notesOnly || macDialog ? { '--area-accent': areaAccentForPaper(paper) } : undefined}>
      {macDialog && !notesOnly && <FileText size={18} aria-hidden="true" />}
      {notesOnly && <span className="ml-citation">
        {paper.journal || getPaperFieldClassification(paper)?.label}{paper.year ? ` (${paper.year})` : ''}
      </span>}
      <span className="save-modal-paper-title-text"><ScientificText>{paper.title}</ScientificText></span>
    </p>
  );

  const createView = creatingList && !macDialog && (
    <>
      <div className="save-modal-view-head">
        <Button variant="ghost" size="icon-sm" aria-label={copy.back} onClick={event => leaveCreateView(event.detail > 0)}>
          <ArrowLeft size={16} aria-hidden="true" />
        </Button>
        <p className="save-modal-view-title">{copy.newList}</p>
      </div>
      <CreateListDialog plain open onClose={leaveCreateView} onCreate={handleCreateList} />
    </>
  );

  const mainView = (!creatingList || macDialog) && (
    <>
      {notesOnly && <Title ref={titleRef} id={titleId} className="ml-note-title">
        <Note size={18} aria-hidden />{copy.noteAndTags}<span><LockSimple size={13} aria-hidden />Private</span>
      </Title>}
      {!notesOnly && <div className="save-modal-header">
        {macDialog && <p aria-hidden="true">{copy.title}</p>}
        <Close
          render={<Button variant="ghost" size="icon-sm" aria-label={copy.close} />}
        >
          <X size={16} aria-hidden="true" />
        </Close>
      </div>}

      {paperTitle}
      <div className="save-modal-body" inert={saving}>
        {!notesOnly && <section className="save-modal-destinations" aria-label={copy.saveTo}>
          <div className="save-modal-section-head">
            <p className="save-modal-section-title">{copy.saveTo}</p>
          </div>

          <div className="save-modal-rows save-modal-options">
            {readLaterRow}
            {lists.map(list => (
              <Destination
                key={list.id}
                list={list}
                selected={pendingListIds.has(list.id)}
                paperIds={listPaperIds}
                desktop={macDialog}
                locale={locale}
                onToggle={toggleListSelection}
              />
            ))}
          </div>
          {checkingLists && <div className="save-modal-notice" role="status">
            {organizer.status === 'checking' || organizer.status === 'slow'
              ? 'Checking which lists contain this paper…' : 'Could not check which lists contain this paper.'}
            {organizer.status !== 'checking' && <Button size="sm" variant="outline" onClick={organizer.retry}>Retry</Button>}
          </div>}
          {LISTS_WAITING.includes(listsStatus) ? (
            <div className="save-modal-rows" aria-busy="true" aria-label={copy.loadingLists}>
              <div className="save-modal-skeleton" />
              <div className="save-modal-skeleton" />
              {listsStatus !== 'loading' && (
                <p className="save-modal-notice" role="status">
                  {listsStatus === 'offline' ? copy.listsOffline : copy.listsSlow}
                </p>
              )}
            </div>
          ) : LISTS_STOPPED.includes(listsStatus) ? (
            // 'stalled' keeps `aria-busy`: the read behind it is still going
            // and can still paint the lists without anybody pressing anything.
            // 'unavailable' is the verdict, and there the button is the only
            // way forward.
            <div className="save-modal-notice" role="status" aria-busy={listsStatus === 'stalled'}>
              <span>{listsStatus === 'stalled' ? copy.listsStalled : copy.listsUnavailable}</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => { setListsStatus('loading'); setListsAttempt((n) => n + 1); }}
              >
                {copy.retry}
              </Button>
            </div>
          ) : null}
          {listsStatus === 'refresh-failed' && (
            <div className="save-modal-notice" role="status">
              Could not refresh your lists.
              <Button variant="outline" size="sm" onClick={() => { setListsStatus('cached'); setListsAttempt(n => n + 1); }}>
                {copy.retry}
              </Button>
            </div>
          )}
          {/* The door to the create view: a list row in a box of its own. */}
          <div className="save-modal-rows">
            <button type="button" className="save-modal-row save-modal-create-row" onClick={event => switchView(true, event.detail > 0)}>
              <ListPlus className="save-modal-row-icon" size={18} aria-hidden="true" />
              <span className="save-modal-row-text">
                <span className="save-modal-row-name">{copy.newListCta}</span>
              </span>
            </button>
          </div>

        </section>}

        {/* While the note and tags are being checked the fields wait, busy
            and empty, without a line saying so: the check usually answers
            before anyone reads it. Words appear when it fails, or when it
            keeps the fields locked past the read budget; a known note
            being rechecked never speaks. */}
        <section className="save-modal-personal" aria-label={copy.noteAndTags} aria-busy={checkingNote || undefined}>
          {desktop && !checkingLists && (organizer.status === 'failed' || organizer.status === 'denied' || (organizer.status === 'slow' && checkingNote)) && (
            <div className="save-modal-notice" role="status">
              {organizer.status === 'slow' ? 'Still checking this paper’s note and tags…'
                : organizer.status === 'denied' ? 'This account does not have access to this paper’s note and tags.'
                : checkingNote ? 'Could not load this paper’s note and tags.' : 'Could not check for newer edits.'}
              {/* Without a store there is nothing to ask again. */}
              {desktopNotes && <Button size="sm" variant="outline" onClick={organizer.retry}>Retry</Button>}
            </div>
          )}
          <div className="save-modal-field">
            {/* No section heading: the Note label leads, and the chip says
                the note and tags are the reader's own. */}
            <div className="save-modal-field-head">
              <Label className="save-modal-field-label" htmlFor="save-modal-note">
                <Note size={14} aria-hidden="true" /> {copy.privateNote}
              </Label>
              <span className="save-modal-private">
                <LockSimple size={12} aria-hidden="true" /> {copy.private}
              </span>
            </div>
            <Textarea
              ref={noteRef}
              id="save-modal-note"
              readOnly={checkingNote}
              value={note}
              onChange={(event) => editNote(event.target.value)}
              // An unknown note is not an empty one.
              placeholder={checkingNote ? undefined : copy.notePlaceholder}
              maxLength={3000}
            />
          </div>
          <div className="save-modal-field">
            <span id="save-modal-tags-label" className="save-modal-field-label">
              <Tag size={14} aria-hidden="true" /> {copy.tags}
            </span>
            <div className="save-modal-tag-editor">
              {tags.map((tag) => (
                // The whole chip removes the tag, not only its X.
                <button
                  key={tag}
                  type="button"
                  className="save-modal-tag-chip"
                  disabled={checkingNote}
                  onClick={() => removePendingTag(tag)}
                  aria-label={copy.removeTagLabel(tag)}
                >
                  {macDialog ? <span>{tag}</span> : tag}
                  <span className="save-modal-tag-remove" aria-hidden="true">
                    <X size={11} weight="bold" />
                  </span>
                </button>
              ))}
              <Input
                className="save-modal-tag-input"
                readOnly={checkingNote}
                aria-labelledby="save-modal-tags-label"
                value={tagInput}
                placeholder={checkingNote ? undefined : notesOnly ? 'Add a tag…' : tags.length === 0 ? copy.tagPlaceholder : ''}
                onChange={(event) => { beginEdit(); rememberOriginal('tags'); setTagInput(event.target.value); }}
                onKeyDown={onTagInputKeyDown}
                onBlur={event => {
                  if (macDialog && event.relatedTarget === keepEditing.current && confirmingDiscard) return;
                  if (!enteringEditMenu(event.relatedTarget)) commitPendingTag();
                }}
              />
            </div>
            {suggestedTags.length > 0 && (
              <div className="save-modal-tag-suggestions" role="group" aria-label={copy.suggestedTags}>
                {notesOnly && <span>Suggestions</span>}
                {suggestedTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="save-modal-tag-suggestion"
                    disabled={checkingNote}
                    onClick={() => addSuggestedTag(tag)}
                    aria-label={copy.addTagLabel(tag)}
                  >
                    <Plus size={11} weight="bold" aria-hidden="true" /> {tag}
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>

      </div>

      <div className="save-modal-savebar">
        {noteConflict && (
          <div className="save-modal-discard" role="alert">
            <p>This paper’s note or tags changed on another device. Your draft is still here.</p>
            <div className="save-modal-discard-actions">
              <Button variant="outline" size="sm" onClick={() => {
                original.current = null;
                setNoteDraft(null); setTagsDraft(null); setTagInput(''); setNoteConflict(false);
              }}>Use latest</Button>
              <Button size="sm" onClick={() => {
                original.current = null;
                if (noteDraft !== null) rememberOriginal('note');
                if (tagsDraft !== null || tagInput.trim()) rememberOriginal('tags');
                setNoteConflict(false);
              }}>Keep my draft</Button>
            </div>
          </div>
        )}
        {confirmingDiscard && dirty ? (
          <div className="save-modal-discard" role="alert">
            <p>{copy.discardTitle}</p>
            <div className="save-modal-discard-actions">
              <Button variant="outline" size="sm" onClick={closeDialog}>
                {copy.discard}
              </Button>
              <Button ref={keepEditing} size="sm" onClick={() => {
                setConfirmingDiscard(false);
                if (macDialog) (returnToEditor.current?.isConnected ? returnToEditor.current : noteRef.current)?.focus();
              }}>
                {copy.keepEditing}
              </Button>
            </div>
          </div>
        ) : (
          <>
          {(notesOnly || macDialog) && <Close render={<Button variant="ghost" disabled={saving} />}>Cancel</Close>}
          <Button
            ref={saveRef}
            className="save-modal-save"
            onClick={() => { void handleSave(); }}
            disabled={!hasWrites || saving || needsOwner || noteConflict}
            focusableWhenDisabled={saving}
            aria-busy={saving || undefined}
          >
            {saving ? copy.saving : notesOnly || macDialog ? <>{notesOnly ? 'Save changes' : copy.save} <kbd aria-hidden>{desktopShortcut('⌘ ↵')}</kbd></> : copy.save}
          </Button>
          </>
        )}
      </div>
    </>
  );

  const body = (
    <>
      {isPhone && !embedded && <DrawerHandle />}
      {!notesOnly && <Title ref={titleRef} id={titleId} className="visually-hidden">{createView ? copy.newList : copy.title}</Title>}
      {macDialog ? (
        <>
          <div className="save-modal-view">{mainView}</div>
          {!notesOnly && <CreateListDialog open={creatingList} onClose={leaveCreateView} onCreate={handleCreateList} />}
        </>
      ) : (
        <AnimatePresence initial={false} mode="popLayout" custom={withPointer ? (creatingList ? viewForward : -viewForward) : 0}>
          <SaveView
            key={creatingList ? 'create' : 'main'}
            className={creatingList ? 'save-modal-view save-modal-view--forward' : 'save-modal-view'}
            custom={creatingList ? viewForward : -viewForward}
            variants={notesOnly ? undefined : viewMorph(reduceMotion, isPhone ? 'y' : 'x')}
            initial={notesOnly || !withPointer ? false : 'enter'}
            animate="center"
            exit="exit"
          >
            {creatingList ? createView : mainView}
          </SaveView>
        </AnimatePresence>
      )}
    </>
  );

  if (ownerChanged) return null;
  if (embedded) return body;
  return (
    <Root
      open={open}
      onOpenChange={(nextOpen, eventDetails) => { if (!nextOpen) onCancel(eventDetails); }}
      onOpenChangeComplete={handleOpenChangeComplete}
    >
      {frame(body)}
    </Root>
  );
}
