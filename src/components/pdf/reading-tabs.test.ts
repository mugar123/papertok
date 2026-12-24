import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useState } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { loadReadingTabs } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

async function readingTabs(t: TestContext, visible: boolean) {
  const { ReadingTabs, close } = await loadReadingTabs();
  const sizes: Record<string, { width: number; left: number }> = {
    paper: { width: 80, left: 4 }, listen: { width: 90, left: 88 }, summary: { width: 130, left: 182 },
  };
  let shown = visible;
  t.mock.getter(HTMLElement.prototype, 'offsetWidth', function (this: HTMLElement) {
    return shown ? (sizes[this.dataset.view ?? '']?.width ?? 0) : 0;
  });
  t.mock.getter(HTMLElement.prototype, 'offsetLeft', function (this: HTMLElement) {
    return shown ? (sizes[this.dataset.view ?? '']?.left ?? 0) : 0;
  });
  const observers = new Map<ResizeObserver, { callback: ResizeObserverCallback; targets: Set<Element> }>();
  const originalObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class implements ResizeObserver {
    targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) { observers.set(this, { callback, targets: this.targets }); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  };
  t.after(() => { globalThis.ResizeObserver = originalObserver; });
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
  t.mock.method(globalThis, 'cancelAnimationFrame', (frame: number) => { frames.delete(frame); });
  const views = ['paper', 'listen', 'summary'] as const;
  const changes: { view: string; keyboard: boolean }[] = [];
  function Reader() {
    const [current, setCurrent] = useState<'paper' | 'listen' | 'summary'>('paper');
    return createElement(ReadingTabs, { current, views, onChange: (next, by) => { changes.push({ view: next, keyboard: by.keyboard }); if (next !== 'source') setCurrent(next); } });
  }
  const view = render(createElement(Reader));
  t.after(async () => { cleanup(); await close(); });
  const group = view.getByRole('group', { name: 'How to read this paper' });
  const chip = view.container.querySelector<HTMLElement>('.rd-reading-chip');
  assert.ok(chip);
  return {
    ...view, chip, group, sizes, changes,
    show() { shown = true; },
    resize() {
      act(() => {
        for (const [observer, { callback, targets }] of observers) {
          if ([...targets].some(target => target === group || group.contains(target))) callback([], observer);
        }
      });
    },
    frame() {
      const callbacks = [...frames.values()];
      frames.clear();
      act(() => { callbacks.forEach(callback => callback(performance.now())); });
    },
    observing() { return [...observers.values()].some(({ targets }) => targets.size > 0); },
  };
}

test('the desktop reader leaves the first measurement to layout and keeps Paper selected in the meantime', async t => {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const view = await readingTabs(t, true);
  assert.equal(view.chip.style.transform, '');
  assert.equal(view.group.querySelector('[data-view="paper"]')?.getAttribute('aria-pressed'), 'true');
  view.resize();
  assert.equal(view.chip.hasAttribute('data-instant'), true);
  assert.equal(view.chip.style.transform, 'translateX(4px) scaleX(0.8)');
  assert.equal(view.group.hasAttribute('data-placed'), true);
});

test('the selected reading chip appears when a hidden reader becomes visible without switching tabs', async t => {
  const view = await readingTabs(t, false);
  view.frame();
  const paper = view.getByRole('button', { name: 'Paper' });
  assert.equal(paper.getAttribute('aria-pressed'), 'true');
  assert.equal(view.group.hasAttribute('data-placed'), false, 'the selected button keeps its own background until the chip can be measured');
  view.show();
  view.resize();
  view.frame();
  assert.equal(view.chip.style.transform, 'translateX(4px) scaleX(0.8)');
  assert.equal(view.group.hasAttribute('data-placed'), true);
  assert.equal(paper.getAttribute('aria-pressed'), 'true');
});

test('the reading chip follows tab changes and subsequent font or layout changes', async t => {
  const view = await readingTabs(t, true);
  view.frame();
  const listen = view.getByRole('button', { name: 'Listen' });
  fireEvent.click(listen);
  assert.equal(listen.getAttribute('aria-pressed'), 'true');
  assert.equal(view.chip.style.transform, 'translateX(88px) scaleX(0.9)');
  view.sizes.listen = { width: 105, left: 95 };
  view.resize();
  assert.equal(view.chip.style.transform, 'translateX(95px) scaleX(1.05)');
  view.unmount();
  assert.equal(view.observing(), false, 'closed readers release their observers');
});

test('a switch made from the keyboard places the chip at once and says so; a click slides it', async t => {
  const view = await readingTabs(t, true);
  view.frame();
  const listen = view.getByRole('button', { name: 'Listen' });
  fireEvent.keyDown(listen, { key: 'Enter' });
  fireEvent.click(listen);
  assert.deepEqual(view.changes.at(-1), { view: 'listen', keyboard: true });
  assert.equal(view.chip.hasAttribute('data-instant'), true, 'the chip lands without its slide');
  view.frame();
  assert.equal(view.chip.hasAttribute('data-instant'), false, 'the next move may slide again');
  const paper = view.getByRole('button', { name: 'Paper' });
  fireEvent.pointerDown(paper);
  fireEvent.click(paper);
  assert.deepEqual(view.changes.at(-1), { view: 'paper', keyboard: false });
  assert.equal(view.chip.hasAttribute('data-instant'), false);
});
