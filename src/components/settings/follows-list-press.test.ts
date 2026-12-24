import { after, afterEach, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { toast } from 'sonner';
import { toastFollowRefused } from '../following/follow-refused-toast.ts';
import { actionStart, forgetAccountToasts, trackModalOverlay } from '../ui/toast.ts';
import { unfollowOnLeave } from './follows-list-press.ts';

// Opening an overlay dismisses toasts, which Sonner announces on the next frame; Node has no frames.
globalThis.requestAnimationFrame ??= (callback) => Number(setTimeout(() => callback(0), 0));
globalThis.cancelAnimationFrame ??= (handle) => clearTimeout(handle);

/**
 * An overlay's portal ref, as Base UI calls it on opening; the cleanup is
 * called once its leave has played, and `startLeaving` marks its popup
 * closed as the leave starts. Node has no DOM: the portal's page draws no
 * toast list.
 */
function openOverlay() {
  let closed = false;
  const popup = { hasAttribute: (name: string) => name === 'data-closed' && closed };
  const portal = {
    ownerDocument: { querySelector: () => null },
    querySelector: (selector: string) => (selector === '[data-slot$="-content"]' ? popup : null),
  };
  const close = trackModalOverlay(portal as unknown as HTMLElement)!;
  return Object.assign(close, { startLeaving: () => { closed = true; } });
}

before(() => { mock.method(console, 'error', () => {}); });
after(() => { mock.restoreAll(); });
afterEach(() => { toast.dismiss(); });
const notifications = () => toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []);

test('a cancelled question or an account change during its exit prevents the unfollow', () => {
  forgetAccountToasts('reader-a');
  const confirmedAt = actionStart({ leaving: 1 });
  assert.equal(unfollowOnLeave({ confirmedAt: null, unfollowing: 'Nature' }), null);
  forgetAccountToasts('reader-b');
  assert.equal(unfollowOnLeave({ confirmedAt, unfollowing: 'Nature' }), null);
});

for (const list of ['page', 'open sheet', 'closed sheet']) {
  for (const opened of ['during the confirmation exit', 'after the confirmation closed', null]) {
    const timing = opened ? `waits for a palette opened ${opened}` : 'appears immediately without a new overlay';
    test(`an Unfollow error from the ${list} ${timing}`, () => {
      const closeSheet = list === 'page' ? null : openOverlay();
      const closeQuestion = openOverlay();
      const confirmedAt = actionStart({ leaving: 1 });
      closeQuestion.startLeaving();
      let closePalette = opened === 'during the confirmation exit' ? openOverlay() : null;
      closeQuestion();
      if (list === 'closed sheet') closeSheet!();
      if (opened === 'after the confirmation closed') closePalette = openOverlay();
      const unfollow = unfollowOnLeave({ confirmedAt, unfollowing: 'Nature' });
      assert.ok(unfollow);
      toastFollowRefused(new Error('offline'), { name: unfollow.entity, following: true, startedAt: unfollow.startedAt });
      if (closePalette) {
        assert.deepEqual(notifications(), []);
        closePalette();
      }
      assert.deepEqual(notifications(), ['Could not unfollow Nature. Try again.']);
      if (list === 'open sheet') closeSheet!();
    });
  }
}

for (const list of ['page', 'open sheet', 'leaving sheet']) {
  test(`an Undo error from the ${list} waits for a new palette to close`, () => {
    const closeSheet = list === 'page' ? null : openOverlay();
    if (list === 'leaving sheet') closeSheet!.startLeaving();
    const startedAt = actionStart();
    const closePalette = openOverlay();
    if (list === 'leaving sheet') closeSheet!();
    toastFollowRefused(new Error('offline'), { name: 'Cell', following: false, startedAt });
    assert.deepEqual(notifications(), []);
    closePalette();
    assert.deepEqual(notifications(), ['Could not follow Cell. Try again.']);
    if (list === 'open sheet') closeSheet!();
  });
}

test('changing accounts cancels an Undo error held behind a new palette', () => {
  forgetAccountToasts('reader-c');
  const startedAt = actionStart();
  const closePalette = openOverlay();
  toastFollowRefused(new Error('offline'), { name: 'Cell', following: false, startedAt });
  forgetAccountToasts('reader-d');
  closePalette();
  assert.deepEqual(notifications(), []);
});
