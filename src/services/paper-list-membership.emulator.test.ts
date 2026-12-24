import assert from 'node:assert/strict';
import test from 'node:test';
import { connectAuthEmulator, signInAnonymously, signOut } from 'firebase/auth';
import { arrayUnion, connectFirestoreEmulator, doc, getDocFromServer, setDoc, terminate, updateDoc } from 'firebase/firestore';
import { paperLegacyAdapter } from '../models/paper.ts';
import { listPaperIdsFor, type OwnList } from '../utils/own-lists.ts';
import { ownListsCache, rememberOwnLists } from '../utils/profile-session-caches.ts';
import { auth, db } from './firebase.ts';
import { addToOwnList, moveListPaper, readListsHoldingPaper, subscribeListMembership, writeListMembership } from './paper-list-membership.ts';

const firestore = process.env.FIRESTORE_EMULATOR_HOST;
const identity = process.env.FIREBASE_AUTH_EMULATOR_HOST;

test('unsaving an alias removes every stored ID and Undo restores only each list’s original entries', { skip: !firestore || !identity }, async t => {
  assert.match(firestore!, /^(localhost|127\.0\.0\.1):\d+$/);
  assert.match(identity!, /^(localhost|127\.0\.0\.1):\d+$/);
  const [host, port] = firestore!.split(':');
  connectFirestoreEmulator(db, host, Number(port));
  connectAuthEmulator(auth, `http://${identity}`, { disableWarnings: true });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(async () => {
    await signOut(auth);
    await terminate(db);
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const { user: { uid } } = await signInAnonymously(auth);
  const paper = paperLegacyAdapter({ id: 'doi:10.1234/alias', title: 'The same paper' });
  const listPaperIds = listPaperIdsFor(paper, 'W42');
  const lists = [
    { id: 'earlier', paperIds: ['W9', 'W42'] },
    { id: 'recent', paperIds: [paper.id] },
    { id: 'both', paperIds: ['W42', paper.id] },
    { id: 'reversed', paperIds: [paper.id, 'W42'] },
    { id: 'other', paperIds: ['W7'] },
  ];
  const ref = (id: string) => doc(db, 'users', uid, 'lists', id);
  const contents = () => Promise.all(lists.map(async list => (await getDocFromServer(ref(list.id))).data()?.paperIds));
  await Promise.all(lists.map(list => setDoc(ref(list.id), { name: list.id, emoji: 'BookOpen', paperIds: list.paperIds })));
  rememberOwnLists(uid, lists);
  let displayed: OwnList[] = lists;
  t.after(subscribeListMembership((_uid, update) => { displayed = update(displayed); }));

  const held = await readListsHoldingPaper(uid, listPaperIds);
  assert.ok(held);
  assert.deepEqual(held.map(list => list.id).sort(), ['both', 'earlier', 'recent', 'reversed']);
  const canonical = paperLegacyAdapter({ id: 'W42', doi: '10.1234/alias', title: 'The same paper' });
  const partial = paperLegacyAdapter({ id: 'W42', title: 'The same paper' });
  const knownIds = listPaperIdsFor(partial, partial.id, [canonical]);
  const fromOtherCard = await readListsHoldingPaper(uid, knownIds);
  assert.deepEqual(fromOtherCard?.map(list => list.id).sort(), ['both', 'earlier', 'recent', 'reversed']);
  const change = { uid, paper: partial, lists: held, listPaperIds: knownIds, language: 'en' };
  await writeListMembership({ ...change, added: false });
  const removed = [['W9'], [], [], [], ['W7']];
  assert.deepEqual(await contents(), removed);
  assert.deepEqual(ownListsCache.get(uid)?.map(list => list.paperIds), removed);
  assert.deepEqual(displayed.map(list => list.paperIds), removed);

  await updateDoc(ref('earlier'), { paperIds: arrayUnion('W10') });
  await writeListMembership({ ...change, added: true });
  assert.deepEqual(await contents(), [['W9', 'W10', 'W42'], [paper.id], ['W42', paper.id], [paper.id, 'W42'], ['W7']]);
  assert.deepEqual(ownListsCache.get(uid)?.map(list => list.paperIds), lists.map(list => list.paperIds));

  assert.deepEqual(displayed.map(list => list.paperIds), lists.map(list => list.paperIds));

  await t.test('a named list already holding the interaction ID accepts no duplicate', async () => {
    const { added } = await addToOwnList(uid, paper, 'earlier', 'en', listPaperIds);
    assert.equal(added, false);
    assert.deepEqual((await contents())[0], ['W9', 'W10', 'W42']);
    assert.deepEqual(ownListsCache.get(uid)?.[0].paperIds, ['W9', 'W10', 'W42']);
  });
  await t.test('a move and its Undo keep an existing destination alias', async () => {
    const undo = await moveListPaper(uid, paper, 'recent', 'earlier', listPaperIds);
    assert.deepEqual((await contents()).slice(0, 2), [['W9', 'W10', 'W42'], []]);
    await undo();
    assert.deepEqual((await contents()).slice(0, 2), [['W9', 'W10', 'W42'], [paper.id]]);
  });
  await t.test('adding and moving a partial card keep a destination that already holds its DOI', async () => {
    const { added } = await addToOwnList(uid, partial, 'recent', 'en', knownIds);
    assert.equal(added, false);
    const undo = await moveListPaper(uid, partial, 'earlier', 'recent', knownIds);
    assert.deepEqual((await contents()).slice(0, 2), [['W9', 'W10'], [paper.id]]);
    await undo();
    assert.deepEqual((await contents()).slice(0, 2), [['W9', 'W10', partial.id], [paper.id]]);
  });
});
