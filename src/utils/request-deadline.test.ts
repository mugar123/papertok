import test from 'node:test';
import assert from 'node:assert/strict';
import { dribblingFetch, settleWithin } from '../test-support/deadline-harness.ts';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  requestDeadline,
  withEnforcedDeadline,
  withRequestDeadline,
} from './request-deadline.ts';

async function expectBodyTimeout(signal: AbortSignal) {
  assert.equal(signal.aborted, false);
  const response = await dribblingFetch()('https://example.org/', { signal });
  assert.equal(await settleWithin(1000, () => response.text()), 'TimeoutError');
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.name, 'TimeoutError');
}

test('a request without a caller signal times out even after the headers arrive', async () => {
  await expectBodyTimeout(requestDeadline({}, 20));
});

test('keeps the signal a caller brought instead of shortening its budget', () => {
  const controller = new AbortController();
  const options = withRequestDeadline({ signal: controller.signal, method: 'POST' }, 20);
  // The AI explanation is allowed seventy seconds; a default that overrode this
  // would cut it off at fifteen.
  assert.equal(options.signal, controller.signal);
  assert.equal(options.method, 'POST');
});

test('defaults to fifteen seconds, comfortably inside every caller budget', () => {
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 15_000);
});

test('the enforced deadline still fires when the caller brought a signal', async () => {
  // The regression `withRequestDeadline` would have introduced in the searches:
  // SearchPage passes an abort signal on every keystroke, and under the `??`
  // rule that signal would have removed the deadline entirely.
  const cancellation = new AbortController();
  const { signal } = withEnforcedDeadline({ signal: cancellation.signal }, 20);
  await expectBodyTimeout(signal);
  assert.equal(cancellation.signal.aborted, false, 'the caller signal is not aborted on our behalf');
});

test('a cancelling caller still reads as a cancellation, not as a timeout', () => {
  // `EntityExplorer` and `searchProjects` stay quiet when the user navigates away
  // and log when a request times out. Both need the reason to survive the merge.
  const cancellation = new AbortController();
  const { signal } = withEnforcedDeadline({ signal: cancellation.signal }, 60_000);
  cancellation.abort();
  assert.equal(signal.reason.name, 'AbortError');
});

test('the enforced deadline carries the rest of the options through', () => {
  const options = withEnforcedDeadline({ method: 'POST', headers: { accept: 'application/json' } }, 20);
  assert.equal(options.method, 'POST');
  assert.deepEqual(options.headers, { accept: 'application/json' });
  assert.equal(options.signal.aborted, false);
});
