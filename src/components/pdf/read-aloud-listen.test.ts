import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadReadAloudListen } from '../../../tests/dom/component-modules.ts';

test('after a jump the line holds the place asked for until the voice reports it is there', async () => {
  const { ReadAloudListen, close } = await loadReadAloudListen();
  try {
    const chapters = [{ number: '1', title: 'Method', start: 0, end: 200 }];
    const timeline = { passages: [{ start: 0, end: 100 }, { start: 100, end: 200 }], chapters, duration: 200 };
    const queue = [{ passage: 'p0', utterances: ['First.'] }, { passage: 'p1', utterances: ['Second.'] }];
    const seeks: number[] = [];
    const player = (position: number) => ({
      timeline, startup: { start: 0, ready: 2, total: 2, failed: false }, buffering: false, paragraph: null, position,
      playing: false, speed: 1, timings: {}, live: () => ({ seconds: null, fraction: 0 }), setSpeed() {},
      seek: (seconds: number) => { seeks.push(seconds); },
    });
    const tab = (position: number) => createElement(ReadAloudListen, { title: 'Paper', queue, player: player(position), onPlayPause() {} });
    const view = render(tab(10));
    const line = screen.getByRole<HTMLInputElement>('slider', { name: 'Position in the paper' });

    fireEvent.change(line, { target: { value: '150' } });
    fireEvent.blur(line);
    assert.deepEqual(seeks, [150]);
    view.rerender(tab(10));
    assert.equal(line.value, '150', 'the voice still says where it was: the line stays where it was sent');

    view.rerender(tab(150.4));
    view.rerender(tab(160));
    assert.equal(line.value, '160', 'once the voice is there, the line follows it again');
  } finally {
    cleanup();
    await close();
  }
});

test('captions sample a paused or sought position once and resume following playback', async (t) => {
  const { ReadAloudListen, close } = await loadReadAloudListen();
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  let samples = 0;
  let fraction = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++id, callback); return id; });
  t.mock.method(globalThis, 'cancelAnimationFrame', (key: number) => { frames.delete(key); });
  const live = () => { samples += 1; return { seconds: null, fraction }; };
  const queue = [{ passage: 'p0', utterances: ['First sentence.', 'Second sentence.'] }];
  const timeline = { passages: [{ start: 0, end: 100 }], chapters: [{ number: '1', title: 'Method', start: 0, end: 100 }], duration: 100 };
  const tab = (playing: boolean, position = 0, currentVoice = live) => createElement(ReadAloudListen, {
    title: 'Paper', queue,
    player: { timeline, startup: { start: 0, ready: 1, total: 1, failed: false }, buffering: false, paragraph: 0, position,
      playing, speed: 1, timings: {}, live: currentVoice, setSpeed() {}, seek() {} },
    onPlayPause() {},
  });
  const frame = async () => {
    const pending = [...frames.values()];
    frames.clear();
    await act(async () => { for (const callback of pending) callback(performance.now()); });
  };
  try {
    const view = render(tab(false));
    await frame();
    const paused = samples;
    await frame();
    assert.equal(samples, paused, 'paused captions do not poll the voice');
    assert.match(view.container.querySelector('.rd-podcast-piece')?.textContent ?? '', /First sentence/);
    view.rerender(tab(true));
    await frame();
    fraction = 0.75;
    await frame();
    assert.ok(samples > paused);
    assert.match(view.container.querySelector('.rd-podcast-piece')?.textContent ?? '', /Second sentence/);
    view.rerender(tab(false, 75));
    await frame();
    const stopped = samples;
    await frame();
    assert.equal(samples, stopped);
    fraction = 0;
    view.rerender(tab(false, 0, () => live()));
    await frame();
    assert.match(view.container.querySelector('.rd-podcast-piece')?.textContent ?? '', /First sentence/);
    const sought = samples;
    await frame();
    assert.equal(samples, sought, 'a paused seek updates the caption without restarting polling');
  } finally {
    cleanup();
    await close();
  }
});
