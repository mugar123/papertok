import assert from 'node:assert/strict';
import test from 'node:test';
import { createPdfRenderQueue, renderPriority } from './pdf-render-queue.ts';

test('one visible page starts before earlier prefetch requests and holds the raster permit', async () => {
  const queue = createPdfRenderQueue();
  const events: string[] = [];
  const far = queue.request(() => 2000, () => events.push('far'));
  const next = queue.request(() => 800, () => events.push('next'));
  const visible = queue.request(() => 0, () => events.push('visible'));
  assert.deepEqual(events, []);
  await Promise.resolve();
  assert.deepEqual(events, ['visible']);
  queue.refresh();
  await Promise.resolve();
  assert.deepEqual(events, ['visible'], 'refresh cannot grant a second permit');
  visible.finish();
  await Promise.resolve();
  assert.deepEqual(events, ['visible', 'next']);
  next.finish();
  await Promise.resolve();
  assert.deepEqual(events, ['visible', 'next', 'far']);
  far.finish();
});

test('a newly visible page preempts a yielded prefetch and the prefetch resumes without restarting', async () => {
  const queue = createPdfRenderQueue();
  const events: string[] = [];
  let visible = false;
  const prefetch = queue.request(() => 800, () => events.push('prefetch start'));
  const foreground = queue.request(() => visible ? 0 : Infinity, () => events.push('visible start'));
  await Promise.resolve();
  assert.deepEqual(events, ['prefetch start']);
  visible = true;
  queue.refresh();
  prefetch.yield(() => events.push('prefetch resume'));
  await Promise.resolve();
  assert.deepEqual(events, ['prefetch start', 'visible start']);
  foreground.yield(() => events.push('visible resume'));
  await Promise.resolve();
  assert.deepEqual(events, ['prefetch start', 'visible start', 'visible resume']);
  foreground.finish();
  await Promise.resolve();
  assert.deepEqual(events, ['prefetch start', 'visible start', 'visible resume', 'prefetch resume']);
  prefetch.finish();
});

test('hidden work stays queued and uses current geometry when it becomes eligible', async () => {
  const queue = createPdfRenderQueue();
  const events: string[] = [];
  let first = Infinity;
  let second = Infinity;
  const one = queue.request(() => first, () => events.push('one'));
  const two = queue.request(() => second, () => events.push('two'));
  await Promise.resolve();
  assert.deepEqual(events, []);
  first = 500;
  second = 0;
  queue.refresh();
  queue.refresh();
  await Promise.resolve();
  assert.deepEqual(events, ['two']);
  two.finish();
  await Promise.resolve();
  assert.deepEqual(events, ['two', 'one']);
  one.finish();
});

test('cancelling waiting or paused work never starts or resumes it', async () => {
  const queue = createPdfRenderQueue();
  const events: string[] = [];
  const removed = queue.request(() => 0, () => events.push('removed'));
  removed.cancel();
  removed.yield(() => events.push('removed resume'));
  const active = queue.request(() => 0, () => events.push('active'));
  const next = queue.request(() => 1, () => events.push('next'));
  await Promise.resolve();
  active.yield(() => events.push('cancelled resume'));
  active.cancel();
  active.finish();
  await Promise.resolve();
  assert.deepEqual(events, ['active', 'next']);
  next.finish();
});

test('cancelling active work releases the permit once, even if its late completion runs', async () => {
  const queue = createPdfRenderQueue();
  const events: string[] = [];
  const cancelled = queue.request(() => 0, () => events.push('cancelled start'));
  const next = queue.request(() => 1, () => events.push('next'));
  const last = queue.request(() => 2, () => events.push('last'));
  await Promise.resolve();
  cancelled.cancel();
  await Promise.resolve();
  cancelled.yield(() => events.push('cancelled resume'));
  cancelled.finish();
  await Promise.resolve();
  assert.deepEqual(events, ['cancelled start', 'next']);
  next.finish();
  await Promise.resolve();
  assert.deepEqual(events, ['cancelled start', 'next', 'last']);
  last.finish();
});

test('a synchronous yield and finish each pass the permit on the next turn', async () => {
  const queue = createPdfRenderQueue();
  const events: string[] = [];
  queue.request(() => 0, ticket => {
    events.push('first start');
    ticket.yield(() => {
      events.push('first resume');
      ticket.finish();
    });
  });
  queue.request(() => 0, ticket => {
    events.push('second start');
    ticket.finish();
  });
  await Promise.resolve();
  assert.deepEqual(events, ['first start']);
  await Promise.resolve();
  assert.deepEqual(events, ['first start', 'second start']);
  await Promise.resolve();
  assert.deepEqual(events, ['first start', 'second start', 'first resume']);
});

test('a held queue starts nothing, and work in progress waits at its next yield until the queue is let go', async () => {
  const queue = createPdfRenderQueue();
  const events: string[] = [];
  const drawing = queue.request(() => 0, () => events.push('drawing start'));
  await Promise.resolve();
  queue.hold(true);
  queue.request(() => 1, () => events.push('next start'));
  drawing.yield(() => events.push('drawing resume'));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, ['drawing start'], 'nothing starts or resumes while held');
  queue.hold(false);
  await Promise.resolve();
  assert.deepEqual(events, ['drawing start', 'drawing resume']);
});

test('pages are worked on by distance and direction: drawings first, then the text of what is already drawn', () => {
  const reach = 1600;
  const work = {
    'drawing on screen': renderPriority({ distance: 0, ahead: true }, reach, 'raster'),
    'drawing of the next page down': renderPriority({ distance: 200, ahead: true }, reach, 'raster'),
    'drawing of the page above, behind the reader': renderPriority({ distance: 200, ahead: false }, reach, 'raster'),
    'text on screen': renderPriority({ distance: 0, ahead: true }, reach, 'text'),
    'drawing far down': renderPriority({ distance: 1500, ahead: true }, reach, 'raster'),
  };
  const order = Object.entries(work).sort(([, a], [, b]) => a - b).map(([name]) => name);
  assert.deepEqual(order, [
    'drawing on screen',
    'drawing of the next page down',
    'drawing of the page above, behind the reader',
    'text on screen',
    'drawing far down',
  ]);
});

test('a page beyond the look-ahead, or in a scroller with no height, is not worked on', () => {
  assert.equal(renderPriority({ distance: 1700, ahead: true }, 1600, 'raster'), Infinity);
  assert.equal(renderPriority(null, 1600, 'raster'), Infinity);
  assert.equal(renderPriority(null, 1600, 'text'), Infinity);
});
