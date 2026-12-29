import type { EditorReaderAnnotationSnapshot, ReaderAnnotationsAvailability } from '../models/latex-editor.ts';
import { Timestamp } from 'firebase/firestore';
import type { SavedReaderAnnotations } from './user-highlight-service.ts';
import { FULL_TEXT_LEVEL, highlightColor, MAX_HIGHLIGHTS_PER_PAPER } from './user-highlight-service.ts';

/**
 * A cached or optimistic list cannot authorize removal of a saved LaTeX annotation.
 * Only rows made on the paper's own text are sent: words highlighted in an AI summary are not in the source.
 */
export function editorReaderAnnotationSnapshot(saved: SavedReaderAnnotations | null, uid: string, paperId: string): EditorReaderAnnotationSnapshot | null {
  if (!saved || saved.uid !== uid || saved.paperId !== paperId || saved.status !== 'ready') return null;
  const ids = new Set<string>();
  for (const row of saved.annotations) {
    if (!row.id || ids.has(row.id) || row.paperId !== paperId) {
      throw new Error('The saved reader annotations could not be matched to this paper. Nothing was synchronized.');
    }
    ids.add(row.id);
  }
  const annotations = saved.annotations.filter(row => row.level === FULL_TEXT_LEVEL).map(row => {
    return {
      id: row.id,
      quote: row.quote,
      color: highlightColor(row),
      kind: row.kind,
      level: row.level,
      language: row.language,
      sectionId: row.sectionId,
      paragraphIndex: row.paragraphIndex,
      ...(row.note !== undefined ? { note: row.note } : {}),
      ...(row.occurrence !== undefined ? { occurrence: row.occurrence } : {}),
      ...(row.endSectionId !== undefined ? { endSectionId: row.endSectionId } : {}),
      ...(row.endParagraphIndex !== undefined ? { endParagraphIndex: row.endParagraphIndex } : {}),
      ...(row.endQuote !== undefined ? { endQuote: row.endQuote } : {}),
    };
  });
  // The cap applies to the account query, so a full query may be missing full-text rows however few were sent.
  return { paperId, complete: saved.annotations.length < MAX_HIGHLIGHTS_PER_PAPER, annotations };
}

/**
 * Whether the account's answer (`saved`) and the snapshot made from it (`editorReaderAnnotationSnapshot`)
 * give the editor every saved highlight, some of them, none it can trust, or none yet.
 */
export function readerAnnotationsAvailability(saved: SavedReaderAnnotations | null | undefined, snapshot: EditorReaderAnnotationSnapshot | null): ReaderAnnotationsAvailability {
  if (saved?.status === 'ready') return snapshot ? snapshot.complete ? 'ready' : 'partial' : 'unavailable';
  return saved?.status === 'unavailable' ? 'unavailable' : 'checking';
}

/**
 * Binds a native build to the full confirmed rows that are sent, including writes with unchanged
 * text. A row made on an AI summary is not sent, so a change to one is not a new revision.
 */
export async function editorReaderCanonicalSnapshot(saved: SavedReaderAnnotations | null, uid: string, paperId: string): Promise<EditorReaderAnnotationSnapshot | null> {
  const snapshot = editorReaderAnnotationSnapshot(saved, uid, paperId);
  const sent = saved?.annotations.filter(row => row.level === FULL_TEXT_LEVEL) ?? [];
  if (!snapshot || !snapshot.complete || sent.some(row => !(row.createdAt instanceof Timestamp))) return snapshot;
  const rows = [...sent].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(row => Object.keys(row).sort().map(key => {
      const value = row[key as keyof typeof row];
      return [key, typeof value, value instanceof Timestamp ? [value.seconds, value.nanoseconds] : value];
    }));
  const bytes = new TextEncoder().encode(JSON.stringify([uid, paperId, rows]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return { ...snapshot, canonicalRevision: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') };
}
