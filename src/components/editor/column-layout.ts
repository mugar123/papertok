/** The columns' bounds, in CSS pixels: the files and the preview give way before the source does. */
export const FILES_MIN = 160;
export const FILES_MAX = 360;
export const FILES_DEFAULT = 232;
export const PREVIEW_MIN = 280;
export const PREVIEW_DEFAULT = 440;
export const SOURCE_MIN = 320;
/** Each column's edge is a track of its own, so its 24px target covers nothing beside it. */
export const SEPARATOR = 24;

/** The widths the reader asked for, kept as they asked; the layout fits them to the room there is. */
export type ColumnWidths = { files: number; preview: number; filesOpen: boolean };

/**
 * The editor's columns as they are drawn: what the grid sets, what a separator announces and the
 * most a drag or a key can reach are all these numbers. `stacked`: too narrow for the preview
 * beside the source, it goes under it, full width, and only the files' width can change.
 */
export type ColumnLayout = {
  stacked: boolean;
  /** The files' drawn width, 0 when they are folded away. */
  files: number;
  filesMax: number;
  /** The preview's drawn width beside the source; null when stacked under it. */
  preview: number | null;
  previewMax: number;
};

const clamp = (value: number, min: number, max: number) => Math.round(Math.min(Math.max(value, min), Math.max(min, max)));

/**
 * Fits the reader's widths to the editor's own width (`width`, measured, so the agent's column is
 * already taken from it). Side by side needs the source's 320px, the narrowest files and preview
 * and the edges between them; below that the preview stacks. The files keep their width first, up
 * to what leaves the preview its minimum; the preview takes the rest up to what it was given.
 * Nothing is wider than the room, except a column at its own minimum in an editor narrower than
 * all the minima.
 */
export function columnLayout(width: number, wanted: ColumnWidths): ColumnLayout {
  // The files' column and its edge, when they are open.
  const filesTrack = wanted.filesOpen ? SEPARATOR : 0;
  const stacked = width < (wanted.filesOpen ? FILES_MIN : 0) + filesTrack + SOURCE_MIN + SEPARATOR + PREVIEW_MIN;
  if (stacked) {
    const filesMax = Math.max(FILES_MIN, Math.min(FILES_MAX, width - filesTrack - SOURCE_MIN));
    return { stacked, files: wanted.filesOpen ? clamp(wanted.files, FILES_MIN, filesMax) : 0, filesMax, preview: null, previewMax: PREVIEW_MIN };
  }
  const filesMax = Math.min(FILES_MAX, width - filesTrack - SOURCE_MIN - SEPARATOR - PREVIEW_MIN);
  const files = wanted.filesOpen ? clamp(wanted.files, FILES_MIN, filesMax) : 0;
  const previewMax = width - files - filesTrack - SOURCE_MIN - SEPARATOR;
  return { stacked, files, filesMax, preview: clamp(wanted.preview, PREVIEW_MIN, previewMax), previewMax };
}
