import test from 'node:test';
import assert from 'node:assert/strict';
import { agentIntroStatus, forgetAgentIntro, loadAgentIntroRecord, readAgentIntroShown, recordAgentIntroShown } from './agent-intro.ts';
import {
  AGENT_INTRO_ID,
  PRIVACY_NOTICE_ID,
  VISIT_START,
  answerAgentIntro,
  chooseVisitNotice,
  heldAccountNotice,
  noticeOnScreen,
  readingMinutePassed,
} from './nudges.ts';

const VERSION = '2026-11-26';
const ON_FEED = { nudge: true, privacy: true };

function createStorage() {
  const values = new Map<string, string>();
  return {
    failWrites: false,
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) {
      if (this.failWrites) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      values.set(key, value);
    },
    removeItem: (key: string) => { values.delete(key); },
  };
}

const status = (over: Partial<Parameters<typeof agentIntroStatus>[0]> = {}) => agentIntroStatus({ uid: 'ada', eligible: true, version: VERSION, account: null, storage: createStorage(), ...over });

test('the announcement is owed only to an eligible account whose record does not hold this version', () => {
  assert.equal(status({ uid: null }), 'settled', 'no account');
  assert.equal(status({ eligible: false }), 'settled', 'the web, or a reader not yet onboarded');
  assert.equal(status(), 'ask-account', 'nothing on this device: the account decides');
  assert.equal(status({ account: { uid: 'grace', version: null } }), 'ask-account', 'another account\'s answer does not count');
  assert.equal(status({ account: { uid: 'ada', version: null } }), 'owed');
  assert.equal(status({ account: { uid: 'ada', version: '2026-11-20' } }), 'owed', 'an older version');
  assert.equal(status({ account: { uid: 'ada', version: VERSION } }), 'settled');
  assert.equal(status({ account: { uid: 'ada', version: '2026-12-01' } }), 'settled', 'a newer version covers this one');
});

test('opening the dialog records it on this device and in the account, and nothing before it opens', async () => {
  const storage = createStorage();
  const saved: Array<[string, string]> = [];
  const saveToAccount = async (uid: string, version: string) => { saved.push([uid, version]); };
  recordAgentIntroShown({ uid: 'ada', dialogOpen: false, version: VERSION, storage, saveToAccount });
  recordAgentIntroShown({ uid: null, dialogOpen: true, version: VERSION, storage, saveToAccount });
  assert.equal(readAgentIntroShown('ada', storage), null);
  assert.deepEqual(saved, []);

  recordAgentIntroShown({ uid: 'ada', dialogOpen: true, version: VERSION, storage, saveToAccount });
  await Promise.resolve();
  assert.equal(readAgentIntroShown('ada', storage), VERSION);
  assert.deepEqual(saved, [['ada', VERSION]]);
  assert.equal(agentIntroStatus({ uid: 'ada', eligible: true, version: VERSION, account: null, storage }), 'settled', 'it does not come back');
  assert.equal(agentIntroStatus({ uid: 'grace', eligible: true, version: VERSION, account: null, storage }), 'ask-account', 'each account is told separately');
});

test('a refused account write is reported and this device\'s copy still settles it', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const storage = createStorage();
  recordAgentIntroShown({ uid: 'ada', dialogOpen: true, version: VERSION, storage, saveToAccount: () => Promise.reject(new Error('offline')) });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(readAgentIntroShown('ada', storage), VERSION);
});

test('when this device cannot keep it, the held record keeps the dialog from returning in the visit', () => {
  const storage = createStorage();
  storage.failWrites = true;
  recordAgentIntroShown({ uid: 'ada', dialogOpen: true, version: VERSION, storage, saveToAccount: async () => {} });
  const held = heldAccountNotice({ dialogOpen: true, uid: 'ada', version: VERSION, account: { uid: 'ada', version: null } });
  assert.equal(agentIntroStatus({ uid: 'ada', eligible: true, version: VERSION, account: held, storage }), 'settled');
});

test('the account\'s answer is adopted, a failed read is "failed" and an aborted one is dropped', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const storage = createStorage();
  const live = new AbortController().signal;
  assert.deepEqual(await loadAgentIntroRecord({ uid: 'ada', read: async () => VERSION, signal: live, storage }), { uid: 'ada', version: VERSION });
  assert.equal(readAgentIntroShown('ada', storage), VERSION, 'kept on this device for the next visit');
  assert.deepEqual(await loadAgentIntroRecord({ uid: 'grace', read: async () => null, signal: live, storage }), { uid: 'grace', version: null });
  assert.equal(await loadAgentIntroRecord({ uid: 'linus', read: () => Promise.reject(new Error('timeout')), signal: live, storage }), 'failed');
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await loadAgentIntroRecord({ uid: 'linus', read: async () => VERSION, signal: aborted.signal, storage }), null);
  assert.equal(readAgentIntroShown('linus', storage), null);
});

test('deleting the account forgets this device\'s copy', () => {
  const storage = createStorage();
  recordAgentIntroShown({ uid: 'ada', dialogOpen: true, version: VERSION, storage, saveToAccount: async () => {} });
  forgetAgentIntro('ada', storage);
  assert.equal(readAgentIntroShown('ada', storage), null);
});

test('the privacy change takes the visit before the announcement, and the two never share a visit', () => {
  const both = chooseVisitNotice(VISIT_START, { gates: ON_FEED, privacyOwed: true, agentIntroOwed: true });
  assert.equal(both.picked, PRIVACY_NOTICE_ID);
  assert.equal(chooseVisitNotice({ ...both, picked: null }, { gates: ON_FEED, privacyOwed: false, agentIntroOwed: true }).picked, null, 'closing the privacy dialog does not open the announcement');
  const alone = chooseVisitNotice(VISIT_START, { gates: ON_FEED, privacyOwed: false, agentIntroOwed: true, eligible: ['email-down'] });
  assert.equal(alone.picked, AGENT_INTRO_ID, 'chosen on arrival, before a nudge');
  const surveyUnread = chooseVisitNotice(VISIT_START, { gates: ON_FEED, privacyOwed: false, agentIntroOwed: true, surveyPending: true, eligible: ['email-down'] });
  assert.equal(surveyUnread.picked, AGENT_INTRO_ID, 'an announcement owed does not wait for the survey read, which only nudges need');
});

test('the visit waits for the announcement\'s read unless the privacy change is already owed, and a failed read releases it', () => {
  const waiting = chooseVisitNotice(readingMinutePassed(VISIT_START), { gates: ON_FEED, privacyOwed: false, agentIntroPending: true, eligible: ['email-down'] });
  assert.equal(waiting.choiceMade, false, 'a nudge does not take the turn while the account may still owe the announcement');
  assert.equal(chooseVisitNotice(VISIT_START, { gates: ON_FEED, privacyOwed: true, agentIntroPending: true }).picked, PRIVACY_NOTICE_ID);
  // After a failed read the host passes agentIntroPending false (accountAnswerPending).
  assert.equal(chooseVisitNotice(readingMinutePassed(VISIT_START), { gates: ON_FEED, privacyOwed: false, agentIntroPending: false, eligible: ['email-down'] }).picked, 'email-down');
  assert.equal(chooseVisitNotice(VISIT_START, { gates: { nudge: false, privacy: false }, privacyOwed: false, agentIntroOwed: true }).choiceMade, false, 'off the feed nothing is chosen');
});

test('the announcement is shown on the feed only, stays open once open, and any close spends the visit', () => {
  const on = (over: Partial<Parameters<typeof noticeOnScreen>[0]>) => noticeOnScreen({ picked: AGENT_INTRO_ID, signedIn: true, pathname: '/feed', privacyOwed: false, agentIntroOwed: true, ...over });
  assert.equal(on({}), AGENT_INTRO_ID);
  assert.equal(on({ pathname: '/settings/agents' }), null);
  assert.equal(on({ signedIn: false }), null);
  assert.equal(on({ agentIntroOwed: false }), null, 'shown in another tab meanwhile');
  assert.equal(on({ agentIntroOwed: false, dialogOpen: true }), AGENT_INTRO_ID, 'recorded on opening, it stays until closed');
  const visit = { ...VISIT_START, choiceMade: true, picked: AGENT_INTRO_ID };
  assert.equal(answerAgentIntro(visit).picked, null);
  const other = { ...VISIT_START, choiceMade: true, picked: 'email-down' };
  assert.equal(answerAgentIntro(other), other, 'a late close does not take a nudge away');
});
