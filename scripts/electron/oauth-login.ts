import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DesktopReply } from '../../src/types/desktop.d.ts';

// The same registered Firebase app and callback as src-tauri/src/provider.rs, which signs in on macOS.
const appId = '1:310243065214:ios:ebd9da5ab8cd4a9554c72f';
const bundleId = 'app.papertok.desktop';
const handler = 'https://papertok.app/__/auth/handler';
export const callbackScheme = 'app-1-310243065214-ios-ebd9da5ab8cd4a9554c72f';

const failed = 'auth/internal-error';
const cancelled = 'auth/popup-closed-by-user';
// The browser does not say when its tab is closed, so an abandoned sign-in ends by itself.
const patience = 5 * 60_000;

const nonce = () => randomBytes(32).toString('base64url');

function parameter(url: URL, name: string) {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

function same(value: string | undefined, expected: string) {
  if (typeof value !== 'string') return false;
  const a = Buffer.from(value, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function loginRequest(provider: unknown, apiKey: string) {
  if (provider !== 'google.com' && provider !== 'github.com') return null;
  const event = nonce();
  const verifier = nonce();
  const url = new URL(handler);
  url.search = new URLSearchParams({
    apiKey, appId, ibi: bundleId, authType: 'signInWithRedirect', eventId: event,
    // Firebase accepts the result only with the original value, which never leaves this process.
    sessionId: createHash('sha256').update(verifier).digest('hex'),
    providerId: provider,
    ...provider === 'github.com' && { scopes: 'user:email' },
  }).toString();
  return {
    url: url.href,
    grant(callback: string) {
      const outer = URL.parse(callback);
      if (outer?.protocol !== callbackScheme + ':' || outer.host !== 'firebaseauth' || outer.pathname !== '/link') return null;
      const deep = URL.parse(parameter(outer, 'deep_link_id') ?? '');
      if (!deep || !same(parameter(deep, 'eventId'), event) || parameter(deep, 'authType') !== 'signInWithRedirect') return null;
      const requestUri = parameter(deep, 'link') ?? '';
      const target = URL.parse(requestUri);
      if (!target || target.origin + target.pathname !== handler || target.username || target.password) return null;
      return { requestUri, sessionId: verifier };
    },
  };
}

interface Attempt {
  grant(callback: string): { requestUri: string; sessionId: string } | null;
  settle(reply: DesktopReply): void;
}

/** Google and GitHub sign-in through the system browser, for the systems without macOS's web session. */
export function oauthLogin(apiKey: string, openBrowser: (url: string) => Promise<void>) {
  let current: Attempt | undefined;

  function end(reply: DesktopReply) {
    current?.settle(reply);
    current = undefined;
  }

  return {
    start(provider: unknown) {
      const request = loginRequest(provider, apiKey);
      if (!request) return Promise.resolve<DesktopReply>({ error: 'auth/invalid-provider-id' });
      end({ error: 'auth/cancelled-popup-request' });
      const { promise, resolve } = Promise.withResolvers<DesktopReply>();
      const attempt: Attempt = { grant: request.grant, settle: resolve };
      const finish = (error: string) => { if (current === attempt) end({ error }); };
      const timer = setTimeout(finish, patience, cancelled);
      current = attempt;
      openBrowser(request.url).catch((error: unknown) => {
        console.error(error);
        finish(failed);
      });
      return promise.finally(() => clearTimeout(timer));
    },
    /** The browser returns by opening PaperTok again with the callback as an argument. */
    receive(args: string[]) {
      for (const argument of args) {
        const value = argument.startsWith(callbackScheme + ':') && current?.grant(argument);
        // Any website can open this address. Only the pending attempt's own callback ends it.
        if (value) return end({ value });
      }
    },
    cancel: () => end({ error: cancelled }),
  };
}

/** An AppImage has no installer, so nothing else tells the desktop which file opens the link. */
export function desktopEntry(name: string, appImage: string, scheme: string) {
  // Quoted Exec arguments are unescaped twice: as a string, then as an argument.
  const command = appImage.replace(/[\\"`$]/g, '\\\\$&').replaceAll('%', '%%');
  return [
    '[Desktop Entry]', 'Type=Application', 'Name=' + name, 'Exec="' + command + '" %u',
    'NoDisplay=true', 'MimeType=x-scheme-handler/' + scheme + ';', '',
  ].join('\n');
}
