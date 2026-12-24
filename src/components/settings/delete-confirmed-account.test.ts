import test from 'node:test';
import assert from 'node:assert/strict';
import { deleteConfirmedAccount } from './delete-confirmed-account.ts';
import { orcidNudgeAnswered, readPrivacyNoticeAck, rememberOrcidNudgeAnswer, rememberPrivacyNotice } from '../../utils/nudges.ts';
import { readEditorDrafts, writeEditorDrafts } from '../editor/editor-drafts.ts';
import { readListRows, saveListRows } from '../../utils/user-scoped-storage.ts';
import { pmfSurveyDue, recordPmfSurveyDay, recordPmfSurveyShown } from '../../utils/pmf-survey.ts';

const fakeStorage = () => {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
};

test('the sign-in window opens from the click, before anything is awaited or deleted', async () => {
  const calls: string[] = [];
  const done = deleteConfirmedAccount({
    reauthenticate: () => { calls.push('reauthenticate'); return Promise.resolve('uid-a'); },
    onSignedIn: () => { calls.push('signedIn'); },
    deleteAccount: (uid) => { calls.push(`delete ${uid}`); return Promise.resolve(); },
    onDeleted: () => { calls.push('deleted'); },
  });
  // Still inside the click: only the sign-in may have started.
  assert.deepEqual(calls, ['reauthenticate']);
  await done;
  assert.deepEqual(calls, ['reauthenticate', 'signedIn', 'delete uid-a', 'deleted']);
});

test('account A confirms, account B takes the session during the popup: A is deleted, not B', async () => {
  let session = 'uid-a';
  const deleted: string[] = [];
  await deleteConfirmedAccount({
    reauthenticate: () => {
      const confirmed = session;
      session = 'uid-b';
      return Promise.resolve(confirmed);
    },
    onSignedIn: () => {},
    deleteAccount: (uid) => { deleted.push(uid); return Promise.resolve(); },
    onDeleted: () => {},
  });
  assert.equal(session, 'uid-b');
  assert.deepEqual(deleted, ['uid-a']);
});

test('this browser forgets the privacy notice of the deleted account only, even if the session has moved on', async () => {
  const storage = fakeStorage();
  rememberPrivacyNotice('uid-a', '2026-10-26', storage);
  rememberPrivacyNotice('uid-b', '2026-10-26', storage);
  await deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('uid-a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.resolve(),
    onDeleted: () => {},
    storage,
  });
  assert.equal(readPrivacyNoticeAck('uid-a', storage), null);
  assert.equal(readPrivacyNoticeAck('uid-b', storage), '2026-10-26', 'the account that holds the session now');
});

test('only the confirmed account loses its journals, after deletion succeeds', async () => {
  const storage = fakeStorage();
  const confirmed = 'papertok_journalFollows:alice%2F123';
  const other = 'papertok_journalFollows:bob';
  const journals = JSON.stringify({ S24807848: 'Physical Review Letters' });
  for (const key of [confirmed, other]) storage.setItem(key, journals);
  const options = {
    reauthenticate: () => Promise.resolve('alice/123'),
    onSignedIn: () => {},
    onDeleted: () => {},
    storage,
  };
  await assert.rejects(deleteConfirmedAccount({ ...options, deleteAccount: async () => { throw new Error('offline'); } }));
  assert.equal(storage.getItem(confirmed), journals);
  await deleteConfirmedAccount({ ...options, deleteAccount: () => Promise.resolve() });
  assert.equal(storage.getItem(confirmed), null);
  assert.equal(storage.getItem(other), journals);
});

test('a local journal cleanup failure is reported without failing an already deleted account', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const failure = new Error('storage is unavailable');
  const storage = fakeStorage();
  const remove = storage.removeItem;
  storage.removeItem = key => {
    if (key === 'papertok_journalFollows:alice%2F123') throw failure;
    remove(key);
  };
  let signedOut = false;
  await deleteConfirmedAccount({
    reauthenticate: async () => 'alice/123',
    onSignedIn: () => {},
    deleteAccount: async () => {},
    onDeleted: () => { signedOut = true; },
    storage,
  });
  assert.equal(signedOut, true);
  assert.deepEqual(logged.mock.calls.map(call => call.arguments), [[
    'The deleted account’s journal follows could not be removed from this Mac', failure,
  ]]);
});

test('this browser forgets which survey version the deleted account was shown, and only that account', async () => {
  const storage = fakeStorage();
  for (const uid of ['uid-a', 'uid-b']) {
    recordPmfSurveyShown({ uid, signedInUid: uid, surveyOpen: true, version: '0.3.0', storage, track: () => Promise.resolve(true) });
    for (const day of ['2026-11-18', '2026-11-19', '2026-11-20']) recordPmfSurveyDay(uid, new Date(`${day}T10:00:00`), '0.3.0', storage);
  }
  await deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('uid-a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.resolve(),
    onDeleted: () => {},
    storage,
  });
  assert.equal(pmfSurveyDue('uid-a', '0.3.0', storage), true, 'nothing here says the deleted account was asked');
  assert.equal(pmfSurveyDue('uid-b', '0.3.0', storage), false, 'the account that holds the session now');
});

test('the deleted account’s agent files on this Mac are removed, and only that account’s', async () => {
  const removed: string[] = [];
  await deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('uid-a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.resolve(),
    onDeleted: () => {},
    storage: fakeStorage(),
    deleteAgentFiles: (uid) => { removed.push(uid); return Promise.resolve(); },
  });
  assert.deepEqual(removed, ['uid-a']);
});

test('agent files that cannot be removed neither hold nor fail the deletion', async (context) => {
  const logged = context.mock.method(console, 'error', () => {});
  const calls: string[] = [];
  let refuse: (error: Error) => void = () => {};
  await deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('uid-a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.resolve(),
    onDeleted: () => { calls.push('deleted'); },
    storage: fakeStorage(),
    deleteAgentFiles: () => new Promise((_resolve, reject) => { refuse = reject; }),
  });
  assert.deepEqual(calls, ['deleted'], 'the deletion finished while the bridge had not answered');
  const failure = new Error('agent/storage-failed');
  refuse(failure);
  await Promise.resolve();
  assert.deepEqual(logged.mock.calls.map(call => call.arguments), [[
    'The deleted account’s agent files could not be removed from this Mac', failure,
  ]]);
});

test('this browser forgets the ORCID notice answer of the deleted account only', async () => {
  const storage = fakeStorage();
  rememberOrcidNudgeAnswer('uid-a', storage);
  rememberOrcidNudgeAnswer('uid-b', storage);
  await deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('uid-a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.resolve(),
    onDeleted: () => {},
    storage,
    deleteAgentFiles: () => Promise.resolve(),
  });
  assert.equal(orcidNudgeAnswered('uid-a', storage), false);
  assert.equal(orcidNudgeAnswered('uid-b', storage), true);
});

test('a deletion that fails forgets nothing: the account still exists and has read this version', async () => {
  const storage = fakeStorage();
  const removed: string[] = [];
  rememberPrivacyNotice('uid-a', '2026-10-26', storage);
  storage.setItem('papertok_sidebarEditorOpen:uid-a', '0');
  saveListRows('uid-a', true, storage);
  rememberOrcidNudgeAnswer('uid-a', storage);
  await assert.rejects(deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('uid-a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.reject(new Error('ACCOUNT_DELETION_FAILED')),
    onDeleted: () => {},
    storage,
    deleteAgentFiles: (uid) => { removed.push(uid); return Promise.resolve(); },
  }), /ACCOUNT_DELETION_FAILED/);
  assert.equal(readPrivacyNoticeAck('uid-a', storage), '2026-10-26');
  assert.equal(storage.getItem('papertok_sidebarEditorOpen:uid-a'), '0');
  assert.equal(readListRows('uid-a', storage), true);
  assert.deepEqual(removed, [], 'nor removes its agent files');
  assert.equal(orcidNudgeAnswered('uid-a', storage), true);
});

test('a sign-in that fails deletes nothing and reaches the caller', async () => {
  const calls: string[] = [];
  const storage = fakeStorage();
  rememberPrivacyNotice('uid-a', '2026-10-26', storage);
  await assert.rejects(deleteConfirmedAccount({
    reauthenticate: () => Promise.reject(new Error('popup closed')),
    onSignedIn: () => { calls.push('signedIn'); },
    deleteAccount: (uid) => { calls.push(`delete ${uid}`); return Promise.resolve(); },
    onDeleted: () => { calls.push('deleted'); },
    storage,
  }), /popup closed/);
  assert.deepEqual(calls, []);
  assert.equal(readPrivacyNoticeAck('uid-a', storage), '2026-10-26', 'nor forgets anything');
});

test('this Mac forgets the deleted account’s unsaved editor drafts, and only that account’s', async () => {
  const storage = fakeStorage();
  const drafts = { 'main.tex': { revision: 'r1', text: 'unsaved', asides: [] } };
  assert.equal(writeEditorDrafts('draft-forget-a', 'arxiv:1', 'p1', drafts, storage), true);
  assert.equal(writeEditorDrafts('draft-forget-b', 'arxiv:1', 'p1', drafts, storage), true);
  await deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('draft-forget-a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.resolve(),
    onDeleted: () => {},
    storage,
    deleteAgentFiles: () => Promise.resolve(),
  });
  assert.deepEqual(readEditorDrafts('draft-forget-a', 'arxiv:1', 'p1', storage), {});
  assert.deepEqual(readEditorDrafts('draft-forget-b', 'arxiv:1', 'p1', storage), drafts);
});

test('account deletion prevents pending editor flushes from recreating drafts while another account can still save', async () => {
  const storage = fakeStorage();
  const drafts = { 'main.tex': { revision: 'r1', text: 'waiting to save', asides: [] } };
  const flushDeleted = () => writeEditorDrafts('draft-delete-a', 'arxiv:1', 'p1', drafts, storage);
  const flushOther = () => writeEditorDrafts('draft-delete-b', 'arxiv:1', 'p1', drafts, storage);
  assert.equal(flushDeleted(), true);
  assert.equal(flushOther(), true);
  await deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('draft-delete-a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.resolve(),
    onDeleted: () => {
      assert.deepEqual(readEditorDrafts('draft-delete-a', 'arxiv:1', 'p1', storage), {});
      assert.equal(flushDeleted(), false, 'the workspace cleanup cannot restore the removed drafts');
      assert.equal(flushOther(), true, 'another account’s pending write still works');
    },
    storage,
    deleteAgentFiles: () => Promise.resolve(),
  });
  assert.equal(flushDeleted(), false, 'a pending timer cannot restore them after deletion either');
  assert.deepEqual(readEditorDrafts('draft-delete-a', 'arxiv:1', 'p1', storage), {});
  assert.deepEqual(readEditorDrafts('draft-delete-b', 'arxiv:1', 'p1', storage), drafts);
});

test('failed account deletion leaves a pending editor flush able to preserve its draft', async () => {
  const storage = fakeStorage();
  const drafts = { 'main.tex': { revision: 'r1', text: 'still recoverable', asides: [] } };
  const flush = () => writeEditorDrafts('draft-delete-failed', 'arxiv:1', 'p1', drafts, storage);
  await assert.rejects(deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('draft-delete-failed'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.reject(new Error('ACCOUNT_DELETION_FAILED')),
    onDeleted: () => assert.fail('failed deletion cannot sign the account out'),
    storage,
    deleteAgentFiles: () => Promise.resolve(),
  }), /ACCOUNT_DELETION_FAILED/);
  assert.equal(flush(), true);
  assert.deepEqual(readEditorDrafts('draft-delete-failed', 'arxiv:1', 'p1', storage), drafts);
});

test('account deletion removes only the confirmed account’s sidebar and My lists view preferences', async () => {
  const storage = fakeStorage();
  saveListRows('uid/a', true, storage);
  saveListRows('uid%2Fa', true, storage);
  storage.setItem('papertok_sidebarEditorOpen:uid%2Fa', '0');
  storage.setItem('papertok_sidebarEditorOpen:uid%252Fa', '1');
  storage.setItem('papertok_sidebarListsOpen:uid%2Fa', '0');
  storage.setItem('papertok_sidebarRecentOpen:uid%2Fa', '0');
  await deleteConfirmedAccount({
    reauthenticate: () => Promise.resolve('uid/a'),
    onSignedIn: () => {},
    deleteAccount: () => Promise.resolve(),
    onDeleted: () => {},
    storage,
    deleteAgentFiles: () => Promise.resolve(),
  });
  assert.equal(storage.getItem('papertok_sidebarEditorOpen:uid%2Fa'), null);
  assert.equal(storage.getItem('papertok_sidebarEditorOpen:uid%252Fa'), '1');
  assert.equal(storage.getItem('papertok_sidebarListsOpen:uid%2Fa'), null);
  assert.equal(storage.getItem('papertok_sidebarRecentOpen:uid%2Fa'), null);
  assert.equal(readListRows('uid/a', storage), false);
  assert.equal(readListRows('uid%2Fa', storage), true);
});
