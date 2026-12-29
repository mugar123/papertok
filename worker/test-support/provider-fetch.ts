import type { TestContext } from 'node:test';
import type { TestGlobals } from '../test-types.ts';

export function stubProviderFetch(t: TestContext, fetch: typeof globalThis.fetch) {
  const globals = globalThis as TestGlobals;
  const previousFetch = globals.fetch;
  const previousCaches = globals.caches;
  globals.fetch = fetch;
  globals.caches = { default: { match: async () => null, put: async () => undefined } };
  t.after(() => {
    globals.fetch = previousFetch;
    if (previousCaches === undefined) delete globals.caches;
    else globals.caches = previousCaches;
  });
}
