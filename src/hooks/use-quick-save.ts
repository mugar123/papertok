import { settleWithin } from '../utils/async-timing.ts';
import { DEFAULT_READ_TIMEOUT_MS } from '../utils/bounded-read.ts';
import { ownListsAreFresh, ownListsCache } from '../utils/profile-session-caches.ts';
import { paperIdentities, saveIdentity } from '../utils/interaction-aliases.ts';
import { listPaperIdsFor, storedPaperIds, type OwnList } from '../utils/own-lists.ts';
import type { StoredPaperNote } from '../utils/desktop-reading-cache.ts';
import type { Paper } from '../models/paper.ts';

import { isDesktop } from '../services/desktop.ts';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { useAuth } from '../context/auth-context.tsx';
import { useAnalyticsConsent } from '../context/privacy-context.tsx';
import { useFeed, type FeedContextValue } from '../context/feed-context.tsx';
import { useLanguage } from '../context/language-context.tsx';
import { addToOwnList, readListsHoldingPaper, writeListMembership } from '../services/paper-list-membership.ts';
import { writeSavedPaperCopy } from '../services/saved-paper-store.ts';
import { auth } from '../services/firebase.ts';
import { submitAuthorSave } from '../services/author-metrics-service.ts';
import { actionStart, afterOverlaysSince, sameAccount, toastError, toastForAccount, type ActionStart } from '../components/ui/toast.ts';
import { beginSaveNotice, hasSaveAction, isLatestSaveNotice, pendingSaveNotice, savePressNotice } from '../components/lists/picker-undo-toast.ts';
import { markThenConfirm, paperSaves as requests, saveKey, unmarkThenConfirm, writeSaveDestinations } from './quick-save-operation.ts';

// What the last removal a press ran took from each paper, or null when that
// removal did not stand. The Undo of a "Removed" notice reads it: the notice
// is shown at the press, before the removal has run, and that removal may be
// the one an earlier press started.
type Destinations = { lists: OwnList[]; listPaperIds?: string[]; readLater: boolean; readLaterId?: string };
export type QuickSaveDestination = { uid: string; listId: string; listName: string };
type Removal = { latest: ActionStart; destinations?: Destinations | null };
// A card can gain or lose its DOI while a write waits or an Undo is still on
// screen. Keep the queue, notice ID and original bookmark document together.
type SaveTarget = {
  uid?: string; account: number; identity: string; queue: string; ids: Set<string>; bookmarkId: string; removal?: Removal;
};
const targets = new Set<SaveTarget>();

function targetFor(uid: string | undefined, account: number, ids: string[], libraryCopyFor?: FeedContextValue['libraryCopyFor']) {
  for (const target of targets) {
    if (target.uid !== uid || target.account !== account) continue;
    if (ids.some(id => target.ids.has(id))) return target;
    // The library may have learned the DOI since the unmark. A Like on
    // that DOI can still resolve the new card to its own document.
    const copy = libraryCopyFor?.({ id: target.bookmarkId });
    if (copy && paperIdentities(copy.paper).some(id => ids.includes(id))) return target;
  }
}

function active(target: SaveTarget) {
  return requests.running(target.queue) || hasSaveAction(target.identity);
}

/** Reading a menu can use pending aliases. Only a choice starts or extends a queue. */
export function paperSaveTarget(uid: string | undefined, paper: Paper,
  { interactionIdFor, libraryCopyFor, desktopNotes, saveStateFor }: Pick<FeedContextValue, 'interactionIdFor' | 'libraryCopyFor' | 'desktopNotes' | 'saveStateFor'>,
  startedAt?: ActionStart) {
  const account = (startedAt ?? actionStart()).account;
  const id = interactionIdFor(paper) ?? paper.id;
  const owner = desktopNotes?.knownPaper(paper, id)?.organizer;
  // The profile can know a bookmark whose paper is outside the loaded sample.
  const bookmarkId = owner?.savedId && saveStateFor(owner.savedId).saved
    ? owner.savedId : interactionIdFor(paper, 'saved') ?? id;
  const identity = saveIdentity(paper, interactionIdFor);
  const known = libraryCopyFor?.(paper)?.paper;
  const saved = bookmarkId !== id ? libraryCopyFor?.({ id: bookmarkId })?.paper : undefined;
  const idsFor = (owner: StoredPaperNote['organizer']) => listPaperIdsFor(paper, bookmarkId, [
    id, identity, known, saved, owner?.savedId, owner?.readLaterId, ...(owner?.ids ?? []),
  ]);
  const ids = idsFor(owner);
  const previous = targetFor(uid, account, ids, libraryCopyFor);
  const save: SaveTarget = previous && active(previous) ? previous : {
    uid, account, identity, queue: saveKey(uid, identity, account), ids: new Set(), bookmarkId,
  };
  if (startedAt) {
    for (const earlier of targets) {
      if (earlier.account !== account || !active(earlier)) targets.delete(earlier);
    }
    ids.forEach(alias => save.ids.add(alias));
    targets.add(save);
  }
  // The organizer can find an old provider ID after the press but before
  // the list query. Keep the card's ID first for new memberships.
  const listPaperIds = (latest = desktopNotes?.knownPaper(paper, id)?.organizer) => {
    const discovered = latest && latest !== owner ? idsFor(latest) : [];
    if (startedAt) discovered.forEach(alias => save.ids.add(alias));
    return [...new Set([...ids, ...save.ids, ...discovered])];
  };
  return { save, listPaperIds };
}

/** Cards for the same interaction share a pending press, even before either card's next render. */
export function useRequestedSave(uid: string | undefined, identity: string | undefined, paperId = identity) {
  return useSyncExternalStore(requests.subscribe, () => {
    if (!uid || !identity) return;
    const target = targetFor(uid, actionStart().account, [identity, paperId ?? identity]);
    return target && requests.wanted(target.queue);
  });
}

/**
 * A card's Save button, the same wherever the card is: a tap saves the paper
 * to Read later and offers "Add to list" in the toast; a tap on a saved paper
 * takes it out of every list, with Undo. `onSaveToList` opens the list picker,
 * for that toast action and for a saved paper whose lists cannot be read,
 * with the surface the save reported, for the picker's own save to carry.
 *
 * The button changes at the tap and the writes follow; a write that is
 * refused puts it back and says so. It used to change only once Firestore
 * had acknowledged every write, two or three round trips later, and a reader
 * who tapped again meanwhile started the same operation over from the state
 * they still saw. Each operation queued its writes behind the previous one,
 * and the last to finish decided the state. Reproduced 2026-10-21 against the
 * emulator behind a 120 ms proxy: eight taps 300 ms apart, nothing for 1.4 s,
 * then three changes and seven toasts, the last change 0.4 s after the last tap.
 *
 * Each press shows a fresh notice. A late acknowledgement adds none.
 * Only the latest notice for a paper can offer Undo or open its picker.
 */
export default function useQuickSave(onSaveToList: (paper: Paper, surface?: string) => void, surface: string) {
  const { markActivation, trackEvent } = useAnalyticsConsent();
  const { interactionIdFor, libraryCopyFor, saveStateFor, desktopNotes, toggleReadLater, markSaved, unmarkSaved } = useFeed();
  const { user } = useAuth();
  const { language } = useLanguage();
  useEffect(() => {
    const { account } = actionStart();
    for (const target of targets) {
      if (target.uid !== user?.uid || target.account !== account) targets.delete(target);
    }
  }, [user?.uid]);

  // `restores` on the Undo of a removal: the save puts back what the removal
  // took from the counts, not a new save from the card Undo was tapped on.
  // `savedNow`: the saved state a tap's operation starts from, when the
  // operation before it left it. The screen's copy is a render behind then,
  // and a save refused twice in a row read its own first mark as an earlier
  // save and kept it.
  const restoreSave = useCallback(async (paper: Paper, id: string, destination: Destinations | { listId: string; listPaperIds: () => string[] }, saveSurface: string, restores = false, savedNow?: boolean) => {
    const startedAt = actionStart();
    const current = () => auth.currentUser?.uid === user?.uid && sameAccount(startedAt);
    if (!current()) return;
    const alreadySaved = savedNow ?? saveStateFor(id).saved;
    // The saved document is issued before the mark, so a late OpenAlex topic
    // landing on a marked paper always finds the copy to complete (PAP-60, D6).
    let addition: Awaited<ReturnType<typeof addToOwnList>> | undefined;
    await markThenConfirm({
      alreadySaved,
      issued: user ? writeSavedPaperCopy(user.uid, paper, !alreadySaved && !restores) : null,
      mark: () => markSaved(paper, { throwOnError: true, surface: saveSurface, restores, interactionId: id }),
      unmark: async () => {
        if (current()) await unmarkSaved(paper, { rollback: true, interactionId: id });
      },
      confirm: async () => {
        if (!current()) return;
        const readLaterId = 'readLater' in destination ? destination.readLaterId ?? id : id;
        const previousReadLater = Boolean(saveStateFor(readLaterId).readLater);
        await writeSaveDestinations({
          previousReadLater,
          nextReadLater: previousReadLater || ('readLater' in destination && destination.readLater),
          writeReadLater: async value => {
            if (current()) await toggleReadLater(paper, value, { throwOnError: true, interactionId: readLaterId });
          },
          writeLists: async () => {
            if (!user || !current()) return;
            if ('listId' in destination) addition = await addToOwnList(user.uid, paper, destination.listId, language, destination.listPaperIds());
            else await writeListMembership({ uid: user.uid, paper, lists: destination.lists, listPaperIds: destination.listPaperIds, added: true, language });
          },
        });
      },
      onSaved: () => {
        if (!current()) return;
        if (user && !restores) submitAuthorSave(user.uid, paper.id);
        void trackEvent('save_change', { action: 'add', surface: saveSurface, paper_id: paper.id });
      },
    });
    return addition;
  }, [language, markSaved, saveStateFor, toggleReadLater, trackEvent, unmarkSaved, user]);

  // A card may report a surface of its own: the paper opened from another
  // card's Connections reports `connections`, not the host's surface. The save
  // carries it too, so that only a For You card's counts toward the share of
  // notable cards (forYouCardNotable).
  const handleSaveToList = useCallback((paper: Paper, saveSurface: string = surface, destination?: QuickSaveDestination | 'read-later') => {
    const desktopApp = isDesktop();
    const uid = user?.uid;
    const startedAt = actionStart();
    const current = () => auth.currentUser?.uid === uid && sameAccount(startedAt);
    const saveOnly = destination === 'read-later';
    if (desktopApp && !current()) return Promise.resolve();
    if (desktopApp && destination && (!uid || (!saveOnly && destination.uid !== uid))) return Promise.resolve();
    const { save, listPaperIds: candidates } = paperSaveTarget(
      uid, paper, { interactionIdFor, libraryCopyFor, desktopNotes, saveStateFor }, startedAt,
    );
    const { identity, queue: key } = save;
    // A quick choice can arrive before the menu learns an older provider ID.
    // Join its lookup inside the queue so another press cannot overtake it.
    const checkPreviousSaves = async (store: NonNullable<typeof desktopNotes>) => {
      const preferred = interactionIdFor(paper) ?? paper.id;
      const check = await settleWithin(store.readPaper(paper, preferred), DEFAULT_READ_TIMEOUT_MS);
      if (!current() || check.status !== 'fulfilled') return;
      const owner = store.knownPaper(paper, preferred)?.organizer;
      if (!owner) return;
      if (!saveStateFor(save.bookmarkId).saved && saveStateFor(owner.savedId).saved) save.bookmarkId = owner.savedId;
      return { readLaterId: owner.readLaterId, listPaperIds: candidates(owner) };
    };
    if (desktopApp && destination && !saveOnly && uid) {
      const notice = pendingSaveNotice(identity, startedAt, `Saving to ${destination.listName}…`);
      return requests.after(key, async latest => {
        if (!current()) return;
        try {
          if (desktopNotes) {
            const previous = await checkPreviousSaves(desktopNotes);
            if (!current()) return;
            if (!previous) {
              notice.fail('Could not check previous saves');
              return;
            }
            const held = ownListsAreFresh(uid) && ownListsCache.get(uid)?.find(list => list.id === destination.listId);
            if (held && storedPaperIds(held, previous.listPaperIds).length) {
              notice.confirm(`Already in ${held.name || destination.listName}`, { unchanged: true });
              return;
            }
          }
          const id = save.bookmarkId;
          const alreadySaved = saveStateFor(id).saved;
          const result = await restoreSave(paper, id, { listId: destination.listId, listPaperIds: candidates }, saveSurface);
          if (!result || !current()) return;
          const { list, added } = result;
          const name = list.name || destination.listName;
          if (added) void markActivation();
          if (!added) {
            notice.confirm(`Already in ${name}`, { unchanged: true });
            return;
          }
          const undo = async (last: () => boolean) => {
            if (!current()) return;
            const listPaperIds = candidates();
            const held = !alreadySaved ? await readListsHoldingPaper(uid, listPaperIds) : null;
            if (!current()) return;
            await writeListMembership({ uid, paper, lists: [list], added: false, language });
            if (!current()) return;
            const onlyEntry = held?.length === 1 && held[0].id === list.id
              && !storedPaperIds(held[0], listPaperIds).some(stored => stored !== paper.id);
            if (!saveStateFor(id).readLater && onlyEntry) {
              try {
                await unmarkSaved(paper, { throwOnError: true, rollback: true, interactionId: id });
              } catch (error) {
                if (current()) await Promise.all([
                  markSaved(paper, { surface: saveSurface, restores: true, interactionId: id }),
                  writeListMembership({ uid, paper, lists: [list], added: true, language }),
                ]);
                throw error;
              }
            }
            if (current() && last()) toastForAccount(startedAt, 'Save undone', { type: 'success' });
          };
          notice.confirm(`Saved to ${name}`, {
            undo: latest() ? () => {
              if (!current()) return;
              requests.after(key, undo).catch(() => { if (current()) toastError('Could not undo this change', { startedAt }); });
            } : undefined,
          });
        } catch {
          if (current()) notice.fail('Could not save to this list');
        }
      }, { saveToList: true });
    }
    // Against what the button shows, a tap still waiting included.
    const removal: Removal = save.removal ??= { latest: startedAt };
    removal.latest = startedAt;
    // A profile's explicit Save command must never remove a named list
    // membership, even when another tap is still pending.
    const target = saveOnly || !(requests.wanted(key) ?? saveStateFor(save.bookmarkId).saved);
    // A tap made while an operation runs has rewritten the notice and runs
    // next: what that operation ends in is then not the reader's last word.
    const lastTap = () => removal.latest === startedAt;
    let noticeId: string | number | undefined;
    const dismissPress = () => {
      if (noticeId !== undefined) toast.dismiss(noticeId);
    };
    // Undo was pressed on this tap's "Removed" notice.
    let undoAsked = false;
    // The picker opened by this press may finish a newer save while the
    // original refusal waits behind it. Decide which result still holds then.
    const refused = (title: string) => {
      const report = () => {
        if (!current()) return;
        if (!isLatestSaveNotice(identity, noticeId)) {
          dismissPress();
          // A note can succeed while the bookmark that opened its picker failed.
          if (isLatestSaveNotice(identity, noticeId, { destinationsOnly: true })) toastError(title, { startedAt });
          return;
        }
        const options = { id: beginSaveNotice(identity) };
        if (desktopApp) toastError(title, { startedAt, ...options });
        else toast.error(title, options);
      };
      if (desktopApp) afterOverlaysSince(startedAt, report);
      else report();
    };
    // Resolves to the saved state the paper is left in, when that is known.
    const settled = requests.tap(key, target, async (wantSaved, from) => {
      // A tap queued behind another operation may outlive its account.
      if (!current()) return undefined;
      let readLaterId = save.bookmarkId;
      if (desktopApp && saveOnly && desktopNotes) {
        const previous = await checkPreviousSaves(desktopNotes);
        if (!current()) return undefined;
        if (!previous) {
          if (lastTap()) refused('Could not check previous saves');
          return undefined;
        }
        // Read later can live outside the library sample, under a different
        // ID from the bookmark held by a named list.
        readLaterId = previous.readLaterId;
        if (desktopNotes.snapshot().notes.get(readLaterId)?.readLater
          || previous.listPaperIds.some(alias => saveStateFor(alias).readLater)) {
          return from ?? saveStateFor(save.bookmarkId).saved;
        }
      }
      // It also runs from what that operation settled (`from`), which may
      // already be what it asked for.
      const id = save.bookmarkId;
      const savedNow = from ?? saveStateFor(id).saved;
      if (wantSaved === savedNow) {
        // A named list can already own the mark without putting this paper in Read later.
        if (wantSaved && !saveStateFor(readLaterId).readLater) {
          try {
            await toggleReadLater(paper, true, { throwOnError: true, interactionId: readLaterId });
          } catch {
            if (lastTap()) refused('Could not save to Read later');
          }
        }
        return savedNow;
      }
      removal.destinations = undefined;
      if (wantSaved) {
        try {
          await restoreSave(paper, id, { lists: [], readLater: true, readLaterId }, saveSurface, false, savedNow);
          if (!current()) return undefined;
          void markActivation();
          return true;
        } catch {
          if (lastTap()) refused('Could not save this paper');
          // A refused save takes its mark back (markThenConfirm).
          return false;
        }
      }
      try {
        const destinations = await unmarkThenConfirm({
          unmark: () => unmarkSaved(paper, { throwOnError: true, interactionId: id }),
          confirm: async () => {
            if (!current()) return null;
            // A note can say readLater:false while another provider ID holds the mark.
            let listPaperIds = candidates();
            let readLaterId = listPaperIds.find(key => saveStateFor(key).readLater) ?? id;
            let readLater = saveStateFor(readLaterId).readLater;
            if (desktopNotes && (readLater === undefined || (!readLater && listPaperIds.length > 1))) {
              await desktopNotes.readPaper(paper, id);
              if (!current()) return null;
              const owner = desktopNotes.knownPaper(paper, id)?.organizer;
              if (!owner) throw new Error('Could not check Read later');
              listPaperIds = candidates(owner);
              readLaterId = owner.readLaterId;
              readLater = desktopNotes.snapshot().notes.get(readLaterId)?.readLater;
            }
            const held = user ? await readListsHoldingPaper(user.uid, listPaperIds) : [];
            if (!current() || !held) return null;
            await writeSaveDestinations({
              previousReadLater: Boolean(readLater),
              nextReadLater: false,
              writeReadLater: async value => {
                if (current()) await toggleReadLater(paper, value, { throwOnError: true, interactionId: readLaterId });
              },
              writeLists: async () => {
                if (user && current()) await writeListMembership({ uid: user.uid, paper, lists: held, listPaperIds, added: false, language });
              },
            });
            return { lists: held, listPaperIds, readLater: Boolean(readLater), readLaterId };
          },
          // The removal did not stand: the save puts back what it took.
          restore: async () => {
            if (!current()) return;
            await markSaved(paper, { surface: saveSurface, restores: true, interactionId: id });
          },
          onRemoved: () => {
            if (current()) void trackEvent('save_change', { action: 'remove', surface: saveSurface, paper_id: paper.id });
          },
        });
        if (!current()) return undefined;
        if (!destinations) {
          removal.destinations = null;
          // A full page may hide more lists. Only a removal still wanted
          // needs the picker, and a later tap owns its own notice.
          dismissPress();
          if (lastTap() && !undoAsked && isLatestSaveNotice(identity, noticeId)) onSaveToList(paper, saveSurface);
          return true;
        }
        removal.destinations = destinations;
      } catch {
        if (!current()) return undefined;
        removal.destinations = null;
        // A queued save still ensures Read later and can open the picker.
        if (lastTap() && !undoAsked) refused('Could not remove this paper');
        else dismissPress();
        return true;
      }
      return current() ? false : undefined;
    });
    if (current()) {
      if (target) {
        const notice = savePressNotice(identity, {
          label: 'Add to list',
          onClick: () => { if (current()) onSaveToList(paper, saveSurface); },
        });
        noticeId = toastForAccount(startedAt, 'Saved to Read later', { type: 'success', ...notice });
      } else {
        noticeId = toastForAccount(startedAt, 'Removed from your saved papers', savePressNotice(identity, {
          label: 'Undo',
          // Behind the removal, which may not have run yet.
          onClick: () => {
            if (!current()) return;
            undoAsked = true;
            requests.after(key, async latest => {
              if (!current()) return;
              const { destinations } = removal;
              // A removal that did not stand left the paper saved, as it was.
              if (destinations === null) return;
              // No removal ran: this tap found the paper unsaved, the save
              // before it having been refused. Undo saves it as that would.
              try {
                await restoreSave(paper, save.bookmarkId, destinations ?? { lists: [], readLater: true }, saveSurface, Boolean(destinations));
                if (current() && latest()) toastForAccount(startedAt, 'Save undone', { type: 'success' });
              } catch {
                if (latest()) refused('Could not save this paper');
              }
            }).catch(console.error);
          },
        }));
      }
    }
    // The live notice keeps the removal it can undo after this queue drains.
    return settled.finally(() => {
      if (save.removal?.latest === startedAt) save.removal = undefined;
    });
  }, [desktopNotes, interactionIdFor, language, libraryCopyFor, markActivation, markSaved, onSaveToList, restoreSave, saveStateFor, surface, toggleReadLater, trackEvent, unmarkSaved, user]);

  return handleSaveToList;
}
