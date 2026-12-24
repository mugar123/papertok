import { isDesktop } from '../services/desktop.ts';

/**
 * How the paper viewer shows a paper on this device, like the theme
 * (`theme.ts`): a display choice, kept in this browser and read by every open
 * tab. Absent means the default, which is to start at the paper's first section.
 */
export const SHOW_ABSTRACT_STORAGE_KEY = 'papertok_reader_show_abstract';

const changes = new EventTarget();

export function readShowAbstract() {
  try {
    return window.localStorage.getItem(SHOW_ABSTRACT_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveShowAbstract(show: boolean) {
  try {
    if (show) window.localStorage.setItem(SHOW_ABSTRACT_STORAGE_KEY, 'true');
    else window.localStorage.removeItem(SHOW_ABSTRACT_STORAGE_KEY);
  } catch {
    // Unavailable storage: the choice is not kept.
  }
  changes.dispatchEvent(new Event('change'));
}

function subscribeTo(key: string, onChange: () => void) {
  const onStorage = (event: StorageEvent) => { if (event.key === key) onChange(); };
  changes.addEventListener('change', onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    changes.removeEventListener('change', onChange);
    window.removeEventListener('storage', onStorage);
  };
}

export function subscribeShowAbstract(onChange: () => void) {
  return subscribeTo(SHOW_ABSTRACT_STORAGE_KEY, onChange);
}

/**
 * How wide the notes beside a paper are, in CSS pixels, when the reader has
 * dragged their edge. Absent means the width the layout gives them.
 */
export const NOTES_WIDTH_STORAGE_KEY = 'papertok_reader_notes_width';
export const NOTES_WIDTH_MIN = 256;
export const NOTES_WIDTH_MAX = 560;
// Like chat, keep a drag for this session if disk storage is unavailable.
// null is a deliberate reset; undefined means storage owns the preference.
let unsavedNotesWidth: number | null | undefined;

export function readNotesWidth() {
  if (unsavedNotesWidth !== undefined && isDesktop()) return unsavedNotesWidth;
  try {
    const width = Number(window.localStorage.getItem(NOTES_WIDTH_STORAGE_KEY));
    return Number.isInteger(width) && width >= NOTES_WIDTH_MIN && width <= NOTES_WIDTH_MAX ? width : null;
  } catch {
    return null;
  }
}

export function saveNotesWidth(width: number | null) {
  const next = width === null || !Number.isFinite(width)
    ? null : Math.round(Math.min(NOTES_WIDTH_MAX, Math.max(NOTES_WIDTH_MIN, width)));
  try {
    if (next === null) window.localStorage.removeItem(NOTES_WIDTH_STORAGE_KEY);
    else window.localStorage.setItem(NOTES_WIDTH_STORAGE_KEY, String(next));
    unsavedNotesWidth = undefined;
  } catch {
    if (isDesktop()) unsavedNotesWidth = next;
  }
  changes.dispatchEvent(new Event('change'));
}

export function subscribeNotesWidth(onChange: () => void) {
  return subscribeTo(NOTES_WIDTH_STORAGE_KEY, onChange);
}

/**
 * How large the drawn PDF is, as a factor of the width that fits its column (1), kept apart for
 * the Reader's PDF and the editor's preview, whose columns differ. Absent means fitted.
 */
export type PdfZoomSurface = 'reader' | 'editor';
const PDF_ZOOM_STORAGE_KEYS: Record<PdfZoomSurface, string> = {
  reader: 'papertok_reader_pdf_zoom',
  editor: 'papertok_editor_pdf_zoom',
};
export const PDF_ZOOM_MIN = 0.5;
export const PDF_ZOOM_MAX = 4;

export function readPdfZoom(surface: PdfZoomSurface) {
  try {
    const stored = window.localStorage.getItem(PDF_ZOOM_STORAGE_KEYS[surface]);
    const factor = stored === null ? NaN : Number(stored);
    return Number.isFinite(factor) && factor >= PDF_ZOOM_MIN && factor <= PDF_ZOOM_MAX ? factor : 1;
  } catch {
    return 1;
  }
}

export function savePdfZoom(surface: PdfZoomSurface, factor: number) {
  try {
    const key = PDF_ZOOM_STORAGE_KEYS[surface];
    if (factor === 1) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, String(Math.round(Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, factor)) * 1000) / 1000));
  } catch {
    // Unavailable storage: the zoom is not kept.
  }
}
