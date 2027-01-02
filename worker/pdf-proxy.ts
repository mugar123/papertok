import type { WorkerEnv } from './env.ts';

import { fetchPaperPdfResponse } from './ai-explanation.ts';
import { readBoundedBytes } from './bounded-body.ts';
import { isAIReadablePdfUrl } from '../src/utils/ai-explanation-access.ts';
import { allowedOrigins, corsHeaders, json } from './http.ts';
import { callerSubject } from './caller-quota.ts';
import { serveCached } from './provider-runtime.ts';
import { reserveRequestQuota } from './request-quota-ledger.ts';

const DEFAULT_PDF_GLOBAL_MINUTE_LIMIT = 120;
// The in-app PDF viewer on a touch screen (src/components/pdf/pdf-pages.tsx)
// draws the pages itself with pdf.js, because a framed PDF is crippled on
// every touch platform. pdf.js needs the bytes, and arXiv and Europe PMC send
// no CORS headers, so the browser cannot read them directly: this route
// relays them. It is not an open proxy. Only the hosts the AI routes already
// read (`isAIReadablePdfUrl`) are accepted, every redirect is checked against
// the same list (`fetchPaperPdfResponse`), the body must be a PDF, the caller
// must be the app (Origin required, not optional), and an atomic per-IP and
// shared per-minute ceiling bounds what misses can cost the upstream hosts.
//
// Size decides how the body travels. Up to 8 MiB, or with no usable
// `content-length`, it is read into memory against that cap and kept at the
// edge for a day, so a hit costs nothing upstream; past the cap it is refused as
// too large. Between 8 and 32 MiB with a declared length it is streamed through
// and not cached: holding it in memory is what the cap is for. Over 32 MiB it is
// refused as too large. Only a declared length lets a response start before its
// size is known to be acceptable, and the streamed response declares that same
// length (`FixedLengthStream`): in workerd a body stream that fails ends a
// chunked response as if it were complete, and a declared length is what turns
// a source that sends more or fewer bytes, or stops, into an aborted download
// instead of a truncated PDF that looks whole.
const PDF_PROXY_FETCH_BUDGET_MS = 20_000;
const PDF_PROXY_IDLE_MS = 10_000;
const PDF_PROXY_MEMORY_MAX_BYTES = 8 * 1024 * 1024;
const PDF_PROXY_STREAM_MAX_BYTES = 32 * 1024 * 1024;
const PDF_PROXY_CACHE_SECONDS = 24 * 60 * 60;
const PDF_PROXY_FAILURE_STATUS = Object.freeze({ not_pdf: 415, too_large: 413, unreachable: 502 });

export async function handlePdfProxy(request: Request, env: WorkerEnv) {
  const origin = request.headers.get('origin') || '';
  if (!origin || !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
  const noStore = { ...corsHeaders(origin, env), 'cache-control': 'no-store' };
  if (request.method !== 'GET') {
    return json({ error: 'Method not allowed' }, 405, { ...noStore, allow: 'GET, OPTIONS' });
  }
  const raw = new URL(request.url).searchParams.get('url') || '';
  let target = '';
  try {
    target = raw.length <= 2_000 ? new URL(raw).toString() : '';
  } catch { /* an unparseable URL is refused below */ }
  if (!target || !isAIReadablePdfUrl(target)) {
    return json({ code: 'PDF_HOST_NOT_ALLOWED' }, 400, noStore);
  }

  const cacheKey = new Request(
    `https://papertok.internal/cache/pdf?url=${encodeURIComponent(target)}`,
    { method: 'GET' },
  );
  const cached = await caches.default.match(cacheKey);
  const now = Date.now();
  const minute = new Date(now).toISOString().slice(0, 16);
  const nextMinute = (Math.floor(now / 60_000) + 1) * 60_000;
  const subject = await callerSubject(request, env, `pdf:${minute}`);
  if (!subject) return json({ code: 'PDF_RATE_LIMIT_NOT_CONFIGURED' }, 503, noStore);
  const configuredLimit = Number.parseInt(env.PDF_GLOBAL_MINUTE_LIMIT || '', 10);
  const quota = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
    periodKey: `pdf:${minute}`,
    subject,
    subjectLimit: 30,
    globalLimit: Number.isFinite(configuredLimit)
      ? Math.max(1, Math.min(100_000, configuredLimit)) : DEFAULT_PDF_GLOBAL_MINUTE_LIMIT,
    globalAmount: cached ? 0 : 1,
    expiresAt: nextMinute + 60_000,
  });
  if (!quota.accepted) {
    return json({ code: quota.code ? 'PROVIDER_QUOTA_NOT_CONFIGURED' : 'PROVIDER_RATE_LIMITED' }, quota.code ? 503 : 429, {
      ...noStore,
      'retry-after': String(Math.ceil((nextMinute - now) / 1000)),
    });
  }
  if (cached) return serveCached(cached, origin, env);

  const unavailable = (reason: keyof typeof PDF_PROXY_FAILURE_STATUS) => (
    json({ code: 'PDF_UNAVAILABLE', reason }, PDF_PROXY_FAILURE_STATUS[reason], noStore)
  );
  const headers = {
    ...corsHeaders(origin, env),
    'content-type': 'application/pdf',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': `public, max-age=3600, s-maxage=${PDF_PROXY_CACHE_SECONDS}`,
  };
  // The budget covers the headers, and the whole body when it is read into
  // memory. A streamed body is bounded by its idle limit instead, so a healthy
  // download is not cut halfway.
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), PDF_PROXY_FETCH_BUDGET_MS);
  let bytes;
  let declared: number | null;
  try {
    const { response, reason } = await fetchPaperPdfResponse(target, controller.signal);
    if (!response) return unavailable(reason);
    // Cleanup only: a cancel that fails or never settles must not change or hold the answer.
    const discard = () => { void response.body?.cancel().catch(() => undefined); };
    // Only a whole PDF is relayed. The request asks for no range, so a 206 or any
    // other success but 200 is a part of the file, whatever its length says.
    if (response.status !== 200) {
      discard();
      return unavailable('unreachable');
    }
    declared = declaredLength(response.headers);
    if (declared !== null && declared > PDF_PROXY_STREAM_MAX_BYTES) {
      discard();
      return unavailable('too_large');
    }
    if (declared !== null && declared > PDF_PROXY_MEMORY_MAX_BYTES) {
      if (!response.body) return unavailable('unreachable');
      const { readable, writable } = new FixedLengthStream(declared);
      // pipeTo carries a failure of the relay to the readable side, which aborts the download.
      void relayExactly(response.body, declared).pipeTo(writable).catch(() => undefined);
      return new Response(readable, { status: 200, headers });
    }
    bytes = await readBoundedBytes(response, PDF_PROXY_MEMORY_MAX_BYTES);
  } catch {
    return unavailable('unreachable');
  } finally {
    clearTimeout(deadline);
  }
  if (!bytes) return unavailable('too_large');
  if (!bytes.length) return unavailable('unreachable');
  // A body whose length differs from the one it declared is not the PDF, and
  // the edge would keep it for a day.
  if (declared !== null && bytes.length !== declared) return unavailable('unreachable');
  const response = new Response(bytes, { status: 200, headers });
  await caches.default.put(cacheKey, response.clone());
  return response;
}

/**
 * The body length the source declares, or null when it gives none to trust: a
 * `content-length` that is not plain digits, or one of a compressed response,
 * which counts the bytes on the wire rather than the ones read here.
 */
function declaredLength(headers: Headers) {
  const length = headers.get('content-length') || '';
  return /^\d+$/.test(length) && !headers.has('content-encoding') ? Number(length) : null;
}

/**
 * The source's body, passed on as the reader asks for it, that errors instead
 * of closing unless exactly `declared` bytes arrived, and errors when the source
 * sends nothing for PDF_PROXY_IDLE_MS while the reader waits. The idle clock
 * runs only during a read from the source, so a reader that pauses is not
 * mistaken for a source that stalled. An error or a cancelled read cancels the
 * source. The error alone would not reach the reader: in workerd a failing
 * stream ends a chunked response cleanly, so the caller sends this through a
 * `FixedLengthStream` of the declared length, which aborts the download instead.
 * For the same reason the bytes that complete the declared length wait until
 * the source has ended: once they are out, the download is complete, and a
 * source that goes on sending could no longer be refused.
 * Each failure leaves one log line with its reason, since the response has
 * already gone out as a 200; a reader that goes away is not a failure and
 * leaves none.
 */
function relayExactly(source: ReadableStream<Uint8Array>, declared: number) {
  const reader = source.getReader();
  let received = 0;
  let cancelled = false;
  let failure: 'stalled' | 'short' | 'long' | 'source' = 'source';
  const read = async () => {
    let idle: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([reader.read(), new Promise<never>((_, reject) => {
        idle = setTimeout(() => {
          failure = 'stalled';
          reject(new Error('The PDF source stopped sending'));
        }, PDF_PROXY_IDLE_MS);
      })]);
    } finally {
      clearTimeout(idle);
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await read();
        // A cancelled reader ends the pending read as if the body were done.
        if (cancelled) return;
        if (done) {
          failure = 'short';
          throw new Error('The PDF source ended before its declared length');
        }
        received += value.byteLength;
        if (received < declared) {
          controller.enqueue(value);
          return;
        }
        if (received === declared && (await read()).done) {
          if (cancelled) return;
          controller.enqueue(value);
          controller.close();
          return;
        }
        if (cancelled) return;
        failure = 'long';
        throw new Error('The PDF source sent more than its declared length');
      } catch (error) {
        if (!cancelled) console.warn(`PDF relay stream failed (${failure})`);
        // Not awaited: a source whose cancel never settles would hold the
        // error back, and nothing else ends the download.
        void reader.cancel(error).catch(() => undefined);
        throw error;
      }
    },
    cancel: (reason) => {
      cancelled = true;
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}
