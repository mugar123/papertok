declare global {
  interface Window { __PAPERTOK_DOUBLE_CLICK_MS__?: number }
}

/** Respect the Mac's double-click interval before treating a press as a single click. */
export function doubleClickInterval() {
  return window.__PAPERTOK_DOUBLE_CLICK_MS__ ?? 500;
}
