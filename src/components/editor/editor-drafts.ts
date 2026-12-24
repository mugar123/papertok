import { getEditorDraftsStorageKey } from '../../utils/user-scoped-storage.ts';

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * A file's unsaved work: the text in the editor (`text`, null when it is saved) and the revision it
 * was typed against, and the drafts set aside for newer versions, newest first. `conflict`: the
 * text was waiting on the reader's choice, so it must come back set aside, never saved on its own.
 */
export type EditorDraft = { revision: string; text: string | null; asides: string[]; conflict?: true };

type StoredDrafts = { projectId: string; files: Record<string, EditorDraft> };

/**
 * Accounts deleted while this app runs. An editor still open on one can try to keep its drafts
 * after they were deleted (a save on close, a pending write); those writes keep nothing.
 */
const forgotten = new Set<string>();

/** Drafts above this are not kept on the Mac: the editor says so rather than failing silently. */
export const EDITOR_DRAFTS_BUDGET_BYTES = 2_000_000;

function storageOf(storage?: DraftStorage | null) {
  if (storage) return storage;
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isDraft(value: unknown): value is EditorDraft {
  if (typeof value !== 'object' || value === null) return false;
  const { revision, text, asides, conflict } = value as EditorDraft;
  return typeof revision === 'string' && (text === null || typeof text === 'string')
    && Array.isArray(asides) && asides.every(item => typeof item === 'string')
    && (conflict === undefined || conflict === true);
}

/** Every paper's drafts the account keeps on this Mac, by paper key. */
function readAll(target: DraftStorage, key: string): Record<string, unknown> {
  try {
    const stored: unknown = JSON.parse(target.getItem(key) ?? 'null');
    return typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * The account's unsaved edits to one paper's source project on this Mac, by file path. Drafts of
 * another project (the paper's source was replaced) are not returned.
 */
export function readEditorDrafts(uid: string, paperKey: string, projectId: string, storage?: DraftStorage | null): Record<string, EditorDraft> {
  const key = getEditorDraftsStorageKey(uid);
  const target = storageOf(storage);
  if (!key || !target || !paperKey) return {};
  const stored = readAll(target, key)[paperKey];
  if (typeof stored !== 'object' || stored === null) return {};
  const { projectId: owner, files } = stored as Partial<StoredDrafts>;
  if (owner !== projectId || typeof files !== 'object' || files === null) return {};
  return Object.fromEntries(Object.entries(files).filter(([path, draft]) => path && isDraft(draft)));
}

/**
 * Keeps the project's unsaved edits, replacing what was kept for the paper; an empty set removes
 * the paper's record. Resolves false when they could not be kept: no storage, the account's drafts
 * over the budget, or storage full. What was kept before stays as it was.
 */
export function writeEditorDrafts(uid: string, paperKey: string, projectId: string, files: Record<string, EditorDraft>, storage?: DraftStorage | null, budgetBytes = EDITOR_DRAFTS_BUDGET_BYTES): boolean {
  const key = getEditorDraftsStorageKey(uid);
  const target = storageOf(storage);
  if (!key || !target || !paperKey || forgotten.has(uid)) return false;
  try {
    const all = readAll(target, key);
    if (Object.keys(files).length === 0) delete all[paperKey];
    else all[paperKey] = { projectId, files } satisfies StoredDrafts;
    if (Object.keys(all).length === 0) {
      target.removeItem(key);
      return true;
    }
    const value = JSON.stringify(all);
    if (value.length * 2 > budgetBytes) return false;
    target.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes every draft the account kept on this Mac, and refuses any later write of them while the
 * app runs. Signing out keeps them, since a draft can be the only copy of an edit; deleting the
 * account removes them (settings/delete-confirmed-account.ts).
 */
export function forgetEditorDrafts(uid: string, storage?: Pick<Storage, 'removeItem'> | null) {
  // Before the record goes, so no write still on its way can put it back.
  forgotten.add(uid);
  const key = getEditorDraftsStorageKey(uid);
  try {
    if (key) (storage === undefined ? storageOf(null) : storage)?.removeItem(key);
  } catch {
    // Clearing the app's data removes them too.
  }
}
