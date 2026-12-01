import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { loadReadAloudForms } from '../../../tests/dom/component-modules.ts';

test('paused forms stop drawing, wake on a press or resize, and respect motion changes', async (t) => {
  const { Forms, close } = await loadReadAloudForms();
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  let now = 0;
  let draws = 0;
  let resize = () => {};
  let motionChanged = () => {};
  const motion = { ...window.matchMedia('(prefers-reduced-motion: reduce)'), matches: false };
  t.mock.method(window, 'matchMedia', () => motion);
  t.mock.method(motion, 'addEventListener', (_event: string, callback: () => void) => { motionChanged = callback; });
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++id, callback); return id; });
  t.mock.method(globalThis, 'cancelAnimationFrame', (key: number) => { frames.delete(key); });
  t.mock.method(performance, 'now', () => now);
  const originalObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) { resize = () => callback([], this); }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({
    clearRect() {}, beginPath() {}, moveTo() {}, arc() {}, fill() {},
    drawImage() { draws += 1; },
  }));
  const frame = () => {
    now += 100;
    const pending = [...frames.values()];
    frames.clear();
    act(() => { for (const callback of pending) callback(now); });
  };
  const settle = () => { for (let i = 0; i < 40; i++) frame(); };
  try {
    const view = render(createElement(Forms, { playing: false, loading: false }));
    for (const canvas of view.container.querySelectorAll('canvas')) {
      canvas.style.setProperty('--podcast-mesh', '#aaa');
      for (const colour of ['from', 'via', 'to']) canvas.style.setProperty(`--podcast-visual-${colour}`, '#fff');
    }
    settle();
    assert.ok(draws > 0, 'the paused form is drawn');
    assert.equal(frames.size, 0, 'a settled paused form schedules no more work');
    const before = draws;
    fireEvent.click(view.getByRole('button', { name: 'Show the next form' }));
    frame();
    assert.ok(draws > before, 'a press wakes the paused visual');
    settle();
    act(resize);
    frame();
    assert.ok(frames.size > 0, 'resizing redraws the canvas');
    view.rerender(createElement(Forms, { playing: true, loading: false }));
    settle();
    assert.equal(frames.size, 1, 'playback continues animating');
    motion.matches = true;
    act(motionChanged);
    frame();
    assert.equal(frames.size, 0, 'reduced motion draws a static form during playback');
    fireEvent.click(view.getByRole('button', { name: 'Show the next form' }));
    const still = draws;
    frame();
    assert.equal(draws, still + 1, 'a reduced-motion press draws the new form once');
    view.unmount();
    assert.equal(frames.size, 0);
  } finally {
    cleanup();
    globalThis.ResizeObserver = originalObserver;
    await close();
  }
});
