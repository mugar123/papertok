import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { toast } from 'sonner';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadReadingDock } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { restorePropertiesAfterTest } from '../../../tests/dom/restore-properties.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';

class Clip {
  static instances: Clip[] = [];
  constructor() { Clip.instances.push(this); }
  src = '';
  preload = '';
  duration = 10;
  currentTime = 0;
  pauses = 0;
  onloadedmetadata: (() => void) | null = null;
  removeAttribute(name: string) { if (name === 'src') this.src = ''; }
  load() {}
  play() { return Promise.resolve(); }
  pause() { this.pauses += 1; }
}

/** The viewer around the text: its top bar, where the podcast's round button goes, and the scrolling text. */
function viewerFrame() {
  const viewer = document.createElement('div');
  viewer.className = 'pdf-viewer';
  const topbar = document.createElement('div');
  topbar.className = 'pdf-topbar';
  const scroll = document.createElement('div');
  viewer.append(topbar, scroll);
  document.body.append(viewer);
  return { scroll, topbar, remove: () => viewer.remove() };
}

test('My version discovers local voices, restores retry focus and cancels changed revisions without provider calls', async t => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const frame = viewerFrame();
  const paper = paperLegacyAdapter({ id: 'private-paper', title: 'My paper' });
  const voices: SpeechSynthesisVoice[] = [];
  class Utterance {
    text: string;
    lang = '';
    voice: SpeechSynthesisVoice | null = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) { this.text = text; }
  }
  const spoken: Utterance[] = [];
  restorePropertiesAfterTest(t, window, ['speechSynthesis']);
  restorePropertiesAfterTest(t, globalThis, ['SpeechSynthesisUtterance']);
  let cancelled = 0;
  const synthesis = new window.EventTarget();
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: Object.assign(synthesis, {
    getVoices: () => voices, speak: (item: Utterance) => spoken.push(item), cancel: () => { cancelled++; },
  }) });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', { configurable: true, value: Utterance });
  const audioRequests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/tts/')) audioRequests.push(url);
    return Response.json({ connected: false });
  });
  firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
  const tree = (revision: string, text: string, listening = true) => createElement(AuthContext.Provider, { value: { user: { uid: 'listener' }, readingPreferences: { readAloudFromPosition: false } } },
    createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
      createElement(ReadingDock, {
        title: paper.title, paper, scroll: frame.scroll, topbar: frame.topbar, contents: null, notes: null, originalUrl: '',
        spoken: { queue: [{ passage: 'b0', utterances: [text] }], chapters: [] },
        document: { key: `listener:private-paper:${revision}`, lang: 'es', localOnly: true },
        canListen: true, listening,
      })));
  const view = render(tree('one', 'El primer párrafo.'));
  try {
    assert.equal(screen.getByRole('status').textContent, 'Preparing your paper');
    assert.equal(screen.queryByRole('button', { name: 'Play' }), null);
    assert.equal(screen.queryByRole('button', { name: 'Try again' }), null);
    assert.equal(screen.queryByRole('button', { name: 'Download the audio' }), null);
    voices.push({ lang: 'es-ES', localService: true, default: true, name: 'Spanish', voiceURI: 'local:spanish' });
    act(() => { synthesis.dispatchEvent(new window.Event('voiceschanged')); });
    assert.equal(screen.getByRole('status').textContent, 'Paused');
    assert.equal(spoken.length, 0);
    const play = screen.getByRole('button', { name: 'Play' });
    play.focus();
    fireEvent.click(play);
    assert.equal(spoken[0]?.text, 'El primer párrafo.');
    assert.equal(document.activeElement, screen.getByRole('button', { name: 'Pause' }));
    const old = spoken[0];
    const cancelledBefore = cancelled;
    view.rerender(tree('two', 'El párrafo revisado.'));
    assert.ok(cancelled > cancelledBefore);
    assert.ok(screen.getByRole('button', { name: 'Play' }));
    act(() => { old.onstart?.(); old.onend?.(); old.onerror?.(); });
    assert.equal(spoken.length, 1);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    assert.equal(spoken[1]?.text, 'El párrafo revisado.');
    assert.equal(spoken[1]?.lang, 'es');
    view.rerender(tree('two', 'El párrafo revisado.', false));
    assert.equal(screen.queryByRole('button', { name: 'Pause' }), null);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    voices.length = 0;
    view.rerender(tree('three', 'La voz llegará después del reintento.'));
    act(() => { t.mock.timers.tick(10000); });
    assert.match(screen.getByRole('status').textContent ?? '', /No installed voice/);
    const retry = screen.getByRole('button', { name: 'Try again' });
    retry.focus();
    fireEvent.click(retry);
    assert.equal(screen.getByRole('status').textContent, 'Preparing your paper');
    assert.equal(screen.queryByRole('button', { name: 'Play' }), null);
    voices.push({ lang: 'es-ES', localService: true, default: true, name: 'Spanish', voiceURI: 'local:spanish' });
    act(() => { synthesis.dispatchEvent(new window.Event('voiceschanged')); });
    const readyPlay = screen.getByRole('button', { name: 'Play' });
    assert.ok(document.activeElement === readyPlay, 'keyboard retry returns focus when Play becomes available');
    assert.equal(spoken.length, 2, 'delayed discovery still waits for Play');
    fireEvent.click(readyPlay);
    assert.equal(spoken[2]?.text, 'La voz llegará después del reintento.');

    voices.length = 0;
    view.rerender(tree('four', 'La voz ya está instalada al reintentar.'));
    act(() => { t.mock.timers.tick(10000); });
    voices.push({ lang: 'es-ES', localService: true, default: true, name: 'Spanish', voiceURI: 'local:spanish' });
    const installedRetry = screen.getByRole('button', { name: 'Try again' });
    installedRetry.focus();
    fireEvent.click(installedRetry);
    assert.equal(spoken[3]?.text, 'La voz ya está instalada al reintentar.');
    assert.ok(document.activeElement === screen.getByRole('button', { name: 'Pause' }), 'an immediately available voice preserves retry focus');
    assert.deepEqual(audioRequests, []);
  } finally {
    view.unmount();
    t.mock.timers.reset();
    frame.remove();
    await close();
  }
});

test('keyboard Retry restores failed discovery focus and respects later focus changes', async t => {
  const { ReadingDock, AuthContext, AnalyticsContext, close } = await loadReadingDock();
  const frame = viewerFrame();
  const voices: SpeechSynthesisVoice[] = [];
  restorePropertiesAfterTest(t, window, ['speechSynthesis']);
  const synthesis = new window.EventTarget();
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: Object.assign(synthesis, {
    getVoices: () => voices, cancel() {},
  }) });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    requests.push(input instanceof Request ? input.url : String(input));
    return Response.json({});
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tree = (revision: string) => createElement(AuthContext.Provider, { value: { user: null, readingPreferences: { readAloudFromPosition: false } } },
    createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
      createElement(ReadingDock, {
        title: 'My paper', scroll: frame.scroll, topbar: frame.topbar, contents: null, notes: null, originalUrl: '',
        spoken: { queue: [{ passage: 'b0', utterances: ['A local passage.'] }], chapters: [] },
        document: { key: revision, lang: 'en', localOnly: true }, canListen: true, listening: true,
      })));
  const view = render(tree('initial'));
  try {
    for (const scenario of [
      { result: 'failed', focus: 'retry' },
      { result: 'ready', focus: 'elsewhere' },
      { result: 'failed', focus: 'elsewhere' },
      { result: 'ready', focus: 'removed' },
      { result: 'failed', focus: 'removed' },
    ]) {
      await t.test(`${scenario.result} discovery with focus ${scenario.focus}`, () => {
        voices.length = 0;
        view.rerender(tree(`${scenario.result}:${scenario.focus}`));
        act(() => { t.mock.timers.tick(10000); });
        const retry = screen.getByRole('button', { name: 'Try again' });
        retry.focus();
        fireEvent.click(retry, { detail: 0 });
        assert.equal(screen.getByRole('status').textContent, 'Preparing your paper');
        assert.equal(screen.queryByRole('button', { name: 'Try again' }), null);
        const elsewhere = document.createElement('button');
        elsewhere.textContent = 'Other reader control';
        frame.topbar.append(elsewhere);
        try {
          if (scenario.focus !== 'retry') elsewhere.focus();
          if (scenario.focus === 'removed') elsewhere.remove();
          if (scenario.result === 'ready') {
            voices.push({ lang: 'en-US', localService: true, default: true, name: 'English', voiceURI: 'local:english' });
            act(() => { synthesis.dispatchEvent(new window.Event('voiceschanged')); });
            assert.ok(screen.getByRole('button', { name: 'Play' }));
          } else {
            act(() => { t.mock.timers.tick(10000); });
            assert.match(screen.getByRole('status').textContent ?? '', /No installed voice/);
          }
          const expected = scenario.focus === 'retry' ? screen.getByRole('button', { name: 'Try again' })
            : scenario.focus === 'elsewhere' ? elsewhere : document.body;
          assert.ok(document.activeElement === expected, 'retry completion respects the latest focus choice');
        } finally {
          elsewhere.remove();
        }
      });
    }
    assert.deepEqual(requests, []);
  } finally {
    view.unmount();
    t.mock.timers.reset();
    frame.remove();
    await close();
  }
});

test('Option-Command-Z follows the open Reader paper and never queues a send while checking', async t => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const frame = viewerFrame();
  const worker = stubWorker();
  const status = worker.hold('/zotero/status');
  const send = worker.hold('/zotero/send');
  const sent: string[] = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (new URL(String(input)).pathname === '/zotero/send') sent.push(JSON.parse(String(init?.body)).paper.id);
    return fetch(input, init);
  };
  mockDesktop(() => null);
  t.after(async () => {
    cleanup();
    frame.remove();
    worker.stop();
    toast.dismiss();
    window.localStorage.clear();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  firebase.auth.currentUser = { uid: 'zotero-reader', getIdToken: async () => 'test-token' };
  const tree = (id: string) => {
    const paper = paperLegacyAdapter({ id, title: 'Paper ' + id });
    const dock = {
      title: paper.title, paper, scroll: frame.scroll, topbar: frame.topbar, contents: null,
      spoken: null, canListen: false, originalUrl: '', notes: null,
      menu: { paper, doc: null, fromCard: { snapshot: () => null, subscribe: () => () => {} }, onLeave: () => {} },
    };
    return createElement(AuthContext.Provider, { value: { user: { uid: 'zotero-reader' }, readingPreferences: {} } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: async () => {} } }, createElement(ReadingDock, dock)));
  };
  const shortcut = { key: 'Ω', code: 'KeyZ', altKey: true, metaKey: true };
  const view = render(tree('first'));
  await status.requested();
  assert.equal(fireEvent.keyDown(document.body, shortcut), false);
  assert.ok(await screen.findByRole('tab', { name: 'Cite', selected: true }));
  view.rerender(tree('second'));
  await act(async () => status.answer({ connected: true, username: null, sentAt: null }));
  const ready = await screen.findByRole('button', { name: 'Send to Zotero' });
  assert.equal(screen.queryByRole('dialog'), null);
  assert.deepEqual(sent, []);
  assert.equal(ready.getAttribute('aria-busy'), null);
  assert.equal(fireEvent.keyDown(document.body, shortcut), false);
  await send.requested();
  assert.deepEqual(sent, ['second']);
  assert.equal(ready.getAttribute('aria-busy'), 'true');
  await act(async () => send.answer({ sentAt: '2026-11-25T10:00:00Z', highlights: 1 }));
  assert.ok(screen.getByRole('button', { name: /Send to Zotero again/ }));
});

test('the Mac reader connects in web settings and sends the open paper only on the next Send', async () => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const originalFetch = globalThis.fetch;
  const frame = viewerFrame();
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Open paper' });
  const sent: unknown[] = [];
  const launches: unknown[] = [];
  let connected = false;
  let checks = 0;
  let delayed: Promise<void> | null = null;
  let finishSend: () => void = () => {};
  const sending = new Promise<void>(resolve => { finishSend = resolve; });
  try {
    mockDesktop((cmd, args) => { launches.push([cmd, args]); });
    firebase.auth.currentUser = { uid: 'reader', getIdToken: async () => 'fixture-token' };
    globalThis.fetch = async (input, init) => {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === '/zotero/status' && searchParams.get('paperId') === paper.id) {
        checks += 1;
        const answer = { connected, username: null, sentAt: null };
        if (delayed) await delayed;
        return Response.json(answer);
      }
      if (pathname === '/zotero/send') {
        sent.push([new Headers(init?.headers).get('authorization'), JSON.parse(String(init?.body)).paper.id]);
        await sending;
        return Response.json({ sentAt: '2026-11-25T10:00:00Z', highlights: 7 });
      }
      throw new Error(`Unexpected route ${pathname}`);
    };
    const tree = (uid: string) => createElement(AuthContext.Provider, { value: { user: { uid }, readingPreferences: {} } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
        createElement(ReadingDock, {
          title: paper.title, paper, scroll: frame.scroll, topbar: frame.topbar, contents: null,
          spoken: null, canListen: false, originalUrl: '', notes: null,
        })));
    const { getByRole, findByRole, rerender } = render(tree('reader'));
    const connect = await findByRole('button', { name: 'Connect Zotero' });
    const initialChecks = checks;
    let finishCheck: () => void = () => {};
    delayed = new Promise<void>(resolve => { finishCheck = resolve; });
    fireEvent.click(connect);
    assert.deepEqual(launches, [['open_browser_link', { href: 'https://papertok.app/settings/profile' }]]);
    assert.ok(getByRole('button', { name: 'Check Zotero connection' }));
    fireEvent.focus(window);
    await waitFor(() => assert.equal(checks, initialChecks + 1));
    connected = true;
    fireEvent.focus(window);
    fireEvent.focus(window);
    delayed = null;
    await act(async () => finishCheck());
    const send = await findByRole('button', { name: 'Send to Zotero' });
    assert.equal(checks, initialChecks + 2);
    assert.deepEqual(sent, []);
    fireEvent.click(send);
    await waitFor(() => assert.deepEqual(sent, [['Bearer fixture-token', paper.id]]));

    firebase.auth.currentUser = { uid: 'next-reader', getIdToken: async () => 'next-token' };
    connected = false;
    rerender(tree('next-reader'));
    const otherConnect = await findByRole('button', { name: 'Connect Zotero' });
    assert.ok(!otherConnect.hasAttribute('disabled'));
    await act(async () => finishSend());
    assert.ok(getByRole('button', { name: 'Connect Zotero' }));
    assert.ok(!toast.getToasts().some(item => 'title' in item && item.title === 'Sent to Zotero with 7 highlights.'));
  } finally {
    cleanup();
    frame.remove();
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  }
});

test('shared reading tools: the Listen tab opens the podcast and prepares the voice, leaving it stops the voice, and it goes with the explanation', async t => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const worker = stubWorker();
  const audioRoute = worker.hold('/tts/paragraph');
  const zoteroStatus = worker.hold('/zotero/status');
  const zoteroSend = worker.hold('/zotero/send');
  restorePropertiesAfterTest(t, globalThis, ['Audio']);
  restorePropertiesAfterTest(t, HTMLElement.prototype, ['animate']);
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: () => ({ cancel() {} }) });
  let notesOpened = false;
  const frame = viewerFrame();
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const spoken = { queue: [{ passage: 'intro:0', utterances: ['An explanation.'] }], chapters: [] };
    const tree = (playable: boolean, listening = false) => createElement(AuthContext.Provider, { value: { user: { uid: 'listener' }, readingPreferences: { readAloudFromPosition: false } } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
        createElement(ReadingDock, {
          title: 'Paper — AI summary', paper: paperLegacyAdapter({ id: '2611.00001', title: 'Paper' }), scroll: frame.scroll, topbar: frame.topbar, contents: null, spoken: playable ? spoken : null,
          canListen: playable, listening, originalUrl: 'https://doi.org/10.1234/paper',
          notes: { id: 'reader-notes', open: false, count: 2, onOpenChange: open => { notesOpened = open; } },
          children: createElement('button', {}, 'Explanation level'),
        })));
    const view = render(tree(true));
    await zoteroStatus.requested();
    await act(async () => zoteroStatus.answer({ connected: true, username: 'fixture', sentAt: null }));
    fireEvent.click(view.getByRole('button', { name: 'Send to Zotero' }));
    await zoteroSend.requested();
    fireEvent.click(view.getByRole('button', { name: 'Notes 2' }));
    assert.equal(notesOpened, true);
    const originalLink = view.getByRole('link', { name: 'Open in a new tab' });
    assert.equal(originalLink.getAttribute('href'), 'https://doi.org/10.1234/paper');
    assert.equal(originalLink.getAttribute('title'), 'Open in a new tab');
    assert.equal(view.queryByRole('button', { name: 'Voice, read aloud' }), null, 'the dock has no Voice of its own');
    act(() => view.rerender(tree(true, true)));
    assert.ok(screen.getByRole('region', { name: 'Paper' }), 'the podcast tab opens');
    assert.ok(screen.getByRole('button', { name: 'Download the audio' }), 'its download is in the bar');
    await audioRoute.requested();
    audioRoute.answer({});
    await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Play' })));
    assert.equal(Clip.instances.some(clip => clip.preload !== 'metadata'), false);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Pause' })));
    await waitFor(() => assert.ok(Clip.instances.some(clip => clip.preload !== 'metadata')));
    const player = Clip.instances.find(clip => clip.preload !== 'metadata');
    assert.ok(player);
    const before = player.pauses;
    act(() => view.rerender(tree(true)));
    assert.ok(player.pauses > before, 'leaving the podcast stops the voice');
    assert.equal(screen.queryByRole('region', { name: 'Paper' }), null);
    assert.equal(screen.queryByRole('button', { name: 'Pause' }), null, 'no player is left behind');
    assert.ok(view.getByRole('button', { name: 'Explanation level' }), 'the dock is back');
    assert.equal(view.getByRole('button', { name: 'Send to Zotero' }).getAttribute('aria-busy'), 'true', 'a send in flight survived the podcast');
    await act(async () => zoteroSend.answer({ sentAt: '2026-11-23T12:00:00Z', highlights: 0 }));
    act(() => view.rerender(tree(true, true)));
    await act(async () => view.rerender(tree(false, true)));
    assert.equal(screen.queryByRole('button', { name: 'Download the audio' }), null);
    assert.equal(screen.queryByRole('region', { name: 'Paper' }), null);
    assert.ok(view.getByRole('button', { name: 'Explanation level' }));
  } finally {
    cleanup();
    frame.remove();
    worker.stop();
    await close();
    Clip.instances = [];
  }
});

test('the podcast tab says it is preparing the paper, then lists the chapters to jump to and the sentence being read', async t => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const worker = stubWorker();
  const audioRoute = worker.hold('/tts/paragraph');
  worker.hold('/zotero/status');
  restorePropertiesAfterTest(t, globalThis, ['Audio']);
  restorePropertiesAfterTest(t, HTMLElement.prototype, ['animate']);
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: () => ({ cancel() {} }) });
  const frame = viewerFrame();
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const spoken = {
      queue: [
        { passage: 'b0', utterances: ['1. Method.', 'We fit the model.'], heading: '1. Method.' },
        { passage: 'b1', utterances: ['1.1. Data.', 'The data is public.'], heading: '1.1. Data.' },
        { passage: 'b2', utterances: ['2. Results.', 'It fits.'], heading: '2. Results.' },
        { passage: 'b3', utterances: ['Appendix A. Tables.', 'Controls.'], heading: 'Appendix A. Tables.' },
      ],
      chapters: [
        { number: '1', title: 'Method', first: 0 },
        { number: '1.1', title: 'Data', first: 1 },
        { number: '2', title: 'Results', first: 2 },
        { number: 'Appendix A', title: 'Tables', first: 3 },
      ],
    };
    const view = render(createElement(AuthContext.Provider, { value: { user: { uid: 'listener' }, readingPreferences: { readAloudFromPosition: false } } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
        createElement(ReadingDock, {
          title: 'Paper', scroll: frame.scroll, topbar: frame.topbar, contents: null, spoken, canListen: true, listening: true, originalUrl: '', notes: null,
        }))));
    const tab = view.getByRole('region', { name: 'Paper' });
    const chapterList = () => within(view.getByRole('navigation', { name: 'All chapters' }));
    assert.match(tab.textContent ?? '', /Preparing your paper/, 'the tab says it is preparing the paper');
    assert.equal(within(tab).queryByRole('button', { name: 'Play' }), null, 'no player before there is something to play');
    const status = within(tab).getByRole('status');
    await waitFor(() => assert.equal(status.textContent, 'Preparing your paper', 'the player tells a screen reader it is preparing'));
    assert.equal(chapterList().getByRole('button', { name: /^\d+:\d{2} 2 Results$/ }).hasAttribute('disabled'), true, 'no jumps before the audio is there');
    await audioRoute.requested();
    audioRoute.answer({});
    await act(async () => {
      for (const clip of Clip.instances.filter(clip => clip.preload === 'metadata')) clip.onloadedmetadata?.();
    });
    await waitFor(() => assert.equal(chapterList().getByRole('button', { name: /^\d+:\d{2} 2 Results$/ }).hasAttribute('disabled'), false));
    assert.equal(status.textContent, 'Paused');
    fireEvent.click(within(tab).getByRole('button', { name: 'Play' }));
    await waitFor(() => assert.match(tab.textContent ?? '', /1\. Method\./));
    await waitFor(() => assert.equal(status.textContent, 'Reading 1 Method', 'and then the section the voice is reading'));
    assert.equal(tab.querySelectorAll('.rd-listen-part').length, 3, 'the line has a block per section, the subsection inside its section');
    const appendix = chapterList().getByRole('button', { name: /^\d+:\d{2} A Tables$/, description: 'Appendix A' });
    assert.match(appendix.textContent ?? '', /^\d+:\d{2} A Tables$/, 'the chapter name includes the exact visible timestamp and label');
    assert.ok(chapterList().getByRole('button', { name: /^\d+:\d{2} 1\.1 Data$/ }), 'the chapter list still names the subsection');
    assert.equal(chapterList().getByRole('button', { name: /^\d+:\d{2} 1 Method$/ }).getAttribute('aria-current'), 'true');
    fireEvent.click(chapterList().getByRole('button', { name: /^\d+:\d{2} 2 Results$/ }));
    await waitFor(() => assert.equal(chapterList().getByRole('button', { name: /^\d+:\d{2} 2 Results$/ }).getAttribute('aria-current'), 'true'));
  } finally {
    cleanup();
    frame.remove();
    worker.stop();
    await close();
    Clip.instances = [];
  }
});

test('past the day\'s papers, a paper not started today prepares nothing until the browser\'s voice is chosen', async () => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const worker = stubWorker();
  const audioRoute = worker.hold('/tts/paragraph');
  const usageRoute = worker.hold('/tts/papers');
  worker.hold('/zotero/status');
  const frame = viewerFrame();
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const spoken = {
      queue: [{ passage: 'b0', utterances: ['1. Method.', 'We fit the model.'], heading: '1. Method.' }],
      chapters: [{ number: '1', title: 'Method', first: 0 }],
    };
    const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Paper', abstract: 'An abstract.' });
    const view = render(createElement(AuthContext.Provider, { value: { user: { uid: 'listener' }, readingPreferences: { readAloudFromPosition: false } } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
        createElement(ReadingDock, {
          title: 'Paper', paper, scroll: frame.scroll, topbar: frame.topbar, contents: null, spoken, canListen: true, listening: true, originalUrl: '', notes: null,
        }))));
    const tab = view.getByRole('region', { name: 'Paper' });
    assert.match(tab.textContent ?? '', /Preparing your paper/, 'the tab waits while the day\'s papers are asked for');
    await usageRoute.requested();
    usageRoute.answer({ papersLeft: 0, dailyPapers: 2, paperOpen: false });
    await waitFor(() => assert.match(tab.textContent ?? '', /You’ve used today’s 2 papers with PaperTok’s voice\. More tomorrow\./));
    await waitFor(() => assert.equal(within(tab).getByRole('status').textContent, 'You’ve used today’s 2 papers with PaperTok’s voice. More tomorrow.'));
    assert.equal(within(tab).queryByRole('button', { name: 'Play' }), null);
    assert.doesNotMatch(tab.textContent ?? '', /Preparing your paper/, 'nothing is said to be preparing');
    await assert.rejects(audioRoute.requested(300), 'no audio is asked for');
    fireEvent.click(within(tab).getByRole('button', { name: 'Listen with this browser’s voice' }));
    await audioRoute.requested();
    assert.doesNotMatch(tab.textContent ?? '', /used today’s/);
  } finally {
    cleanup();
    frame.remove();
    worker.stop();
    await close();
  }
});

test('reopening Listen rechecks a blocked paper after its allowance resets', async t => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const worker = stubWorker();
  const audioRoute = worker.hold('/tts/paragraph');
  const usageRoute = worker.hold('/tts/papers');
  worker.hold('/zotero/status');
  restorePropertiesAfterTest(t, globalThis, ['Audio']);
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  const frame = viewerFrame();
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const spoken = {
      queue: [{ passage: 'b0', utterances: ['1. Method.', 'We fit the model.'], heading: '1. Method.' }],
      chapters: [{ number: '1', title: 'Method', first: 0 }],
    };
    const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Paper', abstract: 'An abstract.' });
    const tree = (listening: boolean) => createElement(AuthContext.Provider, { value: { user: { uid: 'listener' }, readingPreferences: { readAloudFromPosition: false } } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
        createElement(ReadingDock, {
          title: 'Paper', paper, scroll: frame.scroll, topbar: frame.topbar, contents: null, spoken, canListen: true, listening, originalUrl: '', notes: null,
        })));
    const view = render(tree(true));
    const tab = view.getByRole('region', { name: 'Paper' });
    assert.match(tab.textContent ?? '', /Preparing your paper/, 'the tab waits while the day\'s papers are asked for');
    await usageRoute.requested();
    usageRoute.answer({ papersLeft: 0, dailyPapers: 2, paperOpen: false });
    await waitFor(() => assert.match(tab.textContent ?? '', /You’ve used today’s 2 papers with PaperTok’s voice\. More tomorrow\./));
    await waitFor(() => assert.equal(within(tab).getByRole('status').textContent, 'You’ve used today’s 2 papers with PaperTok’s voice. More tomorrow.'));
    assert.equal(within(tab).queryByRole('button', { name: 'Play' }), null);
    assert.doesNotMatch(tab.textContent ?? '', /Preparing your paper/, 'nothing is said to be preparing');
    await assert.rejects(audioRoute.requested(300), 'no audio is asked for');
    act(() => view.rerender(tree(false)));
    usageRoute.answer({ papersLeft: 2, dailyPapers: 2, paperOpen: false });
    act(() => view.rerender(tree(true)));
    await audioRoute.requested(1000);
    audioRoute.answer({});
    await waitFor(() => assert.ok(view.getByRole('button', { name: 'Play' })));
    assert.doesNotMatch(view.getByRole('region', { name: 'Paper' }).textContent ?? '', /used today’s/);
  } finally {
    cleanup();
    frame.remove();
    worker.stop();
    await close();
    Clip.instances = [];
  }
});

test('the Zotero button says nothing about the connection until it is known, and the next paper opens on the account’s answer', async () => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const worker = stubWorker();
  const status = worker.hold('/zotero/status');
  const send = worker.hold('/zotero/send');
  const frame = viewerFrame();
  try {
    firebase.auth.currentUser = { uid: 'unconnected-reader', getIdToken: async () => 'test-token' };
    const tree = (id: string) => createElement(AuthContext.Provider, { value: { user: { uid: 'unconnected-reader' }, readingPreferences: {} } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
        createElement(ReadingDock, {
          title: 'Paper', paper: paperLegacyAdapter({ id, title: 'Paper' }), scroll: frame.scroll, topbar: frame.topbar,
          contents: null, spoken: null, canListen: false, originalUrl: '', notes: null,
        })));
    const view = render(tree('2611.00010'));
    // The first render, before the Worker answers: named for what it is, and
    // doing nothing, since neither sending nor connecting would be what it says.
    const unknown = view.getByRole('button', { name: 'Zotero' });
    assert.equal(Boolean(view.queryByRole('button', { name: 'Send to Zotero' })), false, 'an unknown connection is not a connected one');
    assert.equal(unknown.getAttribute('aria-disabled'), 'true');
    fireEvent.click(unknown);
    await assert.rejects(send.requested(300), 'a press while the connection is unknown sends nothing');
    await status.requested();
    await act(async () => status.answer({ connected: false, username: null, sentAt: null }));
    const connect = view.getByRole('button', { name: 'Connect Zotero' });
    assert.notEqual(connect.getAttribute('aria-disabled'), 'true', 'a known state acts');

    status.wait();
    act(() => view.rerender(tree('2611.00011')));
    const seeded = view.getByRole('button', { name: 'Connect Zotero' });
    assert.notEqual(seeded.getAttribute('aria-disabled'), 'true', 'another paper starts from the account’s answer, ready to act');
  } finally {
    cleanup();
    frame.remove();
    worker.stop();
    await close();
  }
});

test('on desktop, the reading dock labels the original link for the user’s browser', async t => {
  mockDesktop(() => null);
  const frame = viewerFrame();
  const { ReadingDock, AuthContext, AnalyticsContext, close } = await loadReadingDock();
  t.after(async () => {
    cleanup();
    frame.remove();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  render(createElement(AuthContext.Provider, { value: { user: null, readingPreferences: { readAloudFromPosition: false } } },
    createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
      createElement(ReadingDock, {
        title: 'Paper', scroll: frame.scroll, topbar: frame.topbar, contents: null, spoken: null,
        canListen: false, originalUrl: 'https://doi.org/10.1234/paper', notes: null,
      }))));
  const link = screen.getByRole('link', { name: 'Open in your browser' });
  assert.equal(link.getAttribute('href'), 'https://doi.org/10.1234/paper');
  assert.equal(link.getAttribute('title'), 'Open in your browser');
  assert.equal(screen.queryByRole('link', { name: 'Open in a new tab' }), null);
});

test('on desktop, a blocked paper offers this device’s voice instead of this browser’s voice', async t => {
  mockDesktop(() => null);
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const worker = stubWorker();
  const audioRoute = worker.hold('/tts/paragraph');
  const usageRoute = worker.hold('/tts/papers');
  worker.hold('/zotero/status');
  const frame = viewerFrame();
  t.after(async () => {
    cleanup();
    frame.remove();
    worker.stop();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
  const spoken = {
    queue: [{ passage: 'b0', utterances: ['1. Method.', 'We fit the model.'], heading: '1. Method.' }],
    chapters: [{ number: '1', title: 'Method', first: 0 }],
  };
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Paper', abstract: 'An abstract.' });
  const view = render(createElement(AuthContext.Provider, { value: { user: { uid: 'listener' }, readingPreferences: { readAloudFromPosition: false } } },
    createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
      createElement(ReadingDock, {
        title: 'Paper', paper, scroll: frame.scroll, topbar: frame.topbar, contents: null, spoken, canListen: true, listening: true, originalUrl: '', notes: null,
      }))));
  const tab = view.getByRole('region', { name: 'Paper' });
  await usageRoute.requested();
  usageRoute.answer({ papersLeft: 0, dailyPapers: 2, paperOpen: false });
  const button = await within(tab).findByRole('button', { name: 'Listen with this device’s voice' });
  assert.equal(within(tab).queryByRole('button', { name: 'Listen with this browser’s voice' }), null);
  fireEvent.click(button);
  await audioRoute.requested();
});

test('read-aloud fallback and error toasts say this browser on web and this device on desktop', async t => {
  const { ReadingDock, AuthContext, AnalyticsContext, firebase, close } = await loadReadingDock();
  const frame = viewerFrame();
  class Utterance {
    text: string;
    lang = '';
    voice: SpeechSynthesisVoice | null = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) { this.text = text; }
  }
  const spokenUtterances: Utterance[] = [];
  restorePropertiesAfterTest(t, window, ['speechSynthesis']);
  restorePropertiesAfterTest(t, globalThis, ['Audio', 'SpeechSynthesisUtterance']);
  const synthesis = new window.EventTarget();
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: Object.assign(synthesis, {
    getVoices: () => [{ lang: 'en-US', localService: true, default: true, name: 'English', voiceURI: 'local:en' }],
    speak: (item: Utterance) => { spokenUtterances.push(item); },
    cancel: () => {},
  }) });
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', { configurable: true, value: Utterance });
  let audioError: { status: number; body: Record<string, unknown> } = { status: 503, body: { code: 'AI_UNAVAILABLE' } };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const pathname = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (pathname === '/tts/paragraph') return Response.json(audioError.body, { status: audioError.status });
    if (pathname === '/tts/papers') return Response.json({ papersLeft: 2, dailyPapers: 2, paperOpen: true });
    return Response.json({ connected: false });
  });
  firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
  t.after(async () => {
    cleanup();
    toast.dismiss();
    frame.remove();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    Clip.instances = [];
    await close();
  });

  const titles = () => toast.getToasts().flatMap(item => 'title' in item && typeof item.title === 'string' ? [item.title] : []);

  for (const desktop of [false, true]) {
    if (desktop) mockDesktop(() => null);
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    const voice = desktop ? 'this device’s voice' : 'this browser’s voice';
    const cases: Array<{ id: string; error: { status: number; body: Record<string, unknown> }; expected: string }> = [
      {
        id: `quota-user-${desktop}`,
        error: { status: 429, body: { code: 'AI_QUOTA_EXHAUSTED', quota: { scope: 'user' } } },
        expected: `You have used today’s papers with PaperTok’s voice, so ${voice} reads the parts without it. More tomorrow.`,
      },
      {
        id: `not-stored-${desktop}`,
        error: { status: 404, body: { code: 'AI_AUDIO_NOT_STORED' } },
        expected: `Parts of this paper have no PaperTok audio yet, so ${voice} reads them.`,
      },
      {
        id: `unavailable-${desktop}`,
        error: { status: 503, body: { code: 'AI_UNAVAILABLE' } },
        expected: `PaperTok’s voice is not available right now, so ${voice} reads instead.`,
      },
    ];

    for (const scenario of cases) {
      toast.dismiss();
      spokenUtterances.length = 0;
      audioError = scenario.error;
      const paper = paperLegacyAdapter({ id: scenario.id, title: 'Paper' });
      render(createElement(AuthContext.Provider, { value: { user: { uid: 'listener' }, readingPreferences: { readAloudFromPosition: false } } },
        createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
          createElement(ReadingDock, {
            title: 'Paper', paper, scroll: frame.scroll, topbar: frame.topbar, contents: null,
            spoken: { queue: [{ passage: 'b0', utterances: [`Passage for ${scenario.id}.`] }], chapters: [] },
            document: { key: scenario.id, lang: 'en', localOnly: false },
            canListen: true, listening: true, originalUrl: '', notes: null,
          }))));
      const play = await screen.findByRole('button', { name: 'Play' });
      fireEvent.click(play);
      await waitFor(() => assert.ok(titles().includes(scenario.expected), `expected "${scenario.expected}", got ${JSON.stringify(titles())}`));
      cleanup();
    }

    toast.dismiss();
    spokenUtterances.length = 0;
    const errorPaper = paperLegacyAdapter({ id: `speech-error-${desktop}`, title: 'Paper' });
    render(createElement(AuthContext.Provider, { value: { user: { uid: 'listener' }, readingPreferences: { readAloudFromPosition: false } } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
        createElement(ReadingDock, {
          title: 'Paper', paper: errorPaper, scroll: frame.scroll, topbar: frame.topbar, contents: null,
          spoken: { queue: [{ passage: 'b0', utterances: ['Broken local voice.'] }], chapters: [] },
          document: { key: `speech-error-${desktop}`, lang: 'en', localOnly: true },
          canListen: true, listening: true, originalUrl: '', notes: null,
        }))));
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    await waitFor(() => assert.ok(spokenUtterances.length > 0));
    act(() => { spokenUtterances[0]?.onerror?.(); });
    const expectedError = desktop
      ? 'Reading aloud stopped. This device could not play the voice.'
      : 'Reading aloud stopped. This browser could not play the voice.';
    await waitFor(() => assert.ok(titles().includes(expectedError), `expected "${expectedError}", got ${JSON.stringify(titles())}`));
    cleanup();
  }
});
