import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { paperLegacyAdapter, type Paper } from '../../models/paper.ts';

const ROW = 40;
const LIST_ROW = 36;
const LIST_ROOM = 384;

/** The authors of a card on screen: the line under its title and the box beside its abstract, with rows of 40px and a head of 50px. */
async function authors(t: TestContext, count = 12) {
  const { IntersectionObserver: RealIntersection, ResizeObserver: RealResize, getComputedStyle: realStyle, fetch: realFetch } = globalThis;
  const height = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'offsetHeight')!;
  const width = Object.getOwnPropertyDescriptor(window.Element.prototype, 'clientWidth')!;
  const asked: string[] = [];
  let resize!: (room: number) => void;
  // Everything that asks whether it is in view hears that it is.
  globalThis.IntersectionObserver = class extends RealIntersection {
    constructor(callback: IntersectionObserverCallback) {
      super(callback);
      this.observe = target => {
        const rect = target.getBoundingClientRect();
        callback([{ target, isIntersecting: true, intersectionRatio: 1, time: 0, boundingClientRect: rect, intersectionRect: rect, rootBounds: null }], this);
      };
    }
  };
  globalThis.ResizeObserver = class extends RealResize {
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      this.observe = target => {
        if (!target.matches('.dpc-authors-room')) return;
        resize = room => callback([{ target, contentRect: new window.DOMRect(0, 0, 300, room), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }], this);
      };
    }
  };
  globalThis.fetch = input => {
    asked.push(input instanceof Request ? input.url : String(input));
    return Promise.reject(new TypeError('Offline'));
  };
  Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) {
    if (this.matches('li')) return ROW;
    return (this.matches('ul') ? 0 : 50) + this.querySelectorAll('li').length * ROW;
  } });
  Object.defineProperty(window.Element.prototype, 'clientWidth', { configurable: true, get: () => 300 });
  // jsdom has no layout: the open list is a column of 36px rows in a room of 384px.
  Object.assign(globalThis, { getComputedStyle: (element: Element) => {
    const style = realStyle(element);
    return element.parentElement?.matches('.dpc-authors-scroll')
      ? new Proxy(style, { get: (target, key) => (key === 'gridAutoRows' ? `${LIST_ROW}px` : Reflect.get(target, key) as unknown) }) : style;
  } });
  const box = window.Element.prototype.getBoundingClientRect;
  t.mock.method(window.Element.prototype, 'getBoundingClientRect', function rect(this: Element) {
    if (this.matches('.dpc-authors-scroll')) return new window.DOMRect(0, 0, 300, LIST_ROOM);
    if (this.parentElement?.matches('.dpc-authors-scroll')) return new window.DOMRect(0, -this.parentElement.scrollTop, 300, LIST_ROW * count);
    return box.call(this);
  });
  const app = await startAppModules();
  t.after(async () => {
    cleanup();
    Object.assign(globalThis, { IntersectionObserver: RealIntersection, ResizeObserver: RealResize, getComputedStyle: realStyle, fetch: realFetch });
    Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', height);
    Object.defineProperty(window.Element.prototype, 'clientWidth', width);
    await app.close();
  });
  // Typed by what it is given: its own types would bring the whole card into the tests' project.
  type Credits = { paper: Paper; publicMode: boolean; onOpen: () => void; visible: boolean };
  const { DesktopAuthors, DesktopByline } = await app.load<{
    DesktopByline: (props: Credits) => ReactNode;
    DesktopAuthors: (props: Credits & { heading: 'h3' }) => ReactNode;
  }>('/src/components/feed/desktop-authors');
  const opened = t.mock.fn();
  const credits = {
    publicMode: false, onOpen: () => { opened(); },
    paper: paperLegacyAdapter({ id: '2611.00024', title: 'Optical signals',
      authors: Array.from({ length: count }, (_, index) => ({ name: `Author ${index + 1}`, id: `https://openalex.org/A${index + 1}` })) }),
  };
  const Address = () => createElement('output', null, useLocation().pathname);
  const tree = (visible: boolean) => createElement(MemoryRouter, null,
    createElement(DesktopByline, { ...credits, visible }),
    createElement(DesktopAuthors, { ...credits, heading: 'h3', visible }),
    createElement(Address));
  const view = render(tree(true));
  return {
    asked, opened,
    /** Gives the box this many pixels of the column. */
    resize: (room: number) => act(() => resize(room)),
    show: (visible: boolean) => view.rerender(tree(visible)),
    rows: () => [...screen.getByRole('heading', { name: /^Authors/ }).nextElementSibling!.children].map(row => row.textContent),
    all: () => screen.getByRole('button', { name: /^Show all/ }),
    async open() {
      fireEvent.click(screen.getByRole('button', { name: /^Show all/ }));
      return within(await screen.findByRole('dialog', { name: /^Authors/ }));
    },
    address: () => screen.getByRole('status').textContent,
  };
}

test('the box has the names that fit whole and a last row for the others', async t => {
  const { resize, rows, all } = await authors(t);
  resize(269);
  assert.deepEqual(rows(), ['Author 1', 'Author 2', 'Author 3', 'Author 4', 'Show all 12']);
  resize(170);
  assert.deepEqual(rows(), ['Author 1', 'Author 2', 'Show all 12']);
  const box = all().closest('.dpc-authors')!;
  assert.ok(!box.hasAttribute('data-short'));
  resize(0);
  assert.ok(box.hasAttribute('data-short'), 'with no room it is out of sight, and out of the way of Tab');
  resize(269);
  assert.ok(!box.hasAttribute('data-short'));
});

test('the names on a card look up nobody, and the open list looks up its authors', async t => {
  const { asked, open } = await authors(t);
  assert.deepEqual(asked, []);
  await open();
  await waitFor(() => assert.ok(asked.length > 0));
});

test('an author opens from the line, the box and the list, and each one is reported', async t => {
  const { opened, open, address, all } = await authors(t);
  const [line, box] = screen.getAllByRole('link', { name: 'Author 1' });
  fireEvent.click(line);
  assert.equal(opened.mock.callCount(), 1);
  fireEvent.click(box);
  assert.equal(opened.mock.callCount(), 2);
  fireEvent.click((await open()).getByRole('link', { name: 'Author 9' }));
  assert.equal(opened.mock.callCount(), 3);
  assert.match(address(), /A9$/);
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')), { timeout: 3_000 });
  assert.ok(document.activeElement !== all(), 'the focus goes with the reader');
});

test('the list leaves the screen with its card and does not take the focus back', async t => {
  const { show, open, all } = await authors(t);
  assert.equal((await open()).getAllByRole('link').length, 12);
  show(false);
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')), { timeout: 3_000 });
  assert.ok(document.activeElement !== all(), 'the focus would pull the feed back to the card');
});

test('a list of hundreds of authors has every row in view wherever it is scrolled', async t => {
  const { open } = await authors(t, 300);
  const list = await open();
  const scroller = document.querySelector('.dpc-authors-scroll')!;
  for (const top of [0, 35, 36, 5_000, LIST_ROW * 300 - LIST_ROOM, 0]) {
    scroller.scrollTop = top;
    fireEvent.scroll(scroller);
    const names = list.getAllByRole('link').map(link => link.textContent);
    const inView = Array.from({ length: Math.ceil((top + LIST_ROOM) / LIST_ROW) - Math.floor(top / LIST_ROW) }, (_, row) => `Author ${Math.floor(top / LIST_ROW) + row + 1}`);
    assert.deepEqual(inView.filter(name => !names.some(shown => shown?.endsWith(name))), [], `at ${top}px`);
    assert.ok(names.length < 60, 'and few of the others');
  }
});
