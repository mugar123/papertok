import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settled } from 'node:timers/promises';
import type { DesktopUpdaterState } from '../../types/desktop.d.ts';
import { previewUpdatePrompt } from './preview-update-prompt.ts';

type Dependencies = Parameters<typeof previewUpdatePrompt>[0];
type Toast = Parameters<Dependencies['show']>[0];

const NOT_STARTED = 'PaperTok could not start the update. Try again.';

/** A new object on every call, as the app sends them. */
const preview = (status: DesktopUpdaterState['status'], fields: Partial<DesktopUpdaterState> = {}): DesktopUpdaterState => ({
  channel: 'preview', currentVersion: '0.4.0', status, ...fields,
});
const found = (status: DesktopUpdaterState['status'], fields: Partial<DesktopUpdaterState> = {}) => (
  preview(status, { availableVersion: '0.4.1', ...fields })
);

function setup(answer: () => Promise<void> = () => Promise.resolve()) {
  const steps: string[] = [];
  const toasts: Toast[] = [];
  let dismissals = 0;
  const { receive, reshow } = previewUpdatePrompt({
    update: step => { steps.push(step); return answer(); },
    show: toast => { toasts.push(toast); },
    dismiss: () => { dismissals += 1; },
  });
  return {
    receive,
    reshow,
    steps,
    toasts,
    dismissals: () => dismissals,
    press: () => {
      const toast = toasts.at(-1);
      assert.ok(toast, 'a toast is up');
      toast.action.run();
    },
  };
}

const silenceWarnings = (t: { mock: typeof import('node:test').mock }) => t.mock.method(console, 'warn', () => undefined);

test('each version found is downloaded once without a toast, also after its download fails', () => {
  const { receive, steps, toasts } = setup();
  receive(true, null);
  receive(true, preview('checking'));
  receive(true, found('available'));
  receive(true, found('available'));
  receive(true, found('downloading', { progressPercent: 0 }));
  receive(true, found('downloading', { progressPercent: 40 }));
  assert.deepEqual(steps, ['download']);
  assert.equal(toasts.length, 0);

  receive(true, found('error', { error: 'No space left.' }));
  receive(true, preview('checking'));
  receive(true, found('available'));
  assert.deepEqual(steps, ['download']);

  receive(true, preview('available', { availableVersion: '0.4.2' }));
  receive(true, preview('available', { availableVersion: '0.4.2' }));
  assert.deepEqual(steps, ['download', 'download']);
});

// The prompt is given no role, so beta testers and developers get this same toast.
test('every enabled account gets one lasting toast that restarts into the downloaded update', () => {
  const { receive, steps, toasts, press } = setup();
  receive(true, found('downloaded'));
  receive(true, found('downloaded'));
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].tone, 'ready');
  assert.equal(toasts[0].message, 'PaperTok Preview 0.4.1 is ready to install');
  assert.equal(toasts[0].duration, Infinity);
  assert.equal(toasts[0].action.label, 'Restart to update');
  press();
  assert.deepEqual(steps, ['install']);
});

test('a failed download stays on screen with Retry, and so does the failed check that follows it', () => {
  const { receive, steps, toasts, press } = setup();
  receive(true, found('available'));
  receive(true, found('downloading'));
  receive(true, found('error', { error: 'No space left.' }));
  receive(true, found('error', { error: 'No space left.' }));
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].tone, 'failed');
  assert.equal(toasts[0].message, 'No space left.');
  assert.equal(toasts[0].duration, Infinity);
  assert.equal(toasts[0].action.label, 'Retry');

  press();
  assert.deepEqual(steps, ['download', 'download']);
  receive(true, preview('checking'));
  receive(true, preview('error', { error: 'You are offline.' }));
  assert.deepEqual(toasts.map(toast => toast.message), ['No space left.', 'You are offline.']);

  press();
  receive(true, preview('checking'));
  receive(true, preview('error', { error: 'You are offline.' }));
  assert.equal(toasts.length, 3, 'the same failure is shown again after a retry');
});

test('a failed startup check stays silent', () => {
  const { receive, steps, toasts } = setup();
  receive(true, preview('checking'));
  receive(true, preview('error', { error: 'You are offline.' }));
  assert.deepEqual(steps, []);
  assert.equal(toasts.length, 0);
});

test('a failed install offers to download the update again', () => {
  const { receive, steps, toasts, press } = setup();
  receive(true, found('downloaded'));
  press();
  receive(true, found('installing'));
  receive(true, found('error', { error: 'PaperTok could not install the update.' }));
  assert.equal(toasts.length, 2);
  assert.equal(toasts[1].tone, 'failed');
  assert.equal(toasts[1].message, 'PaperTok could not install the update.');
  assert.equal(toasts[1].action.label, 'Retry');
  press();
  assert.deepEqual(steps, ['install', 'download']);
});

test('a download that never started says so, although its state arrives again before the rejection', async t => {
  silenceWarnings(t);
  const { receive, steps, toasts, press } = setup(() => Promise.reject(new Error('no token')));
  receive(true, found('available'));
  receive(true, found('available'));
  await settled();
  receive(true, found('available'));
  assert.deepEqual(steps, ['download'], 'no second automatic download');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].tone, 'failed');
  assert.equal(toasts[0].message, NOT_STARTED);
  assert.equal(toasts[0].duration, Infinity);

  press();
  await settled();
  assert.deepEqual(steps, ['download', 'download']);
  assert.deepEqual(toasts.map(toast => toast.message), [NOT_STARTED, NOT_STARTED]);
});

test('an install that never started is retried as an install', async t => {
  silenceWarnings(t);
  const { receive, steps, toasts, press } = setup(() => Promise.reject(new Error('no answer')));
  receive(true, found('downloaded'));
  press();
  await settled();
  assert.equal(toasts.at(-1)?.message, NOT_STARTED);
  press();
  assert.deepEqual(steps, ['install', 'install']);
});

test('the ready toast leaves once when the update installs from elsewhere', () => {
  const { receive, dismissals } = setup();
  receive(true, found('downloaded'));
  receive(true, found('installing'));
  receive(true, found('installing'));
  assert.equal(dismissals(), 1);
});

test('losing access puts the toast away, and the next account is told and downloads for itself', () => {
  const ready = setup();
  ready.receive(true, found('downloaded'));
  ready.receive(false, found('downloaded'));
  assert.equal(ready.dismissals(), 1);
  ready.receive(true, found('downloaded'));
  assert.deepEqual(ready.toasts.map(toast => toast.message), [
    'PaperTok Preview 0.4.1 is ready to install', 'PaperTok Preview 0.4.1 is ready to install',
  ]);

  const waiting = setup();
  waiting.receive(true, found('available'));
  waiting.receive(false, found('available'));
  waiting.receive(true, found('available'));
  assert.deepEqual(waiting.steps, ['download', 'download']);
});

test('a rejection from the account before is never shown, signed out or under the next account', async t => {
  silenceWarnings(t);
  for (const nextAccount of [false, true]) {
    const failures: ((error: Error) => void)[] = [];
    const { receive, steps, toasts } = setup(() => new Promise((_resolve, reject) => { failures.push(reject); }));
    receive(true, found('available'));
    receive(false, found('available'));
    if (nextAccount) receive(true, found('available'));
    failures[0](new Error('no token'));
    await settled();
    assert.deepEqual(steps, nextAccount ? ['download', 'download'] : ['download']);
    assert.equal(toasts.length, 0);
  }
});

test('a public update is neither downloaded nor announced here', () => {
  const { receive, steps, toasts } = setup();
  receive(true, found('available', { channel: 'stable' }));
  receive(true, found('downloaded', { channel: 'stable' }));
  receive(true, found('error', { channel: 'stable', error: 'No space left.' }));
  assert.deepEqual(steps, []);
  assert.equal(toasts.length, 0);
});

test('a toast that a dialog put away comes back while its update still waits, and not once it is gone', () => {
  const { receive, reshow, toasts } = setup();
  receive(true, found('downloaded'));
  reshow();
  assert.deepEqual(toasts.map(toast => toast.message), [
    'PaperTok Preview 0.4.1 is ready to install', 'PaperTok Preview 0.4.1 is ready to install',
  ]);
  receive(true, found('installing'));
  reshow();
  assert.equal(toasts.length, 2);
});

test('the next account is not told about a failure of the one before', () => {
  const { receive, steps, toasts } = setup();
  receive(true, found('available'));
  receive(true, found('error', { error: 'No space left.' }));
  receive(false, found('error', { error: 'No space left.' }));
  receive(true, found('error', { error: 'No space left.' }));
  assert.equal(toasts.length, 1);
  receive(true, preview('checking'));
  receive(true, found('available'));
  receive(true, found('error', { error: 'No space left.' }));
  assert.deepEqual(steps, ['download', 'download']);
  assert.equal(toasts.length, 2, 'its own failure is shown');
});

test('a download that fails after sign-out is not shown to the next account', () => {
  const { receive, toasts } = setup();
  receive(true, found('available'));
  receive(true, found('downloading'));
  receive(false, found('downloading'));
  receive(false, found('error', { error: 'No space left.' }));
  receive(true, found('error', { error: 'No space left.' }));
  assert.equal(toasts.length, 0);
});
