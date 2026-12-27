import type { CustomFeed } from '../../src/utils/custom-feeds.ts';

/** The test delivers listener and transaction answers after an account changes. */
export const subscriptions: Array<{ uid: string; answer: (feeds: CustomFeed[]) => void; closed: boolean }> = [];
export const writes: Array<(feeds: CustomFeed[]) => void> = [];

export function subscribeCustomFeeds(uid: string, answer: (feeds: CustomFeed[]) => void) {
  const subscription = { uid, answer, closed: false };
  subscriptions.push(subscription);
  return () => { subscription.closed = true; };
}
export function changeCustomFeeds(): Promise<CustomFeed[]> {
  return new Promise(resolve => { writes.push(resolve); });
}
export function newFeedId() { return 'newfeed00001'; }
export { createAnswerTracker } from '../../src/services/custom-feeds-store.ts';
