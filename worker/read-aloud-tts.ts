import type { WorkerEnv } from './env.ts';
import { AIExplanationError, getDailyQuotaReset, sha256, verifyFirebaseAccount } from './ai-explanation.ts';
import { readBoundedJson } from './bounded-body.ts';
import type { QuotaReading, QuotaRequest } from './request-quota-ledger.ts';
import { claimRequestQuota, peekRequestQuota, releaseRequestQuota, reserveRequestQuota, unclaimRequestQuota } from './request-quota-ledger.ts';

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
/**
 * Giving a paragraph's lease back, the first time and its retries after an R2 error, each after
 * twice the wait before it: R2 takes about one write a second to a key, and a lease given back
 * just after it was taken is often refused for that alone.
 */
const LEASE_RELEASE_ATTEMPTS = 4;
const LEASE_RELEASE_RETRY_MS = 1_000;
/** A paper's slot for the day is being counted by another request: how often to look for its answer. */
const PAPER_POLL_MS = 250;
/**
 * When a paper's claim ends if the request holding it never gave it back. A claim is held only
 * while a request counts the paper or gives it back, a few calls to the ledger and never a
 * provider's call, and this outlasts a whole request's deadline. The claim is a lease in the
 * ledger with this expiry of its own: no alarm ends it sooner, and only its holder gives it back.
 */
const PAPER_CLAIM_MS = 60_000;
/**
 * The least time left on a give-back's claim for it to uncount the paper or return its slot. With
 * less, the claim may end before that step lands and another request may count the paper meanwhile,
 * so the give-back stops and keeps the paper counted: the reader loses a paper for the day, never
 * gains one.
 */
const PAPER_CLAIM_MARGIN_MS = 10_000;
/**
 * How long a request that found a just-stored ElevenLabs clip waits for its timings, which its
 * maker writes after the clip, with retries a second apart.
 */
const TIMINGS_WAIT_MS = 3_000;
/**
 * Writes of a paid clip or its timings, the first and its retries after an R2 error, a second apart:
 * R2 takes about one write a second to a key.
 */
const AUDIO_WRITE_ATTEMPTS = 3;
const AUDIO_WRITE_RETRY_MS = 1_000;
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

/**
 * A failure treated as not charged: the provider answered with a status outside 2xx before any
 * audio, or the call never left the Worker. Any other failure (a timeout, a cut-off or unreadable
 * answer, no answer at all) may have been charged, and the provider's day keeps the characters.
 */
class UnchargedFailure extends AIExplanationError {}

/** A provider call's headers; a key that cannot be sent in one (a line break inside it) stops the call before it leaves. */
function providerHeaders(init: Record<string, string>) {
  try {
    return new Headers(init);
  } catch {
    // The error's message may hold the header's value, the key, so it is neither logged nor passed on.
    throw new UnchargedFailure('AI_UNAVAILABLE', 502);
  }
}

function failure(response: Response, quotaExhausted: boolean) {
  if (quotaExhausted || response.status === 402) {
    return new UnchargedFailure('AI_QUOTA_EXHAUSTED', 429, 'AI_QUOTA_EXHAUSTED', { ...getDailyQuotaReset(), scope: 'provider' });
  }
  if (response.status === 429) return new UnchargedFailure('AI_BUSY', 429);
  if (response.status === 401 || response.status === 403) return new UnchargedFailure('AI_NOT_CONFIGURED', 503);
  return new UnchargedFailure('AI_UNAVAILABLE', 502);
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
      headers: providerHeaders({ 'xi-api-key': apiKey, 'content-type': 'application/json' }),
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
      headers: providerHeaders({ authorization: `Bearer ${apiKey}`, 'cartesia-version': '2026-08-14', 'content-type': 'application/json' }),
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
 * R2 refuses a write to a key written within about the last second (error 10058, HTTP 429). Such a
 * write was not made, and may be made again a moment later.
 */
function isThrottled(error: unknown) {
  return /\b(10058|429)\b|too many requests|concurrent request rate/i.test(String((error as Error)?.message ?? error));
}

/**
 * The one request allowed to make a paragraph: a lease in R2, `making/<hash>`, holding its
 * owner's random token and its own expiry. It is taken with a create-only write, or, once
 * expired or given back, with a write conditional on the etag that was read, so two requests
 * never both hold it. Giving it back is a write conditional on the etag this request wrote: a
 * lease another request has since taken is left alone. Returns null while another holds it, and
 * when R2 throttled the write: another request has just taken the lease or given it back.
 */
async function takeTurn(store: AudioStore, name: string) {
  const owner = crypto.randomUUID();
  let taken: R2Object | null;
  try {
    const held = await store.head(name);
    if (held && Number(held.customMetadata?.expiresAt) > Date.now()) return null;
    taken = await store.put(name, owner, {
      onlyIf: held ? { etagMatches: held.etag } : new Headers({ 'if-none-match': '*' }),
      customMetadata: { expiresAt: String(Date.now() + MAKING_LEASE_MS) },
    });
  } catch (error) {
    if (isThrottled(error)) return null;
    throw error;
  }
  if (!taken) return null;
  const { etag } = taken;
  return { release: () => giveBackTurn(store, name, owner, etag) };
}

/**
 * Gives a paragraph's lease back, retrying after an R2 error with a growing wait, so a throttled
 * write does not keep the paragraph from other requests for the lease's whole minute. Never throws.
 */
async function giveBackTurn(store: AudioStore, name: string, owner: string, etag: string) {
  for (let attempt = 0; attempt < LEASE_RELEASE_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(LEASE_RELEASE_RETRY_MS * 2 ** (attempt - 1));
    try {
      // Refused (null): the lease expired and another request took it, so it is left alone.
      await store.put(name, `${owner} released`, { onlyIf: { etagMatches: etag }, customMetadata: { expiresAt: '0' } });
      return;
    } catch (error) {
      console.error('Read-aloud turn not given back', error);
    }
  }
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
const userExhausted = () => new AIExplanationError('AI_QUOTA_EXHAUSTED', 429, 'AI_QUOTA_EXHAUSTED', { ...getDailyQuotaReset(), scope: 'user' });

/**
 * A call to the request ledger that answers an unreachable ledger (a thrown fetch or an unreadable
 * answer) as a refusal with a code, never a throw, so every step that spends a paid allowance
 * decides for itself what to give back.
 */
function askLedger<Ask extends QuotaRequest>(
  env: WorkerEnv,
  call: (namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null, request: Ask) => Promise<QuotaReading>,
  request: Ask,
): Promise<QuotaReading> {
  return call(env.REQUEST_QUOTA_LEDGER ?? null, request)
    .catch((): QuotaReading => ({ accepted: false, code: 'QUOTA_LEDGER_UNAVAILABLE' }));
}

/** A reader's characters of the day at one provider, `amount` of them for this paragraph. */
function charactersToday(env: WorkerEnv, provider: Provider, uid: string, day: string, amount: number) {
  return {
    periodKey: `tts:${provider.name}:${day}`,
    subject: `tts:${uid}`,
    subjectLimit: dailyLimit(env.TTS_DAILY_USER_CHARS, DEFAULT_USER_DAILY_CHARS),
    globalLimit: provider.dailyLimit(env),
    amount,
  };
}

/**
 * Ledger objects of one account, paper and day, each holding a single use: counted (the paper's
 * slot is committed; the name earlier versions used, so a paper either version counted is
 * counted for both), claimed (a request is counting it or giving it back now: a lease held by one
 * request's token, not a use), and made (some of its audio is made, or a request that found the
 * paper counted is making it).
 */
async function paperMarkers(uid: string, paperId: string, day: string) {
  const hash = await sha256(`${day}\n${uid}\n${paperId}`);
  const marker = (name: string) => ({ periodKey: `tts:${name}:${hash}`, subject: `tts:${name}`, subjectLimit: 1, globalLimit: 1 });
  return { counted: marker('paper'), claimed: marker('paper-claim'), made: marker('paper-made') };
}

/**
 * Refuses, without reserving anything, a paragraph the account could not be charged for: its paper
 * is not counted today and no paper is left, or the first provider asked lacks the reader's
 * characters for it. It runs before the paragraph's lease is taken, so a reader past either
 * allowance never writes the lease. The reservations made later still decide.
 *
 * A spent day with the paper uncounted can be a moment in another request for the same paper: one
 * that took the day's last slot and has not yet marked the paper counted, or one giving the paper
 * back that has uncounted it and not yet returned its slot. Both act under the paper's claim, so
 * while the claim is held this waits for the answer, and once it is free looks once more: the
 * claim is looked at after the day and the mark, so a request that held it then has answered.
 */
async function checkAllowance(env: WorkerEnv, account: { uid: string; unlimitedAI?: boolean }, paperId: string, length: number, day: string, deadline: number) {
  const provider = PROVIDERS.find(candidate => candidate.apiKey(env));
  if (!provider) throw new AIExplanationError('AI_NOT_CONFIGURED', 503);
  const characters = askLedger(env, peekRequestQuota, charactersToday(env, provider, account.uid, day, length));
  if (account.unlimitedAI) {
    const reading = await characters;
    if (reading.code) throw ledgerFailure(reading.code);
    if (!((reading.remaining ?? 0) >= length)) throw userExhausted();
    return;
  }
  const markers = await paperMarkers(account.uid, paperId, day);
  const peekPaper = () => Promise.all([
    askLedger(env, peekRequestQuota, papersToday(env, account.uid, day)),
    askLedger(env, peekRequestQuota, markers.counted),
  ]);
  const [reading, [papers, counted]] = await Promise.all([characters, peekPaper()]);
  const code = reading.code || papers.code || counted.code;
  if (code) throw ledgerFailure(code);
  if (!((reading.remaining ?? 0) >= length)) throw userExhausted();
  let open = counted.remaining === 0 || (papers.remaining ?? 0) > 0;
  let lookedAgain = false;
  while (!open) {
    const claim = await askLedger(env, peekRequestQuota, markers.claimed);
    if (claim.code) throw ledgerFailure(claim.code);
    if (claim.claimed) {
      // Not refused while the answer is still coming: the viewer asks again.
      if (deadline - Date.now() < SYNTHESIS_TIMEOUT_MS + PAPER_POLL_MS) throw new AIExplanationError('AI_BUSY', 429);
      await sleep(PAPER_POLL_MS);
    } else if (lookedAgain) {
      throw userExhausted();
    } else {
      lookedAgain = true;
    }
    const [papersNow, countedNow] = await peekPaper();
    const failed = papersNow.code || countedNow.code;
    if (failed) throw ledgerFailure(failed);
    open = countedNow.remaining === 0 || (papersNow.remaining ?? 0) > 0;
  }
}

/**
 * Takes one of the account's papers for the day before a provider is paid, the first time the
 * paper needs new audio; a paper already counted today passes. The paper is marked counted only
 * after its slot is taken from the account's day, under the paper's claim, which is given back as
 * soon as the paper is counted or refused: a request that finds the claim waits for that answer
 * instead of counting the paper a second time. The counted mark, a single use reserved only once
 * the slot is, is what keeps a paper from being read uncounted. Giving the paper back relies on
 * the claim too: between uncounting the paper and returning its slot, no other request may count
 * it, or the slot returned would be the other's. So the claim is a lease of this request's own,
 * with its own expiry: no ledger alarm ends it early, and a request whose claim has ended never
 * gives back another's. Returns how to give the paper back, which it does only while none of the
 * paper's audio is made or being made that day, so a paragraph that fails costs nothing and one
 * made by another request at the same time keeps the paper counted.
 */
async function takePaper(env: WorkerEnv, uid: string, paperId: string, day: string, deadline: number) {
  const markers = await paperMarkers(uid, paperId, day);
  const papers = papersToday(env, uid, day);
  const reserve = (request: QuotaRequest) => askLedger(env, reserveRequestQuota, request);
  const release = (request: QuotaRequest) => askLedger(env, releaseRequestQuota, request);
  const peek = (request: QuotaRequest) => askLedger(env, peekRequestQuota, request);
  const isCounted = async () => {
    const reading = await peek(markers.counted);
    if (reading.code) throw ledgerFailure(reading.code);
    return reading.remaining === 0;
  };
  const token = crypto.randomUUID();
  // A claim whose answer is lost may still be held, so it is given back like one that was taken.
  const unclaim = () => askLedger(env, unclaimRequestQuota, { ...markers.claimed, token });
  // `expiresAt` is the claim's own expiry in the ledger, which a holder checks before each step it takes under it.
  const claim = async () => {
    const expiresAt = Date.now() + PAPER_CLAIM_MS;
    const reading = await askLedger(env, claimRequestQuota, { ...markers.claimed, token, expiresAt });
    if (reading.code) await unclaim();
    return { ...reading, expiresAt };
  };
  const made = async () => { await reserve(markers.made); };
  const passed = { made, giveBack: async () => undefined };
  const wait = async () => {
    if (deadline - Date.now() < SYNTHESIS_TIMEOUT_MS + PAPER_POLL_MS) throw new AIExplanationError('AI_BUSY', 429);
    await sleep(PAPER_POLL_MS);
  };

  // Under the claim: the account's slot first, then the counted mark. True when this request counted the paper.
  const count = async () => {
    const slot = await reserve(papers);
    if (!slot.accepted) {
      // Unreachable, the slot may or may not have been taken. It is not given back: a release could return a slot another paper took.
      if (slot.code) throw ledgerFailure(slot.code);
      // Counted meanwhile by an earlier version, which marks a paper before counting it.
      if (await isCounted().catch(() => false)) return false;
      throw userExhausted();
    }
    const committed = await reserve(markers.counted);
    if (committed.accepted) return true;
    if (committed.code) {
      // The mark may have been committed with its answer lost. It is taken back, and the slot only once it is.
      if ((await release(markers.counted)).released) await release(papers);
      throw ledgerFailure(committed.code);
    }
    // Counted meanwhile by an earlier version: this slot is a second.
    await release(papers);
    return false;
  };

  for (;;) {
    if (await isCounted()) {
      // In use before a provider is paid, then looked at again: a give-back that uncounted the paper
      // before this mark finds the mark and counts the paper again, and one that uncounted it after
      // is seen here, so a paragraph is never paid for while its paper's slot is given back.
      const use = await reserve(markers.made);
      if (use.code) throw ledgerFailure(use.code);
      if (await isCounted()) return passed;
      await wait();
      continue;
    }
    const claimed = await claim();
    if (claimed.code) throw ledgerFailure(claimed.code);
    if (!claimed.accepted) {
      // Another request is counting this paper, or giving it back; its answer decides this one's too.
      await wait();
      continue;
    }
    let counted: boolean;
    try {
      counted = await count();
    } finally {
      await unclaim();
    }
    if (!counted) {
      await wait();
      continue;
    }
    return {
      made,
      giveBack: async () => {
        const before = await peek(markers.made);
        if (before.code || before.remaining === 0) return;
        // Under the claim, so a request arriving meanwhile waits rather than counting the paper again.
        const held = await claim();
        if (!held.accepted) return;
        // Each step is taken only with the claim held long enough for it to land: past its expiry,
        // another request may count the paper, and the slot returned would be that request's.
        const leased = () => held.expiresAt - Date.now() >= PAPER_CLAIM_MARGIN_MS;
        try {
          if (!leased()) return;
          // Not uncounted: the paper keeps its slot. With the answer lost, the mark may be gone, so it
          // is reserved again, which a mark still there refuses.
          const uncounted = await release(markers.counted);
          if (uncounted.code) await reserve(markers.counted);
          if (!uncounted.released) return;
          const after = await peek(markers.made);
          // A request marked the paper in use before it was uncounted, and goes on to pay: counted again
          // for it. Or the claim is ending: counted again with this request's slot, which is kept. A
          // request that counted the paper meanwhile keeps its own mark, and this reservation is refused.
          if (after.code || after.remaining === 0 || !leased()) {
            await reserve(markers.counted);
            return;
          }
          await release(papers);
        } finally {
          await unclaim();
        }
      },
    };
  }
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
  // `timingsDue`: a clip read from R2 whose maker said timings follow it, and they may not be written yet.
  const storedAudio = async (): Promise<(ReadAloudResult & { timingsDue?: boolean }) | null> => {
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
      // Its maker writes the timings within its own request, so a clip stored
      // longer ago than a lease lasts will never get them: serve it at once
      // rather than wait on every cold read for timings that failed to land.
      const uploaded = (object as { uploaded?: Date }).uploaded?.getTime();
      const timingsDue = object.customMetadata?.timings === '1' && (uploaded === undefined || Date.now() - uploaded < MAKING_LEASE_MS);
      return { body: fixedLength(body, object.size), size: object.size, type: 'audio/mpeg', key, ...(timingsDue ? { timingsDue } : {}) };
    }
    return null;
  };
  // Its maker writes an ElevenLabs clip's timings just after the clip; the viewer asks for them next,
  // so a clip found before they are written is answered once they are, or after a few seconds.
  const withTimings = async (found: NonNullable<Awaited<ReturnType<typeof storedAudio>>>, until = Number.POSITIVE_INFINITY) => {
    if (found.timingsDue) await timingsStored(store, found.key!, Math.min(until, Date.now() + TIMINGS_WAIT_MS));
    return found;
  };
  const stored = await storedAudio();
  if (stored) return withTimings(stored);
  if (payload?.storedOnly === true) throw new AIExplanationError('AI_AUDIO_NOT_STORED', 404);
  if (!paperId) throw new AIExplanationError('AI_INVALID_REQUEST', 400);

  const day = dayOf();
  const deadline = Date.now() + REQUEST_DEADLINE_MS;
  await checkAllowance(env, account, paperId, text.length, day, deadline);
  // One request at a time makes a paragraph: the one holding its lease, taken here and given
  // back when this request ends. Throttled by R2, the request waits and looks for the clip as
  // when another holds the lease.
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
    if (made) return withTimings(made, deadline);
  }
  // The work may outlive its reader (`keepAlive`), so it never opens a stream: it answers with the
  // clip it paid for, or null when the clip is already stored, which is then streamed below. A clip
  // beaten by another request's comes back marked, and is served only when the stored one cannot be.
  const work = (async (): Promise<(ReadAloudResult & { beaten?: boolean }) | null> => {
    try {
      // Stored between this request's look at the bucket and its turn.
      if (await storedKey()) return null;
      const paper = account.unlimitedAI ? null : await takePaper(env, account.uid, paperId, day, deadline);
      try {
        const { audio, alignment, key } = await synthesize(env, account.uid, text, keys, deadline);
        const stored = await storeClip(store, key, audio, Boolean(alignment));
        if (stored === 'own') {
          if (alignment) await storeTimings(store, key, alignment);
          const cache = cacheAudio(key, audio, audio.byteLength);
          if (keepAlive) keepAlive(cache);
          else await cache;
        }
        await paper?.made();
        // Beaten, the stored clip is streamed below. Not stored at all, the reader still hears what
        // was paid for, and the next listen makes it again rather than risk replacing another's clip.
        return { body: audio, type: 'audio/mpeg', key, ...(stored === 'beaten' ? { beaten: true } : {}) };
      } catch (error) {
        await paper?.giveBack().catch(() => undefined);
        throw error;
      }
    } finally {
      // Given back once the reader has its answer, with retries, when the runtime keeps the work alive.
      const released = turn.release();
      if (keepAlive) keepAlive(released);
      else await released;
    }
  })();
  keepAlive?.(work.catch(() => undefined));
  const made = await work;
  if (made && !made.beaten) return made;
  const served = await storedAudio();
  if (served) return withTimings(served, deadline);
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

async function bytesHash(bytes: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Stores a paid clip and says whose clip the key now holds: this request's (`own`), another's
 * (`beaten`), or none known (null, every attempt failed). Every write is create-only, retries too:
 * the first clip stored under a key is the only one, so every edge serves the same bytes, and only
 * its writer stores its timings. Each clip carries a SHA-256 of its bytes, so a write that is
 * refused, or that failed after R2 may have committed it, is settled by the clip stored: this
 * request's own when an earlier attempt of it committed with its answer lost, another's otherwise.
 * A clip whose timings this request writes next says so (`timings: '1'`), so a request that finds
 * it meanwhile waits for them.
 */
async function storeClip(store: AudioStore, key: string, audio: ArrayBuffer, timings: boolean): Promise<'own' | 'beaten' | null> {
  const digest = await bytesHash(audio);
  for (let attempt = 0; attempt < AUDIO_WRITE_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(AUDIO_WRITE_RETRY_MS);
    try {
      const written = await store.put(`${key}.mp3`, audio, {
        onlyIf: new Headers({ 'if-none-match': '*' }),
        httpMetadata: { contentType: 'audio/mpeg' },
        customMetadata: { sha256: digest, ...(timings ? { timings: '1' } : {}) },
      });
      if (written) return 'own';
    } catch (error) {
      logStorageError(error);
    }
    const stored = await store.head(`${key}.mp3`).catch(() => undefined);
    if (stored) return stored.customMetadata?.sha256 === digest ? 'own' : 'beaten';
  }
  return null;
}

/** Stores a clip's timings beside it, retrying after an R2 error; a clip whose timings all fail keeps its audio without them. */
async function storeTimings(store: AudioStore, key: string, alignment: Record<string, unknown>) {
  const body = JSON.stringify(alignment);
  for (let attempt = 0; attempt < AUDIO_WRITE_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(AUDIO_WRITE_RETRY_MS);
    try {
      await store.put(`${key}.json`, body, { httpMetadata: { contentType: 'application/json' } });
      return;
    } catch (error) {
      logStorageError(error);
    }
  }
}

/**
 * Waits until a clip's timings are stored, or `until` passes, looking every `MAKING_POLL_MS`. Never
 * throws: a clip whose timings never come is still served, without them.
 */
async function timingsStored(store: AudioStore, key: string, until: number) {
  for (;;) {
    // Each look is bounded by `until` too, so a stalled R2 head cannot hold
    // the reader past the request's deadline: the clip is served without them.
    const left = until - Date.now();
    if (left <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const found = await Promise.race([
      store.head(`${key}.json`).catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), left); }),
    ]).finally(() => clearTimeout(timer));
    if (found) return;
    if (Date.now() + MAKING_POLL_MS > until) return;
    await sleep(MAKING_POLL_MS);
  }
}

/** Asks each provider in order, within its day and the reader's allowance. */
async function synthesize(env: WorkerEnv, uid: string, text: string, keys: string[], deadline: number) {
  const day = dayOf();
  let refusal = new AIExplanationError('AI_NOT_CONFIGURED', 503);
  for (const [index, provider] of PROVIDERS.entries()) {
    const apiKey = provider.apiKey(env);
    const left = deadline - Date.now();
    if (!apiKey || left <= 0) continue;
    const ledgerRequest = charactersToday(env, provider, uid, day, text.length);
    const reservation = await askLedger(env, reserveRequestQuota, ledgerRequest);
    if (!reservation.accepted) {
      // Unreachable, the characters may or may not have been taken, and are not given back.
      if (reservation.code) throw ledgerFailure(reservation.code);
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
      // The reader always gets their characters back; the provider's day only for an uncharged failure.
      const uncharged = error instanceof UnchargedFailure;
      const release = await askLedger(env, releaseRequestQuota, uncharged ? ledgerRequest : { ...ledgerRequest, globalAmount: 0 });
      refusal = error instanceof AIExplanationError
        ? error
        : new AIExplanationError((error as Error)?.name === 'TimeoutError' ? 'AI_TIMEOUT' : 'AI_UNAVAILABLE', 502);
      const refunded = !release.released ? 'unconfirmed' : uncharged ? 'all' : 'reader';
      console.warn('Read-aloud provider failed', { provider: provider.name, code: refusal.code, refunded });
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
