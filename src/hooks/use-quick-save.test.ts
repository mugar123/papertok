import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useContext, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { listenForToastEscape } from '../components/ui/toast.ts';
import { loadQuickSave, loadSaveToListModal } from '../../tests/dom/component-modules.ts';
import { renderFeed } from '../../tests/dom/render-feed.ts';
import type { Paper } from '../models/paper.ts';
import type { DesktopNotes } from '../services/desktop-paper-notes.ts';
import { mergeLibraryRecords } from '../context/library-entry.ts';
import { desktopPaperNotes, type StoredPaperNote } from '../utils/desktop-reading-cache.ts';
import { createEmptyInteractionProfile, recordInteractionEvent } from '../utils/interaction-profile.ts';
import { buildInteractionAliasIndex, interactionMarksOf, preferredSaveId, resolveInteractionId, saveIdentity, type InteractionIdFor } from '../utils/interaction-aliases.ts';
import type { OwnList } from '../utils/own-lists.ts';

const modules = await loadQuickSave();
const { useQuickSave, useRequestedSave, AuthContext, FeedContext, LanguageContext, AnalyticsContext, auth, saveStores } = modules;
// The component loader only declares named lists as explicit destinations.
type Destination = Parameters<ReturnType<typeof useQuickSave>>[2] | 'read-later';
type Save = (paper: Paper, surface?: string, destination?: Destination) => Promise<void>;
test.after(() => modules.close());

const user = { uid: 'reader', getIdToken: async () => '' };
const SAVED = 'Saved to Read later';
const REMOVED = 'Removed from your saved papers';

const wait = (ms: number) => act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
/** Lets Sonner draw a toast, which it adds on a timer. */
const tick = () => wait(60);

/** The notices on screen, newest first; one that is leaving no longer counts. */
function notices() {
  return [...document.querySelectorAll<HTMLElement>('[data-sonner-toast]')]
    .filter(notice => notice.dataset.removed !== 'true')
    .map(notice => notice.querySelector('[data-title]')?.textContent);
}

/** Waits for these to be the notices on screen: Sonner takes a toast away some animation frames after it is put away. */
async function shows(expected: string[], message?: string) {
  for (let waited = 0; waited < 2000 && JSON.stringify(notices()) !== JSON.stringify(expected); waited += 20) await wait(20);
  assert.deepEqual(notices(), expected, message);
}

/** Firestore as the Save button sees it: each write, and the read of the lists, waits for the test. */
function heldFirestore(lists: OwnList[] = []) {
  const waiting: Array<{ what: string; answer: () => void; refuse: () => void }> = [];
  const sent: string[] = [];
  const request = (what: string) => new Promise<void>((answer, refuse) => {
    sent.push(what);
    waiting.push({ what, answer, refuse: () => { refuse(new Error('permission-denied')); } });
  });
  saveStores.write = request;
  saveStores.holding = async () => { await request('lists read'); return lists; };
  saveStores.add = async listId => {
    const list = lists.find(candidate => candidate.id === listId);
    assert.ok(list);
    await request(`join ${list.id}`);
    return { list, added: true };
  };
  return {
    request,
    sent,
    waiting,
    /** Answers every request, those the answers set off included, and reports the notices seen on the way. */
    async answerAll() {
      const seen = [];
      while (waiting.length > 0) {
        waiting.shift()!.answer();
        await tick();
        seen.push(notices());
      }
      return seen;
    },
  };
}

/** Refuses the removal's first write, and answers the write that puts the saved mark back. */
async function refuseRemoval(firestore: ReturnType<typeof heldFirestore>) {
  firestore.waiting.splice(firestore.waiting.findIndex(request => request.what === 'saved mark off'), 1)[0].refuse();
  await tick();
  await firestore.answerAll();
}

/**
 * One card's Save button over a held Firestore, with the app's Toaster. The
 * saved mark changes at the write's start, as `feed-context.tsx` does it.
 */
async function renderSaveButton(t: TestContext, { paper, saved = false, readLater = saved, saveOnly = false, lists = [], desktopApp = false, holdLibraryRender = false, holdOwner = false, onPickList = () => {}, noticeTime }: {
  paper: Paper; saved?: boolean; readLater?: boolean; saveOnly?: boolean; lists?: OwnList[]; desktopApp?: boolean; holdLibraryRender?: boolean; holdOwner?: boolean; onPickList?: (paper: Paper) => void;
  /** How long a notice stays, in milliseconds, when not Sonner's four seconds. */
  noticeTime?: number;
}) {
  if (desktopApp) Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  auth.currentUser = user;
  modules.forgetAccountToasts(user.uid);
  const firestore = heldFirestore(lists);
  const organizer = { ids: [paper.id], savedId: paper.id, readLaterId: paper.id };
  let checked = false;
  const desktopNotes = holdOwner ? {
    knownPaper: () => checked ? { organizer } : undefined,
    snapshot: () => ({ notes: new Map([[paper.id, { readLater }]]) }),
    readPaper: async () => {
      if (checked) return;
      await firestore.request('check previous saves');
      checked = true;
    },
  } : undefined;
  t.after(async () => {
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    toast.dismiss();
    await tick();
    cleanup();
  });

  function SaveButton() {
    const save = useQuickSave(onPickList, 'feed') as Save;
    const requested = useRequestedSave(user.uid, paper.id);
    const { savedPaperIds } = useContext(FeedContext) as { savedPaperIds: Set<string> };
    return createElement('div', null,
      createElement('button', { 'aria-pressed': requested ?? savedPaperIds.has(paper.id), onClick: () => { void save(paper, 'feed', saveOnly ? 'read-later' : undefined); } }, 'Save'),
      ...lists.map(list => createElement('button', {
        key: list.id, onClick: () => { void save(paper, 'feed', { uid: user.uid, listId: list.id, listName: list.name! }); },
      }, list.name)));
  }
  function Screen() {
    const [marks, setMarks] = useState({ saved, readLater });
    const latest = useRef({ saved, readLater });
    const feed = {
      desktopNotes,
      saveStateFor: () => latest.current,
      savedPaperIds: new Set(marks.saved ? [paper.id] : []),
      personalLibrary: { [paper.id]: { readLater: marks.readLater } },
      interactionIdFor: (card: Paper) => card.id,
      markSaved: async () => { latest.current.saved = true; setMarks(now => ({ ...now, saved: true })); await firestore.request('saved mark on'); },
      unmarkSaved: async () => { latest.current.saved = false; setMarks(now => ({ ...now, saved: false })); await firestore.request('saved mark off'); },
      toggleReadLater: async (_paper: Paper, value: boolean) => {
        latest.current.readLater = value;
        if (!holdLibraryRender) setMarks(now => ({ ...now, readLater: value }));
        await firestore.request(`read later ${value ? 'on' : 'off'}`);
        return value;
      },
    };
    return createElement(AuthContext.Provider, { value: { user } },
      createElement(LanguageContext.Provider, { value: { language: 'en' } },
        createElement(AnalyticsContext.Provider, { value: { trackEvent: async () => true, markActivation: async () => false } },
          createElement(FeedContext.Provider, { value: feed }, createElement(SaveButton), createElement(Toaster, { duration: noticeTime })))));
  }
  render(createElement(Screen));
  const button = screen.getByText('Save');
  return {
    firestore,
    showsSaved: () => button.getAttribute('aria-pressed') === 'true',
    async press() {
      fireEvent.click(button);
      await tick();
    },
    async choose(name: string) {
      fireEvent.click(screen.getByRole('button', { name }));
      await tick();
    },
  };
}

test('two cards of one work, under different ids, never write its saved state at the same time', async t => {
  t.after(() => { toast.dismiss(); cleanup(); });
  auth.currentUser = user;
  // The arXiv card and the DOI card of the same work, recorded under one interaction document.
  const arxiv = { id: 'arxiv:2401.00001', title: 'A paper' } as Paper;
  const doi = { id: 'doi:10.1234/a-paper', title: 'A paper' } as Paper;
  const removals: Array<() => void> = [];
  const feed = {
    savedPaperIds: new Set(['W1']),
    saveStateFor: () => ({ saved: true, readLater: false }),
    personalLibrary: {},
    interactionIdFor: () => 'W1',
    // The saved mark's write, held until the test lets Firestore answer.
    unmarkSaved: () => new Promise<void>(resolve => { removals.push(resolve); }),
    markSaved: async () => {},
    toggleReadLater: async () => false,
  };
  function Cards() {
    const save = useQuickSave(() => {}, 'search');
    return createElement('div', null,
      createElement('button', { onClick: () => { void save(arxiv); } }, 'Save arXiv card'),
      createElement('button', { onClick: () => { void save(doi); } }, 'Save DOI card'));
  }
  render(createElement(AuthContext.Provider, { value: { user } },
    createElement(LanguageContext.Provider, { value: { language: 'en' } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: async () => true, markActivation: async () => false } },
        createElement(FeedContext.Provider, { value: feed }, createElement(Cards))))));

  await act(async () => {
    fireEvent.click(screen.getByText('Save arXiv card'));
    fireEvent.click(screen.getByText('Save DOI card'));
  });
  assert.equal(removals.length, 1, 'the second card waits for the first card’s write on the same document');
});

const openAlex = { id: 'openalex:W321', title: 'Two cards', doi: '10.1234/paired' };
const doiCard = { id: 'doi:10.1234/paired', title: 'Two cards' };

for (const [owner, separateNote] of [[openAlex.id, true], [openAlex.id, false], ['W321', false], ['https://openalex.org/W321', false]] as const) {
  test(`a DOI card shows the organizer’s confirmed bookmark at ${owner} outside the loaded sample${separateNote ? ' with a separate note' : ''}`, async t => {
    Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
    const previous = desktopPaperNotes.read('reader-1');
    t.after(() => {
      desktopPaperNotes.replace('reader-1', previous);
      Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    });
    const organizer = { ids: [doiCard.id, openAlex.id], savedId: owner, readLaterId: owner, checkedAt: Date.now() };
    const rows = new Map<string, StoredPaperNote>([
      [owner, { note: '', tags: [], saved: true, readLater: false, organizer: separateNote ? undefined : organizer }],
    ]);
    if (separateNote) rows.set(doiCard.id, { note: 'For Friday', tags: [], organizer });
    desktopPaperNotes.replace('reader-1', rows);
    const profile = createEmptyInteractionProfile();
    recordInteractionEvent(profile, { kind: 'save', paperId: owner });
    const view = await renderFeed({ profile: async () => ({
      status: 'loaded', profile, reads: 1, rebuilt: false, truncated: false, drift: null,
    }) });
    t.after(view.stop);
    view.showFeed(false);
    await waitFor(() => assert.equal(view.feed().savedMarksPending, false));
    const feed = view.feed() as ReturnType<typeof view.feed> & {
      desktopNotes: DesktopNotes; savedPaperIds: Set<string>; interactionIdFor: InteractionIdFor;
    };
    assert.equal(feed.desktopNotes?.knownPaper(doiCard, doiCard.id)?.organizer?.savedId, owner);
    assert.equal(feed.interactionIdFor(doiCard), doiCard.id);
    const marks = interactionMarksOf(doiCard, { liked: new Set(), saved: feed.savedPaperIds, read: new Set() }, feed.interactionIdFor);
    assert.equal(marks.isSaved, true);
    assert.equal(marks.isLiked, false);
  });
}

for (const [saved, liked] of [[openAlex, doiCard], [doiCard, openAlex]]) {
  test(`the bookmark under ${saved.id} shows on the liked card with only ${liked.id}`, async t => {
    Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
    t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
    const profile = createEmptyInteractionProfile();
    recordInteractionEvent(profile, { kind: 'like', paperId: liked.id });
    recordInteractionEvent(profile, { kind: 'save', paperId: saved.id });
    const view = await renderFeed({ profile: async () => ({
      status: 'loaded', profile, reads: 1, rebuilt: false, truncated: false, drift: null,
    }) });
    t.after(view.stop);
    view.showFeed(false);
    await waitFor(() => assert.equal(view.feed().savedMarksPending, false));
    const feed = () => view.feed() as ReturnType<typeof view.feed> & {
      desktopNotes: DesktopNotes; ensurePersonalLibrary: () => Promise<void>;
      interactionIdFor: Parameters<typeof interactionMarksOf>[2]; likedPaperIds: Set<string>; savedPaperIds: Set<string>;
    };
    const notes = feed().desktopNotes;
    assert.ok(notes);
    t.mock.method(notes, 'readLibrary', async () => ({ fromCache: false, records: [
      { id: liked.id, data: { liked: true, paper: liked } },
      { id: saved.id, data: { saved: true, paper: saved } },
    ] }));
    await act(() => feed().ensurePersonalLibrary());
    const { interactionIdFor, likedPaperIds, savedPaperIds } = feed();
    const sparse = { id: liked.id };
    const marks = interactionMarksOf(sparse, { liked: likedPaperIds, saved: savedPaperIds, read: new Set() }, interactionIdFor);
    assert.equal(marks.isLiked, true);
    assert.equal(marks.isSaved, true);
    assert.equal(interactionIdFor(sparse), liked.id);
    assert.equal(interactionIdFor(sparse, 'saved'), saved.id);
    const partial = { id: saved.id };
    assert.equal(saveIdentity(partial, interactionIdFor), saveIdentity(liked, interactionIdFor));
  });
}

async function pairedBookmarks(t: TestContext, partial: boolean) {
  auth.currentUser = user;
  modules.forgetAccountToasts(user.uid);
  const firestore = heldFirestore();
  t.after(() => { toast.dismiss(); cleanup(); });
  const stored = { id: 'openalex:W321', doi: '10.1234/paired', title: 'Two cards' } as Paper;
  const original = partial ? { id: stored.id, title: stored.title } as Paper : stored;
  const alias = { ...stored, id: 'doi:10.1234/paired' };
  const index = buildInteractionAliasIndex(partial ? [[stored.id, stored]] : [[stored.id, stored], [alias.id, alias]]);
  const likes = partial ? [] : [alias.id];
  const marks = { liked: new Set(likes), saved: new Set([original.id]), read: new Set<string>() };
  const interactionIdFor = (paper: Partial<Paper>) => resolveInteractionId(paper, index, id => id === stored.id || marks.liked.has(id));
  const feed = {
    interactionIdFor,
    saveStateFor: (id: string) => ({ saved: marks.saved.has(id), readLater: false }),
    markSaved: async (_paper: Paper, { interactionId }: { interactionId: string }) => {
      marks.saved.add(interactionId);
      await firestore.request('on ' + interactionId);
    },
    unmarkSaved: async (_paper: Paper, { interactionId }: { interactionId: string }) => {
      marks.saved.delete(interactionId);
      await firestore.request('off ' + interactionId);
    },
    toggleReadLater: async () => true,
  };
  function Card({ paper }: { paper: Paper }) {
    const save = useQuickSave(() => {}, 'feed');
    const state = interactionMarksOf(paper, marks, interactionIdFor);
    const requested = useRequestedSave(user.uid, state.saveIdentity);
    return createElement('button', {
      'aria-pressed': requested ?? state.isSaved, onClick: () => { void save(paper); },
    }, paper.id);
  }
  render(createElement(AuthContext, { value: { user } },
    createElement(LanguageContext, { value: { language: 'en' } },
      createElement(AnalyticsContext, { value: { trackEvent: async () => true, markActivation: async () => false } },
        createElement(FeedContext, { value: feed }, createElement(Card, { paper: alias }),
          createElement(Card, { paper: original }), createElement(Toaster))))));
  fireEvent.click(screen.getByText(original.id));
  await shows([REMOVED]);
  fireEvent.click(screen.getByText(alias.id));
  await shows([SAVED, REMOVED]);
  assert.deepEqual(firestore.sent, ['off openalex:W321']);
  assert.equal(screen.queryByRole('button', { name: 'Undo' }), null);
  assert.ok(screen.getByRole('button', { name: 'Add to list' }));
  assert.equal(screen.getByText(original.id).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.getByText(alias.id).getAttribute('aria-pressed'), 'true');
  await firestore.answerAll();
  assert.deepEqual(firestore.sent, ['off openalex:W321', 'lists read', 'saved copy', 'on openalex:W321']);
  assert.deepEqual([...marks.saved], [original.id]);
  assert.deepEqual([...marks.liked], likes);
}

test('a DOI like and an OpenAlex bookmark share one save queue and one active notice', t => pairedBookmarks(t, false));
test('a partial OpenAlex card and a DOI card sharing one document serialize writes and retire Undo', t => pairedBookmarks(t, true));

async function changingBookmark(t: TestContext) {
  auth.currentUser = user;
  modules.forgetAccountToasts(null);
  modules.forgetAccountToasts(user.uid);
  const firestore = heldFirestore();
  t.after(() => { toast.dismiss(); cleanup(); });
  const partial = { id: 'openalex:W321', title: 'Two cards' } as Paper;
  const full = { ...partial, doi: '10.1234/paired' };
  const doi = 'doi:10.1234/paired';
  const methods = { id: 'methods', name: 'Methods', paperIds: ['W9', doi] };
  saveStores.holding = async ids => {
    await firestore.request('lists read');
    return methods.paperIds.some(id => ids.includes(id)) ? [methods] : [];
  };
  const marks = { saved: new Set([partial.id]), later: new Set([partial.id]), liked: new Set([doi]) };
  const update = (ids: Set<string>, id: string, value: boolean) => {
    if (value) ids.add(id);
    else ids.delete(id);
    return firestore.request((ids === marks.later ? 'later ' : 'bookmark ') + value + ' ' + id);
  };
  function Card({ paper, copy }: { paper: Paper; copy: Paper }) {
    const index = buildInteractionAliasIndex([[partial.id, copy], [doi, { id: doi }]]);
    const interactionIdFor: InteractionIdFor = (item, purpose) => {
      const id = resolveInteractionId(item, index, key => key === partial.id || marks.liked.has(key));
      if (purpose === 'saveIdentity') return preferredSaveId(id === partial.id ? copy : undefined, id);
      return id;
    };
    const feed = {
      interactionIdFor,
      libraryCopyFor: (item: Paper) => item.id === partial.id ? { id: partial.id, paper: copy } : null,
      saveStateFor: (id: string) => ({ saved: marks.saved.has(id), readLater: marks.later.has(id) }),
      markSaved: (_paper: Paper, { interactionId }: { interactionId: string }) => update(marks.saved, interactionId, true),
      unmarkSaved: (_paper: Paper, { interactionId }: { interactionId: string }) => update(marks.saved, interactionId, false),
      toggleReadLater: (_paper: Paper, value: boolean, { interactionId }: { interactionId: string }) => update(marks.later, interactionId, value),
    };
    return createElement(FeedContext, { value: feed }, createElement(Bookmark, { paper, identity: saveIdentity(paper, interactionIdFor) }));
  }
  function Bookmark({ paper, identity }: { paper: Paper; identity: string }) {
    const save = useQuickSave(() => {}, 'feed');
    const requested = useRequestedSave(user.uid, identity);
    return createElement('button', {
      'aria-pressed': requested ?? marks.saved.has(paper.id), onClick: () => { void save(paper); },
    }, 'Bookmark');
  }
  const tree = (paper: Paper, copy: Paper) => createElement(AuthContext, { value: { user } },
    createElement(LanguageContext, { value: { language: 'en' } },
      createElement(AnalyticsContext, { value: { trackEvent: async () => true, markActivation: async () => false } },
        createElement(Card, { paper, copy }), createElement(Toaster))));
  const view = render(tree(partial, partial));
  const press = (paper = partial, copy = partial) => {
    view.rerender(tree(paper, copy));
    fireEvent.click(screen.getByText('Bookmark'));
  };
  return { firestore, marks, partial, full, press };
}

for (const change of ['richer card', 'partial card', 'richer library', 'liked DOI card'] as const) {
  test(`Read later and the active notice follow one held bookmark when a ${change} arrives`, async t => {
    const { firestore, marks, partial, full, press } = await changingBookmark(t);
    press(change === 'partial card' ? full : partial);
    await shows([REMOVED]);
    if (change === 'liked DOI card') press({ ...full, id: 'doi:10.1234/paired' }, full);
    else press(change === 'richer card' ? full : partial, change === 'richer library' ? full : partial);
    await shows([SAVED, REMOVED]);
    assert.deepEqual(firestore.sent, ['bookmark false openalex:W321']);
    assert.equal(screen.queryByRole('button', { name: 'Undo' }), null);
    assert.ok(screen.getByRole('button', { name: 'Add to list' }));
    assert.equal(screen.getByText('Bookmark').getAttribute('aria-pressed'), 'true');
    await firestore.answerAll();
    assert.deepEqual(firestore.sent, [
      'bookmark false openalex:W321', 'lists read', 'later false openalex:W321', 'lists left',
      'saved copy', 'bookmark true openalex:W321', 'later true openalex:W321',
    ]);
    assert.deepEqual([...marks.saved], [partial.id]);
    assert.deepEqual([...marks.later], [partial.id]);
    assert.deepEqual([...marks.liked], ['doi:10.1234/paired']);
  });
}

test('a partial card removes a DOI list entry known to the library and Undo restores it', async t => {
  const { firestore, partial, full, press } = await changingBookmark(t);
  press(partial, full);
  await firestore.answerAll();
  assert.ok(firestore.sent.includes('lists left'));
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  await firestore.answerAll();
  assert.ok(firestore.sent.includes('lists joined'));
});

test('a richer card retires the earlier Undo after the unmark has finished', async t => {
  const { firestore, full, press } = await changingBookmark(t);
  press();
  await firestore.answerAll();
  const stale = screen.getByRole('button', { name: 'Undo' });
  press(full);
  fireEvent.click(stale);
  await shows([SAVED, REMOVED]);
  assert.equal(screen.queryByRole('button', { name: 'Undo' }), null);
  await firestore.answerAll();
  assert.equal(firestore.sent.filter(item => item === 'saved copy').length, 1);
});

test('the same reader signing in again does not inherit a held bookmark or its list aliases', async t => {
  const { firestore, full, press } = await changingBookmark(t);
  press(full);
  await shows([REMOVED]);
  auth.currentUser = null;
  modules.forgetAccountToasts(null);
  auth.currentUser = { ...user };
  modules.forgetAccountToasts(user.uid);
  press();
  assert.deepEqual(firestore.sent, ['bookmark false openalex:W321', 'saved copy', 'bookmark true openalex:W321']);
  await firestore.answerAll();
  await shows([SAVED]);
  press();
  await firestore.answerAll();
  assert.ok(!firestore.sent.includes('lists left'));
});

test('a queued bookmark change updates an untouched card for the same interaction', async t => {
  auth.currentUser = user;
  modules.forgetAccountToasts(user.uid);
  const firestore = heldFirestore();
  t.after(() => { toast.dismiss(); cleanup(); });
  const original = { id: 'openalex:W321', doi: '10.1234/paired', title: 'Two cards' } as Paper;
  const alias = { ...original, id: 'doi:10.1234/paired' };
  const index = buildInteractionAliasIndex([[original.id, original]]);
  const interactionIdFor = (paper: Partial<Paper>) => resolveInteractionId(paper, index);
  const marks = { liked: new Set<string>(), saved: new Set<string>(), read: new Set<string>() };
  const feed = {
    interactionIdFor,
    saveStateFor: (id: string) => ({ saved: marks.saved.has(id), readLater: false }),
    markSaved: async () => { marks.saved.add(original.id); },
    toggleReadLater: async () => true,
  };
  function Card({ paper }: { paper: Paper }) {
    const save = useQuickSave(() => {}, 'feed');
    const state = interactionMarksOf(paper, marks, interactionIdFor);
    const requested = useRequestedSave(user.uid, state.saveIdentity);
    return createElement('button', {
      'aria-pressed': requested ?? state.isSaved, onClick: () => { void save(paper); },
    }, paper.id);
  }
  const cards = () => createElement(AuthContext, { value: { user } },
    createElement(LanguageContext, { value: { language: 'en' } },
      createElement(AnalyticsContext, { value: { trackEvent: async () => true, markActivation: async () => false } },
        createElement(FeedContext, { value: feed }, createElement(Card, { paper: alias }),
          createElement(Card, { paper: original }), createElement(Toaster)))));
  const view = render(cards());
  const first = screen.getByText(alias.id);
  const second = screen.getByText(original.id);
  fireEvent.click(first);
  view.rerender(cards());
  assert.equal(first.getAttribute('aria-pressed'), 'true');
  assert.equal(second.getAttribute('aria-pressed'), 'true');
  fireEvent.click(first);
  await shows([REMOVED, SAVED]);
  assert.equal(first.getAttribute('aria-pressed'), 'false');
  assert.equal(second.getAttribute('aria-pressed'), 'false');
  fireEvent.click(second);
  await shows([SAVED, REMOVED, SAVED]);
  assert.equal(first.getAttribute('aria-pressed'), 'true');
  assert.equal(second.getAttribute('aria-pressed'), 'true');
  await firestore.answerAll();
});

for (const rejected of [false, true]) {
  test(`a first bookmark appears on both cards before the stored copy ${rejected ? 'is refused' : 'resolves its alias'}`, async t => {
    auth.currentUser = user;
    modules.forgetAccountToasts(null);
    modules.forgetAccountToasts(user.uid);
    const firestore = heldFirestore();
    t.after(() => { toast.dismiss(); cleanup(); });
    const original = { id: 'openalex:W321', doi: '10.1234/paired', title: 'Two cards' } as Paper;
    const alias = { id: 'doi:10.1234/paired', title: original.title } as Paper;
    const marks = { liked: new Set<string>(), saved: new Set<string>(), read: new Set<string>() };
    let index = buildInteractionAliasIndex([]);
    const interactionIdFor = (paper: Partial<Paper>) => resolveInteractionId(paper, index);
    const feed = {
      interactionIdFor,
      saveStateFor: (id: string) => ({ saved: marks.saved.has(id), readLater: false }),
      markSaved: async () => {
        marks.saved.add(original.id);
        await firestore.request('bookmark');
        index = buildInteractionAliasIndex([[original.id, original]]);
      },
      unmarkSaved: async () => { marks.saved.delete(original.id); },
      toggleReadLater: async () => true,
    };
    function Card({ paper }: { paper: Paper }) {
      const save = useQuickSave(() => {}, 'feed');
      const state = interactionMarksOf(paper, marks, interactionIdFor);
      const requested = useRequestedSave(user.uid, state.saveIdentity);
      return createElement('button', {
        'aria-pressed': requested ?? state.isSaved, onClick: () => { void save(paper); },
      }, paper.id);
    }
    const cards = () => createElement(AuthContext, { value: { user } },
      createElement(LanguageContext, { value: { language: 'en' } },
        createElement(AnalyticsContext, { value: { trackEvent: async () => true, markActivation: async () => false } },
          createElement(FeedContext, { value: feed }, createElement(Card, { paper: original }),
            createElement(Card, { paper: alias }), createElement(Toaster)))));
    const view = render(cards());
    const shown = () => [alias, original].map(paper => screen.getByText(paper.id).getAttribute('aria-pressed'));
    fireEvent.click(screen.getByText(original.id));
    view.rerender(cards());
    await shows([SAVED]);
    assert.deepEqual(firestore.sent, ['saved copy', 'bookmark']);
    assert.deepEqual(shown(), ['true', 'true']);
    if (rejected) firestore.waiting.pop()!.refuse();
    await firestore.answerAll();
    await shows([rejected ? 'Could not save this paper' : SAVED]);
    assert.deepEqual(shown(), [String(!rejected), String(!rejected)]);
  });
}

for (const scenario of ['loaded', 'outside the sample', 'known only to the organizer'] as const) {
  test(`unsave and Undo target the Read later document on another ID with its record ${scenario}`, async t => {
    Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
    t.after(() => { toast.dismiss(); cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
    auth.currentUser = user;
    modules.forgetAccountToasts(null);
    modules.forgetAccountToasts(user.uid);
    const firestore = heldFirestore();
    const loaded = scenario === 'loaded';
    const cold = scenario === 'known only to the organizer';
    const paper = cold ? { id: 'doi:10.1234/paired', title: 'A paper' } as Paper
      : { id: 'W740000001', title: 'A paper', doi: '10.5555/qa-organizer' } as Paper;
    const otherId = cold ? 'openalex:W321' : 'doi:10.5555/qa-organizer';
    if (cold) saveStores.holding = async ids => {
      await firestore.request('lists read');
      return ids.includes(otherId) ? [{ id: 'methods', name: 'Methods', paperIds: ['W9', otherId] }] : [];
    };
    const empty = { personalLibrary: {}, libraryPapers: {} };
    const library = mergeLibraryRecords(empty, empty, [
      { id: paper.id, data: { note: 'For Friday', saved: true, paper } },
      ...(loaded ? [{ id: otherId, data: { readLater: true } }] : []),
    ], 'sample');
    const writes: [string, boolean][] = [];
    let saved = true;
    let checked = false;
    const feed = {
      interactionIdFor: () => paper.id,
      saveStateFor: (id: string) => ({ saved: id === paper.id && saved, readLater: library.personalLibrary[id]?.readLater }),
      markSaved: async () => { saved = true; },
      unmarkSaved: async () => { saved = false; },
      toggleReadLater: async (_paper: Paper, value: boolean, { interactionId }: { interactionId: string }) => {
        writes.push([interactionId, value]);
        library.personalLibrary[interactionId] = { paperId: interactionId, paper: {}, readLater: value };
      },
      desktopNotes: {
        readPaper: async () => { checked = true; },
        knownPaper: () => checked ? { organizer: { readLaterId: otherId } } : undefined,
        snapshot: () => ({ notes: new Map([[otherId, { readLater: true }]]) }),
      },
    };
    function Bookmark() {
      const save = useQuickSave(() => {}, 'feed');
      return createElement('button', { onClick: () => { void save(paper); } }, 'Toggle bookmark');
    }
    render(createElement(AuthContext, { value: { user } },
      createElement(LanguageContext, { value: { language: 'en' } },
        createElement(AnalyticsContext, { value: { trackEvent: async () => true, markActivation: async () => false } },
          createElement(FeedContext, { value: feed }, createElement(Bookmark), createElement(Toaster))))));
    fireEvent.click(screen.getByText('Toggle bookmark'));
    await shows([REMOVED]);
    await firestore.answerAll();
    assert.deepEqual(writes, [[otherId, false]]);
    assert.equal(checked, !loaded, 'a loaded Read later entry needs no extra lookup');
    if (cold) assert.deepEqual(firestore.sent, ['lists read', 'lists left']);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await firestore.answerAll();
    assert.deepEqual(writes, [[otherId, false], [otherId, true]]);
    if (cold) assert.deepEqual(firestore.sent, ['lists read', 'lists left', 'saved copy', 'lists joined']);
    assert.equal(saved, true);
    await shows(['Save undone']);
  });
}

test('a press as the notice of the press before it leaves gets a notice of its own, which stays', async t => {
  const paper = { id: 'leaving', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, noticeTime: 600 });

  await card.press();
  assert.deepEqual(notices(), [SAVED]);
  // Its time is up: Sonner keeps it mounted while it leaves, for 200 ms.
  while (!document.querySelector('[data-sonner-toast][data-removed="true"]')) await wait(10);
  await card.press();
  assert.deepEqual(notices(), [REMOVED]);
  await wait(250);
  assert.deepEqual(notices(), [REMOVED], 'it did not leave with the notice before it');
});

for (const undo of [true, false]) {
  test(`a refused ${undo ? 'Undo' : 'save'} stays visible when the original notice is leaving`, async t => {
    const paper = { id: `rejected-on-exit:${undo}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, saved: undo, desktopApp: true, noticeTime: undo ? undefined : 300 });
    await card.press();
    const notice = screen.getByText(undo ? REMOVED : SAVED).closest('li')!;
    if (undo) {
      await card.firestore.answerAll();
      fireEvent.click(screen.getByText('Undo'));
    }
    await waitFor(() => assert.equal(notice.dataset.removed, 'true'));
    card.firestore.waiting.find(request => request.what === 'saved mark on')!.refuse();
    await waitFor(() => assert.equal(notice.isConnected, false));
    await shows(['Could not save this paper']);
    assert.equal(card.showsSaved(), false);
  });
}

test('leaving the notification stack with Tab collapses it and resumes dismissal', async t => {
  const card = await renderSaveButton(t, { paper: { id: 'tab', title: 'Paper' } as Paper });
  t.after(listenForToastEscape(window));
  await card.press();
  await card.press();
  await shows([REMOVED, SAVED]);
  const save = screen.getByText('Save');
  save.focus();
  fireEvent.keyDown(document, { altKey: true, key: 't', code: 'KeyT' });
  const stack = document.querySelector<HTMLElement>('[data-sonner-toaster]')!;
  const entry = stack.querySelector<HTMLElement>('[data-sonner-toast]')!;
  assert.equal(document.activeElement, stack);
  act(() => entry.focus());
  assert.equal(entry.dataset.expanded, 'true', 'the stack stays open between notices');
  act(() => save.focus());
  assert.equal(entry.dataset.expanded, 'false');
  assert.equal(document.activeElement, save);
});

test('a press on a paper whose notice is behind a newer toast brings its notice to the front', async t => {
  const paper = { id: 'behind', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper });
  const front = () => document.querySelector('[data-sonner-toast][data-front="true"]:not([data-removed="true"]) [data-title]')?.textContent;

  await card.press();
  toast('Marked as read');
  await tick();
  assert.equal(front(), 'Marked as read');
  await card.press();
  await shows([REMOVED, 'Marked as read', SAVED]);
  assert.equal(front(), REMOVED, 'Sonner shows only the front toast of a stack in full');
});

for (const desktopApp of [false, true]) {
  const where = desktopApp ? 'in the Mac app' : 'on the web';

  test(`${where}, the notice says what each press asked for while Firestore has answered nothing`, async t => {
    const picked: Paper[] = [];
    const paper = { id: `press:${where}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp, onPickList: (chosen) => { picked.push(chosen); } });

    const entries = new Set<Element>();
    for (let press = 1; press <= 9; press += 1) {
      await card.press();
      const saving = press % 2 === 1;
      assert.equal(card.showsSaved(), saving, `press ${press}: the button`);
      const front = document.querySelector('[data-sonner-toast][data-front="true"]:not([data-removed="true"])');
      assert.ok(front && !entries.has(front), `press ${press} made a new notification`);
      entries.add(front);
      assert.equal(front.querySelector('[data-title]')?.textContent, saving ? SAVED : REMOVED);
      assert.deepEqual(notices().slice(0, Math.min(3, press)), Array.from({ length: Math.min(3, press) }, (_, index) => (press - index) % 2 === 1 ? SAVED : REMOVED));
      assert.equal(document.querySelectorAll('[data-sonner-toast] [data-button]').length, 1, 'earlier entries no longer offer an action');
    }
    assert.deepEqual(card.firestore.sent, ['saved copy', 'saved mark on'], 'one operation ran; the eight presses after it wait');

    const addToList = screen.getByText('Add to list');
    fireEvent.click(addToList);
    // Sonner leaves the button in place while the notice leaves.
    fireEvent.click(addToList);
    assert.deepEqual(picked, [paper], 'the picker opens on the press, before the write can resolve over another draft');
    await card.press();
    assert.equal(notices()[0], REMOVED, 'the notice whose action was pressed is leaving, and this press has its own');
    await card.firestore.answerAll();
    assert.deepEqual(picked, [paper], 'once');
    assert.equal(notices()[0], REMOVED);
  });

  test(`${where}, writes that settle after the presses add no notice`, async t => {
    const paper = { id: `settle:${where}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp });

    for (let press = 1; press <= 4; press += 1) await card.press();
    await shows([REMOVED, SAVED, REMOVED]);
    const afterLastPress = notices();
    const whileSettling = await card.firestore.answerAll();

    assert.equal(card.showsSaved(), false);
    assert.deepEqual(card.firestore.sent, ['saved copy', 'saved mark on', 'read later on', 'saved mark off', 'lists read', 'read later off'], 'the save, then one removal for the last press');
    for (const seen of whileSettling) assert.deepEqual(seen, afterLastPress, 'no notice appears or changes as the held writes are answered');
    assert.deepEqual(afterLastPress, [REMOVED, SAVED, REMOVED]);
  });

  test(`${where}, a refused save that a later press cancelled is not announced`, async t => {
    const paper = { id: `cancelled:${where}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp });

    await card.press();
    await card.press();
    card.firestore.waiting.find(request => request.what === 'saved mark on')!.refuse();
    await tick();

    assert.equal(card.showsSaved(), false);
    assert.deepEqual(notices(), [REMOVED, SAVED], 'the reader asked for the paper to be left unsaved, and it is');
  });

  test(`${where}, a save refused twice in a row of presses is announced once, in place of the notice`, async t => {
    const paper = { id: `refused:${where}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp });
    const refuseSave = async () => {
      card.firestore.waiting.find(request => request.what === 'saved mark on')!.refuse();
      card.firestore.waiting.length = 0;
      await tick();
    };

    await card.press();
    await card.press();
    await card.press();
    await refuseSave();
    assert.deepEqual(notices(), [SAVED, REMOVED, SAVED], 'the last press asked to save, and its own save is still to run');
    await refuseSave();
    await tick();

    assert.equal(card.showsSaved(), false);
    await shows(['Could not save this paper']);

    await card.press();
    await shows([SAVED], 'the next press puts the error away');
  });

  test(`${where}, a refused removal is announced in place of the notice, and leaves nothing for Undo to put back`, async t => {
    const paper = { id: `kept:${where}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp, saved: true, lists: [{ id: 'reading', name: 'Reading' }] });

    await card.press();
    await refuseRemoval(card.firestore);
    await shows(['Could not remove this paper']);
    assert.equal(card.showsSaved(), true);
  });

  test(`${where}, a removal refused after Undo was pressed is not announced: the paper stayed saved`, async t => {
    const paper = { id: `undone:${where}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp, saved: true, lists: [{ id: 'reading', name: 'Reading' }] });

    await card.press();
    fireEvent.click(screen.getByText('Undo'));
    await refuseRemoval(card.firestore);
    await shows([]);
    await tick();

    assert.equal(card.showsSaved(), true);
    assert.deepEqual(notices(), []);
    assert.deepEqual(card.firestore.sent, ['saved mark off', 'saved mark on'], 'the mark goes back on, and Undo writes nothing: Read later and the lists were never touched');
  });

  test(`${where}, a refused removal preserves the next save and its Add to list action`, async t => {
    const paper = { id: `back:${where}`, title: 'A paper' } as Paper;
    const picked: Paper[] = [];
    const card = await renderSaveButton(t, { paper, desktopApp, saved: true, onPickList: pickedPaper => picked.push(pickedPaper) });

    await card.press();
    await card.press();
    assert.deepEqual(notices(), [SAVED, REMOVED]);
    const add = screen.getByRole('button', { name: 'Add to list' });
    await refuseRemoval(card.firestore);
    await shows([SAVED]);
    assert.equal(card.showsSaved(), true);
    assert.ok(add === screen.getByRole('button', { name: 'Add to list' }));
    fireEvent.click(add);
    assert.deepEqual(picked, [paper]);
  });

  test(`${where}, a full page of lists cannot open a picker over the newer save`, async t => {
    const paper = { id: `full-page:${where}`, title: 'A paper' } as Paper;
    const picked: Paper[] = [];
    const card = await renderSaveButton(t, { paper, desktopApp, saved: true, onPickList: chosen => picked.push(chosen) });
    saveStores.holding = async () => { await card.firestore.request('lists read'); return null; };
    await card.press();
    await card.press();
    const add = screen.getByRole('button', { name: 'Add to list' });
    await card.firestore.answerAll();
    assert.deepEqual(picked, []);
    await shows([SAVED]);
    fireEvent.click(add);
    assert.deepEqual(picked, [paper]);
  });

  test(`${where}, Undo pressed before the removal is confirmed waits for it and puts back what it took`, async t => {
    const paper = { id: `undo:${where}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp, saved: true, lists: [{ id: 'reading', name: 'Reading' }] });

    await card.press();
    assert.deepEqual(notices(), [REMOVED]);
    fireEvent.click(screen.getByText('Undo'));
    await card.firestore.answerAll();

    assert.equal(card.showsSaved(), true);
    assert.deepEqual(card.firestore.sent, [
      'saved mark off', 'lists read', 'read later off', 'lists left',
      'saved copy', 'saved mark on', 'read later on', 'lists joined',
    ]);
    await shows(['Save undone']);
  });
}

test('a later tap keeps its own notice when Undo finishes', async t => {
  const paper = { id: 'later-tap', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, saved: true, desktopApp: true });
  await card.press();
  await card.firestore.answerAll();
  fireEvent.click(screen.getByText('Undo'));
  await card.press();
  await card.firestore.answerAll();
  assert.equal(card.showsSaved(), false);
  await shows([REMOVED]);
});

test('Undo after three quick presses still restores the original lists after their writes finish', async t => {
  const paper = { id: 'late-undo', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, saved: true, desktopApp: true, lists: [{ id: 'reading', name: 'Reading' }] });
  for (let press = 0; press < 3; press++) await card.press();
  await card.firestore.answerAll();
  assert.equal(card.showsSaved(), false);
  fireEvent.click(screen.getByText('Undo'));
  await card.firestore.answerAll();
  assert.equal(card.showsSaved(), true);
  assert.deepEqual(card.firestore.sent.slice(-4), ['saved copy', 'saved mark on', 'read later on', 'lists joined']);
  assert.equal(notices()[0], 'Save undone');
});

const reading = { id: 'reading', name: 'Reading' };
const methods = { id: 'methods', name: 'Methods' };

for (const answer of ['fresh', 'late', 'rejected', 'signed out'] as const) {
  test(`a named list waits for the bookmark owner before writing when its check is ${answer}`, async t => {
    Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
    t.after(() => { toast.dismiss(); cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
    auth.currentUser = user;
    modules.forgetAccountToasts(null);
    modules.forgetAccountToasts(user.uid);
    const firestore = heldFirestore([{ ...methods, paperIds: [] }]);
    const paper = { id: 'doi:10.1234/paired', title: 'Two cards' } as Paper;
    const savedId = 'openalex:W321';
    const saved = new Set([savedId]);
    let checked = answer === 'fresh';
    const feed = {
      interactionIdFor: () => paper.id,
      saveStateFor: (id: string) => ({ saved: saved.has(id), readLater: false }),
      markSaved: async (_paper: Paper, { interactionId }: { interactionId: string }) => { saved.add(interactionId); },
      desktopNotes: {
        knownPaper: () => checked ? { organizer: { savedId, readLaterId: savedId, ids: [paper.id], checkedAt: Date.now() } } : undefined,
        readPaper: async () => {
          if (checked) return;
          await firestore.request('check previous saves');
          checked = true;
        },
      },
    };
    function Choose() {
      const save = useQuickSave(() => {}, 'feed');
      return createElement('button', { onClick: () => { void save(paper, 'feed', {
        uid: user.uid, listId: methods.id, listName: methods.name,
      }); } }, methods.name);
    }
    render(createElement(AuthContext, { value: { user } },
      createElement(LanguageContext, { value: { language: 'en' } },
        createElement(AnalyticsContext, { value: { trackEvent: async () => true, markActivation: async () => false } },
          createElement(FeedContext, { value: feed }, createElement(Choose), createElement(Toaster))))));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: methods.name })); });
    if (answer !== 'fresh') {
      await shows(['Saving to Methods…']);
      assert.deepEqual(firestore.sent, ['check previous saves']);
      if (answer === 'signed out') {
        auth.currentUser = null;
        modules.forgetAccountToasts(null);
      }
      if (answer === 'rejected') firestore.waiting.shift()!.refuse();
    }
    await firestore.answerAll();
    if (answer === 'rejected' || answer === 'signed out') {
      await shows(answer === 'signed out' ? [] : ['Could not check previous saves']);
      assert.deepEqual(firestore.sent, ['check previous saves']);
      assert.deepEqual([...saved], [savedId]);
      return;
    }
    await shows(['Saved to Methods']);
    assert.deepEqual([...saved], [savedId]);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await firestore.answerAll();
    assert.deepEqual([...saved], [savedId]);
    assert.deepEqual(firestore.sent, [...(answer === 'late' ? ['check previous saves'] : []), 'saved copy', 'join methods', 'lists left']);
  });
}

test('choosing a list already holding a late Read later alias sends no writes', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  const picker = await loadSaveToListModal();
  t.after(async () => { toast.dismiss(); cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await picker.close(); });
  picker.auth.currentUser = user;
  picker.caches.rememberOwnLists(user.uid, [{ ...reading, paperIds: ['W79'] }]);
  const writes: string[] = [];
  picker.saveStores.write = async kind => { writes.push(kind); };
  picker.saveStores.add = async id => { writes.push(id); return { list: reading, added: true }; };
  const paper = { id: 'doi:10.5555/lookup', title: 'Two cards' } as Paper;
  const owner = { savedId: 'openalex:W42', readLaterId: 'openalex:W79', ids: [paper.id] };
  let release!: () => void;
  const lookup = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  let checked = false;
  const feed = {
    interactionIdFor: () => paper.id,
    saveStateFor: (id: string) => ({ saved: id === owner.savedId, readLater: false }),
    markSaved: async () => { writes.push('mark'); },
    desktopNotes: {
      knownPaper: () => checked ? { organizer: owner } : undefined,
      readPaper: async () => { await lookup; checked = true; },
    },
  };
  const contexts = picker.contexts;
  const { result } = renderHook(() => picker.useQuickSave(() => {}, 'feed'), {
    wrapper: ({ children }) => createElement(contexts.AuthContext, { value: { user } },
      createElement(contexts.LanguageContext, { value: { language: 'en' } },
        createElement(contexts.AnalyticsContext, { value: {} }, createElement(contexts.FeedContext, { value: feed }, children)))),
  });
  const choice = result.current(paper, 'feed', { uid: user.uid, listId: reading.id, listName: reading.name });
  assert.deepEqual(writes, []);
  release();
  await choice;
  const notice = toast.getToasts().at(-1);
  assert.ok(notice && 'title' in notice && notice.title === 'Already in Reading' && !notice.action);
  assert.deepEqual(writes, []);
});

test('a failed bookmark still reports after closing Add to list without saving', async t => {
  const paper = { id: 'cancelled-picker', title: 'A paper' } as Paper;
  let close!: () => void;
  const card = await renderSaveButton(t, { paper, desktopApp: true, onPickList: () => {
    close = modules.trackModalOverlay(document.createElement('div'))!;
  } });
  await card.press();
  fireEvent.click(screen.getByText('Add to list'));
  card.firestore.waiting.find(request => request.what === 'saved mark on')!.refuse();
  await tick();
  await card.firestore.answerAll();
  await shows([]);
  close();
  await shows(['Could not save this paper']);
});

test('a full page of lists cannot force the picker over a more recent named choice', async t => {
  const paper = { id: 'full-page-choice', title: 'A paper' } as Paper;
  const picked: Paper[] = [];
  const card = await renderSaveButton(t, { paper, desktopApp: true, saved: true, lists: [methods], onPickList: chosen => picked.push(chosen) });
  saveStores.holding = async () => null;
  await card.press();
  await card.choose('Methods');
  await card.firestore.answerAll();
  assert.deepEqual(picked, []);
  await shows(['Saved to Methods']);
  assert.ok(screen.getByRole('button', { name: 'Undo' }));
});

test('a full page of lists still opens the picker for an unresolved removal', async t => {
  const paper = { id: 'full-page-removal', title: 'A paper' } as Paper;
  const picked: Paper[] = [];
  const card = await renderSaveButton(t, { paper, desktopApp: true, saved: true, onPickList: chosen => picked.push(chosen) });
  saveStores.holding = async () => null;
  await card.press();
  await card.firestore.answerAll();
  assert.deepEqual(picked, [paper]);
  await shows([]);
});

for (const interruption of ['a new dialog', 'Escape']) {
  test(`a pending list choice keeps its confirmation and Undo after ${interruption}`, async t => {
    const paper = { id: `held-list:${interruption}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
    const stop = modules.listenForToastEscape(window);
    t.after(stop);
    await card.choose('Reading');
    const notice = screen.getByText('Saving to Reading…').closest('[data-sonner-toast]');
    const close = interruption === 'a new dialog' ? modules.trackModalOverlay(document.createElement('div')) : undefined;
    if (interruption === 'Escape') fireEvent.keyDown(document.body, { key: 'Escape' });
    await tick();
    await card.firestore.answerAll();
    close?.();
    assert.deepEqual(notices(), ['Saved to Reading']);
    const undo = screen.getByRole('button', { name: 'Undo' });
    assert.ok(undo.closest('[data-sonner-toast]') === notice);
    fireEvent.click(undo);
    await card.firestore.answerAll();
    assert.equal(card.showsSaved(), false);
    assert.equal(card.firestore.sent.filter(step => step === 'lists left').length, 1);
  });
}

test('a queued list choice cannot dismiss a later press on the bookmark', async t => {
  const paper = { id: 'queued-choice', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
  await card.press();
  await card.choose('Reading');
  const saving = screen.getByText('Saving to Reading…').closest('[data-sonner-toast]');
  await card.press();
  assert.equal(notices()[0], REMOVED);
  const undo = screen.getByRole('button', { name: 'Undo' });
  await card.firestore.answerAll();
  assert.ok(card.firestore.sent.includes('join reading'));
  assert.equal(card.showsSaved(), false);
  assert.deepEqual(notices(), [REMOVED, 'Saved to Reading', SAVED]);
  assert.ok(screen.getByText('Saved to Reading').closest('[data-sonner-toast]') === saving);
  assert.ok(undo.isConnected);
  assert.equal(screen.getAllByRole('button', { name: 'Undo' }).length, 1);
});

test('each quick list choice keeps its confirmation but only the latest can be undone, once', async t => {
  const paper = { id: 'named-choices', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading, methods] });
  await card.choose('Reading');
  await card.choose('Methods');
  await card.firestore.answerAll();
  await shows(['Saved to Methods', 'Saved to Reading']);
  const undo = screen.getByRole('button', { name: 'Undo' });
  fireEvent.click(undo);
  fireEvent.click(undo);
  await card.firestore.answerAll();
  assert.equal(card.firestore.sent.filter(step => step === 'lists left').length, 1);
  assert.equal(notices()[0], 'Save undone');
});

test('a later save keeps Add to list while an older list choice settles', async t => {
  const paper = { id: 'list-then-resave', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
  await card.choose('Reading');
  await card.press();
  await card.press();
  const action = screen.getByRole('button', { name: 'Add to list' });
  await card.firestore.answerAll();
  assert.equal(card.showsSaved(), true);
  assert.deepEqual(notices(), [SAVED, REMOVED, 'Saved to Reading']);
  assert.deepEqual(card.firestore.sent.filter(step => step.startsWith('read later')), ['read later on']);
  assert.equal(screen.queryByRole('button', { name: 'Undo' }), null);
  assert.ok(action.isConnected);
});

test('a queued save from a previous session never reverses the first press after signing back in', async t => {
  const paper = { id: 'same-reader', title: 'A paper' } as Paper;
  const previous = await renderSaveButton(t, { paper, saved: true, desktopApp: true });
  await previous.press();
  await previous.press();
  assert.equal(previous.showsSaved(), true);
  cleanup();
  auth.currentUser = null;
  modules.forgetAccountToasts(null);
  const current = await renderSaveButton(t, { paper, desktopApp: true });
  await current.press();
  assert.equal(current.showsSaved(), true);
  assert.deepEqual(current.firestore.sent, ['saved copy', 'saved mark on']);
  await current.firestore.answerAll();
  await previous.firestore.answerAll();
  assert.deepEqual(current.firestore.sent, ['saved copy', 'saved mark on', 'read later on']);
  assert.equal(current.showsSaved(), true);
  assert.deepEqual(notices(), [SAVED]);
});

test('an Undo from an alias cannot put a paper back into the list after a new save', async t => {
  t.after(() => { toast.dismiss(); cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  auth.currentUser = user;
  modules.forgetAccountToasts(user.uid);
  const firestore = heldFirestore();
  saveStores.holding = async ids => {
    await firestore.request('lists read');
    return ids.includes('W42') ? [{ ...reading, paperIds: ['W42'] }] : [];
  };
  const arxiv = { id: 'arxiv:2301.00024', title: 'A paper' } as Paper;
  const doi = { id: 'doi:10.1234/alias', title: 'A paper' } as Paper;
  let saved = true;
  let later = false;
  const feed = {
    interactionIdFor: () => 'W42',
    saveStateFor: () => ({ saved, readLater: later }),
    markSaved: async () => { saved = true; },
    unmarkSaved: async () => { saved = false; },
    toggleReadLater: async (_paper: Paper, target: boolean) => { later = target; },
  };
  function Cards() {
    const save = useQuickSave(() => {}, 'feed');
    return createElement('div', null, ...[arxiv, doi].map(paper => createElement('button', {
      key: paper.id, onClick: () => { void save(paper); },
    }, paper.id)), createElement(Toaster));
  }
  render(createElement(AuthContext, { value: { user } },
    createElement(LanguageContext, { value: { language: 'en' } },
      createElement(AnalyticsContext, { value: { trackEvent: async () => {}, markActivation: async () => {} } },
        createElement(FeedContext, { value: feed }, createElement(Cards))))));
  fireEvent.click(screen.getByText(doi.id));
  await tick();
  await firestore.answerAll();
  assert.deepEqual(firestore.sent, ['lists read', 'lists left']);
  const undo = screen.getByRole('button', { name: 'Undo' });
  fireEvent.click(screen.getByText(arxiv.id));
  fireEvent.click(undo);
  await tick();
  await firestore.answerAll();
  assert.equal(later, true);
  assert.ok(!firestore.sent.includes('lists joined'));
  assert.equal(screen.queryByRole('button', { name: 'Undo' }), null);
  assert.ok(screen.getByRole('button', { name: 'Add to list' }));
});

test('a late answer that the paper already belonged to the list updates only that choice', async t => {
  const paper = { id: 'existing-choice', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
  saveStores.add = async () => ({ list: reading, added: false });
  await card.choose('Reading');
  await card.press();
  await card.firestore.answerAll();
  assert.deepEqual(notices(), [REMOVED, 'Already in Reading']);
  const unchanged = toast.getToasts().find(entry => 'title' in entry && entry.title === 'Already in Reading');
  assert.ok(unchanged && 'title' in unchanged && unchanged.type === undefined, 'the finished choice has left the loading state');
  assert.equal(screen.getAllByRole('button', { name: 'Undo' }).length, 1);
});

test('a failed list choice leaves the following press and its action in front', async t => {
  const paper = { id: 'failed-choice', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
  saveStores.add = async () => { throw new Error('denied'); };
  await card.choose('Reading');
  await card.press();
  const undo = screen.getByRole('button', { name: 'Undo' });
  await card.firestore.answerAll();
  assert.deepEqual(notices(), [REMOVED, 'Could not save to this list']);
  assert.ok(undo.isConnected);
});

test('a refused earlier bookmark cannot clear the list chosen while that write was pending', async t => {
  const paper = { id: 'choice-after-refusal', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
  await card.press();
  await card.choose('Reading');
  const saving = screen.getByText('Saving to Reading…').closest('[data-sonner-toast]');
  card.firestore.waiting.find(request => request.what === 'saved mark on')!.refuse();
  await tick();
  await card.firestore.answerAll();
  assert.ok(card.firestore.sent.includes('join reading'));
  assert.equal(card.showsSaved(), true);
  assert.equal(notices()[0], 'Saved to Reading');
  assert.ok(screen.getByText('Saved to Reading').closest('[data-sonner-toast]') === saving);
  assert.ok(screen.getByRole('button', { name: 'Undo' }));
});

for (const holdOwner of [false, true]) {
  test(`an older list result stays behind later presses with a ${holdOwner ? 'delayed' : 'known'} bookmark owner`, async t => {
    const paper = { id: 'expired-choice', title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading], holdOwner });
    await card.choose('Reading');
    const shown = [card.showsSaved()];
    for (let press = 0; press < 3; press++) {
      await card.press();
      shown.push(card.showsSaved());
    }
    // Sonner withdraws an older choice immediately, then animates its exit on later frames.
    const before = toast.getToasts().map(notice => 'title' in notice && notice.title).reverse();
    const waiting = [...card.firestore.sent];
    await shows([REMOVED, SAVED, REMOVED]);
    const undo = screen.queryByRole('button', { name: 'Undo' });
    await card.firestore.answerAll();
    assert.deepEqual({ shown, before, saved: card.showsSaved() }, {
      shown: [true, false, true, false], before: [REMOVED, SAVED, REMOVED], saved: false,
    });
    if (holdOwner) assert.deepEqual(waiting, ['check previous saves']);
    assert.deepEqual(card.firestore.sent, [
      ...(holdOwner ? ['check previous saves'] : []),
      'saved copy', 'saved mark on', 'join reading', 'saved mark off', 'lists read', 'lists left',
    ]);
    assert.deepEqual(notices(), [REMOVED, SAVED, REMOVED]);
    assert.ok(undo?.isConnected);
  });
}

test('one press after a pending list choice removes it without adding Read later', async t => {
  const paper = { id: 'list-then-press', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading], holdOwner: true });
  await card.choose('Reading');
  assert.equal(card.showsSaved(), true);
  await card.press();
  assert.equal(card.showsSaved(), false);
  assert.equal(notices()[0], REMOVED);
  assert.deepEqual(card.firestore.sent, ['check previous saves']);
  await card.firestore.answerAll();
  assert.equal(card.showsSaved(), false);
  assert.deepEqual(card.firestore.sent, ['check previous saves', 'saved copy', 'saved mark on', 'join reading',
    'saved mark off', 'lists read', 'lists left']);
});

test('returning to the same account starts without a pending list check or its mark', async t => {
  const paper = { id: 'previous-list-check', title: 'A paper' } as Paper;
  const previous = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading], holdOwner: true });
  await previous.choose('Reading');
  assert.equal(previous.showsSaved(), true);
  cleanup();
  auth.currentUser = null;
  modules.forgetAccountToasts(null);
  const current = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading], holdOwner: true });
  assert.equal(current.showsSaved(), false);
  await current.choose('Reading');
  await previous.firestore.answerAll();
  assert.deepEqual(previous.firestore.sent, ['check previous saves']);
  assert.equal(current.showsSaved(), true);
  await current.firestore.answerAll();
  assert.equal(current.showsSaved(), true);
  assert.deepEqual(current.firestore.sent, ['check previous saves', 'saved copy', 'saved mark on', 'join reading']);
  await shows(['Saved to Reading']);
});

test('a refused previous-save check releases the bookmark for the next press', async t => {
  const paper = { id: 'refused-owner', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading], holdOwner: true });
  await card.choose('Reading');
  assert.equal(card.showsSaved(), true);
  assert.deepEqual(card.firestore.sent, ['check previous saves']);
  card.firestore.waiting.shift()!.refuse();
  await shows(['Could not check previous saves']);
  assert.equal(card.showsSaved(), false);
  await card.press();
  await card.firestore.answerAll();
  assert.equal(card.showsSaved(), true);
  assert.deepEqual(card.firestore.sent, ['check previous saves', 'saved copy', 'saved mark on', 'read later on']);
});

test('choosing a second list retires the first Undo before its button leaves the screen', async t => {
  const paper = { id: 'named-stale-action', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading, methods] });
  await card.choose('Reading');
  await card.firestore.answerAll();
  const old = screen.getByRole('button', { name: 'Undo' });
  fireEvent.click(screen.getByRole('button', { name: 'Methods' }));
  fireEvent.click(old);
  await card.firestore.answerAll();
  assert.ok(!card.firestore.sent.includes('lists left'));
  await shows(['Saved to Methods', 'Saved to Reading']);
});

test('a quick list choice cannot join the list after a sign-out, even if the same reader returns', async t => {
  const paper = { id: 'new-session', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
  await card.choose('Reading');
  auth.currentUser = null;
  modules.forgetAccountToasts(null);
  auth.currentUser = { ...user };
  modules.forgetAccountToasts(user.uid);
  await card.firestore.answerAll();
  assert.deepEqual(card.firestore.sent, ['saved copy', 'saved mark on']);
  assert.deepEqual(notices(), []);
});

test('a refused Undo of the only quick list addition restores the saved mark and list membership', async t => {
  const paper = { id: 'named-undo-refusal', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
  await card.choose('Reading');
  await card.firestore.answerAll();
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  for (const step of ['lists read', 'lists left']) {
    const request = card.firestore.waiting.shift();
    assert.equal(request?.what, step);
    request.answer();
    await tick();
  }
  assert.equal(card.firestore.waiting[0]?.what, 'saved mark off');
  await refuseRemoval(card.firestore);
  assert.equal(card.showsSaved(), true);
  assert.deepEqual(card.firestore.sent.slice(-2), ['saved mark on', 'lists joined']);
  await shows(['Could not undo this change']);
});

test('switching readers clears confirmations whose old Undo was already retired', async t => {
  const paper = { id: 'old-reader', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, lists: [reading] });
  await card.press();
  await card.press();
  auth.currentUser = { ...user, uid: 'another-reader' };
  modules.forgetAccountToasts('another-reader');
  await card.firestore.answerAll();
  await shows([]);
});

for (const saved of [false, true]) {
  test(`two quick presses starting ${saved ? 'saved' : 'unsaved'} restore Read later before the library renders`, async t => {
    const paper = { id: `before-render-${saved}`, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, saved, desktopApp: true, holdLibraryRender: true });
    await card.press();
    await card.press();
    await card.firestore.answerAll();
    assert.equal(card.showsSaved(), saved);
    assert.deepEqual(card.firestore.sent.filter(write => write.startsWith('read later')),
      saved ? ['read later off', 'read later on'] : ['read later on', 'read later off']);
  });
}

test('Save to Read later keeps existing list memberships across repeated presses', async t => {
  const paper = { id: 'existing-list-only', title: 'A paper' } as Paper;
  const card = await renderSaveButton(t, { paper, desktopApp: true, saved: true, readLater: false, saveOnly: true });
  await card.press();
  await card.press();
  await card.firestore.answerAll();
  await card.press();
  await card.firestore.answerAll();
  assert.equal(card.showsSaved(), true);
  assert.deepEqual(card.firestore.sent, ['read later on']);
  assert.ok(!notices().includes(REMOVED));
});

for (const scenario of ['known', 'late', 'cleared', 'previously unsaved'] as const) {
  test(`Save to Read later uses a ${scenario} DOI entry outside the library sample and removal clears it once`, async t => {
    Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
    t.after(() => { toast.dismiss(); cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
    auth.currentUser = user;
    modules.forgetAccountToasts(null);
    modules.forgetAccountToasts(user.uid);
    const savedId = 'W740000001';
    const doi = '10.5555/qa-organizer';
    const readLaterId = 'doi:' + doi;
    const hadBookmark = scenario !== 'previously unsaved';
    const paper = { id: scenario === 'known' || !hadBookmark ? savedId : readLaterId, doi, title: 'Two cards' } as Paper;
    const empty = { personalLibrary: {}, libraryPapers: {} };
    const library = mergeLibraryRecords(empty, empty, [
      { id: savedId, data: { note: 'For Friday', saved: hadBookmark, paper: { ...paper, id: savedId } } },
    ], 'sample');
    const organizer = { savedId, readLaterId, ids: [savedId, readLaterId] };
    let checked = scenario === 'known';
    let release!: () => void;
    const lookup = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    const saved = new Set(hadBookmark ? [savedId] : []);
    const later = new Set(scenario === 'known' || scenario === 'late' ? [readLaterId] : []);
    const writes: string[] = [];
    saveStores.write = async what => { writes.push(what); };
    saveStores.holding = async () => { writes.push('lists read'); return []; };
    const feed = {
      interactionIdFor: (card: Paper) => card.id,
      saveStateFor: (id: string) => ({ saved: saved.has(id), readLater: library.personalLibrary[id]?.readLater }),
      desktopNotes: {
        knownPaper: () => checked ? { organizer } : undefined,
        readPaper: async () => {
          if (!checked) await lookup;
          checked = true;
        },
        snapshot: () => ({ notes: new Map([[readLaterId, { readLater: later.has(readLaterId) }]]) }),
      },
      markSaved: async (_paper: Paper, { interactionId }: { interactionId: string }) => {
        saved.add(interactionId);
        writes.push('saved ' + interactionId);
      },
      unmarkSaved: async (_paper: Paper, { interactionId }: { interactionId: string }) => {
        saved.delete(interactionId);
        writes.push('removed ' + interactionId);
      },
      toggleReadLater: async (_paper: Paper, value: boolean, { interactionId }: { interactionId: string }) => {
        if (value) later.add(interactionId);
        else later.delete(interactionId);
        library.personalLibrary[interactionId] = { paperId: interactionId, paper: {}, readLater: value };
        writes.push(`later ${value} ${interactionId}`);
      },
    };
    const { result } = renderHook(() => useQuickSave(() => {}, 'explorer') as Save, {
      wrapper: ({ children }) => createElement(AuthContext, { value: { user } },
        createElement(LanguageContext, { value: { language: 'en' } },
          createElement(AnalyticsContext, { value: { trackEvent: async () => {}, markActivation: async () => {} } },
            createElement(FeedContext, { value: feed }, children)))),
    });
    const first = result.current(paper, 'explorer', 'read-later');
    const second = result.current(paper, 'explorer', 'read-later');
    const pending = [...writes];
    release();
    await Promise.all([first, second]);
    assert.deepEqual(pending, []);
    const expected = hadBookmark ? [] : ['saved copy', 'saved ' + savedId];
    if (!hadBookmark || scenario === 'cleared') expected.push('later true ' + readLaterId);
    assert.deepEqual(writes, expected);
    assert.deepEqual([...saved], [savedId]);
    assert.deepEqual([...later], [readLaterId]);
    writes.length = 0;
    await result.current(paper);
    assert.deepEqual(writes, ['removed ' + savedId, 'lists read', 'later false ' + readLaterId]);
    assert.equal(later.size, 0);
  });
}

for (const outcome of ['rejected', 'signed back in'] as const) {
  test(`Save to Read later stops without writing when ${outcome === 'rejected' ? 'the check fails' : 'the same reader signs back in'}`, async t => {
    const paper = { id: 'check-read-later-' + outcome, title: 'A paper' } as Paper;
    const card = await renderSaveButton(t, { paper, desktopApp: true, saveOnly: true, holdOwner: true });
    await card.press();
    assert.equal(card.showsSaved(), true);
    assert.deepEqual(card.firestore.sent, ['check previous saves']);
    if (outcome === 'rejected') {
      card.firestore.waiting.shift()!.refuse();
      await shows(['Could not check previous saves']);
    } else {
      auth.currentUser = null;
      modules.forgetAccountToasts(null);
      auth.currentUser = { ...user };
      modules.forgetAccountToasts(user.uid);
      await card.firestore.answerAll();
      await shows([]);
    }
    assert.equal(card.showsSaved(), false);
    assert.deepEqual(card.firestore.sent, ['check previous saves']);
    if (outcome === 'rejected') {
      await card.press();
      await card.firestore.answerAll();
      assert.deepEqual(card.firestore.sent, ['check previous saves', 'check previous saves', 'saved copy', 'saved mark on', 'read later on']);
      assert.equal(card.showsSaved(), true);
    }
  });
}
