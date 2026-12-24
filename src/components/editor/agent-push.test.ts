import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { prepareReaderSlide } from '../pdf/reader-panel-motion.ts';
import { alignEditorColumns, prepareFileSlide, pushEditor } from './agent-push.ts';

type Travel = { element: HTMLElement; frame: Keyframe; composite?: CompositeOperation; from: string; duration: number; state: 'paused' | 'running' | 'finished' | 'idle'; finish: () => void };

/**
 * An editor's parts beside an agent's panel, and a stand-in for the browser's animations: each
 * travel records where it starts and how long it takes. The test says where the editor's edge is
 * laid out and where the panel's edge is drawn.
 */
function editor(t: TestContext) {
  const travels: Travel[] = [];
  const drawn = { paneLeft: 0, panelRight: 0, progress: 0 };
  const pane = document.createElement('section');
  const panel = document.createElement('aside');
  pane.getBoundingClientRect = () => new window.DOMRect(drawn.paneLeft, 0, 1000, 600);
  panel.getBoundingClientRect = () => new window.DOMRect(drawn.panelRight - 400, 0, 400, 600);
  pane.innerHTML = '<div class="le-bar-start"></div><div class="le-bar-title"></div><div class="le-bar-end"></div>'
    + '<div class="le-files-col"></div><div class="le-resizer" data-side="start"></div><div class="le-source-column"></div>'
    + '<div class="le-resizer" data-side="end"></div><div class="le-preview-col"></div><p class="le-foot-line"></p>';
  document.body.append(pane);
  // The test DOM has no Web Animations: this is the part of them the travel uses.
  Object.defineProperty(window.HTMLElement.prototype, 'animate', { configurable: true, value: function animate(this: HTMLElement, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    let settle = () => {};
    const travel: Travel = { element: this, frame: keyframes[0], composite: options.composite, from: String(keyframes[0].transform), duration: Number(options.duration), state: 'running', finish: () => { travel.state = 'finished'; settle(); } };
    travels.push(travel);
    let startTime = 0;
    const animation = {
      id: options.id,
      get startTime() { return startTime; },
      set startTime(time: number) { startTime = time; travel.state = 'running'; },
      effect: {
        getTiming: () => options,
        updateTiming: ({ duration }: { duration: number }) => { travel.duration = duration; options.duration = duration; },
        getComputedTiming: () => ({ progress: drawn.progress }),
      },
      get playState() { return travel.state; },
      pause() { travel.state = 'paused'; },
      play() { travel.state = 'running'; },
      cancel() { travel.state = 'idle'; settle(); },
      finished: new Promise<void>(resolve => { settle = resolve; }),
    };
    const previous = this.getAnimations?.() ?? [];
    Object.defineProperty(this, 'getAnimations', { configurable: true, value: () => [...previous, animation] });
    return animation;
  } });
  t.after(() => {
    pane.remove();
    Reflect.deleteProperty(window.HTMLElement.prototype, 'animate');
  });
  const offset = (part: Element) => travels.filter(move => move.state === 'running' && move.element === part)
    .reduce((sum, move) => sum + Number(move.from.match(/translateX\((-?[\d.]+)px\)/)?.[1] ?? 0), 0);
  return { pane, panel, travels, drawn, offset };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 0));
const names = (travels: Travel[]) => travels.map(travel => travel.element.className || travel.element.dataset.side).sort();

test('as the panel opens, what stands at the editor’s left travels from the panel’s edge, and what keeps its place does not', async t => {
  const { pane, panel, travels, drawn } = editor(t);
  // Laid out beside the panel's column, while the panel is still drawn off the stage.
  Object.assign(drawn, { paneLeft: 400, panelRight: 0 });
  const push = pushEditor(pane, panel, 400, true, null);
  assert.deepEqual(names(travels), ['le-bar-start', 'le-bar-title', 'le-files-col', 'le-foot-line', 'le-resizer', 'le-source-column']);
  assert.equal(travels.every(travel => travel.from === 'translateX(-400px)' && travel.duration === 240), true);
  assert.equal(travels.find(travel => travel.element.className === 'le-resizer')?.element.dataset.side, 'start', 'the preview’s edge stays');
  assert.equal(pane.dataset.agentTravel, 'in');
  assert.equal(travels.every(travel => travel.state === 'paused'), true, 'it keeps the look it had until a frame is drawn');
  travels.forEach(travel => travel.finish());
  await settled();
  assert.equal(pane.dataset.agentTravel, undefined, 'arrived, nothing is drawn outside its column');
  assert.equal(push?.travelling(), false);
});

test('closing is the panel’s shorter slide, from the other side', t => {
  const { pane, panel, travels, drawn } = editor(t);
  Object.assign(drawn, { paneLeft: 0, panelRight: 400 });
  pushEditor(pane, panel, -400, false, null);
  assert.equal(travels.every(travel => travel.from === 'translateX(400px)' && travel.duration === 200), true);
  assert.equal(pane.dataset.agentTravel, 'out');
});

for (const property of ['transform', '--le-chat-offset']) {
  test(`a shortened ${property} transition keeps the preview and its column on the same clock`, t => {
    const { pane, panel, drawn, travels } = editor(t);
    Object.assign(drawn, { paneLeft: 0, panelRight: 1664 });
    const push = pushEditor(pane, panel, -400, true, null, 'right');
    alignEditorColumns(pane, { width: 1400, files: 232, preview: 410 }, { width: 1000, files: 232, preview: 340 }, push);
    const preview = pane.querySelector('.le-preview-col')!;
    const drawer = {
      transitionProperty: property, playState: 'running', startTime: 260,
      effect: { getTiming: () => ({ duration: 123 }) },
    };
    Object.defineProperty(panel, 'getAnimations', { configurable: true, value: () => [drawer] });
    const run = (propertyName: string) => panel.dispatchEvent(Object.assign(new window.Event('transitionrun'), { propertyName }));
    run('opacity');
    assert.ok(travels.every(move => move.state === 'paused'));
    run(property);
    assert.deepEqual(preview.getAnimations().map(move => move.startTime), [260, 260]);
    assert.ok(travels.every(move => move.duration === 123 && move.state === 'running'));
    push?.stop();
    drawer.startTime = 400;
    run(property);
    assert.ok(travels.every(move => move.state === 'idle'), 'a later transition cannot revive the cancelled trip');
  });
}

test('the preview waits for a pending compositor clock before changing the grid', async t => {
  const { pane, panel, drawn, travels } = editor(t);
  Object.assign(drawn, { paneLeft: 48, panelRight: 1832 });
  let start = () => {};
  const ready = new Promise<void>(resolve => { start = resolve; });
  const drawer = { transitionProperty: 'transform', playState: 'running', startTime: null as number | null, ready };
  Object.defineProperty(panel, 'getAnimations', { configurable: true, value: () => [drawer] });
  const push = pushEditor(pane, panel, -384, true, null, 'right');
  alignEditorColumns(pane, { width: 1208, files: 232, preview: 440 }, { width: 824, files: 176, preview: 280 }, push);
  panel.dispatchEvent(Object.assign(new window.Event('transitionrun'), { propertyName: 'transform' }));
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  assert.ok(travels.every(move => move.state === 'paused'), 'no margin can get ahead of the sliding panel');
  drawer.startTime = 320;
  start();
  await settled();
  assert.ok(travels.every(move => move.state === 'running'));
  assert.ok(pane.querySelector('.le-preview-col')!.getAnimations().every(move => move.startTime === 320));
  push?.stop();
});

test('the preview, the handles and the project keep their starting position until the drawer clock begins', t => {
  const { pane, panel, drawn } = editor(t);
  Object.assign(drawn, { paneLeft: 432, panelRight: 1448 });
  const push = pushEditor(pane, panel, 384, false, null, 'right');
  alignEditorColumns(pane, { width: 824, files: 176, preview: 280 }, { width: 1208, files: 232, preview: 440 }, push);
  const files = pane.querySelector('.le-files-col')!;
  let hidden = true;
  files.getBoundingClientRect = () => new window.DOMRect(hidden ? -8 : 224, 0, 232, 600);
  const show = prepareFileSlide(pane);
  hidden = false;
  push?.joinFold(show(true));
  const drawer = { transitionProperty: '--le-chat-offset', startTime: 102.428, playState: 'running' };
  Object.defineProperty(panel, 'getAnimations', { configurable: true, value: () => [drawer] });
  panel.dispatchEvent(Object.assign(new window.Event('transitionrun'), { propertyName: drawer.transitionProperty }));
  // At document time 100 the CSS transition is still on its opening frame.
  // Unfilled Web Animations would paint the final grid underneath the drawer.
  const parts = pane.querySelectorAll('.le-preview-col, .le-source-column, .le-resizer, .le-files-col, .le-bar-end');
  for (const part of parts) {
    const moves = part.getAnimations();
    assert.ok(moves.length);
    for (const move of moves) {
      assert.equal(move.startTime, drawer.startTime);
      assert.equal(move.effect?.getTiming().fill, 'backwards', part.className);
    }
  }
  push?.stop();
});

test('a reversed editor drawer and its grid start together even if ready arrives after the closing frame', t => {
  const { pane, panel, drawn, travels } = editor(t);
  const wide = { width: 1208, files: 232, preview: 440 };
  const narrow = { width: 824, files: 176, preview: 280 };
  Object.assign(drawn, { paneLeft: 48, panelRight: 1832 });
  const opening = pushEditor(pane, panel, -384, true, null, 'right');
  alignEditorColumns(pane, wide, narrow, opening);
  const drawer = {
    transitionProperty: '--le-chat-offset', playState: 'running', startTime: null as number | null,
    timeline: { currentTime: 13302.4 }, currentTime: 0, ready: new Promise<void>(() => {}),
    effect: { getTiming: () => ({ duration: 82.61 }) },
  };
  Object.defineProperty(panel, 'getAnimations', { configurable: true, value: () => [drawer] });
  Object.assign(drawn, { paneLeft: 432, panelRight: 1673.38, progress: .413 });
  const closing = pushEditor(pane, panel, 384, false, opening, 'right');
  alignEditorColumns(pane, narrow, wide, closing);

  // The next frame is 83.3 ms later. The CSS transition can already be over
  // before the browser delivers its ready callback.
  assert.equal(drawer.startTime, drawer.timeline.currentTime);
  const moving = travels.filter(move => move.state !== 'idle');
  assert.ok(moving.length > 3);
  assert.ok(moving.every(move => move.state === 'running' && move.duration === 82.61));
  for (const part of pane.querySelectorAll('.le-preview-col, .le-source-column, .le-resizer, .le-bar-end')) {
    const active = part.getAnimations().filter(move => move.playState !== 'idle');
    assert.ok(active.length && active.every(move => move.startTime === drawer.startTime), part.className);
  }
  closing?.stop();
});

test('a pending reversal resets the speculative frame and cannot revive after the next turn', async t => {
  const { pane, panel, drawn, travels } = editor(t);
  const wide = { width: 1208, files: 232, preview: 440 };
  const narrow = { width: 824, files: 176, preview: 280 };
  Object.assign(drawn, { paneLeft: 48, panelRight: 1832 });
  const opening = pushEditor(pane, panel, -384, true, null, 'right');
  alignEditorColumns(pane, wide, narrow, opening);
  Object.assign(drawn, { paneLeft: 432, panelRight: 1544, progress: .75 });
  const closing = pushEditor(pane, panel, 384, false, opening, 'right');
  alignEditorColumns(pane, narrow, wide, closing);
  const preview = pane.querySelector('.le-preview-col')!;
  const moves = preview.getAnimations().filter(move => move.playState === 'running');
  assert.equal(moves.length, 2);
  moves.forEach(move => { move.currentTime = 10; });
  let start = () => {};
  const ready = new Promise<void>(resolve => { start = resolve; });
  const drawer = { transitionProperty: 'transform', playState: 'running', startTime: null as number | null, ready };
  Object.defineProperty(panel, 'getAnimations', { configurable: true, value: () => [drawer] });
  panel.dispatchEvent(Object.assign(new window.Event('transitionrun'), { propertyName: 'transform' }));
  assert.ok(moves.every(move => move.playState === 'paused' && move.currentTime === 0));
  closing?.stop();
  drawer.startTime = 310;
  start();
  await settled();
  assert.ok(travels.every(move => move.state === 'idle'));
});

test('a PDF stays against the right drawer on a half turn without replaying the old fit', t => {
  const { pane, panel, drawn, travels, offset } = editor(t);
  const preview = pane.querySelector('.le-preview-col')!;
  preview.innerHTML = '<div class="le-preview-panels"><div class="le-preview-pages"></div></div>';
  const pages = preview.firstElementChild!;
  const separator = pane.querySelector('.le-resizer[data-side="end"]')!;
  const wide = { width: 1208, files: 232, preview: 440 };
  const narrow = { width: 824, files: 176, preview: 280 };
  const run = () => panel.dispatchEvent(Object.assign(new window.Event('transitionrun'), { propertyName: 'transform' }));
  const drawer = { transitionProperty: 'transform', playState: 'running', startTime: 300 };
  Object.defineProperty(panel, 'getAnimations', { configurable: true, value: () => [drawer] });
  const rightMargins = () => travels.filter(move => move.state === 'running' && move.frame.marginRight)
    .map(move => [move.element.className, move.frame.marginRight]);
  const fits = () => travels.filter(move => move.state === 'running' && move.element === pages).map(move => move.frame.transform);
  const margins = () => travels.filter(move => move.state === 'running' && move.element === preview && move.frame.marginLeft)
    .map(move => move.frame.marginLeft);

  Object.assign(drawn, { paneLeft: 48, panelRight: 1832 });
  const opening = pushEditor(pane, panel, -384, true, null, 'right');
  alignEditorColumns(pane, wide, narrow, opening);
  run();
  assert.equal(offset(preview), 384, 'the right edge starts at the old drawer position');
  assert.equal(offset(separator), 384 - 160, 'only the left edge compensates for the change in width');
  assert.deepEqual(margins(), ['-160px']);
  assert.deepEqual(rightMargins(), [['le-files-col', '-56px'], ['le-source-column', '-168px']]);
  assert.deepEqual(fits(), [], 'the full-height PDF viewport must stay unscaled');

  Object.assign(drawn, { paneLeft: 432, panelRight: 1640, progress: .5 });
  const closing = pushEditor(pane, panel, 384, false, opening, 'right');
  alignEditorColumns(pane, narrow, wide, closing);
  drawer.startTime = 420;
  run();
  assert.equal(offset(preview), -192);
  assert.equal(offset(separator), -192 + 80);
  assert.deepEqual(margins(), ['80px']);
  assert.deepEqual(rightMargins(), [['le-files-col', '28px'], ['le-source-column', '84px']]);
  assert.deepEqual(fits(), [], 'the viewport keeps its height in both directions');
  closing?.stop();
  assert.ok(travels.every(move => move.state === 'idle'));
});

test('the full-width preview below the source never slides off the left edge', t => {
  const { pane, panel, drawn, travels } = editor(t);
  const preview = pane.querySelector('.le-preview-col')!;
  const wide = { width: 766, files: 232, preview: null };
  const narrow = { width: 446, files: 160, preview: null };
  const margin = () => travels.filter(move => move.state !== 'idle' && move.element === preview && move.frame.marginLeft)
    .map(move => move.frame.marginLeft);
  Object.assign(drawn, { paneLeft: 0, panelRight: 1720 });
  const opening = pushEditor(pane, panel, -320, true, null, 'right');
  alignEditorColumns(pane, wide, narrow, opening);
  assert.deepEqual(margin(), ['-320px']);
  Object.assign(drawn, { paneLeft: 320, panelRight: 1560, progress: .5 });
  const closing = pushEditor(pane, panel, 320, false, opening, 'right');
  alignEditorColumns(pane, narrow, wide, closing);
  assert.deepEqual(margin(), ['160px']);
  closing?.stop();
});

test('folding the project resizes both columns but never overrides the preview’s ride with chat', t => {
  const { pane, travels } = editor(t);
  const source = pane.querySelector('.le-source-column')!;
  const preview = pane.querySelector('.le-preview-col')!;
  const separator = pane.querySelector('.le-resizer[data-side="end"]')!;
  let folded = false;
  source.getBoundingClientRect = () => folded ? new window.DOMRect(224, 0, 360, 640) : new window.DOMRect(424, 0, 320, 640);
  preview.getBoundingClientRect = () => folded ? new window.DOMRect(608, 0, 440, 640) : new window.DOMRect(768, 0, 280, 640);
  const fold = prepareFileSlide(pane);
  folded = true;
  fold(false);
  assert.deepEqual(travels.find(move => move.element === source)?.frame, { marginLeft: '200px', marginRight: '-160px' });
  assert.deepEqual(travels.find(move => move.element === preview)?.frame, { marginLeft: '160px' });
  assert.equal(travels.find(move => move.element === separator)?.from, 'translateX(160px)');
  assert.ok(travels.every(move => move.composite === 'add' && move.duration === 200));
});

test('showing the project before chat starts closing waits for space and carries the file handle with it', t => {
  const { pane, panel, drawn, travels } = editor(t);
  const files = pane.querySelector('.le-files-col')!;
  const handle = pane.querySelector('.le-resizer[data-side="start"]')!;
  Object.assign(drawn, { paneLeft: 432, panelRight: 1448 });
  const push = pushEditor(pane, panel, 384, false, null, 'right');
  let hidden = true;
  files.getBoundingClientRect = () => new window.DOMRect(hidden ? -8 : 224, 0, 232, 600);
  const show = prepareFileSlide(pane);
  hidden = false;
  const moves = show(true);
  assert.equal(moves.length, 2);
  assert.equal(travels.find(move => move.element === files)?.frame.translate, '-232px');
  assert.equal(travels.find(move => move.element === handle)?.from, 'translateX(-232px)');
  push?.joinFold(moves);
  assert.ok(moves.every(move => move.playState === 'paused'));
  drawn.progress = .1;
  const drawer = { transitionProperty: 'transform', playState: 'running', startTime: 430 };
  Object.defineProperty(panel, 'getAnimations', { configurable: true, value: () => [drawer] });
  panel.dispatchEvent(Object.assign(new window.Event('transitionrun'), { propertyName: 'transform' }));
  assert.ok(moves.every(move => move.playState === 'running' && move.startTime === 430));
  push?.stop();
});

test('before the panel is loaded, the editor starts from where its edge was', t => {
  const { pane, travels } = editor(t);
  pushEditor(pane, null, 400, true, null);
  assert.equal(travels.every(travel => travel.from === 'translateX(-400px)'), true);
});

test('a panel closed while it opens turns the editor around from where the panel stands', async t => {
  const { pane, panel, travels, drawn } = editor(t);
  Object.assign(drawn, { paneLeft: 400, panelRight: 0 });
  const opening = pushEditor(pane, panel, 400, true, null);
  // A quarter of the way in when the reader closes it again: the editor is laid out at the stage's edge.
  Object.assign(drawn, { paneLeft: 0, panelRight: 100 });
  pushEditor(pane, panel, -400, false, opening);
  const turned = travels.slice(6);
  assert.equal(turned.length, 6);
  assert.equal(turned.every(travel => travel.from === 'translateX(100px)'), true, 'the editor’s edge is at the panel’s, 100px from where it now belongs');
  assert.equal(turned.every(travel => travel.duration === 50), true, 'a quarter of the way back takes a quarter of the time');
  assert.equal(turned.every(travel => travel.state === 'running'), true, 'turning around does not wait for a frame');
  assert.equal(travels.slice(0, 6).every(travel => travel.state === 'idle'), true);
  await settled();
  assert.equal(pane.dataset.agentTravel, 'out', 'the travel it replaced does not clear the new one’s mark');
});

test('a travel stopped with nothing to follow it leaves no mark on the editor', t => {
  const { pane, panel, drawn } = editor(t);
  Object.assign(drawn, { paneLeft: 400, panelRight: 0 });
  const push = pushEditor(pane, panel, 400, true, null);
  assert.equal(pane.dataset.agentTravel, 'in');
  push?.stop();
  assert.equal(pane.dataset.agentTravel, undefined, 'the shortcut closed the panel mid-slide');
  assert.equal(push?.travelling(), false);
});

test('closed again before its first frame, the editor is where it belongs and nothing travels', t => {
  const { pane, panel, travels, drawn } = editor(t);
  Object.assign(drawn, { paneLeft: 400, panelRight: 0 });
  const opening = pushEditor(pane, panel, 400, true, null);
  // The panel is still drawn off the stage, and the editor is laid out at the stage's edge again.
  Object.assign(drawn, { paneLeft: 0, panelRight: 0 });
  assert.equal(pushEditor(pane, panel, -400, false, opening), null);
  assert.equal(travels.every(travel => travel.state === 'idle'), true);
  assert.equal(pane.dataset.agentTravel, undefined);
});

test('a rail folded away is not carried, and an edge that did not move carries nothing', t => {
  const { pane, panel, travels, drawn } = editor(t);
  pane.querySelector('.le-files-col')?.setAttribute('data-closed', '');
  Object.assign(drawn, { paneLeft: 400, panelRight: 0 });
  pushEditor(pane, panel, 400, true, null);
  assert.equal(names(travels).includes('le-files-col'), false);
  // On a window too narrow for a column the panel lies over the editor, whose edge stays.
  Object.assign(drawn, { paneLeft: 0, panelRight: 0 });
  assert.equal(pushEditor(pane, panel, 0, true, null), null);
});

test('a rail that narrows as the agent opens keeps the source in place until the first frame', t => {
  const { pane, panel, drawn, travels } = editor(t);
  Object.assign(drawn, { paneLeft: 400, panelRight: 0 });
  const push = pushEditor(pane, panel, 400, true, null);
  const initial = travels.length;
  alignEditorColumns(pane, { width: 916, files: 232, preview: 316 }, { width: 516, files: 172, preview: null }, push);
  const adjustments = travels.slice(initial);
  const source = adjustments.find(move => move.element.classList.contains('le-source-column'));
  assert.ok(source);
  assert.equal(source.from, 'translateX(60px)', 'the source still clears the former rail');
  assert.equal(source.state, 'paused');
  assert.equal(source.duration, travels[0].duration);
  assert.ok(adjustments.some(move => move.element.classList.contains('le-preview-col')));
  push?.stop();
  assert.ok(adjustments.every(move => move.state === 'idle'), 'a reversal also stops the column adjustments');
});

test('reversing a partial fit keeps both columns and their dividers at the painted edges', t => {
  const { pane, panel, drawn, offset } = editor(t);
  Object.defineProperty(document, 'timeline', { configurable: true, value: { currentTime: 116 } });
  t.after(() => { Reflect.deleteProperty(document, 'timeline'); });
  const wide = { width: 1220, files: 232, preview: 440 };
  const narrow = { width: 820, files: 172, preview: 280 };
  const checkEdges = (grid: typeof wide, start: number, end: number) => {
    const source = offset(pane.querySelector('.le-resizer[data-side="start"]')!);
    const preview = offset(pane.querySelector('.le-preview-col')!);
    assert.equal(drawn.paneLeft + grid.files + source, start);
    assert.equal(wide.width - grid.preview + preview, end);
    assert.equal(offset(pane.querySelector('.le-source-column')!), source);
    assert.equal(offset(pane.querySelector('.le-resizer[data-side="end"]')!), preview);
  };
  Object.assign(drawn, { paneLeft: 400, panelRight: 0 });
  const opening = pushEditor(pane, panel, 400, true, null);
  alignEditorColumns(pane, wide, narrow, opening);
  Object.assign(drawn, { paneLeft: 0, panelRight: 100, progress: 0.25 });
  const closing = pushEditor(pane, panel, -400, false, opening);
  checkEdges(narrow, 317, 820);
  alignEditorColumns(pane, narrow, wide, closing);
  checkEdges(wide, 317, 820);
  const source = pane.querySelector('.le-source-column')!;
  assert.deepEqual(source.getAnimations().slice(-3).map(move => move.startTime), [116, 116, 116],
    'the source and both fit adjustments reverse on the same frame as the drawer');
  Object.assign(drawn, { paneLeft: 400, panelRight: 50, progress: 0.5 });
  const reopening = pushEditor(pane, panel, 400, true, closing);
  checkEdges(wide, 274.5, 800);
  alignEditorColumns(pane, wide, narrow, reopening);
  checkEdges(narrow, 274.5, 800);
});

for (const start of [224, 40]) {
  test('the toolbar and preview start at their painted positions after a sidebar move of ' + start + 'px', t => {
    const { pane, drawn, offset } = editor(t);
    const media = window.matchMedia;
    window.matchMedia = query => ({ ...media(query), matches: false });
    t.after(() => { window.matchMedia = media; });
    const stage = document.createElement('div');
    stage.dataset.covered = 'source';
    pane.className = 'le-pane';
    stage.append(pane);
    document.body.append(stage);
    t.after(() => stage.remove());
    const bar = pane.querySelector<HTMLElement>('.le-bar-end')!;
    const preview = pane.querySelector<HTMLElement>('.le-preview-col')!;
    const source = pane.querySelector<HTMLElement>('.le-source-column')!;
    bar.getBoundingClientRect = () => new window.DOMRect(604, 0, 536, 44);
    source.getBoundingClientRect = () => new window.DOMRect(drawn.paneLeft + 256, 44, 320, 600);
    const paintedPreview = 700 + Math.round(start * 124 / 224);
    let previewLeft = paintedPreview;
    preview.getBoundingClientRect = () => new window.DOMRect(previewLeft, 44, 1140 - previewLeft, 600);
    drawn.paneLeft = start;
    const slide = prepareReaderSlide(stage, 'sidebar');
    drawn.paneLeft = 0;
    previewLeft = 824;
    slide(false, false);
    previewLeft = 700;
    alignEditorColumns(pane, { width: 916, files: 232, preview: 316 }, { width: 1140, files: 232, preview: 440 }, null);
    assert.equal(offset(pane), start);
    assert.equal(offset(pane) + offset(bar), 0);
    assert.equal(previewLeft + offset(pane) + offset(preview), paintedPreview);
    assert.equal(offset(source), 0);
  });
}

test('chat on the right carries only the preview and its edge over the shrunken editor', async t => {
  const { pane, panel, drawn, travels } = editor(t);
  // 1000px of editor + a 400px panel, still drawn outside the window.
  drawn.panelRight = 1800;
  const opening = pushEditor(pane, panel, -400, true, null, 'right');
  assert.deepEqual(names(travels), ['le-bar-end', 'le-preview-col', 'le-resizer']);
  assert.ok(travels.every(move => move.from === 'translateX(400px)' && move.duration === 240));
  assert.equal(travels.find(move => move.element.className === 'le-resizer')?.element.dataset.side, 'end');
  assert.equal(pane.dataset.agentTravel, 'in');
  // Reverse a quarter of the way through. The expanded editor now ends at x=1400.
  pane.getBoundingClientRect = () => new window.DOMRect(0, 0, 1400, 600);
  drawn.panelRight = 1700;
  const closing = pushEditor(pane, panel, 400, false, opening, 'right');
  assert.ok(travels.slice(0, 3).every(move => move.state === 'idle'));
  assert.ok(travels.slice(3).every(move => move.from === 'translateX(-100px)' && move.duration === 50 && move.state === 'running'));
  assert.equal(pane.dataset.agentTravel, 'out');
  assert.equal(travels.length, 6);
  travels.slice(3).forEach(move => move.finish());
  await settled();
  assert.equal(closing?.travelling(), false);
  assert.equal(pane.dataset.agentTravel, undefined);
});
