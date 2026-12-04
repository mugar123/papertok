import type { WorkerEnv } from './env.ts';
import { AIExplanationError, getDailyQuotaReset, sha256, verifyFirebaseAccount } from './ai-explanation.ts';
import { readBoundedJson } from './bounded-body.ts';
import { peekRequestQuota, releaseRequestQuota, reserveRequestQuota } from './request-quota-ledger.ts';

export const READ_ALOUD_PATH = '/tts/paragraph';
export const VOICE_PAPERS_PATH = '/tts/papers';

const MAX_REQUEST_BYTES = 12_000;
/** A paper's audio keys, about 70 bytes each, for the longest papers' few hundred paragraphs. */
const MAX_PAPERS_REQUEST_BYTES = 48_000;
const MAX_AUDIO_KEYS = 600;
export const MAX_PARAGRAPH_CHARS = 3_000;
/** One provider's call at most, and both together, inside the browser's 40 seconds. */
const SYNTHESIS_TIMEOUT_MS = 20_000;
const REQUEST_DEADLINE_MS = 34_000;
const DEFAULT_USER_DAILY_CHARS = 200_000;
/** New papers an account may have read in PaperTok's voice a day; a paper already counted, or stored, is free. */
const DEFAULT_USER_DAILY_PAPERS = 2;
const MAX_PAPER_ID_CHARS = 200;
/** Papers a feed asks about at once: a page of cards. */
const MAX_PAPERS_ASKED = 60;
/** How often a request waiting for another's audio of the same paragraph looks for it. */
const MAKING_POLL_MS = 1_000;
/**
 * How long a paragraph's turn lasts if the request holding it never gives it
 * back, counted from when that request took it. It outlasts a request's whole
 * deadline, so a turn is never taken from a request still making the paragraph.
 */
const MAKING_LEASE_MS = 60_000;
/** A paper's slot for the day is being counted by another request: how often to look for its answer. */
const PAPER_POLL_MS = 250;
/** When a paper's claim is cleared if the request counting it never finished. */
const PAPER_CLAIM_MS = 30_000;
/** Create-only writes of a paid clip, the first and its retries after an R2 error. */
const AUDIO_WRITE_ATTEMPTS = 3;
const AUDIO_WRITE_RETRY_MS = 100;
const sleep = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });

type Synthesis = { audio: ArrayBuffer; alignment: Record<string, unknown> | null };

type Provider = {
  name: 'elevenlabs' | 'cartesia';
  /** Everything that changes how a text sounds; the stored audio is named by it. */
  voice: string;
  apiKey: (env: WorkerEnv) => string | undefined;
  dailyLimit: (env: WorkerEnv) => number;
  synthesize: (text: string, apiKey: string, signal: AbortSignal) => Promise<Synthesis>;
};

function dailyLimit(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 1_000_000 ? parsed : fallback;
}

function failure(response: Response, quotaExhausted: boolean) {
  if (quotaExhausted || response.status === 402) {
    return new AIExplanationError('AI_QUOTA_EXHAUSTED', 429, 'AI_QUOTA_EXHAUSTED', { ...getDailyQuotaReset(), scope: 'provider' });
  }
  if (response.status === 429) return new AIExplanationError('AI_BUSY', 429);
  if (response.status === 401 || response.status === 403) return new AIExplanationError('AI_NOT_CONFIGURED', 503);
  return new AIExplanationError('AI_UNAVAILABLE', 502);
}

function alignmentOf(value: unknown) {
  const alignment = value as Record<string, unknown> | null | undefined;
  const lists = [alignment?.characters, alignment?.character_start_times_seconds, alignment?.character_end_times_seconds];
  const [characters] = lists;
  return alignment && Array.isArray(characters) && characters.length > 0
    && lists.every(list => Array.isArray(list) && list.length === characters.length)
    ? alignment
    : null;
}

const ELEVENLABS_MODEL = 'eleven_flash_v2_5';
const ELEVENLABS_VOICE = 'EXAVITQu4vr4xnSDxMaL';
const ELEVENLABS_FORMAT = 'mp3_44100_64';

const elevenLabs: Provider = {
  name: 'elevenlabs',
  voice: `${ELEVENLABS_MODEL}\n${ELEVENLABS_VOICE}\n${ELEVENLABS_FORMAT}`,
  apiKey: env => env.ELEVENLABS_API_KEY,
  dailyLimit: env => dailyLimit(env.TTS_DAILY_ELEVENLABS_CHARS, 88_000),
  async synthesize(text, apiKey, signal) {
    const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE}/with-timestamps?output_format=${ELEVENLABS_FORMAT}`, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ text, model_id: ELEVENLABS_MODEL, language_code: 'en' }),
      signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { detail?: { status?: unknown; code?: unknown } } | null;
      throw failure(response, body?.detail?.status === 'quota_exceeded' || body?.detail?.code === 'quota_exceeded');
    }
    const body = await response.json<{ audio_base64?: unknown; alignment?: unknown }>()
      .catch((error: unknown) => {
        throw (error as Error)?.name === 'TimeoutError' ? error : new AIExplanationError('AI_UNAVAILABLE', 502);
      });
    const decoded = typeof body.audio_base64 === 'string' ? atob(body.audio_base64) : '';
    if (!decoded.length) throw new AIExplanationError('AI_EMPTY_RESPONSE', 502);
    const audio = new Uint8Array(decoded.length);
    for (let index = 0; index < decoded.length; index++) audio[index] = decoded.charCodeAt(index);
    return { audio: audio.buffer, alignment: alignmentOf(body.alignment) };
  },
};

const CARTESIA_MODEL = 'sonic-3.6-2026-08-27';
const CARTESIA_VOICE = 'f786b574-daa5-4673-aa0c-cbe3e8534c02';
const CARTESIA_FORMAT = { container: 'mp3', sample_rate: 44_100, bit_rate: 64_000 };

const cartesia: Provider = {
  name: 'cartesia',
  voice: `${CARTESIA_MODEL}\n${CARTESIA_VOICE}\n${CARTESIA_FORMAT.bit_rate}`,
  apiKey: env => env.CARTESIA_API_KEY,
  dailyLimit: env => dailyLimit(env.TTS_DAILY_CARTESIA_CHARS, 258_000),
  async synthesize(text, apiKey, signal) {
    const response = await fetch('https://api.cartesia.ai/tts/bytes', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'cartesia-version': '2026-08-14', 'content-type': 'application/json' },
      body: JSON.stringify({
        model_id: CARTESIA_MODEL,
        transcript: text,
        voice: { mode: 'id', id: CARTESIA_VOICE },
        output_format: CARTESIA_FORMAT,
        language: 'en',
      }),
      signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error_code?: unknown } | null;
      throw failure(response, body?.error_code === 'quota_exceeded' || body?.error_code === 'plan_upgrade_required');
    }
    const audio = await response.arrayBuffer();
    if (audio.byteLength === 0) throw new AIExplanationError('AI_EMPTY_RESPONSE', 502);
    return { audio, alignment: null };
  },
};

/** In the order they are tried. */
const PROVIDERS = [cartesia, elevenLabs];
const VOICES = { elevenlabs: elevenLabs.voice, cartesia: cartesia.voice };

/** Where a provider's audio of this text is stored, without the extension. */
export function audioKey(provider: Provider['name'], text: string) {
  return sha256(`${VOICES[provider]}\n${text}`).then(hash => `tts/${hash}`);
}

/**
 * Where a paper whose every paragraph has stored audio is marked, by a hash of its id. The voices
 * are part of the name, so a change of voice, which makes new audio, takes the marks with it.
 */
const voicedKey = async (paperId: string) => `papers/${await sha256(Object.values(VOICES).join('\n'))}/${await sha256(paperId)}`;
const AUDIO_KEY = /^tts\/[0-9a-f]{64}$/;
/**
 * A clip is cached at the edge for an hour, not for good. No Worker code deletes audio: a clip
 * is deleted in R2 itself (dashboard, `wrangler r2 object delete`, a lifecycle rule), where no
 * Worker runs to clear the edge, and `caches.default.delete` would clear only the data center it
 * runs in. A deleted clip therefore stops being served everywhere within the hour, or sooner
 * with a zone purge of its `Cache-Tag` (`tts-audio-<hash>`) or Purge Everything.
 */
const CLIP_CACHE = 'public, max-age=3600';
const cacheRequest = (key: string) => new Request(`https://papertok.internal/cache/read-aloud/${key}`);
/**
 * Clips are cached under their own path: one an earlier version cached for a year under
 * `cacheRequest(key)` is never read, so it cannot outlive the clip in R2 by more than the hour.
 */
const clipCacheRequest =(key: string) => new Request(`https://papertok.internal/cache/read-aloud-clip/${key}`);
const clipCacheTags = (key: string) => `tts-audio,tts-audio-${key.slice('tts/'.length)}`;

type AudioStore = NonNullable<WorkerEnv['TTS_AUDIO']>;
type ReadAloudResult = { body: ArrayBuffer | ReadableStream; type: string; key?: string; size?: number };

function readCache(key: Request) {
  return caches.default.match(key).catch(() => undefined);
}

async function writeCache(key: Request, response: Response) {
  try {
    await caches.default.put(key, response);
  } catch {
    // R2 remains the source of truth when the edge cache is unavailable.
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => undefined);
  }
}

function fixedLength(body: ReadableStream, size: number) {
  const { readable, writable } = new FixedLengthStream(size);
  // pipeTo propagates failures to the readable side of the transform.
  void body.pipeTo(writable).catch(() => undefined);
  return readable;
}

function cacheAudio(key: string, body: ArrayBuffer | ReadableStream, size: number) {
  return writeCache(clipCacheRequest(key), new Response(body instanceof ArrayBuffer ? body : fixedLength(body, size), {
    headers: {
      'content-type': 'audio/mpeg',
      'content-length': String(size),
      'cache-control': CLIP_CACHE,
      'cache-tag': clipCacheTags(key),
    },
  }));
}

/**
 * The one request allowed to make a paragraph: a lease in R2, `making/<hash>`, holding its
 * owner's random token and its own expiry. It is taken with a create-only write, or, once
 * expired or given back, with a write conditional on the etag that was read, so two requests
 * never both hold it. Giving it back is a write conditional on the etag this request wrote: a
 * lease another request has since taken is left alone. Returns null while another holds it.
 */
async function takeTurn(store: AudioStore, name: string) {
  const owner = crypto.randomUUID();
  const held = await store.head(name);
  if (held && Number(held.customMetadata?.expiresAt) > Date.now()) return null;
  const taken = await store.put(name, owner, {
    onlyIf: held ? { etagMatches: held.etag } : new Headers({ 'if-none-match': '*' }),
    customMetadata: { expiresAt: String(Date.now() + MAKING_LEASE_MS) },
  });
  if (!taken) return null;
  return {
    release: () => store.put(name, `${owner} released`, {
      onlyIf: { etagMatches: taken.etag },
      customMetadata: { expiresAt: '0' },
    }),
  };
}

async function markedVoiced(store: AudioStore, mark: string) {
  const positive = cacheRequest(mark);
  if (await hasCachedMark(positive)) return true;
  // A lookup that races a mark write must not overwrite the positive answer.
  const negative = cacheRequest(`${mark}/missing`);
  if (await hasCachedMark(negative)) return false;
  const present = Boolean(await store.head(mark));
  await cacheMark(present ? positive : negative, present);
  return present;
}

async function hasCachedMark(key: Request) {
  const cached = await readCache(key);
  await cached?.body?.cancel().catch(() => undefined);
  return Boolean(cached);
}

/**
 * A mark is named by a paper's id, not by its content, so unlike a clip it is cached for a day
 * rather than for good: a mark removed from R2 stops being served within that day.
 */
function cacheMark(key: Request, present: boolean) {
  return writeCache(key, new Response(null, {
    headers: { 'cache-control': present ? 'public, max-age=86400' : 'public, max-age=300' },
  }));
}

const dayOf = (now = new Date()) => now.toISOString().slice(0, 10);

/** The account's count of new papers today, in the request ledger. */
function papersToday(env: WorkerEnv, uid: string, day: string) {
  return {
    periodKey: `tts:papers:${day}`,
    subject: `tts:papers:${uid}`,
    subjectLimit: dailyLimit(env.TTS_DAILY_USER_PAPERS, DEFAULT_USER_DAILY_PAPERS),
    globalLimit: 1_000_000,
  };
}

const ledgerFailure = (code: string) => new AIExplanationError(code === 'QUOTA_LEDGER_NOT_CONFIGURED' ? 'AI_NOT_CONFIGURED' : 'AI_UNAVAILABLE', 503);

/**
 * Ledger objects of one account, paper and day, each holding a single use: counted (the paper's
 * slot is committed; the name earlier versions used, so a paper either version counted is
 * counted for both), claimed (a request is counting it now), and made.
 */
async function paperMarkers(uid: string, paperId: string, day: string) {
  const hash = await sha256(`${day}\n${uid}\n${paperId}`);
  const marker = (name: string) => ({ periodKey: `tts:${name}:${hash}`, subject: `tts:${name}`, subjectLimit: 1, globalLimit: 1 });
  return { counted: marker('paper'), claimed: marker('paper-claim'), made: marker('paper-made') };
}

/**
 * Takes one of the account's papers for the day before a provider is paid, the first time the
 * paper needs new audio; a paper already counted today passes. The paper is marked counted only
 * after its slot is taken from the account's day: a request that finds another counting the same
 * paper (its claim) waits for that answer instead of passing, so a paper past the day's allowance
 * is never read while its count is checked. Returns how to give it back, which gives it back only
 * while none of the paper's audio has been made that day, so a paragraph that fails costs nothing
 * and one made by another request at the same time keeps the paper counted.
 */
async function takePaper(env: WorkerEnv, uid: string, paperId: string, day: string, deadline: number) {
  const ledger = env.REQUEST_QUOTA_LEDGER ?? null;
  const markers = await paperMarkers(uid, paperId, day);
  const papers = papersToday(env, uid, day);
  const made = async () => { await reserveRequestQuota(ledger, markers.made); };
  const passed = { made, giveBack: async () => undefined };
  const isCounted = async () => {
    const reading = await peekRequestQuota(ledger, markers.counted);
    if (reading.code) throw ledgerFailure(reading.code);
    return reading.remaining === 0;
  };
  for (;;) {
    if (await isCounted()) return passed;
    const claim = await reserveRequestQuota(ledger, { ...markers.claimed, expiresAt: Date.now() + PAPER_CLAIM_MS });
    if (claim.code) throw ledgerFailure(claim.code);
    if (claim.accepted) break;
    // Another request is counting this paper; its answer decides this one's too.
    if (deadline - Date.now() < SYNTHESIS_TIMEOUT_MS + PAPER_POLL_MS) throw new AIExplanationError('AI_BUSY', 429);
    await sleep(PAPER_POLL_MS);
  }
  const unclaim = () => releaseRequestQuota(ledger, markers.claimed).catch(() => undefined);
  const counted = await reserveRequestQuota(ledger, papers);
  if (!counted.accepted) {
    await unclaim();
    if (counted.code) throw ledgerFailure(counted.code);
    // Counted meanwhile by an earlier version, which marks a paper before counting it.
    if (await isCounted().catch(() => false)) return passed;
    throw new AIExplanationError('AI_QUOTA_EXHAUSTED', 429, 'AI_QUOTA_EXHAUSTED', { ...getDailyQuotaReset(), scope: 'user' });
  }
  const committed = await reserveRequestQuota(ledger, markers.counted);
  if (!committed.accepted) {
    // Either the ledger failed, or an earlier version counted the paper meanwhile: this count is a second.
    await releaseRequestQuota(ledger, papers).catch(() => undefined);
    await unclaim();
    if (committed.code) throw ledgerFailure(committed.code);
    return passed;
  }
  return {
    made,
    giveBack: async () => {
      const reading = await peekRequestQuota(ledger, markers.made);
      if (reading.code || reading.remaining === 0) return;
      // Uncounted first: a request arriving meanwhile finds the claim and waits rather than passing.
      await releaseRequestQuota(ledger, markers.counted);
      await releaseRequestQuota(ledger, papers);
      await unclaim();
    },
  };
}

/**
 * One paragraph of a paper's text as MP3. The text is the same for every
 * reader, so the audio is stored by a hash of the text and the voice that read
 * it, and synthesized at most once: a request that finds another making the
 * same paragraph waits for its audio instead of paying for a second copy, and
 * the request making it finishes even if its reader has left (`keepAlive`).
 * ElevenLabs' audio is stored with the time it speaks each character. Cartesia
 * reads first, and ElevenLabs reads when Cartesia cannot: its day's characters
 * spent, out of credits, busy, down or not configured. Each provider has its
 * own day of characters and its own allowance per reader; a reader past their
 * Cartesia allowance gets no ElevenLabs. `storedOnly` asks for stored audio
 * and nothing else, so a reader whose allowance or the providers' characters
 * ran out still gets every paragraph already made. New audio needs `paperId`:
 * the first new paragraph of a paper that day takes one of the account's
 * papers (`TTS_DAILY_USER_PAPERS`), unless the account's AI is unlimited.
 * The audio's name comes back in `key`, which the viewer hands to
 * `/tts/papers` to mark the paper as voiced. `timings` asks for the
 * stored timings of the audio the paragraph is served with instead, as JSON,
 * and never synthesizes.
 */
export async function handleReadAloud(request: Request, env: WorkerEnv, keepAlive?: (work: Promise<unknown>) => void): Promise<ReadAloudResult> {
  if (Number(request.headers.get('content-length') || 0) > MAX_REQUEST_BYTES) {
    throw new AIExplanationError('AI_REQUEST_TOO_LARGE', 413);
  }
  const account = await verifyFirebaseAccount(request, env);
  const payload = await readBoundedJson<{ text?: unknown; storedOnly?: unknown; timings?: unknown; paperId?: unknown }>(request, MAX_REQUEST_BYTES, {
    tooLarge: () => new AIExplanationError('AI_REQUEST_TOO_LARGE', 413),
    invalid: () => new AIExplanationError('AI_INVALID_REQUEST', 400),
  });
  const paperId = typeof payload?.paperId === 'string' ? payload.paperId.trim().slice(0, MAX_PAPER_ID_CHARS) : '';
  const store = env.TTS_AUDIO;
  if (!store) throw new AIExplanationError('AI_NOT_CONFIGURED', 503);
  const text = typeof payload?.text === 'string' ? payload.text.replace(/\0/g, '').replace(/\s+/g, ' ').trim() : '';
  if (!text) throw new AIExplanationError('AI_INVALID_REQUEST', 400);
  if (text.length > MAX_PARAGRAPH_CHARS) throw new AIExplanationError('AI_REQUEST_TOO_LARGE', 413);

  const keys = await Promise.all(PROVIDERS.map(provider => audioKey(provider.name, text)));
  const storedKey = async () => {
    for (const key of keys) {
      const cached = await readCache(clipCacheRequest(key));
      if (cached?.body) {
        await cached.body.cancel().catch(() => undefined);
        if (cachedLength(cached) !== null) return key;
      }
      if (await store.head(`${key}.mp3`)) return key;
    }
    return null;
  };
  // The audio served is the first stored in the providers' order, and timings
  // belong to that clip alone: another voice speaks the same words at other times.
  if (payload?.timings === true) {
    const served = await storedKey();
    const timings = served === null ? null : await store.get(`${served}.json`);
    if (!timings) throw new AIExplanationError('AI_TIMINGS_NOT_STORED', 404);
    return { body: await timings.arrayBuffer(), type: 'application/json' };
  }
  const storedAudio = async (): Promise<ReadAloudResult | null> => {
    for (const key of keys) {
      const cached = await readCache(clipCacheRequest(key));
      if (cached?.body) {
        const size = cachedLength(cached);
        if (size !== null) return { body: fixedLength(cached.body, size), size, type: 'audio/mpeg', key };
        await cached.body.cancel().catch(() => undefined);
      }
      const object = await store.get(`${key}.mp3`);
      if (!object) continue;
      let body = object.body;
      if (keepAlive) {
        const [client, edge] = body.tee();
        body = client;
        keepAlive(cacheAudio(key, edge, object.size));
      }
      return { body: fixedLength(body, object.size), size: object.size, type: 'audio/mpeg', key };
    }
    return null;
  };
  const stored = await storedAudio();
  if (stored) return stored;
  if (payload?.storedOnly === true) throw new AIExplanationError('AI_AUDIO_NOT_STORED', 404);
  if (!paperId) throw new AIExplanationError('AI_INVALID_REQUEST', 400);

  const deadline = Date.now() + REQUEST_DEADLINE_MS;
  // One request at a time makes a paragraph: the one holding its lease, taken here and given
  // back when this request ends.
  const lease = `making/${keys[0].slice('tts/'.length)}`;
  let turn: NonNullable<Awaited<ReturnType<typeof takeTurn>>>;
  for (;;) {
    const taken = await takeTurn(store, lease).catch((error: unknown) => {
      console.error('Read-aloud turn not taken', error);
      throw new AIExplanationError('AI_UNAVAILABLE', 503);
    });
    if (taken) {
      turn = taken;
      break;
    }
    // A request that waited takes the turn only with time left for a provider's call; the viewer asks again.
    if (deadline - Date.now() < SYNTHESIS_TIMEOUT_MS + MAKING_POLL_MS) throw new AIExplanationError('AI_BUSY', 429);
    await sleep(MAKING_POLL_MS);
    // A GET of a missing object costs what a HEAD does, and a hit brings the audio with it.
    const made = await storedAudio();
    if (made) return made;
  }
  // The work may outlive its reader (`keepAlive`), so it never opens a stream: it answers with the
  // clip it paid for, or null when the clip is already stored, which is then streamed below. A clip
  // beaten by another request's comes back marked, and is served only when the stored one cannot be.
  const work = (async (): Promise<(ReadAloudResult & { beaten?: boolean }) | null> => {
    try {
      // Stored between this request's look at the bucket and its turn.
      if (await storedKey()) return null;
      const paper = account.unlimitedAI ? null : await takePaper(env, account.uid, paperId, dayOf(), deadline);
      try {
        const { audio, alignment, key } = await synthesize(env, account.uid, text, keys, deadline);
        // Every write of a clip is create-only, retries too: the first clip stored under a key is
        // the only one, so every edge serves the same bytes, and only its writer stores timings.
        let saved = false;
        let beaten = false;
        for (let attempt = 0; attempt < AUDIO_WRITE_ATTEMPTS && !saved && !beaten; attempt++) {
          try {
            const written = await store.put(`${key}.mp3`, audio, {
              onlyIf: new Headers({ 'if-none-match': '*' }),
              httpMetadata: { contentType: 'audio/mpeg' },
            });
            // Refused: a clip is stored under this key, another request's or an earlier attempt's
            // whose answer was lost. Either way it is the one served, with its own timings.
            saved = Boolean(written);
            beaten = !written;
          } catch (error) {
            logStorageError(error);
            if (attempt + 1 < AUDIO_WRITE_ATTEMPTS) await sleep(AUDIO_WRITE_RETRY_MS);
          }
        }
        if (saved) {
          if (alignment) {
            await store.put(`${key}.json`, JSON.stringify(alignment), {
              httpMetadata: { contentType: 'application/json' },
            }).catch(logStorageError);
          }
          const cache = cacheAudio(key, audio, audio.byteLength);
          if (keepAlive) keepAlive(cache);
          else await cache;
        }
        await paper?.made().catch(() => undefined);
        // Beaten, the stored clip is streamed below. Not stored at all, the reader still hears what
        // was paid for, and the next listen makes it again rather than risk replacing another's clip.
        return { body: audio, type: 'audio/mpeg', key, ...(beaten ? { beaten } : {}) };
      } catch (error) {
        await paper?.giveBack().catch(() => undefined);
        throw error;
      }
    } finally {
      await turn.release().catch(() => undefined);
    }
  })();
  keepAlive?.(work.catch(() => undefined));
  const made = await work;
  if (made && !made.beaten) return made;
  const served = await storedAudio();
  if (served) return served;
  if (!made) throw new AIExplanationError('AI_UNAVAILABLE', 502);
  return { body: made.body, type: made.type, key: made.key };
}

/** A cached clip's byte length, or null when the header is missing or not a positive whole number. */
function cachedLength(cached: Response) {
  const raw = cached.headers.get('content-length') ?? '';
  const size = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(size) && size > 0 ? size : null;
}

function logStorageError(error: unknown) {
  console.error('Read-aloud audio not stored', error);
}

/** Asks each provider in order, within its day and the reader's allowance. */
async function synthesize(env: WorkerEnv, uid: string, text: string, keys: string[], deadline: number) {
  const day = dayOf();
  let refusal = new AIExplanationError('AI_NOT_CONFIGURED', 503);
  for (const [index, provider] of PROVIDERS.entries()) {
    const apiKey = provider.apiKey(env);
    const left = deadline - Date.now();
    if (!apiKey || left <= 0) continue;
    const ledgerRequest = {
      periodKey: `tts:${provider.name}:${day}`,
      subject: `tts:${uid}`,
      subjectLimit: dailyLimit(env.TTS_DAILY_USER_CHARS, DEFAULT_USER_DAILY_CHARS),
      globalLimit: provider.dailyLimit(env),
      amount: text.length,
    };
    const reservation = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER ?? null, ledgerRequest);
    if (!reservation.accepted) {
      if (reservation.code) {
        throw new AIExplanationError(reservation.code === 'QUOTA_LEDGER_NOT_CONFIGURED' ? 'AI_NOT_CONFIGURED' : 'AI_UNAVAILABLE', 503);
      }
      const exhausted = new AIExplanationError('AI_QUOTA_EXHAUSTED', 429, 'AI_QUOTA_EXHAUSTED', {
        ...getDailyQuotaReset(),
        scope: reservation.scope || 'global',
      });
      if (reservation.scope === 'user' && index === 0) throw exhausted;
      // A provider that failed for now (busy, down, slow) says more than a later one's spent day.
      if (refusal.code === 'AI_NOT_CONFIGURED' || refusal.code === 'AI_QUOTA_EXHAUSTED') refusal = exhausted;
      continue;
    }

    try {
      const clip = await provider.synthesize(text, apiKey, AbortSignal.timeout(Math.min(SYNTHESIS_TIMEOUT_MS, left)));
      return { ...clip, key: keys[index] };
    } catch (error) {
      await releaseRequestQuota(env.REQUEST_QUOTA_LEDGER ?? null, ledgerRequest).catch(() => undefined);
      refusal = error instanceof AIExplanationError
        ? error
        : new AIExplanationError((error as Error)?.name === 'TimeoutError' ? 'AI_TIMEOUT' : 'AI_UNAVAILABLE', 502);
      console.warn('Read-aloud provider failed', { provider: provider.name, code: refusal.code });
    }
  }
  throw refusal;
}

/**
 * The voice's day for an account and its feed's sign. `{ usage: true }` says how many new papers the
 * account has left today (`unlimited` when its AI is); with `paperId`, also whether that paper can
 * still be heard in PaperTok's voice without one (`paperOpen`): it was counted today, or all its
 * audio is stored. `{ paperId, voiced: true, audio }`, with the
 * name of every paragraph's audio the viewer was served, marks the paper as voiced once each of them
 * is in the bucket: the mark stands for audio made by Cartesia or ElevenLabs, never the browser's.
 * `{ papers }` names which of a page's papers are marked.
 */
export async function handleVoicePapers(request: Request, env: WorkerEnv) {
  if (Number(request.headers.get('content-length') || 0) > MAX_PAPERS_REQUEST_BYTES) {
    throw new AIExplanationError('AI_REQUEST_TOO_LARGE', 413);
  }
  const account = await verifyFirebaseAccount(request, env);
  const payload = await readBoundedJson<{ usage?: unknown; paperId?: unknown; voiced?: unknown; audio?: unknown; papers?: unknown }>(request, MAX_PAPERS_REQUEST_BYTES, {
    tooLarge: () => new AIExplanationError('AI_REQUEST_TOO_LARGE', 413),
    invalid: () => new AIExplanationError('AI_INVALID_REQUEST', 400),
  });
  if (payload?.usage === true) {
    if (account.unlimitedAI) return { unlimited: true };
    const day = dayOf();
    const ledger = env.REQUEST_QUOTA_LEDGER ?? null;
    const papers = papersToday(env, account.uid, day);
    const reading = await peekRequestQuota(ledger, papers);
    if (reading.code) throw ledgerFailure(reading.code);
    if (reading.remaining === undefined) throw new AIExplanationError('AI_UNAVAILABLE', 503);
    const usage = { papersLeft: reading.remaining, dailyPapers: papers.subjectLimit };
    const paperId = typeof payload.paperId === 'string' ? payload.paperId.trim() : '';
    if (!paperId || paperId.length > MAX_PAPER_ID_CHARS) return usage;
    const counted = await peekRequestQuota(ledger, (await paperMarkers(account.uid, paperId, day)).counted);
    if (counted.code) throw ledgerFailure(counted.code);
    const voiced = env.TTS_AUDIO ? await markedVoiced(env.TTS_AUDIO, await voicedKey(paperId)) : false;
    return { ...usage, paperOpen: counted.remaining === 0 || voiced };
  }
  const store = env.TTS_AUDIO;
  if (!store) throw new AIExplanationError('AI_NOT_CONFIGURED', 503);
  if (Array.isArray(payload?.papers)) {
    const ids = [...new Set(payload.papers.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= MAX_PAPER_ID_CHARS))].slice(0, MAX_PAPERS_ASKED);
    const found = await Promise.all(ids.map(async id => markedVoiced(store, await voicedKey(id))));
    return { voiced: ids.filter((_, index) => found[index]) };
  }
  const paperId = typeof payload?.paperId === 'string' ? payload.paperId.trim() : '';
  const audio = Array.isArray(payload?.audio) ? [...new Set(payload.audio)] : [];
  if (payload?.voiced !== true || !paperId || paperId.length > MAX_PAPER_ID_CHARS || audio.length === 0 || audio.length > MAX_AUDIO_KEYS
    || !audio.every((key): key is string => typeof key === 'string' && AUDIO_KEY.test(key))) {
    throw new AIExplanationError('AI_INVALID_REQUEST', 400);
  }
  const mark = await voicedKey(paperId);
  if (!await store.head(mark)) {
    const stored = await Promise.all(audio.map(key => store.head(`${key}.mp3`)));
    if (!stored.every(Boolean)) return { voiced: false };
    await store.put(mark, '');
  }
  await cacheMark(cacheRequest(mark), true);
  return { voiced: true };
}
