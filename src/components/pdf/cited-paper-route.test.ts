import assert from 'node:assert/strict';
import test from 'node:test';
import { coveredByReaderPage, isReaderPageRoute, readerLinkState, sameReaderDestination } from './cited-paper-route.ts';

const cited = { key: 'cited', pathname: '/paper/ZG9pOjEwLjEwMDAvY2l0ZWQ', state: { fromReader: true } };
const author = { ...cited, key: 'author', pathname: '/explorer/author/A1' };
const list = { ...cited, key: 'list', pathname: '/lists/agent_4f2a' };

test('a reader is covered only by a page it opened, reached by a step forwards', t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  assert.equal(coveredByReaderPage(cited, 'reader', 1), true);
  assert.equal(coveredByReaderPage(author, 'reader', 1), true, 'an author named in the paper travels over the reader too');
  assert.equal(coveredByReaderPage(cited, 'cited', 1), false, 'the X or Escape close it on the route it opened over');
  assert.equal(coveredByReaderPage(cited, 'reader', -1), false, 'Back to a cited paper uncovers it, it does not cover a reader');
  assert.equal(coveredByReaderPage({ ...cited, pathname: '/search' }, 'reader', 1), false, 'ordinary navigation to Search still leaves the reader');
  assert.equal(coveredByReaderPage({ ...cited, state: null }, 'reader', 1), false, 'a paper page reached another way');
  assert.equal(coveredByReaderPage({ ...author, state: null }, 'reader', 1), false, 'an author page reached another way');
});

test('only a quick search submitted from this reader covers its position', t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const search = { key: 'query', pathname: '/search', state: { fromReader: true, focusSearch: true } };
  assert.equal(coveredByReaderPage(search, 'reader', 1), true);
  assert.equal(coveredByReaderPage(search, 'reader', -1), false);
  assert.equal(isReaderPageRoute({ ...search, state: { focusSearch: true } }), false);
  assert.equal(isReaderPageRoute({ ...search, pathname: '/search/other' }), false);
});

test('a cited paper and every Explorer destination keep the reader for Back', t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  assert.equal(isReaderPageRoute(cited), true);
  for (const pathname of ['/explorer/author/A1', '/explorer/institution/I1', '/explorer/topic/T1']) {
    assert.equal(isReaderPageRoute({ ...author, pathname }), true);
  }
});

test('outside the Mac app no page travels over the reader', () => {
  assert.equal(isReaderPageRoute(cited), false);
  assert.equal(isReaderPageRoute(author), false);
});

test('a link from the reader to the page it is open over does not ask for a page over the reader', () => {
  assert.deepEqual(readerLinkState('/explorer/author/A1?name=Ada', '/paper/abc'), { fromReader: true });
  assert.equal(readerLinkState('/explorer/author/A1?name=Ada', '/explorer/author/A1'), undefined);
  assert.equal(readerLinkState('/explorer/institution/I1?name=University', '/explorer/institution/I1'), undefined);
  assert.deepEqual(readerLinkState('/explorer/institution/I2?name=University', '/explorer/institution/I1'), { fromReader: true }, 'different institutions with the same name still open a page');
});

test('only presentation queries can differ when a reader link closes onto its existing page', () => {
  assert.equal(sameReaderDestination('/explorer/institution/I1?name=University', '/explorer/institution/I1'), true);
  assert.equal(sameReaderDestination('/explorer/author/A1?name=Ada', '/explorer/author/A1?name=Another%20label'), true);
  assert.equal(sameReaderDestination('/search?q=new', '/search?q=old'), false);
  assert.equal(sameReaderDestination('/explorer/author/Wei?arxivId=2611.00002', '/explorer/author/Wei?arxivId=2611.00001'), false);
  assert.equal(sameReaderDestination('/explorer/author/Wei?paper=openalex%3AW2', '/explorer/author/Wei?paper=openalex%3AW1'), false);
  assert.equal(sameReaderDestination('/paper/example#methods', '/paper/example#results'), false);
});


test('a list opened from the agent covers the reader, while the lists index and feeds keep their own shell', t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  assert.equal(isReaderPageRoute(list), true);
  assert.equal(coveredByReaderPage(list, 'reader', 1), true);
  assert.equal(isReaderPageRoute({ ...list, pathname: '/lists' }), false);
  assert.equal(isReaderPageRoute({ ...list, pathname: '/lists/l1/extra' }), false);
  assert.equal(isReaderPageRoute({ ...list, pathname: '/public/list/share1' }), true);
  assert.equal(isReaderPageRoute({ ...list, pathname: '/public/list/' }), false);
  assert.equal(isReaderPageRoute({ ...list, pathname: '/public/entity/author/A33' }), true);
  assert.equal(isReaderPageRoute({ ...list, pathname: '/public/entity/author' }), false);
  assert.equal(isReaderPageRoute({ ...list, pathname: '/feeds/f1' }), false);
  const chatFeed = { pathname: '/feeds/f1', state: { fromAgent: true, fromReader: true } };
  assert.equal(isReaderPageRoute(chatFeed), true);
  assert.equal(isReaderPageRoute({ ...chatFeed, pathname: '/feeds/f1/other' }), false);
  assert.equal(isReaderPageRoute({ ...chatFeed, state: { fromAgent: true } }), false);
  assert.equal(isReaderPageRoute({ ...list, state: null }), false);
});
