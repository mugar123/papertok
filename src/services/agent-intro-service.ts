import { doc, getDoc, runTransaction } from 'firebase/firestore';
import { db } from './firebase.ts';
import { patientRead } from '../utils/bounded-read.ts';
import { documentIsFromServer } from '../utils/cache-authority.ts';
import { policyVersionCovers } from '../utils/nudges.ts';

/**
 * The account's own record of the newest version of the agent announcement it
 * was shown in the Mac app (src/utils/agent-intro.ts decides who is shown it).
 * One document, users/{uid}/settings/agentIntro, holding `shownVersion` and
 * nothing else, as the privacy notice's record does. It says the announcement
 * was on screen, not that any agent was set up. firestore.rules lets only the
 * owner read or write it, and only as a version.
 */
function agentIntroDoc(uid: string) {
  return doc(db, 'users', uid, 'settings', 'agentIntro');
}

/** What the record holds once `version` has been shown. */
export function agentIntroRecord(version: string) {
  return { shownVersion: version };
}

/**
 * The version the account's record holds, or null when it holds none. A
 * failed or timed-out read rejects, so it is never taken for an account with
 * no record, and only the server's answer counts (privacy-notice-service.ts
 * says why).
 */
export async function readAccountAgentIntro(uid: string, signal: AbortSignal) {
  const snapshot = await patientRead(() => getDoc(agentIntroDoc(uid)), {
    label: 'agent announcement',
    isAnswer: documentIsFromServer,
    signal,
  });
  const version: unknown = snapshot.get('shownVersion');
  return typeof version === 'string' ? version : null;
}

/** Records `version` as shown to the account, unless it already holds this version or a newer one. */
export async function saveAccountAgentIntro(uid: string, version: string) {
  const ref = agentIntroDoc(uid);
  await runTransaction(db, async transaction => {
    const snapshot = await transaction.get(ref);
    const shown: unknown = snapshot.get('shownVersion');
    if (typeof shown === 'string' && policyVersionCovers(shown, version)) return;
    transaction.set(ref, agentIntroRecord(version));
  });
}
