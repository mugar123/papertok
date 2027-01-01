import type { WorkerEnv } from './env.ts';
import type { LedgerTransaction } from './ledger-storage.ts';
import type { TestGlobals } from './test-types.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import reportApi from './index.ts';
import { audioKey } from './read-aloud-tts.ts';
import type { QuotaReading } from './request-quota-ledger.ts';
import { RequestQuotaLedger, claimRequestQuota, peekRequestQuota } from './request-quota-ledger.ts';

const ROUTE = 'https://papertok-report-api.example/tts/paragraph';
const ORIGIN = 'https://papertok.app';
const TEXT = 'The authors measure how well each probe separates injected prompts from benign ones.';


/** The ledger's own object over a map, whose alarm fires at the first request on or after its time. */
function ledgerObject() {
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const ledger = new RequestQuotaLedger({
    storage: {
      transaction: <T>(fn: (txn: LedgerTransaction) => Promise<T>) => fn({
        get: <V>(key: string) => values.get(key) as V | undefined,
        put: (key, value) => values.set(key, value),
        delete: key => values.delete(key),
      }),
      getAlarm: async () => alarm,
      setAlarm: async (time: number | Date) => { alarm = Number(time); },
      deleteAll: async () => { values.clear(); alarm = null; },
    },
  });
  return {
    fetch: async (request: Request) => {
      if (alarm !== null && Date.now() >= alarm) await ledger.alarm();
      return ledger.fetch(request);
    },
  };
}

/**
 * Accepts every reservation of characters, except those of a period named in `refused`, which are
 * refused with its scope, and records them in `calls`. A peek at characters, recorded in `peeks`,
 * finds none of the reader's left where a reservation would be refused for the reader (`user`). The count of an account's papers and its
 * markers (`tts:paper…`), recorded in `markers`, and the turns earlier versions took in the ledger
 * (`tts:making:`) are answered by the ledger's own objects, one per period.
 */
function recordingLedger({ accepted = true, scope = '', refused = {} }: { accepted?: boolean; scope?: string; refused?: Record<string, string> } = {}) {
  const calls: Array<{ period: string; action: string; amount: number; globalAmount?: number; subjectLimit: number; globalLimit: number }> = [];
  const peeks: typeof calls = [];
  const markers: Array<{ period: string; action: string }> = [];
  const objects = new Map<string, ReturnType<typeof ledgerObject>>();
  return {
    calls,
    peeks,
    markers,
    idFromName: (period: string) => period,
    get: (period: string) => ({
      fetch: async (url: RequestInfo | URL, options?: RequestInit) => {
        const call = { period, ...JSON.parse(options!.body as string) };
        if (period.startsWith('tts:paper') || period.startsWith('tts:making:')) {
          if (period.startsWith('tts:paper')) markers.push(call);
          if (!objects.has(period)) objects.set(period, ledgerObject());
          return objects.get(period)!.fetch(new Request(url, options));
        }
        const refusal = Object.entries(refused).find(([name]) => period.startsWith(name))?.[1];
        if (call.action === 'peek') {
          peeks.push(call);
          return Response.json({ accepted: true, remaining: (refusal ?? (accepted ? '' : scope)) === 'user' ? 0 : 100_000 });
        }
        calls.push(call);
        const answer = refusal ? { accepted: false, scope: refusal } : { accepted, ...(scope ? { scope } : {}), ...(call.action === 'release' ? { released: true } : {}) };
        return new Response(JSON.stringify({ remaining: 100, ...answer }));
      },
    }),
  };
}

type PutOptions = { onlyIf?: Headers | { etagMatches?: string }; customMetadata?: Record<string, string> };

/**
 * R2 over a map: an object's etag is the MD5 of its bytes, as R2's is for a single-part upload,
 * and a write may be create-only (`if-none-match: *`) or conditional on an etag. `heads` and
 * `gets` record the audio looked up, not the paragraph's lease (`making/…`), and `puts` every
 * write with whether it was conditional.
 */
function memoryBucket(initial: Record<string, Uint8Array> = {}) {
  const objects = new Map(Object.entries(initial));
  const metadata = new Map<string, Record<string, string>>();
  const gets: string[] = [];
  const heads: string[] = [];
  const puts: Array<{ key: string; conditional: boolean }> = [];
  const etagOf = (key: string) => createHash('md5').update(objects.get(key)!).digest('hex');
  return {
    objects,
    metadata,
    gets,
    heads,
    puts,
    get: async (key: string) => {
      gets.push(key);
      const bytes = objects.get(key);
      if (!bytes) return null;
      const response = new Response(bytes);
      return {
        body: response.body,
        size: bytes.byteLength,
        customMetadata: { ...metadata.get(key) },
        arrayBuffer: () => {
          assert.ok(!key.endsWith('.mp3'), 'stored MP3 must be streamed');
          return response.arrayBuffer();
        },
      };
    },
    head: async (key: string) => {
      if (!key.startsWith('making/')) heads.push(key);
      return objects.has(key) ? { key, etag: etagOf(key), customMetadata: { ...metadata.get(key) } } : null;
    },
    put: async (key: string, value: ArrayBuffer | string, options?: PutOptions) => {
      const { onlyIf } = options ?? {};
      puts.push({ key, conditional: Boolean(onlyIf) });
      if (onlyIf instanceof Headers ? onlyIf.get('if-none-match') === '*' && objects.has(key) : false) return null;
      if (onlyIf && !(onlyIf instanceof Headers) && (!objects.has(key) || etagOf(key) !== onlyIf.etagMatches)) return null;
      objects.set(key, typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value));
      metadata.set(key, { ...options?.customMetadata });
      return { key, etag: etagOf(key) };
    },
  };
}

const leaseOf = async (text = TEXT) => `making/${(await audioKey('cartesia', text)).slice('tts/'.length)}`;

function env(ledger: ReturnType<typeof recordingLedger>, bucket: ReturnType<typeof memoryBucket>, overrides: Record<string, unknown> = {}) {
  return {
    FIREBASE_WEB_API_KEY: 'firebase-test-key',
    ELEVENLABS_API_KEY: 'elevenlabs-test-key',
    CARTESIA_API_KEY: 'cartesia-test-key',
    TTS_DAILY_USER_CHARS: '44000',
    TTS_DAILY_ELEVENLABS_CHARS: '88000',
    TTS_DAILY_CARTESIA_CHARS: '258000',
    REQUEST_QUOTA_LEDGER: ledger,
    TTS_AUDIO: bucket,
    ...overrides,
  } as unknown as WorkerEnv;
}

function paragraphRequest(body: unknown = { text: TEXT, paperId: 'paper-1' }, authorization: string | null = 'Bearer test-token', route = ROUTE) {
  return new Request(route, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify(body),
  });
}

function memoryCache() {
  const entries = new Map<string, { bytes: ArrayBuffer | null; headers: Headers }>();
  const urlOf = (request: RequestInfo | URL) => String(request instanceof Request ? request.url : request);
  return {
    entries,
    match: async (request: RequestInfo | URL) => {
      const entry = entries.get(urlOf(request));
      return entry ? new Response(entry.bytes, { headers: entry.headers }) : null;
    },
    put: async (request: RequestInfo | URL, response: Response) => {
      entries.set(urlOf(request), {
        bytes: response.body ? await response.arrayBuffer() : null,
        headers: response.headers,
      });
    },
  };
}

async function signedIn<Result>(callback: () => Promise<Result>, cache = memoryCache()) {
  const original = (globalThis as TestGlobals).caches;
  const fixedLength = Object.getOwnPropertyDescriptor(globalThis, 'FixedLengthStream');
  class TestFixedLengthStream extends TransformStream {
    constructor() { super(); }
  }
  Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: TestFixedLengthStream });
  (globalThis as TestGlobals).caches = {
    default: {
      match: async (request: RequestInfo | URL) => (String(request instanceof Request ? request.url : request).includes('/auth/')
        ? new Response(JSON.stringify({ uid: 'user-1' }), { headers: { 'content-type': 'application/json' } })
        : cache.match(request)),
      put: cache.put,
    },
  };
  try {
    return await callback();
  } finally {
    if (fixedLength) Object.defineProperty(globalThis, 'FixedLengthStream', fixedLength);
    else Reflect.deleteProperty(globalThis, 'FixedLengthStream');
    if (original === undefined) delete (globalThis as TestGlobals).caches;
    else (globalThis as TestGlobals).caches = original;
  }
}

type Reply = () => Response | Promise<Response>;
type Replies = { elevenlabs?: Reply; cartesia?: Reply };

/** Answers each provider's request with its reply, and an unexpected call with a 500. */
async function withProviders<Result>(replies: Replies, callback: () => Promise<Result>) {
  const original = globalThis.fetch;
  const calls: Array<{ provider: 'elevenlabs' | 'cartesia'; url: string; headers: Headers; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (url, options) => {
    const provider = String(url).startsWith('https://api.elevenlabs.io/') ? 'elevenlabs' : 'cartesia';
    calls.push({ provider, url: String(url), headers: new Headers(options?.headers), body: JSON.parse(options!.body as string) });
    return await replies[provider]?.() ?? new Response('unexpected', { status: 500 });
  };
  try {
    return { response: await callback(), calls };
  } finally {
    globalThis.fetch = original;
  }
}

const MP3 = new Uint8Array([0xff, 0xfb, 0x90, 0x44]);
const CARTESIA_MP3 = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
const ALIGNMENT = { characters: ['T', 'h', 'e'], character_start_times_seconds: [0, 0.05, 0.1], character_end_times_seconds: [0.05, 0.1, 0.15] };
const elevenLabsAudio = () => Response.json({ audio_base64: btoa(String.fromCharCode(...MP3)), alignment: ALIGNMENT, normalized_alignment: ALIGNMENT });
const cartesiaAudio = () => new Response(CARTESIA_MP3, { headers: { 'content-type': 'audio/mpeg' } });
const elevenLabsOutOfCharacters = () => Response.json({ detail: { status: 'quota_exceeded', message: 'This request exceeds your quota.' } }, { status: 401 });
const cartesiaOutOfCredits = () => Response.json({ error_code: 'quota_exceeded' }, { status: 402 });
/** A provider that takes a moment, so a second request arrives while the first is being answered. */
const later = (reply: () => Response): Reply => () => new Promise(resolve => { setTimeout(() => resolve(reply()), 50); });

test('a paragraph nobody has heard is read by Cartesia once, charged by its length and stored', async () => {
  const ledger = recordingLedger();
  const bucket = memoryBucket();
  const outlives: Array<Promise<unknown>> = [];
  const { response, calls } = await withProviders(
    { cartesia: cartesiaAudio },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, bucket), { waitUntil: work => { outlives.push(work); } })),
  );
  // The making of the paragraph is handed to the runtime, so it ends even when its reader has left,
  // and so are the edge cache's copy and the lease given back.
  assert.equal(outlives.length, 3);
  await Promise.all(outlives);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/mpeg');
  assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.cartesia.ai/tts/bytes');
  assert.equal(calls[0].headers.get('authorization'), 'Bearer cartesia-test-key');
  assert.equal(calls[0].body.transcript, TEXT);
  assert.deepEqual(ledger.calls.map(call => [call.action, call.amount, call.subjectLimit, call.globalLimit]), [['reserve', TEXT.length, 44_000, 258_000]]);
  // The paragraph's lease was taken and given back.
  assert.equal(bucket.metadata.get(await leaseOf())?.expiresAt, '0');
  const key = await audioKey('cartesia', TEXT);
  assert.deepEqual(bucket.objects.get(`${key}.mp3`), CARTESIA_MP3);
  assert.equal(bucket.objects.has(`${key}.json`), false);
});

test('when Cartesia is out of credits, ElevenLabs reads the paragraph and its audio is stored with its timings', async () => {
  const ledger = recordingLedger();
  const bucket = memoryBucket();
  const { response, calls } = await withProviders(
    { cartesia: cartesiaOutOfCredits, elevenlabs: elevenLabsAudio },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, bucket))),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), MP3);
  assert.deepEqual(calls.map(call => call.provider), ['cartesia', 'elevenlabs']);
  assert.equal(calls[1].url, 'https://api.elevenlabs.io/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL/with-timestamps?output_format=mp3_44100_64');
  assert.equal(calls[1].headers.get('xi-api-key'), 'elevenlabs-test-key');
  assert.equal(calls[1].body.text, TEXT);
  const day = new Date().toISOString().slice(0, 10);
  assert.deepEqual(ledger.calls.map(call => [call.period, call.action, call.globalLimit]), [
    [`tts:cartesia:${day}`, 'reserve', 258_000],
    [`tts:cartesia:${day}`, 'release', 258_000],
    [`tts:elevenlabs:${day}`, 'reserve', 88_000],
  ]);
  const key = await audioKey('elevenlabs', TEXT);
  assert.deepEqual(bucket.objects.get(`${key}.mp3`), MP3);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bucket.objects.get(`${key}.json`))), ALIGNMENT);
});

test('each provider reads alone when the other has no key, and its failure is the one reported', async () => {
  const alone = (key: string, replies: Replies) => withProviders(
    replies,
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(recordingLedger(), memoryBucket(), { [key]: undefined }))),
  );
  const noCartesia = await alone('CARTESIA_API_KEY', { elevenlabs: elevenLabsAudio });
  assert.equal(noCartesia.response.status, 200);
  assert.deepEqual(noCartesia.calls.map(call => call.provider), ['elevenlabs']);

  const noElevenLabs = await alone('ELEVENLABS_API_KEY', { cartesia: cartesiaAudio });
  assert.equal(noElevenLabs.response.status, 200);
  assert.deepEqual(new Uint8Array(await noElevenLabs.response.arrayBuffer()), CARTESIA_MP3);
  assert.deepEqual(noElevenLabs.calls.map(call => call.provider), ['cartesia']);

  const down = await alone('ELEVENLABS_API_KEY', { cartesia: () => new Response('', { status: 500 }) });
  assert.equal(down.response.status, 502);
  assert.equal((await down.response.json<{ code: string }>()).code, 'AI_UNAVAILABLE');
  assert.deepEqual(down.calls.map(call => call.provider), ['cartesia']);
});

test('ElevenLabs is asked when Cartesia\'s day of characters is spent', async () => {
  const ledger = recordingLedger({ accepted: false, scope: 'global' });
  const spent = await withProviders(
    { elevenlabs: elevenLabsAudio, cartesia: cartesiaAudio },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, memoryBucket()))),
  );
  assert.equal(spent.response.status, 429);
  assert.equal((await spent.response.json<{ quota: { scope: string } }>()).quota.scope, 'global');
  assert.equal(spent.calls.length, 0);
  assert.deepEqual(ledger.calls.map(call => call.globalLimit), [258_000, 88_000]);
});

test('a paragraph stored by either provider is served without calling one or spending the allowance', async () => {
  for (const provider of ['elevenlabs', 'cartesia'] as const) {
    const ledger = recordingLedger();
    const bucket = memoryBucket({ [`${await audioKey(provider, TEXT)}.mp3`]: MP3 });
    const { response, calls } = await withProviders(
      {},
      () => signedIn(() => reportApi.fetch(paragraphRequest({ text: `  ${TEXT}\n` }), env(ledger, bucket))),
    );

    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), MP3);
    assert.equal(calls.length, 0);
    assert.equal(ledger.calls.length + ledger.markers.length, 0);
  }
});

test('a reader past their daily allowance is refused before either provider is called, and before the paragraph lease is written', async () => {
  const ledger = recordingLedger({ accepted: false, scope: 'user' });
  const bucket = memoryBucket();
  const { response, calls } = await withProviders(
    { elevenlabs: elevenLabsAudio, cartesia: cartesiaAudio },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, bucket))),
  );

  assert.equal(response.status, 429);
  const payload = await response.json<{ code: string; quota: { scope: string } }>();
  assert.equal(payload.code, 'AI_QUOTA_EXHAUSTED');
  assert.equal(payload.quota.scope, 'user');
  assert.equal(calls.length, 0);
  // Read, not reserved: nothing is taken from the reader or the provider's day.
  assert.deepEqual(ledger.peeks.map(call => [call.period.split(':')[1], call.amount]), [['cartesia', TEXT.length]]);
  assert.equal(ledger.calls.length, 0);
  assert.deepEqual(bucket.puts, []);
});

test('when both providers fail, both give the characters back and the last refusal is reported', async () => {
  const cases: Array<[Replies, number, string]> = [
    [{ cartesia: cartesiaOutOfCredits, elevenlabs: elevenLabsOutOfCharacters }, 429, 'AI_QUOTA_EXHAUSTED'],
    [{ cartesia: () => new Response('', { status: 401 }), elevenlabs: () => Response.json({ detail: { status: 'too_many_concurrent_requests' } }, { status: 429 }) }, 429, 'AI_BUSY'],
    [{ cartesia: () => new Response('', { status: 429 }), elevenlabs: () => Response.json({ detail: { status: 'invalid_api_key' } }, { status: 401 }) }, 503, 'AI_NOT_CONFIGURED'],
  ];
  for (const [replies, status, code] of cases) {
    const ledger = recordingLedger();
    const bucket = memoryBucket();
    const outlives: Array<Promise<unknown>> = [];
    const { response, calls } = await withProviders(replies, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, bucket), { waitUntil: work => { outlives.push(work); } })));
    // What the runtime is handed ends without an error of its own, with the turn given back.
    await assert.doesNotReject(Promise.all(outlives));
    assert.equal(outlives.length, 2);
    assert.equal(response.status, status);
    assert.equal((await response.json<{ code: string }>()).code, code);
    assert.deepEqual(calls.map(call => call.provider), ['cartesia', 'elevenlabs']);
    assert.deepEqual(ledger.calls.map(call => call.action), ['reserve', 'release', 'reserve', 'release']);
    assert.equal(bucket.metadata.get(await leaseOf())?.expiresAt, '0');
    assert.deepEqual([...bucket.objects.keys()].filter(key => key.startsWith('tts/')), []);
  }
});

test('without a session, or with an empty or oversized paragraph, nothing is spent', async () => {
  const ledger = recordingLedger();
  const { calls } = await withProviders({ elevenlabs: elevenLabsAudio, cartesia: cartesiaAudio }, async () => {
    const anonymous = await reportApi.fetch(paragraphRequest(undefined, null), env(ledger, memoryBucket()));
    assert.equal(anonymous.status, 401);
    const empty = await signedIn(() => reportApi.fetch(paragraphRequest({ text: '   ' }), env(ledger, memoryBucket())));
    assert.equal(empty.status, 400);
    const long = await signedIn(() => reportApi.fetch(paragraphRequest({ text: 'a'.repeat(3_001) }), env(ledger, memoryBucket())));
    assert.equal(long.status, 413);
  });
  assert.equal(calls.length, 0);
  assert.equal(ledger.calls.length + ledger.markers.length, 0);
});

test('asked for stored audio only, a paragraph nobody has made is refused without spending anything', async () => {
  const ledger = recordingLedger();
  const bucket = memoryBucket({ [`${await audioKey('cartesia', TEXT)}.mp3`]: CARTESIA_MP3 });
  const { calls } = await withProviders({ elevenlabs: elevenLabsAudio, cartesia: cartesiaAudio }, async () => {
    const stored = await signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT, storedOnly: true }), env(ledger, bucket)));
    assert.equal(stored.status, 200);
    assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), CARTESIA_MP3);
    const missing = await signedIn(() => reportApi.fetch(paragraphRequest({ text: 'A paragraph that was never read aloud.', storedOnly: true }), env(ledger, bucket)));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json<{ code: string }>()).code, 'AI_AUDIO_NOT_STORED');
  });
  assert.equal(calls.length, 0);
  assert.equal(ledger.calls.length + ledger.markers.length, 0);
});

test('audio Cartesia stored before ElevenLabs was added keeps its name', async () => {
  const old = createHash('sha256').update(`sonic-3.6-2026-08-27\nf786b574-daa5-4673-aa0c-cbe3e8534c02\n64000\n${TEXT}`).digest('hex');
  assert.equal(`${await audioKey('cartesia', TEXT)}.mp3`, `tts/${old}.mp3`);
});

test('with Cartesia\'s day spent, ElevenLabs\' answer is the one reported, audio or failure', async () => {
  const ledger = recordingLedger({ refused: { 'tts:cartesia:': 'global' } });
  const read = await withProviders(
    { elevenlabs: elevenLabsAudio },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, memoryBucket()))),
  );
  assert.equal(read.response.status, 200);
  assert.deepEqual(new Uint8Array(await read.response.arrayBuffer()), MP3);

  const down = recordingLedger({ refused: { 'tts:cartesia:': 'global' } });
  const failed = await withProviders(
    { elevenlabs: () => new Response('', { status: 500 }) },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(down, memoryBucket()))),
  );
  assert.equal(failed.response.status, 502);
  assert.equal((await failed.response.json<{ code: string }>()).code, 'AI_UNAVAILABLE');
  assert.deepEqual(down.calls.filter(call => call.period.startsWith('tts:elevenlabs:')).map(call => call.action), ['reserve', 'release']);
});

test('a busy Cartesia is reported as busy when ElevenLabs\' day is spent, so the viewer retries', async () => {
  const ledger = recordingLedger({ refused: { 'tts:elevenlabs:': 'global' } });
  const { response, calls } = await withProviders(
    { cartesia: () => new Response('', { status: 429 }) },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, memoryBucket()))),
  );
  assert.equal(response.status, 429);
  assert.equal((await response.json<{ code: string }>()).code, 'AI_BUSY');
  assert.deepEqual(calls.map(call => call.provider), ['cartesia']);
});

/** A response whose body fails while it is read, with `error`. */
const failingBody = (error: Error, status = 200) => new Response(new ReadableStream({ start(controller) { controller.error(error); } }), { status });
const timedOut = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

/**
 * One paragraph asked of `provider` alone, answered by `reply`: what the reader is told, how often
 * the provider was called, and the characters reserved and given back (`globalAmount` 0 keeps them
 * in the provider's day).
 */
async function askAlone(provider: 'cartesia' | 'elevenlabs', reply: Reply, overrides: Record<string, unknown> = {}) {
  const ledger = recordingLedger();
  const other = provider === 'cartesia' ? 'ELEVENLABS_API_KEY' : 'CARTESIA_API_KEY';
  const { response, calls } = await withProviders(
    { [provider]: reply },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, memoryBucket(), { [other]: undefined, ...overrides }))),
  );
  return {
    status: response.status,
    code: (await response.json<{ code: string }>()).code,
    asked: calls.length,
    ledger: ledger.calls.map(call => [call.period.split(':')[1], call.action, call.amount, call.globalAmount]),
  };
}

test('a provider that answers with a status outside 2xx gives back all the characters, its day\'s too', async () => {
  const statuses: Array<[number, number, string]> = [
    [302, 502, 'AI_UNAVAILABLE'],
    [307, 502, 'AI_UNAVAILABLE'],
    [500, 502, 'AI_UNAVAILABLE'],
    [502, 502, 'AI_UNAVAILABLE'],
    [503, 502, 'AI_UNAVAILABLE'],
    [504, 502, 'AI_UNAVAILABLE'],
    [400, 502, 'AI_UNAVAILABLE'],
    [401, 503, 'AI_NOT_CONFIGURED'],
    [402, 429, 'AI_QUOTA_EXHAUSTED'],
    [403, 503, 'AI_NOT_CONFIGURED'],
    [429, 429, 'AI_BUSY'],
  ];
  for (const provider of ['cartesia', 'elevenlabs'] as const) {
    for (const [providerStatus, status, code] of statuses) {
      const replies: Reply[] = [
        () => new Response('', { status: providerStatus }),
        // The status came, so a body that fails or times out while read changes nothing.
        () => failingBody(timedOut(), providerStatus),
        () => failingBody(new TypeError('terminated'), providerStatus),
      ];
      for (const reply of replies) {
        assert.deepEqual(await askAlone(provider, reply), {
          status,
          code,
          asked: 1,
          ledger: [[provider, 'reserve', TEXT.length, undefined], [provider, 'release', TEXT.length, undefined]],
        }, `${provider} ${providerStatus}`);
      }
    }
  }
});

test('a provider that may have charged for the paragraph keeps its characters, and the reader gets theirs back', async t => {
  const kept = (provider: string) => [[provider, 'reserve', TEXT.length, undefined], [provider, 'release', TEXT.length, 0]];
  const cases: Array<[string, 'cartesia' | 'elevenlabs', Reply, string]> = [
    ['timed out before answering', 'cartesia', () => { throw timedOut(); }, 'AI_TIMEOUT'],
    ['timed out before answering', 'elevenlabs', () => { throw timedOut(); }, 'AI_TIMEOUT'],
    ['timed out sending the audio', 'cartesia', () => failingBody(timedOut()), 'AI_TIMEOUT'],
    ['timed out sending the audio', 'elevenlabs', () => failingBody(timedOut()), 'AI_TIMEOUT'],
    ['cut off sending the audio', 'cartesia', () => failingBody(new TypeError('terminated')), 'AI_UNAVAILABLE'],
    ['cut off sending the audio', 'elevenlabs', () => failingBody(new TypeError('terminated')), 'AI_UNAVAILABLE'],
    ['sent no audio', 'cartesia', () => new Response(new Uint8Array(0), { headers: { 'content-type': 'audio/mpeg' } }), 'AI_EMPTY_RESPONSE'],
    ['sent no audio', 'elevenlabs', () => Response.json({ audio_base64: '', alignment: ALIGNMENT }), 'AI_EMPTY_RESPONSE'],
    ['sent invalid JSON', 'elevenlabs', () => new Response('{"audio_base64": "//uQ', { headers: { 'content-type': 'application/json' } }), 'AI_UNAVAILABLE'],
    ['sent null', 'elevenlabs', () => Response.json(null), 'AI_UNAVAILABLE'],
    ['sent invalid base64', 'elevenlabs', () => Response.json({ audio_base64: 'not base64!', alignment: ALIGNMENT }), 'AI_UNAVAILABLE'],
    ['was not reached', 'cartesia', () => { throw new TypeError('fetch failed'); }, 'AI_UNAVAILABLE'],
    ['was not reached', 'elevenlabs', () => { throw new TypeError('fetch failed'); }, 'AI_UNAVAILABLE'],
  ];
  for (const [what, provider, reply, code] of cases) {
    await t.test(`${provider} ${what}`, async () => {
      assert.deepEqual(await askAlone(provider, reply), { status: 502, code, asked: 1, ledger: kept(provider) });
    });
  }
});

test('a call whose key cannot be sent never leaves the Worker and gives back all the characters', async () => {
  const keys = { cartesia: 'CARTESIA_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY' };
  for (const provider of ['cartesia', 'elevenlabs'] as const) {
    assert.deepEqual(await askAlone(provider, provider === 'cartesia' ? cartesiaAudio : elevenLabsAudio, { [keys[provider]]: 'key\nbroken' }), {
      status: 502,
      code: 'AI_UNAVAILABLE',
      asked: 0,
      ledger: [[provider, 'reserve', TEXT.length, undefined], [provider, 'release', TEXT.length, undefined]],
    }, provider);
  }
});

test('the failure warning says what the ledger confirmed it gave back', async t => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const warned = async (reply: Reply, ledger = recordingLedger()) => {
    warn.mock.resetCalls();
    await withProviders(
      { cartesia: reply },
      () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, memoryBucket(), { ELEVENLABS_API_KEY: undefined }))),
    );
    return warn.mock.calls.map(call => call.arguments).filter(([message]) => message === 'Read-aloud provider failed');
  };
  const failed = (code: string, refunded: string) => [['Read-aloud provider failed', { provider: 'cartesia', code, refunded }]];

  assert.deepEqual(await warned(() => new Response('', { status: 503 })), failed('AI_UNAVAILABLE', 'all'));
  assert.deepEqual(await warned(() => { throw timedOut(); }), failed('AI_TIMEOUT', 'reader'));
  const refusing = recordingLedger();
  interceptLedger(refusing, (period, action) => (period.startsWith('tts:cartesia:') && action === 'release'
    ? Promise.resolve(new Response('unavailable', { status: 503 }))
    : undefined));
  assert.deepEqual(await warned(() => new Response('', { status: 503 }), refusing), failed('AI_UNAVAILABLE', 'unconfirmed'));
});

test('when Cartesia times out and ElevenLabs reads the paragraph, Cartesia\'s day keeps the characters and ElevenLabs\' are spent', async () => {
  const ledger = recordingLedger();
  const { response, calls } = await withProviders(
    { cartesia: () => { throw timedOut(); }, elevenlabs: elevenLabsAudio },
    () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, memoryBucket()))),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), MP3);
  assert.deepEqual(calls.map(call => call.provider), ['cartesia', 'elevenlabs']);
  assert.deepEqual(ledger.calls.map(call => [call.period.split(':')[1], call.action, call.amount, call.globalAmount]), [
    ['cartesia', 'reserve', TEXT.length, undefined],
    ['cartesia', 'release', TEXT.length, 0],
    ['elevenlabs', 'reserve', TEXT.length, undefined],
  ]);
});

test('asked for timings, a paragraph returns ElevenLabs\' stored timings only when its audio is the one served, without calling a provider', async () => {
  const ledger = recordingLedger();
  const elevenLabsKey = await audioKey('elevenlabs', TEXT);
  const cartesiaKey = await audioKey('cartesia', TEXT);
  const timings = new TextEncoder().encode(JSON.stringify(ALIGNMENT));
  const timingsOf = (bucket: ReturnType<typeof memoryBucket>) => withProviders(
    {},
    () => signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT, timings: true }), env(ledger, bucket))),
  );

  const { response, calls } = await timingsOf(memoryBucket({ [`${elevenLabsKey}.mp3`]: MP3, [`${elevenLabsKey}.json`]: timings }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), ALIGNMENT);

  // Cartesia's audio is served: alone, or ahead of ElevenLabs' audio of the same paragraph.
  const cartesiaOnly = await timingsOf(memoryBucket({ [`${cartesiaKey}.mp3`]: CARTESIA_MP3, [`${elevenLabsKey}.json`]: timings }));
  const both = await timingsOf(memoryBucket({ [`${cartesiaKey}.mp3`]: CARTESIA_MP3, [`${elevenLabsKey}.mp3`]: MP3, [`${elevenLabsKey}.json`]: timings }));
  for (const missing of [cartesiaOnly, both]) {
    assert.equal(missing.response.status, 404);
    assert.equal((await missing.response.json<{ code?: string }>()).code, 'AI_TIMINGS_NOT_STORED');
  }
  assert.equal(calls.length + cartesiaOnly.calls.length + both.calls.length, 0);
  assert.equal(ledger.calls.length + ledger.markers.length, 0);
});

test('stored audio streams in provider order and warms the edge cache', async () => {
  const cartesiaKey = await audioKey('cartesia', TEXT);
  const elevenLabsKey = await audioKey('elevenlabs', TEXT);
  const bucket = memoryBucket({
    [`${elevenLabsKey}.mp3`]: MP3,
    [`${elevenLabsKey}.json`]: new TextEncoder().encode(JSON.stringify(ALIGNMENT)),
  });
  const worker = env(recordingLedger(), bucket);
  const edge = memoryCache();
  const background: Promise<unknown>[] = [];
  const request = () => reportApi.fetch(paragraphRequest({ text: TEXT, storedOnly: true }), worker, {
    waitUntil: work => { background.push(work); },
  });
  const timings = () => reportApi.fetch(paragraphRequest({ text: TEXT, timings: true }), worker);

  await signedIn(async () => {
    const fallback = await request();
    assert.equal(fallback.headers.get('x-tts-audio'), elevenLabsKey);
    assert.deepEqual(new Uint8Array(await fallback.arrayBuffer()), MP3);
    assert.deepEqual(bucket.gets.splice(0), [`${cartesiaKey}.mp3`, `${elevenLabsKey}.mp3`]);
    await Promise.all(background);
    assert.deepEqual(await (await timings()).json(), ALIGNMENT);

    bucket.gets.length = 0;
    bucket.objects.set(`${cartesiaKey}.mp3`, CARTESIA_MP3);
    const primary = await request();
    assert.equal(primary.headers.get('x-tts-audio'), cartesiaKey);
    assert.equal(primary.headers.get('content-length'), String(CARTESIA_MP3.byteLength));
    assert.equal(primary.headers.get('cache-control'), 'private, no-store');
    assert.equal(primary.headers.get('access-control-expose-headers'), 'retry-after, x-tts-audio');
    assert.deepEqual(new Uint8Array(await primary.arrayBuffer()), CARTESIA_MP3);
    assert.deepEqual(bucket.gets.splice(0), [`${cartesiaKey}.mp3`]);
    await Promise.all(background);
    // An hour at most, under the clip's own path and tags, so a clip deleted from R2 leaves the edge.
    assert.deepEqual([...edge.entries].map(([url, entry]) => [url, entry.headers.get('cache-control'), entry.headers.get('cache-tag')]), [
      [`https://papertok.internal/cache/read-aloud-clip/${elevenLabsKey}`, 'public, max-age=3600', `tts-audio,tts-audio-${elevenLabsKey.slice(4)}`],
      [`https://papertok.internal/cache/read-aloud-clip/${cartesiaKey}`, 'public, max-age=3600', `tts-audio,tts-audio-${cartesiaKey.slice(4)}`],
    ]);

    bucket.heads.length = 0;
    const cached = await request();
    assert.equal(cached.headers.get('x-tts-audio'), cartesiaKey);
    assert.equal(cached.headers.get('content-length'), String(CARTESIA_MP3.byteLength));
    assert.deepEqual(new Uint8Array(await cached.arrayBuffer()), CARTESIA_MP3);
    assert.deepEqual(bucket.gets, []);
    assert.deepEqual(bucket.heads, []);
    const absent = await timings();
    assert.equal(absent.status, 404);
    assert.equal((await absent.json<{ code: string }>()).code, 'AI_TIMINGS_NOT_STORED');
  }, edge);
});

test('fresh audio is cached after it is stored', async () => {
  const bucket = memoryBucket();
  const worker = env(recordingLedger(), bucket);
  const background: Promise<unknown>[] = [];
  const { calls } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(async () => {
    const response = await reportApi.fetch(paragraphRequest(), worker, { waitUntil: work => { background.push(work); } });
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3);
    await Promise.all(background);
    bucket.gets.length = 0;
    const cached = await reportApi.fetch(paragraphRequest({ text: TEXT, storedOnly: true }), worker);
    assert.equal(cached.headers.get('x-tts-audio'), response.headers.get('x-tts-audio'));
    assert.deepEqual(new Uint8Array(await cached.arrayBuffer()), CARTESIA_MP3);
    assert.deepEqual(bucket.gets, []);
  }));
  assert.equal(calls.length, 1);
});

test('a late synthesis serves the first stored bytes and leaves their timings intact', async () => {
  const key = await audioKey('elevenlabs', TEXT);
  const winningTimings = { ...ALIGNMENT, character_end_times_seconds: [0.06, 0.11, 0.16] };
  const bucket = memoryBucket();
  const worker = env(recordingLedger(), bucket, { CARTESIA_API_KEY: undefined });
  const { calls } = await withProviders({ elevenlabs: () => {
    bucket.objects.set(`${key}.mp3`, CARTESIA_MP3);
    bucket.objects.set(`${key}.json`, new TextEncoder().encode(JSON.stringify(winningTimings)));
    return elevenLabsAudio();
  } }, () => signedIn(async () => {
    const response = await reportApi.fetch(paragraphRequest(), worker);
    assert.equal(response.headers.get('x-tts-audio'), key);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3);
    const timings = await reportApi.fetch(paragraphRequest({ text: TEXT, timings: true }), worker);
    assert.deepEqual(await timings.json(), winningTimings);
  }));
  assert.equal(calls.length, 1);
});

test('a clip write that fails is retried create-only, so a clip stored by another request after the lookup is never replaced', async () => {
  const key = await audioKey('elevenlabs', TEXT);
  const winningTimings = { ...ALIGNMENT, character_end_times_seconds: [0.06, 0.11, 0.16] };
  const bucket = memoryBucket();
  const put = bucket.put;
  let writes = 0;
  bucket.put = async (name: string, value: ArrayBuffer | string, options?: PutOptions) => {
    if (name !== `${key}.mp3`) return put(name, value, options);
    writes++;
    if (writes === 1) throw new Error('R2 internal error');
    if (writes === 2) {
      // Another request's synthesis commits its clip and timings after this one looked, before it writes again.
      await put(name, CARTESIA_MP3.buffer.slice(0), { onlyIf: new Headers({ 'if-none-match': '*' }) });
      await put(`${key}.json`, JSON.stringify(winningTimings));
    }
    return put(name, value, options);
  };
  const edge = memoryCache();
  const worker = env(recordingLedger(), bucket, { CARTESIA_API_KEY: undefined });
  const background: Promise<unknown>[] = [];
  const { calls } = await withProviders({ elevenlabs: elevenLabsAudio }, () => signedIn(async () => {
    const response = await reportApi.fetch(paragraphRequest(), worker, { waitUntil: work => { background.push(work); } });
    assert.equal(response.headers.get('x-tts-audio'), key);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3, 'the stored clip, not the late one');
    await Promise.all(background);
    const timings = await reportApi.fetch(paragraphRequest({ text: TEXT, timings: true }), worker);
    assert.deepEqual(await timings.json(), winningTimings);
  }, edge));
  assert.equal(calls.length, 1);
  assert.deepEqual(bucket.objects.get(`${key}.mp3`), CARTESIA_MP3);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bucket.objects.get(`${key}.json`))), winningTimings);
  // Every write of this clip was create-only, and the edge holds only the stored bytes.
  assert.ok(bucket.puts.filter(write => write.key === `${key}.mp3`).every(write => write.conditional));
  assert.deepEqual([...edge.entries.values()].map(entry => new Uint8Array(entry.bytes!)), [CARTESIA_MP3]);
});

test('when every create-only write of a paid clip fails, the reader hears it and nothing is written plainly', async () => {
  const key = await audioKey('cartesia', TEXT);
  const bucket = memoryBucket();
  const put = bucket.put;
  bucket.put = async (name: string, value: ArrayBuffer | string, options?: PutOptions) => {
    if (name === `${key}.mp3`) {
      bucket.puts.push({ key: name, conditional: Boolean(options?.onlyIf) });
      throw new Error('R2 internal error');
    }
    return put(name, value, options);
  };
  const { response, calls } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(recordingLedger(), bucket))));
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3);
  assert.equal(calls.length, 1);
  assert.deepEqual(bucket.puts.filter(write => write.key === `${key}.mp3`), Array.from({ length: 3 }, () => ({ key: `${key}.mp3`, conditional: true })));
  assert.equal(bucket.objects.has(`${key}.mp3`), false);
});

test('a clip stored while waiting for the turn is served without a provider or the paper being counted', async () => {
  const key = await audioKey('cartesia', TEXT);
  const bucket = memoryBucket();
  const ledger = recordingLedger();
  const put = bucket.put;
  bucket.put = async (name: string, value: ArrayBuffer | string, options?: PutOptions) => {
    // Another request finishes the paragraph just as this one takes the turn.
    if (name.startsWith('making/') && !bucket.objects.has(name)) bucket.objects.set(`${key}.mp3`, CARTESIA_MP3);
    return put(name, value, options);
  };
  const { response, calls } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, bucket))));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-tts-audio'), key);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3);
  assert.equal(calls.length, 0);
  assert.deepEqual(ledger.calls, []);
  // The paper's allowance was looked at before the turn, and nothing was reserved.
  assert.deepEqual(ledger.markers.filter(call => call.action !== 'peek'), []);
});

test('a clip the bucket reports but cannot read is answered as unavailable, without a provider', async () => {
  const key = await audioKey('cartesia', TEXT);
  const bucket = memoryBucket();
  bucket.head = async (name: string) => { bucket.heads.push(name); return name === `${key}.mp3` ? { key: name, etag: 'listed', customMetadata: {} } : null; };
  const { response, calls } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(recordingLedger(), bucket))));
  assert.equal(response.status, 502);
  assert.equal(calls.length, 0);
});

test('a cached clip without a usable length is skipped for the copy in R2', async () => {
  const key = await audioKey('cartesia', TEXT);
  const bucket = memoryBucket();
  bucket.objects.set(`${key}.mp3`, CARTESIA_MP3);
  const worker = env(recordingLedger(), bucket);
  for (const length of ['', 'abc', '0']) {
    const edge = memoryCache();
    edge.entries.set(`https://papertok.internal/cache/read-aloud-clip/${key}`, { bytes: new Uint8Array([1, 2]).buffer, headers: new Headers({ 'content-length': length }) });
    const response = await signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT, storedOnly: true }), worker), edge);
    assert.equal(response.status, 200, length);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3, length);
  }
});

test('two requests for the same new paragraph call the provider once, and both get its audio', async () => {
  const ledger = recordingLedger();
  const bucket = memoryBucket();
  const worker = env(ledger, bucket);
  const { response: responses, calls } = await withProviders(
    { cartesia: later(cartesiaAudio) },
    () => signedIn(() => Promise.all([reportApi.fetch(paragraphRequest(), worker), reportApi.fetch(paragraphRequest(), worker)])),
  );

  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3);
  }
  assert.equal(calls.length, 1);
  // Only the request making the paragraph checks with HEADs, once; the waiting one polls with GETs.
  assert.deepEqual(bucket.heads, [`${await audioKey('cartesia', TEXT)}.mp3`, `${await audioKey('elevenlabs', TEXT)}.mp3`]);
  assert.deepEqual(ledger.calls.map(call => [call.action, call.amount]), [['reserve', TEXT.length]]);
});

test('when the request making a paragraph fails, a request waiting for it makes it', async () => {
  const ledger = recordingLedger();
  const bucket = memoryBucket();
  const worker = env(ledger, bucket, { ELEVENLABS_API_KEY: undefined });
  const replies = [later(() => new Response('', { status: 500 })), cartesiaAudio];
  const { response: responses, calls } = await withProviders(
    { cartesia: () => replies.shift()!() },
    () => signedIn(() => Promise.all([reportApi.fetch(paragraphRequest(), worker), reportApi.fetch(paragraphRequest(), worker)])),
  );

  assert.deepEqual(responses.map(response => response.status).sort(), [200, 502]);
  assert.equal(calls.length, 2);
  const keys = [`${await audioKey('cartesia', TEXT)}.mp3`, `${await audioKey('elevenlabs', TEXT)}.mp3`];
  // Each request that took the turn checked once with HEADs; waiting never does.
  assert.deepEqual(bucket.heads, [...keys, ...keys]);
  assert.ok(bucket.gets.length > 0 && bucket.gets.every(key => keys.includes(key)));
  assert.deepEqual(ledger.calls.map(call => call.action), ['reserve', 'release', 'reserve']);
});

const PAPERS_ROUTE = 'https://papertok-report-api.example/tts/papers';
const papersRequest = (body: unknown, authorization: string | null = 'Bearer test-token') => paragraphRequest(body, authorization, PAPERS_ROUTE);
const pause = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });

test('after a failed attempt, a retry keeps its turn for its whole synthesis, and a request arriving past the first attempt\'s minute does not pay again', async () => {
  const bucket = memoryBucket();
  const worker = env(recordingLedger(), bucket, { ELEVENLABS_API_KEY: undefined });
  const now = Date.now;
  let offset = 0;
  Date.now = () => now() + offset;
  try {
    const failed = await withProviders({ cartesia: () => new Response('', { status: 500 }) }, () => signedIn(() => reportApi.fetch(paragraphRequest(), worker)));
    assert.equal(failed.response.status, 502);

    // The retry starts 30 seconds later; while it is synthesized, the clock passes the first attempt's minute.
    offset = 30_000;
    let waiter: Promise<Response> | undefined;
    const { response: responses, calls } = await withProviders({
      cartesia: () => {
        if (waiter) return cartesiaAudio();
        offset = 65_000;
        waiter = reportApi.fetch(paragraphRequest(), worker);
        return new Promise(resolve => { setTimeout(() => resolve(cartesiaAudio()), 200); });
      },
    }, () => signedIn(async () => {
      const retry = await reportApi.fetch(paragraphRequest(), worker);
      return [retry, await waiter!];
    }));
    assert.equal(calls.length, 1, 'the paragraph is paid for once');
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3);
    }
  } finally {
    Date.now = now;
  }
});

test('a request gives back only the lease it holds, never one another request has taken', async () => {
  const bucket = memoryBucket();
  const lease = await leaseOf();
  const foreign = { expiresAt: String(Date.now() + 60_000) };
  const { response, calls } = await withProviders({
    cartesia: () => {
      // The lease is taken over meanwhile, as if this request's had expired.
      bucket.objects.set(lease, new TextEncoder().encode('another request'));
      bucket.metadata.set(lease, foreign);
      return cartesiaAudio();
    },
  }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(recordingLedger(), bucket))));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(new TextDecoder().decode(bucket.objects.get(lease)), 'another request');
  assert.deepEqual(bucket.metadata.get(lease), foreign);
});

test('a lease left by a request that never gave it back is taken over once it expires, and not before', async () => {
  const lease = await leaseOf();
  const expired = memoryBucket({ [lease]: new TextEncoder().encode('crashed') });
  expired.metadata.set(lease, { expiresAt: String(Date.now() - 1) });
  const taken = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(recordingLedger(), expired))));
  assert.equal(taken.response.status, 200);
  assert.equal(taken.calls.length, 1);

  // Held, with too little of the request's time left to wait for it: the viewer asks again.
  const held = memoryBucket({ [lease]: new TextEncoder().encode('busy') });
  held.metadata.set(lease, { expiresAt: String(Date.now() + 60_000) });
  // The clock moves 20 seconds on once the request has looked at the lease.
  const now = Date.now;
  const head = held.head;
  let late = false;
  held.head = async (name: string) => {
    if (name === lease) late = true;
    return head(name);
  };
  Date.now = () => now() + (late ? 20_000 : 0);
  try {
    const busy = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(recordingLedger(), held))));
    assert.equal(busy.response.status, 429);
    assert.equal((await busy.response.json<{ code: string }>()).code, 'AI_BUSY');
    assert.equal(busy.calls.length, 0);
  } finally {
    Date.now = now;
  }
});

test('while a paper is being counted against a spent day, a request for another of its paragraphs is refused too', async () => {
  const ledger = recordingLedger();
  const environment = env(ledger, memoryBucket(), { TTS_DAILY_USER_PAPERS: '1' });
  // Both requests find the day's paper left. As the first counts the paper, another paper of the
  // account takes the day's slot, and the account's count answers slowly, so the second request
  // finds the paper's claim held and waits for the first one's answer.
  let otherPaper = true;
  const claims: boolean[] = [];
  interceptLedger(ledger, (period, action, forward) => {
    if (period.startsWith('tts:papers:') && action === 'reserve') {
      return (async () => {
        if (otherPaper) {
          otherPaper = false;
          assert.equal((await (await forward()).json<{ accepted: boolean }>()).accepted, true);
        }
        await pause(100);
        return forward();
      })();
    }
    if (period.startsWith('tts:paper-claim:') && action === 'claim') {
      return forward().then(async response => {
        claims.push((await response.clone().json<{ accepted: boolean }>()).accepted);
        return response;
      });
    }
    return undefined;
  });
  const { response: responses, calls } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => Promise.all(
    [`${TEXT} One.`, `${TEXT} Two.`].map(text => reportApi.fetch(paragraphRequest({ text, paperId: 'paper-x' }), environment)),
  )));
  assert.equal(calls.length, 0, 'no provider is paid for a paper past the day\'s');
  for (const response of responses) {
    assert.equal(response.status, 429);
    assert.equal((await response.json<{ code: string; quota: { scope: string } }>()).quota.scope, 'user');
  }
  assert.ok(claims.includes(false), 'the second request waited for the claim');
  const usage = await signedIn(() => reportApi.fetch(papersRequest({ usage: true, paperId: 'paper-x' }), environment));
  assert.deepEqual(await usage.json(), { papersLeft: 0, dailyPapers: 1, paperOpen: false });
});

test('two paragraphs of an account\'s last paper asked at once are both read: the second waits while the first counts the paper', async () => {
  const ledger = recordingLedger();
  const environment = env(ledger, memoryBucket(), { TTS_DAILY_USER_PAPERS: '1' });
  // The viewer asks for paragraphs 0 and 1 together. The second arrives once the first has taken
  // the day's last slot, while its counted mark is still on its way to the ledger.
  let second: Promise<Response> | undefined;
  interceptLedger(ledger, (period, action, forward) => {
    if (!period.startsWith('tts:paper:') || action !== 'reserve' || second) return undefined;
    second = reportApi.fetch(paragraphRequest({ text: `${TEXT} Two.`, paperId: 'paper-a' }), environment);
    return pause(300).then(forward);
  });
  const { response: responses, calls } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(async () => [
    await reportApi.fetch(paragraphRequest({ text: `${TEXT} One.`, paperId: 'paper-a' }), environment),
    await second!,
  ]));
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.equal(calls.length, 2);
  const usage = await signedIn(() => reportApi.fetch(papersRequest({ usage: true, paperId: 'paper-a' }), environment));
  assert.deepEqual(await usage.json(), { papersLeft: 0, dailyPapers: 1, paperOpen: true }, 'one paper counted, once');
});

test('a paper being given back does not refuse another paper: a paragraph asked meanwhile waits for the slot to come back', async () => {
  const ledger = recordingLedger();
  const environment = env(ledger, memoryBucket(), { TTS_DAILY_USER_PAPERS: '1', ELEVENLABS_API_KEY: undefined });
  let second: Promise<Response> | undefined;
  interceptLedger(ledger, (period, action, forward) => {
    // The first paragraph failed, and its request has uncounted its paper but not yet returned the slot.
    if (!period.startsWith('tts:paper:') || action !== 'release' || second) return undefined;
    return forward().then(async response => {
      second = reportApi.fetch(paragraphRequest({ text: `${TEXT} Two.`, paperId: 'paper-a' }), environment);
      await pause(100);
      return response;
    });
  });
  let failing = true;
  const { response: responses, calls } = await withProviders({
    cartesia: () => {
      if (!failing) return cartesiaAudio();
      failing = false;
      return new Response('down', { status: 500 });
    },
  }, () => signedIn(async () => [
    await reportApi.fetch(paragraphRequest({ text: `${TEXT} One.`, paperId: 'paper-a' }), environment),
    await second!,
  ]));
  assert.deepEqual(responses.map(response => response.status), [502, 200], 'the paper came back and was read');
  assert.equal(calls.length, 2);
  const usage = await signedIn(() => reportApi.fetch(papersRequest({ usage: true, paperId: 'paper-a' }), environment));
  assert.deepEqual(await usage.json(), { papersLeft: 0, dailyPapers: 1, paperOpen: true }, 'counted once, for the paragraph read');
});

test('paper marks cache misses and hits, and writing a mark supersedes a cached miss', async () => {
  const key = await audioKey('cartesia', TEXT);
  const bucket = memoryBucket({ [`${key}.mp3`]: CARTESIA_MP3 });
  const worker = env(recordingLedger(), bucket);
  const edge = memoryCache();
  const ask = async (body: unknown) => (await reportApi.fetch(papersRequest(body), worker)).json();
  await signedIn(async () => {
    assert.deepEqual(await ask({ papers: ['paper-a'] }), { voiced: [] });
    assert.equal(bucket.heads.length, 1);
    assert.deepEqual(await ask({ papers: ['paper-a'] }), { voiced: [] });
    assert.deepEqual(await ask({ usage: true, paperId: 'paper-a' }), { papersLeft: 2, dailyPapers: 2, paperOpen: false });
    assert.equal(bucket.heads.length, 1);
    assert.equal([...edge.entries.values()][0]?.headers.get('cache-control'), 'public, max-age=300');

    assert.deepEqual(await ask({ paperId: 'paper-a', voiced: true, audio: [key] }), { voiced: true });
    bucket.heads.length = 0;
    assert.deepEqual(await ask({ papers: ['paper-a'] }), { voiced: ['paper-a'] });
    assert.deepEqual(await ask({ usage: true, paperId: 'paper-a' }), { papersLeft: 2, dailyPapers: 2, paperOpen: true });
    assert.deepEqual(bucket.heads, []);
    assert.equal([...edge.entries.values()][1]?.headers.get('cache-control'), 'public, max-age=86400');
  }, edge);
});

test('an account\'s new papers are counted once each, a third is refused, and stored audio stays free', async () => {
  const environment = env(recordingLedger(), memoryBucket(), { TTS_DAILY_USER_PAPERS: '2' });
  const ask = (text: string, paperId: string) => withProviders(
    { cartesia: cartesiaAudio },
    () => signedIn(() => reportApi.fetch(paragraphRequest({ text, paperId }), environment)),
  );
  const usage = async () => (await signedIn(() => reportApi.fetch(papersRequest({ usage: true }), environment))).json<{ papersLeft: number; dailyPapers: number }>();

  assert.deepEqual(await usage(), { papersLeft: 2, dailyPapers: 2 });
  assert.equal((await ask(`${TEXT} One.`, 'paper-a')).response.status, 200);
  assert.equal((await ask(`${TEXT} Two.`, 'paper-a')).response.status, 200, 'a second paragraph of the same paper is not a second paper');
  assert.equal((await usage()).papersLeft, 1);
  assert.equal((await ask(`${TEXT} Three.`, 'paper-b')).response.status, 200);

  const refused = await ask(`${TEXT} Four.`, 'paper-c');
  assert.equal(refused.response.status, 429);
  assert.equal(refused.calls.length, 0, 'no provider is called for a paper past the day\'s');
  const body = await refused.response.json<{ code: string; quota: { scope: string } }>();
  assert.equal(body.code, 'AI_QUOTA_EXHAUSTED');
  assert.equal(body.quota.scope, 'user');
  assert.equal((await usage()).papersLeft, 0);

  const stored = await ask(`${TEXT} One.`, 'paper-c');
  assert.equal(stored.response.status, 200, 'audio already made is served to a paper past the day\'s');
  assert.equal(stored.calls.length, 0);
  assert.equal((await ask(`${TEXT} Five.`, 'paper-a')).response.status, 200, 'a paper counted today keeps its new audio');

  const usageFor = async (paperId: string) => (await signedIn(() => reportApi.fetch(papersRequest({ usage: true, paperId }), environment))).json<{ papersLeft: number; paperOpen: boolean }>();
  assert.deepEqual(await usageFor('paper-a'), { papersLeft: 0, dailyPapers: 2, paperOpen: true }, 'a paper counted today stays open');
  assert.equal((await usageFor('paper-c')).paperOpen, false, 'a paper not counted today and not voiced is closed past the day\'s');
});

test('a paper whose first new paragraph fails at both providers is given back', async () => {
  const environment = env(recordingLedger(), memoryBucket(), { TTS_DAILY_USER_PAPERS: '1' });
  const failed = await withProviders(
    { cartesia: () => new Response('down', { status: 503 }), elevenlabs: () => new Response('down', { status: 503 }) },
    () => signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT, paperId: 'paper-a' }), environment)),
  );
  assert.equal(failed.response.status, 502);
  const usage = await signedIn(() => reportApi.fetch(papersRequest({ usage: true }), environment));
  assert.equal((await usage.json<{ papersLeft: number }>()).papersLeft, 1, 'nothing was spent');
  const retried = await withProviders(
    { cartesia: cartesiaAudio },
    () => signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT, paperId: 'paper-b' }), environment)),
  );
  assert.equal(retried.response.status, 200, 'the day\'s paper is still there for another');
});

test('new audio needs the paper it is for, and an account with unlimited AI is not counted', async () => {
  const environment = env(recordingLedger(), memoryBucket(), { TTS_DAILY_USER_PAPERS: '1' });
  const without = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT }), environment)));
  assert.equal(without.response.status, 400);
  assert.equal(without.calls.length, 0);

  const unlimited = env(recordingLedger(), memoryBucket(), { TTS_DAILY_USER_PAPERS: '1', AI_UNLIMITED_EMAILS: 'reader@example.com' });
  const asUnlimited = <Result>(callback: () => Promise<Result>) => {
    const original = (globalThis as TestGlobals).caches;
    (globalThis as TestGlobals).caches = {
      default: {
        match: async () => new Response(JSON.stringify({ uid: 'user-2', email: 'reader@example.com', emailVerified: true }), { headers: { 'content-type': 'application/json' } }),
        put: async () => undefined,
      },
    };
    return callback().finally(() => { (globalThis as TestGlobals).caches = original; });
  };
  for (const paperId of ['paper-a', 'paper-b']) {
    const made = await withProviders({ cartesia: cartesiaAudio }, () => asUnlimited(() => reportApi.fetch(paragraphRequest({ text: `${TEXT} ${paperId}`, paperId }), unlimited)));
    assert.equal(made.response.status, 200, `${paperId} is read`);
  }
  assert.deepEqual(await (await asUnlimited(() => reportApi.fetch(papersRequest({ usage: true }), unlimited))).json(), { unlimited: true });
});

test('a paper is marked voiced only when every audio the viewer names is stored, and a feed learns which are', async () => {
  const bucket = memoryBucket();
  const environment = env(recordingLedger(), bucket);
  const ask = async (body: unknown) => (await signedIn(() => reportApi.fetch(papersRequest(body), environment))).json<{ voiced: unknown }>();
  const { response } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), environment)));
  const key = response.headers.get('x-tts-audio')!;
  assert.match(key, /^tts\/[0-9a-f]{64}$/);
  assert.match(response.headers.get('access-control-expose-headers')!, /x-tts-audio/);
  const missing = await audioKey('cartesia', 'A paragraph nobody made.');

  assert.deepEqual(await ask({ paperId: 'paper-a', voiced: true, audio: [key, missing] }), { voiced: false }, 'one paragraph without audio');
  assert.deepEqual(await ask({ papers: ['paper-a'] }), { voiced: [] });
  assert.deepEqual(await ask({ paperId: 'paper-a', voiced: true, audio: [key] }), { voiced: true });
  assert.deepEqual(await ask({ papers: ['paper-a', 'paper-b', 7, 'paper-a'] }), { voiced: ['paper-a'] });
  const invalid = await signedIn(() => reportApi.fetch(papersRequest({ paperId: 'paper-b', voiced: true, audio: ['../secret'] }), environment));
  assert.equal(invalid.status, 400);
  const unsigned = await reportApi.fetch(papersRequest({ papers: ['paper-a'] }, null), environment);
  assert.equal(unsigned.status, 401);
});

/** Lets `answer` reply for the ledger, or fail, in place of its objects; undefined passes the call through. */
function interceptLedger(
  ledger: ReturnType<typeof recordingLedger>,
  answer: (period: string, action: string, forward: () => Promise<Response>) => Promise<Response> | undefined,
) {
  const get = ledger.get;
  ledger.get = (period: string) => {
    const stub = get(period);
    return {
      fetch: (url: RequestInfo | URL, options?: RequestInit) => {
        const forward = () => stub.fetch(url, options);
        return answer(period, JSON.parse(options!.body as string).action, forward) ?? forward();
      },
    };
  };
}

const lostConnection = () => new TypeError('Network connection lost.');
const throttled = () => new Error('put: Reduce your concurrent request rate for the same object. (10058)');
const papersLeftOf = async (environment: WorkerEnv) => (await (await signedIn(() => reportApi.fetch(papersRequest({ usage: true }), environment))).json<{ papersLeft: number }>()).papersLeft;
/** The ledger's reading of a paper's claim, for user-1 today. */
function claimOf(ledger: ReturnType<typeof recordingLedger>, paperId = 'paper-a') {
  return peekRequestQuota(ledger as unknown as WorkerEnv['REQUEST_QUOTA_LEDGER'], claimMarker(paperId));
}
function claimMarker(paperId = 'paper-a') {
  const day = new Date().toISOString().slice(0, 10);
  const hash = createHash('sha256').update(`${day}\nuser-1\n${paperId}`).digest('hex');
  return { periodKey: `tts:paper-claim:${hash}`, subject: 'tts:paper-claim', subjectLimit: 1, globalLimit: 1 };
}

test('a ledger call that throws while a paper is counted gives back what it took and the paper\'s claim', async () => {
  // The account's count cannot be reached at all; or the counted mark is committed and its answer lost.
  for (const fault of ['slot', 'mark'] as const) {
    const ledger = recordingLedger();
    const environment = env(ledger, memoryBucket(), { TTS_DAILY_USER_PAPERS: '2' });
    let failing = true;
    interceptLedger(ledger, (period, action, forward) => {
      if (!failing || action !== 'reserve') return undefined;
      if (fault === 'slot' && period.startsWith('tts:papers:')) {
        failing = false;
        return Promise.reject(lostConnection());
      }
      if (fault === 'mark' && period.startsWith('tts:paper:')) {
        failing = false;
        return forward().then(() => { throw lostConnection(); });
      }
      return undefined;
    });
    const ask = () => withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT, paperId: 'paper-a' }), environment)));
    const failed = await ask();
    assert.equal(failed.response.status, 503, fault);
    assert.equal((await failed.response.json<{ code: string }>()).code, 'AI_UNAVAILABLE', fault);
    assert.equal(failed.calls.length, 0, `${fault}: no provider is paid`);
    assert.equal(await papersLeftOf(environment), 2, `${fault}: the day's papers are whole`);

    // The claim was given back, so the next listen counts the paper at once instead of waiting for the claim.
    const started = Date.now();
    const retried = await ask();
    assert.equal(retried.response.status, 200, fault);
    assert.ok(Date.now() - started < 5_000, `${fault}: the retry did not wait for a leaked claim`);
    assert.equal(await papersLeftOf(environment), 1, fault);
  }
});

test('a paper is given back only once its counted mark is: a mark the ledger fails to release keeps the paper and its slot', async () => {
  // The ledger refuses the release, or makes it and its answer is lost.
  for (const fault of ['refused', 'lost'] as const) {
    const ledger = recordingLedger();
    const environment = env(ledger, memoryBucket(), { TTS_DAILY_USER_PAPERS: '2' });
    interceptLedger(ledger, (period, action, forward) => (period.startsWith('tts:paper:') && action === 'release'
      ? fault === 'refused' ? Promise.resolve(new Response('', { status: 503 })) : forward().then(() => { throw lostConnection(); })
      : undefined));
    const failed = await withProviders(
      { cartesia: () => new Response('down', { status: 503 }), elevenlabs: () => new Response('down', { status: 503 }) },
      () => signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT, paperId: 'paper-a' }), environment)),
    );
    assert.equal(failed.response.status, 502, fault);
    const usage = await signedIn(() => reportApi.fetch(papersRequest({ usage: true, paperId: 'paper-a' }), environment));
    // Still counted, so its slot is not refunded: refunded, the paper would stay open for free.
    assert.deepEqual(await usage.json(), { papersLeft: 1, dailyPapers: 2, paperOpen: true }, fault);
    // The give-back's claim was given back with it, not left for its minute.
    assert.equal((await claimOf(ledger)).claimed, undefined, fault);
  }
});

test('a paper\'s claim is held only while the paper is counted, never across a provider\'s call', async () => {
  const ledger = recordingLedger();
  const environment = env(ledger, memoryBucket());
  const claimed = () => claimOf(ledger).then(reading => reading.claimed === true);
  let during: boolean | undefined;
  const { response, calls } = await withProviders({
    cartesia: async () => {
      during = await claimed();
      return cartesiaAudio();
    },
  }, () => signedIn(() => reportApi.fetch(paragraphRequest({ text: TEXT, paperId: 'paper-a' }), environment)));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(during, false, 'the claim is free while the provider reads');
  assert.equal(await claimed(), false);
  assert.ok(ledger.markers.some(call => call.period.startsWith('tts:paper-claim:') && call.action === 'claim'), 'the paper was counted under its claim');
});

test('a paper\'s claim outlives an alarm an earlier claim left, so no request counts the paper while it is given back', async () => {
  const ledger = recordingLedger();
  const environment = env(ledger, memoryBucket(), { TTS_DAILY_USER_PAPERS: '1', ELEVENLABS_API_KEY: undefined });
  const now = Date.now;
  let offset = 0;
  Date.now = () => now() + offset;
  let foreign: QuotaReading | undefined;
  let during: QuotaReading | undefined;
  let second: Promise<Response> | undefined;
  interceptLedger(ledger, (period, action, forward) => {
    // The paper was counted at 0 s under a claim whose alarm is set for 60 s, and is given back at
    // 30 s under a claim until 90 s, which leaves that alarm where it was. Its counted mark is
    // released, and the clock passes 60 s before the paper's slot is returned.
    if (!period.startsWith('tts:paper:') || action !== 'release' || second) return undefined;
    return forward().then(async response => {
      offset = 61_000;
      foreign = await claimRequestQuota(ledger as unknown as WorkerEnv['REQUEST_QUOTA_LEDGER'], { ...claimMarker(), token: crypto.randomUUID(), expiresAt: Date.now() + 60_000 });
      during = await claimOf(ledger);
      second = reportApi.fetch(paragraphRequest({ text: `${TEXT} Two.`, paperId: 'paper-a' }), environment);
      await pause(100);
      return response;
    });
  });
  try {
    let failing = true;
    const { response: responses, calls } = await withProviders({
      cartesia: () => {
        if (!failing) return cartesiaAudio();
        failing = false;
        offset = 30_000;
        return new Response('down', { status: 500 });
      },
    }, () => signedIn(async () => [
      await reportApi.fetch(paragraphRequest({ text: `${TEXT} One.`, paperId: 'paper-a' }), environment),
      await second!,
    ]));
    assert.equal(foreign?.accepted, false, 'no other request takes the claim while it is held');
    assert.equal(foreign?.scope, 'claim');
    assert.equal(during?.claimed, true, 'the alarm did not end the claim');
    assert.deepEqual(responses.map(response => response.status), [502, 200], 'the paper came back, and was counted again for the second paragraph');
    assert.equal(calls.length, 2);
    const usage = await signedIn(() => reportApi.fetch(papersRequest({ usage: true, paperId: 'paper-a' }), environment));
    assert.deepEqual(await usage.json(), { papersLeft: 0, dailyPapers: 1, paperOpen: true }, 'the paper read is charged once');
    assert.equal((await claimOf(ledger)).claimed, undefined);
  } finally {
    Date.now = now;
  }
});

test('an account out of papers is refused before the paragraph lease is written', async () => {
  const bucket = memoryBucket();
  const environment = env(recordingLedger(), bucket, { TTS_DAILY_USER_PAPERS: '1' });
  const ask = (text: string, paperId: string) => withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest({ text, paperId }), environment)));
  assert.equal((await ask(`${TEXT} One.`, 'paper-a')).response.status, 200);
  bucket.puts.length = 0;
  const refused = await ask(`${TEXT} Two.`, 'paper-b');
  assert.equal(refused.response.status, 429);
  assert.equal((await refused.response.json<{ quota: { scope: string } }>()).quota.scope, 'user');
  assert.equal(refused.calls.length, 0);
  assert.deepEqual(bucket.puts, [], 'no lease is written or given back');
});

test('a lease whose release R2 throttles is given back on a retry, after the reader has the audio', async () => {
  const bucket = memoryBucket();
  const lease = await leaseOf();
  const put = bucket.put;
  let releases = 0;
  bucket.put = async (name: string, value: ArrayBuffer | string, options?: PutOptions) => {
    if (name === lease && typeof value === 'string' && value.endsWith(' released') && releases++ === 0) throw throttled();
    return put(name, value, options);
  };
  const background: Promise<unknown>[] = [];
  const { response, calls } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(recordingLedger(), bucket), { waitUntil: work => { background.push(work); } })));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(releases, 1, 'the reader is answered before the retry');
  await Promise.all(background);
  assert.equal(releases, 2);
  assert.match(new TextDecoder().decode(bucket.objects.get(lease)), /^[0-9a-f-]{36} released$/);
  assert.equal(bucket.metadata.get(lease)?.expiresAt, '0');
});

test('a lease write R2 throttles makes the request wait and look for the clip, without a provider or a failure', async () => {
  const key = await audioKey('cartesia', TEXT);
  const bucket = memoryBucket();
  const lease = await leaseOf();
  const put = bucket.put;
  let throttles = 0;
  bucket.put = async (name: string, value: ArrayBuffer | string, options?: PutOptions) => {
    if (name === lease && throttles++ === 0) {
      // Another request has just taken the lease, and stores the clip while this one waits.
      setTimeout(() => bucket.objects.set(`${key}.mp3`, CARTESIA_MP3), 100);
      throw throttled();
    }
    return put(name, value, options);
  };
  const ledger = recordingLedger();
  const { response, calls } = await withProviders({ cartesia: cartesiaAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(ledger, bucket))));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-tts-audio'), key);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), CARTESIA_MP3);
  assert.equal(calls.length, 0);
  assert.deepEqual(ledger.calls, []);
});

test('a paper is not given back while another of its paragraphs is being made', async () => {
  const environment = env(recordingLedger(), memoryBucket(), { TTS_DAILY_USER_PAPERS: '2', ELEVENLABS_API_KEY: undefined });
  let secondReached!: () => void;
  const reached = new Promise<void>(resolve => { secondReached = resolve; });
  let second: Promise<Response> | undefined;
  const { response: responses, calls } = await withProviders({
    cartesia: async () => {
      if (!second) {
        // While the paper's first paragraph is read, the viewer asks for the next one.
        second = reportApi.fetch(paragraphRequest({ text: `${TEXT} Two.`, paperId: 'paper-a' }), environment);
        await reached;
        return new Response('down', { status: 500 });
      }
      secondReached();
      // The first paragraph fails, and its request would give the paper back, while this one is still read.
      await pause(300);
      return cartesiaAudio();
    },
  }, () => signedIn(async () => [await reportApi.fetch(paragraphRequest({ text: `${TEXT} One.`, paperId: 'paper-a' }), environment), await second!]));
  assert.deepEqual(responses.map(response => response.status), [502, 200]);
  assert.equal(calls.length, 2);
  const usage = await signedIn(() => reportApi.fetch(papersRequest({ usage: true, paperId: 'paper-a' }), environment));
  assert.deepEqual(await usage.json(), { papersLeft: 1, dailyPapers: 2, paperOpen: true }, 'the paper made audio, so it stays counted');
});

test('a clip whose first write committed with its answer lost is this request\'s own, and keeps its timings', async () => {
  const key = await audioKey('elevenlabs', TEXT);
  const bucket = memoryBucket();
  const put = bucket.put;
  let writes = 0;
  bucket.put = async (name: string, value: ArrayBuffer | string, options?: PutOptions) => {
    if (name === `${key}.mp3` && writes++ === 0) {
      await put(name, value, options);
      throw new Error('R2 internal error');
    }
    return put(name, value, options);
  };
  const worker = env(recordingLedger(), bucket, { CARTESIA_API_KEY: undefined });
  const { calls } = await withProviders({ elevenlabs: elevenLabsAudio }, () => signedIn(async () => {
    const response = await reportApi.fetch(paragraphRequest(), worker);
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), MP3);
    const timings = await reportApi.fetch(paragraphRequest({ text: TEXT, timings: true }), worker);
    assert.equal(timings.status, 200);
    assert.deepEqual(await timings.json(), ALIGNMENT);
  }));
  assert.equal(calls.length, 1);
  assert.equal(writes, 1, 'settled by the stored clip, without writing again');
});

test('a timings write that fails is retried', async () => {
  const key = await audioKey('elevenlabs', TEXT);
  const bucket = memoryBucket();
  const put = bucket.put;
  let writes = 0;
  bucket.put = async (name: string, value: ArrayBuffer | string, options?: PutOptions) => {
    if (name === `${key}.json` && writes++ === 0) throw new Error('R2 internal error');
    return put(name, value, options);
  };
  const { response } = await withProviders({ elevenlabs: elevenLabsAudio }, () => signedIn(() => reportApi.fetch(paragraphRequest(), env(recordingLedger(), bucket, { CARTESIA_API_KEY: undefined }))));
  assert.equal(response.status, 200);
  assert.equal(writes, 2);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bucket.objects.get(`${key}.json`))), ALIGNMENT);
});

test('a request that finds a just-stored ElevenLabs clip waits for its timings before answering', async () => {
  const key = await audioKey('elevenlabs', TEXT);
  const bucket = memoryBucket();
  const put = bucket.put;
  bucket.put = async (name: string, value: ArrayBuffer | string, options?: PutOptions) => {
    // The maker's timings reach R2 well after its clip.
    if (name === `${key}.json`) await pause(1_500);
    return put(name, value, options);
  };
  const worker = env(recordingLedger(), bucket, { CARTESIA_API_KEY: undefined });
  const { response: responses, calls } = await withProviders({ elevenlabs: later(elevenLabsAudio) }, () => signedIn(async () => {
    const maker = reportApi.fetch(paragraphRequest(), worker);
    await pause(10);
    const waiter = await reportApi.fetch(paragraphRequest(), worker);
    // Answered only once the timings it will ask for next are there.
    assert.equal(bucket.objects.has(`${key}.json`), true);
    const timings = await reportApi.fetch(paragraphRequest({ text: TEXT, timings: true }), worker);
    assert.deepEqual(await timings.json(), ALIGNMENT);
    return [await maker, waiter];
  }));
  assert.equal(calls.length, 1);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), MP3);
  }
  assert.equal(bucket.metadata.get(`${key}.mp3`)?.timings, '1');
});

test('a give-back whose claim ends before it returns the paper\'s slot keeps the slot, so another request\'s count is never refunded', async () => {
  const ledger = recordingLedger();
  const environment = env(ledger, memoryBucket(), { TTS_DAILY_USER_PAPERS: '2', ELEVENLABS_API_KEY: undefined });
  const now = Date.now;
  let offset = 0;
  Date.now = () => now() + offset;
  let second: Promise<Response> | undefined;
  let secondCounted!: () => void;
  const counted = new Promise<void>(resolve => { secondCounted = resolve; });
  let firstAnswered!: () => void;
  const answered = new Promise<void>(resolve => { firstAnswered = resolve; });
  interceptLedger(ledger, (period, action, forward) => {
    if (!period.startsWith('tts:paper:')) return undefined;
    // The second request's counted mark: it has counted the paper, and has not made any of its audio yet.
    if (action === 'reserve' && second) return forward().then(response => { secondCounted(); return response; });
    if (action !== 'release' || second) return undefined;
    // The first request uncounts the paper, and its ledger is slow: the claim's minute passes, and
    // a second request takes the claim and counts the paper before the first returns its slot.
    return forward().then(async response => {
      offset = 61_000;
      second = reportApi.fetch(paragraphRequest({ text: `${TEXT} Two.`, paperId: 'paper-a' }), environment);
      await counted;
      return response;
    });
  });
  try {
    let failing = true;
    const { response: responses, calls } = await withProviders({
      cartesia: async () => {
        if (failing) {
          failing = false;
          return new Response('down', { status: 500 });
        }
        // The second request's paragraph is read once the first request has answered.
        await answered;
        return cartesiaAudio();
      },
    }, () => signedIn(async () => {
      const first = await reportApi.fetch(paragraphRequest({ text: `${TEXT} One.`, paperId: 'paper-a' }), environment);
      firstAnswered();
      return [first, await second!];
    }));
    assert.deepEqual(responses.map(response => response.status), [502, 200]);
    assert.equal(calls.length, 2);
    const usage = await signedIn(() => reportApi.fetch(papersRequest({ usage: true, paperId: 'paper-a' }), environment));
    // Refunded, the second request's count would be undone and the paper read on one slot of two given back.
    assert.deepEqual(await usage.json(), { papersLeft: 0, dailyPapers: 2, paperOpen: true }, 'the first request kept its slot');
    assert.equal(ledger.markers.filter(call => call.period.startsWith('tts:papers:') && call.action === 'release').length, 0, 'no slot was returned');
  } finally {
    Date.now = now;
  }
});

test('a just-stored ElevenLabs clip found at the first look, or after a request\'s own clip is beaten, waits for its timings', async () => {
  const key = await audioKey('elevenlabs', TEXT);
  const OTHER_MP3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
  for (const found of ['first look', 'beaten'] as const) {
    const bucket = memoryBucket();
    // Another request's clip, whose timings reach R2 well after it.
    const storeOthers = () => {
      bucket.objects.set(`${key}.mp3`, OTHER_MP3);
      bucket.metadata.set(`${key}.mp3`, { sha256: createHash('sha256').update(OTHER_MP3).digest('hex'), timings: '1' });
      setTimeout(() => { bucket.objects.set(`${key}.json`, new TextEncoder().encode(JSON.stringify(ALIGNMENT))); }, 1_500);
    };
    if (found === 'first look') storeOthers();
    const worker = env(recordingLedger(), bucket, { CARTESIA_API_KEY: undefined });
    const { response, calls } = await withProviders({
      elevenlabs: () => {
        // Stored between this request's look at the bucket and its own write.
        storeOthers();
        return elevenLabsAudio();
      },
    }, () => signedIn(async () => {
      const answer = await reportApi.fetch(paragraphRequest(), worker);
      assert.equal(bucket.objects.has(`${key}.json`), true, `${found}: answered once the timings are there`);
      return answer;
    }));
    assert.equal(calls.length, found === 'first look' ? 0 : 1, found);
    assert.equal(response.status, 200, found);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), OTHER_MP3, `${found}: the stored clip is served`);
  }
});

test('a stalled look for a clip\'s timings never holds the reader: the clip is served without them', async () => {
  const key = await audioKey('elevenlabs', TEXT);
  const OTHER_MP3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
  const bucket = memoryBucket();
  bucket.objects.set(`${key}.mp3`, OTHER_MP3);
  bucket.metadata.set(`${key}.mp3`, { sha256: createHash('sha256').update(OTHER_MP3).digest('hex'), timings: '1' });
  const head = bucket.head;
  // R2 never answers a look for the timings.
  bucket.head = async (name: string) => (name.endsWith('.json') ? new Promise<never>(() => {}) : head(name));
  const worker = env(recordingLedger(), bucket, { CARTESIA_API_KEY: undefined });
  const startedAt = Date.now();
  const { response, calls } = await withProviders({ elevenlabs: () => elevenLabsAudio() }, () => signedIn(() => reportApi.fetch(paragraphRequest(), worker)));
  assert.equal(calls.length, 0, 'the stored clip is used');
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), OTHER_MP3);
  assert.ok(Date.now() - startedAt < 6_000, 'answered within the timings wait, not held by the stalled look');
});

test('a clip stored long ago whose timings never landed is served at once, without waiting for them', async () => {
  const key = await audioKey('elevenlabs', TEXT);
  const OTHER_MP3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
  const bucket = memoryBucket();
  bucket.objects.set(`${key}.mp3`, OTHER_MP3);
  bucket.metadata.set(`${key}.mp3`, { sha256: createHash('sha256').update(OTHER_MP3).digest('hex'), timings: '1' });
  const get = bucket.get;
  bucket.get = async (name: string) => {
    const object = await get(name);
    return object ? { ...object, uploaded: new Date(Date.now() - 10 * 60_000) } : null;
  };
  const worker = env(recordingLedger(), bucket, { CARTESIA_API_KEY: undefined });
  const startedAt = Date.now();
  const { response, calls } = await withProviders({ elevenlabs: () => elevenLabsAudio() }, () => signedIn(() => reportApi.fetch(paragraphRequest(), worker)));
  assert.equal(calls.length, 0);
  assert.equal(response.status, 200);
  assert.ok(Date.now() - startedAt < 800, 'no wait for timings that will never come');
  assert.equal(bucket.heads.includes(`${key}.json`), false);
});
