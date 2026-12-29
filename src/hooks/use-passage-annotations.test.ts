import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, renderHook } from '@testing-library/react';
import { loadPassageAnnotations } from '../../tests/dom/component-modules.ts';
import type { UserHighlight } from '../services/user-highlight-service.ts';

const first = { sectionId: 'p3', paragraphIndex: 0, quote: 'the first passage of the paper', occurrence: 0 };
const second = { sectionId: 'p7', paragraphIndex: 0, quote: 'a later passage of the paper', occurrence: 0 };

/** The agent's writes in the module the last `reader` loaded, answered by the test. */
let agent: Awaited<ReturnType<typeof loadPassageAnnotations>>['agent'];
/** Answers the agent's `index`th write as stored. */
const store = (index: number, id: string) => agent.agentSaves[index].answer({ saved: { ...agent.agentSaves[index].input, id } as UserHighlight });
const refuse = (index: number, refused = false) => agent.agentSaves[index].answer({ saved: null, refused });
type Placed = Exclude<ReturnType<Awaited<ReturnType<typeof reader>>['current']['place']>, null>;
const saving = (placed: Placed | null) => (placed && 'saved' in placed ? placed : assert.fail(`not placed: ${JSON.stringify(placed)}`));

test('the editor receives confirmed saved annotations separately from optimistic edits and only for the current account and paper', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'paperTokDesktop');
  Object.defineProperty(globalThis, 'paperTokDesktop', { value: {}, configurable: true });
  const loaded = await loadPassageAnnotations();
  const { result, rerender, unmount } = renderHook(({ uid, paperId }) => loaded.usePassageAnnotations({
    uid, paperId, paper: { title: 'A paper' }, level: 'full-text', language: 'en',
  }), { initialProps: { uid: 'reader-1', paperId: 'W1' } });
  t.after(async () => {
    unmount();
    await loaded.close();
    if (descriptor) Object.defineProperty(globalThis, 'paperTokDesktop', descriptor);
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const watcher = loaded.agent.highlightWatches[0];
  const stored: UserHighlight = { id: 'h-saved', ...first, paperId: 'W1', paperTitle: 'A paper', level: 'full-text', language: 'en', kind: 'user' };
  act(() => watcher.receive([stored], 'ready'));
  assert.deepEqual(result.current.savedSnapshot, { uid: 'reader-1', paperId: 'W1', status: 'ready', annotations: [stored] });
  act(() => { result.current.place(second, { note: 'Awaiting the account.' }); });
  assert.equal(result.current.annotations.length, 2);
  assert.deepEqual(result.current.savedSnapshot?.annotations, [stored], 'a pending new mark is not a confirmed snapshot');
  act(() => watcher.receive([stored], 'unavailable'));
  assert.equal(result.current.savedSnapshot?.status, 'unavailable');
  rerender({ uid: 'reader-2', paperId: 'W2' });
  assert.equal(watcher.active, false);
  assert.deepEqual(result.current.savedSnapshot, { uid: 'reader-2', paperId: 'W2', status: 'checking', annotations: [] });
});

test('in the Mac app, highlights that could not be loaded are asked for again by a new watcher, which checks until the account answers', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'paperTokDesktop');
  Object.defineProperty(globalThis, 'paperTokDesktop', { value: {}, configurable: true });
  const loaded = await loadPassageAnnotations();
  const { result, unmount } = renderHook(() => loaded.usePassageAnnotations({
    uid: 'reader-1', paperId: 'W1', paper: { title: 'A paper' }, level: 'full-text', language: 'en',
  }));
  t.after(async () => {
    unmount();
    await loaded.close();
    if (descriptor) Object.defineProperty(globalThis, 'paperTokDesktop', descriptor);
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const stored: UserHighlight = { id: 'h-saved', ...first, paperId: 'W1', paperTitle: 'A paper', level: 'full-text', language: 'en', kind: 'user' };
  const [dead] = loaded.agent.highlightWatches;
  // The watcher's listener ended on an error: Firestore never asks again on its own.
  act(() => dead.receive([stored], 'unavailable'));
  act(() => result.current.resubscribe());

  assert.equal(dead.active, false, 'the old watcher is stopped');
  assert.equal(loaded.agent.highlightWatches.length, 2, 'a new one asks the account');
  const [, again] = loaded.agent.highlightWatches;
  assert.deepEqual([again.uid, again.paperId], ['reader-1', 'W1']);
  assert.equal(result.current.savedSnapshot?.status, 'checking');
  // A new watcher first says it has heard nothing: the highlights already shown stay on the page.
  act(() => again.receive([], 'checking'));
  assert.deepEqual(result.current.annotations.map(row => row.id), ['h-saved']);
  assert.deepEqual(result.current.savedSnapshot?.annotations, [stored]);
  act(() => again.receive([stored], 'ready'));
  assert.deepEqual(result.current.savedSnapshot, { uid: 'reader-1', paperId: 'W1', status: 'ready', annotations: [stored] });
});

async function reader(t: test.TestContext) {
  const loaded = await loadPassageAnnotations();
  const { usePassageAnnotations, close } = loaded;
  agent = loaded.agent;
  // The stub's refusals are logged by the service; they are this test's subject, not noise to read.
  t.mock.method(console, 'warn', () => {});
  const { result, unmount } = renderHook(() => usePassageAnnotations({
    uid: 'reader-1', paperId: 'W1', paper: { title: 'A paper' }, level: 'full-text', language: 'en',
  }));
  t.after(async () => { unmount(); await close(); });
  await act(async () => {});
  return result;
}

test('a highlight is on the page, and its editor closed, before the write is answered', async t => {
  const result = await reader(t);
  act(() => result.current.begin(first));
  let shown = 0;
  let saving = Promise.resolve<unknown>(undefined);
  act(() => { saving = result.current.highlight('teal', () => { shown += 1; }); });

  assert.equal(result.current.pending, null);
  assert.deepEqual(result.current.annotations.map(item => [item.quote, item.color, item.kind]), [[first.quote, 'teal', 'user']]);
  assert.equal(shown, 1);

  // The write is refused: the mark comes back off and the passage is open again to retry.
  await act(async () => { assert.deepEqual(await saving, { saved: null, failed: 'reopened' }); });
  assert.deepEqual(result.current.annotations, []);
  assert.deepEqual(result.current.pending, first);
});

test('a note is shown the same way, with its words', async t => {
  const result = await reader(t);
  act(() => result.current.begin(first));
  let saving = Promise.resolve<unknown>(undefined);
  act(() => { saving = result.current.saveNote('  Check Lemma 3.  '); });

  assert.equal(result.current.pending, null);
  assert.deepEqual(result.current.annotations.map(item => item.note), ['Check Lemma 3.']);
  await act(async () => { await saving; });
});

test('a desktop draft stays open while the account is checking or only cached highlights are available', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { value: {}, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const result = await reader(t);
  const shown = t.mock.fn();
  act(() => result.current.begin(first));
  for (const status of ['checking', 'cached', 'unavailable'] as const) {
    act(() => agent.highlightWatches[0].receive([], status));
    await act(async () => {
      const outcome = await result.current.saveNote('A private draft.', 'sky', shown);
      assert.equal(outcome.failed, 'reopened');
    });
    assert.equal(shown.mock.callCount(), 0);
    assert.deepEqual(result.current.pending, first);
    assert.deepEqual(result.current.annotations, []);
  }
});

test('a passage begun while a write is out stays open when that write fails', async t => {
  const result = await reader(t);
  act(() => result.current.begin(first));
  let saving = Promise.resolve<unknown>(undefined);
  act(() => {
    saving = result.current.highlight();
    result.current.begin(second);
  });
  // Not 'reopened': the editor on screen is another passage's, and the failure is not its own.
  await act(async () => { assert.deepEqual(await saving, { saved: null, failed: 'elsewhere' }); });

  assert.deepEqual(result.current.pending, second);
  assert.deepEqual(result.current.annotations, []);
});

test('a mark deleted while its write is out stays deleted, and its passage closed, when the write fails', async t => {
  const result = await reader(t);
  act(() => result.current.begin(first));
  let saving = Promise.resolve<unknown>(undefined);
  let removing!: ReturnType<typeof result.current.remove>;
  act(() => {
    saving = result.current.highlight();
  });
  act(() => { removing = result.current.remove(result.current.annotations[0]); });
  assert.deepEqual(result.current.annotations, []);

  // No failure to report: the reader had already taken the mark off.
  await act(async () => {
    assert.deepEqual(await saving, { saved: null });
    await removing;
  });
  assert.deepEqual(result.current.annotations, []);
  assert.equal(result.current.pending, null);
});

test('the agent\'s highlight goes on the page as the agent\'s, and leaves the passage the reader has open alone', async t => {
  const result = await reader(t);
  act(() => result.current.begin(first));
  const placing: { value: ReturnType<typeof result.current.place> } = { value: null };
  act(() => { placing.value = result.current.place(second, { color: 'violet', note: '  The main result.  ' }); });
  const placed = placing.value;

  assert.deepEqual(result.current.annotations.map(item => [item.quote, item.kind, item.color, item.note]), [[second.quote, 'agent', 'violet', 'The main result.']]);
  assert.equal(placed?.id, result.current.annotations[0].id);
  assert.deepEqual(result.current.pending, first);
  // The same passage again is the one already there, not a second mark.
  act(() => { assert.deepEqual(result.current.place(second, {}), { id: placed?.id, existing: true, own: true }); });
  assert.equal(result.current.annotations.length, 1);

  // The write is refused: the mark comes back off, and the reader's passage is still theirs.
  await act(async () => {
    refuse(0);
    assert.equal(await saving(placed).saved, 'failed');
  });
  assert.deepEqual(result.current.annotations, []);
  assert.deepEqual(result.current.pending, first);
});

test('a refusal by the account\'s rules is told apart from a write that failed', async t => {
  const result = await reader(t);
  const placing: { value: Placed | null } = { value: null };
  act(() => { placing.value = result.current.place(second, {}); });
  await act(async () => {
    refuse(0, true);
    assert.equal(await saving(placing.value).saved, 'refused');
  });
  assert.deepEqual(result.current.annotations, []);
});

test('a note the agent could not save leaves its highlight on the page as it was', async t => {
  const result = await reader(t);
  const placing: { value: Placed | null } = { value: null };
  act(() => { placing.value = result.current.place(second, {}); });
  const id = saving(placing.value).id;
  await act(async () => {
    store(0, id);
    assert.equal(await saving(placing.value).saved, 'saved');
  });
  act(() => { placing.value = result.current.place(second, { note: 'Why it matters.' }); });
  assert.equal(saving(placing.value).replaced, true);
  await act(async () => {
    refuse(1);
    assert.equal(await saving(placing.value).saved, 'failed');
  });
  assert.deepEqual(result.current.annotations.map(item => [item.id, item.kind, item.note]), [[id, 'agent', undefined]]);
});

test('an answer that comes after the agent was told its write failed is taken back from the account', async t => {
  const result = await reader(t);
  // The patience for a write runs out at once; every other timer is left alone.
  const patience: Array<() => void> = [];
  const setTimer = window.setTimeout.bind(window);
  t.mock.method(window, 'setTimeout', (callback: () => void, delay?: number) => (delay === 10_000 ? patience.push(callback) : setTimer(callback, delay)));
  const placing: { value: Placed | null } = { value: null };
  act(() => { placing.value = result.current.place(second, {}); });
  const id = saving(placing.value).id;
  await act(async () => {
    patience[0]();
    assert.equal(await saving(placing.value).saved, 'failed');
  });
  assert.equal(result.current.annotations.length, 0);
  await act(async () => { store(0, id); });
  assert.deepEqual(agent.agentRemovals, [{ id }]);

  // A late note is taken back by writing the highlight back as it was.
  act(() => { placing.value = result.current.place(first, {}); });
  const noted = saving(placing.value).id;
  await act(async () => {
    store(1, noted);
    await saving(placing.value).saved;
  });
  act(() => { placing.value = result.current.place(first, { note: 'Why it matters.' }); });
  await act(async () => {
    patience[2]();
    await saving(placing.value).saved;
  });
  assert.deepEqual(result.current.annotations.map(item => [item.id, item.note]), [[noted, undefined]]);
  await act(async () => { store(2, noted); });
  assert.deepEqual(agent.agentRemovals.slice(1).map(removal => [removal.id, removal.restore?.note, removal.restore?.kind]), [[noted, undefined, 'agent']]);
});

test('the agent never places over a passage the reader highlighted, and leaves their list as it is', async t => {
  const result = await reader(t);
  act(() => result.current.begin(first));
  let saving = Promise.resolve<unknown>(undefined);
  act(() => { saving = result.current.highlight('teal'); });
  const before = result.current.annotations;
  act(() => { assert.deepEqual(result.current.place(first, { note: 'The agent’s note.' }), { id: before[0].id, existing: true, own: false }); });
  assert.equal(result.current.annotations, before);
  await act(async () => { await saving; });
});

test('the agent can give a note to its own highlight while that highlight is still being saved', async t => {
  const result = await reader(t);
  const placing: { value: Placed | null } = { value: null };
  // Both calls before the page renders again, as two calls of the agent's can arrive.
  act(() => {
    result.current.place(second, {});
    placing.value = result.current.place(second, { note: 'Why it matters.' });
  });
  assert.equal(saving(placing.value).replaced, true);
  assert.deepEqual(result.current.annotations.map(item => [item.kind, item.note]), [['agent', 'Why it matters.']]);
  await act(async () => {
    refuse(0);
    refuse(1);
    await saving(placing.value).saved;
  });
});

test('a passage the reader highlights while the agent\'s write is out is theirs: the agent cannot add a note to it', async t => {
  const result = await reader(t);
  act(() => result.current.begin(first));
  let answer: unknown = null;
  let writing = Promise.resolve<unknown>(undefined);
  act(() => {
    result.current.place(first, {});
    writing = result.current.highlight('teal');
    answer = result.current.place(first, { note: 'The agent’s note.' });
  });
  assert.equal(answer && typeof answer === 'object' && 'existing' in answer, true);
  assert.deepEqual(result.current.annotations.map(item => [item.kind, item.note]), [['user', undefined]]);
  await act(async () => {
    refuse(0);
    await writing;
  });
});

test('offline the agent places nothing', async t => {
  const result = await reader(t);
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  t.after(() => Reflect.deleteProperty(navigator, 'onLine'));
  act(() => { assert.equal(result.current.place(second, {}), null); });
  assert.deepEqual(result.current.annotations, []);
});

test('offline nothing is shown and the passage stays open', async t => {
  const result = await reader(t);
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  t.after(() => Reflect.deleteProperty(navigator, 'onLine'));
  act(() => result.current.begin(first));
  let shown = 0;
  await act(async () => { assert.deepEqual(await result.current.highlight(undefined, () => { shown += 1; }), { saved: null, failed: 'reopened' }); });

  assert.equal(shown, 0);
  assert.deepEqual(result.current.annotations, []);
  assert.deepEqual(result.current.pending, first);
});


test('saving a translated wrapper takes ownership of the canonical annotation without creating another ID', async t => {
  const result = await reader(t);
  let placed: Placed | null = null;
  act(() => { placed = result.current.place(first, { note: 'Agent note.' }); });
  const id = saving(placed).id;
  await act(async () => { store(0, id); await saving(placed).saved; });
  const translated = { ...first, sectionId: 'e:build:b3', quote: 'El pasaje traducido del artículo' };
  act(() => result.current.begin(translated));
  let writing = Promise.resolve<unknown>(undefined);
  act(() => { writing = result.current.saveNote('My own note.', 'teal', undefined, { existingId: id }); });
  assert.deepEqual(result.current.annotations.map(row => [row.id, row.quote, row.kind, row.note]), [[id, first.quote, 'user', 'My own note.\n\nFrom your agent\nAgent note.']]);
  await act(async () => { await writing; });
  assert.equal(result.current.annotations.length, 1, 'a refused write restores the previous annotation');
  assert.equal(result.current.annotations[0].id, id);
  assert.equal(result.current.annotations[0].kind, 'agent');
  assert.equal(result.current.pending?.quote, translated.quote, 'retry stays on the words currently being read');
});

test('a refused write cannot reopen another account’s passage after the reader switches accounts', async t => {
  const { usePassageAnnotations, close } = await loadPassageAnnotations();
  t.mock.method(console, 'warn', () => {});
  const { result, rerender, unmount } = renderHook(uid => usePassageAnnotations({
    uid, paperId: 'W1', paper: { title: 'A paper' }, level: 'full-text', language: 'en',
  }), { initialProps: 'reader-1' });
  t.after(async () => { unmount(); await close(); });

  act(() => result.current.begin(first));
  let saving!: Promise<unknown>;
  act(() => { saving = result.current.saveNote('A private note.'); });
  rerender('reader-2');
  await act(async () => { await saving; });
  assert.equal(result.current.pending, null);
  assert.deepEqual(result.current.annotations, []);

  act(() => result.current.begin(second));
  rerender('reader-1');
  assert.equal(result.current.pending, null);
});

test('the first agent write cannot remove the text of the note being added to its highlight', async t => {
  const result = await reader(t);
  let initial!: Placed;
  let adding!: Placed;
  act(() => {
    initial = saving(result.current.place(first, { color: 'teal' }));
    adding = saving(result.current.place(first, { note: 'The result.' }));
  });
  const marked = saving(initial);
  const noted = saving(adding);
  await act(async () => { store(0, marked.id); await marked.saved; });
  const during = result.current.annotations.map(row => [row.note, row.color]);
  await act(async () => { store(1, noted.id); await noted.saved; });
  assert.deepEqual(during, [['The result.', 'teal']]);
  assert.deepEqual(result.current.annotations.map(row => [row.note, row.color]), [['The result.', 'teal']]);
});

test('undoing a restored agent highlight also cancels a late restore of that highlight', async t => {
  const result = await reader(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let placing!: Placed;
  act(() => { placing = saving(result.current.place(first, { color: 'teal' })); });
  const placed = saving(placing);
  await act(async () => { store(0, placed.id); await placed.saved; });
  act(() => { placing = saving(result.current.place(first, { note: 'A delayed note.' })); });
  await act(async () => { t.mock.timers.tick(11_000); assert.equal(await saving(placing).saved, 'failed'); });
  assert.deepEqual(result.current.annotations.map(row => row.note), [undefined]);
  await act(async () => { assert.equal(await result.current.takeBack(placed.id), 'removed'); });
  await act(async () => { store(1, placed.id); });
  assert.deepEqual(result.current.annotations, []);
  assert.deepEqual(agent.agentRemovals, [{ id: placed.id }]);
});

test('a refused agent note restores the highlight confirmed while the note was pending', async t => {
  const result = await reader(t);
  let placing!: Placed;
  act(() => {
    result.current.place(first, { color: 'teal' });
    placing = saving(result.current.place(first, { note: 'A new note.' }));
  });
  const marked = saving(placing);
  await act(async () => { store(0, marked.id); });
  await act(async () => { refuse(1); assert.equal(await marked.saved, 'failed'); });
  assert.deepEqual(result.current.annotations.map(row => [row.note, row.color, row.kind]), [[undefined, 'teal', 'agent']]);
});
