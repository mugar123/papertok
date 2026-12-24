import type { EditorOverleafSession } from '../models/latex-editor.ts';
import { overleafAnswer, overleafProjectsAnswer } from '../utils/profile-session-caches.ts';
import { latexEditor } from './latex-editor.ts';

/** Sign-outs so far: a read that began before one does not put the account back. */
let signOuts = 0;

export function overleafFailure(cause: unknown) {
  return cause instanceof Error && cause.message ? cause.message : 'Overleaf did not answer.';
}

/**
 * Reads who is signed in to Overleaf for this account and keeps the answer for the session
 * (`overleafAnswer`), so Settings and the editor's Overleaf dialog draw the account at once. The
 * Mac app reads it when it opens the account (agent-session-provider.tsx). A read that began
 * before the account left PaperTok, or before an Overleaf sign-out, records nothing.
 */
export async function readOverleafAccount(uid: string): Promise<EditorOverleafSession> {
  const record = overleafAnswer.startChange(uid);
  const began = signOuts;
  const session = await latexEditor.overleafAccount(uid);
  if (began === signOuts) {
    if (!session.connected) forgetProjects(uid);
    record({ connected: session.connected, name: session.name ?? null, email: session.email ?? null });
  }
  return session;
}

/** The list being read for each account, so the dialog and a reader reaching for it share one request. */
const projectReads = new Map<string, Promise<boolean>>();
/** Lists forgotten so far: a read that began before one records nothing. */
let forgotten = 0;
/** Accounts whose list a reader's reach has asked for: after that only the dialog asks. */
const reached = new Set<string>();
/** A listing this recent is not asked for again, so the one a reach started serves the dialog it opens. */
const FRESH_MS = 5_000;

/** Whoever signs in next may be someone else: the list goes, and a read under way no longer counts. */
function forgetProjects(uid: string) {
  forgotten += 1;
  projectReads.delete(uid);
  reached.delete(uid);
  overleafProjectsAnswer.forget(uid);
}

/**
 * Lists the account's Overleaf projects and keeps the list for the session
 * (`overleafProjectsAnswer`), so the editor's Overleaf dialog shows them as it opens and reads them
 * again behind what it shows, unless they were listed within `FRESH_MS`. A list that could not be read is dropped, so the dialog says why and
 * offers Try again in place of one that may be out of date. Resolves to whether the list was kept:
 * a read that began before the account left PaperTok or Overleaf records nothing.
 */
export function readOverleafProjects(uid: string): Promise<boolean> {
  const running = projectReads.get(uid);
  if (running) return running;
  const listedAt = overleafProjectsAnswer.checkedAt(uid);
  if (listedAt !== undefined && Math.abs(Date.now() - listedAt) < FRESH_MS) return Promise.resolve(true);
  const record = overleafProjectsAnswer.startChange(uid);
  const began = forgotten;
  const read = latexEditor.overleafProjects(uid).then(
    list => began === forgotten && record(list),
    (cause: unknown) => {
      if (began === forgotten) overleafProjectsAnswer.forget(uid);
      throw cause;
    },
  ).finally(() => { if (projectReads.get(uid) === read) projectReads.delete(uid); });
  projectReads.set(uid, read);
  return read;
}

/**
 * Lists the projects as the reader reaches for the dialog, once for an account whose list this
 * window has not read. Never on its own, and not again after a listing that failed: the Mac app
 * holds the editor's files while it asks Overleaf, so the next request waits for the dialog.
 */
export function warmOverleafProjects(uid: string) {
  if (reached.has(uid) || overleafProjectsAnswer.get(uid) !== undefined) return;
  reached.add(uid);
  void readOverleafProjects(uid).catch(() => undefined);
}

export async function signOutOfOverleaf(uid: string): Promise<void> {
  const record = overleafAnswer.startChange(uid);
  await latexEditor.overleafLogout(uid);
  signOuts += 1;
  forgetProjects(uid);
  record({ connected: false, name: null, email: null });
}
