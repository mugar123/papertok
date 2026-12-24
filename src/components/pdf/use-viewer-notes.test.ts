import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { act, renderHook } from '@testing-library/react';
import { toast } from 'sonner';
import { Timestamp } from 'firebase/firestore';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { useEditorReaderAnnotations } from '../../hooks/use-editor-reader-annotations.ts';
import { editorReaderAnnotationSnapshot } from '../../services/editor-reader-annotations.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { loadViewerNotes } from '../../../tests/dom/component-modules.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import type { UserHighlight } from '../../services/user-highlight-service.ts';
import { buildHighlightId, MAX_NOTE_LENGTH } from '../../services/user-highlight-service.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { passageWords, usePaintedPassages, useViewerNotes, type SaveSteps } from './use-viewer-notes.ts';
import { annotationRange, passageFromRange } from './passage-range.ts';

function heldWrite() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function signedReader(t: TestContext, client: 'desktop' | 'web' = 'web') {
  if (client === 'desktop') {
    Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
    t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  }
  const sdk = import.meta.resolve('firebase/firestore');
  const store = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const collection = () => ({}), doc = (_, id) => id, query = value => value;
    export const getDocs = async () => ({ docs: [] });
    export const getDocFromCache = async id => {
      writes.lookups.push('cache');
      if (writes.cache === null) throw Object.assign(new Error('Not cached'), { code: 'unavailable' });
      const row = (writes.cache ?? writes.rows)?.find(item => item.id === id);
      const { id: key, ...fields } = row ?? {};
      return { metadata: { hasPendingWrites: !!writes.unconfirmed }, data: () => (row ? fields : undefined) };
    };
    export const writes = { lookups: [], save: async () => {}, remove: async () => {} };
    export const setDoc = (_, data) => writes.save(data), deleteDoc = id => writes.remove(id);
    export const updateDoc = (_, data) => writes.save(data);
    export const runTransaction = async (_, update) => {
      let staged, removed;
      const result = await update({
        get: async id => {
          writes.lookups.push('server');
          await writes.read;
          const row = writes.rows?.find(item => item.id === id);
          const { id: key, ...fields } = row ?? {};
          return { exists: () => !!row, data: () => fields };
        },
        set: (_, data) => { staged = data; },
        delete: id => { removed = id; },
      });
      if (staged) await writes.save(staged);
      if (removed && writes.retryDelete) {
        writes.rows = writes.retryDelete;
        delete writes.retryDelete;
        return runTransaction(_, update);
      }
      if (removed) await writes.remove(removed);
      return result;
    };
    export const onSnapshot = (_target, _options, receive) => {
      writes.lookups.length = 0;
      writes.receive = rows => {
        writes.rows = rows;
        receive({ metadata: {}, docs: rows.map(({ id, ...data }) => ({ id, data: () => data })) });
      };
      writes.receive([]);
      return () => { delete writes.receive; delete writes.rows; delete writes.read; delete writes.retryDelete; delete writes.cache; delete writes.unconfirmed; };
    };
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: store, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { writes }: { writes: {
    lookups: string[];
    save: (data: Omit<UserHighlight, 'id'>) => Promise<void>;
    remove: (id: string) => Promise<void>;
    receive: (rows: UserHighlight[]) => void;
    rows?: UserHighlight[];
    cache?: UserHighlight[] | null;
    unconfirmed?: boolean;
    retryDelete?: UserHighlight[];
    read?: Promise<void>;
  } } = await import(store);
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/ai/usage').answer({ remainingUses: 5, dailyLimit: 5 });
  const answers = worker.hold('/ai/annotate');
  const { useViewerNotes: useNotes, forgetAccountToasts, trackModalOverlay, firebase, close } = await loadViewerNotes();
  firebase.auth.currentUser = { uid: 'reader', getIdToken: async () => 'test-token' };
  forgetAccountToasts('reader');
  const paper = paperLegacyAdapter({ id: 'notes', title: 'The current paper', abstract: '' });
  const { result, rerender, unmount } = renderHook(({ id, visible }) => useNotes({ ...paper, id }, 'reader', 'university', visible), {
    initialProps: { id: paper.id, visible: true },
  });
  t.after(async () => { unmount(); toast.dismiss(); await close(); });
  const select = (sectionId: string) => act(() => result.current.begin({ sectionId, paragraphIndex: 0, quote: 'An annotated passage.' }));
  const notices = () => toast.getToasts().map(item => 'title' in item && item.title);
  const holdAcknowledgement = () => {
    const reply = heldWrite();
    t.mock.method(writes, 'save', (data: Omit<UserHighlight, 'id'>) => {
      writes.rows = [{ ...data, id: buildHighlightId(data), createdAt: new Timestamp(10, 0) }];
      return reply.promise;
    });
    return reply;
  };
  /** A dialog opens over the reader. */
  const openDialog = () => {
    const close = trackModalOverlay(document.createElement('div'));
    t.after(() => close?.());
  };
  return { result, select, notices, writes, answers, rerender, forgetAccountToasts, firebase, holdAcknowledgement, openDialog };
}

async function nestedPassages(t: TestContext, client: 'desktop' | 'web' = 'desktop') {
  const reader = await signedReader(t, client);
  Object.assign(globalThis, { CSS: window.CSS, NodeFilter: window.NodeFilter, Text: window.Text });
  const scroll = document.createElement('div');
  scroll.className = 'ft-scroll';
  scroll.innerHTML = '<p data-passage="b1">An annotated passage.</p>';
  document.body.append(scroll);
  t.after(() => {
    scroll.remove();
    for (const key of ['CSS', 'NodeFilter', 'Text']) Reflect.deleteProperty(globalThis, key);
  });
  const text = scroll.firstElementChild!.firstChild!;
  const pick = (start: number, end: number) => {
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, end);
    Object.assign(range, { getClientRects: () => [new window.DOMRect(10, 20, 80, 16)] });
    const selection = passageFromRange(scroll, range);
    assert.ok(selection);
    return selection;
  };
  const original = {
    paperId: 'notes', paperTitle: 'The current paper', level: 'full-text', language: 'en', kind: 'user' as const,
    paragraphIndex: 0, sectionId: 'b1', quote: 'annotated', note: 'Earlier',
  };
  const old = { ...original, id: buildHighlightId(original) };
  if (client === 'desktop') act(() => reader.writes.receive([old]));
  const removed = t.mock.method(reader.writes, 'remove');
  return { ...reader, old, removed, sentence: pick(0, text.textContent!.length), word: pick(3, 12) };
}

test('expanding a note just saved on the web checks its server copy before merging', async t => {
  const { result, old, writes, removed, word, sentence } = await nestedPassages(t, 'web');
  let stamp = 0;
  t.mock.method(writes, 'save', async (data: Omit<UserHighlight, 'id'>) => {
    const row = { ...data, id: buildHighlightId(data), createdAt: new Timestamp(++stamp, 0) };
    writes.rows = [...(writes.rows ?? []).filter(item => item.id !== row.id), row];
  });
  await act(() => result.current.save('Earlier', 'sky', result.current.passages, word));
  await act(() => result.current.save('New', 'teal', result.current.passages, sentence));
  assert.deepEqual(result.current.passages.map(row => [row.quote, row.note]), [['An annotated passage.', 'New\n\nEarlier']]);
  assert.deepEqual(removed.mock.calls.map(call => call.arguments), [[old.id]]);
});

test('a web merge preserves identical words saved again after the local acknowledgement', async t => {
  const { result, writes, removed, word, sentence } = await nestedPassages(t, 'web');
  t.mock.method(writes, 'save', async (data: Omit<UserHighlight, 'id'>) => {
    if (data.quote === 'annotated') writes.rows = [{ ...data, id: buildHighlightId(data), createdAt: new Timestamp(10, 0) }];
  });
  await act(() => result.current.save('Earlier', 'sky', result.current.passages, word));
  assert.ok(writes.rows?.[0]);
  writes.rows = [{ ...writes.rows[0], createdAt: new Timestamp(11, 0) }];
  await act(() => result.current.save('New', 'teal', result.current.passages, sentence));
  assert.equal(removed.mock.callCount(), 0);
  assert.ok(result.current.passages.some(row => row.quote === 'annotated'));
});

test('a later server save of the same words keeps its own highlight when merging', async t => {
  const { result, old, writes, removed, sentence } = await nestedPassages(t);
  act(() => writes.receive([{ ...old, createdAt: new Timestamp(10, 0) }]));
  writes.rows = [{ ...old, createdAt: new Timestamp(11, 0) }];
  await act(() => result.current.save('New', 'teal', result.current.passages, sentence));
  assert.equal(removed.mock.callCount(), 0);
  assert.ok(result.current.passages.some(row => row.id === old.id));
});

test('a larger highlight absorbs an unchanged note after saving its text', async t => {
  const { result, old, removed, sentence } = await nestedPassages(t);
  await act(() => result.current.save('New', 'teal', result.current.passages, sentence));
  assert.deepEqual(result.current.passages.map(row => [row.quote, row.note]), [['An annotated passage.', 'New\n\nEarlier']]);
  assert.deepEqual(removed.mock.calls.map(call => call.arguments), [[old.id]]);
});

async function saveBothPassages(t: TestContext) {
  const reader = await nestedPassages(t);
  const { result, writes, sentence, word } = reader;
  const first = heldWrite();
  const second = heldWrite();
  t.mock.method(writes, 'save', (row: Omit<UserHighlight, 'id'>) => row.quote === 'annotated' ? second.promise : first.promise);
  let larger!: Promise<void>;
  let smaller!: Promise<void>;
  act(() => { larger = result.current.save('Sentence', 'teal', result.current.passages, sentence); });
  act(() => { smaller = result.current.save('Word', 'sky', result.current.passages, word); });
  return { ...reader, first, second, larger, smaller };
}

test('two quick saves on nested passages cannot delete one another', async t => {
  const { result, first, second, larger, smaller, removed } = await saveBothPassages(t);
  await act(async () => { first.resolve(); second.resolve(); await Promise.all([larger, smaller]); });
  assert.deepEqual(result.current.passages.map(row => row.note).sort(), ['Sentence\n\nEarlier', 'Word\n\nEarlier']);
  assert.equal(removed.mock.callCount(), 0);
});

test('a merge keeps a newer note even before the listener reports the edit', async t => {
  const { result, writes, old, removed, sentence } = await nestedPassages(t);
  const first = heldWrite();
  t.mock.method(writes, 'save', () => first.promise);
  let saving!: Promise<void>;
  act(() => { saving = result.current.save('Sentence', 'teal', result.current.passages, sentence); });
  writes.rows = [{ ...old, note: 'Changed on another device' }];
  await act(async () => { first.resolve(); await saving; });
  assert.equal(removed.mock.callCount(), 0);
  assert.ok(result.current.passages.some(row => row.id === old.id));
});

test('what a save tried again leaves to check in Notes is said to the account that sent it only', async t => {
  for (const [signedIn, said] of [['reader', ['Saved. Check Notes for overlapping highlights.']], ['someone-else', []]] as const) await t.test(signedIn, async t => {
    const { result, writes, old, sentence, notices, forgetAccountToasts } = await nestedPassages(t);
    const answer = heldWrite();
    t.mock.method(writes, 'save', () => answer.promise);
    let saving!: Promise<void>;
    act(() => {
      saving = result.current.mark({ ...sentence, paragraphIndex: 0 }, 'Sentence', 'teal', { visiblePassages: result.current.passages, root: document.querySelector('.ft-scroll'), retried: 1 });
    });
    writes.rows = [{ ...old, note: 'Changed on another device' }];
    forgetAccountToasts(signedIn);
    await act(async () => { answer.resolve(); await saving; });
    assert.deepEqual(notices(), said);
  });
});

test('a refused save on the original passage restores the latest remote note during a merge', async t => {
  const { result, first, second, larger, smaller, removed, writes, old } = await saveBothPassages(t);
  t.mock.method(console, 'warn', () => {});
  act(() => writes.receive([{ ...old, note: 'Changed on another device' }]));
  await act(async () => { second.reject(new Error('Refused')); await smaller; });
  await act(async () => { first.resolve(); await larger; });
  assert.equal(removed.mock.callCount(), 0);
  assert.deepEqual(result.current.passages.map(row => row.note).sort(), ['Changed on another device', 'Sentence\n\nEarlier']);
});

test('a change of account during the merge check prevents deletion', async t => {
  const { result, firebase, writes, removed, sentence } = await nestedPassages(t);
  const read = heldWrite();
  writes.read = read.promise;
  let saving!: Promise<void>;
  await act(async () => { saving = result.current.save('Sentence', 'teal', result.current.passages, sentence); });
  firebase.auth.currentUser = { uid: 'another-reader', getIdToken: async () => 'another-token' };
  await act(async () => { read.resolve(); await saving; });
  assert.equal(removed.mock.callCount(), 0);
});

test('a direct full-text highlight keeps the note received after the selection menu opened', async t => {
  const { result, old, word, writes } = await nestedPassages(t);
  const menu = result.current;
  const sent = t.mock.method(writes, 'save');
  act(() => writes.receive([{ ...old, note: 'Changed while choosing.' }]));
  await act(() => menu.save('', 'yellow', menu.passages, word));
  assert.equal(sent.mock.calls[0]?.arguments[0].note, 'Changed while choosing.');
  assert.equal(result.current.passages[0]?.note, 'Changed while choosing.');
});

test('a desktop draft stays editable when another device saves the same passage before the listener answers', async t => {
  const { result, old, word, writes } = await nestedPassages(t);
  const sent = t.mock.method(writes, 'save');
  act(() => result.current.pickPassage(word, word.range.startContainer.parentElement));
  const remote = { ...old, note: 'Changed elsewhere.' };
  writes.rows = [remote];
  await act(() => result.current.save('My draft.', 'sky'));
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(result.current.pending?.quote, word.quote);
  assert.equal(result.current.failed?.note, 'My draft.');
  assert.equal(result.current.failed?.color, 'sky');
  act(() => writes.receive([remote]));
  await act(() => result.current.save('My draft.', 'sky'));
  assert.equal(sent.mock.calls[0]?.arguments[0].note, 'My draft.\n\nChanged elsewhere.');
  assert.equal(result.current.pending, null);
});

test('deleting from a menu keeps a newer version of the same note, even when only its server stamp changed', async t => {
  const { result, old, removed, writes } = await nestedPassages(t);
  const original = { ...old, createdAt: new Timestamp(10, 0) };
  act(() => writes.receive([original]));
  const menu = result.current;
  const newer = { ...old, createdAt: new Timestamp(11, 0) };
  writes.rows = [newer];
  await act(async () => { assert.equal(await menu.remove(menu.passages[0]), false); });
  assert.equal(removed.mock.callCount(), 0);
  act(() => writes.receive([newer]));
  await act(async () => { assert.equal(await menu.remove(menu.passages[0]), false); });
  assert.equal(removed.mock.callCount(), 0);
  assert.deepEqual(result.current.passages, [newer]);
  await act(async () => { assert.equal(await result.current.remove({ ...newer, sourcePassage: 'translated' }), true); });
  assert.deepEqual(removed.mock.calls.map(call => call.arguments), [[old.id]]);
  assert.deepEqual(result.current.passages, []);
});

test('full-text notes and highlights respect the paper limit but can update a saved passage and retry after removal', async t => {
  const { result, old, writes, word, sentence, notices } = await nestedPassages(t);
  const summaries = Array.from({ length: 199 }, (_, index) => ({ ...old, id: 'summary-' + index, level: 'university' }));
  act(() => writes.receive([old, ...summaries]));
  const sent = t.mock.method(writes, 'save');
  await act(() => result.current.save('', 'yellow', result.current.passages, sentence));
  assert.equal(sent.mock.callCount(), 0);
  assert.match(String(notices()[0]), /200 notes and highlights/);
  act(() => result.current.pickPassage(sentence, sentence.range.startContainer.parentElement));
  await act(() => result.current.save('Still editing.', 'sky'));
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(result.current.pending?.quote, sentence.quote);
  act(() => result.current.dismiss());
  act(() => result.current.pickPassage(word, word.range.startContainer.parentElement));
  await act(() => result.current.save('More.', 'sky'));
  assert.equal(sent.mock.calls[0]?.arguments[0].note, 'More.\n\nEarlier');
  act(() => writes.receive(summaries));
  act(() => result.current.pickPassage(sentence, sentence.range.startContainer.parentElement));
  await act(() => result.current.save('Still editing.', 'sky'));
  assert.equal(sent.mock.calls[1]?.arguments[0].note, 'Still editing.');
});

test('two quick highlights cannot both take the last place on the paper', async t => {
  const { result, old, writes, word, sentence, notices } = await nestedPassages(t);
  const summaries = Array.from({ length: 199 }, (_, index) => ({ ...old, id: 'summary-' + index, level: 'university' }));
  act(() => writes.receive(summaries));
  const sent = t.mock.method(writes, 'save');
  await act(async () => {
    const first = result.current.save('', 'teal', result.current.passages, word);
    const second = result.current.save('', 'sky', result.current.passages, sentence);
    await Promise.all([first, second]);
  });
  assert.deepEqual(sent.mock.calls.map(call => call.arguments[0].quote), ['annotated']);
  assert.ok(notices().some(title => /200 notes and highlights/.test(String(title))));
});

test('a direct highlight cannot overwrite a personal note that the listener has not delivered', async t => {
  const { result, old, word, writes } = await nestedPassages(t);
  const sent = t.mock.method(writes, 'save');
  const remote = { ...old, note: 'Changed on another device.' };
  writes.rows = [remote];
  await act(() => result.current.save('', 'yellow', result.current.passages, word));
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(result.current.pending?.quote, 'annotated');
  await act(() => result.current.save('My note.', 'yellow'));
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(result.current.pending?.quote, 'annotated');
  assert.equal(result.current.failed?.note, 'My note.');
  act(() => writes.receive([remote]));
  await act(() => result.current.save('My note.', 'yellow'));
  assert.equal(sent.mock.calls[0]?.arguments[0].note, 'My note.\n\nChanged on another device.');
});

for (const when of ['before', 'after']) {
  test(`a late Highlight keeps a newer note that arrived ${when} the retry editor opened`, async t => {
    const { result, old, word, writes } = await nestedPassages(t);
    const held = heldWrite();
    const sent = t.mock.method(writes, 'save');
    sent.mock.mockImplementationOnce(() => held.promise);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let saving!: Promise<void>;
    await act(async () => { saving = result.current.save('', 'yellow', result.current.passages, word); });
    assert.equal(sent.mock.callCount(), 1);
    const remote = { ...old, note: 'Edited on another device.' };
    if (when === 'before') act(() => writes.receive([remote]));
    await act(async () => { t.mock.timers.tick(11_000); await saving; });
    assert.equal(result.current.pending?.quote, 'annotated');
    if (when === 'after') act(() => writes.receive([remote]));
    await act(async () => { held.resolve(); });
    assert.equal(result.current.passages[0]?.note, remote.note);
    await act(() => result.current.save('My note.', 'teal'));
    assert.equal(sent.mock.calls[1]?.arguments[0].note, 'My note.\n\nEdited on another device.');
  });
}

test('a stale Highlight command leaves a newer selection alone and cannot save detached text', async t => {
  const { result, select, sentence, writes } = await nestedPassages(t);
  const menu = result.current;
  const sent = t.mock.method(writes, 'save');
  select('next');
  await act(() => menu.save('', 'yellow', menu.passages, sentence));
  assert.equal(result.current.pending?.sectionId, 'next');
  act(() => result.current.dismiss());
  sentence.range.startContainer.parentElement!.remove();
  await act(() => menu.save('', 'yellow', menu.passages, sentence));
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(result.current.pending, null);
});

test('a stroke of the highlighter is told when its mark goes on the page and gets no notice of its own', async t => {
  const { result, sentence, notices } = await nestedPassages(t);
  let stroked = 0;
  await act(() => result.current.mark(passageWords(sentence), '', 'teal', {
    visiblePassages: result.current.passages, root: null, quiet: true, onShown: () => { stroked += 1; },
  }));
  assert.equal(stroked, 1);
  assert.deepEqual(notices(), []);
  assert.ok(result.current.passages.some(passage => passage.quote === 'An annotated passage.' && passage.color === 'teal'));
});

test('a refused direct highlight reopens only the current selection on the same paper', async t => {
  const { result, select, sentence, writes, rerender } = await nestedPassages(t);
  t.mock.method(console, 'warn', () => {});
  const refusal = heldWrite();
  const sent = t.mock.method(writes, 'save', () => refusal.promise);
  let saving!: Promise<void>;
  act(() => { saving = result.current.save('', 'yellow', result.current.passages, sentence); });
  select('next');
  await act(async () => { refusal.reject(new Error('Write refused')); await saving; });
  assert.equal(result.current.pending?.sectionId, 'next');
  act(() => result.current.dismiss());
  await act(() => result.current.save('', 'yellow', result.current.passages, sentence));
  assert.equal(result.current.pending?.quote, 'An annotated passage.');
  assert.equal(result.current.origin, sentence.range.startContainer.parentElement);
  assert.equal(result.current.failed?.note, '');
  const menu = result.current;
  rerender({ id: 'another-paper', visible: true });
  await act(() => menu.save('', 'yellow', menu.passages, sentence));
  assert.equal(sent.mock.callCount(), 2);
  assert.equal(result.current.pending, null);
});

test('a submitted note, highlight or deletion gets one notice, and a reopened draft keeps its error locally', async t => {
  const { result, select, notices, writes, rerender } = await signedReader(t);
  select('first');
  assert.deepEqual(notices(), []);
  await act(() => result.current.save('Keep this note.', 'violet'));
  assert.deepEqual(notices(), ['Note saved']);
  assert.ok(toast.getToasts().some(item => 'type' in item && item.type === 'success'));
  const note = result.current.passages[0];
  assert.equal(note.note, 'Keep this note.');
  toast.dismiss();
  await act(async () => { await result.current.remove(note); });
  assert.deepEqual(notices(), ['Highlight deleted']);
  assert.equal(result.current.passages.length, 0);
  toast.dismiss();
  select('second');
  await act(() => result.current.save(''));
  assert.deepEqual(notices(), ['Highlight saved']);
  toast.dismiss();

  t.mock.method(console, 'warn', () => {});
  t.mock.method(writes, 'save', async () => { throw new Error('Write refused'); });
  select('third');
  await act(() => result.current.save('Keep this draft.', 'sky'));
  assert.deepEqual(notices(), []);
  assert.equal(result.current.pending?.sectionId, 'third');
  assert.deepEqual(result.current.failed, { note: 'Keep this draft.', color: 'sky' });
  rerender({ id: 'another-paper', visible: true });
  assert.equal(result.current.pending, null);
  assert.equal(result.current.failed, null);
});

test('a note that fails after another selection leaves that selection alone and reports the failure once', async t => {
  const { result, select, notices, writes } = await signedReader(t);
  let deny!: (error: Error) => void;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(writes, 'save', () => new Promise<void>((_, reject) => { deny = reject; }));
  select('first');
  let saving!: Promise<void>;
  act(() => { saving = result.current.save('Pending note'); });
  select('second');
  await act(async () => { deny(new Error('Write refused')); await saving; });
  assert.deepEqual(notices(), ['Could not save. Check your connection and try again.']);
  assert.equal(result.current.pending?.sectionId, 'second');
  assert.equal(result.current.failed, null);
});

test('what the Mac app gives up on saving waits with its words, and is said once it lands with nothing left to save', async t => {
  const { result, notices, writes, holdAcknowledgement } = await signedReader(t, 'desktop');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const passage = { sectionId: 'first', paragraphIndex: 0, quote: 'An annotated passage.' };
  const { drafts, idFor } = result.current;
  const id = idFor(passage);
  const waiting = () => [drafts.read(id)?.note, drafts.read(id)?.failed?.message];
  const giveUpOn = async (save: () => Promise<void>) => {
    const answer = holdAcknowledgement();
    let saving!: Promise<void>;
    act(() => { saving = save(); });
    await act(async () => { t.mock.timers.tick(11_000); await saving; });
    return () => act(async () => { answer.resolve(); });
  };
  const land = await giveUpOn(() => result.current.mark(passage, 'First.', 'teal', { visiblePassages: [], root: null }));
  assert.deepEqual(waiting(), ['First.', 'Could not save your note. Check your connection and try again.']);
  assert.equal(result.current.passages.length, 0);
  assert.deepEqual(notices(), [], 'its card says it, or the reader’s own notice');
  await land();
  assert.deepEqual(waiting(), [undefined, undefined]);
  assert.deepEqual(notices(), ['Your note was saved after all.']);
  toast.dismiss();

  // The note already saved comes back, and what is typed meanwhile is not lost under what lands.
  act(() => writes.receive(writes.rows!));
  const edit = (note: string) => result.current.editNote(result.current.passages[0], passage, note, {});
  const landEdit = await giveUpOn(() => edit('Second.'));
  assert.equal(result.current.passages[0].note, 'First.');
  drafts.type(id, 'Second. And more.', passage, 'First.');
  await landEdit();
  assert.equal(result.current.passages[0].note, 'Second.');
  assert.deepEqual(waiting(), ['Second. And more.', undefined]);
  assert.deepEqual(notices(), []);
  drafts.cancel(id);

  act(() => writes.receive(writes.rows!));
  const landRemoval = await giveUpOn(() => edit(''));
  assert.deepEqual(waiting(), ['', 'Could not remove your note. Check your connection and try again.']);
  await landRemoval();
  assert.equal(result.current.passages[0].note ?? '', '');
  assert.deepEqual(notices(), ['Your note was removed after all.']);
  toast.dismiss();

  // Thrown away meanwhile, it is said too: the account has it.
  act(() => writes.receive(writes.rows!));
  const landThrown = await giveUpOn(() => edit('Third.'));
  drafts.discard(id);
  await landThrown();
  assert.equal(result.current.passages[0].note, 'Third.');
  assert.deepEqual(notices(), ['Your note was saved after all.']);
});

test('a highlight that was not saved is still there once the note sent on it is given up on and thrown away', async t => {
  const { result, writes, notices, holdAcknowledgement } = await signedReader(t, 'desktop');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const passage = { sectionId: 'first', paragraphIndex: 0, quote: 'An annotated passage.' };
  const { drafts, idFor } = result.current;
  const mark = (note: string) => result.current.mark(passage, note, 'teal', { visiblePassages: [], root: null });
  const refusal = t.mock.method(writes, 'save', async () => { throw new Error('Write refused'); });
  await act(() => mark(''));
  refusal.mock.restore();
  const answer = holdAcknowledgement();
  let saving!: Promise<void>;
  drafts.type(idFor(passage), 'Why?', passage, '');
  act(() => { saving = mark('Why?'); });
  assert.equal(result.current.passages[0].note, 'Why?');
  await act(async () => { t.mock.timers.tick(11_000); await saving; });
  assert.equal(drafts.read(idFor(passage))?.failed?.message, 'Could not save your note. Check your connection and try again.');
  drafts.cancel(idFor(passage));
  const left = drafts.read(idFor(passage));
  assert.deepEqual([left?.note, left?.failed?.message], ['', 'Could not save your highlight. Check your connection and try again.']);
  // If the note lands after all, so has the highlight.
  await act(async () => { answer.resolve(); });
  assert.equal(result.current.passages[0].note, 'Why?');
  assert.ok(!drafts.list().some(item => item.held));
  assert.deepEqual(notices(), ['Your note was saved after all.']);
});

test('saves tried again from a notice are answered wherever the reader is by then, once for all of them', async t => {
  const { result, notices, rerender, openDialog, holdAcknowledgement } = await signedReader(t, 'desktop');
  const mark = (sectionId: string, steps: SaveSteps = {}) => result.current.mark(
    { sectionId, paragraphIndex: 0, quote: 'An annotated passage.' }, 'A note.', 'yellow', { visiblePassages: [], root: null, ...steps },
  );
  rerender({ id: 'notes', visible: false });
  await act(() => mark('first'));
  assert.deepEqual(notices(), []);
  await act(() => mark('second', { retried: 1 }));
  assert.deepEqual(notices(), ['Note saved']);
  toast.dismiss();
  await act(() => Promise.all([mark('third', { retried: 2 }), mark('fourth', { retried: 2 })]));
  assert.deepEqual(notices(), ['Saved']);
  assert.equal(result.current.passages.length, 4);
  toast.dismiss();
  // Over a dialog opened since, which another save waits for.
  rerender({ id: 'notes', visible: true });
  const [first, second] = [holdAcknowledgement(), holdAcknowledgement()];
  first.resolve();
  let saving!: Promise<unknown>;
  act(() => { saving = Promise.all([mark('fifth'), mark('sixth', { retried: 1 })]); });
  openDialog();
  await act(async () => { second.resolve(); await saving; });
  assert.deepEqual(notices(), ['Note saved']);
});

test('saves given up on that land are said wherever the reader is by then, once if they say the same', async t => {
  const { result, notices, rerender, openDialog, forgetAccountToasts, holdAcknowledgement } = await signedReader(t, 'desktop');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const giveUpOn = async (sectionId: string) => {
    const answer = holdAcknowledgement();
    let saving!: Promise<void>;
    act(() => { saving = result.current.mark({ sectionId, paragraphIndex: 0, quote: 'An annotated passage.' }, 'A note.', 'yellow', { visiblePassages: [], root: null }); });
    await act(async () => { t.mock.timers.tick(11_000); await saving; });
    return () => act(async () => { answer.resolve(); });
  };
  const landings = [];
  for (const section of ['first', 'second', 'third']) landings.push(await giveUpOn(section));
  rerender({ id: 'notes', visible: false });
  openDialog();
  await landings[0]();
  await landings[1]();
  assert.deepEqual(notices(), ['Your note was saved after all.']);
  toast.dismiss();
  act(() => forgetAccountToasts('someone-else'));
  await landings[2]();
  assert.deepEqual(notices(), []);
});

test('a note write that outlives its reader, paper or account cannot announce itself later', async t => {
  const { result, select, notices, writes, rerender, forgetAccountToasts } = await signedReader(t);
  let finish!: () => void;
  t.mock.method(writes, 'save', () => new Promise<void>(resolve => { finish = resolve; }));
  for (const change of ['park', 'paper', 'account']) {
    select(change);
    let saving!: Promise<void>;
    act(() => { saving = result.current.save('Pending note'); });
    if (change === 'park') {
      rerender({ id: 'notes', visible: false });
      rerender({ id: 'notes', visible: true });
    } else if (change === 'paper') rerender({ id: 'other', visible: true });
    else {
      forgetAccountToasts('someone-else');
      forgetAccountToasts('reader');
    }
    await act(async () => { finish(); await saving; });
    assert.deepEqual(notices(), [], change);
  }
});

test('asking about a passage announces only the final outcome, including an answer that could not be stored', async t => {
  const { result, select, notices, writes, answers } = await signedReader(t);
  select('first');
  let asking!: Promise<void>;
  act(() => { asking = result.current.ask('What does it mean?'); });
  assert.equal(result.current.busy, 'asking');
  assert.deepEqual(notices(), []);
  answers.answer({ note: 'An explanation.' });
  await act(() => asking);
  assert.deepEqual(notices(), ['Answer added to the notes']);
  toast.dismiss();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(writes, 'save', async () => { throw new Error('Write refused'); });
  select('second');
  await act(() => result.current.ask('Can you explain it?'));
  assert.deepEqual(notices(), ['The answer is in your notes but could not be saved.']);
  assert.ok(result.current.passages.some(item => item.unsaved && item.note === 'An explanation.'));
});

test('a pending Mac selection keeps its entire painted range and clipboard text', (t) => {
  const { CSS, NodeFilter } = document.defaultView!;
  Object.assign(globalThis, { CSS, NodeFilter, paperTokDesktop: {} });
  t.after(() => {
    for (const key of ['CSS', 'NodeFilter', 'paperTokDesktop']) Reflect.deleteProperty(globalThis, key);
  });
  const paper = paperLegacyAdapter({ id: 'long-selection', title: 'Long selection', abstract: '' });
  const { result, unmount } = renderHook(() => useViewerNotes(paper, null, 'university'));
  t.after(unmount);
  const root = document.createElement('article');
  root.className = 'ft-scroll';
  const blocks = ['first', 'middle', 'last'].map(id => {
    const block = document.createElement('p');
    block.dataset.passage = id;
    root.append(block);
    return block;
  });
  const [first, middle, last] = blocks;
  first.textContent = 'a'.repeat(10_000) + ' first ending';
  middle.textContent = 'Middle paragraph.';
  last.textContent = 'b'.repeat(10_000) + ' last ending';

  t.mock.method(first, 'getBoundingClientRect', () => new window.DOMRect(10, 120 - root.scrollTop, 100, 20));
  act(() => result.current.pickBlock(first));
  assert.equal(result.current.pending?.quote.length, first.textContent.length);
  assert.equal(result.current.pending?.text, first.textContent);
  root.scrollTop = 80;
  assert.equal(result.current.pending?.anchor?.getBoundingClientRect().top, 40);

  assert.equal(annotationRange(root, result.current.pending)?.toString(), first.textContent);

  const range = document.createRange();
  range.setStart(first.firstChild!, 10_001);
  range.setEnd(last.firstChild!, last.textContent.length);
  Object.assign(range, { getClientRects: () => [], getBoundingClientRect: () => first.getBoundingClientRect() });
  act(() => result.current.pickPassage(passageFromRange(root, range), root));
  assert.equal(result.current.pending?.endQuote?.length, last.textContent.length);
  assert.equal(result.current.pending?.text, `first ending\n\nMiddle paragraph.\n\n${last.textContent}`);
  assert.equal(annotationRange(root, result.current.pending)?.endOffset, last.textContent.length);
});

test('a paper opened again paints its highlights on the new text, not on the ranges of the old one', async (t) => {
  const view = document.defaultView!;
  Object.assign(globalThis, { CSS: view.CSS, NodeFilter: view.NodeFilter, paperTokDesktop: {} });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new view.EventTarget() });
  const box = { left: 0, top: 0, right: 300, bottom: 20, width: 300, height: 20 };
  Object.defineProperty(view.Range.prototype, 'getClientRects', { configurable: true, value: () => [box] });
  const restore = () => {
    for (const key of ['CSS', 'NodeFilter', 'paperTokDesktop']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(view.Range.prototype, 'getClientRects');
  };
  const article = (text: string) => {
    const root = document.createElement('article');
    root.innerHTML = `<p data-passage="b1">${text}</p>`;
    document.body.append(root);
    t.after(() => root.remove());
    return root;
  };
  const passages = [{ id: 'h1', sectionId: 'b1', quote: 'the main result', occurrence: 0 }];
  const frame = () => act(() => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); }));
  const first = article('We report the main result here.');
  const initialProps: { root: HTMLElement | null; revision: string } = { root: first, revision: 'original' };
  const { rerender, unmount } = renderHook(({ root, revision }) => usePaintedPassages(root, passages, null, null, null, revision), { initialProps });
  // The painter lets go of the fonts and the observers as it unmounts, before they are taken away.
  t.after(() => { unmount(); restore(); });
  await frame();
  assert.ok(first.querySelector('.vn-band'));
  // Another paper, then the first one again: its text is painted anew, in new nodes.
  rerender({ root: article('Another paper entirely, with other words.'), revision: 'other' });
  await frame();
  first.remove();
  const again = article('We report the main result here.');
  rerender({ root: again, revision: 'original' });
  await frame();
  assert.ok(again.querySelector('.vn-band'), 'the highlight is painted on the paper shown now');

  const scroll = document.createElement('div');
  scroll.className = 'ft-scroll';
  document.body.append(scroll);
  t.after(() => scroll.remove());
  const edited = article('We revised the main result here.');
  again.dataset.readerCurrent = '';
  edited.dataset.readerStaged = '';
  scroll.append(again, edited);
  rerender({ root: scroll, revision: 'original' });
  await frame();
  assert.ok(again.querySelector('.vn-band'));
  assert.equal(edited.querySelector('.vn-band'), null);
  assert.ok(scroll.hasAttribute('data-bands'));
  const selectionStyleChanges: MutationRecord[] = [];
  const styles = new MutationObserver(records => selectionStyleChanges.push(...records));
  styles.observe(scroll, { attributes: true, attributeFilter: ['data-bands'] });
  t.after(() => styles.disconnect());
  delete again.dataset.readerCurrent;
  again.dataset.readerStaged = '';
  delete edited.dataset.readerStaged;
  edited.dataset.readerCurrent = '';
  rerender({ root: scroll, revision: 'edited' });
  await frame();
  assert.equal(selectionStyleChanges.length, 0, 'the scroller keeps its native selection styles across revisions');
  assert.equal(again.querySelector('.vn-band'), null);
  assert.ok(edited.querySelector('.vn-band'), 'the same saved passage now paints on the newly active copy inside the shared scroller');
  // Kept under a My version shown as its PDF, the text is no longer the painter's.
  rerender({ root: null, revision: 'edited' });
  await frame();
  assert.equal(selectionStyleChanges.length, 0, 'nor are they changed on a text the painter lets go of');
});

test('adding an answer counts other reading levels but a visible AI note can still be replaced at capacity', async t => {
  const { result, notices, writes } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  const original = {
    paperId: 'notes', paperTitle: 'The current paper', level: 'full-text', language: 'en', kind: 'ai' as const,
    paragraphIndex: 0, quote: passage.quote, sectionId: passage.sectionId, note: 'An earlier answer.',
  };
  const visible = { ...original, id: buildHighlightId(original) };
  const summaries = Array.from({ length: 200 }, (_, index) => ({
    ...original, id: 'summary-' + index, level: 'university', sectionId: 'intro-' + index,
  }));
  const sent = t.mock.method(writes, 'save');
  act(() => writes.receive(summaries));
  assert.equal(result.current.passages.length, 0);
  const deletion = heldWrite();
  t.mock.method(writes, 'remove', () => deletion.promise);
  let removing!: Promise<boolean>;
  act(() => { removing = result.current.remove(summaries[0]); });
  assert.equal(result.current.annotations.length, 199);
  await act(() => result.current.saveAnswer(passage, 'Another answer.'));
  assert.equal(sent.mock.callCount(), 0);
  assert.match(String(notices()[0]), /200 notes and highlights/);
  await act(async () => { deletion.resolve(); assert.equal(await removing, true); });
  toast.dismiss();
  act(() => writes.receive([visible, ...summaries.slice(1)]));
  await act(() => result.current.saveAnswer(passage, 'Another answer.', result.current.passages[0]));
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(result.current.passages[0].note, 'Another answer.');
  assert.deepEqual(notices(), ['Note saved']);
});

test('an unseen AI note cannot be overwritten by Add as note', async t => {
  const { result, notices, writes } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  const remote = {
    paperId: 'notes', paperTitle: 'The current paper', level: 'full-text', language: 'en', kind: 'ai' as const,
    paragraphIndex: 0, quote: passage.quote, sectionId: passage.sectionId, note: 'Saved on another device.',
  };
  const remoteRow = { ...remote, id: buildHighlightId(remote) };
  writes.rows = [remoteRow];
  const sent = t.mock.method(writes, 'save');
  await act(() => result.current.saveAnswer(passage, 'Another answer.'));
  assert.equal(sent.mock.callCount(), 0);
  assert.match(String(notices()[0]), /note.*changed/i);
  act(() => writes.receive([remoteRow]));
  assert.equal(result.current.passages[0].note, 'Saved on another device.');
  toast.dismiss();

  const earlier = result.current.passages[0];
  const latest = { ...remoteRow, note: 'Changed during replacement.' };
  writes.rows = [latest];
  let replacement!: Promise<void>;
  act(() => { replacement = result.current.saveAnswer(passage, 'My new answer.', earlier); });
  act(() => writes.receive([latest]));
  await act(() => replacement);
  assert.equal(sent.mock.callCount(), 0);
  assert.match(String(notices()[0]), /note.*changed/i);
  assert.equal(result.current.passages[0].note, 'Changed during replacement.');
});

async function notesWithEditor(t: TestContext) {
  const reader = await signedReader(t, 'desktop');
  const { result, writes } = reader;
  const scope = { uid: 'reader', paperKey: 'key' };
  const proposal = { path: 'body.tex', expectedRevision: 'b'.repeat(64), startUtf16: 5, endUtf16: 26 };
  const calls: unknown[] = [];
  const requestBuild = t.mock.fn(() => {});
  const applied = new Map<string, string | undefined>();
  let revision = 'r0';
  mockDesktop((command, data) => {
    if (command === 'editor_set_account') return;
    if (command === 'editor_place_reader_annotation') {
      calls.push(data.placement);
      const placement = data.placement as { id: string };
      applied.set(placement.id, writes.rows?.find(row => row.id === placement.id)?.note);
      revision = 'r1';
    }
    return { project: { id: 'p' }, hasVerifiedSnapshot: true, revision,
      annotations: (writes.rows ?? []).map(row => ({ ...row, status: applied.has(row.id) && applied.get(row.id) === row.note ? 'applied' : 'unmatched' })) };
  });
  await latexEditor.setAccount(scope.uid);
  const props = (permitted = true) => {
    const notes = result.current;
    return { snapshot: editorReaderAnnotationSnapshot(notes.savedSnapshot, scope.uid, 'notes'), savedSnapshot: notes.savedSnapshot,
      noteLocations: permitted ? notes.noteLocations : undefined, lastSave: notes.lastSave, error: null };
  };
  const editor = renderHook((input: ReturnType<typeof props>) => useEditorReaderAnnotations(scope, input, requestBuild, input.lastSave), { initialProps: props() });
  t.after(() => editor.unmount());
  const publish = async (permitted = true) => { editor.rerender(props(permitted)); await act(() => latexEditor.flushReaderAnnotations(scope)); };
  return { ...reader, proposal, calls, publish, requestBuild };
}

test('an accepted note keeps its source location when a second save beats the Firestore listener', async t => {
  const { result, select, writes, proposal, calls, publish } = await notesWithEditor(t);
  await act(() => result.current.saveAnswer({ sectionId: 'first', quote: 'An annotated passage.', buildId: null }, 'My explanation.', null, proposal));
  const answer = result.current.lastSave;
  assert.ok(answer);
  await publish();
  select('next');
  await act(() => result.current.save('A personal note.'));
  const personal = result.current.lastSave;
  assert.ok(personal);
  await publish();
  assert.deepEqual(calls, []);
  const rows = [answer, personal].map((row, i) => ({ ...row, createdAt: new Timestamp(10, i) }));
  act(() => writes.receive(rows));
  await publish();
  assert.deepEqual(calls, [{ ...proposal, id: answer.id, expectedAnnotationsRevision: 'r0', suggested: true }]);
  act(() => writes.receive(rows));
  await publish();
  assert.equal(calls.length, 1, 'a listener refresh cannot replay a consumed suggestion');
});

test('a late source placement schedules a second build after the saved note has already published', async t => {
  const { result, writes, proposal, calls, publish, requestBuild } = await notesWithEditor(t);
  const saving = heldWrite();
  const staged: Omit<UserHighlight, 'id'>[] = [];
  t.mock.method(writes, 'save', (data: Omit<UserHighlight, 'id'>) => { staged.push(data); return saving.promise; });
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  let pending!: Promise<void>;
  await act(async () => {
    pending = result.current.saveAnswer(passage, 'My explanation.', null, proposal);
    await new Promise<void>(resolve => setImmediate(resolve));
  });
  assert.equal(staged.length, 1);
  const answer = { ...staged[0], id: buildHighlightId(staged[0]), createdAt: new Timestamp(10, 0) };
  act(() => writes.receive([answer]));
  await publish();
  assert.equal(requestBuild.mock.callCount(), 1);
  assert.deepEqual(calls, []);
  await act(async () => { saving.resolve(); await pending; });
  await publish();
  assert.deepEqual(calls, [{ ...proposal, id: answer.id, expectedAnnotationsRevision: 'r0', suggested: true }]);
  assert.equal(requestBuild.mock.callCount(), 2);
  act(() => writes.receive([answer]));
  await publish();
  assert.equal(requestBuild.mock.callCount(), 2, 'the same revision must not continually rebuild');
});

for (const timing of ['before', 'after']) {
  test(`a timed-out AI note keeps its suggested location when the listener confirms it ${timing} the write resolves`, async t => {
    const { result, select, writes, holdAcknowledgement, proposal, calls, publish } = await notesWithEditor(t);
    const saving = holdAcknowledgement();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.saveAnswer(passage, 'My explanation.', null, proposal); });
    select('next');
    await act(async () => { t.mock.timers.tick(11_000); await pending; });
    assert.deepEqual(result.current.passages, []);
    const answer = writes.rows?.[0];
    assert.ok(answer);
    if (timing === 'before') act(() => writes.receive([answer]));
    else await act(async () => { saving.resolve(); });
    await publish();
    assert.deepEqual(calls, []);
    if (timing === 'after') act(() => writes.receive([answer]));
    else await act(async () => { saving.resolve(); });
    await publish();
    assert.deepEqual(calls, [{ ...proposal, id: answer.id, expectedAnnotationsRevision: 'r0', suggested: true }]);
    assert.equal(result.current.pending?.sectionId, 'next');
  });
}

test('retrying the same AI note after a timeout places the original save without a conflict', async t => {
  const { result, writes, holdAcknowledgement, proposal, calls, publish, notices } = await notesWithEditor(t);
  const saving = holdAcknowledgement();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  const add = () => result.current.saveAnswer(passage, 'My explanation.', null, proposal);
  let pending!: Promise<void>;
  await act(async () => { pending = add(); });
  await act(async () => { t.mock.timers.tick(11_000); await pending; });
  assert.deepEqual(result.current.passages, []);
  toast.dismiss();
  const answer = writes.rows?.[0];
  assert.ok(answer);
  await act(async () => { pending = add(); });
  await act(async () => { saving.resolve(); await pending; });
  act(() => writes.receive([answer]));
  await publish();
  assert.deepEqual(calls, [{ ...proposal, id: answer.id, expectedAnnotationsRevision: 'r0', suggested: true }]);
  assert.deepEqual(notices(), ['Note saved']);
  assert.deepEqual(writes.lookups, ['server']);
});

test('a second timeout keeps the AI save pending but cannot restore revoked editor access', async t => {
  const { result, writes, holdAcknowledgement, proposal, calls, publish } = await notesWithEditor(t);
  const saving = holdAcknowledgement();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  for (let attempt = 0; attempt < 2; attempt++) {
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.saveAnswer(passage, 'My explanation.', null, proposal); });
    await act(async () => { t.mock.timers.tick(11_000); await pending; });
    assert.deepEqual(result.current.passages, []);
  }
  await publish(false);
  await publish();
  await act(async () => { saving.resolve(); });
  const answer = writes.rows?.[0];
  assert.ok(answer);
  act(() => writes.receive([answer]));
  await publish();
  assert.equal(result.current.lastSave?.note, 'My explanation.');
  assert.deepEqual(calls, []);
  assert.deepEqual(writes.lookups, ['server']);
});

test('editing a timed-out AI note still saves the new text when the first write fails', async t => {
  const { result, writes } = await signedReader(t, 'desktop');
  const saving = heldWrite();
  const sent = t.mock.method(writes, 'save');
  sent.mock.mockImplementationOnce(() => saving.promise);
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.saveAnswer(passage, 'First draft.'); });
  await act(async () => { t.mock.timers.tick(11_000); await pending; });
  await act(async () => { pending = result.current.saveAnswer(passage, 'Edited answer.'); });
  await act(async () => { saving.reject(new Error('Write refused')); await pending; });
  assert.deepEqual(sent.mock.calls.map(call => call.arguments[0].note), ['First draft.', 'Edited answer.']);
  assert.equal(result.current.lastSave?.note, 'Edited answer.');
});

test('revoking editor access before the note arrives also withdraws the in-flight location', async t => {
  const { result, writes, proposal, calls, publish } = await notesWithEditor(t);
  const saving = heldWrite();
  t.mock.method(writes, 'save', () => saving.promise);
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.saveAnswer({ sectionId: 'first', quote: 'An annotated passage.', buildId: null }, 'My explanation.', null, proposal);
  });
  await publish(false);
  await act(async () => { saving.resolve(); await pending; });
  const answer = result.current.lastSave;
  assert.ok(answer);
  act(() => writes.receive([{ ...answer, createdAt: new Timestamp(10, 0) }]));
  await publish(false);
  await publish();
  assert.deepEqual(calls, []);
});

test('a replaced answer waits for its own revision and a conflicting listener update withdraws its location', async t => {
  const { result, writes, proposal, calls, publish } = await notesWithEditor(t);
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  await act(() => result.current.saveAnswer(passage, 'Original answer.'));
  const first = result.current.lastSave;
  assert.ok(first);
  const before = { ...first, createdAt: new Timestamp(10, 0) };
  act(() => writes.receive([before]));
  await publish();
  await act(() => result.current.saveAnswer(passage, 'Replacement.', before, proposal));
  const next = result.current.lastSave;
  assert.ok(next);
  await publish();
  assert.deepEqual(calls, []);
  const after = { ...next, createdAt: new Timestamp(12, 0) };
  act(() => writes.receive([after]));
  await publish();
  assert.deepEqual(calls, [{ ...proposal, id: next.id, expectedAnnotationsRevision: 'r0', suggested: true }]);
  await act(() => result.current.saveAnswer(passage, 'Final answer.', after, proposal));
  act(() => writes.receive([{ ...next, note: 'Changed on another device.', createdAt: new Timestamp(15, 0) }]));
  await publish();
  act(() => writes.receive([{ ...next, note: 'Final answer.', createdAt: new Timestamp(17, 0) }]));
  await publish();
  assert.equal(calls.length, 1, 'a later save of identical words cannot restore the withdrawn location');
});

test('adding an answer preserves the personal note and the newer selection, including after a refusal', async t => {
  const { result, select, notices, writes } = await signedReader(t, 'desktop');
  select('first');
  await act(() => result.current.save('My note.'));
  const personal = result.current.lastSave;
  assert.ok(personal);
  toast.dismiss();
  select('next');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  await act(() => result.current.saveAnswer(passage, 'The explanation.'));
  assert.equal(result.current.pending?.sectionId, 'next');
  assert.equal(result.current.passages.find(p => p.kind === 'ai')?.note, 'The explanation.');
  assert.equal(result.current.passages.find(p => p.kind === 'user')?.note, 'My note.');
  assert.deepEqual(notices(), ['Note saved']);
  const first = result.current.lastSave;
  assert.ok(first);
  act(() => writes.receive([first, personal]));
  toast.dismiss();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(writes, 'save', async () => { throw new Error('Write refused'); });
  await act(() => result.current.saveAnswer(passage, 'Another answer.', first));
  assert.equal(result.current.pending?.sectionId, 'next');
  assert.equal(result.current.passages.find(p => p.kind === 'ai')?.note, 'The explanation.');
  assert.equal(result.current.passages.length, 2);
  assert.match(String(notices()[0]), /Could not save/);
});

test('replacing an AI note keeps its highlight colour on the page and in the account', async t => {
  const { result, select, writes } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  await act(() => result.current.saveAnswer(passage, 'First answer.'));
  const first = result.current.lastSave;
  assert.ok(first);
  const original = { ...first, color: 'violet' as const, createdAt: new Timestamp(9, 0) };
  act(() => writes.receive([original]));
  select('next');
  const held = heldWrite();
  const sent: Omit<UserHighlight, 'id'>[] = [];
  t.mock.method(writes, 'save', (data: Omit<UserHighlight, 'id'>) => { sent.push(data); return held.promise; });
  let replacement!: Promise<void>;
  act(() => { replacement = result.current.saveAnswer(passage, 'Better explanation.', result.current.passages[0]); });
  const during = result.current.passages.map(row => [row.id, row.note, row.color]);
  act(() => writes.receive([{ ...original, createdAt: new Timestamp(9, 0) }]));
  const whileWaiting = result.current.passages.map(row => [row.note, Boolean(row.saving)]);
  await act(async () => { held.resolve(); await replacement; });
  assert.deepEqual(during, [[first.id, 'Better explanation.', 'violet']]);
  assert.deepEqual(whileWaiting, [['Better explanation.', true]]);
  assert.equal(result.current.savedSnapshot?.annotations[0].note, 'First answer.');
  assert.deepEqual(sent.map(row => [row.note, row.color]), [['Better explanation.', 'violet']]);
  assert.equal(result.current.lastSave?.color, 'violet');
  assert.deepEqual(result.current.passages.map(row => [row.id, row.note, row.color]), [[first.id, 'Better explanation.', 'violet']]);
  assert.equal(result.current.pending?.sectionId, 'next');
});

test('a late AI replacement stays deleted after the reader removes its confirmed revision', async t => {
  const { result, select, notices, writes, holdAcknowledgement } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  await act(() => result.current.saveAnswer(passage, 'First answer.'));
  const original = result.current.lastSave;
  assert.ok(original);
  act(() => writes.receive([original]));
  const held = holdAcknowledgement();
  const deletion = heldWrite();
  t.mock.method(writes, 'remove', () => deletion.promise);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  select('next');
  let replacement!: Promise<void>;
  act(() => { replacement = result.current.saveAnswer(passage, 'Delayed answer.', original); });
  await act(async () => { t.mock.timers.tick(11_000); await replacement; });
  assert.deepEqual(result.current.passages.map(row => row.note), ['First answer.']);
  assert.ok(notices().some(title => String(title).includes('Could not save')));
  const committed = writes.rows?.[0];
  assert.ok(committed);
  act(() => writes.receive([committed]));
  assert.equal(result.current.passages[0].note, 'Delayed answer.');
  await act(async () => { assert.equal(await result.current.remove(original), false); });
  toast.dismiss();
  let removing!: Promise<boolean>;
  act(() => { removing = result.current.remove(result.current.passages[0]); });
  await act(async () => { held.resolve(); });
  await act(async () => { deletion.resolve(); assert.equal(await removing, true); });
  assert.deepEqual(notices(), ['Highlight deleted']);
  assert.deepEqual(result.current.passages, []);
  assert.equal(result.current.pending?.sectionId, 'next');
});

test('a superseded AI save cannot cover the newer answer or announce success twice', async t => {
  const { result, select, notices, writes } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  select('next');
  const first = heldWrite();
  const second = heldWrite();
  const saves = [first, second];
  t.mock.method(writes, 'save', () => saves.shift()!.promise);
  let older!: Promise<void>;
  let newer!: Promise<void>;
  act(() => { older = result.current.saveAnswer(passage, 'Older answer.'); });
  act(() => { newer = result.current.saveAnswer(passage, 'Newer answer.'); });
  await act(async () => { first.resolve(); await older; });
  const during = result.current.passages.map(row => [row.note, Boolean(row.saving)]);
  await act(async () => { second.resolve(); await newer; });
  assert.deepEqual(during, [['Newer answer.', true]]);
  assert.deepEqual(result.current.passages.map(row => row.note), ['Newer answer.']);
  assert.equal(result.current.lastSave?.note, 'Newer answer.');
  assert.deepEqual(notices(), ['Note saved']);
  assert.equal(result.current.pending?.sectionId, 'next');
});

test('a refused deletion leaves a new answer on the same passage intact', async t => {
  const { result, writes } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  await act(() => result.current.saveAnswer(passage, 'First answer.'));
  const original = result.current.lastSave;
  assert.ok(original);
  act(() => writes.receive([original]));
  const deletion = heldWrite();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(writes, 'remove', () => deletion.promise);
  let removing!: Promise<boolean>;
  act(() => { removing = result.current.remove(result.current.passages[0]); });
  let adding!: Promise<void>;
  act(() => { adding = result.current.saveAnswer(passage, 'New answer.', original); });
  await act(async () => { deletion.reject(new Error('Refused')); assert.equal(await removing, false); await adding; });
  assert.deepEqual(result.current.passages.map(row => row.note), ['New answer.']);
});

for (const replacement of ['A replacement.', 'Original answer.']) {
  test(`a pending menu cannot delete a second save of “${replacement}”`, async t => {
    const { result, writes, holdAcknowledgement } = await signedReader(t, 'desktop');
    const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
    let first!: Promise<void>;
    act(() => { first = result.current.saveAnswer(passage, 'Original answer.'); });
    const menu = result.current;
    assert.ok(menu.passages[0].saving);
    await act(() => first);
    const original = result.current.lastSave;
    assert.ok(original);
    act(() => writes.receive([original]));
    const save = holdAcknowledgement();
    const removed = t.mock.method(writes, 'remove');
    let saving!: Promise<void>;
    let deleting!: Promise<boolean>;
    await act(async () => { saving = result.current.saveAnswer(passage, replacement, original); });
    act(() => { deleting = menu.remove(menu.passages[0]); });
    await act(async () => { save.resolve(); await saving; assert.equal(await deleting, false); });
    assert.equal(removed.mock.callCount(), 0);
    assert.equal(result.current.passages[0].note, replacement);
  });
}

async function committedAnswer(t: TestContext, withClock = false) {
  const reader = await signedReader(t, 'desktop');
  const { result, writes, holdAcknowledgement } = reader;
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  const save = holdAcknowledgement();
  const removed = t.mock.method(writes, 'remove');
  if (withClock) t.mock.timers.enable({ apis: ['setTimeout'] });
  let saving!: Promise<void>;
  await act(async () => { saving = result.current.saveAnswer(passage, 'The same answer.'); });
  const committed = writes.rows?.[0];
  assert.ok(committed);
  return { ...reader, committed, removed, acknowledge: () => act(async () => { save.resolve(); await saving; }) };
}

test('a pending answer cannot authorize deletion of identical words already rewritten in the cache', async t => {
  const { result, writes, committed, acknowledge, removed, notices } = await committedAnswer(t);
  const original = result.current.passages[0];
  const newer = { ...committed, createdAt: new Timestamp(11, 0) };
  writes.rows = [newer];
  const readsAtSave = writes.lookups.slice();
  await act(async () => { assert.equal(await result.current.remove(original), false); });
  assert.deepEqual(writes.lookups, readsAtSave);
  assert.equal(removed.mock.callCount(), 0);
  assert.equal(result.current.passages[0], original);
  assert.match(String(notices()[0]), /Check Notes.*try again/);
  await acknowledge();
  act(() => writes.receive([newer]));
  assert.deepEqual(result.current.passages[0].createdAt, newer.createdAt);
  await act(async () => { assert.equal(await result.current.remove(original), false); });
  assert.equal(removed.mock.callCount(), 0);
  assert.deepEqual(writes.lookups, readsAtSave);
  await act(async () => { assert.equal(await result.current.remove(result.current.passages[0]), true); });
  assert.equal(removed.mock.callCount(), 1);
  assert.deepEqual(writes.lookups, [...readsAtSave, 'server']);
});

test('a replacement disappears when a ready listener skips the save and confirms its removal', async t => {
  const { result, writes, holdAcknowledgement } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  await act(() => result.current.saveAnswer(passage, 'Original answer.'));
  assert.ok(result.current.lastSave);
  const original = { ...result.current.lastSave, createdAt: new Timestamp(9, 0) };
  act(() => writes.receive([original]));
  const save = holdAcknowledgement();
  let replacement!: Promise<void>;
  await act(async () => { replacement = result.current.saveAnswer(passage, 'A replacement.', original); });
  assert.equal(result.current.passages[0].note, 'A replacement.');
  act(() => writes.receive([]));
  assert.deepEqual(result.current.passages, []);
  await act(async () => { save.resolve(); await replacement; });
  assert.deepEqual(result.current.savedSnapshot?.annotations, []);
  assert.deepEqual(result.current.passages, []);
});

test('a queued deletion keeps identical words written after Delete and before the first transaction read', async t => {
  const { result, writes, committed, acknowledge, removed, notices } = await committedAnswer(t);
  act(() => writes.receive([committed]));
  let removing!: Promise<boolean>;
  act(() => { removing = result.current.remove(result.current.passages[0]); });
  const newer = { ...committed, createdAt: new Timestamp(11, 0) };
  act(() => writes.receive([newer]));
  await acknowledge();
  assert.equal(await removing, false);
  assert.equal(removed.mock.callCount(), 0);
  assert.deepEqual(result.current.passages[0].createdAt, newer.createdAt);
  assert.match(String(notices()[0]), /Check Notes.*try again/);
});

for (const state of ['missing', 'unstamped', 'local', 'outdated']) {
  test(`Delete keeps an unconfirmed answer visible when the cache entry is ${state}`, async t => {
    const { result, writes, committed, acknowledge, removed, notices } = await committedAnswer(t);
    if (state === 'missing') writes.cache = null;
    if (state === 'unstamped') writes.cache = [{ ...committed, createdAt: undefined }];
    if (state === 'local') writes.unconfirmed = true;
    if (state === 'outdated') writes.cache = [{ ...committed, note: 'An earlier answer.' }];
    await act(async () => { assert.equal(await result.current.remove(result.current.passages[0]), false); });
    assert.equal(removed.mock.callCount(), 0);
    assert.match(String(notices()[0]), /Check Notes.*try again/);
    assert.equal(result.current.passages[0].note, committed.note);
    await acknowledge();
    assert.equal(result.current.passages[0].note, committed.note);
    act(() => writes.receive([committed]));
    await act(async () => { assert.equal(await result.current.remove(result.current.passages[0]), true); });
    assert.equal(removed.mock.callCount(), 1);
    assert.deepEqual(result.current.passages, []);
  });
}

test('a pending deletion can use the listener’s confirmed row when the cache is unavailable', async t => {
  const { result, writes, committed, acknowledge, removed } = await committedAnswer(t);
  writes.cache = null;
  act(() => writes.receive([committed]));
  let removing!: Promise<boolean>;
  act(() => { removing = result.current.remove(result.current.passages[0]); });
  await acknowledge();
  assert.equal(await removing, true);
  assert.equal(removed.mock.callCount(), 1);
  assert.deepEqual(result.current.passages, []);
});

test('a queued deletion cannot use a confirmed revision after the active account changes', async t => {
  const { result, firebase, writes, committed, acknowledge, removed } = await committedAnswer(t);
  act(() => writes.receive([committed]));
  let removing!: Promise<boolean>;
  act(() => { removing = result.current.remove(result.current.passages[0]); });
  firebase.auth.currentUser = { uid: 'another-reader', getIdToken: async () => 'another-token' };
  await acknowledge();
  assert.equal(await removing, false);
  assert.equal(removed.mock.callCount(), 0);
});

test('a save response cannot restore a highlight already removed by the listener', async t => {
  const { result, writes, committed, acknowledge } = await committedAnswer(t);
  act(() => writes.receive([committed]));
  act(() => writes.receive([]));
  await acknowledge();
  assert.deepEqual(result.current.savedSnapshot?.annotations, []);
  assert.deepEqual(result.current.passages, []);
});

for (const timing of ['before', 'after']) {
  test(`a late save cannot restore a highlight the listener saw and removed ${timing} the timeout`, async t => {
    const { result, writes, committed, acknowledge } = await committedAnswer(t, true);
    if (timing === 'after') await act(async () => { t.mock.timers.tick(11_000); });
    act(() => writes.receive([committed]));
    act(() => writes.receive([]));
    if (timing === 'before') await act(async () => { t.mock.timers.tick(11_000); });
    assert.deepEqual(result.current.passages, []);
    await acknowledge();
    assert.equal(result.current.lastSave, null);
    assert.deepEqual(result.current.savedSnapshot?.annotations, []);
    assert.deepEqual(result.current.passages, []);
  });
}

test('a late save cannot trade a visible revision for identical words from a newer cache entry', async t => {
  const { result, writes, committed, acknowledge, removed } = await committedAnswer(t, true);
  act(() => writes.receive([committed]));
  await act(async () => { t.mock.timers.tick(11_000); });
  assert.deepEqual(result.current.passages[0].createdAt, committed.createdAt);
  writes.rows = [{ ...committed, createdAt: new Timestamp(11, 0) }];
  let removing!: Promise<boolean>;
  act(() => { removing = result.current.remove(result.current.passages[0]); });
  await acknowledge();
  assert.equal(await removing, false);
  assert.equal(removed.mock.callCount(), 0);
});

test('a menu opened before the listener answered cannot adopt the stamp of a later rewrite', async t => {
  const { result, writes, committed, acknowledge, removed } = await committedAnswer(t);
  await acknowledge();
  const original = result.current.passages[0];
  assert.equal(original.createdAt, undefined);
  const newer = { ...committed, createdAt: new Timestamp(11, 0) };
  act(() => writes.receive([newer]));
  await act(async () => { assert.equal(await result.current.remove(original), false); });
  assert.equal(removed.mock.callCount(), 0);
  assert.deepEqual(result.current.passages[0].createdAt, newer.createdAt);
});

test('a save cannot cover a newer confirmed answer if the listener skips the first revision', async t => {
  const { result, writes, committed, acknowledge } = await committedAnswer(t);
  const newer = { ...committed, note: 'Changed on my other computer.', createdAt: new Timestamp(11, 0) };
  act(() => writes.receive([newer]));
  await acknowledge();
  assert.equal(result.current.passages[0].note, newer.note);
  assert.deepEqual(result.current.passages[0].createdAt, newer.createdAt);
});

test('a save acknowledgement cannot hide the newer version already confirmed by the listener', async t => {
  const { result, writes, committed, acknowledge, removed } = await committedAnswer(t);
  act(() => writes.receive([committed]));
  const menu = result.current;
  const newer = { ...committed, note: 'Changed on my other computer.', color: 'violet' as const, createdAt: new Timestamp(11, 0) };
  act(() => writes.receive([newer]));
  await acknowledge();
  assert.deepEqual(result.current.savedSnapshot?.annotations, [newer]);
  assert.equal(result.current.passages[0].note, newer.note);
  assert.equal(result.current.passages[0].color, newer.color);
  assert.deepEqual(result.current.passages[0].createdAt, newer.createdAt);
  await act(async () => { assert.equal(await menu.remove(menu.passages[0]), false); });
  assert.equal(removed.mock.callCount(), 0);
  await act(async () => { assert.equal(await result.current.remove(result.current.passages[0]), true); });
  assert.equal(removed.mock.callCount(), 1);
});

test('a queued deletion keeps the same answer saved again while Firestore retries the delete', async t => {
  const { result, writes, committed, acknowledge, removed } = await committedAnswer(t);
  act(() => writes.receive([committed]));
  let removing!: Promise<boolean>;
  writes.retryDelete = [{ ...committed, createdAt: new Timestamp(11, 0) }];
  act(() => { removing = result.current.remove(result.current.passages[0]); });
  await acknowledge();
  assert.equal(await removing, false);
  assert.equal(removed.mock.callCount(), 0);
  assert.deepEqual(writes.rows?.[0].createdAt, new Timestamp(11, 0));
  assert.equal(result.current.passages[0].note, 'The same answer.');
});

test('a note saved just before a rejected delete stays in the reader', async t => {
  const { result, writes, holdAcknowledgement } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  const save = holdAcknowledgement();
  const deletion = heldWrite();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(writes, 'remove', () => deletion.promise);
  let saving!: Promise<void>;
  let removing!: Promise<boolean>;
  await act(async () => { saving = result.current.saveAnswer(passage, 'The saved answer.'); });
  const committed = writes.rows?.[0];
  assert.ok(committed);
  act(() => writes.receive([committed]));
  act(() => { removing = result.current.remove(result.current.passages[0]); });
  await act(async () => { save.resolve(); await saving; });
  assert.equal(result.current.passages.length, 0);
  await act(async () => { deletion.reject(new Error('Refused')); assert.equal(await removing, false); });
  assert.deepEqual(result.current.passages.map(row => [row.note, row.saving]), [['The saved answer.', undefined]]);
});

test('a refused deletion on a previous visit cannot bring a note into a fresh copy of the paper', async t => {
  const { result, writes, rerender } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
  await act(() => result.current.saveAnswer(passage, 'Saved on the earlier visit.'));
  const original = result.current.lastSave;
  assert.ok(original);
  act(() => writes.receive([original]));
  const deletion = heldWrite();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(writes, 'remove', () => deletion.promise);
  let removing!: Promise<boolean>;
  await act(async () => { removing = result.current.remove(result.current.passages[0]); });
  rerender({ id: 'other', visible: true });
  rerender({ id: 'notes', visible: true });
  await act(async () => { deletion.reject(new Error('Refused')); assert.equal(await removing, false); });
  assert.deepEqual(result.current.passages, []);
});

test('highlighting the same multi-block selection again keeps its note and both ends', async t => {
  const { result, writes } = await signedReader(t, 'desktop');
  const passage = { sectionId: 'b3', paragraphIndex: 0, quote: 'In this study', occurrence: 1, endSectionId: 'b5', endQuote: 'the conclusion.' };
  const sent = t.mock.method(writes, 'save');
  act(() => result.current.begin(passage));
  await act(() => result.current.save('Check the estimate.', 'violet'));
  const original = result.current.lastSave;
  assert.ok(original);
  act(() => writes.receive([original]));
  const id = result.current.passages[0].id;
  act(() => result.current.begin(passage));
  await act(() => result.current.save('', 'sky'));
  assert.equal(result.current.passages.length, 1);
  assert.equal(result.current.passages[0].id, id);
  assert.equal(result.current.passages[0].note, 'Check the estimate.');
  assert.equal(result.current.passages[0].color, 'sky');
  assert.equal(sent.mock.calls.at(-1)?.arguments[0].note, 'Check the estimate.');
  for (const other of [{ ...passage, occurrence: 0 }, { ...passage, endSectionId: 'b6' }]) {
    act(() => result.current.begin(other));
    await act(() => result.current.save(''));
    assert.equal(result.current.passages.find(item => item.id === id)?.note, 'Check the estimate.');
    assert.equal(result.current.passages.filter(item => item.note).length, 1);
  }
  assert.equal(result.current.passages.length, 3);
});

test('a note that would overwrite the same passage with too many characters stays editable', async t => {
  const { result, select, writes, notices } = await signedReader(t, 'desktop');
  const prior = 'a'.repeat(MAX_NOTE_LENGTH - 6);
  select('b1');
  await act(() => result.current.save(prior));
  const original = result.current.lastSave;
  assert.ok(original);
  act(() => writes.receive([original]));
  toast.dismiss();
  const sent = t.mock.method(writes, 'save');
  select('b1');
  await act(() => result.current.save('More than four.'));
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(result.current.passages[0].note, prior);
  assert.equal(result.current.pending?.sectionId, 'b1');
  assert.match(String(notices()[0]), /shorten/i);
  await act(() => result.current.save('More'));
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(result.current.passages[0].note, 'More\n\n' + prior);
});

test('highlighting the exact passage of an agent note changes the color without taking ownership', async t => {
  const { result, select, writes } = await signedReader(t, 'desktop');
  const original = {
    paperId: 'notes', paperTitle: 'The current paper', level: 'full-text', language: 'en', kind: 'agent' as const,
    sectionId: 'b3', paragraphIndex: 0, quote: 'An annotated passage.', note: 'See the second estimate.',
  };
  const id = buildHighlightId(original);
  act(() => writes.receive([{ ...original, id }]));
  const sent = t.mock.method(writes, 'save');
  select('b3');
  await act(() => result.current.save('', 'violet'));
  assert.equal(result.current.passages[0].note, original.note);
  assert.equal(result.current.passages[0].kind, 'agent');
  assert.equal(result.current.passages[0].color, 'violet');
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(sent.mock.calls[0].arguments[0].color, 'violet');
  assert.equal('note' in sent.mock.calls[0].arguments[0], false);
  assert.equal('kind' in sent.mock.calls[0].arguments[0], false);
});

for (const timing of ['during', 'after']) {
  test(`an old snapshot delivered ${timing} deletion never puts the removed highlight back above the next note`, async t => {
    const { result, old, writes, removed } = await nestedPassages(t);
    const first = { ...old, createdAt: new Timestamp(10, 7) };
    const next = { ...old, sectionId: 'b2', quote: 'Livingston recorded the signal.', createdAt: new Timestamp(9, 0) };
    const remaining = { ...next, id: buildHighlightId(next) };
    act(() => writes.receive([first, remaining]));
    const deletion = heldWrite();
    removed.mock.mockImplementationOnce(() => deletion.promise);
    let removing!: Promise<boolean>;
    await act(async () => { removing = result.current.remove(result.current.passages[0]); });
    assert.deepEqual(removed.mock.calls.map(call => call.arguments), [[first.id]]);
    assert.deepEqual(result.current.passages, [remaining]);

    // The listener decodes the same server revision into a new object.
    const echo = () => writes.receive([{ ...first, createdAt: new Timestamp(10, 7) }, remaining]);
    if (timing === 'during') act(echo);
    await act(async () => { deletion.resolve(); assert.equal(await removing, true); });
    if (timing === 'after') act(echo);
    assert.deepEqual(result.current.passages, [remaining], 'the surviving note must not move down and back up');
    act(() => writes.receive([remaining]));
    assert.deepEqual(result.current.passages, [remaining]);
  });
}

test('a later save of identical words is visible even if the listener skipped the empty snapshot', async t => {
  const { result, old, writes } = await nestedPassages(t);
  const first = { ...old, createdAt: new Timestamp(10, 7) };
  act(() => writes.receive([first]));
  await act(async () => { assert.equal(await result.current.remove(result.current.passages[0]), true); });
  assert.deepEqual(result.current.passages, []);
  const newer = { ...first, createdAt: new Timestamp(10, 8) };
  act(() => writes.receive([newer]));
  assert.deepEqual(result.current.passages, [newer]);
});

test('a failed delete restores the original revision and a later snapshot keeps it visible', async t => {
  const { result, old, writes, removed } = await nestedPassages(t);
  const first = { ...old, createdAt: new Timestamp(10, 7) };
  act(() => writes.receive([first]));
  const deletion = heldWrite();
  t.mock.method(console, 'warn', () => {});
  removed.mock.mockImplementationOnce(() => deletion.promise);
  let removing!: Promise<boolean>;
  await act(async () => { removing = result.current.remove(result.current.passages[0]); });
  assert.deepEqual(result.current.passages, []);
  await act(async () => { deletion.reject(new Error('Refused')); assert.equal(await removing, false); });
  assert.deepEqual(result.current.passages, [first]);
  act(() => writes.receive([{ ...first, createdAt: new Timestamp(10, 7) }]));
  assert.deepEqual(result.current.passages, [first]);
});

test('a deletion awaiting the listener belongs only to the current visit to the paper', async t => {
  const { result, old, writes, rerender } = await nestedPassages(t);
  const first = { ...old, createdAt: new Timestamp(10, 7) };
  act(() => writes.receive([first]));
  await act(async () => { assert.equal(await result.current.remove(result.current.passages[0]), true); });
  rerender({ id: 'other', visible: true });
  rerender({ id: 'notes', visible: true });
  act(() => writes.receive([first]));
  assert.deepEqual(result.current.passages, [first]);
});

for (const [timing, outcome] of [['before', 'conflict'], ['after', 'conflict'], ['after', 'success'], ['after', 'newer'], ['after', 'removed']] as const) {
  test(`a delete refused ${timing} timeout respects a queued chat answer’s outcome (${outcome})`, async t => {
    const { result, writes, holdAcknowledgement } = await signedReader(t, 'desktop');
    const passage = { sectionId: 'first', quote: 'An annotated passage.', buildId: null };
    await act(() => result.current.saveAnswer(passage, 'First answer.'));
    assert.ok(result.current.lastSave);
    const original = { ...result.current.lastSave, createdAt: new Timestamp(10, 7) };
    act(() => writes.receive([original]));
    const deletion = heldWrite();
    t.mock.method(console, 'warn', () => {});
    t.mock.method(writes, 'remove', () => deletion.promise);
    let removing!: Promise<boolean>;
    act(() => { removing = result.current.remove(result.current.passages[0]); });
    assert.equal(result.current.passages.length, 0);
    if (timing === 'after') t.mock.timers.enable({ apis: ['setTimeout'] });
    const delayed = outcome === 'newer' || outcome === 'removed' ? holdAcknowledgement() : null;
    let adding!: Promise<void>;
    act(() => { adding = result.current.saveAnswer(passage, 'New answer.', outcome === 'conflict' ? null : original); });
    assert.equal(result.current.passages[0].note, 'New answer.');
    if (timing === 'after') await act(async () => { t.mock.timers.tick(11_000); await adding; });
    await act(async () => { deletion.reject(new Error('Refused')); assert.equal(await removing, false); await adding; });
    if (delayed) {
      assert.equal(writes.rows?.[0]?.note, 'New answer.');
      const newer = { ...original, note: 'Edited elsewhere.', createdAt: new Timestamp(11, 0) };
      const rows = outcome === 'newer' ? [newer] : [];
      act(() => writes.receive(rows));
      await act(async () => { delayed.resolve(); });
      assert.deepEqual(result.current.passages.map(row => row.note), rows.map(row => row.note));
      assert.notEqual(result.current.lastSave?.note, 'New answer.');
      return;
    }
    const visible = outcome === 'success' ? 'New answer.' : original.note;
    assert.deepEqual(result.current.passages.map(row => row.note), [visible]);
    if (outcome === 'conflict') {
      act(() => writes.receive([original]));
      assert.deepEqual(result.current.passages.map(row => row.note), [original.note]);
    }
  });
}
