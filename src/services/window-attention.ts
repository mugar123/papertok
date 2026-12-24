import { invoke, isDesktop } from './desktop.ts';

/**
 * Bounces the Mac app's Dock icon once, while its window is not in front. In a browser, or with the
 * window focused, it does nothing. A refusal, such as a missing window permission, changes nothing.
 */
export function requestWindowAttention() {
  if (!isDesktop() || document.hasFocus()) return;
  invoke('request_attention').catch(() => undefined);
}
