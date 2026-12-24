import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigationType } from 'react-router-dom';
import { loadReaderLink } from '../../../tests/dom/component-modules.ts';

function Where() {
  const location = useLocation();
  return createElement('output', null, `${useNavigationType()} ${location.pathname}${location.search}${location.hash} ${JSON.stringify(location.state)}`);
}

/** A link out of the Mac app's reader to `href`, with the window on `at`; returns the link. */
async function renderLink(t: TestContext, href: string, at: string, hasReader = true) {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  window.history.replaceState(null, '', at);
  const { ReaderLink, ReaderCloseContext, close: closeModules } = await loadReaderLink();
  let closed = 0;
  const close = { current: () => { closed += 1; } };
  t.after(async () => {
    cleanup();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    window.history.replaceState(null, '', '/');
    await closeModules();
  });
  render(createElement(MemoryRouter, { initialEntries: [at] },
    createElement(ReaderCloseContext.Provider, { value: hasReader ? close : null }, createElement(ReaderLink, { href }, 'Ada Lovelace')), createElement(Where)));
  return { link: screen.getByRole('link', { name: 'Ada Lovelace' }), closed: () => closed };
}

const where = () => document.querySelector('output')?.textContent;

test('a link out of the reader opens its page in the window, as a page opened from the reader', async t => {
  const { link, closed } = await renderLink(t, '/explorer/author/ada', '/paper/abc');
  assert.equal(fireEvent.click(link), false, 'the window handles it');
  assert.equal(where(), 'PUSH /explorer/author/ada {"fromReader":true}');
  assert.equal(closed(), 0, 'a page opened over the reader owns the handover');
});

for (const href of ['/explorer/author/ada', '/explorer/author/ada?name=Ada']) {
  test(`a link to the underlying page closes through the reader owner: ${href}`, async t => {
    const { link, closed } = await renderLink(t, href, '/explorer/author/ada');
    fireEvent.click(link);
    assert.equal(closed(), 1);
    assert.equal(where(), 'POP /explorer/author/ada null', 'the link does not replace or push a route');
  });
}

test('a same-page link without a reader never traverses an unrelated history entry', async t => {
  const { link, closed } = await renderLink(t, '/explorer/author/ada?name=Ada', '/explorer/author/ada', false);
  fireEvent.click(link);
  assert.equal(where(), 'PUSH /explorer/author/ada?name=Ada null');
  assert.equal(closed(), 0);
});

for (const [at, href] of [
  ['/search?q=old', '/search?q=new'],
  ['/explorer/author/Wei?arxivId=2611.00001', '/explorer/author/Wei?arxivId=2611.00002'],
]) test(`a meaningful query change navigates from the reader: ${href}`, async t => {
  const { link, closed } = await renderLink(t, href, at);
  fireEvent.click(link);
  assert.equal(closed(), 0);
  assert.equal(where(), `PUSH ${href} null`);
});

test('a click with a modifier is left to the browser', async t => {
  const { link } = await renderLink(t, '/explorer/author/ada', '/paper/abc');
  assert.equal(fireEvent.click(link, { metaKey: true }), true, 'the browser handles it');
  assert.equal(where(), 'POP /paper/abc null');
});
