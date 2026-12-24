import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { callbackScheme, desktopEntry, oauthLogin } from './oauth-login.ts';

const handler = 'https://papertok.app/__/auth/handler';

function setup(open?: () => Promise<void>) {
  const opened: URL[] = [];
  const login = oauthLogin('public-key', url => {
    opened.push(new URL(url));
    return open?.() ?? Promise.resolve();
  });
  return { login, opened };
}

function callback(event: string, link = handler + '?code=fixture') {
  const deep = new URL('https://papertok.app/__/auth/callback');
  deep.search = new URLSearchParams({ eventId: event, authType: 'signInWithRedirect', link }).toString();
  return callbackScheme + '://firebaseauth/link?' + new URLSearchParams({ deep_link_id: deep.href });
}

test('the browser callback returns the grant with the verifier the browser never saw', async () => {
  const { login, opened } = setup();
  const reply = login.start('github.com');
  const query = opened[0].searchParams;
  assert.equal(opened[0].origin + opened[0].pathname, handler);
  assert.equal(query.get('providerId'), 'github.com');
  assert.equal(query.get('scopes'), 'user:email');
  const event = query.get('eventId')!;
  // Other links and another attempt's callback must leave the sign-in waiting.
  login.receive(['PaperTok', '--flag', 'https://papertok.app', callback('previous'), callback(event, 'https://example.org/__/auth/handler')]);
  login.receive(['PaperTok', callback(event)]);
  const result = await reply;
  assert.ok('value' in result);
  const { requestUri, sessionId } = result.value as { requestUri: string; sessionId: string };
  assert.equal(requestUri, handler + '?code=fixture');
  assert.equal(createHash('sha256').update(sessionId).digest('hex'), query.get('sessionId'));
  assert.equal(opened[0].href.includes(sessionId), false);
});

test('a sign-in ends when it is replaced, cancelled, abandoned or cannot open', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => undefined);
  const { login } = setup();
  const first = login.start('google.com');
  const second = login.start('google.com');
  assert.deepEqual(await first, { error: 'auth/cancelled-popup-request' });
  login.cancel();
  assert.deepEqual(await second, { error: 'auth/popup-closed-by-user' });
  const abandoned = login.start('google.com');
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(await abandoned, { error: 'auth/popup-closed-by-user' });
  assert.deepEqual(await login.start('other.com'), { error: 'auth/invalid-provider-id' });
  assert.deepEqual(await setup(() => Promise.reject(new Error('no browser'))).login.start('google.com'), { error: 'auth/internal-error' });
});

test('the Linux desktop entry quotes the AppImage path', () => {
  const entry = desktopEntry('PaperTok', '/home/ana/My $Apps/100%/PaperTok.AppImage', 'scheme');
  assert.ok(entry.includes('Exec="/home/ana/My \\\\$Apps/100%%/PaperTok.AppImage" %u\n'));
  assert.ok(entry.includes('MimeType=x-scheme-handler/scheme;\n'));
});
