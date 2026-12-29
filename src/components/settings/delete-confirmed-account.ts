import { isDesktop, thisComputer } from '../../services/desktop.ts';
import { agentBridge } from '../../services/agent-bridge.ts';
import { forgetOrcidNudge, forgetPrivacyNotice } from '../../utils/nudges.ts';
import { forgetPmfSurveyAsked } from '../../utils/pmf-survey.ts';
import { forgetAgentIntro } from '../../utils/agent-intro.ts';
import { forgetEditorDrafts } from '../editor/editor-drafts.ts';
import { forgetDesktopViews } from '../../utils/user-scoped-storage.ts';
import { forgetDesktopJournalFollows } from '../../context/desktop-journal-follows.ts';

// The chats, notes and paper copies of the reader's own agent are files on the
// Mac (src-tauri/src/agent/store.rs); the web keeps none.
const deleteAgentFilesOnThisMac = (uid: string) => (isDesktop() ? agentBridge.deleteAccount({ uid }) : Promise.resolve(null));

/**
 * The order of an account deletion once the person has typed the phrase.
 *
 * Browsers block a popup that is not opened by the user's gesture, so
 * `reauthenticate` is the first thing called, before anything is awaited.
 * The uid it returns, the account that just signed in again, is the one
 * deleted: the session can switch while the sign-in window is open, so
 * whoever holds it afterwards is never asked.
 *
 * Once that account is deleted, this browser forgets the privacy notice, the
 * survey version, the answer to the ORCID notice, the agent announcement,
 * unsaved editor drafts and the Editor sidebar and My lists views it kept for the
 * uid. These records survive ordinary sign-out. The Mac app also clears
 * local journal follows and requests removal of the account's native files.
 * The account is already gone by then, so a failure there is logged and
 * the deletion still finishes.
 */
export async function deleteConfirmedAccount({ reauthenticate, onSignedIn, deleteAccount, onDeleted, storage, deleteAgentFiles = deleteAgentFilesOnThisMac }: {
  reauthenticate: () => Promise<string>;
  onSignedIn: () => void;
  deleteAccount: (confirmedUid: string) => Promise<unknown>;
  onDeleted: () => void | Promise<void>;
  storage?: Parameters<typeof forgetPrivacyNotice>[1];
  deleteAgentFiles?: (confirmedUid: string) => Promise<unknown>;
}) {
  const confirmedUid = await reauthenticate();
  onSignedIn();
  await deleteAccount(confirmedUid);
  // Revokes pending editor writes before sign-out can flush the closing workspace.
  forgetEditorDrafts(confirmedUid, storage);
  forgetPrivacyNotice(confirmedUid, storage);
  forgetPmfSurveyAsked(confirmedUid, storage);
  forgetOrcidNudge(confirmedUid, storage);
  forgetAgentIntro(confirmedUid, storage);
  forgetDesktopViews(confirmedUid, storage);
  const clearingJournals = forgetDesktopJournalFollows(confirmedUid, storage);
  deleteAgentFiles(confirmedUid).catch((error: unknown) => {
    console.error(`The deleted account’s agent files could not be removed from ${thisComputer()}`, error);
  });
  await clearingJournals;
  await onDeleted();
}
