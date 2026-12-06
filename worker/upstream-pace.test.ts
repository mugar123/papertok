import type { TestNamespace } from './test-types.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { QuotaReading } from './request-quota-ledger.ts';

interface SeenReservations { periodKeys: string[]; calls: number; reservations?: Array<{ subjectKey: string; subjectLimit: number }> }
import { awaitUpstreamSlot, DEFAULT_MAX_WAIT_MS, PACE_RETRY_AFTER_SECONDS, paceRetryAfterSeconds } from './upstream-pace.ts';
import { inMemoryQuotaLedger } from './test-support/quota-ledger.ts';

// A ledger that answers each `reserve` from a script, and remembers what it was
// asked: the period key as-is, and the hashed subjectKey plus subjectLimit read
// from each reservation body. Hashing hides which second a call was for, but
// not whether two calls asked for the same one -- distinctness is what a
// per-second subject actually depends on, so that survives the hash and is
// what the fake records.
function scriptedLedger(answers: QuotaReading[], seen: SeenReservations) {
  let call = 0;
  return {
    idFromName: (name: string): unknown => { seen.periodKeys.push(String(name)); return `quota-${name}`; },
    get: ((): Pick<DurableObjectStub, 'fetch'> => ({
      fetch: async (_url, options) => {
        const body = JSON.parse(options!.body as string);
        seen.reservations ??= [];
        seen.reservations.push({ subjectKey: body.subjectKey, subjectLimit: body.subjectLimit });
        const answer = answers[Math.min(call, answers.length - 1)];
        call += 1;
        seen.calls = call;
        return new Response(JSON.stringify(answer));
      },
    })) as TestNamespace['get'],
  } as Env['REQUEST_QUOTA_LEDGER'];
}

// The clock is pinned at the start of second 10, so the first slot asked for is
// second 10 itself, the next is 11, and the wait for 11 is exactly a second.
const AT_SECOND_TEN = () => 10_000;

test('sends at once when the current second is free', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const slept: number[] = [];
  const slot = await awaitUpstreamSlot(scriptedLedger([{ accepted: true }], seen), {
    namespace: 's2', now: AT_SECOND_TEN, sleep: async ms => { slept.push(ms); },
  });

  assert.deepEqual(slot, { accepted: true, slot: 10, waitedMs: 0 });
  assert.deepEqual(slept, []);
  assert.deepEqual(seen.periodKeys, ['s2:pace']);
});

test('takes the next second and waits for it when the current one is taken', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const slept: number[] = [];
  const slot = await awaitUpstreamSlot(
    scriptedLedger([{ accepted: false, scope: 'user' }, { accepted: true }], seen),
    { namespace: 's2', now: AT_SECOND_TEN, sleep: async ms => { slept.push(ms); } },
  );

  assert.deepEqual(slot, { accepted: true, slot: 11, waitedMs: 1000 });
  assert.deepEqual(slept, [1000]);
  assert.equal(seen.calls, 2);
  // The hash itself proves nothing, but the two calls must not collide on one
  // subject -- a constant subject would let the first request ever asked lock
  // out every later one until the ledger's own retention alarm clears it days
  // later. And the limit has to be one: a subject that admits sixty is the
  // defect this module exists to remove, reinstated one call away.
  const [first, second] = seen.reservations!;
  assert.notEqual(first.subjectKey, second.subjectKey, 'each second must reserve a different subject');
  assert.equal(first.subjectLimit, 1);
  assert.equal(second.subjectLimit, 1);
});

test('gives up within the wait budget instead of queueing forever', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const slept: number[] = [];
  const slot = await awaitUpstreamSlot(
    scriptedLedger([{ accepted: false, scope: 'user' }], seen),
    { namespace: 's2', maxWaitMs: 2_500, now: AT_SECOND_TEN, sleep: async ms => { slept.push(ms); } },
  );

  assert.deepEqual(slot, { accepted: false });
  // Seconds 10, 11 and 12 are within 2.5 s of the start; 13 is not.
  assert.equal(seen.calls, 3);
  assert.deepEqual(slept, [], 'a refusal must not cost the caller any waiting');
});

test('a caller limited to some slots passes over the others without reserving them', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const slept: number[] = [];
  const slot = await awaitUpstreamSlot(scriptedLedger([{ accepted: true }], seen), {
    namespace: 'arxiv', accepts: candidate => candidate % 2 === 0, now: () => 11_000, sleep: async ms => { slept.push(ms); },
  });

  assert.deepEqual(slot, { accepted: true, slot: 12, waitedMs: 1000 });
  assert.equal(seen.calls, 1, 'second 11 is left for a caller that may take it');
  assert.deepEqual(slept, [1000]);
});

test('a limited caller with no slot of its own inside the wait budget is refused without asking the ledger', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const slot = await awaitUpstreamSlot(scriptedLedger([{ accepted: true }], seen), {
    namespace: 'arxiv', maxWaitMs: 500, accepts: candidate => candidate % 2 === 0, now: () => 11_000, sleep: async () => {},
  });

  assert.deepEqual(slot, { accepted: false });
  assert.equal(seen.calls, 0);
});

test('relays a ledger that is not there instead of treating it as a full second', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const slot = await awaitUpstreamSlot(
    scriptedLedger([{ accepted: false, code: 'QUOTA_LEDGER_UNAVAILABLE' }], seen),
    { namespace: 's2', now: AT_SECOND_TEN, sleep: async () => {} },
  );

  assert.deepEqual(slot, { accepted: false, code: 'QUOTA_LEDGER_UNAVAILABLE' });
  assert.equal(seen.calls, 1);
});

// Every test above pins `now` to the constant `AT_SECOND_TEN`, so none of them
// would notice a regression in the wait arithmetic itself -- the only part of
// this module that reads the clock more than once per call. This ledger
// instead advances a shared clock by a scripted amount on each round trip, the
// way a real Durable Object fetch costs real time, so the test below can
// reproduce what a slow round trip actually does to that arithmetic.
function advancingLedger(answers: QuotaReading[], roundTripsMs: number[], clock: { value: number }, seen: SeenReservations) {
  let call = 0;
  return {
    idFromName: (name: string): unknown => { seen.periodKeys.push(String(name)); return `quota-${name}`; },
    get: ((): Pick<DurableObjectStub, 'fetch'> => ({
      fetch: async (_url, options) => {
        clock.value += roundTripsMs[Math.min(call, roundTripsMs.length - 1)];
        const body = JSON.parse(options!.body as string);
        seen.reservations ??= [];
        seen.reservations.push({ subjectKey: body.subjectKey, subjectLimit: body.subjectLimit });
        const answer = answers[Math.min(call, answers.length - 1)];
        call += 1;
        seen.calls = call;
        return new Response(JSON.stringify(answer));
      },
    })) as TestNamespace['get'],
  } as Env['REQUEST_QUOTA_LEDGER'];
}

test('a reservation confirmed after its second has closed is not spent -- the caller retries for the second that is actually current', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const clock = { value: 10_000 }; // same baseline as AT_SECOND_TEN, but this one moves
  // Second 10 is refused fast (200 ms round trip). Second 11 is accepted, but
  // that round trip alone takes 2 s, landing the clock at 12 200 -- already
  // inside second 12, not second 11. Probed against the pre-fix module with
  // exactly this shape: the old arithmetic returned `{ second: 11, waitedMs: 0
  // }` right there, and the caller would have sent inside a second it never
  // held. A third, fast (100 ms) round trip for second 12 then confirms it
  // while the clock is still inside second 12 -- the correct, non-stale slot.
  const roundTripsMs = [200, 2000, 100];
  const answers = [{ accepted: false, scope: 'user' }, { accepted: true }, { accepted: true }];
  const slept: number[] = [];

  const slot = await awaitUpstreamSlot(advancingLedger(answers, roundTripsMs, clock, seen), {
    namespace: 's2', now: () => clock.value, sleep: async ms => { slept.push(ms); },
  });

  assert.deepEqual(slot, { accepted: true, slot: 12, waitedMs: 0 });
  assert.equal(seen.calls, 3, 'the stale accept of second 11 must cost a retry, not be spent as a send');
  assert.deepEqual(slept, [], 'the clock had already passed both seconds it tried by the time each was confirmed');
});

// The header a refused caller receives has to cover the whole window the beat
// just searched: telling it to come back sooner than that is telling it to
// come back before the search that just failed would even have finished.
test('tells a refused caller to come back no sooner than the wait budget it just exhausted', () => {
  assert.match(PACE_RETRY_AFTER_SECONDS, /^\d+$/, 'retry-after is whole seconds');
  assert.ok(Number(PACE_RETRY_AFTER_SECONDS) * 1000 >= DEFAULT_MAX_WAIT_MS,
    `${PACE_RETRY_AFTER_SECONDS}s does not cover a ${DEFAULT_MAX_WAIT_MS}ms window`);
  // Not just a floor: a constant that rounds the window up by whole minutes
  // would still clear the assertion above and leave a refused caller waiting
  // far longer than the beat itself ever does.
  assert.ok(Number(PACE_RETRY_AFTER_SECONDS) * 1000 < DEFAULT_MAX_WAIT_MS + 1000,
    `${PACE_RETRY_AFTER_SECONDS}s overshoots the ${DEFAULT_MAX_WAIT_MS}ms window by more than a second`);
});

// arXiv asks for one request every three seconds. The beat is the same beat,
// with a longer period: the clock at 10 000 ms is inside period 3 (9 000 to
// 11 999), the next period starts at 12 000.
test('a three-second beat reserves one slot per three seconds and waits for the next one', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const slept: number[] = [];
  const slot = await awaitUpstreamSlot(
    scriptedLedger([{ accepted: false, scope: 'user' }, { accepted: true }], seen),
    { namespace: 'arxiv', periodMs: 3_000, maxWaitMs: 4_000, now: AT_SECOND_TEN, sleep: async ms => { slept.push(ms); } },
  );

  assert.deepEqual(slot, { accepted: true, slot: 4, waitedMs: 2_000 });
  assert.deepEqual(slept, [2_000]);
  assert.deepEqual(seen.periodKeys, ['arxiv:pace', 'arxiv:pace']);
  const [first, second] = seen.reservations!;
  assert.notEqual(first.subjectKey, second.subjectKey, 'each period must reserve a different subject');
  assert.equal(first.subjectLimit, 1);
});

test('a three-second beat gives up inside its own wait budget', async () => {
  const seen: SeenReservations = { periodKeys: [], calls: 0 };
  const slept: number[] = [];
  const slot = await awaitUpstreamSlot(
    scriptedLedger([{ accepted: false, scope: 'user' }], seen),
    { namespace: 'arxiv', periodMs: 3_000, maxWaitMs: 4_000, now: AT_SECOND_TEN, sleep: async ms => { slept.push(ms); } },
  );

  assert.deepEqual(slot, { accepted: false });
  // Period 3 starts at 9 000 (already begun), period 4 at 12 000 (2 s away):
  // both inside 4 s of 10 000. Period 5 starts at 15 000, 5 s away: outside.
  assert.equal(seen.calls, 2);
  assert.deepEqual(slept, []);
});

// A round trip longer than the window's allowance leaves the caller past its
// window when its send time comes, so it drops the seat; the log says how long
// the ledger took, so a slow ledger is told apart from ordinary refusals.
test('a seat dropped past its window logs the ledger round trip', async t => {
  const warned = t.mock.method(console, 'warn', () => {});
  let clock = 10_000;
  const answers: QuotaReading[] = [
    { accepted: true, sendAt: 12_000, sendBy: 12_250, present: 10_000 },
    { accepted: false, scope: 'user' },
  ];
  let call = 0;
  const ledger = {
    idFromName: (name: string): unknown => name,
    get: ((): Pick<DurableObjectStub, 'fetch'> => ({
      fetch: async () => {
        clock += 300;
        return new Response(JSON.stringify(answers[Math.min(call++, answers.length - 1)]));
      },
    })) as TestNamespace['get'],
  } as Env['REQUEST_QUOTA_LEDGER'];

  const slot = await awaitUpstreamSlot(ledger, {
    namespace: 'arxiv', periodMs: 3_000, maxWaitMs: 4_000, spacingMs: 3_000,
    now: () => clock, sleep: async ms => { clock += ms; },
  });

  assert.deepEqual(slot, { accepted: false });
  assert.deepEqual(warned.mock.calls.map(c => c.arguments), [
    ['Paced seat dropped past its window', { namespace: 'arxiv', roundTripMs: 300, lateMs: 50 }],
  ]);
});

test('the retry-after of a beat covers the wait budget it was given', () => {
  assert.equal(paceRetryAfterSeconds(4_000), '4');
  assert.equal(paceRetryAfterSeconds(2_500), '3');
  assert.equal(paceRetryAfterSeconds(DEFAULT_MAX_WAIT_MS), PACE_RETRY_AFTER_SECONDS);
});

function delayedQuotaLedger(clock: { value: number }, roundTripMs: number) {
  const actual = inMemoryQuotaLedger();
  const binding = actual.binding;
  assert.ok(binding);
  const delayed: TestNamespace = {
    idFromName: name => binding.idFromName(name),
    get: name => {
      const stub = binding.get(name as DurableObjectId);
      return { fetch: async (...args: Parameters<typeof stub.fetch>) => {
        clock.value += roundTripMs / 2;
        const response = await stub.fetch(...args);
        clock.value += roundTripMs / 2;
        return response;
      } };
    },
  };
  return { binding: delayed as Env['REQUEST_QUOTA_LEDGER'], calls: actual.calls };
}

test('a valid send window survives a ledger round trip across the clock-second boundary', async t => {
  const clock = { value: 10_999 };
  t.mock.method(Date, 'now', () => clock.value);
  const ledger = delayedQuotaLedger(clock, 200);
  const options = { namespace: 's2', spacingMs: 1000, now: () => clock.value, sleep: async (ms: number) => { clock.value += ms; } };

  const first = await awaitUpstreamSlot(ledger.binding, options);
  assert.deepEqual(first, { accepted: true, slot: 10, waitedMs: 0 });
  assert.equal(clock.value, 11_199, 'the first caller sends when its valid reservation arrives');
  assert.equal(ledger.calls.length, 1, 'a crossed clock boundary does not spend another reservation');

  const firstSent = clock.value;
  clock.value += 1;
  const second = await awaitUpstreamSlot(ledger.binding, options);
  assert.equal(second.accepted, true);
  assert.ok(clock.value - firstSent >= 1000, 'the next caller keeps the required separation');
  assert.equal(ledger.calls.length, 2, 'each caller uses one reservation');
});

test('an expired send window is refused even when the ledger reply crosses a clock boundary', async t => {
  const clock = { value: 10_999 };
  t.mock.method(Date, 'now', () => clock.value);
  t.mock.method(console, 'warn', () => {});
  const ledger = delayedQuotaLedger(clock, 300);
  const result = await awaitUpstreamSlot(ledger.binding, {
    namespace: 's2', spacingMs: 1000, maxWaitMs: 0,
    now: () => clock.value, sleep: async (ms: number) => { clock.value += ms; },
  });
  assert.deepEqual(result, { accepted: false });
  assert.equal(clock.value, 11_299);
  assert.equal(ledger.calls.length, 1, 'no later reservation is taken beyond the queue budget');
});

test('arXiv background callers keep their send cutoff and leave the next reader seat available', async t => {
  const clock = { value: 11_490 };
  t.mock.method(Date, 'now', () => clock.value);
  const ledger = delayedQuotaLedger(clock, 200);
  const timing = { namespace: 'arxiv', periodMs: 3000, spacingMs: 3000, now: () => clock.value, sleep: async (ms: number) => { clock.value += ms; } };

  const background = await awaitUpstreamSlot(ledger.binding, {
    ...timing, maxWaitMs: 250, givesWay: true,
    accepts: slot => slot % 2 !== 0,
    givesWayBy: slot => (slot + 1) * 3000 - 500,
  });
  assert.deepEqual(background, { accepted: false }, 'the reply cannot authorize a background send past its cutoff');

  clock.value = 12_000;
  const reader = await awaitUpstreamSlot(ledger.binding, {
    ...timing, maxWaitMs: 4000, accepts: slot => slot % 2 === 0,
  });
  assert.deepEqual(reader, { accepted: true, slot: 4, waitedMs: 0 });
  assert.equal(clock.value, 12_200, 'the background refusal does not delay the next reader');
});


test('a background caller still drops a send window whose original calendar slot expired', async t => {
  const clock = { value: 8_999 };
  t.mock.method(Date, 'now', () => clock.value);
  const ledger = delayedQuotaLedger(clock, 200);
  const result = await awaitUpstreamSlot(ledger.binding, {
    namespace: 'arxiv', periodMs: 3000, spacingMs: 3000, maxWaitMs: 1000,
    givesWay: true, acceptsAfterSpacing: slot => slot % 2 !== 0,
    givesWayBy: slot => slot % 2 === 0 ? Infinity : (slot + 1) * 3000 - 500,
    now: () => clock.value, sleep: async (ms: number) => { clock.value += ms; },
  });
  assert.deepEqual(result, { accepted: false }, 'crossing a period must not let background work retain a reader seat');
});
