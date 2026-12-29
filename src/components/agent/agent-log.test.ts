import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { loadAgentLog } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import type { AgentChat } from '../../context/agent-session-context.ts';
import type { AgentPart, AgentToolPart } from '../../models/agent-thread.ts';
import type { ReaderChange } from '../../services/agent-session.ts';
import type { AgentWrite } from '../../utils/agent-tools.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import { chatControl, chatPlace } from '../pdf/reader-place.ts';

const initialChat: AgentChat = { id: 'thread', title: 'Reading notes', messages: [
  { role: 'user', id: 'q1', at: '', text: 'What did the authors find?' },
  { role: 'agent', id: 'a1', at: '', agent: 'codex', status: 'running', parts: [{ type: 'text', text: 'The experiment found a difference.' }] },
] };
const props = {
  running: true, agents: { status: 'ready', list: [] }, enabled: [], pickedModels: {}, availability: null,
  arrive: false, links: { accents: new Map(), opening: null, removed: new Set(), onOpen() {} },
  locale: 'en', onSuggest() {}, onAction() {}, onOpenWrite() {}, onUndo: () => Promise.resolve(),
};
let app: Awaited<ReturnType<typeof loadAgentLog>>;
before(async () => {
  app = await loadAgentLog();
});
after(async () => app.close());
afterEach(cleanup);

/** Motion allowed, with every block the answer animates in, and the frames it was given. */
function watchEntries(t: TestContext) {
  const entries: Element[] = [];
  const frames: Keyframe[][] = [];
  const media = window.matchMedia;
  const previous = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'animate');
  const frame = globalThis.requestAnimationFrame;
  t.after(() => {
    window.matchMedia = media;
    if (previous) Object.defineProperty(window.HTMLElement.prototype, 'animate', previous);
    else Reflect.deleteProperty(window.HTMLElement.prototype, 'animate');
    globalThis.requestAnimationFrame = frame;
    window.requestAnimationFrame = frame;
  });
  window.matchMedia = () => media('all');
  // A browser stamps its frames on the clock of performance.now(); jsdom stamps them on the window's own, later clock.
  const stamped = (callback: FrameRequestCallback) => frame(() => callback(performance.now()));
  globalThis.requestAnimationFrame = stamped;
  window.requestAnimationFrame = stamped;
  Object.defineProperty(window.HTMLElement.prototype, 'animate', {
    configurable: true, value(this: Element, keyframes: Keyframe[]) {
      frames.push(keyframes);
      entries.push(this);
      return { cancel() {} };
    },
  });
  return {
    entries, frames,
    /** The blocks of answers that were animated, leaving aside the activity line's words. */
    blocks: () => entries.filter(entry => entry.closest('.ag-prose')),
    reduceMotion() { window.matchMedia = media; },
  };
}

test('a fresh answer enters with its words and keeps previous blocks still through the final batch', async t => {
  const { entries, frames, blocks, reduceMotion } = watchEntries(t);
  const history: AgentChat['messages'] = [initialChat.messages[0], { role: 'agent', id: 'a1', at: '', agent: 'codex', status: 'completed', parts: [{ type: 'text', text: 'The experiment found a difference.' }] }];
  const draw = (text: string, running: boolean, id = 'a2') => {
    const chat: AgentChat = { ...initialChat, messages: [...history,
      { role: 'agent', id, at: '', status: running ? 'running' : 'completed', agent: 'codex',
        parts: text ? [{ type: 'text', text }] : [] },
    ] };
    return createElement(app.Log, { ...props, chat, running });
  };
  const view = render(draw('An earlier answer.', false, 'history'));
  view.rerender(draw('', true));
  assert.ok(view.getByText('Thinking'));
  assert.equal(blocks().length, 0);
  view.rerender(draw('Two sites', true));
  // Words are written out over a few frames (use-smooth-text.ts).
  const first = (await view.findByText('Two sites')).closest('p');
  assert.ok(first && blocks().includes(first));
  view.rerender(draw('Two sites measured the same signal.', true));
  await view.findByText('Two sites measured the same signal.');
  assert.equal(blocks().length, 1, 'appending text must not animate the entire paragraph again');
  assert.ok(first.isConnected);
  view.rerender(draw('Two sites measured the same signal.\n\n**Timing** matters.\n\n~~~\ndelay\n~~~', false));
  await waitFor(() => assert.deepEqual(blocks().map(entry => entry.nodeName), ['P', 'P', 'PRE']));
  assert.equal(view.getByRole('log').getAttribute('aria-busy'), 'false');
  view.rerender(draw('The entire answer arrived together.', false, 'a3'));
  await waitFor(() => assert.equal(blocks().at(-1)?.textContent, 'The entire answer arrived together.'));
  reduceMotion();
  view.rerender(draw('No movement for reduced motion.', false, 'a4'));
  assert.equal(blocks().length, 5);
  assert.equal(blocks().at(-1)?.textContent, 'No movement for reduced motion.', 'with Reduce Motion the whole answer is there at once');
  assert.deepEqual(frames[entries.indexOf(blocks()[4])], [{ opacity: 0, transform: 'none' }, { opacity: 1, transform: 'none' }]);
});

test('an answer still being written when its chat opens keeps the words it already had in place', async t => {
  const { blocks } = watchEntries(t);
  const view = render(createElement(app.Log, { ...props, chat: initialChat }));
  assert.ok(view.getByText('The experiment found a difference.'), 'what had arrived is there at once');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(blocks(), [], 'it does not play as if it had just arrived');
});

function conversation() {
  const draw = (chat: AgentChat) => createElement(app.Log, { ...props, chat });
  const view = render(draw(initialChat));
  const log = view.getByRole('log');
  // jsdom does not lay out text. Model a 200px viewport at the end of an 800px transcript.
  let height = 800;
  let viewport = 200;
  let top = 600;
  let writes = 0;
  Object.defineProperties(log, {
    clientHeight: { get: () => viewport }, scrollHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(height - viewport, value); writes++; } },
  });
  const chat = { ...initialChat, messages: [...initialChat.messages] };
  return {
    view, log, chat, writes: () => writes,
    resize(value: number) {
      viewport = value;
      top = Math.min(top, height - viewport);
    },
    scrollTo(value: number, notify = true) { top = value; if (notify) fireEvent.scroll(log); },
    update(newHeight: number) {
      const last = chat.messages.at(-1);
      if (last?.role === 'agent') {
        const first = last.parts[0];
        assert.ok(first?.type === 'text');
        const delta = newHeight === height ? ' Indeed.' : '\n\nMore evidence arrived.';
        chat.messages = [...chat.messages.slice(0, -1), { ...last, parts: [{ ...first, text: first.text + delta }] }];
      }
      height = newHeight;
      view.rerender(draw({ ...chat, messages: [...chat.messages] }));
    },
  };
}

test('streaming follows new lines only while the reader is at the end', () => {
  const transcript = conversation();
  transcript.update(800);
  assert.equal(transcript.writes(), 0, 'a render that fits the same line must leave native scrolling alone');
  transcript.update(830);
  assert.equal(transcript.log.scrollTop, 630);
  transcript.scrollTo(626);
  transcript.update(860);
  assert.equal(transcript.log.scrollTop, 626, 'an upward scroll of four pixels pauses following');
  transcript.scrollTo(660);
  transcript.update(890);
  assert.equal(transcript.log.scrollTop, 690);
  transcript.scrollTo(675, false);
  transcript.update(910);
  assert.equal(transcript.log.scrollTop, 675, 'a delta arriving before the native scroll event respects the new position');
  transcript.scrollTo(30);
  transcript.chat.messages.push({ role: 'user', text: 'Tell me more', id: 'q2', at: '' });
  transcript.update(950);
  assert.equal(transcript.log.scrollTop, 750, 'sending a prompt brings the new exchange into view');
});

test('a growing draft or shorter window keeps the latest line visible only when following it', t => {
  const targets = new Map<Element, () => void>();
  t.mock.method(globalThis, 'ResizeObserver', function (callback: () => void) {
    return {
      observe(node: Element) { targets.set(node, callback); },
      unobserve(node: Element) { targets.delete(node); },
      disconnect() { targets.clear(); },
    };
  });
  const transcript = conversation();
  transcript.update(800);
  const resize = (height: number) => {
    transcript.resize(height);
    targets.get(transcript.log)?.();
  };
  resize(96);
  assert.equal(transcript.log.scrollTop, 704, 'a multiline draft took 104px of the log');
  resize(96);
  assert.equal(transcript.writes(), 1, 'a matching frame does not scroll again');
  transcript.scrollTo(680, false);
  resize(80);
  assert.equal(transcript.log.scrollTop, 680, 'a pending upward scroll wins over a resize');
  transcript.scrollTo(720);
  resize(65);
  assert.equal(transcript.log.scrollTop, 735);
  resize(200);
  assert.equal(transcript.log.scrollTop, 600, 'clearing a draft lets the browser clamp to the end');
  // Chromium restores an intermediate scroll offset when the window shrinks.
  // Its scroll event can arrive before ResizeObserver delivers the new box.
  transcript.resize(40);
  transcript.scrollTo(704);
  resize(40);
  assert.equal(transcript.log.scrollTop, 760, 'automatic forward movement is not a request to read earlier text');
  transcript.view.unmount();
  assert.equal(targets.has(transcript.log), false);
});

test('reading a selection pauses following as the answer grows', () => {
  const transcript = conversation();
  const range = document.createRange();
  range.selectNodeContents(transcript.view.getByText('The experiment found a difference.'));
  const selection = document.getSelection()!;
  selection.addRange(range);
  transcript.update(860);
  assert.equal(transcript.log.scrollTop, 600);
  assert.equal(selection.toString(), 'The experiment found a difference.');
  selection.removeAllRanges();
  transcript.update(900);
  assert.equal(transcript.log.scrollTop, 600, 'clearing a selection leaves the reader in place');
});

const call = (id: string, fields: Partial<AgentToolPart> = {}): AgentToolPart => ({
  type: 'tool', id, server: 'papertok', tool: 'search_papers', state: 'done', startedAt: 0, ms: 1200, result: { papers: [{}, {}] }, ...fields,
});
const madeList = { id: 'agent_4f2a', name: 'Attention reading', paperCount: 3, url: 'https://papertok.app/lists/agent_4f2a' };

function desktopClipboard(t: TestContext) {
  const copied: string[] = [];
  mockDesktop(() => {});
  Object.assign(globalThis, { DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement, matchMedia: window.matchMedia });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  t.after(() => {
    cleanup();
    for (const name of ['paperTokDesktop', 'DOMRect', 'HTMLAnchorElement', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
  });
  return copied;
}

test('card menus open the right list and only undo a newly created feed once', async t => {
  const copied = desktopClipboard(t);
  const feed = { id: 'f_91', name: 'Protein structure', url: 'https://papertok.app/feeds/f_91' };
  const chat: AgentChat = { ...initialChat, messages: [{
    role: 'agent', id: 'a1', at: '', agent: 'codex', status: 'completed', parts: [
      call('add', { tool: 'add_papers_to_list', result: { list: madeList } }),
      call('make', { tool: 'create_feed', result: { feed } }),
    ],
  }] };
  const opened: [string, HTMLElement][] = [];
  const undone: string[] = [];
  let finishUndo!: () => void;
  const undo = new Promise<void>(resolve => { finishUndo = resolve; });
  const options = { ...props, chat, running: false,
    onOpenWrite(write: AgentWrite, from: HTMLElement) { opened.push([write.path, from]); },
    onUndo(message: string, tool: string, write: AgentWrite) { undone.push([message, tool, write.id].join('/')); return undo; },
  };
  const view = render(createElement(app.DesktopNavigationContext, { value: new DesktopNavigation(history) },
    createElement(app.DesktopPageMenu, null, createElement(app.Log, options))));
  const button = within(view.getByRole('group', { name: 'Attention reading' })).getByRole('button', { name: 'Attention reading' });
  button.focus();
  fireEvent.keyDown(button, { key: 'ContextMenu' });
  const listMenu = await view.findByRole('menu', { name: 'List actions' });
  assert.equal(view.queryByRole('menuitem', { name: /Undo/ }), null);
  fireEvent.keyDown(listMenu, { key: 'o', metaKey: true });
  await waitFor(() => assert.equal(view.queryByRole('menu'), null));
  assert.deepEqual(opened, [['/lists/agent_4f2a', button]]);
  const card = view.getByRole('group', { name: 'Protein structure' });
  fireEvent.contextMenu(card, { button: 2 });
  fireEvent.click(await view.findByRole('menuitem', { name: 'Copy feed name' }));
  await waitFor(() => assert.equal(view.queryByRole('menu'), null));
  assert.deepEqual(copied, ['Protein structure']);
  fireEvent.contextMenu(card, { button: 2 });
  fireEvent.keyDown(await view.findByRole('menu', { name: 'Feed actions' }), { key: 'z', metaKey: true });
  await waitFor(() => assert.equal(view.queryByRole('menu'), null));
  fireEvent.contextMenu(card, { button: 2 });
  const busy = await view.findByRole('menuitem', { name: 'Undo feed creation' });
  assert.equal(busy.getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(busy, { key: 'z', metaKey: true });
  assert.deepEqual(undone, ['a1/make/f_91']);
  await act(async () => { finishUndo(); });
});

test('right-click and the keyboard can copy a code sample without the surrounding reply', async t => {
  const copied = desktopClipboard(t);
  const chat: AgentChat = { ...initialChat, messages: [initialChat.messages[0], {
    role: 'agent', id: 'a1', at: '', agent: 'codex', status: 'completed',
    parts: [{ type: 'text', text: 'Compute `sin(x)`.\n\n```python\ny = sin(x)\nz = y + 1\n```' }],
  }] };
  const log = createElement(app.Log, { ...props, chat, running: false });
  const view = render(log);
  assert.equal(view.getByText('sin(x)').tabIndex, -1);
  view.rerender(createElement(app.DesktopNavigationContext, { value: new DesktopNavigation(history) },
    createElement(app.DesktopPageMenu, null, log)));
  const inline = view.getByText('sin(x)');
  inline.focus();
  assert.ok(document.activeElement === inline);
  fireEvent.keyDown(inline, { key: 'F10', shiftKey: true });
  fireEvent.click(await view.findByRole('menuitem', { name: 'Copy code' }));
  await waitFor(() => assert.deepEqual(copied, ['sin(x)']));
  await waitFor(() => assert.ok(document.activeElement === inline));
  fireEvent.contextMenu(inline, { button: 2 });
  fireEvent.keyDown(await view.findByRole('menu', { name: 'Code actions' }), { key: 'Escape' });
  await waitFor(() => assert.ok(!view.queryByRole('menu')));
  const block = view.container.querySelector('pre')!;
  block.focus();
  fireEvent.keyDown(block, { key: 'F10', shiftKey: true });
  const menu = await view.findByRole('menu', { name: 'Code actions' });
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await waitFor(() => assert.deepEqual(copied, ['sin(x)', 'y = sin(x)\nz = y + 1']));
});

test('message menus copy the prompt or the whole answer, leaving selections and links to their own menus', async t => {
  const copied = desktopClipboard(t);
  const chat: AgentChat = { ...initialChat, messages: [initialChat.messages[0], {
    role: 'agent', id: 'a1', at: '', agent: 'codex', status: 'completed',
    parts: [
      { type: 'text', text: 'They measured a difference.' },
      call('search', { input: { query: 'private tool arguments' } }),
      { type: 'text', text: 'See [UltraEP](https://papertok.app/paper/1706.03762).' },
    ],
  }] };
  const log = createElement(app.Log, { ...props, chat, running: false });
  const view = render(createElement(app.DesktopNavigationContext, { value: new DesktopNavigation(history) },
    createElement(app.DesktopPageMenu, null, log)));
  const choose = async (name: string) => {
    fireEvent.click(await view.findByRole('menuitem', { name }));
    await waitFor(() => assert.ok(!view.queryByRole('menu')));
  };
  const prompt = view.getByText('What did the authors find?');
  prompt.focus();
  fireEvent.keyDown(prompt, { key: 'F10', shiftKey: true });
  await choose('Copy message');
  assert.equal(document.activeElement, prompt);
  const paragraph = view.getByText('They measured a difference.');
  fireEvent.contextMenu(paragraph, { button: 2 });
  await choose('Copy response');
  assert.deepEqual(copied, ['What did the authors find?', 'They measured a difference.\n\nSee [UltraEP](https://papertok.app/paper/1706.03762).']);
  const link = view.getByRole('link', { name: 'Paper: UltraEP' });
  fireEvent.contextMenu(link, { button: 2 });
  assert.equal(view.queryByRole('menuitem', { name: 'Copy response' }), null);
  await choose('Copy link');
  assert.equal(copied.at(-1), link.getAttribute('href'));
  const reply = paragraph.closest<HTMLElement>('.ag-turn')!;
  reply.focus();
  const text = paragraph.firstChild!;
  window.getSelection()!.setBaseAndExtent(text, 5, text, 13);
  fireEvent.keyDown(reply, { key: 'ContextMenu' });
  await choose('Copy selected text');
  assert.equal(copied.at(-1), 'measured');
});

function replyView(parts: AgentPart[], status: 'running' | 'completed') {
  const chat: AgentChat = { id: 'thread', title: 'Find papers on attention', messages: [
    { role: 'user', id: 'q1', at: '', text: 'Find papers on attention' },
    { role: 'agent', id: 'a1', at: '', agent: 'claude', status, parts: [{ type: 'text', text: 'Looking.' }, ...parts] },
  ] };
  return createElement(app.Log, { ...props, running: status === 'running', chat });
}

function answer(parts: AgentPart[], status: 'running' | 'completed' = 'completed') {
  return render(replyView(parts, status));
}

/** The one line a stretch of work is drawn as, and the steps it unfolds into. */
function workLine(view: ReturnType<typeof answer>, name: RegExp) {
  // A step row can say the same words: the line is the one outside the steps.
  const lines = view.getAllByRole('button', { name }).filter(button => !button.closest('li'));
  assert.equal(lines.length, 1);
  const [line] = lines;
  const steps = document.getElementById(line.getAttribute('aria-controls')!)!;
  return { line, steps, rows: () => within(steps).getAllByRole('button') };
}

test('an offer for the Reader has a readable label only for the trusted server', () => {
  const view = answer([
    call('edit', { server: 'papertok_reader', tool: 'editor_replace_lines', input: { path: 'main.tex', startLine: 4, endLine: 6 }, result: { status: 'saved', path: 'main.tex', revision: 'a'.repeat(64) } }),
    call('offer', { server: 'papertok_reader', tool: 'offer_reader_version', result: { status: 'offered' } }),
    call('other', { server: 'other', tool: 'offer_reader_version', result: { status: 'offered' } }),
  ]);
  const { line, steps } = workLine(view, /^Edited 1 file/);
  fireEvent.click(line);
  assert.ok(within(steps).getByRole('button', { name: /^Edited main\.tex/ }));
  assert.equal(within(steps).getAllByRole('button', { name: /^Prepared the version/ }).length, 1, 'only the trusted server’s offer reads as one');
  assert.ok(within(steps).getByRole('button', { name: /^Used offer reader version/ }));
});

/** The offer of an answer about the open paper, as the Mac app of one version or another answered it. */
const offeringChat = (answer: Record<string, unknown>): AgentChat => ({ ...initialChat, messages: [{
  role: 'agent', id: 'a1', at: '', agent: 'codex', status: 'completed', readerOutcome: { state: 'asking', paperKey: 'paper' },
  parts: [call('offer', { server: 'papertok_reader', tool: 'offer_reader_version', input: { kind: 'translation' }, result: { status: 'offered', kind: 'translation', title: 'Spanish translation', ...answer } })],
}] });

test('an offer an earlier PaperTok left unanswered says it can no longer be added, and one the reader can still answer does not', () => {
  const expired = /An earlier version of PaperTok prepared this/;
  const view = render(createElement(app.Log, { ...props, running: false, chat: offeringChat({ expectedRootFile: 'main.tex', preparedEdits: 3 }) }));
  assert.ok(view.getByText(expired));
  assert.equal(view.queryByRole('button', { name: 'Add to Reader' }), null);
  view.rerender(createElement(app.Log, { ...props, running: false, chat: offeringChat({ stagingId: 'c'.repeat(64), readerText: 'available' }) }));
  assert.equal(view.queryByText(expired), null);
});

test('an old offer refused for its paper’s source does not suggest asking for it again', () => {
  const refused = (code: 'build_failed' | 'source_unsupported' | 'paper_does_not_build'): AgentChat => {
    const chat = offeringChat({ expectedRootFile: 'main.tex', preparedEdits: 3 });
    return { ...chat, messages: chat.messages.map(message => (message.role === 'agent' ? { ...message, readerOutcome: { state: 'failed', paperKey: 'paper', code } } : message)) };
  };
  const view = render(createElement(app.Log, { ...props, running: false, chat: refused('build_failed') }));
  assert.ok(view.getByText(/can no longer be added to the Reader\. Ask for it again\.$/));
  for (const code of ['source_unsupported', 'paper_does_not_build'] as const) {
    view.rerender(createElement(app.Log, { ...props, running: false, chat: refused(code) }));
    assert.ok(view.getByText(/can no longer be added to the Reader\.$/));
    assert.equal(view.queryByText(/Ask for it again/), null, code);
  }
});

test('translation progress changes in place without moving focus or announcing each poll', () => {
  const reader = (id: string, tool: string, result: unknown) => call(id, { server: 'papertok_reader', tool, result });
  const start = { ...reader('start', 'transform_paper', { status: 'started', units: 4 }), input: { instruction: 'Translate it.', language: 'Spanish' } };
  const draw = (parts: AgentToolPart[]) => {
    const chat: AgentChat = { ...initialChat, messages: [{ role: 'agent', id: 'a1', at: '', agent: 'codex', status: 'running', parts }] };
    return createElement(app.Log, { ...props, chat });
  };
  // An old poll may precede the accepted request. Its progress must not
  // leak into the new job, even when both papers have the same unit count.
  const earlier = reader('earlier', 'transform_status', { status: 'running', units: 4, unitsDone: 3 });
  const view = render(draw([earlier, start]));
  const log = view.getByRole('log');
  log.focus();
  // The log's own announcement, beside it: the log itself stays busy until the turn ends.
  const status = view.getAllByRole('status').find(region => !log.contains(region));
  assert.ok(status);
  const progress = view.getByRole('progressbar', { name: 'Translating the paper' });
  assert.equal(progress.getAttribute('aria-valuemin'), '0');
  assert.equal(progress.getAttribute('aria-valuemax'), '100');
  assert.equal(progress.getAttribute('aria-valuenow'), '0');
  assert.equal(progress.getAttribute('aria-valuetext'), '0 of 4 parts');
  const fill = progress.firstElementChild;
  assert.ok(fill instanceof window.HTMLElement);
  assert.equal(fill.style.transform, 'scaleX(0)');
  const parts = [start, reader('poll', 'transform_status', { status: 'running', units: 4, unitsDone: 3 })];
  view.rerender(draw(parts));
  assert.equal(progress.getAttribute('aria-valuenow'), '75');
  assert.equal(progress.getAttribute('aria-valuetext'), '3 of 4 parts');
  assert.ok(view.getByText('3 of 4 parts'));
  assert.equal(progress.firstElementChild, fill);
  assert.equal(fill.style.transform, 'scaleX(0.75)');
  assert.equal(status.textContent, 'Translating the paper');
  const pressable = view.queryAllByRole('button').filter(button => !button.closest('[inert]') && button.getAttribute('aria-disabled') !== 'true' && !button.hasAttribute('disabled'));
  assert.ok(pressable.every(button => button.hasAttribute('aria-expanded')), 'nothing to answer while the paper is translated, only its steps to unfold');
  assert.equal(view.queryByText('Thinking'), null);
  const finalising = reader('finishing', 'transform_status', { status: 'running', units: 4, unitsDone: 4 });
  view.rerender(draw([...parts, finalising]));
  assert.equal(progress.getAttribute('aria-valuenow'), '100');
  assert.ok(view.getByText('4 of 4 parts'));
  assert.equal(view.queryByLabelText('Complete'), null);
  view.rerender(draw([...parts, finalising, reader('last', 'transform_status', { status: 'done', units: 4, transformed: 3, kept: 1 })]));
  assert.equal(status.textContent, 'Translated 3 parts. 1 stayed unchanged.');
  assert.ok(view.getByText('3 parts, 1 kept unchanged'), 'the card says what the announcement says');
  assert.equal(view.queryByRole('progressbar'), null);
  assert.ok(progress.isConnected, 'the track stays in place after completion');
  assert.ok(progress.closest('[inert]'), 'and folds out of reach');
  assert.equal(document.activeElement, log);
});

test('several paper searches read as one collapsed line that unfolds into their steps', () => {
  const view = answer([call('s1'), call('s2', { tool: 'get_paper' }), call('s3')]);
  const { line, steps, rows } = workLine(view, /^Searched papers and looked up a paper/);
  assert.equal(line.getAttribute('aria-expanded'), 'false');
  assert.equal(view.container.querySelectorAll('.ag-work').length, 1, 'one line for the three calls');
  assert.equal(rows().length, 3, 'every call is inside it');
  assert.ok(steps.closest('[inert]'));
  fireEvent.click(line);
  assert.equal(line.getAttribute('aria-expanded'), 'true');
  assert.equal(steps.closest('[inert]'), null);
  assert.deepEqual(rows().map(row => row.textContent), ['Searched papers2 papers', 'Looked up a paper2 papers', 'Searched papers2 papers']);
});

test('six completed editor calls in a reopened chat expand into their steps and source arguments', () => {
  const revision = 'a'.repeat(64);
  const inputs = [
    { tool: 'editor_open', input: {} },
    { tool: 'editor_read_file', input: { path: 'main.tex' } },
    { tool: 'editor_write_file', input: { path: 'main.tex', content: 'Translated text.', expectedRevision: revision } },
    { tool: 'editor_replace_text', input: { path: 'main.tex', oldText: 'Translated text.', newText: 'Revised text.', expectedRevision: revision } },
    { tool: 'editor_build', input: { rootFile: 'main.tex' } },
    { tool: 'editor_show_in_reader', input: { buildId: revision } },
  ];
  const view = answer(inputs.map(({ tool, input }, index) => call(`e${index}`, {
    server: 'papertok_reader', tool: `mcp__papertok_reader__${tool}`,
    input, result: undefined,
  })));
  const { line, steps, rows } = workLine(view, /^Read the source/);
  assert.equal(line.getAttribute('aria-expanded'), 'false');
  fireEvent.click(line);
  assert.equal(line.getAttribute('aria-expanded'), 'true');
  assert.equal(steps.closest('[inert]'), null);
  assert.deepEqual(rows().map(row => row.textContent), [
    'Opened the source', 'Read main.tex', 'Edited main.tex', 'Edited main.tex', 'Built the PDF', 'Showed it in the Reader',
  ]);
  assert.equal(view.queryByRole('group', { name: 'Highlights' }), null);
  const read = within(steps).getByRole('button', { name: 'Read main.tex' });
  fireEvent.click(read);
  const args = document.getElementById(read.getAttribute('aria-controls')!)!;
  assert.equal(read.getAttribute('aria-expanded'), 'true');
  assert.equal(args.closest('[inert]'), null);
  assert.equal(within(args).getByRole('group', { name: 'Arguments' }).textContent, '{\n  "path": "main.tex"\n}');
  // Without a saved receipt no file is known to have changed, and the line does not count one.
  assert.ok(!/\b0 files\b/.test(line.textContent ?? ''), `the line counts no files it cannot name: ${line.textContent}`);
});

test('a failed editor build stays visible as a failed step beside successful edits', () => {
  const view = answer([
    call('edit', { server: 'papertok_reader', tool: 'editor_replace_text', input: { path: 'main.tex', oldText: 'A.', newText: 'B.' }, result: { status: 'saved', path: 'main.tex', revision: 'b'.repeat(64) } }),
    call('build', { server: 'papertok_reader', tool: 'editor_build', state: 'failed', result: { success: false, status: 'failed', log: 'Undefined control sequence.\nNo PDF produced.' } }),
  ]);
  const { line, steps } = workLine(view, /1 failed/);
  assert.ok(line.textContent?.startsWith('Edited 1 file'), 'the line says what worked, and how many calls failed');
  fireEvent.click(line);
  assert.ok(within(steps).getByRole('button', { name: /^Edited main\.tex/ }));
  const failed = within(steps).getByRole('button', { name: /^Building the PDF|^Built the PDF/ });
  assert.ok(failed.textContent?.endsWith('Failed'));
  assert.equal(failed.closest('li')?.getAttribute('data-state'), 'failed');
  fireEvent.click(failed);
  const details = document.getElementById(failed.getAttribute('aria-controls')!)!;
  assert.equal(details.closest('[inert]'), null);
  const error = view.getByRole('group', { name: 'Error details' });
  assert.equal(error.textContent, 'Undefined control sequence.\nNo PDF produced.');
  assert.equal(error.tabIndex, 0, 'long diagnostics can be focused and scrolled with the keyboard');
  const edited = view.getByRole('group', { name: 'Edited files' });
  assert.ok(within(edited).getByText('1 edited file'), 'the edit is kept as an outcome of its own');
  assert.equal(steps.contains(edited), false);
  assert.equal(view.queryByRole('group', { name: 'Highlights' }), null);
});

test('collapsing the work line makes open nested diagnostics and arguments inert', () => {
  const view = answer([call('build', {
    server: 'papertok_reader', tool: 'editor_build', state: 'failed',
    input: { rootFile: 'main.tex' }, result: { status: 'failed', log: 'No PDF produced.' },
  })]);
  const { line, steps: calls } = workLine(view, /1 failed/);
  fireEvent.click(line);
  const build = within(calls).getByRole('button', { name: /Failed$/ });
  const details = document.getElementById(build.getAttribute('aria-controls')!)!;
  fireEvent.click(build);
  const error = view.getByRole('group', { name: 'Error details' });
  const args = view.getByRole('group', { name: 'Arguments' });
  assert.equal(error.closest('[inert]'), null);
  assert.equal(args.closest('[inert]'), null);
  fireEvent.click(line);
  assert.equal(build.getAttribute('aria-expanded'), 'true', 'the nested call stays open for the next expansion');
  assert.ok(error.closest('[inert]') === calls, 'the collapsed line excludes its open diagnostic from interaction');
  assert.ok(args.closest('[inert]') === calls);
  fireEvent.click(line);
  assert.equal(error.closest('[inert]'), null);
  assert.equal(args.closest('[inert]'), null);
  fireEvent.click(build);
  assert.ok(error.closest('[inert]') === details, 'closing the call also excludes its contents from interaction');
  assert.ok(args.closest('[inert]') === details);
});

test('reader highlights keep their own outcome beside editor and unknown reader calls', () => {
  const view = answer([
    call('mark', { server: 'papertok_reader', tool: 'highlight_passage', input: { quote: 'Accuracy rose.' }, result: { status: 'highlighted', id: 'h1a2b3c4d1f', text: 'Accuracy rose.', section: 'I. Introduction' } }),
    call('build', { server: 'papertok_reader', tool: 'editor_build', result: { success: true, status: 'built' } }),
    call('unknown', { server: 'papertok_reader', tool: 'read_notes', result: undefined }),
  ]);
  const highlights = view.getByRole('group', { name: 'Highlights' });
  assert.ok(within(highlights).getByText('1 highlight'));
  assert.ok(within(highlights).getByText('Accuracy rose.'));
  assert.equal(highlights.textContent?.includes('I. Introduction'), false);
  assert.ok(within(highlights).queryAllByRole('button').every(button => button.hasAttribute('disabled')), 'a highlight read away from its paper has no jump or undo');
  const { line, steps } = workLine(view, /^Highlighted the paper/);
  assert.equal(steps.contains(highlights), false, 'the highlight is not folded away with the steps');
  fireEvent.click(line);
  assert.deepEqual(within(steps).getAllByRole('button').map(row => row.textContent), ['Highlighted a passageAccuracy rose.', 'Built the PDF', 'Used read notes']);
});

test('a highlight the agent comes back to with a note is one line, with the note', () => {
  const made = { status: 'highlighted', id: 'h1a2b3c4d1f', text: 'Accuracy rose.' };
  const view = answer([
    call('mark', { server: 'papertok_reader', tool: 'highlight_passage', input: { quote: 'Accuracy rose.' }, result: made }),
    call('note', { server: 'papertok_reader', tool: 'add_note', input: { quote: 'Accuracy rose.', note: 'The main result.' }, result: made }),
  ]);
  const highlights = view.getByRole('group', { name: 'Highlights' });
  assert.ok(within(highlights).getByText('1 highlight'));
  assert.equal(within(highlights).getAllByText('Accuracy rose.').length, 1);
  assert.ok(within(highlights).getByLabelText('With a note'));
});

test('finishing an answer keeps its work line as the reader left it, and the focus on it', async () => {
  const highlights = ['The strain rose.', 'The signal faded.'].map((text, index) => call(`mark${index}`, {
    server: 'papertok_reader', tool: 'highlight_passage', input: { quote: text },
    result: { status: 'highlighted', id: `h1a2b3c4d1${index}`, text },
  }));
  const view = render(replyView(highlights, 'running'));
  const button = view.getByRole('button', { name: /^Thinking/ });
  button.focus();
  fireEvent.click(button);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  fireEvent.click(button);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  view.rerender(replyView(highlights, 'completed'));
  // The words change in place over a few frames.
  const after = await waitFor(() => view.getByRole('button', { name: /^Highlighted the paper/ }));
  assert.equal(after, button, 'the same line, now saying what was done');
  assert.equal(after.getAttribute('aria-expanded'), 'false');
  assert.ok(document.activeElement === after);
  fireEvent.click(after);
  assert.equal(after.getAttribute('aria-expanded'), 'true');
});

test('a stretch of work with a call still running says it is searching', () => {
  const view = answer([call('s1'), call('s2', { state: 'running', ms: undefined, result: undefined })], 'running');
  assert.equal(workLine(view, /^Searching papers/).line.getAttribute('aria-expanded'), 'false');
});

test('a list the agent made keeps its own outcome outside the work line', () => {
  const view = answer([call('s1'), call('c1', { tool: 'create_list', result: { list: madeList } })]);
  const card = view.getByRole('group', { name: 'Attention reading' });
  const { line, steps } = workLine(view, /^Searched papers and created a list/);
  assert.equal(line.closest('.ag-work')?.contains(card), false);
  assert.ok(within(card).getByRole('button', { name: 'Attention reading' }));
  assert.ok(within(card).getByText('3 papers'));
  assert.equal(steps.contains(card), false, 'the card is not folded away with the steps');
});

test('a repeated list receipt leaves one actionable card and preserves the rest of the answer', () => {
  const view = answer([
    call('c1', { tool: 'create_list', result: { list: madeList } }),
    { type: 'text', text: "**List:** [Attention reading](https://papertok.app/lists/agent_4f2a). It's private.\n\nRead these three papers together." },
  ]);
  assert.ok(within(view.getByRole('group', { name: 'Attention reading' })).getByRole('button', { name: 'Attention reading' }));
  assert.ok(view.getByText('Read these three papers together.'));
  assert.ok(!view.queryByRole('link', { name: 'List: Attention reading' }));
});

const repeatedBullet = `- **List:** [${madeList.name}](${madeList.url}). It's private.`;
const aliasBullet = `- [Three papers on attention](${madeList.url})`;
for (const [kind, markdown, expected] of [
  ['standalone', repeatedBullet, 0],
  ['links only', [repeatedBullet, aliasBullet].join('\n'), 1],
  ['mixed', [repeatedBullet, '- Read these together.', aliasBullet].join('\n'), 2],
] as const) {
  test(`a repeated list receipt in a ${kind} Markdown list leaves no duplicate or empty bullet`, () => {
    const view = answer([
      call('c1', { tool: 'create_list', result: { list: madeList } }),
      { type: 'text', text: markdown },
    ]);
    assert.ok(within(view.getByRole('group', { name: 'Attention reading' })).getByRole('button', { name: 'Attention reading' }));
    assert.ok(!view.queryByRole('link', { name: 'List: Attention reading' }));
    // The steps of the work line are a list of their own: count the answer's bullets.
    const prose = [...view.container.querySelectorAll<HTMLElement>('.ag-prose')].at(-1);
    assert.ok(prose);
    assert.equal(within(prose).queryAllByRole('listitem').length, expected);
    if (!expected) assert.ok(!within(prose).queryByRole('list'));
    else assert.ok(view.getByRole('link', { name: 'List: Three papers on attention' }));
    if (kind === 'mixed') assert.ok(view.getByText('Read these together.'));
  });
}

test('the first message the reader sent is shown, even when the title repeats it', () => {
  const view = answer([]);
  const prompt = view.getByText('Find papers on attention', { selector: 'p' });
  assert.equal(prompt.className, 'ag-user');
  assert.equal(prompt.closest('.visually-hidden'), null);
});

test('a chat reopened where the reader left it opens there instead of at its end', (t) => {
  // jsdom does not lay out text. Model a 200px viewport over an 800px transcript from the log's first layout.
  let height = 800;
  let top = 0;
  const element = window.HTMLElement.prototype;
  Object.defineProperties(element, {
    clientHeight: { configurable: true, get: () => 200 },
    scrollHeight: { configurable: true, get: () => height },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.min(height - 200, value); } },
  });
  t.after(() => { for (const name of ['clientHeight', 'scrollHeight', 'scrollTop']) Reflect.deleteProperty(element, name); });
  const left = { ...props, resumeTop: 240 };
  const view = render(createElement(app.Log, { ...left, chat: initialChat }));
  assert.equal(top, 240, 'the log opens where it was left');
  const last = initialChat.messages[1];
  assert.ok(last.role === 'agent');
  height = 860;
  view.rerender(createElement(app.Log, { ...left, chat: { ...initialChat, messages: [initialChat.messages[0], { ...last, parts: [{ type: 'text', text: 'The experiment found a difference.\n\nMore evidence arrived.' }] }] } }));
  assert.equal(top, 240, 'an answer that grew while the reader was away does not pull the log to its end');
  cleanup();
  top = 0;
  render(createElement(app.Log, { ...props, chat: initialChat }));
  assert.equal(top, 660, 'a chat opened any other way starts at its end');
});

test('the Open button of a list the agent made hands itself over, and the place noted for it finds it again', () => {
  const pressed: HTMLElement[] = [];
  const chat: AgentChat = { id: 'thread', title: 'Find papers on attention', messages: [
    { role: 'user', id: 'q1', at: '', text: 'Find papers on attention' },
    { role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'completed', parts: [{ type: 'text', text: 'Done.' }, call('s1'), call('c1', { tool: 'create_list', result: { list: madeList } })] },
  ] };
  const opening = { ...props, running: false, onOpenWrite: (_write: unknown, from: HTMLElement) => { pressed.push(from); } };
  const view = render(createElement(app.Log, { ...opening, chat }));
  const open = within(view.getByRole('group', { name: 'Attention reading' })).getByRole('button', { name: 'Attention reading' });
  fireEvent.click(open);
  assert.deepEqual(pressed, [open]);
  const log = view.getByRole('log');
  const place = chatPlace(log, { id: chat.id, project: 'thesis' }, open);
  assert.deepEqual(place, { id: 'thread', project: 'thesis', top: 0, control: { name: 'Attention reading', nth: 0 } });
  assert.equal(chatControl(log, place.control), open);
  // The answer went on while the reader was away: a call that ran before the list now has its own row.
  const longer: AgentChat = { ...chat, messages: [chat.messages[0], {
    role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'completed',
    parts: [{ type: 'text', text: 'Done.' }, call('s0', { tool: 'get_paper' }), call('s1'), call('c1', { tool: 'create_list', result: { list: madeList } })],
  }] };
  view.rerender(createElement(app.Log, { ...opening, chat: longer }));
  assert.equal(chatControl(log, place.control), within(view.getByRole('group', { name: 'Attention reading' })).getByRole('button', { name: 'Attention reading' }), 'a control that appeared before it does not displace it');
  assert.equal(chatControl(log, { name: 'Attention reading', nth: 1 }), null, 'a log that no longer has that control gives none');
  assert.equal(chatControl(log, null), null);
});

test('a change to My version is confirmed under the reply that made it, and one made in the Editor after the conversation', () => {
  const chat: AgentChat = { id: 'thread', title: 'Translate section 3', messages: [
    { role: 'user', id: 'q1', at: '', text: 'Translate section 3 into Spanish.' },
    { role: 'agent', id: 'a1', at: '', agent: 'codex', status: 'completed', parts: [{ type: 'text', text: 'Here is the translation.' }] },
    { role: 'user', id: 'q2', at: '', text: 'Thanks.' },
    { role: 'agent', id: 'a2', at: '', agent: 'codex', status: 'completed', parts: [{ type: 'text', text: 'You are welcome.' }] },
  ] };
  const changes: { readerChanges: ReaderChange[] } = { readerChanges: [
    { paperKey: 'paper', chatId: 'thread', replyId: 'a1', changeId: 'c1', title: 'Spanish translation of section 3', kind: 'translation', author: 'codex', status: 'ready', canUndo: true },
    { paperKey: 'paper', chatId: 'thread', replyId: null, changeId: 'c2', title: 'Your edits', kind: 'edit', author: 'reader', status: 'ready', canUndo: true },
    { paperKey: 'paper', chatId: 'another-chat', replyId: 'a2', changeId: 'c3', title: 'A rewrite from another chat', kind: 'rewrite', author: 'codex', status: 'ready', canUndo: true },
  ] };
  const view = render(createElement(app.Log, { ...props, ...changes, running: false, chat }));
  const cards = within(view.getByRole('log')).getAllByRole('group', { name: /^(Spanish translation of section 3|Your edits|A rewrite from another chat)$/ });
  assert.deepEqual(cards.map(card => card.getAttribute('aria-label')), ['Spanish translation of section 3', 'Your edits']);
  assert.ok(cards[0].compareDocumentPosition(view.getByText('Thanks.')) & Node.DOCUMENT_POSITION_FOLLOWING, 'under the reply that made it, before the next message');
  assert.ok(view.getByText('You are welcome.').compareDocumentPosition(cards[1]) & Node.DOCUMENT_POSITION_FOLLOWING, 'after the conversation');
});

test('a visible standalone Reader change replaces the welcome even after it is undone', () => {
  const chat: AgentChat = { id: 'thread', title: 'New chat', messages: [] };
  const change: ReaderChange = { paperKey: 'paper', chatId: 'thread', replyId: null, changeId: 'notes', title: 'Notes and highlights updated', kind: 'notes', author: 'reader', status: 'ready', canUndo: true };
  const draw = (readerChanges: typeof change[]) => createElement(app.Log, { ...props, running: false, arrive: true, chat, readerChanges });
  const view = render(draw([]));
  const welcome = 'What would you like to know about this paper?';
  assert.ok(view.getByRole('heading', { name: welcome }));
  assert.ok(view.getByRole('list', { name: 'Suggestions' }));
  view.rerender(draw([{ ...change, chatId: 'another-chat' }]));
  assert.ok(view.getByRole('heading', { name: welcome }));
  assert.equal(view.queryAllByRole('group', { name: 'Notes and highlights updated' }).length, 0);
  view.rerender(draw([change]));
  assert.ok(view.getByRole('group', { name: 'Notes and highlights updated' }));
  assert.equal(view.queryAllByRole('heading', { name: welcome }).length, 0);
  assert.equal(view.queryAllByRole('list', { name: 'Suggestions' }).length, 0);
  assert.equal(view.getByRole('log').hasAttribute('data-arrive'), false);
  view.rerender(draw([{ ...change, status: 'undone', canUndo: false }]));
  assert.ok(view.getByRole('group', { name: 'Notes and highlights updated' }));
  assert.ok(view.getByText('Removed from My version'));
  assert.equal(view.queryAllByRole('button', { name: 'Undo' }).length, 0);
  assert.equal(view.queryAllByRole('heading', { name: welcome }).length, 0);
  assert.equal(view.queryAllByRole('list', { name: 'Suggestions' }).length, 0);
  view.rerender(draw([]));
  assert.ok(view.getByRole('heading', { name: welcome }));
  assert.ok(view.getByRole('list', { name: 'Suggestions' }));
});

test('a completed answer offers a note only beside the exact paper and version that were asked about', async () => {
  const passage = { sectionId: 'b6', occurrence: 1, quote: 'An example.', buildId: 'a'.repeat(64) };
  const question = { role: 'user' as const, id: 'q', at: '', text: 'Explain this passage.', passage };
  const answers: string[] = [];
  const answerNotes = {
    paperKey: 'work', buildId: passage.buildId, passages: [], readStatus: 'ready',
    async save(selected: import('../../models/reader-passage.ts').AgentPassage, note: string) { assert.deepEqual(selected, passage); answers.push(note); },
    show() {}, reconnect() {},
  };
  const draw = (status: 'completed' | 'stopped' | 'running', paperKey = 'work', buildId = passage.buildId, text = 'An example with context.') => {
    const chat: AgentChat = { ...initialChat, messages: [question, {
      role: 'agent', id: 'reply', at: '', agent: 'codex', paperKey, status, parts: [{ type: 'text', text }],
    }] };
    return createElement(app.Log, { ...props, chat, running: status === 'running', answerNotes: { ...answerNotes, buildId } });
  };
  const view = render(draw('running'));
  assert.ok(view.getByText('An example.'));
  const add = () => view.queryByRole('button', { name: 'Add note' });
  assert.equal(add(), null);
  view.rerender(draw('stopped'));
  assert.equal(add(), null);
  view.rerender(draw('completed', 'another-paper'));
  assert.equal(add(), null);
  view.rerender(draw('completed', 'work', 'b'.repeat(64)));
  assert.equal(add(), null);
  view.rerender(draw('completed'));
  const note = within(view.getByRole('group', { name: /as a note$/ }));
  assert.ok(note.getByText('Codex, on My version'));
  assert.equal(note.getByRole('button', { name: 'Add note' }), add());
  assert.deepEqual(answers, []);
  await act(async () => { fireEvent.click(add()!); fireEvent.click(add()!); });
  assert.deepEqual(answers, ['An example with context.']);
});

test('a passage note awaiting confirmation stays busy when the chat reopens', () => {
  const passage = { sectionId: 'b6', quote: 'An example.', buildId: null };
  const draft = { ...passage, id: 'ai-note', paperId: 'work', paperTitle: 'A paper', level: 'full-text', paragraphIndex: 0,
    language: 'en', kind: 'ai' as const, note: 'An answer.' };
  const chat: AgentChat = { ...initialChat, messages: [
    { role: 'user', id: 'q', at: '', text: 'Explain this.', passage },
    { role: 'agent', id: 'reply', at: '', agent: 'codex', paperKey: 'work', status: 'completed', parts: [{ type: 'text', text: draft.note }] },
  ] };
  const draw = (pending: boolean) => createElement(app.Log, { ...props, chat, running: false, answerNotes: {
    paperKey: 'work', buildId: null, readStatus: 'ready', passages: [{ ...draft, saving: pending ? draft : undefined }],
    async save() { assert.fail('an unconfirmed note cannot be submitted twice'); }, show() {}, reconnect() {},
  } });
  const view = render(draw(true));
  const card = view.getByRole('group', { name: /as a note$/ });
  assert.equal(card.getAttribute('aria-busy'), 'true');
  assert.equal(view.getByRole('button', { name: 'Saving…' }).getAttribute('aria-disabled'), 'true');
  view.rerender(draw(false));
  assert.equal(card.hasAttribute('aria-busy'), false);
  assert.ok(view.getByRole('button', { name: 'View note' }));
});

test('an annotation-only refresh keeps passage and saved answer links, never writes through an older build', () => {
  const passage = { sectionId: 'e:b2:b7', quote: 'We measured a short pulse.', buildId: 'b2' };
  const response = 'The pulse was brief.';
  const chat: AgentChat = { ...initialChat, messages: [
    { role: 'user', id: 'q', at: '', text: 'Explain this.', passage },
    { role: 'agent', id: 'reply', at: '', agent: 'codex', paperKey: 'work', status: 'completed',
      parts: [{ type: 'text', text: response }] },
  ] };
  const visits: string[] = [];
  const draw = (buildId: string | null, note?: string, paperKey = 'work', passageBuilds = ['b1', 'b2']) => {
    const answerNotes = {
      paperKey, buildId, passageBuilds, readStatus: 'ready', answerLimit: null,
      passages: note ? [{ ...passage, id: 'saved', paperId: 'work', level: 'full-text', paragraphIndex: 0,
        language: 'en', kind: 'ai', note } as const] : [],
      async save() { assert.fail('an older build cannot write'); }, show() { visits.push('show'); },
      locate() { visits.push('locate'); }, reconnect() {},
    };
    return createElement(app.Log, { ...props, chat, running: false, answerNotes });
  };
  const view = render(draw('b3', response));
  const link = 'Go to passage in My version';
  fireEvent.click(view.getByRole('button', { name: link }));
  fireEvent.click(view.getByRole('button', { name: 'View note' }));
  assert.deepEqual(visits, ['locate', 'show']);
  for (const note of [undefined, 'A revised note.']) {
    view.rerender(draw('b3', note));
    assert.ok(view.getByRole('button', { name: link }));
    assert.equal(view.queryByRole('group', { name: /as a note$/ }), null);
  }
  for (const other of [draw(null, response), draw('b3', response, 'elsewhere'), draw('b4', response, 'work', [])]) {
    view.rerender(other);
    assert.equal(view.queryByRole('button', { name: link }), null);
    assert.equal(view.queryByRole('group', { name: /as a note$/ }), null);
    assert.ok(view.getByText(passage.quote));
  }
});

test('quoted passages link only to the same paper and edition as the question', () => {
  const passage = { sectionId: 'b6', quote: 'We measured a short pulse.', buildId: 'my-copy' };
  const chat: AgentChat = { ...initialChat, messages: [
    { role: 'user', id: 'q', at: '', text: 'Explain this.', passage },
    { role: 'agent', id: 'reply', at: '', agent: 'codex', paperKey: 'work', status: 'completed', parts: [] },
  ] };
  const visits: unknown[] = [];
  const draw = (paperKey: string, buildId: string | null) => {
    const answerNotes = {
      paperKey, buildId, passages: [], readStatus: 'ready', answerLimit: null,
      async save() {}, show() {}, reconnect() {}, locate(target: unknown) { visits.push(target); },
    };
    return createElement(app.Log, { ...props, chat, running: false, answerNotes });
  };
  const view = render(draw('work', 'my-copy'));
  const name = 'Go to passage in My version';
  fireEvent.click(view.getByRole('button', { name, description: passage.quote }));
  assert.deepEqual(visits, [passage]);
  view.rerender(draw('work', null));
  assert.equal(view.queryByRole('button', { name }), null);
  view.rerender(draw('another-work', 'my-copy'));
  assert.equal(view.queryByRole('button', { name }), null);
  assert.ok(view.getByText(passage.quote));
});

test('a proposed LaTeX range only travels with the confirmed answer for that selection', async () => {
  const passage = { sectionId: 'b6', quote: 'We measured a short pulse.', buildId: null };
  const location = { path: 'body.tex', expectedRevision: 'b'.repeat(64), startUtf16: 22, endUtf16: 56 };
  const chat: AgentChat = { ...initialChat, messages: [
    { role: 'user', id: 'q', at: '', text: 'Explain this.', passage },
    { role: 'agent', id: 'reply', at: '', agent: 'codex', paperKey: 'work', status: 'completed',
      noteLocation: location, parts: [{ type: 'text', text: 'The pulse was brief.' }] },
  ] };
  const saved: unknown[] = [];
  const view = render(createElement(app.Log, { ...props, chat, running: false, answerNotes: {
    paperKey: 'work', buildId: null, passages: [], readStatus: 'ready',
    async save(...args) { saved.push(args); }, show() {}, reconnect() {},
  } }));
  const add = view.getByRole('button', { name: 'Add note' });
  assert.equal(view.queryByText('body.tex'), null);
  assert.deepEqual(saved, []);
  await act(async () => { fireEvent.click(add); fireEvent.click(add); });
  assert.deepEqual(saved, [[passage, 'The pulse was brief.', null, location]]);
});

test('long agent answers stay intact until the reader shortens the note', async () => {
  const passage = { sectionId: 'b2', quote: 'An example.', buildId: null };
  const answer = 'Measurements. '.repeat(120);
  const chat: AgentChat = { ...initialChat, messages: [
    { role: 'user', id: 'q', at: '', text: 'Explain this.', passage },
    { role: 'agent', id: 'reply', at: '', agent: 'codex', paperKey: 'work', status: 'completed', parts: [{ type: 'text', text: answer }] },
  ] };
  const answers: string[] = [];
  const response = createElement(app.Log, { ...props, chat, running: false, answerNotes: {
    paperKey: 'work', buildId: null, passages: [], readStatus: 'ready',
    async save(_selected, text) { answers.push(text); }, show() {}, reconnect() {},
  } });
  const view = render(response);
  fireEvent.click(view.getByRole('button', { name: 'Edit before adding as note' }));
  const field = view.getByRole('textbox', { name: 'Note from this answer' });
  assert.ok(field instanceof window.HTMLTextAreaElement);
  assert.equal(field.value, answer.trim());
  const add = view.getByRole('button', { name: 'Add note' });
  fireEvent.click(add);
  assert.deepEqual(answers, []);
  fireEvent.change(field, { target: { value: 'Measurements.' } });
  view.rerender(createElement(app.Log, { ...props, chat, running: false }));
  assert.equal(view.queryByRole('button', { name: 'Add note' }), null);
  view.rerender(response);
  const restored = view.getByRole('textbox', { name: 'Note from this answer' });
  assert.ok(restored instanceof window.HTMLTextAreaElement);
  assert.equal(restored.value, 'Measurements.');
  await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Add note' })); });
  assert.deepEqual(answers, ['Measurements.']);
  assert.ok(view.getByText(answer.trim()));
});

test('a saved AI note can be the prefix of a longer draft without closing its editor', async () => {
  const passage = { sectionId: 'b6', quote: 'An example.', buildId: null };
  const chat: AgentChat = { ...initialChat, messages: [
    { role: 'user', id: 'q', at: '', text: 'Explain this.', passage },
    { role: 'agent', id: 'reply', at: '', agent: 'codex', paperKey: 'work', status: 'completed',
      parts: [{ type: 'text', text: 'A longer explanation. '.repeat(80) }] },
  ] };
  const answers: string[] = [];
  const draw = (note: string) => createElement(app.Log, { ...props, chat, running: false, answerNotes: {
    paperKey: 'work', buildId: null, readStatus: 'ready',
    passages: [{ ...passage, id: 'saved', paperId: 'work', level: 'full-text', paragraphIndex: 0, language: 'en', kind: 'ai', note }],
    async save(_selected, text) { answers.push(text); }, show() {}, reconnect() {},
  } });
  const view = render(draw('The answer'));
  fireEvent.click(view.getByRole('button', { name: 'Edit before adding as note' }));
  const field = view.getByRole('textbox', { name: 'Note from this answer' });
  await waitFor(() => assert.ok(document.activeElement === field));
  fireEvent.change(field, { target: { value: 'The answer' } });
  assert.ok(document.activeElement === field);
  assert.ok(view.getByRole('button', { name: 'Replace AI note' }));
  fireEvent.change(field, { target: { value: 'The answer continues.' } });
  await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Replace AI note' })); });
  assert.deepEqual(answers, ['The answer continues.']);
  view.rerender(draw('The answer continues.'));
  assert.ok(view.getByRole('button', { name: 'View note' }));
  assert.equal(field.isConnected, false);
});

test('a list made and then filled is drawn once with its latest count, and the answer naming it adds no second one', () => {
  const view = answer([
    call('c1', { tool: 'create_list', result: { list: { ...madeList, paperCount: 1 } } }),
    call('a1', { tool: 'add_papers_to_list', result: { list: { ...madeList, paperCount: 3 } } }),
    call('a2', { tool: 'add_papers_to_list', result: { list: { ...madeList, paperCount: 5 } } }),
    { type: 'text', text: `**List:** [${madeList.name}](${madeList.url}). It's private.\n\nFive papers on attention.` },
  ]);
  assert.ok(view.getByText('Five papers on attention.'));
  const cards = view.getAllByRole('group', { name: 'Attention reading' });
  assert.equal(cards.length, 1, 'one card for the list');
  const [card] = cards;
  assert.ok(within(card).getByText('5 papers'));
  assert.ok(!within(card).queryByText('1 paper'));
  assert.equal(view.getAllByRole('button', { name: 'Attention reading' }).length, 1, 'one way to open it');
  assert.ok(!view.queryByRole('link', { name: 'List: Attention reading' }), 'the answer’s link to it is not a second one');
  assert.ok(within(card).getByRole('button', { name: 'Undo: remove the list Attention reading' }), 'the call that made it still undoes it');
});

/** A reply that made `part`'s list or feed, drawn with Undo and Create again that record what they were given. */
function madeByReply(part: AgentToolPart) {
  const undone: string[] = [];
  const redone: Array<[string, string, AgentWrite, Record<string, unknown>]> = [];
  let finish!: () => void;
  const options = {
    ...props, running: false,
    onUndo(message: string, tool: string, write: AgentWrite) { undone.push([message, tool, write.id].join('/')); return Promise.resolve(); },
    onRedo(message: string, tool: string, write: AgentWrite, removed: Record<string, unknown>) {
      redone.push([message, tool, write, removed]);
      return new Promise<void>((resolve) => { finish = resolve; });
    },
  };
  const draw = (made: AgentToolPart) => createElement(app.Log, { ...options, chat: { id: 'thread', title: 'Find papers', messages: [
    { role: 'user', id: 'q1', at: '', text: 'Find papers on attention' },
    { role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'completed', parts: [{ type: 'text', text: 'Done.' }, made] },
  ] } });
  const view = render(draw(part));
  return { view, undone, redone, finish: () => act(async () => { finish(); }), draw: (made: AgentToolPart) => view.rerender(draw(made)) };
}

test('Undo of a list the agent made keeps what it deleted, and Create again hands that back with the list', async () => {
  const made = call('c1', { tool: 'create_list', result: { list: madeList } });
  const { view, undone, redone, finish, draw } = madeByReply(made);
  await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Undo: remove the list Attention reading' })); });
  assert.deepEqual(undone, ['a1/c1/agent_4f2a']);
  // The session marks the call undone with what Undo deleted.
  const removed = { name: 'Attention reading', papers: ['1706.03762', '1512.03385', '1409.0473'] };
  draw({ ...made, undone: true, removed });
  const card = view.getByRole('group', { name: 'Attention reading' });
  assert.ok(within(card).getByText('Removed'));
  assert.ok(!within(card).queryByRole('button', { name: 'Attention reading' }), 'a list that is gone does not open');
  const again = within(card).getByRole('button', { name: 'Create the list Attention reading again' });
  fireEvent.click(again);
  assert.equal(redone.length, 1);
  const [message, tool, write, kept] = redone[0];
  assert.deepEqual([message, tool], ['a1', 'c1']);
  assert.deepEqual([write.kind, write.id, write.name, write.created], ['list', 'agent_4f2a', 'Attention reading', true]);
  assert.deepEqual(kept, removed, 'what Undo kept goes back as it was');
  assert.equal(again.getAttribute('aria-busy'), 'true');
  assert.equal(again.getAttribute('aria-disabled'), 'true');
  fireEvent.click(again);
  assert.equal(redone.length, 1, 'pressed again while it is made, nothing is asked twice');
  await finish();
  assert.equal(again.hasAttribute('aria-busy'), false);
  // Made again, it opens and can be undone again.
  draw(made);
  assert.ok(within(card).getByRole('button', { name: 'Attention reading' }));
  assert.ok(within(card).getByRole('button', { name: 'Undo: remove the list Attention reading' }));
});

test('an Undo that kept nothing offers nothing to make again, and a list the agent only added to has no Undo', () => {
  const { view, draw } = madeByReply(call('c1', { tool: 'create_list', result: { list: madeList }, undone: true }));
  const card = view.getByRole('group', { name: 'Attention reading' });
  assert.ok(within(card).getByText('Removed'));
  assert.ok(!within(card).queryByRole('button'));
  draw(call('a1', { tool: 'add_papers_to_list', result: { list: madeList } }));
  assert.ok(!within(view.getByRole('group', { name: 'Attention reading' })).queryByRole('button', { name: /Undo/ }));
});

test('a feed the agent made is undone and created again the same way', async () => {
  const made = call('f1', { tool: 'create_feed', result: { feed: { id: 'f_91', name: 'Protein structure', url: 'https://papertok.app/feeds/f_91' } } });
  const { view, undone, redone, finish, draw } = madeByReply(made);
  await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Undo: remove the feed Protein structure' })); });
  assert.deepEqual(undone, ['a1/f1/f_91']);
  const removed = { id: 'f_91', name: 'Protein structure', order: 'newest', ingredients: [{ kind: 'keyword', query: 'protein structure' }] };
  draw({ ...made, undone: true, removed });
  fireEvent.click(view.getByRole('button', { name: 'Create the feed Protein structure again' }));
  assert.deepEqual(redone.map(([message, tool, write, kept]) => [message, tool, write.kind, write.id, kept]), [['a1', 'f1', 'feed', 'f_91', removed]]);
  await finish();
});

/** A session with the paper open, as the panel's provider gives it, recording what the highlights ask of it. */
function highlightSession({ undo = ['h1a2b3c4d1f'], refused = null as string | null } = {}) {
  const asked: string[] = [];
  const session = {
    undoAnnotations(ids: string[]) { asked.push(`undo ${ids.join(',')}`); return Promise.resolve({ removed: undo }); },
    markHighlightsUndone(ids: string[]) { asked.push(`mark ${ids.join(',')}`); },
    redoAnnotations(ids: string[]) { asked.push(`redo ${ids.join(',')}`); return Promise.resolve(refused); },
    revealAnnotation: () => null,
  };
  return { session, asked };
}

const mark = (fields: Partial<AgentToolPart> = {}) => call('mark', {
  server: 'papertok_reader', tool: 'highlight_passage', input: { quote: 'Accuracy rose.' },
  result: { status: 'highlighted', id: 'h1a2b3c4d1f', text: 'Accuracy rose.' }, ...fields,
});

function highlighted(session: ReturnType<typeof highlightSession>['session'], part: AgentToolPart) {
  const draw = (made: AgentToolPart) => createElement(app.AgentSessionContext.Provider, { value: session }, replyView([made], 'completed'));
  const view = render(draw(part));
  return { view, draw: (made: AgentToolPart) => view.rerender(draw(made)) };
}

test('a highlight undone from the chat can be made again from it, and says so', async () => {
  const { session, asked } = highlightSession();
  const { view, draw } = highlighted(session, mark());
  const item = view.getByRole('group', { name: 'Highlights' });
  const status = within(item).getByRole('status');
  fireEvent.click(within(item).getByRole('button', { name: 'Undo the highlight: Accuracy rose.' }));
  await waitFor(() => assert.equal(status.textContent, 'Highlight undone.'));
  assert.deepEqual(asked, ['undo h1a2b3c4d1f', 'mark h1a2b3c4d1f']);
  // The session marks the call undone.
  draw(mark({ undone: true }));
  await waitFor(() => assert.ok(within(item).getByText('Highlights removed')));
  const again = within(item).getByRole('button', { name: 'Highlight again' });
  fireEvent.click(again);
  await waitFor(() => assert.equal(status.textContent, 'Highlighted again.'));
  assert.deepEqual(asked.at(-1), 'redo h1a2b3c4d1f');
});

test('highlights that could not all be made again leave the chat offering them, without saying they are back', async () => {
  const { session, asked } = highlightSession({ refused: 'Some highlights could not be made again.' });
  const { view } = highlighted(session, mark({ undone: true }));
  const item = view.getByRole('group', { name: 'Highlights' });
  fireEvent.click(within(item).getByRole('button', { name: 'Highlight again' }));
  await waitFor(() => assert.deepEqual(asked, ['redo h1a2b3c4d1f']));
  await waitFor(() => assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Some highlights could not be made again.'), 'the reader is told why'));
  assert.equal(within(item).getByRole('status').textContent, '', 'nothing claims the highlights are back');
  // Its word changes back from Highlighting… once the request has ended.
  const again = await waitFor(() => within(item).getByRole('button', { name: 'Highlight again' }));
  assert.notEqual(again.getAttribute('aria-disabled'), 'true', 'they can be asked for again');
});
