import { isDesktop } from './desktop.ts';
import { runTransaction, type DocumentData } from 'firebase/firestore';
import type { Paper } from '../models/paper.ts';
import { auth, db } from './firebase.ts';
import { fetchLibraryRecords, interactionDocRef, type LibraryPreview } from './interaction-profile-store.ts';
import { desktopPaperNotes, type PaperNote, type StoredPaperNote } from '../utils/desktop-reading-cache.ts';
import { DEFAULT_READ_TIMEOUT_MS } from '../utils/bounded-read.ts';
import { paperIdentities } from '../utils/interaction-aliases.ts';
import { decodeInteractionDocId } from '../utils/interaction-doc-id.ts';
import type { InteractionDocument } from '../utils/interaction-profile.ts';

const FRESH_MS = 30_000;

function fields(data?: DocumentData): PaperNote {
  return {
    note: typeof data?.note === 'string' ? data.note : '',
    tags: Array.isArray(data?.tags) ? data.tags.filter((tag): tag is string => typeof tag === 'string') : [],
  };
}

function ownsReadingData(data?: DocumentData) {
  return Boolean(data && ('note' in data || 'tags' in data || data.readLater || data.saved || data.liked || data.read));
}

function hasNoteFields(data?: DocumentData) {
  return Boolean(data && ('note' in data || 'tags' in data));
}

function identityKeys(paper: Partial<Paper>, id: string) {
  return [...new Set([paper.id || id, id, ...paperIdentities(paper), ...paperIdentities({ id })])];
}

// A list resolves every row against the same snapshot. Keep the first
// annotation in storage order even when a paper has several matching aliases.
function indexNoteOwners(notes: ReadonlyMap<string, StoredPaperNote>) {
  const annotations = new Map<string, { id: string; order: number }>();
  const organizers = new Map<string, { id: string; ids: string[] }[]>();
  let order = 0;
  for (const [id, entry] of notes) {
    if (entry.note || entry.tags.length) {
      const owner = { id, order: order++ };
      for (const key of entry.identities ?? []) {
        if (!annotations.has(key)) annotations.set(key, owner);
      }
    }
    if (entry.organizer) {
      const owner = { id, ids: entry.organizer.ids };
      for (const key of owner.ids) {
        const matches = organizers.get(key);
        if (matches) matches.push(owner);
        else organizers.set(key, [owner]);
      }
    }
  }
  return { annotations, organizers };
}

function record(id: string, data?: DocumentData, identities: string[] = []): StoredPaperNote {
  return {
    ...fields(data), readLater: data?.readLater === true, saved: data?.saved === true,
    identities: [...new Set([...identities, ...paperIdentities({ ...data?.paper, id })])],
    checkedAt: Date.now(),
  };
}

/** An organizer result can outlive one of its records in the local cache. */
function confirmedOrganizer(notes: ReadonlyMap<string, StoredPaperNote>, row: StoredPaperNote) {
  const owner = row.organizer;
  return owner && typeof notes.get(owner.savedId)?.saved === 'boolean'
    && typeof notes.get(owner.readLaterId)?.readLater === 'boolean' ? owner : undefined;
}

// A note edit should not invalidate the saved state of every card.
function noteSnapshot(notes: Map<string, StoredPaperNote>, previous: [string, string][] = []) {
  const aliases: [string, string][] = [];
  for (const row of notes.values()) {
    const owner = confirmedOrganizer(notes, row);
    if (!owner) continue;
    for (const id of owner.ids) if (id !== owner.savedId) aliases.push([id, owner.savedId]);
  }
  const unchanged = aliases.length === previous.length && aliases.every(([id, owner], index) =>
    id === previous[index][0] && owner === previous[index][1]);
  return { notes, bookmarkAliases: unchanged ? previous : aliases };
}

export class PaperNoteConflict extends Error {}

/** A field is compared with what the reader saw when they first edited it. */
export interface PaperNoteEdit {
  id: string;
  before: Partial<PaperNote>;
}

export function openDesktopNotes(uid: string | undefined) {
  if (!isDesktop() || !uid || auth.currentUser?.uid !== uid) return null;
  const owner = uid;
  let active = true;
  const current = () => active && auth.currentUser?.uid === owner;
  let state = noteSnapshot(desktopPaperNotes.read(owner));
  let owners: ReturnType<typeof indexNoteOwners> | undefined;
  const listeners = new Set<() => void>();
  const reads = new Set<Set<string>>();
  const fetching = new Set<string>();
  const organizerReads = new Map<string, { started: number; result: Promise<void> }>();
  let libraryIds = new Set<string>();
  let libraryGeneration = 0;

  function publish(updates: ReadonlyMap<string, StoredPaperNote>) {
    if (!current() || !updates.size) return;
    const notes = new Map(state.notes);
    const disk = desktopPaperNotes.read(owner);
    for (const [id, entry] of updates) {
      notes.set(id, entry);
      disk.delete(id);
      disk.set(id, entry);
    }
    desktopPaperNotes.replace(owner, disk);
    state = noteSnapshot(notes, state.bookmarkAliases);
    owners = undefined;
    listeners.forEach(listener => listener());
  }

  function accept(changed: Set<string>, updates: Map<string, StoredPaperNote>) {
    for (const id of changed) updates.delete(id);
    for (const earlier of reads) {
      if (earlier === changed) break;
      updates.forEach((_, id) => earlier.add(id));
    }
    publish(updates);
  }

  async function read(target: string[] | 'readLater', fullLibrary = false, preview?: LibraryPreview) {
    const generation = fullLibrary ? ++libraryGeneration : 0;
    const changed = new Set<string>();
    reads.add(changed);
    function apply(records: InteractionDocument[], complete: boolean) {
      if (!current()) throw new DOMException('Account changed', 'AbortError');
      const rows = new Map(records.map(({ id, data }) => [id, data]));
      const ids = target === 'readLater' ? [...rows.keys()] : target;
      if (fullLibrary && generation === libraryGeneration) libraryIds = new Set(ids);
      const updates = new Map<string, StoredPaperNote>();
      for (const id of ids) {
        const prior = state.notes.get(id);
        updates.set(id, { ...record(id, rows.get(id), prior?.identities), organizer: prior?.organizer });
      }
      if (target === 'readLater' && complete) {
        for (const [id, prior] of state.notes) {
          if (prior.readLater && !rows.has(id)) updates.set(id, { ...prior, readLater: false });
        }
      }
      accept(changed, updates);
    }
    try {
      const result = target === 'readLater'
        ? await (await import('./desktop-library-query.ts')).readLaterRecords(owner, rows => {
          apply(rows, false);
          preview?.onBatch(rows);
        })
        : await fetchLibraryRecords(owner, target, preview);
      if (!result.fromCache) apply(result.records, true);
      return result;
    } finally {
      reads.delete(changed);
    }
  }

  function idFor(paper: Partial<Paper>, preferred: string) {
    owners ??= indexNoteOwners(state.notes);
    // A verified match covers every identity, including the preferred id.
    const candidates = owners.organizers.get(preferred);
    const checkedKeys = candidates && identityKeys(paper, preferred);
    if (checkedKeys) {
      const verified = candidates.find(row => checkedKeys.every(key => row.ids.includes(key)));
      if (verified) return verified.id;
    }
    const exact = state.notes.get(preferred);
    if (!owners.annotations.size || exact?.note || exact?.tags.length) return preferred;
    let first: { id: string; order: number } | undefined;
    for (const key of checkedKeys ?? identityKeys(paper, preferred)) {
      const match = owners.annotations.get(key);
      if (match && (!first || match.order < first.order)) first = match;
    }
    return first?.id ?? preferred;
  }

  function knownPaper(paper: Partial<Paper>, preferred: string) {
    const row = state.notes.get(idFor(paper, preferred));
    if (!row) return undefined;
    // A batch can confirm the note at that document. Only the organizer's
    // query confirms that no previous provider id holds this paper's note.
    const organizer = confirmedOrganizer(state.notes, row);
    if (organizer && identityKeys(paper, preferred).every(key => organizer.ids.includes(key))) return row;
    if (row.note || row.tags.length) return row.organizer ? { ...row, organizer: undefined } : row;
    return undefined;
  }

  function fresh(time?: number) {
    const age = Date.now() - (time ?? 0);
    return age >= 0 && age < FRESH_MS;
  }

  async function lookup(paper: Partial<Paper>, preferred: string, cachedId: string, identities: string[], stillLatest: () => boolean) {
    const changed = new Set<string>();
    reads.add(changed);
    try {
      const { matchingDocuments } = await import('./desktop-paper-note-query.ts');
      const docs = await matchingDocuments(owner, paper, cachedId, identities);
      if (!current() || !stillLatest()) return;
      const exact = docs.find(doc => decodeInteractionDocId(doc.id) === preferred);
      // A feed view can already have created a tracking-only record under the
      // new provider id while the note still lives under the original id.
      const candidates = exact ? [exact, ...docs.filter(doc => doc !== exact)] : docs;
      const match = candidates.find(doc => {
        const { note, tags } = fields(doc.data());
        return note || tags.length;
      }) ?? candidates.find(doc => hasNoteFields(doc.data()))
        ?? candidates.find(doc => ownsReadingData(doc.data())) ?? exact;
      const resolved = match ? decodeInteractionDocId(match.id) : preferred;
      const saved = candidates.find(doc => doc.data().saved === true) ?? candidates.find(doc => 'saved' in doc.data()) ?? match;
      const readLater = candidates.find(doc => doc.data().readLater === true) ?? candidates.find(doc => 'readLater' in doc.data()) ?? saved;
      const savedId = saved ? decodeInteractionDocId(saved.id) : resolved;
      const readLaterId = readLater ? decodeInteractionDocId(readLater.id) : resolved;

      const updates = new Map<string, StoredPaperNote>();
      for (const doc of [saved, readLater, exact]) {
        if (!doc) continue;
        const key = decodeInteractionDocId(doc.id);
        updates.set(key, { ...record(key, doc.data()), organizer: state.notes.get(key)?.organizer });
      }
      if (resolved !== cachedId && state.notes.has(cachedId)) {
        const prior = docs.find(doc => decodeInteractionDocId(doc.id) === cachedId);
        updates.set(cachedId, record(cachedId, prior?.data()));
      }
      const latest = changed.has(resolved) ? state.notes.get(resolved) : undefined;
      const entry = latest ?? record(resolved, match?.data(), identities);
      const checkedIds = [...new Set([...identityKeys(paper, preferred), ...paperIdentities({ id: resolved })])];
      updates.set(resolved, { ...entry, organizer: { ids: checkedIds, checkedAt: Date.now(), savedId, readLaterId } });
      changed.delete(resolved);
      accept(changed, updates);
    } finally {
      reads.delete(changed);
    }
  }

  function acknowledged(id: string, value: StoredPaperNote) {
    for (const changed of reads) changed.add(id);
    publish(new Map([[id, value]]));
  }

  return {
    // A previous session may still have reads in flight when the same UID signs in again.
    mount() {
      active = true;
      return () => { active = false; };
    },
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    idFor,
    knownPaper,
    loadReadLater: (preview?: LibraryPreview) => read('readLater', false, preview),
    readLibrary: (ids: string[], preview?: LibraryPreview) => read(ids, true, preview),
    readPaper(paper: Partial<Paper>, preferred: string) {
      const id = idFor(paper, preferred);
      const cached = knownPaper(paper, preferred)?.organizer;
      if (!current() || fresh(cached?.checkedAt)) return Promise.resolve();
      const identities = [...new Set([...identityKeys(paper, preferred), ...paperIdentities({ id })])];
      const key = JSON.stringify([id, identities]);
      const pending = organizerReads.get(key);
      const started = performance.now();
      if (pending && started - pending.started < DEFAULT_READ_TIMEOUT_MS) return pending.result;
      const stillLatest = (): boolean => organizerReads.get(key)?.started === started;
      const result = lookup(paper, preferred, id, identities, stillLatest).finally(() => {
        if (stillLatest()) organizerReads.delete(key);
      });
      organizerReads.set(key, { started, result });
      return result;
    },
    async readOutsideLibrary(ids: readonly string[]) {
      if (!current()) return;
      const missing = ids.filter(id => !libraryIds.has(id) && !fresh(state.notes.get(id)?.checkedAt) && !fetching.has(id));
      if (!missing.length) return;
      missing.forEach(id => fetching.add(id));
      try { await read(missing); }
      finally { missing.forEach(id => fetching.delete(id)); }
    },
    markChanged(id: string, change: { readLater: boolean } | { saved: boolean }) {
      const previous = state.notes.get(id);
      if (current() && previous) acknowledged(id, { ...previous, ...change });
    },
    async write(edit: PaperNoteEdit, next: PaperNote, copy: DocumentData) {
      const ref = interactionDocRef(owner, edit.id);
      const result = await runTransaction(db, async transaction => {
        if (!current()) throw new DOMException('Account changed', 'AbortError');
        const data = (await transaction.get(ref)).data();
        if (!current()) throw new DOMException('Account changed', 'AbortError');
        const latest = fields(data);
        const { before } = edit;
        const conflict = (before.note !== undefined && latest.note !== before.note && latest.note !== next.note)
          || (before.tags !== undefined && JSON.stringify(latest.tags) !== JSON.stringify(before.tags)
            && JSON.stringify(latest.tags) !== JSON.stringify(next.tags));
        const patch = {
          ...(before.note !== undefined && { note: next.note }),
          ...(before.tags !== undefined && { tags: next.tags }),
        };
        if (!conflict) transaction.set(ref, { ...copy, ...patch }, { merge: true });
        const prior = state.notes.get(edit.id);
        return { conflict, value: { ...record(edit.id, conflict ? data : { ...data, ...copy, ...patch }, prior?.identities), organizer: prior?.organizer } };
      });
      if (!current()) throw new DOMException('Account changed', 'AbortError');
      acknowledged(edit.id, result.value);
      if (result.conflict) throw new PaperNoteConflict();
      return result.value;
    },
  };
}

export type DesktopNotes = ReturnType<typeof openDesktopNotes>;
