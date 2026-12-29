/**
 * The folder of the desktop app's data directory that holds the figure files of the converted
 * builds being read. Rust writes it and Electron serves it (scripts/electron-main.ts).
 */
export const READER_ASSETS_FOLDER = 'reader-assets';

/** Every served figure file starts with this, in development too, where the page has another origin. */
export const READER_ASSETS_URL = `tauri://localhost/${READER_ASSETS_FOLDER}/`;

const REFERENCE = /^papertok-asset:([0-9a-f]{64}\.(?:png|jpg|gif|webp|pdf))$/;
// A token for this run of the app, then the build.
const BASE = new RegExp(`^/${READER_ASSETS_FOLDER}/([0-9a-f]{32}/[0-9a-f]{64}/)$`);

/** The URL of the file a converted document names, or null unless both the name and the base are well formed. */
export function readerAssetUrl(src: string, base: string | undefined, kind: 'raster' | 'pdf'): string | null {
  const name = REFERENCE.exec(src)?.[1];
  const folder = BASE.exec(base ?? '')?.[1];
  if (!name || !folder || name.endsWith('.pdf') !== (kind === 'pdf')) return null;
  return READER_ASSETS_URL + folder + name;
}
