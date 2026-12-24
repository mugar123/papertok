import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { loadReadAloudForms } from '../../../tests/dom/component-modules.ts';

test('paused forms stop drawing, wake on a press or resize, and respect theme and motion changes', async (t) => {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Forms, close } = await loadReadAloudForms();
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  let now = 0;
  let draws = 0;
  let smallestRadius = Infinity;
  const colours: string[] = [];
  const originalTheme = document.documentElement.getAttribute('data-theme');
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
    fillStyle: '',
    clearRect() {}, beginPath() {}, moveTo() {}, arc(_x: number, _y: number, radius: number) { smallestRadius = Math.min(smallestRadius, radius); }, fill() { colours.push(this.fillStyle); },
    drawImage() { draws += 1; },
  }));
  const frame = (delay = 0) => {
    now += 100;
    const pending = [...frames.values()];
    frames.clear();
    act(() => { for (const callback of pending) callback(now - delay); });
  };
  const settle = () => { for (let i = 0; i < 40; i++) frame(); };
  try {
    const view = render(createElement(Forms, { playing: false, loading: false }));
    let size = 0;
    for (const canvas of view.container.querySelectorAll('canvas')) {
      Object.defineProperty(canvas, 'clientWidth', { configurable: true, get: () => size });
      canvas.style.setProperty('--podcast-mesh', '#aaa');
      for (const colour of ['from', 'via', 'to']) canvas.style.setProperty(`--podcast-visual-${colour}`, '#fff');
    }
    frame();
    assert.equal(draws, 0, 'an empty canvas cannot be copied to the glow layer');
    assert.equal(frames.size, 0, 'a collapsed visual waits for its next resize');
    size = 300;
    now += 1000;
    act(resize);
    // A slow frame can already have its timestamp when a new tab wakes
    // the canvas. Running the morph backwards ejects dots past the camera.
    frame(550);
    assert.ok(smallestRadius > 0 && smallestRadius < Infinity, 'all visible dots have a positive radius');
    for (const canvas of view.container.querySelectorAll('canvas')) {
      assert.equal(canvas.height, canvas.width, 'the first render is square even at the default canvas width');
    }
    size = 180;
    act(resize);
    settle();
    assert.ok(draws > 0, 'the paused form is drawn');
    assert.equal(frames.size, 0, 'a settled paused form schedules no more work');
    for (const canvas of view.container.querySelectorAll('canvas')) {
      for (const colour of ['from', 'via', 'to']) canvas.style.setProperty(`--podcast-visual-${colour}`, '#123456');
    }
    colours.length = 0;
    await act(async () => { document.documentElement.setAttribute('data-theme', 'dark'); });
    frame();
    assert.deepEqual(colours, ['#123456', '#123456', '#123456'], 'a paused canvas paints the new theme');
    settle();
    assert.equal(frames.size, 0, 'a theme change does not leave the paused animation running');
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
    view.rerender(createElement(Forms, { playing: false, loading: false }));
    frame();
    for (const canvas of view.container.querySelectorAll('canvas')) {
      for (const colour of ['from', 'via', 'to']) canvas.style.setProperty(`--podcast-visual-${colour}`, '#abcdef');
    }
    colours.length = 0;
    await act(async () => { document.documentElement.setAttribute('data-theme', 'light'); });
    frame();
    assert.deepEqual(colours, ['#abcdef', '#abcdef', '#abcdef'], 'reduced-motion canvases also repaint their theme');
    assert.equal(frames.size, 0);
    view.unmount();
    await act(async () => { document.documentElement.setAttribute('data-theme', 'dark'); });
    assert.equal(frames.size, 0, 'unmounted canvases stop observing theme changes');
  } finally {
    cleanup();
    globalThis.ResizeObserver = originalObserver;
    if (originalTheme === null) document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', originalTheme);
    await close();
  }
});
