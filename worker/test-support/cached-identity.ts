import type { TestGlobals } from '../test-types.ts';

// Only the identity lookup hits this cache. Provider responses always miss.
export async function withCachedIdentity<Result>(
  run: () => Promise<Result>,
  identity: { uid: string; email?: string; emailVerified?: boolean } = { uid: 'user-1' },
) {
  const globals: TestGlobals = globalThis;
  const previous = globals.caches;
  globals.caches = {
    default: {
      match: async request => request instanceof Request && request.url.includes('/auth/')
        ? Response.json(identity)
        : null,
      put: async () => undefined,
    },
  };
  try {
    return await run();
  } finally {
    if (previous === undefined) delete globals.caches;
    else globals.caches = previous;
  }
}
