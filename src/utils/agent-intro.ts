import { policyVersionCovers, type AccountNoticeRecord } from './nudges.ts';
import { getAgentIntroStorageKey } from './user-scoped-storage.ts';

type IntroStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * The announcement of the reader's own agent in the Mac app (NudgeHost shows
 * it; nudges.ts decides its turn in the visit). Each account sees it once:
 * the account's own record (users/{uid}/settings/agentIntro) says which
 * version it was shown on any Mac, and this device keeps a copy for the uid,
 * so a reader it already covers is settled without asking the account. Both
 * are written as soon as the dialog is open, however it is then closed, the
 * way the privacy notice records itself. Neither says the reader set anything
 * up: only that the announcement was on screen.
 *
 * Raising the version shows the announcement again to every account; it is a
 * date, ordered like the privacy policy's versions.
 */
export const AGENT_INTRO_VERSION = '2026-11-26';

function resolveStorage<T>(storage: T | null | undefined): T | Storage | null {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The newest version this device recorded as shown to `uid`, if any. */
export function readAgentIntroShown(uid: string, storage?: IntroStorage | null) {
  const key = getAgentIntroStorageKey(uid);
  try {
    return key ? resolveStorage(storage)?.getItem(key) ?? null : null;
  } catch {
    return null;
  }
}

/** Keeps the newest version shown: a tab with an older bundle does not write over a newer one. */
export function rememberAgentIntro(uid: string, version: string, storage?: IntroStorage | null) {
  const key = getAgentIntroStorageKey(uid);
  try {
    const target = resolveStorage(storage);
    if (!key || !target || policyVersionCovers(readAgentIntroShown(uid, target), version)) return;
    target.setItem(key, version);
  } catch {
    // The account's record still settles it; without that, it may show once more.
  }
}

/** For a deleted account: its uid has no business staying on this device. */
export function forgetAgentIntro(uid: string, storage?: Pick<Storage, 'removeItem'> | null) {
  const key = getAgentIntroStorageKey(uid);
  try {
    if (key) resolveStorage(storage)?.removeItem(key);
  } catch {
    // Clearing the app's data removes it too.
  }
}

/**
 * Where the announcement stands for `uid`: `settled` (shown, or not for this
 * reader), `ask-account` (only the account's record can tell) or `owed`.
 * `eligible` is a signed-in, onboarded reader in the Mac app. This device's
 * copy settles it without a read; otherwise the account's record decides, and
 * only one read for this same uid counts. Until it is read nothing is owed, so
 * the dialog never opens on a guess.
 */
export function agentIntroStatus({ uid, eligible, version, account, storage }: { uid: string | null | undefined; eligible: boolean; version: string; account: AccountNoticeRecord | null; storage?: IntroStorage | null }): 'settled' | 'ask-account' | 'owed' {
  if (!uid || !eligible) return 'settled';
  if (policyVersionCovers(readAgentIntroShown(uid, storage), version)) return 'settled';
  if (account?.uid !== uid) return 'ask-account';
  return policyVersionCovers(account.version, version) ? 'settled' : 'owed';
}

/**
 * Called after each commit: once the dialog is open for a signed-in account,
 * `version` counts as shown, on this device and in the account's record
 * (`saveToAccount`). A failed save is reported and left; this device's copy
 * still settles it here. Nothing is recorded before it opens or without an
 * account.
 */
export function recordAgentIntroShown({ uid, dialogOpen, version, storage, saveToAccount }: { uid: string | null | undefined; dialogOpen: boolean; version: string; storage?: IntroStorage | null; saveToAccount: (uid: string, version: string) => Promise<void> }) {
  if (!dialogOpen || !uid) return;
  rememberAgentIntro(uid, version, storage);
  saveToAccount(uid, version).catch((error: unknown) => {
    console.warn('Could not record in the account that the agent announcement was shown', error);
  });
}

/**
 * Asks the account for its record (`read`). What it holds is kept as this
 * device's copy. `'failed'` for a failed read, which is reported and never
 * taken for an account with no record; null for an answer that lands after
 * `signal` was aborted (another account, or the host unmounted).
 */
export async function loadAgentIntroRecord({ uid, read, signal, storage }: { uid: string; read: (uid: string, signal: AbortSignal) => Promise<string | null>; signal: AbortSignal; storage?: IntroStorage | null }): Promise<AccountNoticeRecord | 'failed' | null> {
  try {
    const version = await read(uid, signal);
    if (signal.aborted) return null;
    if (version) rememberAgentIntro(uid, version, storage);
    return { uid, version };
  } catch (error) {
    if (signal.aborted) return null;
    console.warn('Could not read whether the agent announcement was shown', error);
    return 'failed';
  }
}
