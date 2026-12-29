import type { WebContents } from 'electron';
import { READER_ASSETS_URL } from '../../src/utils/reader-assets.ts';

// Keep the existing desktop origin. The Worker already checks it on every request.
export const origin = 'tauri://localhost';
export const developmentOrigin = 'http://127.0.0.1:5173';

export function localPage(value: string, development: boolean) {
  const url = URL.parse(value);
  if (!url || url.username || url.password) return false;
  return development ? url.protocol === 'http:' && url.origin === developmentOrigin
    : url.protocol === 'tauri:' && url.host === 'localhost';
}

/** A permitted navigation or reload can supersede the first load before it settles. */
export function replacedNavigation(error: unknown, page: Pick<WebContents, 'isLoadingMainFrame' | 'getURL'>, allowed: (url: string) => boolean) {
  return error instanceof Error && 'code' in error && error.code === 'ERR_ABORTED'
    && (page.isLoadingMainFrame() || allowed(page.getURL()));
}

export function browserLink(value: string): string | null {
  const url = URL.parse(value);
  if (!url || url.username || url.password) return null;
  // A figure file of a converted build exists only on this computer.
  if (url.href.startsWith(READER_ASSETS_URL)) return null;
  if (localPage(value, false)) {
    const publicUrl = new URL('https://papertok.app');
    publicUrl.pathname = url.pathname;
    publicUrl.search = url.search;
    publicUrl.hash = url.hash;
    return publicUrl.href;
  }
  return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? url.href : null;
}

export function loginPage(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  return url.hostname === 'overleaf.com' || url.hostname.endsWith('.overleaf.com')
    || url.hostname === 'accounts.google.com' || url.hostname === 'accounts.google.es';
}
