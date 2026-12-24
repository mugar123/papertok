import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmOnboardingWrite, profileReadOutcome, readAccountProfile } from './profile-load.ts';

const snapshot = { id: 'account-a' };

test('a profile read that fails with nothing from the cache is PROFILE_LOAD_FAILED', () => {
  // Whatever this device remembers about the onboarding: it is no input.
  assert.deepEqual(profileReadOutcome({ status: 'timed_out' }, false), { kind: 'failed', code: 'PROFILE_LOAD_FAILED' });
  assert.deepEqual(profileReadOutcome({ status: 'rejected', reason: new Error('unavailable') }, false), { kind: 'failed', code: 'PROFILE_LOAD_FAILED' });
});

test('a profile read that fails after the cache painted the profile keeps that paint', () => {
  assert.deepEqual(profileReadOutcome({ status: 'timed_out' }, true), { kind: 'keep-cached' });
  assert.deepEqual(profileReadOutcome({ status: 'rejected', reason: new Error('unavailable') }, true), { kind: 'keep-cached' });
});

test('the server\'s answer is applied, over the cache too', () => {
  assert.deepEqual(profileReadOutcome({ status: 'fulfilled', value: snapshot }, false), { kind: 'apply', snapshot });
  assert.deepEqual(profileReadOutcome({ status: 'fulfilled', value: snapshot }, true), { kind: 'apply', snapshot });
});

test('the onboarding write resolves only once it is fulfilled', async () => {
  const steps: string[] = [];
  let land!: () => void;
  const write = new Promise<void>(resolve => { land = resolve; });
  const confirmed = confirmOnboardingWrite(write, 1_000).then(() => { steps.push('confirmed'); });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(steps, [], 'nothing runs while the write is in flight');
  land();
  await confirmed;
  assert.deepEqual(steps, ['confirmed']);
});

test('an onboarding write that does not settle in time throws ONBOARDING_WRITE_TIMEOUT', async () => {
  await assert.rejects(
    confirmOnboardingWrite(new Promise<never>(() => {}), 5),
    (error: Error & { code?: string }) => error.code === 'ONBOARDING_WRITE_TIMEOUT',
  );
});

test('a refused onboarding write is rethrown as itself', async () => {
  const refusal = Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });
  await assert.rejects(confirmOnboardingWrite(Promise.reject(refusal), 1_000), error => error === refusal);
});

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

test('the feed can use a server profile at 200ms even when the local cache takes its full 800ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const steps: Array<[string, number]> = [];
  const ready = readAccountProfile({
    readCached: () => { steps.push(['cache', Date.now()]); return new Promise<never>(() => {}); },
    readRemote: () => {
      steps.push(['server', Date.now()]);
      return new Promise<typeof snapshot>(resolve => setTimeout(() => { resolve(snapshot); }, 200));
    },
    applyCached: () => { assert.fail('the blocked cache cannot hydrate the account'); },
    cacheTimeoutMs: 800,
    remoteTimeoutMs: 7_000,
  }).then(result => { steps.push(['ready', Date.now()]); return result; });
  assert.deepEqual(steps, [['cache', 0], ['server', 0]], 'both reads start together');
  t.mock.timers.tick(200);
  await nextTurn();
  assert.deepEqual(steps, [['cache', 0], ['server', 0], ['ready', 200]]);
  assert.deepEqual(await ready, { remote: { status: 'fulfilled', value: snapshot }, hydratedFromCache: false });
});

test('a cache that answers after the server cannot replace its newer profile', async () => {
  const cached = deferred<typeof snapshot>();
  const applied: typeof snapshot[] = [];
  const result = await readAccountProfile({
    readCached: () => cached.promise,
    readRemote: async () => snapshot,
    applyCached: value => { applied.push(value); return true; },
    cacheTimeoutMs: 800, remoteTimeoutMs: 7_000,
  });
  cached.resolve({ id: 'stale-account-profile' });
  await nextTurn();
  assert.deepEqual(applied, []);
  assert.deepEqual(profileReadOutcome(result.remote, result.hydratedFromCache), { kind: 'apply', snapshot });
});

test('a cached profile paints while the server reads, then the server remains authoritative even for a missing document', async () => {
  const remote = deferred<typeof snapshot | null>();
  const applied: Array<typeof snapshot | null> = [];
  const ready = readAccountProfile({
    readCached: async () => snapshot,
    readRemote: () => remote.promise,
    applyCached: value => { applied.push(value); return true; },
    cacheTimeoutMs: 800, remoteTimeoutMs: 7_000,
  });
  await nextTurn();
  assert.deepEqual(applied, [snapshot]);
  remote.resolve(null);
  const result = await ready;
  assert.deepEqual(profileReadOutcome(result.remote, result.hydratedFromCache), { kind: 'apply', snapshot: null });
});

test('a failed server still waits for a usable cache before reporting an account error', async () => {
  const cached = deferred<typeof snapshot>();
  const applied: typeof snapshot[] = [];
  const ready = readAccountProfile({
    readCached: () => cached.promise,
    readRemote: async () => { throw new Error('unavailable'); },
    applyCached: value => { applied.push(value); return true; },
    cacheTimeoutMs: 800, remoteTimeoutMs: 7_000,
  });
  await nextTurn();
  cached.resolve(snapshot);
  const result = await ready;
  assert.deepEqual(applied, [snapshot]);
  assert.deepEqual(profileReadOutcome(result.remote, result.hydratedFromCache), { kind: 'keep-cached' });
});

test('a refused cache cannot prevent a valid server profile from loading', async () => {
  const result = await readAccountProfile({
    readCached: async () => { throw new Error('cache unavailable'); },
    readRemote: async () => snapshot,
    applyCached: () => { assert.fail('an unavailable cache supplies no profile'); },
    cacheTimeoutMs: 800, remoteTimeoutMs: 7_000,
  });
  assert.deepEqual(profileReadOutcome(result.remote, result.hydratedFromCache), { kind: 'apply', snapshot });
});

test('a pending or superseded cached profile does not hide a server failure', async () => {
  const result = await readAccountProfile({
    readCached: async () => snapshot,
    readRemote: async () => { throw new Error('unavailable'); },
    applyCached: () => false,
    cacheTimeoutMs: 800, remoteTimeoutMs: 7_000,
  });
  assert.deepEqual(profileReadOutcome(result.remote, result.hydratedFromCache), { kind: 'failed', code: 'PROFILE_LOAD_FAILED' });
});
