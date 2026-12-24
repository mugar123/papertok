import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { loadVersionSwitch } from '../../../tests/dom/component-modules.ts';

type Version = 'original' | 'edited';
type Props = { shown: Version; pending?: Version | null; instant: boolean; hidden: boolean; onChoose: (version: Version, by: { keyboard: boolean }) => void };

const ON_ORIGINAL = 'translateX(4px) scaleX(0.6)';
const ON_EDITED = 'translateX(68px) scaleX(0.8)';

/**
 * The switch with Original 60px wide at 4px and My version 80px wide at 68px, frames and timers that
 * advance only when the test says, and a log of each place the chip is put: a jump is made with the
 * chip's transition off (`data-instant`), a slide with it on.
 */
async function versionSwitch(t: TestContext, initial: Partial<Props> & { visible?: boolean; reduced?: boolean } = {}) {
  const matchMedia = window.matchMedia.bind(window);
  t.mock.method(window, 'matchMedia', (media: string) => ({ ...matchMedia(media), matches: media.includes('prefers-reduced-motion') && Boolean(initial.reduced) }));
  const { VersionSwitch, close } = await loadVersionSwitch();
  const sizes: Record<string, { left: number; width: number }> = { original: { left: 4, width: 60 }, edited: { left: 68, width: 80 } };
  let visible = initial.visible ?? true;
  t.mock.getter(HTMLElement.prototype, 'offsetWidth', function (this: HTMLElement) { return visible ? sizes[this.dataset.version ?? '']?.width ?? 0 : 0; });
  t.mock.getter(HTMLElement.prototype, 'offsetLeft', function (this: HTMLElement) { return visible ? sizes[this.dataset.version ?? '']?.left ?? 0 : 0; });
  const observers = new Map<ResizeObserver, { callback: ResizeObserverCallback; targets: Set<Element> }>();
  const originalObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class implements ResizeObserver {
    targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) { observers.set(this, { callback, targets: this.targets }); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  };
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
  t.mock.method(globalThis, 'cancelAnimationFrame', (frame: number) => { frames.delete(frame); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const styles = Object.getPrototypeOf(document.body.style) as object;
  const transform = Object.getOwnPropertyDescriptor(styles, 'transform');
  assert.ok(transform?.set);
  const moves: { to: string; slide: boolean }[] = [];
  Object.defineProperty(styles, 'transform', { configurable: true, get: transform.get, set(this: CSSStyleDeclaration, value: string) {
    const chip = document.querySelector<HTMLElement>('.pdf-version-chip');
    if (chip?.style === this) moves.push({ to: value, slide: !chip.hasAttribute('data-instant') });
    transform.set!.call(this, value);
  } });
  t.after(async () => {
    Object.defineProperty(styles, 'transform', transform);
    globalThis.ResizeObserver = originalObserver;
    t.mock.timers.reset();
    cleanup();
    await close();
  });
  const choices: { version: Version; keyboard: boolean }[] = [];
  let props: Props = { shown: 'original', instant: false, hidden: false, onChoose: (version, by) => { choices.push({ version, ...by }); }, ...initial };
  const view = render(createElement(VersionSwitch, props));
  const group = view.getByRole('group', { name: 'Which version' });
  const chip = group.querySelector<HTMLElement>('.pdf-version-chip');
  assert.ok(chip);
  return {
    ...view, group, chip, moves, choices, sizes,
    update(next: Partial<Props>) {
      props = { ...props, ...next };
      view.rerender(createElement(VersionSwitch, props));
    },
    frame() {
      const callbacks = [...frames.values()];
      frames.clear();
      act(() => { callbacks.forEach(callback => callback(performance.now())); });
    },
    show() { visible = true; },
    resize() {
      act(() => {
        for (const [observer, { callback, targets }] of observers) {
          if ([...targets].some(target => target === group || group.contains(target))) callback([], observer);
        }
      });
    },
    pressed: (name: string) => view.getByRole('button', { name }).getAttribute('aria-pressed'),
  };
}

test('the chip appears at once on the version shown, and nowhere else', async t => {
  const view = await versionSwitch(t);
  assert.deepEqual(view.moves, [{ to: ON_ORIGINAL, slide: false }]);
  assert.equal(view.chip.hasAttribute('data-placed'), true, 'measured, it draws the pressed background');
  assert.equal(view.chip.hasAttribute('data-instant'), false, 'its next move may slide');
  assert.equal(view.pressed('Original'), 'true');
  view.frame();
  view.frame();
  assert.equal(view.moves.length, 1);
});

test('a version still being read is busy under its own label, and the chip stays on the one on screen', async t => {
  const view = await versionSwitch(t);
  view.update({ pending: 'edited' });
  const mine = view.getByRole('button', { name: 'My version' });
  assert.equal(mine.getAttribute('aria-busy'), 'true');
  assert.equal(view.pressed('My version'), 'false', 'its document is not on screen yet');
  assert.equal(view.pressed('Original'), 'true');
  view.frame();
  assert.deepEqual(view.moves, [{ to: ON_ORIGINAL, slide: false }], 'the chip has not left Original');
  view.update({ pending: null, shown: 'edited' });
  assert.equal(mine.getAttribute('aria-busy'), null, 'read, it is busy no more');
  assert.equal(view.pressed('My version'), 'true');
});

test('My version arriving with motion as the switch appears starts the chip on Original, then slides it on the first painted frame', async t => {
  const view = await versionSwitch(t, { shown: 'edited', instant: false });
  assert.equal(view.pressed('My version'), 'true', 'the pressed label is the version on screen');
  assert.deepEqual(view.moves, [{ to: ON_ORIGINAL, slide: false }], 'the chip is first drawn on Original');
  view.frame();
  assert.equal(view.moves.length, 1, 'the first frame paints it there');
  view.frame();
  assert.deepEqual(view.moves, [{ to: ON_ORIGINAL, slide: false }, { to: ON_EDITED, slide: true }]);
  assert.equal(view.chip.style.transform, ON_EDITED);
});

test('a switch that appears on My version without motion places the chip there, with no Original first', async t => {
  const view = await versionSwitch(t, { shown: 'edited', instant: true });
  view.frame();
  view.frame();
  assert.deepEqual(view.moves, [{ to: ON_EDITED, slide: false }]);
});

test('reduced motion places the chip with the visible version before the next animation frame', async t => {
  const view = await versionSwitch(t, { reduced: true });
  view.update({ shown: 'edited' });
  assert.equal(view.chip.style.transform, ON_EDITED);
  assert.deepEqual(view.moves.at(-1), { to: ON_EDITED, slide: false });
});

test('a change shown with motion slides the chip on its first painted frame; one shown at once places it at once', async t => {
  const view = await versionSwitch(t);
  view.update({ shown: 'edited' });
  assert.equal(view.chip.style.transform, ON_ORIGINAL, 'the chip waits for the new document to be painted');
  view.frame();
  view.frame();
  assert.deepEqual(view.moves.at(-1), { to: ON_EDITED, slide: true });
  view.update({ shown: 'original', instant: true });
  assert.deepEqual(view.moves.at(-1), { to: ON_ORIGINAL, slide: false }, 'a key or a change without motion lands at once');
  assert.equal(view.moves.length, 3);
  view.frame();
  view.frame();
  assert.equal(view.moves.length, 3);
});

test('a change reversed before it is painted leaves the chip where it was', async t => {
  const view = await versionSwitch(t);
  view.update({ shown: 'edited' });
  view.frame();
  view.update({ shown: 'original' });
  view.frame();
  view.frame();
  assert.deepEqual(view.moves, [{ to: ON_ORIGINAL, slide: false }]);
});

test('a change reversed during the slide slides back rather than jumping', async t => {
  const view = await versionSwitch(t);
  view.update({ shown: 'edited' });
  view.frame();
  view.frame();
  Object.assign(view.chip, { getAnimations: () => [{ playState: 'running' }] });
  view.update({ shown: 'original' });
  assert.deepEqual(view.moves.at(-1), { to: ON_ORIGINAL, slide: true }, 'reverse before another frame travels toward the old target');
  view.frame();
  view.frame();
  assert.deepEqual(view.moves, [{ to: ON_ORIGINAL, slide: false }, { to: ON_EDITED, slide: true }, { to: ON_ORIGINAL, slide: true }]);
});

test('a key pressed while a slide waits lands the chip at once', async t => {
  const view = await versionSwitch(t);
  view.update({ shown: 'edited' });
  view.update({ instant: true });
  assert.deepEqual(view.moves.at(-1), { to: ON_EDITED, slide: false });
  view.frame();
  view.frame();
  assert.equal(view.moves.length, 2, 'the slide it replaced does not run');
});

test('a switch mounted out of sight is placed when it is laid out, at once and on the version shown', async t => {
  const view = await versionSwitch(t, { shown: 'edited', instant: false, visible: false });
  assert.equal(view.chip.hasAttribute('data-placed'), false, 'with nothing measured, the pressed label keeps its own background');
  assert.deepEqual(view.moves, []);
  view.show();
  view.resize();
  view.frame();
  view.frame();
  assert.deepEqual(view.moves, [{ to: ON_EDITED, slide: false }]);
});

test('labels that change width take the chip with them', async t => {
  const view = await versionSwitch(t);
  view.sizes.original = { left: 4, width: 64 };
  view.resize();
  assert.deepEqual(view.moves.at(-1), { to: 'translateX(4px) scaleX(0.64)', slide: true });
});

test('a press reports whether it came from a key, the shown label included, and leaves the pressed label to the version shown', async t => {
  const view = await versionSwitch(t);
  fireEvent.click(view.getByRole('button', { name: 'Original' }), { detail: 0 });
  fireEvent.click(view.getByRole('button', { name: 'My version' }), { detail: 1 });
  assert.deepEqual(view.choices, [{ version: 'original', keyboard: true }, { version: 'edited', keyboard: false }]);
  assert.equal(view.pressed('Original'), 'true', 'My version is pressed only once its document is shown');
  assert.equal(view.pressed('My version'), 'false');
  assert.deepEqual(view.moves, [{ to: ON_ORIGINAL, slide: false }]);
});

test('under another tab the switch keeps its place out of reach, and closing the reader drops a waiting slide', async t => {
  const view = await versionSwitch(t, { hidden: true });
  assert.equal(view.group.hasAttribute('inert'), true);
  assert.equal(view.group.hasAttribute('data-hidden'), true);
  view.update({ shown: 'edited' });
  view.unmount();
  view.frame();
  view.frame();
  assert.equal(view.chip.style.transform, ON_ORIGINAL, 'the slide waiting when the reader closed never runs');
});
