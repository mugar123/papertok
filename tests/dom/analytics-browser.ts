import type { TestContext } from 'node:test';
import { restorePropertiesAfterTest } from './restore-properties.ts';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, String(value)); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => { values.clear(); },
  };
}

// Reject the public suffix `.app` so the SDK stores its cookie on `.papertok.app`.
function cookieJar(hostname: string) {
  const cookies = new Map<string, { name: string; value: string; domain: string }>();
  return {
    cookies,
    get cookie() { return [...cookies.values()].map(({ name, value }) => `${name}=${value}`).join('; '); },
    set cookie(written: string) {
      const [pair, ...attributes] = written.split(';').map(part => part.trim());
      const name = pair.slice(0, pair.indexOf('='));
      const value = pair.slice(pair.indexOf('=') + 1);
      const attribute = (key: string) => attributes.find(part => part.toLowerCase().startsWith(`${key}=`))?.slice(key.length + 1);
      const domain = (attribute('domain') ?? '').replace(/^\./, '').toLowerCase();
      if (domain && (!domain.includes('.') || !`.${hostname}`.endsWith(`.${domain}`))) return;
      const key = `${name}@${domain || hostname}`;
      const expired = attribute('max-age') === '0' || /1970/.test(attribute('expires') ?? '');
      if (expired) cookies.delete(key);
      else cookies.set(key, { name, value, domain: domain || hostname });
    },
  };
}

// PostHog captures browser globals on first import. Each SDK scenario runs in
// its own test file so it starts with a fresh module.
export function analyticsBrowser(t: TestContext) {
  // Real flush and session timers would keep the test process running.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const local = memoryStorage();
  const sessions = { A: memoryStorage(), B: memoryStorage() };
  const location = new URL('https://www.papertok.app/feed');
  const jar = cookieJar(location.hostname);
  const document = Object.assign(jar, {
    location, referrer: '', title: '', readyState: 'complete', visibilityState: 'visible',
    addEventListener() {}, removeEventListener() {},
    createElement: () => ({ style: {}, setAttribute() {} }),
    querySelector: () => null, querySelectorAll: () => [], getElementsByTagName: () => [],
    body: { appendChild() {} }, head: { appendChild() {} },
  });
  const navigator = { userAgent: 'Mozilla/5.0', language: 'en', onLine: true };
  const window = {
    document, location, navigator, localStorage: local, sessionStorage: sessions.A, screen: {}, innerWidth: 1, innerHeight: 1,
    addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, setInterval, clearInterval,
  };
  function define(name: string, value: unknown) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const globals = { window, document, location, navigator, localStorage: local, sessionStorage: sessions.A, fetch: async () => new Response('{}') };
  restorePropertiesAfterTest(t, globalThis, Object.keys(globals));
  for (const [name, value] of Object.entries(globals)) define(name, value);

  // The installed SDK belongs to tab A. The app reads global sessionStorage
  // on each call, so a second instance of the service can act as tab B.
  const inTab = (tab: keyof typeof sessions) => define('sessionStorage', sessions[tab]);
  const storedAnywhere = (id: string) => [
    ...local.values.values(), ...sessions.A.values.values(), ...sessions.B.values.values(), jar.cookie,
  ].some(value => value.includes(id));
  return { local, session: sessions.A, jar, inTab, storedAnywhere };
}
