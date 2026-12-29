import { isDesktop } from '../services/desktop.ts';

type ReadingKind = 'notes' | 'highlights' | 'opened';

export function desktopReadingKey(uid: string, kind: ReadingKind) {
  return `papertok_desktop_${kind}_v1:${encodeURIComponent(uid)}`;
}

// Each account can keep 256 KiB of notes and 256 KiB of passage groups.
const MAX_CHARS = 131_072;

export function desktopReadingCache<T>(kind: ReadingKind, decode: (value: unknown, paperId: string) => T | null) {
  function read(uid: string | undefined) {
    const rows = new Map<string, T>();
    if (!uid || !isDesktop()) return rows;
    try {
      const raw = globalThis.localStorage.getItem(desktopReadingKey(uid, kind));
      if (!raw || raw.length > MAX_CHARS) return rows;
      const entries: unknown = JSON.parse(raw);
      if (!Array.isArray(entries)) return rows;
      for (const entry of entries) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !entry[0]) continue;
        const value = decode(entry[1], entry[0]);
        if (value !== null) rows.set(entry[0], value);
      }
    } catch {
      // Storage may be unavailable or cleared between launches.
    }
    return rows;
  }

  function replace(uid: string, rows: ReadonlyMap<string, T>) {
    if (!uid || !isDesktop()) return;
    try {
      let chars = 2;
      const entries: string[] = [];
      for (const entry of [...rows].reverse()) {
        const encoded = JSON.stringify(entry);
        if (chars + encoded.length + 1 > MAX_CHARS) continue;
        chars += encoded.length + 1;
        entries.push(encoded);
      }
      const key = desktopReadingKey(uid, kind);
      if (entries.length) globalThis.localStorage.setItem(key, `[${entries.reverse().join(',')}]`);
      else globalThis.localStorage.removeItem(key);
    } catch {
      // A failed replacement must not leave a deleted note in the old copy.
      try { globalThis.localStorage.removeItem(desktopReadingKey(uid, kind)); } catch { /* Storage is blocked. */ }
    }
  }

  function change(uid: string, paperId: string, update: (stored: T | undefined) => T | null) {
    if (!uid || !isDesktop()) return;
    const rows = read(uid);
    const value = update(rows.get(paperId));
    rows.delete(paperId);
    if (value !== null) rows.set(paperId, value);
    replace(uid, rows);
  }

  return { read, replace, change };
}

export interface PaperNote { note: string; tags: string[] }

export interface StoredPaperNote extends PaperNote {
  checkedAt?: number;
  readLater?: boolean;
  saved?: boolean;
  identities?: string[];
  organizer?: { ids: string[]; checkedAt: number; savedId: string; readLaterId: string };
}

export const desktopPaperNotes = desktopReadingCache<StoredPaperNote>('notes', value => {
  if (!value || typeof value !== 'object' || !('note' in value) || typeof value.note !== 'string'
    || !('tags' in value) || !Array.isArray(value.tags) || !value.tags.every(tag => typeof tag === 'string')) return null;
  const scope = 'organizer' in value ? value.organizer : null;
  const organizer = scope !== null && typeof scope === 'object'
    && 'checkedAt' in scope && typeof scope.checkedAt === 'number'
    && 'ids' in scope && Array.isArray(scope.ids) && scope.ids.every(id => typeof id === 'string')
    && 'savedId' in scope && typeof scope.savedId === 'string'
    && 'readLaterId' in scope && typeof scope.readLaterId === 'string'
    ? { ids: scope.ids, checkedAt: scope.checkedAt, savedId: scope.savedId, readLaterId: scope.readLaterId }
    : undefined;
  return {
    note: value.note, tags: value.tags, ...(organizer && { organizer }),
    ...('checkedAt' in value && typeof value.checkedAt === 'number' && { checkedAt: value.checkedAt }),
    ...('readLater' in value && typeof value.readLater === 'boolean' && { readLater: value.readLater }),
    ...('saved' in value && typeof value.saved === 'boolean' && { saved: value.saved }),
    ...('identities' in value && Array.isArray(value.identities) && { identities: value.identities.filter(id => typeof id === 'string') }),
  };
});
