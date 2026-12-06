import type { LedgerStorage } from './ledger-storage.ts';
import type { WorkerEnv } from './env.ts';

export interface QuotaRequest {
  periodKey: string;
  subject: string;
  subjectLimit: number;
  globalLimit: number;
  amount?: number;
  // Cache hits count toward a caller's limit without spending upstream quota.
  globalAmount?: number;
  // Short-lived caller identifiers must not inherit the default three-day retention.
  expiresAt?: number;
  // The share of the global ceiling this request may fill, in percent; absent
  // is all of it. One day of OpenAlex budget serves requests that do not
  // matter equally, and the less important ones stop first (PAP-88).
  percent?: number;
  // The name these units are counted under (`tier.kind`), so the day can be
  // read back by what spent it.
  tally?: string;
  // `observe` only: what the provider reports is left, in the same units.
  remaining?: number;
  // A part of the subject's allowance that this request spends: a second
  // subject with its own limit, checked and counted in the same transaction
  // as the subject and the day, and given back with them.
  part?: QuotaPart;
  // A second part, checked, counted and given back like `part`: a reader's
  // OpenAlex miss names its address's minute as one and its day as the other.
  secondPart?: QuotaPart;
  // The subjects this request is counted apart from (`reserve`), or whose
  // rest of the day is reported (`peek`). A release or a reading that names
  // the same request ignores it.
  apartFrom?: QuotaRest;
  // `reserve` only: this reservation is a slot of an upstream beat
  // (`upstream-pace.ts`), and is accepted only with a send time.
  pace?: QuotaPace;
  // `claim` and `unclaim` only: the holder's own random token. A claim is a
  // lease on the subject, held by one token until it is given back or its own
  // `expiresAt` passes; only its holder can give it back, and the retention
  // sweep keeps it until then.
  token?: string;
}

// The send time is the earliest moment from `from` and the ledger's clock on
// that keeps `spacingMs` from every call this object recorded, before it or
// after it: a slot booked ahead does not push back a slot before it that is
// reserved later. It may fall after `by` only when it is the ledger's present
// moment (no wait at all). With `immediate`, only the present moment is
// accepted, and only up to `by`.
export interface QuotaPace {
  from: number;
  by: number;
  immediate?: boolean;
  spacingMs: number;
}

export interface QuotaPart {
  subject: string;
  limit: number;
}

// The rest of the day: everything the named subjects did not spend. A
// reservation counted apart from them is refused when that rest, with its own
// amount, would pass `percent` of the ceiling, whatever the subjects have
// spent or not yet. Every spender of the OpenAlex day but the paper harvest
// is counted this way, apart from the harvest's subjects, so together they
// cannot take the part of the day the harvest runs on (provider-runtime.ts).
export interface QuotaRest {
  percent: number;
  subjects: string[];
}

export interface QuotaTally {
  used: Record<string, number>;
  refused: Record<string, number>;
}

export interface QuotaObservation {
  ceiling: number;
  at: number;
}

export interface QuotaReading {
  accepted?: boolean;
  released?: boolean;
  code?: string;
  scope?: string;
  subjectUsage?: number;
  globalUsage?: number;
  remaining?: number;
  observed?: QuotaObservation;
  tally?: QuotaTally;
  // `peek` with `apartFrom`: the units spent by everything but its subjects.
  rest?: number;
  // A paced reservation's send time, on the ledger's clock, and the latest
  // moment its call may still go out. A caller that cannot send by `sendBy`
  // must not send at all.
  sendAt?: number;
  sendBy?: number;
  // The ledger's clock when it answered a paced reservation.
  present?: number;
  // `peek`: a claim on the subject is held, by any token, until `claimedUntil`.
  // `claim`: when the claim held (this request's or another's) ends.
  claimed?: boolean;
  claimedUntil?: number;
}

const LEDGER_ACTIONS = new Set<unknown>(['reserve', 'release', 'peek', 'observe', 'claim', 'unclaim']);
const CLAIM_ACTIONS = new Set<unknown>(['claim', 'unclaim']);
const MAX_SUBJECT_KEY_LENGTH = 96;
export const MAX_LIMIT = 1_000_000;
const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_EXPLICIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// A tally name comes from the Worker, never from a reader, but the object keeps
// every name in one value, so the number of names is bounded here too.
const TALLY_NAME = /^[a-z]{1,16}\.[a-z]{1,16}$/;
const MAX_TALLY_NAMES = 16;
const MAX_APART_SUBJECTS = 4;
const PACE_SENDS_KEY = 'pace:sends';
// Every live claim of the object, by subject key, in one value, so the
// retention sweep can keep them without listing the object's keys.
const CLAIMS_KEY = 'claims';
const MAX_CLAIMS = 16;
const CLAIM_TOKEN = /^[A-Za-z0-9-]{16,64}$/;
// How late after its send time, or after the answer left the ledger when that
// time had come, a paced call may still go out: the answer's way back, or a
// timer firing late. The ledger is placed beside the Worker
// (LEDGER_LOCATION_HINT), so its answers take milliseconds. The ledger keeps
// every call's whole window `spacingMs` from the others, and a caller past its
// window does not send (`upstream-pace.ts`).
export const PACE_ANSWER_ALLOWANCE_MS = 250;
// A recorded call goes out at some moment from its start to its end.
type PacedSend = [start: number, end: number];
type Claim = { token: string; until: number };

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function positiveInteger(value: unknown) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= MAX_LIMIT ? parsed : 0;
}

function safeSubjectKey(value: unknown) {
  const key = String(value || '').trim();
  return /^[a-f0-9]{64}$/.test(key) && key.length <= MAX_SUBJECT_KEY_LENGTH ? key : '';
}

// The optional fields: absent takes the default, and a value that is present
// but invalid makes the request malformed rather than falling back.
function optionalPercent(value: unknown) {
  if (value === undefined) return 100;
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 100 ? value as number : 0;
}

function optionalTally(value: unknown) {
  if (value === undefined) return '';
  return typeof value === 'string' && TALLY_NAME.test(value) ? value : null;
}

function optionalRemaining(value: unknown) {
  if (value === undefined) return undefined;
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_LIMIT ? value as number : null;
}

function optionalRest(value: unknown) {
  if (value === undefined) return undefined;
  const { percent, subjectKeys } = (value ?? {}) as { percent?: unknown; subjectKeys?: unknown };
  if (percent === undefined || !optionalPercent(percent) || !Array.isArray(subjectKeys)
    || subjectKeys.length === 0 || subjectKeys.length > MAX_APART_SUBJECTS) return null;
  const keys = (subjectKeys as unknown[]).map(safeSubjectKey);
  // A key named twice would be taken off the day twice.
  return keys.every(Boolean) && new Set(keys).size === keys.length ? { percent: percent as number, subjectKeys: keys } : null;
}

function optionalPace(value: unknown): QuotaPace | undefined | null {
  if (value === undefined) return undefined;
  const { from, by, immediate, spacingMs } = (value ?? {}) as Partial<Record<keyof QuotaPace, unknown>>;
  return Number.isSafeInteger(from) && Number.isSafeInteger(by)
    && (immediate === undefined || typeof immediate === 'boolean')
    && Number.isInteger(spacingMs) && (spacingMs as number) > 0 && (spacingMs as number) <= 60_000
    ? { from: from as number, by: by as number, immediate: immediate === true, spacingMs: spacingMs as number }
    : null;
}

function storedSends(value: unknown, after: number) {
  return (Array.isArray(value) ? value as unknown[] : []).filter((send): send is PacedSend => Array.isArray(send)
    && Number.isFinite(send[0]) && Number.isFinite(send[1]) && send[0] <= send[1] && send[1] > after);
}

// The earliest window from `earliest` on that keeps `spacingMs` from every
// recorded one. The call goes out at `sendAt`, or on the answer's arrival when
// that time has come by then, so the window runs from `sendAt` to
// PACE_ANSWER_ALLOWANCE_MS after the later of `sendAt` and `present`, cut
// short by a call recorded after it. The earliest start is `earliest` itself
// or `spacingMs` after a recorded window's end.
function pacedSend(sends: PacedSend[], earliest: number, present: number, spacingMs: number) {
  const candidates = [earliest, ...sends.map(([, end]) => end + spacingMs).filter(time => time > earliest)].sort((a, b) => a - b);
  for (const sendAt of candidates) {
    const after = sends.filter(([, end]) => sendAt < end + spacingMs);
    const sendBy = Math.min(Math.max(sendAt, present) + PACE_ANSWER_ALLOWANCE_MS, ...after.map(([start]) => start - spacingMs));
    if (sendBy >= Math.max(sendAt, present)) return { sendAt, sendBy };
  }
  // The last candidate is after every recorded window, so the loop returns.
  throw new Error('unreachable');
}

// The claims still held at `now`; an expired one is anyone's to take.
function liveClaims(value: unknown, now: number) {
  const claims: Record<string, Claim> = {};
  for (const [key, claim] of Object.entries((value ?? {}) as Record<string, Partial<Claim>>)) {
    if (typeof claim?.token === 'string' && Number.isFinite(claim.until) && claim.until! > now) {
      claims[key] = { token: claim.token, until: claim.until! };
    }
  }
  return claims;
}

function storedTally(value: unknown): QuotaTally {
  const tally = value as Partial<QuotaTally> | undefined;
  return { used: { ...tally?.used }, refused: { ...tally?.refused } };
}

// A new name past the bound is left uncounted rather than refused: the tally
// reports the day, it does not decide it.
function addToTally(counts: Record<string, number>, name: string, amount: number) {
  if (!(name in counts) && Object.keys(counts).length >= MAX_TALLY_NAMES) return;
  counts[name] = Math.max(0, (counts[name] || 0) + amount);
}

function storedObservation(value: unknown): QuotaObservation | null {
  const observed = value as Partial<QuotaObservation> | undefined;
  return Number.isInteger(observed?.ceiling) && Number.isFinite(observed?.at)
    ? { ceiling: observed!.ceiling!, at: observed!.at! }
    : null;
}

export class RequestQuotaLedger {
  declare state: { storage: LedgerStorage & Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm' | 'deleteAll'> };

  constructor(state: { storage: LedgerStorage & Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm' | 'deleteAll'> }) {
    this.state = state;
  }

  async fetch(request: Request) {
    if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED' }, 405);
    const payload = await request.json<Record<string, unknown>>().catch(() => null);
    const subjectKey = safeSubjectKey(payload?.subjectKey);
    const subjectLimit = positiveInteger(payload?.subjectLimit);
    const globalLimit = positiveInteger(payload?.globalLimit);
    const action = payload?.action;
    // A caller that is about to spend several units of a billed allowance has to
    // be able to say so in one round trip: reserving one at a time either costs
    // N trips to this object or, worse, lets the ledger accept the first unit of
    // a request whose remaining units it would have refused. Absent means one,
    // which is what every caller written before this asked for.
    const amount = payload?.amount === undefined ? 1 : positiveInteger(payload.amount);
    const globalAmount = payload?.globalAmount === undefined ? amount
      : payload.globalAmount === 0 ? 0 : positiveInteger(payload.globalAmount);
    const expiresAt = payload?.expiresAt;
    const percent = optionalPercent(payload?.percent);
    const tallyName = optionalTally(payload?.tally);
    const reportedRemaining = optionalRemaining(payload?.remaining);
    const hasPart = payload?.partKey !== undefined || payload?.partLimit !== undefined;
    const partKey = hasPart ? safeSubjectKey(payload?.partKey) : '';
    const partLimit = hasPart ? positiveInteger(payload?.partLimit) : 0;
    const hasSecondPart = payload?.secondPartKey !== undefined || payload?.secondPartLimit !== undefined;
    const secondPartKey = hasSecondPart ? safeSubjectKey(payload?.secondPartKey) : '';
    const secondPartLimit = hasSecondPart ? positiveInteger(payload?.secondPartLimit) : 0;
    const apartFrom = optionalRest(payload?.apartFrom);
    const pace = optionalPace(payload?.pace);
    const token = payload?.token;
    const claiming = CLAIM_ACTIONS.has(action);
    if ((claiming ? typeof token !== 'string' || !CLAIM_TOKEN.test(token) : token !== undefined)
      || (action === 'claim' && expiresAt === undefined)) {
      return json({ code: 'INVALID_REQUEST' }, 400);
    }
    if (!LEDGER_ACTIONS.has(action) || !subjectKey || !subjectLimit || !globalLimit || !amount
      || !percent || tallyName === null || reportedRemaining === null || pace === null
      || (pace && action !== 'reserve')
      || (payload?.globalAmount !== undefined && payload.globalAmount !== 0 && !globalAmount)
      || (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt)
        || Number(expiresAt) <= Date.now() || Number(expiresAt) > Date.now() + MAX_EXPLICIT_RETENTION_MS))
      || (action === 'observe' && reportedRemaining === undefined)
      || (hasPart && (!partKey || !partLimit)) || (hasSecondPart && (!secondPartKey || !secondPartLimit))
      || apartFrom === null) {
      return json({ code: 'INVALID_REQUEST' }, 400);
    }

    // The deletion is scheduled before anything is written, never after: a
    // counter derived from an address or an account must not be stored in an
    // object that has no alarm. If scheduling fails, this throws with nothing
    // written, and each caller does what it does when the ledger cannot be
    // reached. An alarm on an object the transaction then leaves empty clears
    // nothing.
    const alarm = await this.state.storage.getAlarm();
    const cleanupAt = expiresAt === undefined ? Date.now() + RETENTION_MS : Number(expiresAt);
    if (alarm === null || cleanupAt < alarm) await this.state.storage.setAlarm(cleanupAt);

    let peekClaim: Pick<QuotaReading, 'claimed' | 'claimedUntil'> = {};
    const result = await this.state.storage.transaction(async (transaction): Promise<QuotaReading> => {
      const subjectStorageKey = `subject:${subjectKey}`;
      const partStorageKey = `subject:${partKey}`;
      const secondPartStorageKey = `subject:${secondPartKey}`;
      // A claim is a lease of its own, apart from every counter: taken by one
      // token while no other holds it, renewed by that token, given back only
      // by it.
      if (claiming || action === 'peek') {
        const claims = liveClaims(await transaction.get(CLAIMS_KEY), Date.now());
        const held = claims[subjectKey];
        if (action === 'claim') {
          if (held && held.token !== token) return { accepted: false, scope: 'claim', claimedUntil: held.until };
          if (!held && Object.keys(claims).length >= MAX_CLAIMS) return { accepted: false, scope: 'claim' };
          claims[subjectKey] = { token: token as string, until: Number(expiresAt) };
          await transaction.put(CLAIMS_KEY, claims);
          return { accepted: true, claimedUntil: Number(expiresAt) };
        }
        if (action === 'unclaim') {
          if (!held || held.token !== token) return { released: false };
          delete claims[subjectKey];
          await (Object.keys(claims).length ? transaction.put(CLAIMS_KEY, claims) : transaction.delete(CLAIMS_KEY));
          return { released: true };
        }
        if (held) peekClaim = { claimed: true, claimedUntil: held.until };
      }

      const [subjectValue, globalValue, observedValue, tallyValue, partValue, secondPartValue, apartValues, sendsValue] = await Promise.all([
        transaction.get(subjectStorageKey),
        transaction.get('global'),
        transaction.get('observed'),
        transaction.get('tally'),
        partKey ? transaction.get(partStorageKey) : undefined,
        secondPartKey ? transaction.get(secondPartStorageKey) : undefined,
        // Read only where the rest is checked or reported.
        Promise.all(((action === 'reserve' || action === 'peek') && apartFrom ? apartFrom.subjectKeys : []).map(key => transaction.get(`subject:${key}`))),
        pace ? transaction.get(PACE_SENDS_KEY) : undefined,
      ]);
      const subjectUsage = Math.max(0, Number(subjectValue) || 0);
      const globalUsage = Math.max(0, Number(globalValue) || 0);
      const partUsage = Math.max(0, Number(partValue) || 0);
      const secondPartUsage = Math.max(0, Number(secondPartValue) || 0);
      const rest = Math.max(0, apartValues.reduce<number>((units, value) => units - Math.max(0, Number(value) || 0), globalUsage));
      const observed = storedObservation(observedValue);
      const tally = storedTally(tallyValue);

      // Reading the allowance must not spend it. The reader shows how many uses
      // are left before you commit one, and a peek that reserved would make the
      // number wrong by the act of looking at it. The observation and the tally
      // are reported only by the objects that have them.
      if (action === 'peek') {
        return {
          accepted: true,
          subjectUsage,
          globalUsage,
          remaining: Math.max(0, subjectLimit - subjectUsage),
          ...(observed ? { observed } : {}),
          ...(tallyValue === undefined ? {} : { tally }),
          ...(apartFrom ? { rest } : {}),
          ...peekClaim,
        };
      }

      // What the provider says is left, added to what is already counted, is
      // the most the day can still spend. The latest reading replaces the one
      // before: a low reading closes the day early, and credit added upstream
      // reopens it at the next reading.
      if (action === 'observe') {
        const reading = { ceiling: globalUsage + reportedRemaining!, at: Date.now() };
        await transaction.put('observed', reading);
        return { observed: reading, globalUsage };
      }

      if (action === 'release') {
        // Nothing was delivered, so the use goes back -- as much of it as was
        // taken, which is why this reads `amount` too: giving one unit back to a
        // caller that reserved nine would leak eight of them every time. The floor
        // is what keeps a repeated release from minting quota that was never
        // reserved.
        const releasedSubjectUsage = Math.max(0, subjectUsage - amount);
        const releasedGlobalUsage = Math.max(0, globalUsage - globalAmount);
        if (tallyName) addToTally(tally.used, tallyName, -amount);
        await Promise.all([
          transaction.put(subjectStorageKey, releasedSubjectUsage),
          globalAmount > 0 ? transaction.put('global', releasedGlobalUsage) : undefined,
          tallyName ? transaction.put('tally', tally) : undefined,
          partKey ? transaction.put(partStorageKey, Math.max(0, partUsage - amount)) : undefined,
          secondPartKey ? transaction.put(secondPartStorageKey, Math.max(0, secondPartUsage - amount)) : undefined,
        ]);
        return {
          released: true,
          subjectUsage: releasedSubjectUsage,
          globalUsage: releasedGlobalUsage,
          remaining: Math.max(0, subjectLimit - releasedSubjectUsage),
        };
      }

      // `usage + amount > limit` rather than `usage >= limit`: with an amount of
      // one the two are the same condition, and with more than one it is the only
      // one that refuses a reservation the allowance cannot actually cover.
      // The global check is against this request's share of the ceiling, and
      // the whole day's usage counts against it, whoever spent it.
      const ceiling = observed ? Math.min(globalLimit, observed.ceiling) : globalLimit;
      const limit = Math.floor(ceiling * percent / 100);
      // The rest of the day refuses as the day's share does: to the request,
      // the day is closed.
      const restHasRoom = !apartFrom || rest + globalAmount <= Math.floor(ceiling * apartFrom.percent / 100);
      const scope = subjectUsage + amount > subjectLimit
        ? 'user'
        : partKey && partUsage + amount > partLimit
          ? 'part'
          : secondPartKey && secondPartUsage + amount > secondPartLimit
            ? 'second-part'
            : globalAmount > 0 && (globalUsage + globalAmount > limit || !restHasRoom) ? 'global' : '';
      // Only the day's share refusing is tallied: a subject's refusal (for
      // OpenAlex, the minute's ceiling) is a burst rather than a closed tier,
      // and counting it would add a write here exactly when the object is
      // busiest.
      if (scope) {
        if (tallyName && scope === 'global') {
          addToTally(tally.refused, tallyName, amount);
          await transaction.put('tally', tally);
        }
        return { accepted: false, scope, subjectUsage, globalUsage };
      }

      // Read here, inside the transaction that records it, so slots reserved in
      // any order still get windows `spacingMs` apart. A window that ended
      // more than `spacingMs` ago can no longer constrain one, so it is dropped.
      // `present` goes back with the times, so the caller can read them as
      // offsets from the moment the ledger answered rather than against a clock
      // of its own that may run ahead of this one.
      let paced: { sendAt: number; sendBy: number; present: number } | undefined;
      let sends: PacedSend[] = [];
      if (pace) {
        const present = Date.now();
        sends = storedSends(sendsValue, present - pace.spacingMs);
        paced = { ...pacedSend(sends, Math.max(pace.from, present), present, pace.spacingMs), present };
        // A refusal says when the slot could have gone out.
        if (paced.sendAt > present ? paced.sendAt > pace.by || pace.immediate : pace.immediate && present > pace.by) {
          return { accepted: false, scope: 'pace', subjectUsage, globalUsage, sendAt: paced.sendAt, present };
        }
        sends = [...sends, [paced.sendAt, paced.sendBy] as PacedSend].sort((a, b) => a[0] - b[0]);
      }

      const nextSubjectUsage = subjectUsage + amount;
      const nextGlobalUsage = globalUsage + globalAmount;
      if (tallyName) addToTally(tally.used, tallyName, amount);
      await Promise.all([
        transaction.put(subjectStorageKey, nextSubjectUsage),
        // A caller-only reservation counts nothing for the object as a whole.
        globalAmount > 0 ? transaction.put('global', nextGlobalUsage) : undefined,
        tallyName ? transaction.put('tally', tally) : undefined,
        partKey ? transaction.put(partStorageKey, partUsage + amount) : undefined,
        secondPartKey ? transaction.put(secondPartStorageKey, secondPartUsage + amount) : undefined,
        paced ? transaction.put(PACE_SENDS_KEY, sends) : undefined,
      ]);
      return {
        accepted: true,
        subjectUsage: nextSubjectUsage,
        globalUsage: nextGlobalUsage,
        remaining: Math.max(0, subjectLimit - nextSubjectUsage),
        ...paced,
      };
    });
    return json(result);
  }

  // The send times outlive the retention sweep: cleared, the next slot could
  // go out less than `spacingMs` from a call sent or booked beside it. So does
  // a claim still held: an alarm set by an earlier, shorter claim or counter
  // must not end a later claim before its own expiry, or a second request
  // could take it while its holder still acts under it. A kept claim holds
  // only a random token and its expiry, and the sweep is scheduled again for
  // when the last of them ends; if that fails, the alarm throws and the
  // runtime runs it again.
  async alarm() {
    const [sends, claimsValue] = await this.state.storage.transaction(async transaction => Promise.all([
      transaction.get(PACE_SENDS_KEY),
      transaction.get(CLAIMS_KEY),
    ]));
    const claims = liveClaims(claimsValue, Date.now());
    const lastClaim = Math.max(0, ...Object.values(claims).map(claim => claim.until));
    await this.state.storage.deleteAll();
    if (sends !== undefined || lastClaim) {
      await this.state.storage.transaction(async transaction => {
        await Promise.all([
          sends === undefined ? undefined : transaction.put(PACE_SENDS_KEY, sends),
          lastClaim ? transaction.put(CLAIMS_KEY, claims) : undefined,
        ]);
      });
    }
    if (lastClaim) await this.state.storage.setAlarm(lastClaim);
  }
}

async function sha256(value: unknown) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// A ledger object is created near its first get() and never moves, and most
// periods are a new object every UTC minute, hour or day: without a hint,
// whichever request opened the period decided how far all of its reservations
// travel. The feed reserves beside a D1 read, and D1 is in Western Europe. The
// region placement already runs the fetch handler in Frankfurt, so the hint
// places objects first opened outside it, by the crons or by harvest Workflow
// runs, and keeps the ledger in WEUR if placement changes
// (worker/README.md, the paper store's placement). Cloudflare reads the hint
// only when it creates the object, and treats it as best effort.
const LEDGER_LOCATION_HINT: DurableObjectLocationHint = 'weur';

export function isRequestQuotaLedgerConfigured(
  namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null,
): namespace is NonNullable<WorkerEnv['REQUEST_QUOTA_LEDGER']> {
  return Boolean(namespace?.idFromName && namespace?.get);
}

async function callRequestQuotaLedger(namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null, action: string, {
  periodKey,
  subject,
  subjectLimit,
  globalLimit,
  amount = 1,
  globalAmount,
  expiresAt,
  percent,
  tally,
  remaining,
  part,
  secondPart,
  apartFrom,
  pace,
  token,
}: QuotaRequest): Promise<QuotaReading> {
  if (!isRequestQuotaLedgerConfigured(namespace)) {
    return { accepted: false, code: 'QUOTA_LEDGER_NOT_CONFIGURED' };
  }
  const subjectKey = await sha256(subject);
  const partKey = part ? await sha256(part.subject) : undefined;
  const secondPartKey = secondPart ? await sha256(secondPart.subject) : undefined;
  const apartKeys = apartFrom && await Promise.all(apartFrom.subjects.map(sha256));
  const id = namespace.idFromName(String(periodKey).slice(0, 160));
  const response = await namespace.get(id, { locationHint: LEDGER_LOCATION_HINT }).fetch(`https://papertok.internal/quota/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action,
      subjectKey,
      subjectLimit,
      globalLimit,
      amount,
      globalAmount,
      expiresAt,
      // JSON leaves an undefined field out, and the object reads its absence
      // as the default.
      percent,
      tally,
      remaining,
      partKey,
      partLimit: part?.limit,
      secondPartKey,
      secondPartLimit: secondPart?.limit,
      apartFrom: apartFrom && { percent: apartFrom.percent, subjectKeys: apartKeys },
      pace,
      token,
    }),
  });
  if (!response.ok) return { accepted: false, code: 'QUOTA_LEDGER_UNAVAILABLE' };
  return response.json<QuotaReading>();
}

export function reserveRequestQuota(namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null, options: QuotaRequest) {
  return callRequestQuotaLedger(namespace, 'reserve', options);
}

/**
 * What is left, without taking any of it. The reader shows the remaining daily
 * uses before you spend one, and the only other way to learn the number was to
 * reserve — which is to say, to make it wrong by asking.
 */
export function peekRequestQuota(namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null, options: QuotaRequest) {
  return callRequestQuotaLedger(namespace, 'peek', options);
}

/**
 * Records what the provider reports is left (`remaining`). Until the next
 * reading, the global ceiling is the lower of `globalLimit` and the usage at
 * this reading plus `remaining`.
 */
export function observeRequestQuota(namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null, options: QuotaRequest) {
  return callRequestQuotaLedger(namespace, 'observe', options);
}

/**
 * Gives a reserved use back. The caller has to hand over the same `periodKey`
 * it reserved with — recomputing today's key at release time would credit
 * tomorrow's ledger for a request that crossed UTC midnight — and the same
 * `amount`, for the same reason in the other direction.
 */
export function releaseRequestQuota(namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null, options: QuotaRequest) {
  return callRequestQuotaLedger(namespace, 'release', options);
}

/**
 * Takes the subject's claim for `token` until `expiresAt`, or renews it when
 * `token` already holds it. Refused (`scope: 'claim'`) while another token
 * holds it. The claim ends at its own expiry whatever the object's retention:
 * the sweep keeps a claim still held. A `peek` reports whether it is held.
 */
export function claimRequestQuota(namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null, options: QuotaRequest & { token: string; expiresAt: number }) {
  return callRequestQuotaLedger(namespace, 'claim', options);
}

/** Gives the subject's claim back, only when `token` holds it (`released`). */
export function unclaimRequestQuota(namespace: WorkerEnv['REQUEST_QUOTA_LEDGER'] | null, options: QuotaRequest & { token: string }) {
  return callRequestQuotaLedger(namespace, 'unclaim', options);
}
