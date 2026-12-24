import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, renderHook, waitFor } from '@testing-library/react';
import { loadReadAloud } from '../../../tests/dom/component-modules.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import type { SpokenPassage } from './read-aloud.ts';

class LocalUtterance {
  text: string;
  lang = '';
  voice: SpeechSynthesisVoice | null = null;
  rate = 1;
  onstart: (() => void) | null = null;
  onboundary: ((event: { name: string; charIndex: number }) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) { this.text = text; }
}

function localSpeech(t: test.TestContext, voices: SpeechSynthesisVoice[]) {
  const spoken: LocalUtterance[] = [];
  let cancelled = 0;
  let voiceReads = 0;
  const events = new window.EventTarget();
  const synthesis = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');
  const utterance = Object.getOwnPropertyDescriptor(globalThis, 'SpeechSynthesisUtterance');
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: Object.assign(events, {
    speak: (item: LocalUtterance) => spoken.push(item),
    cancel: () => { cancelled++; },
    getVoices: () => { voiceReads++; return voices; },
  }) });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', { configurable: true, value: LocalUtterance });
  t.after(() => {
    if (synthesis) Object.defineProperty(window, 'speechSynthesis', synthesis);
    else Reflect.deleteProperty(window, 'speechSynthesis');
    if (utterance) Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', utterance);
    else Reflect.deleteProperty(globalThis, 'SpeechSynthesisUtterance');
  });
  return { spoken, cancellations: () => cancelled, voiceReads: () => voiceReads, changed: () => events.dispatchEvent(new window.Event('voiceschanged')) };
}

const installedVoice = (lang: string): SpeechSynthesisVoice => ({ lang, localService: true, default: lang === 'en-US', name: lang, voiceURI: `local:${lang}` });

test('private text uses installed voices by passage language and never requests or caches audio', async t => {
  const { useReadAloud, close } = await loadReadAloud();
  const english = { ...installedVoice('en-US'), default: false };
  const spanish = installedVoice('es-ES');
  const french = { ...installedVoice('fr-FR'), default: true };
  const speech = localSpeech(t, [english, { ...spanish, localService: false }, spanish, french]);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('Private speech must stay on this device.'); });
  const cacheDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, get: () => assert.fail('Private speech must not open the audio cache.') });
  t.after(() => {
    if (cacheDescriptor) Object.defineProperty(globalThis, 'caches', cacheDescriptor);
    else Reflect.deleteProperty(globalThis, 'caches');
  });
  const queue: SpokenPassage[] = [
    { passage: 'b0', utterances: ['El primer párrafo está traducido.'], lang: 'es' },
    { passage: 'b1', utterances: ['The rest of the paper is unchanged.'] },
    { passage: 'b2', utterances: ['XYZ.'], lang: '' },
  ];
  const view = renderHook(() => useReadAloud(queue, [], {
    title: 'Private paper', document: { key: 'reader:paper:revision-1', lang: 'en', localOnly: true },
    onFallback: () => assert.fail('Local speech has no provider fallback.'),
    onError: () => assert.fail('The installed voices should read.'), onBlocked: () => {},
  }));
  try {
    act(() => view.result.current.prepare(0));
    assert.equal(view.result.current.speechError, null);
    assert.equal(view.result.current.startup.ready, view.result.current.startup.total);
    act(() => view.result.current.play(0));
    assert.equal(speech.spoken[0]?.text, 'El primer párrafo está traducido.');
    assert.equal(speech.spoken[0]?.voice, spanish);
    assert.equal(speech.spoken[0]?.lang, 'es');
    act(() => { speech.spoken[0]?.onstart?.(); speech.spoken[0]?.onend?.(); });
    assert.equal(speech.spoken[1]?.voice, english);
    assert.equal(speech.spoken[1]?.lang, 'en');
    act(() => { speech.spoken[1]?.onstart?.(); speech.spoken[1]?.onend?.(); });
    assert.equal(speech.spoken[2]?.voice, french);
    assert.equal(speech.spoken[2]?.lang, 'fr-FR');
    act(() => { view.result.current.pause(); view.result.current.seek(0); });
    assert.equal(view.result.current.buffering, false);
    assert.equal(requests, 0);
  } finally { view.unmount(); await close(); }
});

test('a cold private Listen waits for installed voices in the same session and still requires Play', async t => {
  const { useReadAloud, close } = await loadReadAloud();
  const voices: SpeechSynthesisVoice[] = [];
  const speech = localSpeech(t, voices);
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Voice discovery must stay on this device.'));
  const view = renderHook(() => useReadAloud([{ passage: 'b0', utterances: ['El párrafo editado.'] }], [], {
    title: 'Private paper', document: { key: 'reader:paper:revision-1', lang: 'es', localOnly: true },
    onFallback: () => assert.fail('No provider fallback.'), onError: () => assert.fail('The installed voice should read.'), onBlocked: () => {},
  }));
  try {
    act(() => view.result.current.prepare(0));
    assert.equal(view.result.current.speechError, null, 'an empty initial list is still loading');
    assert.ok(view.result.current.startup.ready < view.result.current.startup.total);
    act(() => view.result.current.play(0));
    assert.equal(view.result.current.playing, false);
    assert.equal(speech.spoken.length, 0);
    const spanish = installedVoice('es-ES');
    voices.push(spanish);
    act(() => { speech.changed(); });
    assert.equal(view.result.current.speechError, null);
    assert.equal(view.result.current.startup.ready, view.result.current.startup.total);
    assert.equal(speech.spoken.length, 0, 'discovery does not speak without a new press');
    act(() => view.result.current.play(0));
    assert.equal(speech.spoken[0]?.voice, spanish);
    assert.equal(speech.spoken[0]?.text, 'El párrafo editado.');
  } finally { view.unmount(); await close(); }
});

test('private voice discovery is cancelled for an old revision, a pause and an unmounted reader', async t => {
  const { useReadAloud, close } = await loadReadAloud();
  const voices: SpeechSynthesisVoice[] = [];
  const speech = localSpeech(t, voices);
  const queue = [{ passage: 'b0', utterances: ['Private text.'] }];
  const view = renderHook(({ key, lang }) => useReadAloud(queue, [], {
    title: 'Private paper', document: { key, lang, localOnly: true },
    onFallback: () => assert.fail('No provider fallback.'), onError: () => assert.fail('No abandoned error.'), onBlocked: () => {},
  }), { initialProps: { key: 'reader:paper:revision-1', lang: 'es' } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    act(() => view.result.current.prepare(0));
    view.rerender({ key: 'reader:paper:revision-2', lang: 'en' });
    const reads = speech.voiceReads();
    voices.push(installedVoice('es-ES'));
    act(() => { speech.changed(); t.mock.timers.tick(10000); });
    assert.equal(speech.voiceReads(), reads, 'the old revision stopped listening');
    assert.equal(view.result.current.paragraph, null);
    assert.equal(view.result.current.speechError, null);
    act(() => view.result.current.prepare(0));
    assert.ok(view.result.current.startup.ready < view.result.current.startup.total);
    act(() => view.result.current.pause());
    const pausedReads = speech.voiceReads();
    act(() => { speech.changed(); t.mock.timers.tick(10000); });
    assert.equal(speech.voiceReads(), pausedReads, 'leaving Listen stops discovery');
    assert.equal(view.result.current.speechError, null);
    act(() => view.result.current.prepare(0));
    view.unmount();
    const finalReads = speech.voiceReads();
    voices.push(installedVoice('en-US'));
    act(() => { speech.changed(); t.mock.timers.tick(10000); });
    assert.equal(speech.voiceReads(), finalReads, 'unmount removes the listener and deadline');
    assert.equal(speech.spoken.length, 0);
  } finally { view.unmount(); t.mock.timers.reset(); await close(); }
});

test('a remote-only voice leaves private speech unavailable and can be retried after installation', async t => {
  const { useReadAloud, close } = await loadReadAloud();
  const spanish = installedVoice('es-ES');
  const voices = [installedVoice('en-US'), { ...spanish, localService: false }];
  const speech = localSpeech(t, voices);
  t.mock.method(globalThis, 'fetch', async () => assert.fail('No private text may reach the voice service.'));
  const queue = [{ passage: 'b0', utterances: ['Un párrafo privado.'] }];
  const view = renderHook(() => useReadAloud(queue, [], {
    title: 'Private paper', document: { key: 'reader:paper:revision-1', lang: 'es', localOnly: true },
    onFallback: () => assert.fail('No provider fallback.'), onError: () => {}, onBlocked: () => {},
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    act(() => view.result.current.prepare(0));
    assert.equal(view.result.current.speechError, null);
    assert.ok(view.result.current.startup.ready < view.result.current.startup.total);
    act(() => { speech.changed(); t.mock.timers.tick(10000); });
    assert.match(view.result.current.speechError ?? '', /No installed voice/);
    assert.equal(view.result.current.playing, false);
    assert.equal(speech.spoken.length, 0);
    voices.push(spanish);
    act(() => view.result.current.play(0));
    assert.equal(view.result.current.speechError, null);
    assert.equal(view.result.current.startup.failed, false);
    assert.equal(view.result.current.startup.ready, view.result.current.startup.total);
    assert.equal(speech.spoken[0]?.voice, spanish);
  } finally { view.unmount(); t.mock.timers.reset(); await close(); }
});

test('a new private revision, account or queue stops speech and ignores old utterance callbacks', async t => {
  const { useReadAloud, close } = await loadReadAloud();
  const speech = localSpeech(t, [installedVoice('en-US')]);
  const first = [{ passage: 'b0', utterances: ['The first saved version.', 'A second sentence.'] }];
  const view = renderHook(({ key, queue }) => useReadAloud(queue, [], {
    title: 'Private paper', document: { key, lang: 'en', localOnly: true },
    onFallback: () => assert.fail('No provider fallback.'), onError: () => assert.fail('A stale error must be ignored.'), onBlocked: () => {},
  }), { initialProps: { key: 'reader:paper:revision-1', queue: first } });
  try {
    act(() => view.result.current.play(0));
    const old = speech.spoken[0];
    const cancellations = speech.cancellations();
    view.rerender({ key: 'reader:paper:revision-2', queue: [{ passage: 'b0', utterances: ['The edited version.'] }] });
    assert.equal(view.result.current.playing, false);
    assert.equal(view.result.current.paragraph, null);
    assert.ok(speech.cancellations() > cancellations);
    act(() => { old.onstart?.(); old.onend?.(); old.onerror?.(); });
    assert.equal(speech.spoken.length, 1);
    act(() => view.result.current.play(0));
    assert.equal(speech.spoken[1]?.text, 'The edited version.');
    view.rerender({ key: 'reader:paper:revision-2', queue: first });
    assert.equal(view.result.current.playing, false);
    act(() => view.result.current.play(0));
    view.rerender({ key: 'another-reader:paper:revision-2', queue: first });
    assert.equal(view.result.current.playing, false);
    assert.equal(view.result.current.paragraph, null);
  } finally { view.unmount(); await close(); }
});

test('switching from an original audio request to My version aborts the old request and cannot resume it', async t => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const speech = localSpeech(t, [installedVoice('en-US')]);
  const audioDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Clip.instances = [];
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  let answer: ((response: Response) => void) | null = null;
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return new Promise<Response>(resolve => { answer = resolve; });
  });
  firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
  const view = renderHook(({ localOnly }) => useReadAloud([{ passage: 'b0', utterances: [localOnly ? 'The private edit.' : 'The published original.'] }], [], {
    title: 'Paper', document: { key: localOnly ? 'reader:paper:edit-1' : 'reader:paper:original', localOnly, lang: 'en' },
    onFallback: () => assert.fail('The abandoned audio must not fall back.'),
    onError: () => assert.fail('The local voice should read.'), onBlocked: () => {},
  }), { initialProps: { localOnly: false } });
  try {
    act(() => view.result.current.play(0));
    await waitFor(() => assert.equal(requests.length, 1));
    view.rerender({ localOnly: true });
    assert.equal(requests[0].signal.aborted, true);
    act(() => view.result.current.play(0));
    assert.equal(speech.spoken[0]?.text, 'The private edit.');
    await act(async () => { answer?.(new Response(new Blob(['old audio']))); });
    assert.equal(requests.length, 1);
    assert.equal(Clip.instances.some(clip => clip.src.startsWith('blob:')), false);
    assert.equal(view.result.current.playing, true);
  } finally {
    view.unmount();
    await close();
    if (audioDescriptor) Object.defineProperty(globalThis, 'Audio', audioDescriptor);
    else Reflect.deleteProperty(globalThis, 'Audio');
    Clip.instances = [];
  }
});

// The browser decodes clips asynchronously; these tests control when metadata arrives.
class Clip {
  static instances: Clip[] = [];
  constructor() { Clip.instances.push(this); }
  preload = '';
  src = '';
  duration = 10;
  currentTime = 0;
  onloadedmetadata: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onended: (() => void) | null = null;
  released = false;
  removeAttribute(name: string) { if (name === 'src') this.src = ''; }
  load() { this.released = !this.src; }
  play() { return Promise.resolve(); }
  pause() {}
}

test('prepared passages update with clip metadata and queue changes, while seeking keeps their durations', async () => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const worker = stubWorker();
  const route = worker.hold('/tts/paragraph');
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  let unmount = () => {};
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const chapters = [{ number: '1', title: 'Results', first: 0 }];
    const queue: SpokenPassage[] = [
      { passage: 'b0', utterances: ['The first result.'] },
      { passage: 'b1', utterances: ['The second result.'] },
    ];
    const view = renderHook(({ passages }) => useReadAloud(passages, chapters, {
      title: 'Results paper',
      onFallback: () => assert.fail('audio should be available'),
      onError: () => assert.fail('audio should play'),
      onBlocked: () => assert.fail('the start should not be blocked'),
    }), { initialProps: { passages: queue } });
    unmount = view.unmount;
    assert.equal(view.result.current.prepared.ready, 0);
    act(() => view.result.current.play(0));
    await route.requested();
    route.answer({});
    await waitFor(() => assert.equal(Clip.instances.filter(clip => clip.preload === 'metadata').length, 2));
    await act(async () => {
      for (const clip of Clip.instances.filter(clip => clip.preload === 'metadata')) clip.onloadedmetadata?.();
    });
    assert.deepEqual(view.result.current.prepared, { ready: 2, total: 2, failed: false });
    assert.equal(view.result.current.timeline.duration, 20);
    const probes = Clip.instances.filter(clip => clip.preload === 'metadata');
    assert.ok(probes.every(clip => clip.released && !clip.onloadedmetadata), 'each timed passage frees its decoder');
    assert.ok(Clip.instances.some(clip => clip.src.startsWith('blob:')), 'the playback channel keeps the current clip');
    act(() => view.result.current.pause());
    act(() => view.result.current.seek(15));
    assert.equal(view.result.current.position, 15);
    assert.equal(view.result.current.paragraph, 1);
    assert.equal(view.result.current.prepared.ready, 2);
    view.rerender({ passages: [{ passage: 'b2', utterances: ['Another result.'] }] });
    assert.equal(view.result.current.prepared.ready, 0);
    assert.equal(view.result.current.prepared.total, 1);
    assert.equal(view.result.current.timeline.duration, 2);
  } finally {
    unmount();
    worker.stop();
    await close();
    if (originalAudio) Object.defineProperty(globalThis, 'Audio', originalAudio);
    else Reflect.deleteProperty(globalThis, 'Audio');
    Clip.instances = [];
  }
});


test('a refused passage is asked for again once the voice is back, and a blocked start pauses instead of falling back', async () => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const worker = stubWorker();
  const route = worker.hold('/tts/paragraph');
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  let blocked = false;
  const play = Clip.prototype.play;
  Clip.prototype.play = function () { return blocked ? Promise.reject(new DOMException('No gesture.', 'NotAllowedError')) : Promise.resolve(); };
  let unmount = () => {};
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const queue: SpokenPassage[] = [{ passage: 'b0', utterances: ['The only result.'] }];
    const failures: string[] = [];
    let stopsForPress = 0;
    const view = renderHook(() => useReadAloud(queue, [], {
      title: 'Results paper',
      onFallback: () => failures.push('fallback'),
      onError: () => failures.push('error'),
      onBlocked: () => { stopsForPress += 1; },
    }));
    unmount = view.unmount;
    act(() => view.result.current.play(0));
    await route.requested();
    route.refuse(503, 'AI_UNAVAILABLE');
    await waitFor(() => assert.equal(failures.length, 1));

    route.answer({});
    act(() => view.result.current.play(0));
    await waitFor(() => assert.ok(Clip.instances.some(clip => clip.src.startsWith('blob:'))));
    assert.equal(view.result.current.playing, true);

    act(() => view.result.current.pause());
    blocked = true;
    act(() => view.result.current.play(0));
    await waitFor(() => assert.equal(view.result.current.playing, false));
    assert.equal(view.result.current.paragraph, 0);
    assert.equal(failures.length, 1);
    assert.equal(stopsForPress, 1);
  } finally {
    unmount();
    worker.stop();
    await close();
    Clip.prototype.play = play;
    if (originalAudio) Object.defineProperty(globalThis, 'Audio', originalAudio);
    else Reflect.deleteProperty(globalThis, 'Audio');
    Clip.instances = [];
  }
});

test('the voice waits for its passage and plays at the chosen speed', async () => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const worker = stubWorker();
  const route = worker.hold('/tts/paragraph');
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  let unmount = () => {};
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const queue: SpokenPassage[] = [
      { passage: 'b0', utterances: ['The first result.'] },
      { passage: 'b1', utterances: ['The second result.'] },
    ];
    const view = renderHook(() => useReadAloud(queue, [], {
      title: 'Results paper',
      onFallback: () => assert.fail('audio should be available'),
      onError: () => assert.fail('audio should play'),
      onBlocked: () => assert.fail('the start should not be blocked'),
    }));
    unmount = view.unmount;
    act(() => { view.result.current.setSpeed(1.5); });
    act(() => view.result.current.play(0));
    await route.requested();
    const playing = () => Clip.instances.find(clip => clip.src.startsWith('blob:'));
    assert.equal(playing(), undefined, 'nothing plays while the audio is being prepared');
    route.answer({});
    await waitFor(() => assert.ok(playing()));
    assert.equal((playing() as Clip & { playbackRate?: number }).playbackRate, 1.5);
    act(() => { view.result.current.setSpeed(0.75); });
    assert.equal((playing() as Clip & { playbackRate?: number }).playbackRate, 0.75);
  } finally {
    unmount();
    worker.stop();
    await close();
    if (originalAudio) Object.defineProperty(globalThis, 'Audio', originalAudio);
    else Reflect.deleteProperty(globalThis, 'Audio');
    Clip.instances = [];
  }
});

test('system controls resume and seek the paper, and hidden playback advances to the next passage', async () => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const worker = stubWorker();
  const route = worker.hold('/tts/paragraph');
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  const originalMetadata = Object.getOwnPropertyDescriptor(globalThis, 'MediaMetadata');
  const handlers = new Map<string, (details: { action: string; seekTime?: number }) => void>();
  const session = {
    metadata: null,
    playbackState: 'none',
    position: undefined as { duration: number; position: number } | undefined,
    setActionHandler(action: string, handler: ((details: { action: string; seekTime?: number }) => void) | null) {
      if (action === 'stop') throw new DOMException('Unsupported', 'NotSupportedError');
      if (handler) handlers.set(action, handler);
      else handlers.delete(action);
    },
    setPositionState(position?: { duration: number; position: number }) { this.position = position; },
  };
  const audioSession = { type: 'auto' };
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: session });
  Object.defineProperty(navigator, 'audioSession', { configurable: true, value: audioSession });
  Object.defineProperty(globalThis, 'MediaMetadata', { configurable: true, value: class {
    constructor(data: object) { Object.assign(this, data); }
  } });
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  let unmount = () => {};
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const queue: SpokenPassage[] = [
      { passage: 'b0', utterances: ['First passage.'] },
      { passage: 'b1', utterances: ['Second passage.'] },
    ];
    const view = renderHook(({ title }) => useReadAloud(queue, [], {
      title,
      onFallback: () => assert.fail('audio should be available'),
      onError: () => assert.fail('audio should play'),
      onBlocked: () => assert.fail('the start should not be blocked'),
    }), { initialProps: { title: 'A podcast paper' } });
    unmount = view.unmount;
    assert.equal(session.metadata, null);
    act(() => view.result.current.play(0));
    await route.requested();
    route.answer({});
    await waitFor(() => assert.equal(Clip.instances.filter(clip => clip.preload === 'metadata').length, 2));
    await act(async () => {
      for (const clip of Clip.instances.filter(clip => clip.preload === 'metadata')) clip.onloadedmetadata?.();
    });
    assert.equal(audioSession.type, 'playback');
    assert.deepEqual(JSON.parse(JSON.stringify(session.metadata)), { title: 'A podcast paper', artist: 'PaperTok' });
    assert.equal(session.playbackState, 'playing');
    act(() => handlers.get('pause')?.({ action: 'pause' }));
    assert.equal(view.result.current.playing, false);
    assert.equal(session.playbackState, 'paused');
    act(() => handlers.get('seekto')?.({ action: 'seekto', seekTime: 5 }));
    assert.equal(view.result.current.position, 5);
    view.rerender({ title: 'Updated paper title' });
    assert.equal(session.playbackState, 'paused');
    assert.equal(session.position?.position, 5);
    assert.deepEqual(JSON.parse(JSON.stringify(session.metadata)), { title: 'Updated paper title', artist: 'PaperTok' });
    await act(async () => handlers.get('play')?.({ action: 'play' }));
    assert.equal(view.result.current.playing, true);
    const player = Clip.instances.find(clip => clip.preload !== 'metadata');
    assert.ok(player);
    assert.equal(player.currentTime, 5);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await act(async () => {
      document.dispatchEvent(new window.Event('visibilitychange'));
      player.onended?.();
    });
    assert.equal(view.result.current.paragraph, 1);
    assert.equal(view.result.current.playing, true);
    assert.equal(session.position?.position, 10);
    view.unmount();
    assert.equal(session.metadata, null);
    assert.equal(session.playbackState, 'none');
    assert.equal(session.position, undefined);
    assert.equal(handlers.size, 0);
    assert.equal(audioSession.type, 'auto');
  } finally {
    unmount();
    worker.stop();
    await close();
    for (const [key, descriptor] of [['Audio', originalAudio], ['MediaMetadata', originalMetadata]] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    Reflect.deleteProperty(navigator, 'mediaSession');
    Reflect.deleteProperty(navigator, 'audioSession');
    Reflect.deleteProperty(document, 'hidden');
    Clip.instances = [];
  }
});

test('a browser voice that ends a sentence without starting it stops the reading instead of racing through the paper', async () => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const worker = stubWorker();
  const route = worker.hold('/tts/paragraph');
  const spoken: Array<{ text: string; onend: (() => void) | null }> = [];
  const originalSynthesis = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');
  const originalUtterance = Object.getOwnPropertyDescriptor(globalThis, 'SpeechSynthesisUtterance');
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { speak: (utterance: (typeof spoken)[number]) => spoken.push(utterance), cancel: () => {} } });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
    configurable: true,
    value: class { text: string; lang = ''; onstart = null; onboundary = null; onend = null; onerror = null; constructor(text: string) { this.text = text; } },
  });
  let unmount = () => {};
  let errors = 0;
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const view = renderHook(() => useReadAloud([{ passage: 'b0', utterances: ['Agents read untrusted text.', 'They follow it.'] }], [], {
      title: 'Agents paper',
      onFallback: () => {},
      onError: () => { errors += 1; },
      onBlocked: () => assert.fail('the start should not be blocked'),
    }));
    unmount = view.unmount;
    act(() => view.result.current.play(0));
    route.refuse(429, 'AI_QUOTA_EXHAUSTED');
    await waitFor(() => assert.equal(spoken.length, 1));

    act(() => spoken[0].onend?.());
    assert.equal(errors, 1);
    assert.equal(view.result.current.playing, false);
    assert.equal(spoken.length, 1, 'the next sentence is not handed to a voice that said nothing');
  } finally {
    unmount();
    worker.stop();
    await close();
    for (const [target, name, original] of [[window, 'speechSynthesis', originalSynthesis], [globalThis, 'SpeechSynthesisUtterance', originalUtterance], [globalThis, 'Audio', originalAudio]] as const) {
      if (original) Object.defineProperty(target, name, original);
      else Reflect.deleteProperty(target, name);
    }
  }
});

test('the browser voice\'s place moves with time when it reports no words, and follows its word boundaries when it does', async () => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const worker = stubWorker();
  const route = worker.hold('/tts/paragraph');
  const spoken: Array<{ text: string; onstart: (() => void) | null; onboundary: ((event: { name: string; charIndex: number }) => void) | null }> = [];
  const originalSynthesis = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');
  const originalUtterance = Object.getOwnPropertyDescriptor(globalThis, 'SpeechSynthesisUtterance');
  const originalNow = Object.getOwnPropertyDescriptor(performance, 'now');
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  let now = 5_000;
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { speak: (utterance: (typeof spoken)[number]) => spoken.push(utterance), cancel: () => {} } });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
    configurable: true,
    value: class { text: string; lang = ''; onstart = null; onboundary = null; onend = null; onerror = null; constructor(text: string) { this.text = text; } },
  });
  let unmount = () => {};
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const sentence = 'Agents read untrusted text from the web every day.';
    const view = renderHook(() => useReadAloud([{ passage: 'b0', utterances: [sentence] }], [], {
      title: 'Agents paper',
      onFallback: () => {},
      onError: () => assert.fail('the browser voice should read'),
      onBlocked: () => assert.fail('the start should not be blocked'),
    }));
    unmount = view.unmount;
    act(() => view.result.current.play(0));
    route.refuse(429, 'AI_QUOTA_EXHAUSTED');
    await waitFor(() => assert.equal(spoken.length, 1));
    const utterance = spoken[0];
    const fraction = () => view.result.current.live().fraction;

    utterance.onstart?.();
    now = 6_000;
    assert.equal(fraction(), 15 / sentence.length);
    utterance.onboundary?.({ name: 'sentence', charIndex: 0 });
    assert.equal(fraction(), 15 / sentence.length);
    now = 65_000;
    assert.equal(fraction(), 1);
    utterance.onboundary?.({ name: 'word', charIndex: 7 });
    assert.equal(fraction(), 7 / sentence.length);
  } finally {
    unmount();
    worker.stop();
    await close();
    for (const [target, name, original] of [[window, 'speechSynthesis', originalSynthesis], [globalThis, 'SpeechSynthesisUtterance', originalUtterance], [performance, 'now', originalNow], [globalThis, 'Audio', originalAudio]] as const) {
      if (original) Object.defineProperty(target, name, original);
      else Reflect.deleteProperty(target, name);
    }
  }
});


test('opening prepares only the startup progress, playback starts before the rest arrives, and an uncached seek can be paused', async (t) => {
  Clip.instances = [];
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  const originalSession = Object.getOwnPropertyDescriptor(navigator, 'mediaSession');
  const originalMetadata = Object.getOwnPropertyDescriptor(globalThis, 'MediaMetadata');
  const handlers = new Map<string, () => void>();
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: {
    metadata: null, playbackState: 'none', setPositionState() {},
    setActionHandler(action: string, handler: (() => void) | null) {
      if (handler) handlers.set(action, handler);
      else handlers.delete(action);
    },
  } });
  Object.defineProperty(globalThis, 'MediaMetadata', { configurable: true, value: class {
    constructor(data: object) { Object.assign(this, data); }
  } });
  const waiting = new Map<string, (response: Response) => void>();
  let active = 0;
  let peak = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.json();
    if (body.timings) return Response.json({}, { status: 404 });
    active += 1;
    peak = Math.max(peak, active);
    return new Promise<Response>((resolve) => { waiting.set(body.text, resolve); }).finally(() => { active -= 1; });
  });
  firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
  const queue: SpokenPassage[] = Array.from({ length: 8 }, (_, i) => ({ passage: `b${i}`, utterances: [`Passage number ${i}.`] }));
  const view = renderHook(() => useReadAloud(queue, [], {
    title: 'Progressive paper',
    onFallback: () => assert.fail('pending audio must not fall back'),
    onError: () => assert.fail('audio should play'),
    onBlocked: () => assert.fail('play should not be blocked'),
  }));
  const answer = async (index: number, response = new Response(new Blob(['audio']))) => {
    const text = `Passage number ${index}.`;
    await waitFor(() => assert.ok(waiting.has(text)));
    await act(async () => waiting.get(text)?.(response));
  };
  try {
    act(() => view.result.current.prepare(0));
    assert.deepEqual(view.result.current.startup, { start: 0, ready: 0, total: 3, failed: false });
    await answer(0);
    await waitFor(() => assert.equal(view.result.current.startup.ready, 1));
    assert.ok(handlers.has('play'));
    await act(async () => handlers.get('play')?.());
    assert.equal(view.result.current.playing, false, 'system Play waits for the same initial buffer as the on-screen controls');
    assert.equal(Clip.instances.some(clip => clip.preload !== 'metadata'), false);
    await answer(1);
    await answer(2);
    await waitFor(() => assert.deepEqual(view.result.current.startup, { start: 0, ready: 3, total: 3, failed: false }));
    assert.equal(view.result.current.playing, false, 'opening never starts the voice');
    assert.equal(Clip.instances.some(clip => clip.preload !== 'metadata'), false);
    act(() => handlers.get('play')?.());
    await waitFor(() => assert.equal(view.result.current.buffering, false));
    const player = Clip.instances.find(clip => clip.preload !== 'metadata');
    assert.ok(player);
    assert.ok(player.src.startsWith('blob:'));
    const firstSource = player.src;
    await answer(3, Response.json({ code: 'AI_UNAVAILABLE' }, { status: 503 }));
    await waitFor(() => assert.equal(view.result.current.prepared.failed, true));
    act(() => view.result.current.seek(view.result.current.timeline.duration - 1));
    assert.equal(view.result.current.paragraph, 7);
    assert.equal(view.result.current.startup.ready, 3, 'a retry keeps the initial gate open so Pause stays available');
    assert.equal(view.result.current.buffering, true);
    await waitFor(() => assert.ok(waiting.has('Passage number 7.')), { timeout: 2000 });
    act(() => view.result.current.seek(view.result.current.timeline.passages[6].start));
    act(() => view.result.current.seek(view.result.current.timeline.passages[5].start));
    await answer(7);
    await answer(6);
    act(() => view.result.current.pause());
    await answer(5);
    assert.equal(view.result.current.playing, false);
    assert.equal(view.result.current.buffering, false);
    assert.equal(player.src, firstSource, 'a completed seek must not resume after Pause');
    assert.equal(peak, 3, 'rapid seeks share the three-request limit with background loading');
    act(() => view.result.current.play(5));
    await waitFor(() => assert.equal(view.result.current.buffering, false));
    assert.notEqual(player.src, firstSource);
  } finally {
    view.unmount();
    for (const resolve of waiting.values()) resolve(new Response(new Blob(['audio'])));
    await close();
    if (originalAudio) Object.defineProperty(globalThis, 'Audio', originalAudio);
    else Reflect.deleteProperty(globalThis, 'Audio');
    if (originalSession) Object.defineProperty(navigator, 'mediaSession', originalSession);
    else Reflect.deleteProperty(navigator, 'mediaSession');
    if (originalMetadata) Object.defineProperty(globalThis, 'MediaMetadata', originalMetadata);
    else Reflect.deleteProperty(globalThis, 'MediaMetadata');
    Clip.instances = [];
  }
});


test('a late failure from an old preparation cannot hide a new ready buffer', async (t) => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  const waiting = new Map<string, (response: Response) => void>();
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { text } = await new Request(input, init).json();
    return new Promise<Response>(resolve => waiting.set(text, resolve));
  });
  firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
  const oldQueue: SpokenPassage[] = ['Old first.', 'Old second.'].map(text => ({ passage: text, utterances: [text] }));
  const newQueue: SpokenPassage[] = Array.from({ length: 5 }, (_, i) => ({ passage: `new${i}`, utterances: [`New ${i}.`] }));
  const view = renderHook(({ queue }) => useReadAloud(queue, [], {
    title: 'Paper', onFallback: () => {}, onError: () => {}, onBlocked: () => {},
  }), { initialProps: { queue: oldQueue } });
  const answer = async (text: string, response = new Response(new Blob(['audio']))) => {
    await waitFor(() => assert.ok(waiting.has(text)));
    await act(async () => waiting.get(text)?.(response));
  };
  try {
    act(() => view.result.current.prepare(0));
    await waitFor(() => assert.ok(waiting.has('Old second.')));
    view.rerender({ queue: newQueue });
    act(() => view.result.current.prepare(0));
    await answer('Old second.');
    for (let i = 0; i < 3; i += 1) await answer(`New ${i}.`);
    await waitFor(() => assert.deepEqual(view.result.current.startup, { start: 0, ready: 3, total: 3, failed: false }));
    await answer('Old first.', Response.json({ code: 'AI_UNAVAILABLE' }, { status: 503 }));
    await answer('New 3.');
    await waitFor(() => assert.ok(waiting.has('New 4.')));
    assert.deepEqual(view.result.current.startup, { start: 0, ready: 3, total: 3, failed: false });
  } finally {
    view.unmount();
    for (const resolve of waiting.values()) resolve(new Response(new Blob(['audio'])));
    await close();
    if (originalAudio) Object.defineProperty(globalThis, 'Audio', originalAudio);
    else Reflect.deleteProperty(globalThis, 'Audio');
    Clip.instances = [];
  }
});

test('a paragraph heard before plays from the browser\'s cache when the paper is opened again, without asking the Worker', async () => {
  const { useReadAloud, firebase, close } = await loadReadAloud();
  const worker = stubWorker();
  const route = worker.hold('/tts/paragraph');
  const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio');
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: Clip });
  const kept = new Map<string, Response>();
  const cache = {
    match: async (address: string) => kept.get(address)?.clone(),
    put: async (address: string, response: Response) => { kept.set(address, response); },
    delete: async (address: string) => kept.delete(address),
    keys: async () => [...kept.keys()].map(address => new Request(address)),
  };
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache, keys: async () => [], delete: async () => false } });
  const views: Array<() => void> = [];
  try {
    firebase.auth.currentUser = { uid: 'listener', getIdToken: async () => 'test-token' };
    const queue: SpokenPassage[] = [{ passage: 'b0', utterances: ['The only result.'] }];
    const open = () => {
      const view = renderHook(() => useReadAloud(queue, [], { title: 'Results paper', onFallback: () => assert.fail('audio should come'), onError: () => assert.fail('audio should play'), onBlocked: () => {} }));
      views.push(view.unmount);
      act(() => view.result.current.play(0));
    };
    open();
    await route.requested();
    route.answer({});
    await waitFor(() => assert.ok(Clip.instances.some(clip => clip.src.startsWith('blob:'))));
    await waitFor(() => assert.equal(kept.size, 1, 'the heard paragraph is kept'));

    views.splice(0).forEach(unmount => unmount());
    Clip.instances = [];
    route.wait();
    open();
    await waitFor(() => assert.ok(Clip.instances.some(clip => clip.src.startsWith('blob:')), 'it plays though the Worker is not answering'));
  } finally {
    views.forEach(unmount => unmount());
    worker.stop();
    await close();
    if (originalAudio) Object.defineProperty(globalThis, 'Audio', originalAudio);
    else Reflect.deleteProperty(globalThis, 'Audio');
    if (originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches);
    else Reflect.deleteProperty(globalThis, 'caches');
    Clip.instances = [];
  }
});
