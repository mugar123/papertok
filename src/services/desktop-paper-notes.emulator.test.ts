import test from 'node:test';
import assert from 'node:assert/strict';
import { connectAuthEmulator, signInAnonymously, signOut, updateCurrentUser } from 'firebase/auth';
import { connectFirestoreEmulator, deleteDoc, disableNetwork, doc, enableNetwork, getDocFromServer, setDoc, terminate, writeBatch } from 'firebase/firestore';
import { connectFirestoreEmulator as connectLiteEmulator, getFirestore as getLiteFirestore } from 'firebase/firestore/lite';
import { JSDOM } from 'jsdom';
import { paperLegacyAdapter } from '../models/paper.ts';
import { useOrganizerPaper } from '../hooks/use-desktop-paper-notes.ts';
import { auth, db } from './firebase.ts';
import { interactionDocRef } from './interaction-profile-store.ts';
import { desktopPaperNotes } from '../utils/desktop-reading-cache.ts';
import { openDesktopNotes, PaperNoteConflict } from './desktop-paper-notes.ts';

const firestore = process.env.FIRESTORE_EMULATOR_HOST;
const identity = process.env.FIREBASE_AUTH_EMULATOR_HOST;

test('a note outside the library sample survives unrelated reads, rebuilds by paper ID and clears only on confirmed absence', { skip: !firestore || !identity }, async t => {
  assert.match(firestore!, /^(localhost|127\.0\.0\.1):\d+$/);
  assert.match(identity!, /^(localhost|127\.0\.0\.1):\d+$/);
  const [host, port] = firestore!.split(':');
  connectFirestoreEmulator(db, host, Number(port));
  connectLiteEmulator(getLiteFirestore(auth.app), host, Number(port));
  connectAuthEmulator(auth, `http://${identity}`, { disableWarnings: true });
  const { window } = new JSDOM('', { url: 'http://localhost' });
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  // The desktop cache writes through globalThis. Reopening the window must
  // read the same storage that the test clears between sessions.
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: window.document });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(async () => {
    await signOut(auth);
    await terminate(db);
    window.close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const { user } = await signInAnonymously(auth);
  await t.test('Read later and a linked list load while the listen stream is offline', async () => {
    const { readLinkedList } = await import('./desktop-library-query.ts');
    const id = 'math/0309285';
    const list = doc(db, 'users', user.uid, 'lists', 'private');
    await setDoc(list, { name: 'Reading', emoji: 'BookOpen', paperIds: [id] });
    await setDoc(interactionDocRef(user.uid, id), { readLater: true, note: 'For Friday', paperTitle: 'A separate read' });
    await setDoc(interactionDocRef(user.uid, 'read'), { read: true, readLater: false });
    const store = openDesktopNotes(user.uid)!;
    await disableNetwork(db);
    try {
      const { records } = await store.loadReadLater();
      assert.deepEqual(records.map(row => [row.id, row.data.paperTitle]), [[id, 'A separate read']]);
      assert.equal(store.snapshot().notes.get(id)?.note, 'For Friday');
      assert.deepEqual((await readLinkedList(user.uid, 'private')).data()?.paperIds, [id]);
      assert.equal((await readLinkedList(user.uid, 'absent')).exists(), false);
      await assert.rejects(readLinkedList('another-user', 'private'), { code: 'permission-denied' });
    } finally {
      await enableNetwork(db);
    }
    await deleteDoc(interactionDocRef(user.uid, id));
    assert.deepEqual((await store.loadReadLater()).records, []);
    assert.equal(store.snapshot().notes.get(id)?.readLater, false);
    assert.equal(store.snapshot().notes.get(id)?.note, 'For Friday');
  });
  const queued = Array.from({ length: 243 }, (_, index) => 'queued-' + index).sort();
  const lastQueued = queued.at(-1)!;
  const queueBatch = writeBatch(db);
  for (const id of queued) queueBatch.set(interactionDocRef(user.uid, id), { readLater: true });
  await queueBatch.commit();
  await t.test('Read later returns every marked paper across pages without duplicates', async () => {
    const { records } = await openDesktopNotes(user.uid)!.loadReadLater();
    assert.deepEqual(records.map(row => row.id).sort(), queued);
  });
  await t.test('Read later keeps loading a second page after Firebase renews the same account', async t => {
    await setDoc(interactionDocRef(user.uid, lastQueued), { readLater: true, note: 'Read this last' });
    const store = openDesktopNotes(user.uid)!;
    const fetch = globalThis.fetch;
    let queries = 0;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      if (String(args[0]).includes(':runQuery') && ++queries === 2) await updateCurrentUser(auth, user);
      return response;
    });
    const { records } = await store.loadReadLater();
    assert.equal(auth.currentUser?.uid, user.uid);
    assert.notEqual(auth.currentUser, user);
    assert.equal(records.length, queued.length);
    assert.equal(store.snapshot().notes.get(lastQueued)?.note, 'Read this last');
  });
  await t.test('a failed page leaves earlier papers usable without clearing unconfirmed marks', async t => {
    const store = openDesktopNotes(user.uid)!;
    await store.loadReadLater();
    const fetch = globalThis.fetch;
    let queries = 0;
    const request = t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).includes(':runQuery') && ++queries === 2) throw new TypeError('Connection lost');
      return fetch(...args);
    });
    const preview: string[] = [];
    await assert.rejects(store.loadReadLater({ onBatch: rows => preview.push(...rows.map(row => row.id)) }));
    assert.ok(preview.includes(queued[0]));
    assert.ok(!preview.includes(lastQueued));
    assert.equal(store.snapshot().notes.get(lastQueued)?.readLater, true);
    request.mock.restore();
    assert.equal((await store.loadReadLater()).records.length, queued.length);
  });
  await t.test('a session that has ended cannot restore notes for a later sign-in to the same account', async t => {
    const store = openDesktopNotes(user.uid)!;
    const leave = store.mount();
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      if (String(args[0]).includes(':runQuery')) leave();
      return response;
    });
    const before = store.snapshot();
    await assert.rejects(store.loadReadLater(), { name: 'AbortError' });
    assert.equal(store.snapshot(), before);
  });
  const reported = { id: '2611.29532', arxivId: '2611.29532', title: 'Adaptation or Poisoning? Security Risks of Conversational Test-Time Learning in Large Language Models' };
  const organizer = openDesktopNotes(user.uid)!;
  await disableNetwork(db);
  try {
    // A stalled listen stream can coexist with a reachable Firestore server.
    await organizer.readPaper(reported, reported.id);
    assert.equal(organizer.knownPaper(reported, reported.id)?.note, '');
    assert.deepEqual(organizer.knownPaper(reported, reported.id)?.tags, []);
  } finally {
    await enableNetwork(db);
  }
  await t.test('the dialog accepts a slow server confirmation without a retry', async t => {
    const { renderHook, waitFor } = await import('@testing-library/react');
    const paper = paperLegacyAdapter(reported);
    // This cold open has no cached note or prior confirmation of absence.
    window.localStorage.clear();
    const cold = openDesktopNotes(user.uid)!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      if (String(args[0]).includes(':runQuery')) await gate;
      return response;
    });
    const hook = renderHook(() => useOrganizerPaper(cold, paper, paper.id));
    try {
      await waitFor(() => assert.equal(hook.result.current.status, 'slow'), { timeout: 15_000 });
      const slowRecord = hook.result.current.record;
      assert.equal(slowRecord, undefined);
      release();
      await waitFor(() => assert.equal(hook.result.current.status, 'ready'), { timeout: 15_000 });
      assert.equal(hook.result.current.record?.note, '');
      assert.deepEqual(hook.result.current.record?.tags, []);
    } finally {
      release();
      hook.unmount();
    }
  });
  await organizer.write({ id: reported.id, before: { note: '', tags: [] } }, { note: 'Compare the evaluation', tags: ['evaluation'] }, {});
  await t.test('a favorite arrives early without changing the order of the complete library', async () => {
    const last = '2404.10010';
    const ref = interactionDocRef(user.uid, last);
    await setDoc(ref, { liked: true, paper: { id: last, title: 'The last paper' } });
    const ids = [reported.id, ...Array.from({ length: 60 }, (_, i) => `2302.${20000 + i}`), last];
    const batches: string[][] = [];
    try {
      const { records } = await organizer.readLibrary(ids, {
        paperId: last, onBatch: rows => batches.push(rows.map(row => row.id)),
      });
      assert.deepEqual(batches.filter(rows => rows.length).sort(), [[reported.id], [last]].sort());
      assert.deepEqual(records.map(record => record.id), [reported.id, last]);
    } finally { await deleteDoc(ref); }
  });
  await t.test('an offline refresh keeps a known note and leaves an unread paper unknown', async t => {
    desktopPaperNotes.change(user.uid, reported.id, entry => entry ? { ...entry, organizer: undefined } : null);
    const offline = openDesktopNotes(user.uid)!;
    assert.equal(offline.knownPaper(reported, reported.id)?.note, 'Compare the evaluation');
    t.mock.method(globalThis, 'fetch', () => { throw new TypeError('Offline'); });
    await assert.rejects(offline.readPaper(reported, reported.id));
    assert.deepEqual(offline.knownPaper(reported, reported.id)?.tags, ['evaluation']);
    await assert.rejects(offline.readPaper({ id: 'never-opened' }, 'never-opened'));
    assert.equal(offline.knownPaper({ id: 'never-opened' }, 'never-opened'), undefined);
  });
  const paper = 'hep-th/0603001';
  const record = interactionDocRef(user.uid, paper);
  const note = { note: 'A note kept after leaving its list', tags: ['citation'] };
  await setDoc(record, note);
  const first = openDesktopNotes(user.uid)!;
  await first.readOutsideLibrary([paper]);
  await first.readLibrary(['other']);
  const stored = () => openDesktopNotes(user.uid)!.snapshot().notes.get(paper);
  assert.equal(stored()?.note, note.note);
  assert.deepEqual(stored()?.tags, note.tags);

  window.localStorage.clear();
  const reopened = openDesktopNotes(user.uid)!;
  assert.equal(reopened.snapshot().notes.has(paper), false);
  await reopened.readLibrary(['other']);
  await reopened.readPaper({ id: paper }, paper);
  assert.deepEqual(reopened.snapshot().notes.get(paper)?.tags, note.tags);

  await deleteDoc(record);
  await reopened.readLibrary(['other']);
  await reopened.readPaper({ id: paper }, paper);
  assert.equal(reopened.snapshot().notes.get(paper)?.note, note.note, 'the fresh answer survives a rapid reopen');
  desktopPaperNotes.change(user.uid, paper, entry => entry?.organizer ? { ...entry, checkedAt: 1, organizer: { ...entry.organizer, checkedAt: 1 } } : null);
  const expired = openDesktopNotes(user.uid)!;
  await expired.readPaper({ id: paper }, paper);
  assert.equal(stored()?.note, '');
  assert.deepEqual(stored()?.tags, []);
  assert.ok(stored()?.checkedAt, 'a confirmed empty note also survives restarting');

  const legacy = 'W740000001';
  const doi = '10.5555/qa-organizer';
  const external = { id: 'doi:' + doi, doi };
  const ref = interactionDocRef(user.uid, legacy);
  await setDoc(ref, { ...note, saved: true, paper: { doi, id: legacy } });
  await setDoc(interactionDocRef(user.uid, external.id), { read: true, viewTime: 10, readLater: true, note: '', tags: [] });
  const cold = openDesktopNotes(user.uid)!;
  await cold.readLibrary([external.id]);
  assert.equal(cold.knownPaper(external, external.id), undefined, 'a mark on the exact id has not ruled out a note under another id');
  await cold.readPaper(external, external.id);
  assert.equal(cold.idFor(external, external.id), legacy);
  assert.equal(cold.knownPaper(external, external.id)?.organizer?.readLaterId, external.id);
  assert.equal(cold.knownPaper(external, external.id)?.organizer?.savedId, legacy);
  assert.equal(cold.snapshot().notes.get(external.id)?.readLater, true);
  assert.equal(cold.snapshot().notes.get(legacy)?.note, note.note);

  desktopPaperNotes.change(user.uid, external.id, () => null);
  const evicted = openDesktopNotes(user.uid)!;
  assert.equal(evicted.knownPaper(external, external.id)?.note, note.note);
  assert.equal(evicted.knownPaper(external, external.id)?.organizer, undefined);
  await evicted.readPaper(external, external.id);
  assert.equal(evicted.knownPaper(external, external.id)?.organizer?.readLaterId, external.id);
  assert.equal(evicted.snapshot().notes.get(external.id)?.readLater, true);

  const newPreferred = 'https://openalex.org/W77';
  const expanded = { ...external, arxivId: '2502.12345' };
  await setDoc(interactionDocRef(user.uid, newPreferred), { readLater: true });
  await setDoc(interactionDocRef(user.uid, external.id), { readLater: false }, { merge: true });
  assert.equal(cold.knownPaper(expanded, newPreferred)?.note, note.note);
  assert.equal(cold.knownPaper(expanded, newPreferred)?.organizer, undefined);
  await cold.readPaper(expanded, newPreferred);
  assert.equal(cold.knownPaper(expanded, newPreferred)?.organizer?.readLaterId, newPreferred);

  await disableNetwork(db);
  const offline = openDesktopNotes(user.uid)!;
  await offline.readPaper(external, external.id);
  assert.equal(offline.snapshot().notes.get(legacy)?.note, note.note);
  assert.ok(offline.snapshot().notes.has(paper), 'a verified blank is available offline');
  await enableNetwork(db);

  await setDoc(ref, { tags: ['other-device'] }, { merge: true });
  const saved = await cold.write({ id: legacy, before: { note: note.note } }, { note: 'My edit', tags: note.tags }, {});
  assert.deepEqual(saved.tags, ['other-device'], 'a note edit preserves concurrently changed tags');
  await setDoc(ref, { note: 'Remote edit' }, { merge: true });
  await assert.rejects(cold.write({ id: legacy, before: { note: 'My edit' } }, { note: 'Another draft', tags: [] }, {}), PaperNoteConflict);
  assert.equal(cold.snapshot().notes.get(legacy)?.note, 'Remote edit');
  await assert.rejects(cold.write({ id: legacy, before: { note: 'My edit' } }, note, {}), PaperNoteConflict);
  assert.equal((await getDocFromServer(ref)).data()?.note, 'Remote edit', 'conflicting save and Undo leave the remote edit intact');

  await deleteDoc(ref);
  desktopPaperNotes.change(user.uid, legacy, entry => entry?.organizer ? { ...entry, organizer: { ...entry.organizer, checkedAt: 1 } } : null);
  const deletedAlias = openDesktopNotes(user.uid)!;
  const bothGone = openDesktopNotes(user.uid)!;
  await deletedAlias.readPaper(external, external.id);
  assert.equal(deletedAlias.idFor(external, external.id), external.id);
  assert.equal(deletedAlias.knownPaper(external, external.id)?.note, '', 'a removed note under a previous id stops resurfacing');

  await deleteDoc(interactionDocRef(user.uid, external.id));
  await bothGone.readPaper(external, external.id);
  assert.equal(bothGone.idFor(external, external.id), external.id, 'a new edit cannot resurrect the deleted alias');
  assert.equal(bothGone.knownPaper(external, external.id)?.note, '');

  await t.test('list notes keep the first annotated alias across providers and update after an edit', async () => {
    const paper = { id: 'list-paper', doi: '10.5555/list-aliases', arxivId: '2511.78901' };
    const tagged = 'earlier-arxiv';
    const noted = 'later-doi';
    await setDoc(interactionDocRef(user.uid, tagged), { tags: ['review'], paper: { arxivId: paper.arxivId } });
    await setDoc(interactionDocRef(user.uid, noted), { note: 'Second copy', paper: { doi: paper.doi } });
    const store = openDesktopNotes(user.uid)!;
    await store.readOutsideLibrary([tagged, noted]);
    assert.equal(store.idFor(paper, paper.id), tagged);
    assert.equal(store.idFor(paper, noted), noted, 'an annotated exact match wins over an alias');
    await store.write({ id: tagged, before: { tags: ['review'] } }, { note: '', tags: [] }, {});
    assert.equal(store.idFor(paper, paper.id), noted);
    assert.equal(store.knownPaper(paper, paper.id)?.note, 'Second copy');
  });

  await t.test('a verified DOI match takes precedence over a cached annotated alias', async () => {
    const paper = { id: 'new-provider-id', doi: '10.5555/unicode-id-order' };
    const cachedId = 'legacy-𐐀';
    const firstId = 'legacy-Ａ';
    for (const id of [cachedId, firstId]) {
      await setDoc(interactionDocRef(user.uid, id), { note: id, paper: { doi: paper.doi } });
    }
    const store = openDesktopNotes(user.uid)!;
    await store.readOutsideLibrary([cachedId]);
    assert.equal(store.knownPaper(paper, paper.id)?.note, cachedId);
    await store.readPaper(paper, paper.id);
    for (const reader of [store, openDesktopNotes(user.uid)!]) {
      assert.equal(reader.idFor(paper, paper.id), firstId);
      const record = reader.knownPaper(paper, paper.id);
      assert.equal(record?.note, firstId);
      assert.equal(record?.organizer?.savedId, firstId);
    }
    const exact = { ...paper, id: cachedId };
    await store.readPaper(exact, cachedId);
    assert.equal(store.knownPaper(exact, cachedId)?.organizer?.savedId, cachedId);
  });

  await t.test('bare and prefixed OpenAlex IDs edit the note stored under its canonical URL', async () => {
    const canonical = 'https://openalex.org/W78';
    const ref = interactionDocRef(user.uid, canonical);
    for (const id of ['W78', 'openalex:W78']) {
      await setDoc(ref, { note: 'Original', tags: ['OpenAlex'] });
      window.localStorage.clear();
      const store = openDesktopNotes(user.uid)!;
      const paper = { id };
      await store.readPaper(paper, id);
      const record = store.knownPaper(paper, id);
      assert.equal(record?.note, 'Original');
      assert.deepEqual(record?.tags, ['OpenAlex']);
      const owner = store.idFor(paper, id);
      assert.equal(owner, canonical);
      await store.write({ id: owner, before: { note: 'Original' } }, { note: 'Edited', tags: ['OpenAlex'] }, {});
      assert.equal((await getDocFromServer(ref)).data()?.note, 'Edited');
      assert.equal((await getDocFromServer(interactionDocRef(user.uid, id))).exists(), false);
    }
  });

  const overlapping = { id: 'W810000001', doi: '10.5555/overlap', arxivId: '2501.12345' };
  const alsoByName = interactionDocRef(user.uid, overlapping.id);
  await setDoc(alsoByName, { note: 'Count this record once', paper: { doi: overlapping.doi } });
  for (let index = 0; index < 7; index++) {
    await setDoc(interactionDocRef(user.uid, `legacy-${index}`), { paper: { arxivId: overlapping.arxivId } });
  }
  const atLimit = openDesktopNotes(user.uid)!;
  await atLimit.readPaper(overlapping, overlapping.id);
  assert.equal(atLimit.knownPaper(overlapping, overlapping.id)?.note, 'Count this record once');

  await setDoc(interactionDocRef(user.uid, overlapping.arxivId), { readLater: true });
  window.localStorage.clear();
  const overLimit = openDesktopNotes(user.uid)!;
  await assert.rejects(overLimit.readPaper(overlapping, overlapping.id), /Too many interaction records/);
  assert.equal(overLimit.knownPaper(overlapping, overlapping.id), undefined);

  await signOut(auth);
  const next = (await signInAnonymously(auth)).user;
  assert.notEqual(next.uid, user.uid);
  const { matchingDocuments } = await import('./desktop-paper-note-query.ts');
  for (const id of [reported.id, 'absent-from-the-other-account']) {
    await assert.rejects(matchingDocuments(user.uid, { id }, id, [id]), { code: 'permission-denied' });
  }
  await assert.rejects(setDoc(interactionDocRef(user.uid, reported.id), { note: 'Wrong account' }), { code: 'permission-denied' });
  await assert.rejects(reopened.write({ id: paper, before: { note: '' } }, note, {}));
  assert.equal(openDesktopNotes(user.uid), null);
  assert.equal(openDesktopNotes(next.uid)?.snapshot().notes.has(paper), false);
});
