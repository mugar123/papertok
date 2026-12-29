import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createPdfZoom, pdfZoomScroll, pdfZoomShortcut } from './use-pdf-zoom.ts';

/** A browser's storage for the preferences, or one that refuses every read and write. */
function storage(t: TestContext, values: Record<string, string> = {}, refuses = false) {
  const items = new Map(Object.entries(values));
  const refuse = () => { throw new Error('SecurityError: storage is blocked'); };
  const localStorage = {
    getItem: (key: string) => (refuses ? refuse() : items.get(key) ?? null),
    setItem: (key: string, value: string) => (refuses ? refuse() : void items.set(key, value)),
    removeItem: (key: string) => (refuses ? refuse() : void items.delete(key)),
  };
  Object.assign(globalThis, { window: { localStorage } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  return items;
}

/** Presses a key with ⌘ (or with the modifiers given) and says whether the zoom took it. */
function press(zoom: ReturnType<typeof createPdfZoom>, key: string, modifiers: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; defaultPrevented: boolean; target: EventTarget }> = { metaKey: true }) {
  let prevented = false;
  const taken = pdfZoomShortcut({ key, metaKey: false, ctrlKey: false, altKey: false, defaultPrevented: false, target: null, ...modifiers, preventDefault: () => { prevented = true; } }, zoom);
  return { taken, prevented };
}

test('the zoom steps between half and four times the fitted width, and back to fitted', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  storage(t);
  const zoom = createPdfZoom('reader');
  assert.equal(zoom.factor(), 1, 'a PDF opens fitted to its column');

  const ins = [];
  for (let press = 0; press < 30; press += 1) { zoom.zoomIn(); ins.push(zoom.factor()); }
  assert.equal(ins.at(-1), 4, 'zooming in stops at 400%');
  const reached = ins.indexOf(4);
  assert.ok(reached > 2, 'and gets there in several steps');
  for (let index = 1; index <= reached; index += 1) assert.ok(ins[index] > ins[index - 1], 'each step in is larger');

  zoom.fit();
  assert.equal(zoom.factor(), 1, 'fitting comes back to 100%');
  zoom.zoomIn();
  zoom.zoomOut();
  assert.equal(zoom.factor(), 1, 'a step in and a step out come back to 100%');

  const outs = [];
  for (let press = 0; press < 30; press += 1) { zoom.zoomOut(); outs.push(zoom.factor()); }
  assert.equal(outs.at(-1), 0.5, 'zooming out stops at 50%');
  assert.ok(outs.indexOf(0.5) > 0, 'and gets there in more than one step');

  // A pinch can leave the zoom between steps: the next step goes on from where it is.
  zoom.set(1.37);
  zoom.zoomIn();
  assert.ok(zoom.factor() > 1.37);
  zoom.set(1.37);
  zoom.zoomOut();
  assert.ok(zoom.factor() < 1.37);

  zoom.set(12);
  assert.equal(zoom.factor(), 4, 'a pinch past the limit stops at it');
  zoom.set(0.01);
  assert.equal(zoom.factor(), 0.5);
  zoom.set(Number.NaN);
  assert.equal(zoom.factor(), 1);
});

test('every change is shown at once, and the zoom settles once the changes stop', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  storage(t);
  const zoom = createPdfZoom('reader');
  const shown: [number, unknown][] = [];
  let settles = 0;
  zoom.onChange((factor, anchor) => { shown.push([factor, anchor]); });
  zoom.onSettle(() => { settles += 1; });
  zoom.set(1.1, { x: 40, y: 80 });
  zoom.set(1.2, { x: 41, y: 80 });
  t.mock.timers.tick(50);
  zoom.set(1.3, { x: 42, y: 80 });
  assert.deepEqual(shown, [[1.1, { x: 40, y: 80 }], [1.2, { x: 41, y: 80 }], [1.3, { x: 42, y: 80 }]]);
  assert.equal(zoom.settled(), 1, 'a pinch under way has not settled');
  assert.equal(settles, 0);
  t.mock.timers.tick(1000);
  assert.equal(zoom.settled(), 1.3);
  assert.equal(settles, 1, 'the pages are drawn again once, for the last size');
});

test('each surface keeps its own zoom, and a missing, blocked or unreadable one is fitted', async (t) => {
  await t.test('kept per surface', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const items = storage(t);
    const reader = createPdfZoom('reader');
    reader.zoomIn();
    reader.zoomIn();
    const chosen = reader.factor();
    t.mock.timers.tick(1000);
    assert.equal(createPdfZoom('reader').factor(), chosen, 'the Reader opens at the zoom left');
    assert.equal(createPdfZoom('editor').factor(), 1, 'the editor’s preview keeps its own');
    reader.fit();
    t.mock.timers.tick(1000);
    assert.equal(createPdfZoom('reader').factor(), 1);
    assert.equal(items.size, 0, 'fitted, nothing is kept');
  });

  await t.test('a zoom left mid-gesture is kept when its surface goes', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    storage(t);
    const editor = createPdfZoom('editor');
    editor.set(2.5);
    editor.flush();
    assert.equal(createPdfZoom('editor').factor(), 2.5);
  });

  for (const stored of ['abc', '', '9', '0.1', '-1', 'Infinity']) {
    await t.test(`stored ${JSON.stringify(stored)}`, (t) => {
      storage(t, { papertok_reader_pdf_zoom: stored });
      assert.equal(createPdfZoom('reader').factor(), 1);
    });
  }

  await t.test('blocked storage', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    storage(t, {}, true);
    const zoom = createPdfZoom('reader');
    assert.equal(zoom.factor(), 1);
    zoom.zoomIn();
    assert.doesNotThrow(() => t.mock.timers.tick(1000));
    assert.ok(zoom.settled() > 1, 'the zoom still works, only it is not kept');
  });

  await t.test('no storage at all', () => {
    assert.equal(createPdfZoom('editor').factor(), 1);
  });
});

test('⌘+ or ⌘=, ⌘− and ⌘0 zoom; other keys, keys pressed in a field and keys someone else took, do not', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  storage(t);
  const zoom = createPdfZoom('editor');
  assert.deepEqual(press(zoom, '='), { taken: true, prevented: true });
  const once = zoom.factor();
  assert.ok(once > 1);
  press(zoom, '+');
  assert.ok(zoom.factor() > once);
  press(zoom, '-', { ctrlKey: true });
  assert.equal(zoom.factor(), once, 'Ctrl works as ⌘ does');
  press(zoom, '0');
  assert.equal(zoom.factor(), 1);
  assert.deepEqual(press(zoom, '0'), { taken: true, prevented: true }, 'fitted, ⌘0 is still the zoom’s');

  for (const ignored of [
    press(zoom, '=', {}),
    press(zoom, '=', { metaKey: true, altKey: true }),
    press(zoom, '=', { metaKey: true, defaultPrevented: true }),
    press(zoom, 's'),
    // In a field, ⌘+ and ⌘− are the field's.
    press(zoom, '=', { metaKey: true, target: Object.assign(new EventTarget(), { closest: (selector: string) => (selector.includes('textarea') ? {} : null) }) }),
  ]) assert.deepEqual(ignored, { taken: false, prevented: false });
  assert.equal(zoom.factor(), 1);
});

/**
 * A scroller laid out as pdf-pages.css lays it out: 8px of padding, pages one under another 8px
 * apart, as wide as the fitted width times the zoom and √2 times as tall, centred while narrower
 * than the fitted width. The box of page `index` at that zoom and those scroll offsets.
 */
function pageBox(index: number, zoom: number, scroll: { left: number; top: number }) {
  const fitted = 600;
  const width = fitted * zoom;
  const height = width * Math.SQRT2;
  return {
    left: 8 + Math.max(0, (fitted - width) / 2) - scroll.left,
    top: 8 + index * (height + 8) - scroll.top,
    width,
    height,
  };
}

test('a zoom keeps the place of the page under the pointer under it', () => {
  const pointer = { x: 230, y: 410 };
  for (const [from, to, scroll] of [
    [1, 1.6, { left: 0, top: 2900 }],
    [1.6, 4, { left: 120, top: 5000 }],
    [2, 0.5, { left: 300, top: 9000 }],
    [0.5, 0.75, { left: 0, top: 1200 }],
  ] as const) {
    // The page under the pointer, and where on it the pointer is.
    const index = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].find((page) => {
      const box = pageBox(page, from, scroll);
      return pointer.y >= box.top && pointer.y <= box.top + box.height;
    })!;
    const before = pageBox(index, from, scroll);
    const place = { x: (pointer.x - before.left) / before.width, y: (pointer.y - before.top) / before.height };

    const next = pdfZoomScroll(pointer, before, pageBox(index, to, scroll), scroll);
    const after = pageBox(index, to, next);
    assert.ok(Math.abs(after.left + place.x * after.width - pointer.x) < 1e-6, `${from}→${to}: across`);
    assert.ok(Math.abs(after.top + place.y * after.height - pointer.y) < 1e-6, `${from}→${to}: down`);
  }
});
