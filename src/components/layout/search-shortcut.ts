export const IS_MAC = typeof navigator !== 'undefined'
  && /mac|iphone|ipad/i.test((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '');

type SearchKey = Pick<KeyboardEvent, 'key'>
  & Partial<Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'defaultPrevented' | 'isComposing' | 'repeat'>>
  & { target?: { closest?: (selector: string) => unknown } | EventTarget | null } | null;

/** Only the desktop shortcut can search over a nonmodal reader. The web
 * palette must never strand an overlay history entry. */
export function shouldOpenSearchOnSlash(event: SearchKey, doc: Pick<Document, 'querySelector'> | null, desktopChord = false) {
  if (!event || event.defaultPrevented || event.isComposing || event.repeat) return false;
  const chord = String(event.key).toLowerCase() === 'k'
    && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
  const slash = event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey;
  if (!chord && !slash) return false;
  const target = event.target as { closest?: (selector: string) => unknown } | null | undefined;
  if (slash && target && typeof target.closest === 'function'
    && target.closest('input, textarea, select, [contenteditable="true"]')) return false;
  if (desktopChord && target?.closest?.('textarea, [contenteditable]:not([contenteditable="false"]), .ag-panel input, .le-pane input, .vn-pop input')) return false;
  if (doc?.querySelector('[aria-modal="true"]') || doc?.querySelector('[role="menu"][data-open]')) return false;
  const reader = doc?.querySelector('.pdf-overlay[data-open]');
  if (reader && (!desktopChord || !reader.hasAttribute('data-shell') || reader.querySelector('.pdf-stage[data-covered="source"]'))) return false;
  if (!desktopChord && doc?.querySelector('.similar-layer[data-open]')) return false;
  return true;
}

export function searchShortcutTarget(event: SearchKey, doc: Pick<Document, 'querySelector'>, shell: boolean, onSearchPage = false) {
  const desktopChord = shell && Boolean((event?.metaKey && !event.ctrlKey) || (!IS_MAC && event?.ctrlKey && !event.metaKey));
  if (!shouldOpenSearchOnSlash(event, doc, desktopChord)) return null;
  if (!onSearchPage || doc.querySelector('.pdf-overlay[data-open]') || doc.querySelector('.similar-layer[data-open]')) return 'palette';
  return desktopChord ? 'page' : 'field';
}
