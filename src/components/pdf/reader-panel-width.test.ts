import assert from 'node:assert/strict';
import test from 'node:test';
import { readNotesWidth, saveNotesWidth } from '../../utils/reader-preferences.ts';
import { nextNotesWidth, panelsFit, panelWidthLimit } from './reader-panel-width.ts';

test('moving an edge keeps both inspectors mounted all the way to the new bound', () => {
  const stage = 1548;
  assert.ok(panelsFit(stage, 400, 360, 16));
  // There were only 20px of slack before a ResizeObserver closed the panel
  // being dragged, cancelling the pointer and reverting its width.
  for (let notes = 360; notes <= 556; notes++) {
    assert.ok(panelsFit(stage, 400, notes, 16));
  }
  const agentMax = panelWidthLimit('agent', 1780, stage - 556);
  assert.equal(agentMax, 592);
  assert.equal(panelWidthLimit('notes', 1780, stage - agentMax), 556);
  assert.ok(panelsFit(stage, agentMax, 556, 16));
  assert.ok(!panelsFit(stage - 1, agentMax, 556, 16), 'the paper retains its minimum on window resize');
});

test('two narrow saved panels can be adjusted independently even with the sidebar expanded', () => {
  assert.ok(panelsFit(1368, 320, 256, 16));
  assert.ok(panelsFit(1368, 400, 256, 16));
  assert.ok(!panelsFit(1208, 400, 320, 16));
  assert.ok(!panelsFit(920, 320, 256, 16));
});

test('resetting Notes or reopening either inspector keeps room for chat and the paper', () => {
  const stage = 1368;
  const end = panelWidthLimit('agent', 1600, stage - 256);
  assert.equal(end, 640);
  assert.ok(panelsFit(stage, end, 256, 16));
  assert.equal(panelWidthLimit('notes', 1600, stage - end), 328);
  assert.ok(panelsFit(stage, end, 328, 16));
  assert.ok(panelsFit(stage, end, 355.52, 16, true), 'the default can shrink to 328px when chat reopens');
  assert.ok(!panelsFit(stage, end, 329, 16), 'a saved width cannot crowd out the paper');
  assert.ok(panelsFit(1344, 320, 256, 16));
  assert.ok(!panelsFit(1343, 320, 256, 16), 'two panels still require the regular reading measure');
  assert.ok(!panelsFit(1344, 320, 256, 17), 'the reading measure follows the font size');
});

test('Enter and click skip a duplicate widest step when Notes reset beside a wide chat', () => {
  const limit = panelWidthLimit('notes', 1600, 1368 - 640);
  assert.equal(nextNotesWidth(256, limit), null);
  assert.equal(nextNotesWidth(null, limit, 328), 256);
  assert.equal(nextNotesWidth(null, limit, 329), 256);
  assert.equal(nextNotesWidth(null, 560, 356), 560);
  assert.equal(nextNotesWidth(560, 560), 256);
});

test('a single panel respects the viewport limit at fractional zoom and the stored preference bounds', () => {
  assert.equal(panelWidthLimit('agent', 1024), 460);
  assert.equal(panelWidthLimit('notes', 1024), 410);
  assert.equal(panelWidthLimit('agent', 2048), 640);
  assert.equal(panelWidthLimit('notes', 2048), 560);
  assert.equal(panelWidthLimit('agent', 950, 822.75), 422);
  assert.equal(panelWidthLimit('notes', 1600, 794.9), 394);
});

test('a refused write does not return the Notes handle to the previous width on release', t => {
  let saved: string | null = '312';
  let denied = true;
  const set = (width: string | null) => {
    if (denied) throw new Error('Storage unavailable');
    saved = width;
  };
  const localStorage = { getItem: () => saved, setItem: (_: string, value: string) => set(value), removeItem: () => set(null) };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    Reflect.deleteProperty(globalThis, 'window');
  });
  saveNotesWidth(428);
  assert.equal(readNotesWidth(), 428);
  assert.equal(saved, '312');
  saveNotesWidth(null);
  assert.equal(readNotesWidth(), null);
  denied = false;
  saveNotesWidth(376);
  assert.equal(saved, '376');
  assert.equal(readNotesWidth(), 376);
});
