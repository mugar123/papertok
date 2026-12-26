import type { ToastT } from 'sonner';
import { after, afterEach, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { toast } from 'sonner';
import { followName, toastFollowRefused, toggleFollowWithNotice } from './follow-refused-toast.ts';
import { actionStart, forgetAccountToasts, trackModalOverlay } from '../ui/toast.ts';

globalThis.requestAnimationFrame ??= (callback) => Number(setTimeout(() => callback(0), 0));
globalThis.cancelAnimationFrame ??= (handle) => clearTimeout(handle);
before(() => { mock.method(console, 'error', () => {}); });
after(() => { mock.restoreAll(); });
afterEach(() => { toast.dismiss(); });

const openOverlay = () => trackModalOverlay({ ownerDocument: { querySelector: () => null }, querySelector: () => null } as unknown as HTMLElement)!;
const shown = () => toast.getToasts().filter((entry): entry is ToastT => 'title' in entry);
const author = { type: 'author', id: 'A101', name: 'Ada Lovelace' } as const;
const controls = (toggleFollow: () => Promise<boolean>, following = false) => ({
  toggleFollow, isFollowing: () => following, isFollowPending: () => false,
});
const refuse = async () => { throw new Error('offline'); };

test('a successful retry clears only the matching follow error, even with identical names', async () => {
  await toggleFollowWithNotice(controls(refuse), { ...author, id: 'A102' });
  const unrelated = shown()[0].id;
  await toggleFollowWithNotice(controls(refuse), author);
  await toggleFollowWithNotice(controls(refuse), author);
  assert.equal(shown().length, 2, 'the second refusal replaces the same error');
  await toggleFollowWithNotice(controls(async () => true), { ...author, id: 'https://openalex.org/A101' });
  assert.deepEqual(shown().map(item => item.title), ['Could not follow Ada Lovelace. Try again.', 'Following Ada Lovelace']);
  assert.equal(shown()[0].id, unrelated);
});

test('an institution retry can match a known ROR identifier from an OpenAlex result', async () => {
  const college = { type: 'institution', displayName: 'Example College', id: '04mhzgx49' } as const;
  await toggleFollowWithNotice(controls(refuse), college);
  await toggleFollowWithNotice(controls(async () => true), { ...college, id: 'I102', externalIds: { ror: 'https://ror.org/04mhzgx49' } });
  assert.deepEqual(shown().map(item => item.title), ['Following Example College']);
});

test('a successful retry inside a new dialog cancels the earlier refusal waiting behind it', async () => {
  const first = toggleFollowWithNotice(controls(refuse), author);
  const close = openOverlay();
  await first;
  assert.equal(shown().length, 0);
  await toggleFollowWithNotice(controls(async () => true), author);
  assert.deepEqual(shown().map(item => item.title), ['Following Ada Lovelace']);
  close();
  assert.deepEqual(shown().map(item => item.title), ['Following Ada Lovelace']);
});

test('a pending press runs once and its late success cannot reach a new session with the same user', async () => {
  forgetAccountToasts('reader');
  let finish!: (value: boolean) => void;
  const write = mock.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const first = toggleFollowWithNotice(controls(write), author);
  await toggleFollowWithNotice(controls(write), author);
  assert.equal(write.mock.callCount(), 1);
  forgetAccountToasts(null);
  forgetAccountToasts('reader');
  await toggleFollowWithNotice(controls(refuse), author);
  finish(true);
  await first;
  assert.deepEqual(shown().map(item => item.title), ['Could not follow Ada Lovelace. Try again.']);
});

test('a success waits behind a new dialog, and sign-out dismisses it', async () => {
  forgetAccountToasts('reader');
  const press = toggleFollowWithNotice(controls(async () => false, true), author);
  const close = openOverlay();
  await press;
  assert.equal(shown().length, 0);
  close();
  assert.deepEqual(shown().map(item => item.title), ['Unfollowed Ada Lovelace']);
  forgetAccountToasts(null);
  assert.equal(shown().length, 0);
});

test('a later follow and unfollow retire an earlier Undo while keeping prior confirmations stacked', async () => {
  let firstUndo!: () => boolean;
  await toggleFollowWithNotice(controls(async () => false, true), author, {
    undo: claim => { firstUndo = claim; return 'Undo'; },
  });
  assert.equal(shown()[0].action, 'Undo');
  await toggleFollowWithNotice(controls(async () => true), author);
  await toggleFollowWithNotice(controls(async () => false, true), author);
  assert.equal(firstUndo(), false);
  assert.deepEqual(shown().map(item => [item.title, item.action]), [
    ['Unfollowed Ada Lovelace', undefined],
    ['Following Ada Lovelace', undefined],
    ['Unfollowed Ada Lovelace', undefined],
  ]);
});

test('repeated follow and unfollow confirmations stack up to three distinct notices per entity', async () => {
  const gangLi = { type: 'author', id: 'A202', name: 'Gang Li' } as const;
  await toggleFollowWithNotice(controls(async () => true), author);
  await toggleFollowWithNotice(controls(async () => true), gangLi);
  await toggleFollowWithNotice(controls(async () => false, true), gangLi);
  assert.deepEqual(shown().map(item => item.title), [
    'Following Ada Lovelace',
    'Following Gang Li',
    'Unfollowed Gang Li',
  ]);
  assert.equal(new Set(shown().map(item => item.id)).size, 3);

  await toggleFollowWithNotice(controls(async () => true), gangLi);
  await toggleFollowWithNotice(controls(async () => false, true), gangLi);
  assert.deepEqual(shown().map(item => item.title), [
    'Following Ada Lovelace',
    'Unfollowed Gang Li',
    'Following Gang Li',
    'Unfollowed Gang Li',
  ]);
  assert.equal(new Set(shown().map(item => item.id)).size, 4);
});

test('an earlier confirmation dismissed while a new toggle is in flight does not count against the 2-prior cap', async () => {
  await toggleFollowWithNotice(controls(async () => true), author);
  await toggleFollowWithNotice(controls(async () => false, true), author);
  await toggleFollowWithNotice(controls(async () => true), author);
  const thirdId = shown()[2].id;
  let finish!: (value: boolean) => void;
  const fourth = toggleFollowWithNotice(controls(() => new Promise<boolean>(resolve => { finish = resolve; }), true), author);
  toast.dismiss(thirdId);
  finish(false);
  await fourth;
  assert.deepEqual(shown().map(item => item.title), [
    'Following Ada Lovelace',
    'Unfollowed Ada Lovelace',
    'Unfollowed Ada Lovelace',
  ]);
});

test('a follow error after a confirmation keeps the earlier confirmation stacked and clears only the error on retry', async () => {
  await toggleFollowWithNotice(controls(async () => true), author);
  await toggleFollowWithNotice(controls(refuse, true), author);
  await toggleFollowWithNotice(controls(refuse, true), author);
  assert.deepEqual(shown().map(item => item.title), [
    'Following Ada Lovelace',
    'Could not unfollow Ada Lovelace. Try again.',
  ]);
  await toggleFollowWithNotice(controls(async () => false, true), author);
  assert.deepEqual(shown().map(item => item.title), [
    'Following Ada Lovelace',
    'Unfollowed Ada Lovelace',
  ]);
});

test('an unchanged follow state from an unavailable account cannot produce a success', async () => {
  await toggleFollowWithNotice(controls(async () => false), author);
  assert.equal(shown().length, 0);
});

test('a refused follow or unfollow identifies the failed action and stays until dismissed', () => {
  const startedAt = actionStart();
  toastFollowRefused(new Error('PERMISSION_DENIED'), { name: 'Econometrica', following: false, startedAt });
  toastFollowRefused(new Error('unavailable'), { name: 'Ada Lovelace', following: true, startedAt });
  assert.deepEqual(shown().map(item => [item.title, item.type, item.duration, item.closeButton]), [
    ['Could not follow Econometrica. Try again.', 'error', Infinity, true],
    ['Could not unfollow Ada Lovelace. Try again.', 'error', Infinity, true],
  ]);
});

test('a refusal names the row using the same display name as the saved follow', () => {
  assert.deepEqual([
    followName({ type: 'author', id: 'https://openalex.org/A1', name: 'Ada Lovelace' }),
    followName({ type: 'institution', id: 'https://openalex.org/I1', name: 'University of Salamanca' }),
    followName({ type: 'concept', id: 'https://openalex.org/C1', name: 'Cosmology' }),
    followName({ type: 'author', id: 'https://openalex.org/A2', displayName: 'Grace Hopper' }),
    followName({ type: 'topic', id: 'T1', display_name: 'Econometrics' }),
    followName({ type: 'topic', canonicalId: 'physics', displayName: 'Física' }),
  ], ['Ada Lovelace', 'University of Salamanca', 'Cosmology', 'Grace Hopper', 'Econometrics', 'Physics']);
});

for (const palette of ['still open', 'closed']) {
  test(`a Follow refused with the search palette ${palette} appears once in Notifications`, () => {
    const close = openOverlay();
    const startedAt = actionStart();
    if (palette === 'closed') close();
    toastFollowRefused(new Error('unavailable'), { name: 'Ada Lovelace', following: false, startedAt });
    assert.deepEqual(shown().map(item => item.title), ['Could not follow Ada Lovelace. Try again.']);
    if (palette === 'still open') close();
    assert.equal(shown().length, 1);
  });
}

test('a refusal waits for the drawer that replaced the palette, even at the same depth', () => {
  const closePalette = openOverlay();
  const startedAt = actionStart();
  closePalette();
  const closeDrawer = openOverlay();
  toastFollowRefused(new Error('unavailable'), { name: 'Ada Lovelace', following: false, startedAt });
  assert.equal(shown().length, 0);
  closeDrawer();
  assert.deepEqual(shown().map(item => item.title), ['Could not follow Ada Lovelace. Try again.']);
});

test('changing accounts removes visible Follow errors and ignores late replies from the previous session', () => {
  forgetAccountToasts('reader-a');
  const closePalette = openOverlay();
  const startedAt = actionStart();
  const error = new Error('unavailable');
  toastFollowRefused(error, { name: 'Ada Lovelace', following: true, startedAt });
  assert.equal(shown().length, 1);
  forgetAccountToasts('reader-b');
  assert.equal(shown().length, 0);
  toastFollowRefused(error, { name: 'Ada Lovelace', following: false, startedAt });
  closePalette();
  forgetAccountToasts(null);
  forgetAccountToasts('reader-a');
  toastFollowRefused(error, { name: 'Econometrica', following: false, startedAt });
  assert.equal(shown().length, 0);
});
