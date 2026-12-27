import { createContext } from 'react';
import { isDesktop } from '../../services/desktop.ts';
import type { FullText } from '../../utils/full-text.ts';

type ArticleSource = Pick<FullText, 'source' | 'sourceUrl' | 'mathMacros'>;
export const ArticleSourceContext = createContext<ArticleSource | undefined>(undefined);

export const anchor = (id: string, doc?: ArticleSource) => doc?.source === 'editor'
  ? `ftv-${doc.sourceUrl.replace(/^papertok-editor:\/\//, '')}:${id}` : `ft-${id}`;

function clearLanding(this: HTMLElement) {
  this.removeAttribute('data-landed');
}

// Removing and re-adding `data-landed` restarts the shine on a second landing.
export function landOn(element: HTMLElement, block: ScrollLogicalPosition, behavior?: ScrollBehavior | false) {
  if (behavior !== false) element.scrollIntoView({ block, ...(behavior ? { behavior } : {}) });
  element.focus({ preventScroll: true });
  element.removeAttribute('data-landed');
  void element.offsetWidth;
  // Keep the animation name stable when the motion preference changes.
  // Otherwise the browser restarts a shine even on headings far off screen.
  const desktop = isDesktop();
  const reduce = desktop && element.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  element.setAttribute('data-landed', reduce ? 'reduced' : '');
  if (desktop) element.addEventListener('blur', clearLanding, { once: true });
}
