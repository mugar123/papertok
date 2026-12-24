import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareReaderSlide } from './reader-panel-motion.ts';

test('the paper and dock use independent transforms while the sidebar preserves the chat slide', t => {
  const media = window.matchMedia('screen');
  t.mock.method(window, 'matchMedia', () => media);
  const stage = document.body.appendChild(document.createElement('div'));
  t.after(() => stage.remove());
  const scroll = stage.appendChild(document.createElement('div'));
  scroll.className = 'ft-scroll';
  const article = scroll.appendChild(document.createElement('article'));
  article.className = 'ft-article';
  const dock = stage.appendChild(document.createElement('div'));
  dock.className = 'pdf-dock-root';
  const chat = stage.appendChild(document.createElement('aside'));
  chat.className = 'ag-panel';
  let shift = 0;
  const draws: [string, string, CompositeOperation | undefined][] = [];
  for (const element of [article, scroll, dock, chat]) {
    element.getBoundingClientRect = () => new window.DOMRect(400 + shift, 0, 320, 820);
    Object.defineProperty(element, 'animate', { value: (frames: Keyframe[], timing: KeyframeAnimationOptions) => {
      draws.push([element.className, String(frames[0].transform), timing.composite]);
      return { cancel() {} };
    } });
  }
  const open = prepareReaderSlide(stage, 'agent');
  shift = -192;
  open(true, false)?.();
  assert.deepEqual(draws, [
    ['ft-scroll', 'translateX(192px) scaleX(1)', 'replace'],
    ['pdf-dock-root', 'translateX(192px) scaleX(1)', 'replace'],
  ]);
  draws.length = 0;
  const fold = prepareReaderSlide(stage, 'sidebar');
  shift -= 108;
  fold(false, false)?.();
  assert.deepEqual(draws.map(([name, , mode]) => [name, mode]), [
    ['ft-scroll', 'replace'], ['pdf-dock-root', 'replace'], ['ag-panel', 'add'],
  ]);
});

test('a cancelled slide cannot reveal the thumb while its replacement still moves the paper', async t => {
  const media = window.matchMedia('screen');
  t.mock.method(window, 'matchMedia', () => media);
  const stage = document.body.appendChild(document.createElement('div'));
  t.after(() => stage.remove());
  const scroll = stage.appendChild(document.createElement('div'));
  scroll.className = 'ft-scroll';
  const article = scroll.appendChild(document.createElement('article'));
  article.className = 'ft-article';
  let x = 440;
  article.getBoundingClientRect = () => new window.DOMRect(x, 0, 640, 820);
  const done: (() => void)[] = [];
  Object.defineProperty(scroll, 'animate', { value: () => {
    let cancel!: () => void;
    const finished = new Promise<void>((resolve, reject) => {
      done.push(resolve);
      cancel = () => reject(new DOMException('Slide reversed', 'AbortError'));
    });
    return { finished, cancel };
  } });
  const open = prepareReaderSlide(stage, 'agent');
  x -= 192;
  const stop = open(true, false);
  assert.ok(scroll.hasAttribute('data-column-slide'));
  const close = prepareReaderSlide(stage, 'agent');
  stop?.();
  x += 192;
  close(false, false);
  await Promise.resolve();
  assert.ok(scroll.hasAttribute('data-column-slide'));
  done[1]();
  await Promise.resolve();
  assert.ok(!scroll.hasAttribute('data-column-slide'));
  const shortcut = prepareReaderSlide(stage, 'agent');
  x -= 192;
  shortcut(true, true);
  assert.ok(!scroll.hasAttribute('data-column-slide'));
  assert.equal(done.length, 2);
});

for (const action of ['reverse', 'close', 'late', 'leaving'] as const) {
  test(`only one inspector paints the shared edge and heading on ${action} during an exchange`, t => {
    const media = window.matchMedia('screen');
    t.mock.method(window, 'matchMedia', () => media);
    const stage = document.body.appendChild(document.createElement('div'));
    t.after(() => stage.remove());
    stage.getBoundingClientRect = () => new window.DOMRect(0, 0, 1280, 820);

    // Chat is still sliding in over the space previously used by Notes. The
    // previous animations are cancelled between measuring and committing.
    let exchanging = true;
    const panel = (name: string, width: number, x: number, opacity: number) => {
      const element = stage.appendChild(document.createElement('aside'));
      element.className = name;
      element.style.opacity = String(opacity);
      element.getBoundingClientRect = () => new window.DOMRect(exchanging ? x : 1280 - width, 0, width, 820);
      const drawn: Keyframe[] = [];
      Object.defineProperties(element, {
        getAnimations: { value: () => {
          // A suppressed animation can finish before the visible one.
          if (!exchanging || (action === 'late' && name === 'vn-side')) return [];
          // Also catch a regular CSS close after both buttons were released.
          if (action === 'leaving') return name === 'ag-panel' ? [{ transitionProperty: 'transform' }] : [];
          return [{ id: 'reader-exchange' }];
        } },
        animate: { value: (frames: Keyframe[]) => {
          drawn.push(...frames);
          return { cancel() {} };
        } },
      });
      return { element, drawn };
    };
    const notes = panel('vn-side', 280, 972, 0);
    const chat = panel('ag-panel', 380, 970, 0.73);
    notes.element.setAttribute('data-hidden', '');
    const reverse = action !== 'close';
    if (action === 'late' || action === 'leaving') chat.element.setAttribute('data-hidden', '');
    const move = prepareReaderSlide(stage, reverse ? 'notes' : 'agent');
    exchanging = false;
    notes.element.toggleAttribute('data-hidden', !reverse);
    notes.element.style.opacity = reverse ? '1' : '0';
    chat.element.setAttribute('data-hidden', '');
    chat.element.style.opacity = '0';
    const stop = move(reverse, false);

    assert.deepEqual(notes.drawn.map(frame => [frame.opacity, frame.transform]), [
      [reverse ? 0.73 : 0, 'translateX(-30px)'], [reverse ? 1 : 0, reverse ? 'translateX(0px)' : 'translateX(280px)'],
    ]);
    assert.deepEqual(chat.drawn.map(frame => [frame.opacity, frame.transform]), [
      [reverse ? 0 : 0.73, 'translateX(70px)'], [0, reverse ? 'translateX(100px)' : 'translateX(380px)'],
    ]);
    assert.ok((reverse ? chat : notes).drawn.every(frame => frame.visibility === 'hidden'));
    assert.ok((reverse ? notes : chat).drawn.every(frame => frame.visibility === 'visible'));
    if (reverse) assert.equal(notes.drawn[0].boxShadow, '30px 0 var(--inspector)');
    stop?.();
  });
}
