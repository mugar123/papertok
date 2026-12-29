import '../../../tests/dom/dom-environment.ts';
import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { loadSaveToListModal } from '../../../tests/dom/component-modules.ts';
import type { OwnList } from '../../utils/own-lists.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';

test('saved destinations can be selected while the Mac is still checking the account', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Picker, contexts, warmup, device, auth, close } = await loadSaveToListModal();
  t.after(async () => { cleanup(); await close(); });
  const paper = { id: 'p1', title: 'A paper' };
  const open = (uid: string, lists: OwnList[] | null) => {
    const user = { uid, getIdToken: async () => '' };
    auth.currentUser = user;
    if (lists) device.saveStoredLists(uid, lists);
    warmup.hydrateAccountCaches(uid);
    void warmup.readAccountLists(uid, { readLists: () => new Promise(() => {}) });
    return render(createElement(contexts.AuthContext, { value: { user } },
      createElement(contexts.LanguageContext, { value: { language: 'en' } },
        createElement(contexts.AnalyticsContext, { value: {} },
          createElement(contexts.FeedContext, { value: {
            personalLibrary: {}, savedPaperIds: new Set([paper.id]), interactionIdFor: () => paper.id,
          } }, createElement(Picker, { paper, onClose() {} }))))));
  };

  const noLists = open('empty', []);
  assert.ok(screen.getByRole('button', { name: 'Read later' }));
  assert.equal(screen.queryByLabelText('Loading lists...'), null);
  noLists.unmount();

  const unknown = open('unknown', null);
  assert.ok(screen.getByLabelText('Loading lists...'));
  unknown.unmount();

  open('reader', [{ id: 'methods', name: 'Methods', paperIds: [] }]);
  assert.equal(screen.queryByText(/while checking for changes/), null);
  const list = screen.getByRole('checkbox', { name: /Methods/ });
  fireEvent.click(list);
  assert.equal(list.getAttribute('aria-checked'), 'true');
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  assert.equal(save.disabled, false, 'adding a list to an already-saved paper has no interaction write');
  const later = screen.getByRole('button', { name: 'Read later' });
  assert.equal(later.getAttribute('aria-pressed'), 'mixed');
  fireEvent.click(later);
  assert.equal(later.getAttribute('aria-pressed'), 'true');
  assert.equal(save.disabled, true, 'writing Read later must wait for the interaction owner');
});

/**
 * A stand-in for the Mac's note store (desktop-paper-notes.ts): a paper with
 * no note is known only once its own check has answered, which the test holds.
 */
function noteStore(known: Map<string, { note: string; tags: string[]; readLater?: boolean }>) {
  const listeners = new Set<() => void>();
  let snapshot = { notes: new Map() };
  const checks: { id: string; answer: () => void; refuse: (error: unknown) => void }[] = [];
  // One object per answer, as the store keeps its rows.
  const rows = new Map<string, object>();
  const record = (id: string, row: { note: string; tags: string[] }) => {
    if (!rows.has(id)) rows.set(id, { ...row, organizer: { ids: [id], checkedAt: Date.now(), savedId: id, readLaterId: id } });
    return rows.get(id);
  };
  return {
    checks,
    store: {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      snapshot: () => snapshot,
      idFor: (_paper: unknown, id: string) => id,
      knownPaper: (_paper: unknown, id: string) => (known.has(id) ? record(id, known.get(id)!) : undefined),
      readPaper: (_paper: unknown, id: string) => new Promise<void>((resolve, reject) => {
        checks.push({
          id,
          answer: () => {
            if (!known.has(id)) known.set(id, { note: '', tags: [] });
            snapshot = { notes: new Map(known) };
            listeners.forEach(listener => listener());
            resolve();
          },
          refuse: reject,
        });
      }),
    },
  };
}

async function openOnMac(t: import('node:test').TestContext, known: Map<string, { note: string; tags: string[]; readLater?: boolean }>, {
  withStore = true, notesOnly = false, writes = {}, liveMarks,
}: { withStore?: boolean; notesOnly?: boolean; writes?: object; liveMarks?: {
  saved: boolean; readLater: boolean; lists?: OwnList[]; write: (step: string) => Promise<void>; openFromBookmark?: boolean;
} } = {}) {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Picker, contexts, warmup, device, auth, saveStores, useQuickSave, caches, close } = await loadSaveToListModal();
  t.after(async () => { cleanup(); await close(); });
  const user = { uid: 'note-reader', getIdToken: async () => '' };
  auth.currentUser = user;
  device.saveStoredLists(user.uid, []);
  warmup.hydrateAccountCaches(user.uid);
  if (liveMarks) {
    await warmup.readAccountLists(user.uid, { readLists: async () => ({
      metadata: { fromCache: false, hasPendingWrites: false },
      forEach: visit => liveMarks.lists?.forEach(list => visit({ id: list.id, data: () => list })),
    }) });
    saveStores.write = liveMarks.write;
  } else void warmup.readAccountLists(user.uid, { readLists: () => new Promise(() => {}) });
  const notes = noteStore(known);
  const picker = createElement(Picker, { paper: { id: 'p1', title: 'A paper' }, notesOnly, onClose() {} });
  function Bookmark({ openPicker }: { openPicker: () => void }) {
    const save = useQuickSave(openPicker, 'feed');
    return createElement('button', { onClick: () => { void save(paperLegacyAdapter({ id: 'p1', title: 'A paper' })); } }, 'Toggle bookmark');
  }
  function Feed() {
    const [pickerOpen, setPickerOpen] = useState(!liveMarks?.openFromBookmark);
    const [saved, setSaved] = useState(liveMarks?.saved ?? false);
    const marked = useRef(saved);
    const [later, setLater] = useState(liveMarks?.readLater ?? false);
    const readLater = useRef(later);
    return createElement(contexts.FeedContext, { value: {
      personalLibrary: { p1: { readLater: later } }, savedPaperIds: new Set(saved ? ['p1'] : []),
      saveStateFor: () => ({ saved: marked.current, readLater: readLater.current }),
      interactionIdFor: (paper: { id: string }) => paper.id, desktopNotes: withStore ? notes.store : null,
      markSaved: async (_paper: unknown, options: { restores?: boolean }) => {
        if (marked.current) return;
        marked.current = true;
        setSaved(true);
        await liveMarks?.write(options.restores ? 'restore' : 'mark');
      },
      unmarkSaved: async (_paper: unknown, options: { rollback?: boolean }) => {
        if (!marked.current) return;
        marked.current = false;
        setSaved(false);
        await liveMarks?.write(options.rollback ? 'rollback' : 'unmark');
      },
      toggleReadLater: async (_paper: unknown, value: boolean) => {
        readLater.current = value;
        setLater(value);
        try {
          await liveMarks?.write(value ? 'add later' : 'remove later');
        } catch (error) {
          readLater.current = later;
          setLater(later);
          throw error;
        }
      },
      ...writes,
    } }, liveMarks && createElement('output', { 'aria-label': 'Bookmarked' }, saved ? 'Yes' : 'No'),
    liveMarks && createElement(Bookmark, { openPicker: () => setPickerOpen(true) }), pickerOpen && picker);
  }
  render(createElement(contexts.AuthContext, { value: { user } },
    createElement(contexts.LanguageContext, { value: { language: 'en' } },
      createElement(contexts.AnalyticsContext, { value: { trackEvent: async () => {}, markActivation: async () => {} } },
        createElement(Feed)))));
  const note = () => document.getElementById('save-modal-note') as HTMLTextAreaElement;
  const section = () => document.querySelector<HTMLElement>('section[aria-label="Note and tags"]')!;
  return { ...notes, note, section, saveStores, lists: () => caches.ownListsCache.get(user.uid) };
}

async function coldOrganizer(t: import('node:test').TestContext) {
  t.after(() => { toast.dismiss(); });
  render(createElement(Toaster));
  const savedId = 'doi:10.1234/paired';
  const readLaterId = 'openalex:W321';
  const writes: string[] = [];
  const { store, checks } = noteStore(new Map([[readLaterId, { note: '', tags: [], readLater: true }]]));
  const { lists } = await openOnMac(t, new Map(), {
    writes: {
      interactionIdFor: () => savedId, savedPaperIds: new Set([savedId]),
      desktopNotes: {
        ...store,
        knownPaper: (paper: unknown, id: string) => {
          const record = store.knownPaper(paper, id);
          if (record) return { ...record, organizer: { savedId, readLaterId, ids: [savedId] } };
        },
      },
    },
    liveMarks: {
      saved: true, readLater: false, lists: [{ id: 'methods', name: 'Methods', paperIds: ['W9', readLaterId] }],
      write: async step => { writes.push(step); },
    },
  });
  const methods = () => screen.getByRole('checkbox', { name: /Methods/ });
  return { methods, lists, checks, writes, readLaterId };
}

test('a delayed list check preserves the selection without adding a duplicate under the card ID', async t => {
  const { methods, lists, checks, writes, readLaterId } = await coldOrganizer(t);
  fireEvent.click(methods());
  assert.equal(methods().getAttribute('aria-checked'), 'true');
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  await act(async () => { fireEvent.click(save); });
  assert.deepEqual(writes, []);
  assert.ok(screen.getByText('Checking which lists contain this paper…'));
  await act(async () => { checks[0].answer(); });
  assert.equal(methods().getAttribute('aria-checked'), 'true');
  assert.equal(save.disabled, true);
  assert.deepEqual(lists()?.[0].paperIds, ['W9', readLaterId]);
  assert.deepEqual(writes, []);
  assert.equal(checks.length, 1);
});

test('a failed organizer lookup keeps a list choice for retry', async t => {
  const { methods, checks, writes } = await coldOrganizer(t);
  fireEvent.click(methods());
  await act(async () => { checks[0].refuse(new Error('Unavailable')); });
  assert.equal(methods().getAttribute('aria-checked'), 'true');
  assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled, true);
  assert.ok(screen.getByText('Could not check which lists contain this paper.'));
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await act(async () => { checks[1].answer(); });
  assert.equal(methods().getAttribute('aria-checked'), 'true');
  assert.deepEqual(writes, []);
});

test('a cold organizer reveals a list held under the Read later ID and Undo restores that ID', async t => {
  const { methods, lists, checks, readLaterId } = await coldOrganizer(t);
  assert.equal(methods().getAttribute('aria-checked'), 'false');
  await act(async () => { checks[0].answer(); });
  assert.equal(screen.getByRole('button', { name: 'Read later' }).getAttribute('aria-pressed'), 'true');
  assert.equal(methods().getAttribute('aria-checked'), 'true');
  fireEvent.click(methods());
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
  assert.deepEqual(lists()?.[0].paperIds, ['W9']);
  const undo = await screen.findByText('Undo');
  await act(async () => { fireEvent.click(undo); });
  assert.deepEqual(lists()?.[0].paperIds, ['W9', readLaterId]);
});

for (const readLater of [true, false]) {
  test(`the picker ${readLater ? 'removes' : 'adds'} Read later against its fresh result when the feed has an older value`, async t => {
    t.after(() => { toast.dismiss(); });
    render(createElement(Toaster));
    const writes: string[] = [];
    const { checks } = await openOnMac(t, new Map([['p1', { note: 'For Friday', tags: [], readLater }]]), { liveMarks: {
      saved: true, readLater: !readLater, lists: [{ id: 'methods', name: 'Methods', paperIds: ['p1'] }],
      write: async step => { writes.push(step); },
    } });
    await act(async () => { checks[0].answer(); });
    const later = screen.getByRole('button', { name: 'Read later' });
    assert.equal(later.getAttribute('aria-pressed'), String(readLater));
    fireEvent.click(later);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    assert.ok(writes.includes(readLater ? 'remove later' : 'add later'));
    await screen.findByText(readLater ? 'Removed from Read later' : 'Saved to Read later');
    const undo = await screen.findByText('Undo');
    await act(async () => { fireEvent.click(undo); });
    assert.equal(writes.at(-1), readLater ? 'add later' : 'remove later');
  });
}

for (const rejected of [false, true]) {
  test(`a picker save waits for the earlier bookmark removal to ${rejected ? 'fail' : 'finish'} and reads the resulting mark`, async t => {
    t.mock.method(console, 'error', () => {});
    t.after(() => { toast.dismiss(); });
    const writes: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    const { checks, saveStores } = await openOnMac(t, new Map([['p1', { note: '', tags: [] }]]), { liveMarks: {
      saved: true, readLater: false, lists: [{ id: 'methods', name: 'Methods', paperIds: [] }],
      write: async step => {
        writes.push(step);
        if (step === 'unmark') await held;
        if (rejected && (step === 'unmark' || step === 'lists joined')) throw new Error('Permission denied');
      },
    } });
    saveStores.holding = async () => {
      writes.push('lists read');
      return writes.includes('lists joined') ? [{ id: 'methods', name: 'Methods' }] : [];
    };
    await act(async () => { checks[0].answer(); });
    fireEvent.click(screen.getByText('Toggle bookmark'));
    fireEvent.click(screen.getByRole('checkbox', { name: /Methods/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Read later' }));
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
    await act(async () => { fireEvent.click(save); });
    assert.deepEqual(writes, ['unmark']);
    await act(async () => { release(); });
    assert.ok(writes.includes('lists joined'));
    assert.ok(!writes.includes('lists left'));
    assert.ok(!writes.includes('rollback'));
    assert.equal(screen.getByLabelText('Bookmarked').textContent, 'Yes');
    if (rejected) assert.equal(save.disabled, false);
    else {
      const notice = toast.getToasts().at(-1);
      assert.ok(notice && 'title' in notice && notice.title === 'Saved to Methods');
    }
  });
}

test('a later bookmark removal waits for the picker to roll back a refused destination', async t => {
  t.mock.method(console, 'error', () => {});
  t.after(() => { toast.dismiss(); });
  const writes: string[] = [];
  let refuse!: () => void;
  const pending = new Promise<void>(resolve => { refuse = resolve; });
  t.after(refuse);
  const { checks } = await openOnMac(t, new Map([['p1', { note: '', tags: [] }]]), { liveMarks: {
    saved: false, readLater: false,
    write: async step => {
      writes.push(step);
      if (step === 'add later') {
        await pending;
        throw new Error('Permission denied');
      }
    },
  } });
  await act(async () => { checks[0].answer(); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
  assert.deepEqual(writes, ['saved copy', 'mark', 'add later']);
  fireEvent.click(screen.getByText('Toggle bookmark'));
  await act(async () => { refuse(); });
  assert.deepEqual(writes, ['saved copy', 'mark', 'add later', 'rollback']);
  assert.equal(screen.getByLabelText('Bookmarked').textContent, 'No');
  const latest = toast.getToasts().at(-1);
  assert.ok(latest && 'title' in latest && latest.title === 'Removed from your saved papers');
});

for (const failing of ['add later', 'lists joined', 'unmark'] as const) {
  test(`the picker keeps a refused ${failing} change available for retry after the provider rerenders`, async t => {
    t.mock.method(console, 'error', () => {});
    t.after(() => { toast.dismiss(); });
    const saved = failing === 'unmark';
    const events: string[] = [];
    let allowed = false;
    const { checks } = await openOnMac(t, new Map([['p1', { note: '', tags: [] }]]), { liveMarks: {
      saved, readLater: saved, lists: [{ id: 'methods', name: 'Methods', paperIds: [] }],
      write: async step => {
        events.push(step);
        if (!allowed && step === failing) throw new Error('Permission denied');
      },
    } });
    await act(async () => { checks[0].answer(); });
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
    const later = screen.getByRole('button', { name: 'Read later' });
    if (failing === 'lists joined') fireEvent.click(screen.getByRole('checkbox', { name: /Methods/ }));
    if (failing !== 'add later') fireEvent.click(later);
    await act(async () => { fireEvent.click(save); });
    assert.ok(events.includes(failing));
    assert.equal(screen.getByLabelText('Bookmarked').textContent, saved ? 'Yes' : 'No');
    assert.equal(later.getAttribute('aria-pressed'), String(failing === 'add later'));
    assert.equal(save.disabled, false);
    assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Some changes could not be saved. Press Save to retry.']);
    allowed = true;
    await act(async () => { fireEvent.click(save); });
    assert.equal(events.filter(step => step === failing).length, 2);
    assert.equal(screen.getByLabelText('Bookmarked').textContent, saved ? 'No' : 'Yes');
    const title = saved ? 'Removed from Read later' : failing === 'lists joined' ? 'Saved to Methods' : 'Saved to Read later';
    assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), [title]);
  });
}

async function pickerBehindBookmark(t: import('node:test').TestContext) {
  t.after(() => { toast.dismiss(); });
  let release!: () => void;
  let reject!: (error: Error) => void;
  const held = new Promise<void>((resolve, refuse) => { release = resolve; reject = refuse; });
  t.after(release);
  const writes: string[] = [];
  const { checks, note } = await openOnMac(t, new Map([['p1', { note: '', tags: [] }]]), {
    liveMarks: {
      saved: false, readLater: false, openFromBookmark: true,
      lists: [{ id: 'methods', name: 'Methods', paperIds: [] }],
      write: async step => {
        writes.push(step);
        if (step === 'mark') await held;
      },
    },
    writes: { saveReadingMetadata: async (_paper: unknown, edit: { note: string }) => { writes.push(edit.note); } },
  });
  render(createElement(Toaster));
  fireEvent.click(screen.getByText('Toggle bookmark'));
  fireEvent.click(await screen.findByText('Add to list'));
  await screen.findByRole('dialog');
  await act(async () => { checks[0].answer(); });
  return { release, reject, writes, note, save: screen.getByRole('button', { name: 'Save' }) };
}

test('the picker locks the submitted fields and keeps focus on Save while the bookmark waits', async t => {
  const { release, writes, note, save } = await pickerBehindBookmark(t);
  const methods = screen.getByRole('checkbox', { name: /Methods/ });
  const tags = screen.getByLabelText('Tags');
  fireEvent.click(methods);
  fireEvent.click(save);
  assert.deepEqual(writes, ['saved copy', 'mark']);
  assert.ok(note().closest('[inert]'));
  assert.ok(tags.closest('[inert]'));
  assert.ok(methods.closest('[inert]'));
  assert.ok(document.activeElement === save);
  assert.equal(save.getAttribute('aria-busy'), 'true');
  await act(async () => { release(); });
  await screen.findByText('Saved to Methods');
  assert.ok(writes.includes('lists joined'));
});

test('saving only a note in Add to list still reports the earlier bookmark refusal', async t => {
  const { reject, writes, note, save } = await pickerBehindBookmark(t);
  fireEvent.change(note(), { target: { value: 'Compare the estimates' } });
  fireEvent.click(save);
  await act(async () => { reject(new Error('Permission denied')); });
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { hidden: true }), null));
  assert.equal(screen.getByLabelText('Bookmarked').textContent, 'No');
  assert.deepEqual(writes, ['saved copy', 'mark', 'rollback', 'Compare the estimates']);
  await screen.findByText('Could not save this paper');
  assert.ok(screen.getByText('Changes saved'));
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => assert.equal(writes.at(-1), ''));
});

test('a successful picker save supersedes a bookmark failure held behind that picker', async t => {
  t.mock.method(console, 'error', () => {});
  t.after(() => { toast.dismiss(); });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  let first = true;
  const { checks } = await openOnMac(t, new Map([['p1', { note: '', tags: [] }]]), { liveMarks: {
    saved: false, readLater: false, openFromBookmark: true,
    write: async step => {
      if (step === 'mark' && first) {
        first = false;
        await pending;
        throw new Error('Permission denied');
      }
    },
  } });
  render(createElement(Toaster));
  fireEvent.click(screen.getByText('Toggle bookmark'));
  fireEvent.click(await screen.findByText('Add to list'));
  await screen.findByRole('dialog');
  await act(async () => { checks[0].answer(); release(); });
  assert.equal(screen.getByLabelText('Bookmarked').textContent, 'No');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { hidden: true }), null));
  assert.equal(screen.getByLabelText('Bookmarked').textContent, 'Yes');
  assert.deepEqual(toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []), ['Saved to Read later']);
});

test('a successful named destination keeps its mark while a refused Read later addition can be retried', async t => {
  t.mock.method(console, 'error', () => {});
  t.after(() => { toast.dismiss(); });
  const events: string[] = [];
  let allowed = false;
  render(createElement(Toaster));
  const { checks } = await openOnMac(t, new Map([['p1', { note: '', tags: [] }]]), { liveMarks: {
    saved: false, readLater: false, lists: [{ id: 'methods', name: 'Methods', paperIds: [] }],
    write: async step => {
      events.push(step);
      if (!allowed && step === 'add later') throw new Error('Permission denied');
    },
  } });
  await act(async () => { checks[0].answer(); });
  fireEvent.click(screen.getByRole('checkbox', { name: /Methods/ }));
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  await act(async () => { fireEvent.click(save); });
  assert.ok(events.includes('lists joined'));
  assert.ok(!events.includes('rollback'));
  assert.equal(screen.getByLabelText('Bookmarked').textContent, 'Yes');
  assert.equal(screen.getByRole('button', { name: 'Read later' }).getAttribute('aria-pressed'), 'true');
  allowed = true;
  await act(async () => { fireEvent.click(save); });
  assert.equal(events.filter(step => step === 'add later').length, 2);
  assert.equal(events.filter(step => step === 'lists joined').length, 1, 'a successful list write already changed the cache');
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Saved to Read later and Methods']);
  const undo = await screen.findByText('Undo');
  await act(async () => { fireEvent.click(undo); });
  assert.deepEqual(events.slice(-3), ['lists left', 'remove later', 'rollback']);
  assert.equal(screen.getByLabelText('Bookmarked').textContent, 'No');
});

test('changing a list after a partial save excludes the reversed choice from Undo and keeps an existing bookmark', async t => {
  t.mock.method(console, 'error', () => {});
  t.after(() => { toast.dismiss(); });
  const events: string[] = [];
  render(createElement(Toaster));
  const { checks } = await openOnMac(t, new Map([['p1', { note: '', tags: [] }]]), { liveMarks: {
    saved: true, readLater: false, lists: [
      { id: 'existing', name: 'Existing', paperIds: ['p1'] },
      { id: 'methods', name: 'Methods', paperIds: [] },
    ],
    write: async step => {
      if (step === 'add later' && !events.includes(step)) {
        events.push(step);
        throw new Error('Permission denied');
      }
      events.push(step);
    },
  } });
  await act(async () => { checks[0].answer(); });
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  const methods = screen.getByRole('checkbox', { name: /Methods/ });
  fireEvent.click(methods);
  fireEvent.click(screen.getByRole('button', { name: 'Read later' }));
  await act(async () => { fireEvent.click(save); });
  assert.ok(events.includes('lists joined'));
  fireEvent.click(methods);
  assert.equal(methods.getAttribute('aria-checked'), 'false');
  await act(async () => { fireEvent.click(save); });
  assert.equal(events.filter(step => step === 'lists left').length, 1);
  assert.deepEqual(toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []), ['Saved to Read later']);
  const undo = await screen.findByText('Undo');
  const beforeUndo = events.length;
  await act(async () => { fireEvent.click(undo); });
  assert.deepEqual(events.slice(beforeUndo), ['remove later']);
  assert.equal(screen.getByLabelText('Bookmarked').textContent, 'Yes');
});

test('a refused saved mark restores the bookmark and leaves Save available for retry', async t => {
  t.mock.method(console, 'error', () => {});
  t.after(() => { toast.dismiss(); });
  const savedPaperIds = new Set<string>();
  const events: string[] = [];
  let allowed = false;
  const { checks, saveStores } = await openOnMac(t, new Map([['p1', { note: '', tags: [] }]]), { writes: {
    savedPaperIds,
    markSaved: async () => {
      events.push('mark');
      savedPaperIds.add('p1');
      if (!allowed) throw new Error('Permission denied');
    },
    unmarkSaved: async (_paper: unknown, options: { rollback?: boolean; interactionId?: string }) => {
      if (options.rollback && options.interactionId === 'p1') savedPaperIds.delete('p1');
      events.push('rollback');
    },
    toggleReadLater: async () => { events.push('read later'); },
  } });
  saveStores.write = async step => { events.push(step); };
  await act(async () => { checks[0].answer(); });
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  await act(async () => { fireEvent.click(save); });
  assert.deepEqual(events, ['saved copy', 'mark', 'rollback']);
  assert.equal(savedPaperIds.has('p1'), false);
  assert.equal(save.disabled, false);
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Some changes could not be saved. Press Save to retry.']);
  allowed = true;
  await act(async () => { fireEvent.click(save); });
  assert.deepEqual(events, ['saved copy', 'mark', 'rollback', 'saved copy', 'mark', 'read later']);
  assert.equal(savedPaperIds.has('p1'), true);
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Saved to Read later']);
});

test('the Mac note editor shows its heading and fields together while the note loads', async t => {
  const { checks, note, section } = await openOnMac(t, new Map(), { notesOnly: true });
  const title = screen.getByRole('heading', { name: /Note and tags/ });
  assert.equal(section().getAttribute('aria-busy'), 'true');
  assert.ok(note().readOnly);
  assert.ok(screen.getByLabelText('Tags'));
  await act(async () => { checks[0].answer(); });
  assert.equal(screen.getByRole('heading', { name: /Note and tags/ }), title);
  assert.equal(note().readOnly, false);
});

test('on the Mac, a paper whose note is still being checked opens without a loading line, its fields busy and claiming nothing', async t => {
  const { checks, note, section } = await openOnMac(t, new Map());
  // The first render, before the check answers.
  assert.equal(Boolean(screen.queryByText(/Loading this paper’s note and tags/)), false);
  assert.equal(section().getAttribute('aria-busy'), 'true');
  assert.equal(note().readOnly, true);
  assert.equal(note().getAttribute('placeholder'), null, 'an empty placeholder would say there is no note');
  assert.equal(screen.getByLabelText('Tags').getAttribute('placeholder'), null);

  await act(async () => { checks[0].answer(); });
  assert.equal(section().getAttribute('aria-busy'), null);
  assert.equal(note().readOnly, false);
  assert.ok(note().getAttribute('placeholder'));
});

test('on the Mac, a paper whose note is known opens with it, editable and not busy', async t => {
  const { note, section } = await openOnMac(t, new Map([['p1', { note: 'Check the priors', tags: ['bayes'] }]]));
  assert.equal(note().value, 'Check the priors');
  assert.equal(note().readOnly, false);
  assert.equal(section().getAttribute('aria-busy'), null);
  assert.ok(screen.getByLabelText('Remove bayes'));
});

test('on the Mac, a failed check says so with Retry, and Retry checks again', async t => {
  const { checks } = await openOnMac(t, new Map());
  await act(async () => { checks[0].refuse(new Error('unavailable')); });
  assert.ok(screen.getByText('Could not load this paper’s note and tags.'));
  fireEvent.click(screen.getByText('Retry'));
  assert.equal(checks.length, 2);
  await act(async () => { checks[1].answer(); });
  assert.equal(Boolean(screen.queryByText('Could not load this paper’s note and tags.')), false);
});

test('on the Mac, a slow check speaks only while it keeps the fields locked', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const known = await openOnMac(t, new Map([['p1', { note: 'Known', tags: [] }]]));
  await act(async () => { t.mock.timers.tick(6_000); });
  assert.equal(Boolean(screen.queryByText(/Still checking/)), false, 'a known note is revalidated quietly');
  assert.equal(Boolean(screen.queryByText('Retry')), false);
  cleanup();
  known.checks[0].answer();

  await openOnMac(t, new Map());
  await act(async () => { t.mock.timers.tick(6_000); });
  assert.ok(screen.getByText(/Still checking this paper’s note and tags/));
});

test('on the Mac, a reader without a note store is told the check failed instead of waiting for ever', async t => {
  const { section } = await openOnMac(t, new Map(), { withStore: false });
  assert.ok(screen.getByText('Could not load this paper’s note and tags.'));
  assert.equal(Boolean(screen.queryByText('Retry')), false, 'nothing could answer a retry');
  assert.equal(section().getAttribute('aria-busy'), 'true', 'the fields still wait: nothing is known about the note');
});

/** The organizer's New list writes through Firestore; the test holds each reply. */
async function holdListWrites(t: import('node:test').TestContext) {
  const sdk = import.meta.resolve('firebase/firestore');
  const store = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const doc = () => ({});
    export const driver = {};
    export const setDoc = (_, list) => driver.create(list);
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: store, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { driver }: { driver: { create: (list: OwnList) => Promise<void> } } = await import(store);
  const writes: { list: OwnList; land: () => void; refuse: () => void }[] = [];
  driver.create = list => new Promise<void>((land, reject) => {
    writes.push({ list, land, refuse: () => reject(new Error('Refused')) });
  });
  return writes;
}

const newListWindow = () => screen.queryByRole('dialog', { name: 'New list' });

test('on the Mac, New list in the organizer opens the My lists window over it and every way out returns to the organizer', async t => {
  const { note } = await openOnMac(t, new Map([['p1', { note: 'Methods', tags: [] }]]));
  const open = screen.getByRole('button', { name: 'Create a new list' });
  fireEvent.change(note(), { target: { value: 'Compare both instruments' } });
  const organizer = screen.getByRole('dialog', { name: 'Save and organize' });
  const body = screen.getByRole('region', { name: 'Save to' }).parentElement!;
  body.scrollTop = 137;

  const leave = {
    Cancel: () => fireEvent.click(within(newListWindow()!).getByRole('button', { name: 'Cancel' }), { detail: 1 }),
    Close: () => fireEvent.click(within(newListWindow()!).getByRole('button', { name: 'Close' }), { detail: 1 }),
    Escape: () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }),
  };
  for (const [way, press] of Object.entries(leave)) {
    open.focus();
    fireEvent.click(open, { detail: 1 });
    const form = within(await screen.findByRole('dialog', { name: 'New list' }));
    const name = form.getByRole<HTMLInputElement>('textbox', { name: 'Name' });
    await waitFor(() => assert.ok(document.activeElement === name, 'the window opens on the name'));
    assert.ok(newListWindow() !== organizer, 'a window of its own');
    assert.ok(organizer.isConnected, 'the organizer stays behind it');
    assert.equal(name.value, '', 'each opening starts a new form');
    assert.equal(form.getByRole('radio', { name: 'Private' }).getAttribute('aria-checked'), 'true');
    assert.equal(form.queryByRole('button', { name: 'Back' }), null);
    // The folder preview is the My lists window's own.
    fireEvent.change(name, { target: { value: 'Abandoned name' } });
    assert.ok(form.getByText('Abandoned name'));
    fireEvent.click(form.getByRole('radio', { name: 'Public' }));

    press();
    await waitFor(() => assert.equal(newListWindow(), null, `${way} closes the form`));
    await waitFor(() => assert.ok(document.activeElement === open, `${way} returns focus to the button`));
    assert.ok(screen.getByRole('dialog', { name: 'Save and organize' }) === organizer);
    assert.equal(screen.queryByText('You have unsaved changes.'), null, `${way} asks nothing about the organizer`);
    assert.equal(note().value, 'Compare both instruments');
    assert.equal(body.scrollTop, 137);
  }
});

test('on the Mac, a list created from the organizer is ticked for Save, and a refused one stays in its form', async t => {
  t.mock.method(console, 'error', () => {});
  t.after(() => { toast.dismiss(); });
  const writes = await holdListWrites(t);
  const { lists } = await openOnMac(t, new Map());
  const open = screen.getByRole('button', { name: 'Create a new list' });
  open.focus();
  fireEvent.click(open, { detail: 1 });
  const form = within(await screen.findByRole('dialog', { name: 'New list' }));
  fireEvent.change(form.getByRole('textbox', { name: 'Name' }), { target: { value: 'Thesis reading' } });
  fireEvent.click(form.getByRole('button', { name: 'Create' }));
  await waitFor(() => assert.equal(writes.length, 1));

  fireEvent.keyDown(form.getByRole('textbox', { name: 'Name' }), { key: 'Escape' });
  assert.ok(newListWindow(), 'Escape waits for the write');
  await act(async () => { writes[0].refuse(); });
  assert.ok(form.getByRole('alert'));
  assert.equal(form.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).value, 'Thesis reading');

  fireEvent.click(form.getByRole('button', { name: 'Create' }));
  await waitFor(() => assert.equal(writes.length, 2));
  assert.deepEqual(writes[1].list.paperIds, [], 'the paper joins the list on Save');
  await act(async () => { writes[1].land(); });
  await waitFor(() => assert.equal(newListWindow(), null));
  const row = screen.getByRole('checkbox', { name: /Thesis reading/ });
  assert.equal(row.getAttribute('aria-checked'), 'true');
  await waitFor(() => assert.ok(document.activeElement === open));
  assert.deepEqual(lists()?.map(list => list.name), ['Thesis reading']);
});

test('a picker removal keeps the stored DOI from the library through retry and Undo on a partial card', async t => {
  t.mock.method(console, 'error', () => {});
  t.after(() => { toast.dismiss(); });
  render(createElement(Toaster));
  let refused = false;
  const { checks, lists } = await openOnMac(t, new Map([['W42', { note: '', tags: [] }]]), {
    writes: {
      interactionIdFor: () => 'W42', savedPaperIds: new Set(['W42']),
      libraryCopyFor: () => ({ id: 'W42', paper: { id: 'W42', doi: '10.1234/paired' } }),
    },
    liveMarks: {
      saved: true, readLater: false, lists: [{ id: 'methods', name: 'Methods', paperIds: ['W7', 'doi:10.1234/paired'] }],
      write: async step => {
        if (step === 'add later' && !refused) {
          refused = true;
          throw new Error('Permission denied');
        }
      },
    },
  });
  await act(async () => { checks[0].answer(); });
  const methods = screen.getByRole('checkbox', { name: /Methods/ });
  assert.equal(methods.getAttribute('aria-checked'), 'true');
  assert.ok(screen.getByRole('checkbox', { name: /Methods\s*2/ }));
  fireEvent.click(methods);
  assert.ok(screen.getByRole('checkbox', { name: /Methods\s*1/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Read later' }));
  const save = screen.getByRole('button', { name: 'Save' });
  await act(async () => { fireEvent.click(save); });
  assert.ok(refused);
  assert.deepEqual(lists()?.[0].paperIds, ['W7']);
  await act(async () => { fireEvent.click(save); });
  const undo = await screen.findByText('Undo');
  await act(async () => { fireEvent.click(undo); });
  assert.deepEqual(lists()?.[0].paperIds, ['W7', 'doi:10.1234/paired']);
});

test('keyboard editing in the tag menu leaves the pending tag editable until focus exits', async t => {
  const { checks } = await openOnMac(t, new Map(), { notesOnly: true });
  await act(async () => { checks[0].answer(); });
  const input = screen.getByLabelText<HTMLInputElement>('Tags');
  fireEvent.change(input, { target: { value: 'plas' } });
  const menu = document.createElement('div');
  menu.setAttribute('data-edit-actions', '');
  const cut = menu.appendChild(document.createElement('button'));
  fireEvent.blur(input, { relatedTarget: cut });
  assert.equal(input.value, 'plas');
  fireEvent.change(input, { target: { value: 'plasma' } });
  fireEvent.blur(input, { relatedTarget: screen.getByRole('heading', { name: /Note and tags/ }) });
  assert.equal(input.value, '');
  assert.ok(screen.getByText('plasma'));
});

for (const { platform, command, other } of [
  { platform: 'macos', command: 'metaKey', other: 'ctrlKey' },
  { platform: 'windows', command: 'ctrlKey', other: 'metaKey' },
]) {
  test(`the ${platform} command modifier with Enter saves the note`, async t => {
    const saved: string[] = [];
    t.after(() => { toast.dismiss(); });
    const { note, checks } = await openOnMac(t, new Map([['p1', { note: 'Check the priors', tags: [] }]]), {
      notesOnly: true, liveMarks: { saved: false, readLater: false, write: async () => {} },
      writes: { saveReadingMetadata: async (_paper: unknown, next: { note: string }) => { saved.push(next.note); } },
    });
    Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform });
    await act(async () => { checks[0].answer(); });
    fireEvent.change(note(), { target: { value: 'Check the posterior' } });
    await act(async () => { fireEvent.keyDown(note(), { key: 'Enter', [other]: true }); });
    assert.deepEqual(saved, []);
    fireEvent.keyDown(note(), { key: 'Enter', [command]: true });
    await waitFor(() => assert.deepEqual(saved, ['Check the posterior']));
  });
}
