import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { WorkerEnv } from './env.ts';
import type { LedgerTransaction } from './ledger-storage.ts';
import type { TestGlobals, TestNamespace } from './test-types.ts';
import { RequestQuotaLedger } from './request-quota-ledger.ts';
import { fetchPaperPdfBytes } from './ai-explanation.ts';
import reportApi from './index.ts';

const PDF = '%PDF-1.7\n%test\n';
const SECRET = 'test-only-pdf-rate-limit-key-32-bytes';
const NATIVE = 'papertok-report-api.papertok-mugar123.workers.dev';

const MiB = 1024 * 1024;

function harness(t: TestContext, apis: Array<'Date' | 'setTimeout'> = ['Date']) {
  t.mock.timers.enable({ apis, now: new Date('2026-10-24T12:00:00Z') });
  const objects = new Map<string, ReturnType<typeof object>>();
  const requests: string[] = [];
  const upstream: string[] = [];
  let cached = false;
  let puts = 0;
  let respond = () => new Response(PDF, { headers: { 'content-type': 'application/pdf' } });
  function object() {
    const values = new Map<string, unknown>();
    let alarm: number | null = null;
    let pending = Promise.resolve();
    const transaction: LedgerTransaction = {
      get: <T>(key: string) => values.get(key) as T | undefined,
      put: (key, value) => values.set(key, value),
      delete: key => values.delete(key),
    };
    const ledger = new RequestQuotaLedger({ storage: {
      // Durable Object storage serializes conflicting transactions. The fixture
      // must do the same when requests reach it concurrently.
      transaction: <T>(callback: (tx: LedgerTransaction) => Promise<T>) => {
        const result = pending.then(() => callback(transaction));
        pending = result.then(() => undefined, () => undefined);
        return result;
      },
      getAlarm: async () => alarm,
      setAlarm: async value => { alarm = Number(value); },
      deleteAll: async () => values.clear(),
    } });
    return { ledger, values, alarm: () => alarm };
  }
  const namespace: TestNamespace = {
    idFromName: name => name,
    get: id => ({ fetch: async (url, init) => {
      const name = String(id);
      if (!objects.has(name)) objects.set(name, object());
      requests.push(String(init?.body));
      return objects.get(name)!.ledger.fetch(new Request(String(url), init));
    } }),
  };
  const env: WorkerEnv = {
    REQUEST_QUOTA_LEDGER: namespace as Env['REQUEST_QUOTA_LEDGER'],
    PDF_RATE_LIMIT_SECRET: SECRET,
  };
  const globals = globalThis as TestGlobals;
  const previousCaches = globals.caches;
  // workerd's FixedLengthStream, which Node lacks: a pass-through, so a relay
  // failure still reaches the reader's read.
  const fixedLength = Object.getOwnPropertyDescriptor(globalThis, 'FixedLengthStream');
  class TestFixedLengthStream extends TransformStream {
    constructor() { super(); }
  }
  Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: TestFixedLengthStream });
  globals.caches = { default: {
    match: async () => cached ? new Response(PDF, { headers: { 'content-type': 'application/pdf' } }) : undefined,
    put: async () => { puts += 1; },
  } };
  t.after(() => {
    if (previousCaches) globals.caches = previousCaches;
    else delete globals.caches;
    if (fixedLength) Object.defineProperty(globalThis, 'FixedLengthStream', fixedLength);
    else Reflect.deleteProperty(globalThis, 'FixedLengthStream');
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    upstream.push(String(input));
    return respond();
  });
  const ask = (ip = '192.0.2.1', host = 'api.papertok.app', options: RequestInit = {}) => reportApi.fetch(
    new Request(`https://${host}/pdf?url=${encodeURIComponent('https://arxiv.org/pdf/2601.00001')}`, {
      ...options, headers: { origin: 'https://papertok.app', 'cf-connecting-ip': ip, ...options.headers },
    }), env,
  );
  return {
    env, ask, objects, requests, upstream,
    cache: (value: boolean) => { cached = value; },
    source: (next: () => Response) => { respond = next; },
    puts: () => puts,
  };
}

test('a concurrent burst shares the IP allowance across domains and leaves quota for another reader', async t => {
  const h = harness(t);
  const responses = await Promise.all(Array.from({ length: 120 }, (_, i) => h.ask('192.0.2.1', i % 2 ? NATIVE : 'api.papertok.app')));
  assert.equal(responses.filter(response => response.status === 200).length, 30);
  assert.equal(responses.filter(response => response.status === 429).length, 90);
  assert.equal(h.upstream.length, 30);
  const refusal = responses.find(response => response.status === 429)!;
  assert.deepEqual(await refusal.json(), { code: 'PROVIDER_RATE_LIMITED' });
  assert.equal(refusal.headers.get('access-control-allow-origin'), 'https://papertok.app');
  assert.equal(refusal.headers.get('access-control-expose-headers'), 'retry-after');
  assert.equal(refusal.headers.get('retry-after'), '60');
  assert.equal(refusal.headers.get('cache-control'), 'no-store');
  assert.equal((await h.ask('192.0.2.2')).status, 200);
  assert.equal(h.upstream.length, 31);
  assert.equal(h.objects.get('pdf:2026-10-24T12:00')!.values.get('global'), 31);
});

test('cached PDFs count against the IP allowance without spending the upstream ceiling', async t => {
  const h = harness(t);
  h.cache(true);
  for (let i = 0; i < 30; i++) assert.equal((await h.ask()).status, 200);
  assert.equal((await h.ask()).status, 429);
  assert.equal(h.upstream.length, 0);
  // Nothing is counted for the object as a whole, so nothing is stored for it.
  assert.equal(h.objects.get('pdf:2026-10-24T12:00')!.values.has('global'), false);
  h.cache(false);
  assert.equal((await h.ask('192.0.2.2')).status, 200);
  assert.equal(h.upstream.length, 1);
});

test('the shared ceiling still refuses misses while allowing a different reader to use a cached PDF', async t => {
  const h = harness(t);
  const responses = await Promise.all(Array.from({ length: 150 }, (_, i) => h.ask(`192.0.2.${Math.floor(i / 30) + 1}`)));
  assert.equal(responses.filter(response => response.status === 200).length, 120);
  assert.equal(responses.filter(response => response.status === 429).length, 30);
  assert.equal(h.upstream.length, 120);
  h.cache(true);
  assert.equal((await h.ask('192.0.2.200')).status, 200);
  assert.equal(h.objects.get('pdf:2026-10-24T12:00')!.values.get('global'), 120);
});

test('IP identifiers change each minute, contain no address, and are deleted by the cleanup alarm', async t => {
  const h = harness(t);
  for (let i = 0; i < 30; i++) assert.equal((await h.ask()).status, 200);
  t.mock.timers.tick(59_000);
  const blocked = await h.ask();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '1');
  const first = h.objects.get('pdf:2026-10-24T12:00')!;
  assert.equal(first.alarm(), Date.parse('2026-10-24T12:02:00Z'));
  const firstSubject = [...first.values.keys()].find(key => key.startsWith('subject:'))!;
  assert.match(firstSubject, /^subject:[a-f0-9]{64}$/);
  t.mock.timers.tick(1_000);
  assert.equal((await h.ask('192.0.2.1', NATIVE)).status, 200);
  const next = h.objects.get('pdf:2026-10-24T12:01')!;
  const nextSubject = [...next.values.keys()].find(key => key.startsWith('subject:'))!;
  assert.notEqual(nextSubject, firstSubject);
  assert.equal(next.values.get('global'), 1);
  for (const request of h.requests) {
    assert.equal(request.includes('192.0.2.1'), false);
    assert.equal(request.includes(SECRET), false);
    assert.equal(request.includes('arxiv.org'), false);
  }
  t.mock.timers.tick(60_000);
  await first.ledger.alarm();
  assert.equal(first.values.size, 0);
  assert.equal(next.values.get('global'), 1);
});

test('equivalent IPv6 addresses and readers behind the same IP share an allowance', async t => {
  const h = harness(t);
  for (let i = 0; i < 30; i++) assert.equal((await h.ask('2001:db8::1')).status, 200);
  assert.equal((await h.ask('2001:0db8:0:0:0:0:0:1', NATIVE)).status, 429);
  // Another address of the same /64 is the same caller (ENG-225); another /64 is not.
  assert.equal((await h.ask('2001:db8::2', NATIVE)).status, 429);
  assert.equal((await h.ask('2001:db8:0:1::1', NATIVE)).status, 200);
});

test('missing identity, secret or ledger fails closed even for a cached PDF', async t => {
  const h = harness(t);
  h.cache(true);
  for (const ip of ['', 'not-an-ip', '999.0.0.1', '192.0.2.1, 192.0.2.2', '2001:broken::1']) {
    assert.equal((await h.ask(ip, NATIVE, { headers: { 'x-forwarded-for': '192.0.2.5' } })).status, 503);
  }
  for (const secret of [undefined, 'short']) {
    h.env.PDF_RATE_LIMIT_SECRET = secret;
    assert.equal((await h.ask()).status, 503);
  }
  h.env.PDF_RATE_LIMIT_SECRET = SECRET;
  delete h.env.REQUEST_QUOTA_LEDGER;
  assert.equal((await h.ask()).status, 503);
  assert.equal(h.requests.length, 0);
  assert.equal(h.upstream.length, 0);
});

test('preflight, rejected methods, bad origins and disallowed PDFs spend no quota', async t => {
  const h = harness(t);
  assert.equal((await h.ask('192.0.2.1', NATIVE, { method: 'OPTIONS' })).status, 204);
  assert.equal((await h.ask('192.0.2.1', NATIVE, { method: 'POST' })).status, 405);
  assert.equal((await h.ask('192.0.2.1', NATIVE, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await reportApi.fetch(new Request('https://api.papertok.app/pdf?url=https://evil.example/a.pdf', {
    headers: { origin: 'https://papertok.app', 'cf-connecting-ip': '192.0.2.1' },
  }), h.env)).status, 400);
  assert.equal(h.requests.length, 0);
  assert.equal(h.upstream.length, 0);
});

/**
 * A PDF body of `size` bytes, produced a mebibyte at a time as it is read, that
 * stops sending (without closing) once `stallAfter` bytes have gone out. With
 * `cancelNeverSettles`, a cancel is recorded but its promise never settles.
 */
function pdfBody(size: number, { stallAfter = Infinity, cancelNeverSettles = false } = {}) {
  const state = { cancelled: false, pulls: 0 };
  const chunk = new Uint8Array(MiB).fill(0x25);
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulls += 1;
      if (sent >= stallAfter) return new Promise<void>(() => {});
      if (sent >= size) {
        controller.close();
        return;
      }
      const next = chunk.subarray(0, Math.min(MiB, size - sent));
      sent += next.byteLength;
      controller.enqueue(next);
    },
    cancel() {
      state.cancelled = true;
      if (cancelNeverSettles) return new Promise<void>(() => {});
    },
  }, { highWaterMark: 0 });
  return { stream, state };
}

function pdfResponse(stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  return new Response(stream, { headers: { 'content-type': 'application/pdf', ...headers } });
}

/** A source that declares `declared` bytes and sends `size`. */
function declaring(declared: number, size = declared, options: { stallAfter?: number; cancelNeverSettles?: boolean } = {}) {
  const body = pdfBody(size, options);
  return { ...body, response: () => pdfResponse(body.stream, { 'content-length': String(declared) }) };
}

async function byteLength(response: Response) {
  const reader = response.body!.getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return total;
    total += value.byteLength;
  }
}

test('a PDF declared over 32 MiB is refused without reading it or caching the refusal', async t => {
  const h = harness(t);
  const source = declaring(40 * MiB);
  h.source(source.response);
  const response = await h.ask();
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'too_large' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(source.state.cancelled, true);
  assert.equal(h.puts(), 0);
});

test('up to 8 MiB is cached, over it streams uncached up to 32 MiB, and past that is refused', async t => {
  const h = harness(t);
  const cases = [
    { size: 8 * MiB, status: 200, puts: 1 },
    { size: 8 * MiB + 1, status: 200, puts: 1 },
    { size: 32 * MiB, status: 200, puts: 1 },
    { size: 32 * MiB + 1, status: 413, puts: 1 },
  ];
  for (const { size, status, puts } of cases) {
    h.source(declaring(size).response);
    const response = await h.ask();
    assert.equal(response.status, status, `${size} bytes`);
    if (status === 200) assert.equal(await byteLength(response), size);
    assert.equal(h.puts(), puts, `${size} bytes`);
  }
});

test('a 20 MiB PDF arrives whole, with the usual headers, and is not cached', async t => {
  const h = harness(t);
  h.source(declaring(20 * MiB).response);
  const response = await h.ask();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://papertok.app');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=3600, s-maxage=86400');
  assert.equal(await byteLength(response), 20 * MiB);
  assert.equal(h.puts(), 0);
});

function warnings(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  return lines;
}

/** The bytes a reader gets before its read fails, or null if the body ends. */
async function bytesBeforeFailure(response: Response) {
  const reader = response.body!.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return null;
      total += value.byteLength;
    }
  } catch {
    return total;
  }
}

test('a streamed PDF with more or fewer bytes than declared fails the read and logs why', async t => {
  const h = harness(t);
  const warned = warnings(t);
  const longer = declaring(9 * MiB, 10 * MiB);
  h.source(longer.response);
  // The declared length completes the download, so a reader must not get all of
  // it from a source that goes on sending.
  const delivered = await bytesBeforeFailure(await h.ask());
  assert.notEqual(delivered, null);
  assert.ok(delivered! < 9 * MiB, `${delivered} bytes delivered`);
  assert.equal(longer.state.cancelled, true);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /\blong\b/);
  h.source(declaring(9 * MiB, 8.5 * MiB).response);
  await assert.rejects(byteLength(await h.ask()));
  assert.equal(warned.length, 2);
  assert.match(warned[1], /\bshort\b/);
  // The line names the failure only: nothing about the paper or the reader.
  for (const line of warned) assert.doesNotMatch(line, /arxiv|192\.0\.2|papertok\.app/);
  assert.equal(h.puts(), 0);
});

test('a source that fails midway fails the read and logs why, its rejected cancel handled', async t => {
  const h = harness(t);
  const warned = warnings(t);
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.error(new Error('connection reset'));
        return;
      }
      sent = true;
      controller.enqueue(new Uint8Array(MiB));
    },
  }, { highWaterMark: 0 });
  h.source(() => pdfResponse(stream, { 'content-length': String(9 * MiB) }));
  await assert.rejects(byteLength(await h.ask()), /connection reset/);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /\bsource\b/);
  assert.equal(h.puts(), 0);
  // Cancelling a stream that has errored rejects. Node reports a rejection
  // left unhandled once the microtasks drain, so wait a turn for it here.
  await new Promise(resolve => setImmediate(resolve));
});

test('a streamed PDF whose source stops sending fails the read once the idle limit passes', async t => {
  const h = harness(t, ['Date', 'setTimeout']);
  const warned = warnings(t);
  const source = declaring(20 * MiB, 20 * MiB, { stallAfter: MiB });
  h.source(source.response);
  const response = await h.ask();
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).value?.byteLength, MiB);
  let settled = false;
  const next = reader.read().finally(() => { settled = true; });
  // The second pull is the one that stalls; the idle clock is running once it is asked.
  while (source.state.pulls < 2) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(9_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await assert.rejects(next);
  assert.equal(source.state.cancelled, true);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /\bstalled\b/);
  assert.equal(h.puts(), 0);
});

test('a stalled source whose cancel never settles still fails the read once the idle limit passes', async t => {
  const h = harness(t, ['Date', 'setTimeout']);
  const warned = warnings(t);
  const source = declaring(20 * MiB, 20 * MiB, { stallAfter: MiB, cancelNeverSettles: true });
  h.source(source.response);
  const reader = (await h.ask()).body!.getReader();
  assert.equal((await reader.read()).value?.byteLength, MiB);
  let outcome: 'value' | 'failed' | undefined;
  void reader.read().then(() => { outcome = 'value'; }, () => { outcome = 'failed'; });
  while (source.state.pulls < 2) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  for (let turn = 0; turn < 10 && !outcome; turn++) await new Promise(resolve => setImmediate(resolve));
  // Nothing else ends this response, so a read left waiting on the source's
  // cancel would keep pdf.js loading instead of showing the unavailable PDF.
  assert.equal(outcome, 'failed');
  assert.equal(source.state.cancelled, true);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /\bstalled\b/);
  assert.equal(h.puts(), 0);
});

test('a reader that cancels a streamed PDF cancels the source and logs nothing', async t => {
  const h = harness(t);
  const warned = warnings(t);
  // The source is waiting to send when the reader leaves, so the pending read
  // ends early: that is the reader going away, not a short body.
  const source = declaring(20 * MiB, 20 * MiB, { stallAfter: MiB });
  h.source(source.response);
  const reader = (await h.ask()).body!.getReader();
  await reader.read();
  // The reader asks for more itself, so the source is asked again however far
  // ahead anything between them reads.
  const pending = reader.read();
  while (source.state.pulls < 2) await new Promise(resolve => setImmediate(resolve));
  await reader.cancel();
  assert.deepEqual(await pending, { done: true, value: undefined });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(source.state.cancelled, true);
  assert.deepEqual(warned, []);
});

test('without a usable content-length the PDF is read into memory against the 8 MiB cap', async t => {
  const h = harness(t);
  const undeclared = pdfBody(9 * MiB);
  h.source(() => pdfResponse(undeclared.stream));
  let response = await h.ask();
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'too_large' });
  assert.equal(undeclared.state.cancelled, true);

  h.source(() => pdfResponse(pdfBody(MiB).stream));
  response = await h.ask();
  assert.equal(response.status, 200);
  assert.equal(await byteLength(response), MiB);
  assert.equal(h.puts(), 1);

  // A repeated header joins into a value that is not plain digits.
  h.source(() => pdfResponse(pdfBody(9 * MiB).stream, { 'content-length': `${9 * MiB}, ${9 * MiB}` }));
  response = await h.ask();
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'too_large' });
  assert.equal(h.puts(), 1);

  // A compressed response's length counts the bytes on the wire, not the PDF's.
  h.source(() => pdfResponse(pdfBody(9 * MiB).stream, { 'content-length': String(9 * MiB), 'content-encoding': 'gzip' }));
  response = await h.ask();
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'too_large' });
  assert.equal(h.puts(), 1);
});

test('a refusing source is unreachable and an HTML page is not a PDF', async t => {
  const h = harness(t);
  h.source(() => new Response('forbidden', { status: 403 }));
  let response = await h.ask();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'unreachable' });
  h.source(() => new Response('<html>Preparing to download', { headers: { 'content-type': 'text/html' } }));
  response = await h.ask();
  assert.equal(response.status, 415);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'not_pdf' });
  assert.equal(h.puts(), 0);
});

test('a partial answer is refused uncached, whatever length it declares', async t => {
  const h = harness(t);
  const part = pdfBody(9 * MiB);
  h.source(() => new Response(part.stream, { status: 206, headers: {
    'content-type': 'application/pdf',
    'content-length': String(9 * MiB),
    'content-range': `bytes 0-${9 * MiB - 1}/15000000`,
  } }));
  let response = await h.ask();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'unreachable' });
  assert.equal(part.state.cancelled, true);

  h.source(() => new Response(new Uint8Array(100), { status: 206, headers: {
    'content-type': 'application/pdf',
    'content-length': '100',
    'content-range': 'bytes 0-99/500',
  } }));
  response = await h.ask();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'unreachable' });
  assert.equal(h.puts(), 0);
});

test('a body read into memory that ends short of its declared length is not cached', async t => {
  const h = harness(t);
  h.source(() => pdfResponse(pdfBody(100).stream, { 'content-length': '200' }));
  const response = await h.ask();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'unreachable' });
  assert.equal(h.puts(), 0);
});

test('a PDF declared over 32 MiB is still refused as too large when cancelling its body fails', async t => {
  const h = harness(t);
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull() {},
    cancel() {
      cancelled = true;
      throw new Error('cancel failed');
    },
  });
  h.source(() => pdfResponse(stream, { 'content-length': String(33 * MiB) }));
  const response = await h.ask();
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { code: 'PDF_UNAVAILABLE', reason: 'too_large' });
  assert.equal(cancelled, true);
  // A rejected cancel left unhandled would surface here, under --unhandled-rejections=strict.
  await new Promise(resolve => setImmediate(resolve));
});

test('the AI routes still refuse a PDF declared over 8 MiB', async t => {
  const h = harness(t);
  h.source(declaring(8 * MiB + 1).response);
  assert.deepEqual(await fetchPaperPdfBytes('https://arxiv.org/pdf/2601.00001', 20_000), { bytes: null, reason: 'too_large' });
});
