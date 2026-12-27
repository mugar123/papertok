import type { SettledWithin } from '../utils/async-timing.ts';
import { settleWithin } from '../utils/async-timing.ts';
import { documentIsFromServer } from '../utils/cache-authority.ts';

/**
 * What the server's read of the profile decides. The device's remembered
 * onboarding only decided the paint while the read was in flight, so it is
 * no input here: an answer is applied (a missing document included), a
 * failure with nothing hydrated from the cache is PROFILE_LOAD_FAILED, and a
 * failure after the cache painted the profile keeps that paint.
 */
export function profileReadOutcome<T>(remote: SettledWithin<T>, hydratedFromCache: boolean):
  | { kind: 'apply'; snapshot: T }
  | { kind: 'failed'; code: 'PROFILE_LOAD_FAILED' }
  | { kind: 'keep-cached' } {
  if (remote.status === 'fulfilled') return { kind: 'apply', snapshot: remote.value };
  if (!hydratedFromCache) return { kind: 'failed', code: 'PROFILE_LOAD_FAILED' };
  return { kind: 'keep-cached' };
}

/**
 * Whether the profile the account holds after the read settled as `outcome` is
 * one the server itself sent. Only then is the absence of a field, such as the
 * ORCID iD, known: a profile kept from this device's cache, or a read the
 * cache answered, may predate a change made on another device.
 */
export function profileServerConfirmed(outcome: { kind: 'apply'; snapshot: { metadata?: { fromCache?: boolean } } } | { kind: 'failed' | 'keep-cached' }) {
  return outcome.kind === 'apply' && documentIsFromServer(outcome.snapshot);
}

/**
 * Waits for the onboarding's profile write, bounded: Firestore's promise
 * never settles on its own against a stalled connection (memory cache,
 * firebase.js), and an unbounded write would hang the onboarding screen's
 * only button forever. Resolves only once the write is fulfilled, so nothing
 * after it (the flag, the preferences, the local memory) runs before. A
 * timeout throws with the stable code ONBOARDING_WRITE_TIMEOUT for the caller
 * to branch on; a rejection (a rules refusal, say) is rethrown as itself.
 */
export async function confirmOnboardingWrite(write: Promise<unknown>, timeoutMs: number) {
  const settled = await settleWithin(write, timeoutMs);
  // A retry is safe — the write merge-sets the same fields — so there is
  // nothing to do here but let the caller know and stop.
  if (settled.status !== 'fulfilled') {
    if (settled.status === 'timed_out') {
      const timeoutError = new Error('completeOnboarding: the write did not settle in time') as Error & { code?: string };
      timeoutError.code = 'ONBOARDING_WRITE_TIMEOUT';
      throw timeoutError;
    }
    throw settled.reason;
  }
}

/**
 * Start the cache and server together so a slow local read cannot delay the
 * feed. A successful server answer wins immediately; after a server failure,
 * the bounded cache read can still supply the account's saved profile.
 */
export async function readAccountProfile<T>({ readCached, readRemote, applyCached, cacheTimeoutMs, remoteTimeoutMs }: {
  readCached: () => Promise<T>;
  readRemote: () => Promise<T>;
  applyCached: (snapshot: T) => boolean;
  cacheTimeoutMs: number;
  remoteTimeoutMs: number;
}) {
  const cached = settleWithin(readCached(), cacheTimeoutMs);
  const remote = settleWithin(readRemote(), remoteTimeoutMs);
  const first = await Promise.race([
    cached.then(result => ({ source: 'cache' as const, result })),
    remote.then(result => ({ source: 'server' as const, result })),
  ]);
  if (first.source === 'server' && first.result.status === 'fulfilled') {
    return { remote: first.result, hydratedFromCache: false };
  }
  const cache = first.source === 'cache' ? first.result : await cached;
  const hydratedFromCache = cache.status === 'fulfilled' && applyCached(cache.value);
  return { remote: await remote, hydratedFromCache };
}
