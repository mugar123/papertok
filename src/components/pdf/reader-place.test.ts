import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { readerEntry, readerLinks, readerPlace, saveReaderPlace, scrollToPlace } from './reader-place.ts';

const scroller = (top: number) => Object.assign(document.createElement('div'), { scrollTop: top });

// The reader sits on entry 4 of the window's history, as the router numbers it.
beforeEach(() => window.history.replaceState({ idx: 4, key: 'feed', usr: null }, '', '/feed'));

test('a place noted in the reader is read back on the same history entry, for the same paper', () => {
  const from = saveReaderPlace(scroller(1280), 'W1', 7);
  assert.deepEqual(from, { fromReader: true, readerEntry: 4 }, 'the page being opened is told which entry the reader is on');
  assert.deepEqual(readerPlace(window.history.state, 'W1'), { paper: 'W1', top: 1280, link: 7 });
  assert.equal(window.history.state.key, 'feed', 'the entry keeps what the router wrote on it');
});

test('a link in the agent chat notes the chat with the paper, so the panel reopens where it was', () => {
  saveReaderPlace(scroller(640), 'W1', -1, { id: 'thread-2', project: 'thesis', top: 312, control: { name: 'Paper: UltraEP', nth: 1 } });
  assert.deepEqual(readerPlace(window.history.state, 'W1'), {
    paper: 'W1', top: 640, link: -1, chat: { id: 'thread-2', project: 'thesis', top: 312, control: { name: 'Paper: UltraEP', nth: 1 } },
  });
});

test('a paper shown without its text still notes its chat', () => {
  saveReaderPlace(null, 'W1', -1, { id: 'thread-2', project: 'thesis', top: 0, control: null });
  assert.deepEqual(readerPlace(window.history.state, 'W1'), {
    paper: 'W1', top: 0, link: -1, chat: { id: 'thread-2', project: 'thesis', top: 0, control: null },
  });
});

test('a place is not read for another paper, nor on an entry copied from the reader’s', () => {
  saveReaderPlace(scroller(1280), 'W1', 7, { id: 'thread-2', project: 'thesis', top: 312, control: { name: 'Paper: UltraEP', nth: 1 } });
  assert.equal(readerPlace(window.history.state, 'W2'), null);
  // The app's own entries clone the state under them with the next index (desktop-navigation.ts).
  assert.equal(readerPlace({ ...window.history.state, idx: 5 }, 'W1'), null);
});

test('history state the app did not write is no place, and a malformed chat is left out', () => {
  assert.equal(readerPlace(null, 'W1'), null);
  assert.equal(readerPlace({ idx: 4 }, 'W1'), null);
  assert.equal(readerPlace({ idx: 4, readerPlace: { entry: 4, paper: 'W1', top: '12', link: 0 } }, 'W1'), null);
  assert.deepEqual(
    readerPlace({ idx: 4, readerPlace: { entry: 4, paper: 'W1', top: 12, link: 0, chat: { id: 'thread-2', top: 0, control: null } } }, 'W1'),
    { paper: 'W1', top: 12, link: 0 },
  );
});

/** A text of 100 px rows under an estimate of `above` px, as one mounted again has before its rows are laid out. */
function longText(above: number) {
  const scroll = document.createElement('div');
  scroll.getBoundingClientRect = () => new window.DOMRect(0, 50, 600, 500);
  const rows = Array.from({ length: 20 }, (_, index) => index < 15 ? `<p data-passage="b${index}"></p>` : `<li id="cite-${index}"></li>`);
  scroll.innerHTML = `${rows.slice(0, 15).join('')}<ol class="ft-references">${rows.slice(15).join('')}</ol>`;
  scroll.querySelectorAll('p, li').forEach((row, index) => {
    row.getBoundingClientRect = () => new window.DOMRect(0, 50 + above + index * 100 - scroll.scrollTop, 600, 100);
  });
  return scroll;
}

test('a text mounted again with other heights above goes back to the passage or reference read, where it stood', () => {
  for (const [top, name] of [[1030, 'b5'], [1870, 'cite-13']] as const) {
    const left = longText(500);
    left.scrollTop = top;
    saveReaderPlace(left, 'W1', -1);
    const place = readerPlace(window.history.state, 'W1');
    assert.ok(place?.read, name);
    const stood = (scroll: Element) => [...scroll.querySelectorAll<HTMLElement>('p, li')].find(row => row.getBoundingClientRect().bottom > 58)!;
    const back = longText(2200);
    scrollToPlace(back, place);
    const named = (row: HTMLElement) => row.dataset.passage ?? row.id;
    assert.equal(named(stood(back)), named(stood(left)));
    assert.equal(stood(back).getBoundingClientRect().top, stood(left).getBoundingClientRect().top);
  }
});

test('a place whose passage is gone, or that has none, keeps its distance from the top', () => {
  const scroll = longText(500);
  scrollToPlace(scroll, { paper: 'W1', top: 700, link: -1, read: { passage: 'gone', offset: -20 } });
  assert.equal(scroll.scrollTop, 700);
  scrollToPlace(scroll, { paper: 'W1', top: 300, link: -1 });
  assert.equal(scroll.scrollTop, 300);
  scroll.scrollTop = 0;
  saveReaderPlace(scroll, 'W1', -1);
  assert.equal(readerPlace(window.history.state, 'W1')?.read, undefined, 'the start of the text needs no passage');
  for (const read of ['b1', { passage: 3, offset: 2 }, { passage: 'b1', offset: null }]) {
    assert.deepEqual(readerPlace({ idx: 4, readerPlace: { entry: 4, paper: 'W1', top: 12, link: 0, read } }, 'W1'), { paper: 'W1', top: 12, link: 0 });
  }
});

test('a page knows the reader’s history entry only from a link that noted the reader’s place', () => {
  assert.equal(readerEntry({ fromReader: true, readerEntry: 4, openedWrite: { kind: 'list', id: 'list_1' } }), 4);
  assert.equal(readerEntry({ fromReader: true }), null, 'a cited paper’s page, opened without it');
  assert.equal(readerEntry({ readerEntry: 4 }), null);
  assert.equal(readerEntry({ fromReader: true, readerEntry: '4' }), null);
  assert.equal(readerEntry(null), null);
});

test('leaving the reader snapshots each byline group, including a collapse after an earlier visit', () => {
  const scroll = scroller(480);
  scroll.innerHTML = `
    <div data-reader-byline="authors"><button aria-expanded="true">Show less</button></div>
    <div data-reader-byline="institutions"><button aria-expanded="false">Show 2 more</button></div>
    <div data-reader-byline="affiliations"><button aria-expanded="true">Show less</button></div>`;
  saveReaderPlace(scroll, 'W1', -1, { id: 'chat', project: '', top: 24, control: null });
  assert.deepEqual(readerPlace(window.history.state, 'W1')?.byline, ['authors', 'affiliations']);
  assert.equal(readerPlace(window.history.state, 'W1')?.chat?.id, 'chat');

  scroll.querySelectorAll('button').forEach(button => button.setAttribute('aria-expanded', 'false'));
  saveReaderPlace(scroll, 'W1', 2);
  assert.deepEqual(readerPlace(window.history.state, 'W1')?.byline, [], 'collapsed groups replace the earlier expansion');
  assert.equal(readerPlace(window.history.state, 'W2'), null);
  assert.equal(readerPlace({ ...window.history.state, idx: 5 }, 'W1'), null);
});

test('unknown or malformed byline snapshots leave the saved reading position usable', () => {
  const place = { entry: 4, paper: 'W1', top: 128, link: 3 };
  for (const byline of [null, 'authors', ['unknown'], ['authors', true], { authors: true }]) {
    assert.deepEqual(readerPlace({ idx: 4, readerPlace: { ...place, byline } }, 'W1'), { paper: 'W1', top: 128, link: 3 });
  }
  assert.deepEqual(readerPlace({ idx: 4, readerPlace: { ...place, byline: ['institutions'] } }, 'W1'),
    { paper: 'W1', top: 128, link: 3, byline: ['institutions'] });
});

test('capture and restore count active article links while a collapsed byline is still leaving', () => {
  const parkedReader = document.createElement('div');
  parkedReader.setAttribute('inert', '');
  parkedReader.innerHTML = `<article>
    <a href="/author/1">First author</a>
    <div inert><a href="/author/7">Leaving author</a></div>
    <div aria-hidden="true"><a href="/institution/3">Leaving institution</a></div>
    <a href="/institution/1">First institution</a>
    <a href="/paper/2">Body link</a>
  </article>`;
  const article = parkedReader.querySelector('article')!;
  assert.deepEqual(readerLinks(article).map(link => link.getAttribute('href')),
    ['/author/1', '/institution/1', '/paper/2'], 'the parked reader ancestor does not hide the article links from restoration');
  const bodyLink = article.querySelector<HTMLAnchorElement>('a[href="/paper/2"]')!;
  const savedLink = readerLinks(article).indexOf(bodyLink);
  article.querySelectorAll('[inert], [aria-hidden="true"]').forEach(hidden => hidden.remove());
  assert.equal(readerLinks(article)[savedLink], bodyLink, 'the saved index remains correct after exiting anchors unmount');
});
