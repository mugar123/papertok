/// <reference types="vite/client" />

import { after } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer, createServerModuleRunner } from 'vite';
import type { FirebaseStub } from './firebase-stub.ts';

/**
 * Loads app modules the way the build does, inside `node --test`, which cannot
 * read `.tsx`, CSS imports or `import.meta.env` itself. Vite's module runner
 * transforms them; React, React DOM and React Router stay the one copy the test
 * imports, so a provider and the hooks that read it share a context.
 *
 * `services/firebase.ts` is always replaced: the real one starts a Firebase
 * app and a browser sign-in. A test can replace more through `aliases`, as
 * `renderFeed({ profile })` does with the interaction profile's load
 * (`interaction-profile-loader-stub.ts`). The Worker is not replaced. The tests
 * give it an origin and answer its `fetch`, so the app's own request and error
 * code run (see `renderApp`).
 */

const root = fileURLToPath(new URL('../../', import.meta.url));
const FIREBASE_STUB = fileURLToPath(new URL('./firebase-stub.ts', import.meta.url)).replaceAll('\\', '/');
const WORKER_ORIGIN = 'https://api.papertok.app';

type Alias = { find: RegExp; replacement: string };

/**
 * The URL the app's own imports give a module. Vite's runner joins loads under way by URL alone: a
 * stub asked for by its file path or pre-alias path while a component imports it by this one would
 * run twice, leaving the component on one copy and the test on the other.
 */
function moduleUrl(path: string, alias: readonly Alias[]) {
  let target = path;
  for (const entry of alias) {
    if (entry.find.test(target)) {
      target = target.replace(entry.find, entry.replacement);
      break;
    }
  }
  const normalize = (value: string) => value.replaceAll('\\', '/').replace(/^[a-z]:\//, drive => drive.toUpperCase());
  const file = normalize(target);
  const base = normalize(root);
  return file.startsWith(base) ? `/${file.slice(base.length)}` : file;
}

// Vite can reuse transformed source within a test file. Alias order, flags and
// replacements affect those transforms, so each configuration needs its own server.
const servers = new Map<string, ReturnType<typeof createServer>>();

function serverFor(alias: Alias[]) {
  const key = JSON.stringify(alias.map(({ find, replacement }) => [find.toString(), replacement]));
  const existing = servers.get(key);
  if (existing) return existing;
  const server = createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
    // No .env files: a developer's would differ from CI's.
    envDir: false,
    optimizeDeps: { noDiscovery: true },
    define: { 'import.meta.env.VITE_PAPER_API_BASE_URL': JSON.stringify(WORKER_ORIGIN) },
    resolve: { alias },
  });
  servers.set(key, server);
  return server;
}

// Import the loader at file scope so this hook runs after the last test in the file.
after(async () => {
  await Promise.all([...servers.values()].map(async server => (await server).close()));
});

/** Each load evaluates its own app and stubs, even when two runners overlap. */
export async function startAppModules({ aliases = [] }: { aliases?: Alias[] } = {}) {
  const alias = [{ find: /^(?:.*\/)?firebase\.ts$/, replacement: FIREBASE_STUB }, ...aliases];
  const server = await serverFor(alias);
  const runner = createServerModuleRunner(server.environments.ssr, { hmr: false });
  return {
    load: <T>(path: string) => runner.import<T>(moduleUrl(path, alias)),
    firebase: () => runner.import<FirebaseStub>(moduleUrl(FIREBASE_STUB, alias)),
    async close() {
      await runner.close();
      // Let promise chains from unmount finish their storage writes before
      // callers clear the browser state and hand it to the next test.
      await setImmediate();
    },
  };
}

/** `worker-api-client.ts` with the Firebase stub, so a test can move `auth.currentUser`. */
export async function loadWorkerApiClient() {
  const app = await startAppModules();
  try {
    return { client: await app.load<typeof import('../../src/services/worker-api-client.ts')>('/src/services/worker-api-client.ts'), firebase: app.firebase, close: app.close };
  } catch (error) {
    await app.close();
    throw error;
  }
}
