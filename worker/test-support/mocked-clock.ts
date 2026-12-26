import assert from 'node:assert/strict';

/**
 * Lets `work` finish on the mocked clock. Real event-loop turns let work that
 * takes real time finish (the quota ledger hashes its key on a thread pool).
 * After each turn every pending mocked timer runs and the clock moves to the
 * furthest, so `work` must wait on one timer at a time. Ticking the clock
 * while turns pass counts a slow hash as waiting: a CI run measured 222 s for
 * a lane that waits 60 s.
 */
export async function settleOnMockedClock<T>(t: import('node:test').TestContext, work: Promise<T>) {
  let settled = false;
  work.then(() => { settled = true; }, () => { settled = true; });
  // `performance` is not mocked: work that never settles fails here, by name.
  const giveUp = performance.now() + 10_000;
  while (!settled) {
    assert.ok(performance.now() < giveUp, 'the work did not settle in 10 s of real time');
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.runAll();
  }
  return work;
}
