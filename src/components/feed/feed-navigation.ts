import { feedHeight } from './feed-height.ts';

/**
 * `gesture` is the wheel that moves the feed itself (feed-wheel.ts). Its
 * frames end a scroll each, so nothing settles while it is busy: it calls
 * `settle` when its paper is in place. A key's travel takes the feed from it.
 */
export function bindFeedNavigation(
  feed: HTMLElement,
  interruptAdvance: () => void,
  gesture: { readonly busy: boolean; release(): void },
) {
  let destination: number | null = null;

  function settle() {
    if (gesture.busy) return;
    destination = null;
    const focused = feed.ownerDocument.activeElement;
    if (!feed.contains(focused)) return;
    const height = feedHeight(feed);
    if (!height) return;
    const index = Math.round(feed.scrollTop / height);
    const paper = feed.children[index];
    if (paper instanceof HTMLElement && paper.matches('.feed-snap-item[tabindex]')
      && !paper.contains(focused) && Math.abs(feed.scrollTop - index * height) <= 1) {
      paper.focus({ preventScroll: true });
    }
  }

  function interrupt() {
    destination = null;
    interruptAdvance();
  }

  function move(index: number, reduced: boolean) {
    gesture.release();
    destination = index;
    const top = index * feedHeight(feed);
    const alreadyThere = Math.abs(feed.scrollTop - top) <= 1;
    feed.scrollTo({ top, behavior: reduced || alreadyThere ? 'instant' : 'smooth' });
    // Reversing before the first frame can cancel a scroll without a scrollend.
    if (Math.abs(feed.scrollTop - top) <= 1) settle();
  }

  feed.addEventListener('scrollend', settle);
  const inputs = ['wheel', 'touchstart', 'pointerdown'];
  for (const input of inputs) feed.addEventListener(input, interrupt, { passive: true });

  return {
    move,
    settle,
    get destination() { return destination; },
    step(direction: number, repeat: boolean, count: number, reduced: boolean) {
      const height = feedHeight(feed);
      if (!height) return;
      const visible = Math.round(feed.scrollTop / height);
      if (repeat && destination !== null && destination !== visible) return;
      const next = (destination ?? visible) + direction;
      if (next < 0 || next >= count) return;
      interruptAdvance();
      move(next, reduced);
    },
    disconnect() {
      feed.removeEventListener('scrollend', settle);
      for (const input of inputs) feed.removeEventListener(input, interrupt);
    },
  };
}
