import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { act, renderHook } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { readerAgentSession } from '../../../tests/dom/render-reader.ts';
import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import type { AgentAnnotationAnswer, AgentAnnotationRequest } from '../../models/agent-bridge.ts';
import type { AgentReader } from '../../services/agent-session.ts';
import { bandPainter } from './passage-bands.ts';
import { PDF_NOT_FOUND, PDF_PLACED, PDF_READING, PDF_UNCLEAR } from './agent-reader.ts';
import type { PdfMarksView } from './use-pdf-marks.ts';

async function tour(t: TestContext, pdf?: Partial<PdfMarksView>) {
  const app = await startAppModules();
  t.after(app.close);
  const { useAgentAnnotations } = await app.load<typeof import('./use-agent-annotations.ts')>('/src/components/pdf/use-agent-annotations');
  const root = document.createElement('article');
  root.innerHTML = '<p data-passage="first">The first measured result.</p><p data-passage="last">A subsequent experiment.</p>';
  document.body.append(root);
  Object.defineProperties(root, { clientHeight: { value: 500 }, scrollHeight: { value: 5000 } });
  root.scrollTop = 800;
  root.getBoundingClientRect = () => new window.DOMRect(0, 0, 500, 500);
  const blocks = new Map([...root.querySelectorAll('p')].map(block => [block.dataset.passage!, block]));
  for (const [id, block] of blocks) {
    block.getBoundingClientRect = () => new window.DOMRect(0, (id === 'first' ? 980 : 3500) - root.scrollTop, 450, 20);
  }
  // jsdom supplies the text and selection but no layout, fonts or Web Animations.
  const restore: Array<() => void> = [];
  const stub = (owner: object, key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(owner, key);
    Object.defineProperty(owner, key, { configurable: true, value });
    restore.push(() => {
      if (previous) Object.defineProperty(owner, key, previous);
      else Reflect.deleteProperty(owner, key);
    });
  };
  stub(globalThis, 'NodeFilter', window.NodeFilter);
  stub(globalThis, 'CSS', { escape: (text: string) => text });
  stub(window.Range.prototype, 'getClientRects', () => [new window.DOMRect(0, 0, 450, 20)]);
  stub(window.HTMLElement.prototype, 'animate', () => ({ finished: Promise.resolve(), cancel() {} }));
  stub(document, 'fonts', new window.EventTarget());
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => {
    queueMicrotask(() => callback(performance.now()));
    return 1;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const passages: PassageAnnotation[] = [];
  const painter = { current: bandPainter(root) };
  t.mock.method(painter.current, 'boxesOf', (id: string) => passages.some(p => p.id === id)
    ? [{ block: blocks.get(id)!, box: { left: 0, top: 0, right: 450, bottom: 20 }, order: 0, color: 'yellow' }] : []);
  const session = readerAgentSession();
  let reader: AgentReader;
  session.attachReader = entry => { reader = entry; return () => {}; };
  const shown: string[] = [];
  const picked: string[] = [];
  const pages = document.createElement('div');
  const marks: PdfMarksView | null = pdf ? {
    scroller: pages, painter: { current: null }, marked: async () => true, near: () => [], placeAt: async () => false, goTo: () => false, ...pdf,
  } : null;
  const props: Parameters<typeof useAgentAnnotations>[0] = {
    paper: paperLegacyAdapter({ id: 'paper', title: 'The current paper', abstract: '' }),
    doc: { source: 'editor', sourceUrl: 'papertok-editor://paper', abstract: [], body: [], notes: [], references: [], conversionErrors: 0 },
    root, pdf: marks, painter, uid: 'reader', session, abstractShown: false, textHidden: false, showText() {}, fill() {},
    // The chosen passage already clears the sticky controls. Opening Notes need not scroll.
    goTo: passage => { shown.push(passage.id); },
    notes: {
      passages, readStatus: 'ready',
      place: ({ sectionId, quote }) => {
        passages.push({ id: sectionId, sectionId, quote, paperId: 'paper', paragraphIndex: 0, kind: 'agent', level: 'full', language: 'en' });
        return { id: sectionId, replaced: false, saved: Promise.resolve('saved' as const) };
      },
      takeBack: async id => { passages.splice(passages.findIndex(p => p.id === id), 1); return 'removed'; },
      remove: async passage => {
        const index = passages.findIndex(item => item.id === passage.id);
        if (index < 0) return false;
        passages.splice(index, 1);
        return true;
      },
      pickId: id => { if (typeof id === 'string') picked.push(id); },
    },
  };
  const view = renderHook((running: boolean) => useAgentAnnotations({ ...props, session: { ...session, running } }), { initialProps: true });
  t.after(() => {
    view.unmount();
    painter.current.dispose();
    root.remove();
    for (const reset of restore) reset();
  });
  const tick = async () => { await act(async () => { t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); }); };
  const add = async (id: string) => { await act(async () => {
    const answer = await reader.annotate({ requestId: id, tool: 'highlight_passage', quote: blocks.get(id)!.textContent });
    assert.equal(answer.status, 'highlighted');
  }); };
  return {
    root, add, tick, shown, picked, pages, marks: () => view.result.current,
    ask: async (id: string, more: Partial<AgentAnnotationRequest> = {}) => {
      let answer!: AgentAnnotationAnswer;
      await act(async () => { answer = await reader.annotate({ requestId: id, tool: 'highlight_passage', quote: blocks.get(id)!.textContent, ...more }); });
      return answer;
    },
    close: async () => { await act(async () => view.rerender(false)); },
    start: () => view.rerender(true),
    pause: () => act(() => { root.dispatchEvent(new window.Event('wheel')); }),
    reveal: (id: string) => act(() => assert.equal(reader.reveal(id), null)),
    remove: async (id: string, success = true) => {
      const passage = passages.find(item => item.id === id)!;
      const refusal = success ? null : t.mock.method(props.notes, 'remove', async () => false);
      await act(async () => { await view.result.current.removePassage(passage); });
      refusal?.mock.restore();
    },
    undo: async (id: string, success = true) => {
      if (!success) t.mock.method(props.notes, 'takeBack', async () => 'failed' as const);
      await act(async () => { assert.deepEqual((await reader.undo([id])).removed, success ? [id] : []); });
    },
    withdraw: async (id: string) => { await act(async () => reader.withdraw(id)); },
  };
}

test('opening a visible highlight from its card keeps the view there until Follow resumes', async t => {
  const page = await tour(t);
  await page.add('first');
  await page.tick();
  await page.tick();
  assert.equal(page.marks().touring, true);
  await page.add('last');
  page.reveal('first');
  await page.tick();
  await page.tick();
  assert.deepEqual(page.shown, ['first']);
  assert.equal(page.root.scrollTop, 800);
  assert.equal(page.marks().following, false);
  assert.equal(page.marks().made, 2);
  assert.equal(page.marks().canFollow, true);
  act(() => page.marks().follow());
  await page.tick();
  assert.ok(page.root.scrollTop > 3000);
});

test('after the answer ends the reader stays at the passage and later navigation leaves Follow closed', async t => {
  const page = await tour(t);
  await page.add('first');
  await page.tick();
  await page.tick();
  await page.close();
  await page.tick();
  await page.tick();
  assert.equal(page.marks().touring, false);
  assert.equal(page.root.scrollTop, 800);
  page.reveal('first');
  await page.tick();
  assert.equal(page.root.scrollTop, 800);
  assert.equal(page.marks().touring, false);
  assert.equal(page.marks().canFollow, false);
});

test('deleting from Notes removes only confirmed destinations from Follow', async t => {
  const page = await tour(t);
  page.pause();
  await page.add('first');
  await page.add('last');
  await page.remove('last', false);
  assert.equal(page.marks().made, 2);
  await page.remove('last');
  assert.equal(page.marks().made, 1);
  page.root.scrollTop = 1800;
  act(() => page.marks().follow());
  await page.tick();
  assert.ok(page.root.scrollTop > 480 && page.root.scrollTop < 980);
  page.pause();
  await page.remove('first');
  assert.equal(page.marks().made, 0);
  assert.equal(page.marks().canFollow, false);
});

test('undoing the only paused highlight removes Follow and leaves the view in place', async t => {
  const page = await tour(t);
  await page.add('first');
  page.pause();
  await page.close();
  assert.equal(page.marks().made, 1);
  assert.equal(page.marks().canFollow, true);
  const resume = page.marks().follow;
  await page.undo('first');
  assert.equal(page.marks().made, 0);
  assert.equal(page.marks().canFollow, false);
  act(resume);
  await page.tick();
  await page.tick();
  assert.equal(page.root.scrollTop, 800);
});

test('undoing the latest paused highlight lets Follow resume at the remaining highlight', async t => {
  const page = await tour(t);
  page.pause();
  await page.add('first');
  await page.add('last');
  await page.undo('last');
  assert.equal(page.marks().made, 1);
  page.root.scrollTop = 1800;
  act(() => page.marks().follow());
  await page.tick();
  assert.ok(page.root.scrollTop > 480 && page.root.scrollTop < 980);
});

test('only confirmed removals from the current answer change its Follow count', async t => {
  const page = await tour(t);
  page.pause();
  await page.add('first');
  await page.close();
  page.start();
  page.pause();
  await page.add('last');
  await page.undo('first');
  assert.equal(page.marks().made, 1);
  await page.undo('last', false);
  assert.equal(page.marks().made, 1);
  assert.equal(page.marks().canFollow, true);
});

test('withdrawing a highlight whose answer was not delivered removes its paused destination', async t => {
  const page = await tour(t);
  await page.add('first');
  page.pause();
  await page.withdraw('first');
  assert.equal(page.marks().made, 0);
  assert.equal(page.marks().canFollow, false);
});

test('on the PDF a highlight with a clear place is made with nothing more to ask the agent', async t => {
  const page = await tour(t, {});
  const answer = await page.ask('first');
  assert.equal(answer.status, 'highlighted');
  assert.equal(answer.pdfLines, undefined);
  assert.equal(answer.message, undefined);
});

test('on the PDF a highlight with no clear place is kept, and the agent places it from the lines printed near it', async t => {
  let placed = false;
  const page = await tour(t, {
    marked: async () => placed,
    near: () => ['41\tThe first measured', '42\tresult.'],
    placeAt: async (_, { first, last }) => { placed = first === 41 && last === 42; return placed; },
  });
  const unclear = await page.ask('first');
  assert.equal(unclear.status, 'highlighted');
  assert.equal(unclear.message, PDF_UNCLEAR);
  assert.deepEqual(unclear.pdfLines, ['41\tThe first measured', '42\tresult.']);
  // Lines that do not hold the words are not asked for a second time.
  const wrong = await page.ask('last', { pdfLines: { first: 7, last: 8 } });
  assert.equal(wrong.message, PDF_NOT_FOUND);
  assert.equal(wrong.pdfLines, undefined);
  const right = await page.ask('last', { pdfLines: { first: 41, last: 42 } });
  assert.equal(right.message, PDF_PLACED);
  assert.equal(right.status, 'highlighted');
});

test('while the PDF is still being read the agent hears that, not that the words are missing', async t => {
  const page = await tour(t, { marked: async () => null });
  const answer = await page.ask('first');
  assert.equal(answer.status, 'highlighted');
  assert.equal(answer.message, PDF_READING);
});

test('on the PDF a highlight opens on its page, or in the text when it is on none', async t => {
  const page = await tour(t, { goTo: id => id === 'first' });
  await page.add('first');
  await page.add('last');
  page.reveal('first');
  page.reveal('last');
  assert.deepEqual(page.picked, ['first']);
  assert.deepEqual(page.shown, ['last']);
});

test('scrolling the PDF stops the agent’s tour, as scrolling the text does', async t => {
  const page = await tour(t, {});
  await page.add('first');
  assert.equal(page.marks().following, true);
  act(() => { page.pages.dispatchEvent(new window.Event('wheel')); });
  assert.equal(page.marks().following, false);
});
