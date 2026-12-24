import assert from 'node:assert/strict';
import test from 'node:test';
import { browserLink, localPage, loginPage, replacedNavigation } from './navigation.ts';

test('only the packaged host can run desktop commands in the installed app', () => {
  assert.ok(localPage('tauri://localhost/feed', false));
  assert.ok(localPage('http://127.0.0.1:5173/feed', true));
  for (const value of [
    'http://127.0.0.1:5173/feed', 'https://www.overleaf.com/login',
    'tauri://localhost:5000/feed', 'tauri://name@localhost/', 'tauri://localhost.other/',
    'https://localhost/feed', 'file:///tmp/test', 'about:blank', 'blob:tauri://localhost/id', '',
  ]) assert.equal(localPage(value, false), false, value);
  assert.equal(localPage('http://127.0.0.1:9000/', true), false);
  assert.equal(localPage('blob:http://127.0.0.1:5173/payload', true), false);
});

test('public paper and help links open in the browser without exposing local files', () => {
  assert.equal(browserLink('tauri://localhost/help?section=reader#summary'), 'https://papertok.app/help?section=reader#summary');
  assert.equal(browserLink('tauri://localhost//other.test'), 'https://papertok.app//other.test');
  for (const value of ['https://doi.org/10.5555/a%23b', 'mailto:help@example.org']) assert.equal(browserLink(value), value);
  for (const value of ['file:///private/tmp', 'javascript:void(0)', 'data:text/plain,abc', 'https://name@host.test/', 'bad']) {
    assert.equal(browserLink(value), null);
  }
});

test('Overleaf sign-in accepts the regional Google redirect and rejects lookalikes', () => {
  for (const url of [
    'https://www.overleaf.com/login', 'https://overleaf.com/project', 'https://accounts.google.com/', 'https://accounts.google.es/',
  ]) assert.ok(loginPage(url), url);
  for (const url of [
    'http://accounts.google.es/', 'https://accounts.google.es.attacker.example/',
    'https://accounts.google.attacker.example/', 'https://overleaf.com.attacker.example/', 'https://not-overleaf.com/',
    'https://accounts.google.es:8443/', 'https://name@accounts.google.es/', 'about:blank',
  ]) assert.equal(loginPage(url), false, url);
});

test('sign-in can replace the pending login page without hiding network failures', () => {
  const page = { isLoadingMainFrame: () => false, getURL: () => 'https://accounts.google.com/' };
  const aborted = Object.assign(new Error('Navigation cancelled'), { code: 'ERR_ABORTED' });
  assert.equal(replacedNavigation(aborted, page, loginPage), true);
  assert.equal(replacedNavigation(new Error('Offline'), page, loginPage), false);
  page.getURL = () => 'chrome-error://chromewebdata/';
  assert.equal(replacedNavigation(aborted, page, loginPage), false);
  page.isLoadingMainFrame = () => true;
  assert.equal(replacedNavigation(aborted, page, url => localPage(url, false)), true);
});
