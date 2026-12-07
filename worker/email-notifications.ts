import { captureEmailSendLimit, captureWorkerException } from './error-tracking.ts';
import { verifyFirebaseIdentity, WorkerAuthError } from './firebase-auth.ts';
import { displayProse, normalizeLatexText } from '../src/utils/latex.ts';
import type { Paper, PaperFollowMatch, PaperSubject } from '../src/models/paper.ts';
import type { OpenAlexWork } from './openalex-api.ts';
import type { Delivery, DeliveryInput, DeliveryDraft, DeliveryDraftInput, DeliveryLedgerPayload, DeliveryLedgerResult, DeliveryLedgerState } from './email-delivery-ledger.ts';

type FollowInput = Partial<Record<keyof PaperFollowMatch | 'id' | 'display_name' | 'name' | 'label', unknown>> & {
  externalIds?: { ror?: unknown; orcid?: unknown };
  metadata?: { query?: unknown; source?: unknown; categoryIds?: unknown[]; [key: string]: unknown };
};
export type Follow = Omit<PaperFollowMatch, 'metadata'> & { metadata?: { query?: string; source?: string; categoryIds?: string[] } };
type PaperInput = Partial<Record<keyof Paper | 'publishedDate' | 'area', unknown>> & {
  authors?: Array<string | { name?: unknown; display_name?: unknown }>;
  _followedEntityMatches?: FollowInput[];
  matches?: FollowInput[];
};
type SourceReportInput = Partial<Omit<SourceReport, 'bySource'>> & { bySource?: Record<string, Partial<SourceCounts>> };
// `interest` names the leaf a paper of the "From your interests" section came
// from: the reader follows nothing the digest covers (ENG-163).
export type DigestPaper = Partial<Omit<NonNullable<ReturnType<typeof sanitizePaper>>, 'matches'>> & { matches?: Partial<Follow>[]; interest?: string };
type IdentityPaper = Pick<PaperInput, 'title' | 'authors' | 'doi' | 'id'>;
type PreferencesInput = Partial<Record<'maxPapers' | 'enabled' | 'frequency' | 'language', unknown>>;
type PreferencesBody = PreferencesInput & { sync?: unknown; follows?: FollowInput[]; previewItems?: PaperInput[]; interests?: unknown };
type OptInBody = Pick<PreferencesBody, 'follows' | 'previewItems' | 'interests'> & { consent?: unknown };
type Preferences = ReturnType<typeof sanitizePreferences>;
interface SourceCounts { attempted: number; succeeded: number; failed: number; requestAttempts: number; retried: number }
export interface SourceReport extends SourceCounts {
  requiredFailed: number;
  bySource: Record<string, SourceCounts>;
  failureCodes: Record<string, number>;
}
interface DeliveryState {
  lastCheckedAt?: string; lastSentAt?: string; lastTestAt?: string; sentPaperKeys?: string[];
  citationThrough?: string;
  citationLookupWeek?: string;
  lastDelivery?: Partial<ReturnType<typeof lastDeliveryStatus>>;
  lastTestDelivery?: Partial<ReturnType<typeof lastDeliveryStatus>>;
  heldDigest?: { papers: DigestPaper[]; citations?: DigestCitations; sourceReport: SourceReportInput; selectedAt: string; selectionKey: string } | null;
  owedCurrentWeek?: boolean;
}
export interface Subscription extends Partial<Preferences>, DeliveryState {
  uid?: string; email?: string; displayName?: string; follows?: Follow[]; previewItems?: DigestPaper[];
  /** The reader's chosen leaf categories, read only while `follows` is empty. */
  interests?: string[];
  unsubscribeToken?: string; stateId?: string; createdAt?: string; updatedAt?: string;
  /** The reader's object's version this copy was read at; never stored. */
  version?: number;
  /** Phase 1 KV record only: the object version the save that wrote it reopened. */
  revision?: number;
  /**
   * The version of the welcome's wording the reader said yes to, on a
   * subscription `POST /notifications/opt-in` created (src/utils/digest-consent.ts).
   * One started in Settings has none. It lasts as long as the record.
   */
  welcomeConsent?: string;
}
type EmailIdentity = { uid: string; email: string; displayName: string };
interface ArxivEntry {
  id?: unknown; title?: unknown; summary?: unknown; doi?: unknown; published?: unknown; updated?: unknown; journal_ref?: unknown;
  category?: { '@_term'?: unknown } | Array<{ '@_term'?: unknown }>;
  primary_category?: { '@_term'?: unknown };
  author?: { name?: unknown } | Array<{ name?: unknown }>;
  link?: { '@_rel'?: string; '@_href'?: string } | Array<{ '@_rel'?: string; '@_href'?: string }>;
}
type DigestOpenAlexWork = OpenAlexWork & { keywords?: PaperSubject[]; categories?: string[] };
interface OpenAlexPayload { results: DigestOpenAlexWork[] }
export type OpenAlexRequests = Map<string, Promise<OpenAlexPayload>>;
type OpenAlexReservation = (url: URL) => Promise<void>;
interface DigestOrcid { id: string; connectedAt: string }
interface DigestCitations { connectedAt: string; papers: DigestPaper[] }
interface DeliveryOptions { test?: boolean; now?: number }
interface CollectOptions extends DeliveryOptions { openAlexRequests?: OpenAlexRequests | null }
// `editionAt` is when the papers were selected: a held edition keeps its own week.
interface SendOptions extends DeliveryOptions { key?: string; sourceReport?: SourceReport; editionAt?: number; citations?: DigestCitations }
interface StatusOptions { kind?: string; paperCount?: number; partial?: boolean; code?: string; sourceReport?: SourceReportInput }
interface ProviderPayload { name?: string; code?: string; message?: string; id?: string; messageId?: string; messageIds?: string[] }
interface DeliveryOutcome {
  sent?: boolean; reconciled?: boolean; uncertain?: boolean; providerId?: string | null;
  pending?: boolean; cancelled?: boolean; invalid?: boolean; delivery?: Delivery;
}
interface ScheduledOutcome {
  sent?: boolean; empty?: boolean; invalid?: boolean; reconciled?: boolean; uncertain?: boolean;
  partial?: boolean; skipped?: boolean; failed?: boolean;
  sources?: ReturnType<typeof compactSourceReport>; failureCodes?: Record<string, number>;
}
interface ScheduleSummary {
  scheduledAt: string; completedAt: string; provider: string | null;
  scanned: number; processed: number; deferred: number; due: number;
  sent: number; empty: number; invalid: number; reconciled: number; uncertain: number;
  partial: number; skipped: number; failed: number; disabled?: boolean;
  sources: ReturnType<typeof compactSourceReport>; failureCodes: Record<string, number>;
}

import type { WorkerEnv } from './env.ts';
import type { OpenAireProduct } from '../src/services/open-aire-records.ts';

import { XMLParser } from 'fast-xml-parser';
import { CATEGORIES, getAllLeafCategories, getAreaLeaves, getCategoryLabel } from '../src/data/category-taxonomy.ts';
import { areaKeyForPaper } from '../src/utils/area-accent.ts';
import { DIGEST_CONSENT_FROM_SIGNUP, DIGEST_OPT_IN_CONSENTS } from '../src/utils/digest-consent.ts';
import { DIGEST_FOLLOW_TYPES } from '../src/utils/following.ts';
import { isValidOrcidId } from '../src/utils/orcid-id.ts';
import { canonicalDoiOf } from '../src/utils/paper-canonical-key.ts';
import { usableOpenAlexAbstract } from '../src/utils/open-alex-abstract.ts';
import { filterRelevantQueryTopicPapers } from '../src/utils/query-topic-search.ts';
import { openAirePids, openAireProjectPublicationsUrl, readOpenAirePage } from '../src/services/open-aire-records.ts';
import type { SubscriptionSlot, SubscriptionStorePayload } from './email-subscription-store.ts';
import { applyEmailDeliveryLedgerAction } from './email-delivery-ledger.ts';
import { readBoundedJson as readBoundedRequestJson } from './bounded-body.ts';
import { reserveRequestQuota } from './request-quota-ledger.ts';
import { createFirestoreAdmin } from './firestore-admin.ts';
import { isServiceAccountConfigured } from './firebase-service-account.ts';
import { addOpenAlexCredentials, openAlexCitingWorksUrl, openAlexCostFor } from './openalex-api.ts';
import { fetchJsonWithTimeout, reserveOpenAlexBudget } from './provider-runtime.ts';
import { readLeafHighlights, readPapersByIds } from './paper-store.ts';
import { takeArxivSeat } from './arxiv-api.ts';

const SUBSCRIPTION_PREFIX = 'notification:subscription:';
const DELIVERY_STATE_PREFIX = 'notification:delivery-state:';
const UNSUBSCRIBE_PREFIX = 'notification:unsubscribe:';
const RESEND_API = 'https://api.resend.com';
const ARXIV_API = 'https://export.arxiv.org/api/query';
// Ruta real desde el 18-09-2026: la app dejo de vivir en el fragmento. Los
// correos ya enviados llevan `/#/following` y siguen llegando a su sitio --
// la puerta de index.html y utils/legacy-hash-route.ts los traducen -- pero
// este Worker se despliega por su cuenta, asi que lo que acuna a partir de
// ahora es la ruta, no el fragmento.
const PAPER_TOK_URL = 'https://papertok.app/following';
// Email updates are switched on and off from the Settings page.
const PAPER_TOK_SETTINGS_URL = 'https://papertok.app/settings/notifications';
const MAX_FOLLOWS = 40;
const MAX_QUERIED_FOLLOWS = 24;
const MAX_PREVIEW_ITEMS = 20;
const MAX_SENT_PAPER_KEYS = 400;
const MAX_PREFERENCES_REQUEST_BYTES = 96 * 1024;
const DEFAULT_DAILY_SEND_LIMIT = 100;
// Test emails share the daily send limit with the digest and verification
// emails, so one account may send 3 a day and all accounts together 20, a
// fifth of production's 100 (Pablo, 2026-10-24).
const TEST_ACCOUNT_DAILY_LIMIT = 3;
const TEST_GLOBAL_DAILY_LIMIT = 20;
// The app sends a welcome yes once, with up to three retries, and an older
// pending yes once per session, so ten an hour is far above what one account
// needs. Each request costs an identity lookup and reads of the reader's
// object and KV, which this bounds per account.
const OPT_IN_ACCOUNT_HOURLY_LIMIT = 10;
// How long the opt-in waits for its two index puts before it answers a
// retryable failure. A put that lands later writes a value the key may already
// hold and cannot replace anything else (see startDigestOptIn).
const INDEX_WRITE_DEADLINE_MS = 5_000;
// Workers KV refuses a second write to one key within a second (429).
const KV_SAME_KEY_WRITE_INTERVAL_MS = 1000;
// Every unsubscribe-link index expires this long after its last write. A save
// that writes it, and every email before it goes out (checkDraft), write it
// again, and the schedule renews it while the subscription is active
// (renewSubscriptionKeys), so the link of each email keeps working. One a late
// write left for a cancelled subscription, or for a deleted account, goes on
// its own. The same period as the delivery state's.
const LINK_INDEX_TTL_SECONDS = 120 * 24 * 60 * 60;
// The same for the schedule's key of a reader (SUBSCRIPTION_PREFIX), which in
// phase 1 is the record itself, address included: one a write in flight puts
// back after a cancellation or an account deletion goes on its own.
const SUBSCRIPTION_KEY_TTL_SECONDS = 120 * 24 * 60 * 60;
// The schedule renews an active reader's keys once less than this is left, so
// each is written about once a month, and retried in every window until then.
const SUBSCRIPTION_KEY_RENEW_BELOW_SECONDS = 90 * 24 * 60 * 60;
// Warn once per window with an aggregate count when phase 1 records behind
// their object have less than this left before expiring.
const SUBSCRIPTION_KEY_BEHIND_WARN_BELOW_SECONDS = 30 * 24 * 60 * 60;
// At most this many readers' keys are renewed per window: the first windows
// after the deploy find every key without an expiry.
const SUBSCRIPTION_KEY_RENEWALS_PER_RUN = 60;
// Unsubscribe-link indexes without an expiry are given one by a sweep, this
// many per window; once it has passed them all it rests a month (the value
// stored is `done:` and when it finished).
const LINK_EXPIRY_SWEEP_KEY = 'notification:schedule:link-expiry-sweep';
const LINK_EXPIRY_SWEEP_PAGE_SIZE = 100;
const LINK_EXPIRY_SWEEP_CONCURRENCY = 5;
const LINK_EXPIRY_SWEEP_DONE = 'done:';
const LINK_EXPIRY_SWEEP_REST_MS = 30 * 24 * 60 * 60 * 1000;
const SCHEDULE_STATUS_KEY = 'notification:schedule:last-run';
const SCHEDULE_HISTORY_PREFIX = 'notification:schedule:history:';
const SCHEDULE_CURSOR_KEY = 'notification:schedule:cursor';
const DELIVERY_LEDGER_PREFIX = 'notification:delivery-ledger:';
const TEST_IDEMPOTENCY_WINDOW_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const MAX_CITING_PAPERS = 3;
const MAX_CITED_WORKS = 100;
const DIGEST_FRESHNESS_DAYS = 10;
// What the lead story's excerpt can draw on; the excerpt itself is shorter.
const DIGEST_ABSTRACT_MAX_LENGTH = 600;

const SCHEDULE_HISTORY_TTL_SECONDS = 14 * 24 * 60 * 60;
const DELIVERY_LEDGER_TTL_SECONDS = 3 * 24 * 60 * 60;
const DELIVERY_STATE_TTL_SECONDS = 120 * 24 * 60 * 60;
// The shortest `cacheTtl` Workers KV accepts on a read.
const KV_MIN_CACHE_TTL_SECONDS = 30;
// Writers that keep losing the race to the same reader's object give up.
const SUBSCRIPTION_WRITE_ATTEMPTS = 3;
const DELIVERY_PENDING_RETRY_MIN_AGE_MS = 5 * 60 * 1000;
const DELIVERY_PENDING_RETRY_WINDOW_MS = 25 * 60 * 1000;
const DIGEST_SOURCE_MAX_ATTEMPTS = 2;
const DIGEST_SOURCE_TIMEOUT_MS = 5_000;
const DIGEST_SOURCE_RETRY_MAX_DELAY_MS = 1_000;
const MAX_SHARED_OPENALEX_REQUESTS = 200;
const EMAIL_PROVIDER_TIMEOUT_MS = 12_000;
const EMAIL_HEALTH_TIMEOUT_MS = 8_000;
const SCHEDULE_PROCESSING_BUDGET_MS = 12 * 60 * 1000;
const SCHEDULE_MIN_BATCH_REMAINING_MS = 3 * 60 * 1000;
const SCHEDULE_PAGE_SIZE = 3;
const EMPTY_RETRY_INTERVAL_MS = 4 * 60 * 60 * 1000;
const FAILURE_RETRY_INTERVAL_MS = 40 * 60 * 1000;
const DIGEST_SOURCES_UNAVAILABLE = 'EMAIL_DIGEST_SOURCES_UNAVAILABLE';
const FUTURE_DATE_TOLERANCE_MS = DAY_MS;
const FOLLOWED_PAPER_MIN_SCORE = 55;
const EXPLORATION_PAPER_MIN_SCORE = 70;
const EXPLORATION_MIN_CITATIONS = 3;
const MAX_ARXIV_DIGEST_CATEGORIES = 24;
const MAX_ARXIV_DIGEST_RESULTS = 40;
// A reader who follows nothing the digest covers gets the week's notable
// papers of the leaves they chose, read from the paper store (ENG-163).
const MAX_DIGEST_INTERESTS = 24;
const INTEREST_DIGEST_DAYS = 7;
const INTEREST_PAPERS_PER_LEAF = 10;
const LEAF_IDS = new Set(getAllLeafCategories().map(leaf => leaf.id));
const ARXIV_CATEGORY_PREFIXES = [
  'cs', 'math', 'physics', 'eess', 'q-bio', 'q-fin', 'stat', 'econ',
  'astro-ph', 'cond-mat', 'gr-qc', 'hep-ex', 'hep-lat', 'hep-ph',
  'hep-th', 'nlin', 'nucl-ex', 'nucl-th', 'quant-ph', 'math-ph',
];
const ARXIV_XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
});

export class EmailNotificationError extends Error {
  declare code: string;
  declare status: number;
  declare transient?: boolean;
  declare deliveryRejected?: boolean;
  declare sourceReport?: SourceReport;
  constructor(code: string, status = 400, message = code) {
    super(message);
    this.name = 'EmailNotificationError';
    this.code = code;
    this.status = status;
  }
}

export class EmailDigestTransientError extends EmailNotificationError {
  constructor(sourceReport: SourceReport) {
    super(DIGEST_SOURCES_UNAVAILABLE, 503);
    this.name = 'EmailDigestTransientError';
    this.transient = true;
    this.sourceReport = sourceReport;
  }
}

// A test email's OpenAlex request that the ledger would not take (429
// `EMAIL_TEST_OPENALEX_BUDGET`) or could not be asked about (503
// `EMAIL_UNAVAILABLE`). It ends the whole test: a digest built from the sources
// that did answer would reach the reader as if it were complete.
class TestOpenAlexBudgetError extends EmailNotificationError {}

class DigestSourceError extends Error {
  declare source: string | undefined;
  declare code: string;
  declare transient: boolean;
  constructor(source: string | undefined, code: string, message = code) {
    super(message);
    this.name = 'DigestSourceError';
    this.source = source;
    this.code = code;
    this.transient = true;
  }
}

function cleanText(value: unknown, maxLength = 300) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

async function readBoundedJson<Body = PreferencesBody>(request: Request, maximumBytes = MAX_PREFERENCES_REQUEST_BYTES) {
  return readBoundedRequestJson<Body>(request, maximumBytes, {
    tooLarge: () => new EmailNotificationError('EMAIL_REQUEST_TOO_LARGE', 413),
    invalid: () => new EmailNotificationError('EMAIL_INVALID_REQUEST', 400),
  });
}

// Escapes without trimming. A fragment between two formulas begins or ends
// with the space that separates them, and trimming it glued "Density of" to
// the Ω that followed.
function escapeHtmlCharacters(value: unknown) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function escapeHtml(value: unknown) {
  return escapeHtmlCharacters(cleanText(value, 5_000));
}

const EMAIL_LATEX_DELIMITERS = [
  { left: '$$', right: '$$' },
  { left: '\\[', right: '\\]' },
  { left: '\\(', right: '\\)' },
  { left: '$', right: '$' },
];

const EMAIL_LATEX_SYMBOLS: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  theta: 'θ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  phi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Sigma: 'Σ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
  pm: '±',
  mp: '∓',
  times: '×',
  cdot: '·',
  leq: '≤',
  le: '≤',
  geq: '≥',
  ge: '≥',
  neq: '≠',
  approx: '≈',
  sim: '∼',
  infty: '∞',
  partial: '∂',
  nabla: '∇',
  sum: '∑',
  prod: '∏',
  int: '∫',
  odot: '⊙',
  ell: 'ℓ',
};

function isEscaped(text: string, index: number) {
  let slashCount = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) slashCount += 1;
  return slashCount % 2 === 1;
}

function findEmailLatexDelimiter(text: string, startIndex: number): { index: number; delimiter: typeof EMAIL_LATEX_DELIMITERS[number] } | null {
  let next: { index: number; delimiter: typeof EMAIL_LATEX_DELIMITERS[number] } | null = null;
  EMAIL_LATEX_DELIMITERS.forEach((delimiter) => {
    let index = text.indexOf(delimiter.left, startIndex);
    while (index !== -1 && isEscaped(text, index)) {
      index = text.indexOf(delimiter.left, index + delimiter.left.length);
    }
    if (index !== -1 && (!next || index < next.index || (
      index === next.index && delimiter.left.length > next.delimiter.left.length
    ))) {
      next = { index, delimiter };
    }
  });
  return next;
}

function splitEmailScientificText(value: unknown) {
  // Rendered text only: font wrappers are unwrapped and `\%` becomes `%` in
  // prose before any cut, so a wrapper is never split open.
  // A dollar written as an entity is an amount, not a delimiter. The normalizer
  // decodes entities before formulas are separated, so it is held back here and
  // printed once they are cut.
  // The normalizer also strips anything shaped like an HTML tag, which would
  // eat comparisons such as `a<b>c`, so angle brackets are held back from it.
  const text = cleanText(
    normalizeLatexText(String(value || '').replace(/</g, '').replace(/>/g, '')
      .replace(/&#(?:36|x24);/gi, ''))
      .replace(//g, '<').replace(//g, '>'),
    5_000,
  );
  const chunks = [];
  let cursor = 0;
  while (cursor < text.length) {
    const match = findEmailLatexDelimiter(text, cursor);
    if (!match) {
      chunks.push({ type: 'text', value: displayProse(text.slice(cursor)) });
      break;
    }
    if (match.index > cursor) chunks.push({ type: 'text', value: displayProse(text.slice(cursor, match.index)) });
    const contentStart = match.index + match.delimiter.left.length;
    let contentEnd = text.indexOf(match.delimiter.right, contentStart);
    while (contentEnd !== -1 && isEscaped(text, contentEnd)) {
      contentEnd = text.indexOf(match.delimiter.right, contentEnd + match.delimiter.right.length);
    }
    if (contentEnd === -1) {
      chunks.push({ type: 'text', value: displayProse(text.slice(match.index)) });
      break;
    }
    chunks.push({ type: 'math', value: text.slice(contentStart, contentEnd) });
    cursor = contentEnd + match.delimiter.right.length;
  }
  return chunks.map(chunk => ({ ...chunk, value: chunk.value.replace(//g, '$') }));
}

function simplifyEmailLatex(value: unknown) {
  let expression = String(value || '');
  for (let pass = 0; pass < 4; pass += 1) {
    const previous = expression;
    expression = expression
      .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)/($2)')
      .replace(/\\sqrt\{([^{}]*)\}/g, '√($1)')
      .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, '$1');
    if (expression === previous) break;
  }
  return expression
    .replace(/\\(?:left|right)\b/g, '')
    .replace(/\\([A-Za-z]+)/g, (match, command) => EMAIL_LATEX_SYMBOLS[command] || command)
    .replace(/\\[,;:!]/g, ' ')
    .replace(/\\([{}_%&#])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderEmailMath(value: unknown) {
  const expression = simplifyEmailLatex(value);
  let html = '';
  let plain = '';
  let cursor = 0;

  const appendText = (text: string) => {
    html += escapeHtmlCharacters(text);
    plain += text;
  };

  while (cursor < expression.length) {
    const character = expression[cursor];
    if (character !== '^' && character !== '_') {
      if (character !== '{' && character !== '}') appendText(character);
      cursor += 1;
      continue;
    }

    const tag = character === '^' ? 'sup' : 'sub';
    const marker = character;
    cursor += 1;
    let token;
    if (expression[cursor] === '{') {
      const end = expression.indexOf('}', cursor + 1);
      if (end === -1) {
        appendText(marker);
        continue;
      }
      token = expression.slice(cursor + 1, end);
      cursor = end + 1;
    } else {
      const match = expression.slice(cursor).match(/^[^\s+\-*/=(),]+/);
      token = match?.[0] || expression[cursor] || '';
      cursor += token.length || 1;
    }
    html += `<${tag}>${escapeHtmlCharacters(token)}</${tag}>`;
    plain += `${marker}${token}`;
  }

  return { html, plain };
}

function mathSpan(html: string) {
  return `<span style="font-family:Arial,sans-serif;white-space:nowrap">${html}</span>`;
}

// splitEmailScientificText has already collapsed the whitespace, so each
// fragment keeps exactly the spaces that separate it from its formulas.
function renderScientificHtml(value: unknown) {
  return splitEmailScientificText(value).map((chunk) => {
    if (chunk.type === 'text') return escapeHtmlCharacters(chunk.value);
    return mathSpan(renderEmailMath(chunk.value).html);
  }).join('');
}

function renderScientificText(value: unknown) {
  return splitEmailScientificText(value).map(chunk => (
    chunk.type === 'text' ? chunk.value : renderEmailMath(chunk.value).plain
  )).join('');
}

function safeUrl(value: unknown) {
  try {
    const url = new URL(value as string);
    return url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function normalizeId(value: unknown) {
  return cleanText(value, 300)
    .replace(/^https?:\/\/(?:api\.)?openalex\.org\//i, '')
    .replace(/^https?:\/\/ror\.org\//i, '')
    .replace(/^\/+|\/+$/g, '');
}

function isOpaqueQueryText(value: unknown) {
  return /^query(?:-|$)/i.test(cleanText(value, 300));
}

function isQueryTopicId(value: unknown) {
  return /^query-[a-f0-9]{8}$/i.test(normalizeId(value));
}

function topicSearchQuery(follow: FollowInput = {}) {
  const storedQuery = cleanText(follow.metadata?.query, 180);
  if (storedQuery && !isOpaqueQueryText(storedQuery)) return storedQuery;
  const displayName = cleanText(follow.displayName, 200);
  return displayName && !isOpaqueQueryText(displayName) ? displayName : '';
}

function normalizePaperTitle(value: unknown) {
  return cleanText(value, 500)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizePaperAuthor(value: unknown) {
  return cleanText(value, 160)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function sanitizeFollow(input: FollowInput = {}) {
  const type = input.type === 'concept' ? 'topic' : cleanText(input.type, 20);
  if (!DIGEST_FOLLOW_TYPES.includes(type)) return null;
  const canonicalId = normalizeId(input.canonicalId || input.id);
  if (isOpaqueQueryText(canonicalId) && !isQueryTopicId(canonicalId)) return null;
  const metadataQuery = cleanText(input.metadata?.query, 180);
  const query = metadataQuery && !isOpaqueQueryText(metadataQuery) ? metadataQuery : '';
  const metadataSource = cleanText(input.metadata?.source, 48);
  let displayName = cleanText(
    input.displayName || input.display_name || input.name || input.label,
    200,
  );
  if (isOpaqueQueryText(displayName)) displayName = query;
  if (!canonicalId || !displayName) return null;
  return {
    type: type as PaperFollowMatch['type'],
    canonicalId,
    displayName,
    externalIds: {
      ...(input.externalIds?.ror ? { ror: normalizeId(input.externalIds.ror) } : {}),
      ...(input.externalIds?.orcid ? { orcid: cleanText(input.externalIds.orcid, 50) } : {}),
    },
    metadata: {
      ...(query ? { query } : {}),
      ...(metadataSource ? { source: metadataSource } : {}),
      categoryIds: Array.isArray(input.metadata?.categoryIds)
        ? [...new Set(input.metadata.categoryIds
          .map(categoryId => cleanText(normalizeId(categoryId), 80))
          .filter(Boolean))].slice(0, 12)
        : [],
    },
  };
}

function normalizePaperDoi(value: unknown) {
  return cleanText(value, 300).toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//, '');
}

function paperWorkKey(paper: IdentityPaper = {}) {
  const title = normalizePaperTitle(paper.title);
  const firstAuthor = normalizePaperAuthor((paper.authors?.[0] as { name?: unknown } | undefined)?.name || paper.authors?.[0]);
  return title && firstAuthor ? `work:${title}|${firstAuthor}` : '';
}

function paperIdentityKeys(paper: IdentityPaper = {}) {
  const doi = normalizePaperDoi(paper.doi);
  const id = cleanText(paper.id, 300).toLowerCase();
  return [...new Set([
    doi ? `doi:${doi}` : '',
    paperWorkKey(paper),
    id ? `id:${id}` : '',
  ].filter(Boolean))];
}

function paperKey(paper: IdentityPaper = {}) {
  const identities = paperIdentityKeys(paper);
  return identities[0] || `title:${normalizePaperTitle(paper.title)}`;
}

function sanitizePaper(input: PaperInput = {}) {
  const title = cleanText(input.title, 500);
  if (!title) return null;
  const authors = Array.isArray(input.authors)
    ? input.authors.map(author => cleanText((author as { name?: unknown })?.name || (author as { display_name?: unknown })?.display_name || author, 120)).filter(Boolean).slice(0, 6)
    : [];
  const matches = Array.isArray(input._followedEntityMatches || input.matches)
    ? ((input._followedEntityMatches || input.matches)!.map(sanitizeFollow).filter(Boolean) as Follow[]).slice(0, 4)
    : [];
  const area = cleanText(input.area, 20);
  const abstract = cleanText(input.abstract, DIGEST_ABSTRACT_MAX_LENGTH);
  return {
    id: cleanText(input.id, 300),
    doi: cleanText(input.doi, 300),
    title,
    authors,
    published: cleanText(input.published || input.publishedDate || (input.year ? `${input.year}-01-01` : ''), 40),
    journal: cleanText(input.journal, 200),
    citationCount: Math.max(0, Number(input.citationCount) || 0),
    openAccess: Boolean(input.openAccess),
    url: safeUrl(input.landingPageUrl || input.pdfUrl || (input.doi ? `https://doi.org/${input.doi}` : '')),
    matches,
    // A field or abstract with no evidence stays absent.
    ...(Object.hasOwn(CATEGORIES, area) ? { area } : {}),
    ...(abstract ? { abstract } : {}),
  };
}

/**
 * The digest is weekly for everyone. Daily was a choice until 2026-10; the
 * field stays, always `weekly`, so a client deployed before the choice was
 * retired still reads a value it knows, and whatever it asks for is stored as
 * weekly.
 */
const DIGEST_FREQUENCY = 'weekly';

function sanitizePreferences(input: PreferencesInput = {}) {
  const requestedMax = Number(input.maxPapers);
  const maxPapers = [3, 5, 10].includes(requestedMax) ? requestedMax : 5;
  return {
    enabled: Boolean(input.enabled),
    frequency: DIGEST_FREQUENCY,
    maxPapers,
    // English-only product: any incoming language (including a legacy 'es') is stored as 'en'.
    language: 'en',
  };
}

/** The leaf category ids among `value`, sorted, so an unchanged set compares equal. */
function sanitizeInterests(value: unknown) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(leaf => cleanText(leaf, 80)).filter(leaf => LEAF_IDS.has(leaf)))]
    .sort()
    .slice(0, MAX_DIGEST_INTERESTS);
}

/** Whether a subscription has something to build an edition from: follows, or else interests. */
function hasDigestSource(subscription: Subscription | null | undefined) {
  return Boolean(subscription?.follows?.length || subscription?.interests?.length);
}

function digestFirestore(env: WorkerEnv) {
  const signal = AbortSignal.timeout(DIGEST_SOURCE_TIMEOUT_MS);
  return createFirestoreAdmin(env, {
    fetchImpl: (input, init) => fetch(input, { ...init, signal }),
  });
}

async function readDigestOrcid(env: WorkerEnv, uid: string | undefined): Promise<DigestOrcid | null> {
  if (!uid || !isServiceAccountConfigured(env)) return null;
  try {
    const user = await digestFirestore(env).getDocument<{ orcid?: Partial<DigestOrcid> & { host?: string } }>(['users', uid]);
    const orcid = user?.orcid;
    return orcid?.host === 'orcid.org' && isValidOrcidId(orcid.id) && orcid.connectedAt
      ? { id: orcid.id, connectedAt: orcid.connectedAt }
      : null;
  } catch {
    throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
  }
}

function asArray<T>(value: T | T[] | null | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function createSourceReport(): SourceReport {
  return {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    requestAttempts: 0,
    retried: 0,
    requiredFailed: 0,
    bySource: {},
    failureCodes: {},
  };
}

function sourceCodeName(source: string | undefined) {
  return cleanText(source, 40).toUpperCase().replace(/[^A-Z0-9]+/g, '_') || 'UNKNOWN';
}

function sourceBucket(report: SourceReport | null | undefined, source: string) {
  if (!report) return null;
  // `attempted`, `succeeded` and `failed` count the questions a digest asked;
  // `requestAttempts` and `retried` count the HTTP calls actually made, which
  // is fewer when a schedule run shares an answer between readers.
  report.bySource[source] ||= { attempted: 0, succeeded: 0, failed: 0, requestAttempts: 0, retried: 0 };
  return report.bySource[source];
}

function recordSourceFailure(report: SourceReport | null | undefined, source: string, code: string) {
  if (!report) return;
  report.failed += 1;
  sourceBucket(report, source)!.failed += 1;
  report.failureCodes[code] = (report.failureCodes[code] || 0) + 1;
}

function digestSourceError(source: string, error: unknown) {
  if (error instanceof DigestSourceError || error instanceof TestOpenAlexBudgetError) return error;
  return new DigestSourceError(
    source,
    `EMAIL_SOURCE_${sourceCodeName(source)}_INVALID_RESPONSE`,
    (error as EmailNotificationError)?.message,
  );
}

function retryDelayMs(response: Response | undefined, attempt: number) {
  const retryAfter = response?.headers?.get?.('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const requestedDelay = Number.isFinite(seconds)
      ? seconds * 1_000
      : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(requestedDelay) && requestedDelay > 0) {
      return Math.min(requestedDelay, DIGEST_SOURCE_RETRY_MAX_DELAY_MS);
    }
  }
  return Math.min(150 * (2 ** attempt), DIGEST_SOURCE_RETRY_MAX_DELAY_MS);
}

function wait(delayMs: number) {
  return new Promise<void>(resolve => setTimeout(resolve, delayMs));
}

/** A KV write or delete, tried once more after the second in which KV refuses another write to its key. */
async function kvWrite(step: () => Promise<unknown>) {
  try {
    await step();
  } catch {
    await wait(KV_SAME_KEY_WRITE_INTERVAL_MS);
    await step();
  }
}

// `beforeAttempt` runs ahead of every attempt, the retry too, so a source that
// is metered counts each call it will receive. What it throws ends the call
// without another attempt.
async function fetchDigestSource(input: RequestInfo | URL, init: RequestInit | undefined, {
  source,
  report,
  timeoutMs = DIGEST_SOURCE_TIMEOUT_MS,
  beforeAttempt,
}: { source?: string; report?: SourceReport | null; timeoutMs?: number; beforeAttempt?: () => Promise<void> } = {}) {
  let lastError;
  for (let attempt = 0; attempt < DIGEST_SOURCE_MAX_ATTEMPTS; attempt += 1) {
    await beforeAttempt?.();
    if (report) {
      const bucket = sourceBucket(report, source!)!;
      report.requestAttempts += 1;
      bucket.requestAttempts += 1;
      if (attempt > 0) {
        report.retried += 1;
        bucket.retried += 1;
      }
    }
    let response;
    try {
      // A fresh deadline per attempt, and one that outlives this `await`: the
      // response is handed back unread, so the body -- which is the part that
      // actually stalls -- is only covered because `AbortSignal.timeout` has no
      // timer for a `finally` to clear.
      response = await fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      // `AbortSignal.timeout` raises `TimeoutError`, not `AbortError`. Reading
      // only the latter would recode every real deadline as `_UNAVAILABLE` and
      // lose the distinction the digest report publishes; `AbortError` stays
      // because a runtime that cuts the request is a deadline all the same.
      const timedOut = (error as EmailNotificationError)?.name === 'TimeoutError' || (error as EmailNotificationError)?.name === 'AbortError';
      lastError = new DigestSourceError(
        source,
        `EMAIL_SOURCE_${sourceCodeName(source)}_${timedOut ? 'TIMEOUT' : 'UNAVAILABLE'}`,
        (error as EmailNotificationError)?.message,
      );
    }

    if (response?.ok) return response;
    if (response) {
      const suffix = response.status === 429
        ? 'RATE_LIMITED'
        : response.status >= 500
          ? 'UNAVAILABLE'
          : 'REJECTED';
      lastError = new DigestSourceError(
        source,
        `EMAIL_SOURCE_${sourceCodeName(source)}_${suffix}`,
        `${source} digest error: ${response.status}`,
      );
      if (response.status !== 429 && response.status < 500) throw lastError;
    }
    if (attempt + 1 < DIGEST_SOURCE_MAX_ATTEMPTS) {
      await wait(retryDelayMs(response, attempt));
    }
  }
  throw lastError || new DigestSourceError(
    source,
    `EMAIL_SOURCE_${sourceCodeName(source)}_UNAVAILABLE`,
  );
}

async function trackDigestSource<T>(report: SourceReport | null | undefined, source: string, operation: () => Promise<T>) {
  if (report) {
    report.attempted += 1;
    sourceBucket(report, source)!.attempted += 1;
  }
  try {
    const result = await operation();
    if (report) {
      report.succeeded += 1;
      sourceBucket(report, source)!.succeeded += 1;
    }
    return result;
  } catch (error) {
    const sourceError = digestSourceError(source, error);
    recordSourceFailure(report, source, sourceError.code);
    throw sourceError;
  }
}

function isArxivCategory(value: unknown) {
  const category = cleanText(value, 80);
  if (!/^[a-z-]+(?:\.[A-Za-z-]+)?$/.test(category)) return false;
  return ARXIV_CATEGORY_PREFIXES.some(prefix => (
    category === prefix || category.startsWith(`${prefix}.`)
  ));
}

function followCategoryIds(follow: FollowInput = {}) {
  return getAreaLeaves(follow.canonicalId) ?? (Array.isArray(follow.metadata?.categoryIds) ? follow.metadata.categoryIds : []);
}

function arxivCategoriesForFollow(follow: FollowInput = {}) {
  const categoryIds = followCategoryIds(follow);
  const candidates = categoryIds.length ? categoryIds : [follow.canonicalId];
  return [...new Set(candidates.map(category => cleanText(category, 80)).filter(isArxivCategory))];
}

function parseArxivDigestFeed(xml: unknown, follows: Follow[] = []) {
  const parsed: { feed?: { entry?: ArxivEntry | ArxivEntry[] } } = ARXIV_XML_PARSER.parse(String(xml || ''));
  const entries = asArray(parsed?.feed?.entry);
  const followsByCategory = new Map<string, Follow[]>();

  follows.forEach((follow) => {
    arxivCategoriesForFollow(follow).forEach((category) => {
      const matches = followsByCategory.get(category) || [];
      matches.push(follow);
      followsByCategory.set(category, matches);
    });
  });

  return entries.map((entry) => {
    const arxivId = cleanText(entry?.id, 300)
      .replace(/^https?:\/\/arxiv\.org\/abs\//i, '')
      .replace(/v\d+$/i, '');
    if (!arxivId) return null;

    const categories = asArray(entry?.category)
      .map(category => cleanText(category?.['@_term'], 80))
      .filter(Boolean);
    const matches = [...new Set(categories.flatMap(category => followsByCategory.get(category) || []))];
    if (!matches.length) return null;

    const authors = asArray(entry?.author)
      .map(author => cleanText(author?.name, 120))
      .filter(Boolean);
    const links = asArray(entry?.link);
    const landingPageUrl = safeUrl(
      links.find(link => link?.['@_rel'] === 'alternate')?.['@_href']
      || `https://arxiv.org/abs/${arxivId}`,
    );

    return sanitizePaper({
      id: arxivId,
      doi: cleanText(entry?.doi, 300),
      title: cleanText(entry?.title, 500),
      authors,
      published: cleanText(entry?.published || entry?.updated, 40),
      journal: cleanText(entry?.journal_ref, 200) || 'arXiv',
      citationCount: 0,
      openAccess: true,
      landingPageUrl,
      matches,
      // The primary category, ahead of whichever cross-list is listed first.
      area: areaKeyForPaper({
        primaryCategory: cleanText(entry?.primary_category?.['@_term'], 80),
        categories,
      }),
      abstract: cleanText(entry?.summary, DIGEST_ABSTRACT_MAX_LENGTH),
    });
  }).filter(Boolean);
}

// Each attempt, the retry too, takes a seat on the Worker's arXiv beat first
// (`takeArxivSeat`). No seat within its wait ends the query without a call,
// and the digest falls back to OpenAlex as for an arXiv outage, as it does
// when the ledger answers with an error. Only a missing ledger binding lets
// the call go unpaced.
async function fetchArxivTopicUpdates(follows: Follow[], env: WorkerEnv, sourceReport: SourceReport | null | undefined, caller: 'digest' | 'test-email') {
  const categories = [...new Set(
    follows.flatMap(arxivCategoriesForFollow),
  )].slice(0, MAX_ARXIV_DIGEST_CATEGORIES);
  if (!categories.length) return [];

  const url = new URL(ARXIV_API);
  url.searchParams.set('search_query', categories.map(category => `cat:${category}`).join(' OR '));
  url.searchParams.set('start', '0');
  url.searchParams.set('max_results', String(MAX_ARXIV_DIGEST_RESULTS));
  url.searchParams.set('sortBy', 'submittedDate');
  url.searchParams.set('sortOrder', 'descending');

  return trackDigestSource(sourceReport, 'arxiv', async () => {
    const response = await fetchDigestSource(url, {
      headers: {
        accept: 'application/atom+xml, application/xml, text/xml;q=0.9',
        'user-agent': 'PaperTok/1.0 (mailto:app@papertok.io)',
      },
    }, {
      source: 'arxiv',
      report: sourceReport,
      timeoutMs: 8_000,
      beforeAttempt: async () => {
        const seat = await takeArxivSeat(env.REQUEST_QUOTA_LEDGER, caller);
        if (!seat.accepted && !seat.code) {
          throw new DigestSourceError('arxiv', 'EMAIL_SOURCE_ARXIV_RATE_LIMITED', 'No arXiv seat for the digest');
        }
      },
    });
    return parseArxivDigestFeed(await response.text(), follows);
  });
}

function publicSubscription(subscription: Subscription | null, email: string) {
  return {
    enabled: Boolean(subscription?.enabled),
    frequency: DIGEST_FREQUENCY,
    maxPapers: subscription?.maxPapers || 5,
    language: subscriptionLanguage(subscription),
    email,
    lastSentAt: subscription?.lastSentAt || null,
    lastTestAt: subscription?.lastTestAt || null,
  };
}

const DELIVERY_STATE_FIELDS: Array<keyof DeliveryState> = [
  'lastCheckedAt',
  'lastSentAt',
  'citationThrough',
  'citationLookupWeek',
  'lastTestAt',
  'sentPaperKeys',
  'lastDelivery',
  'lastTestDelivery',
  'heldDigest',
  'owedCurrentWeek',
];

function deliveryStateKey(subscriptionKey: string, subscription: Subscription | null) {
  const uid = String(subscriptionKey || '').startsWith(SUBSCRIPTION_PREFIX)
    ? String(subscriptionKey).slice(SUBSCRIPTION_PREFIX.length)
    : String(subscriptionKey || '');
  const stateId = cleanText(subscription?.stateId, 80).replace(/[^a-zA-Z0-9_-]/g, '');
  return stateId
    ? `${DELIVERY_STATE_PREFIX}${uid}:${stateId}`
    : `${DELIVERY_STATE_PREFIX}${uid}`;
}

function deliveryStateFromSubscription(subscription: Subscription = {}): DeliveryState {
  return Object.fromEntries(DELIVERY_STATE_FIELDS
    .filter(field => subscription?.[field] !== undefined)
    .map(field => [field, subscription[field]]));
}

function stripDeliveryState(subscription: Subscription = {}) {
  const clean = { ...subscription };
  DELIVERY_STATE_FIELDS.forEach(field => { delete clean[field]; });
  return clean;
}

function subscriptionGeneration(subscription: Subscription = {}) {
  const stateId = cleanText(subscription.stateId, 80);
  if (stateId) return `state:${stateId}`;
  return `legacy:${cleanText(
    subscription.unsubscribeToken || subscription.createdAt || subscription.uid,
    200,
  )}`;
}

function heldDigestSelectionKey(subscription: Subscription = {}) {
  const follows = (subscription.follows || []).map(follow => JSON.stringify([
    follow.type,
    follow.canonicalId,
    follow.externalIds?.ror || '',
    follow.metadata?.query || '',
    [...new Set(followCategoryIds(follow))].sort(),
  ])).sort();
  // Interests only choose an edition while there are no follows; added last,
  // so a held edition of a reader with follows keeps the key it was held under.
  const interests = follows.length ? [] : sanitizeInterests(subscription.interests);
  return JSON.stringify([subscription.email || '', subscription.maxPapers || 5, follows, ...(interests.length ? [interests] : [])]);
}

function subscriptionUid(key: string) {
  const name = String(key || '');
  return name.startsWith(SUBSCRIPTION_PREFIX) ? name.slice(SUBSCRIPTION_PREFIX.length) : name;
}

type StoredSlot = SubscriptionSlot<Subscription>;

export function configuredEmailSubscriptionStore(env: WorkerEnv) {
  return env.EMAIL_SUBSCRIPTIONS;
}

async function callSubscriptionStore(env: WorkerEnv, uid: string, payload: SubscriptionStorePayload) {
  const namespace = configuredEmailSubscriptionStore(env);
  if (!namespace) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const response = await namespace.get(namespace.idFromName(uid)).fetch('https://papertok.internal/email-subscription', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const slot = await response.json<StoredSlot>().catch(() => null);
  if ((!response.ok && response.status !== 409) || !slot || !Number.isInteger(slot.version)) {
    throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
  }
  return { accepted: response.ok, slot };
}

/**
 * Where the subscription is the record. The deploy has two phases
 * (worker/README.md#email-digest-subscription-deploy): while
 * `EMAIL_SUBSCRIPTION_SOURCE` is `kv` (phase 1, set in wrangler.toml), the KV
 * record is the subscription, as before the object existed, and the reader's
 * object only learns every unsubscribe, deletion and re-subscription, so that
 * phase 2 (`object`) never moves in a record that was cancelled.
 */
function subscriptionInKv(env: WorkerEnv) {
  return cleanText(env.EMAIL_SUBSCRIPTION_SOURCE, 20).toLowerCase() === 'kv';
}

/**
 * Tells the reader's object that the KV record is cancelled (`migratable:
 * false`, before the record is deleted) or live again (`true`, before a save
 * writes it). Strongly consistent, unlike the KV delete that follows. An
 * unsubscribe link's `token` makes the close land only while the object holds
 * that token or none (email-subscription-store.ts), and `expectedVersion` only
 * on the version its check read; `accepted` is false when it did not. A mark
 * that deleted a record the object held answers with the cleanup journal.
 */
async function markSubscription(env: WorkerEnv, uid: string, migratable: boolean, token?: string, expectedVersion?: number) {
  return callSubscriptionStore(env, uid, { action: 'mark', migratable, token, expectedVersion });
}

/**
 * Phase 1: the KV record, with the object version its save reopened as its
 * version, or `null` when KV holds no record (only the index phase 2 leaves, or nothing).
 * `revision` is the object version the save that wrote it reopened (0 for a
 * record no phase 1 save wrote): a KV read whose revision is behind the object
 * may be an older record than the last save.
 */
async function readKvRecord(env: WorkerEnv, uid: string, cacheTtl?: number): Promise<(StoredSlot & { revision: number }) | null> {
  const store = env.NOTIFICATION_STORE;
  if (!store) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const key = `${SUBSCRIPTION_PREFIX}${uid}`;
  const record = await (cacheTtl ? store.get<Subscription>(key, { type: 'json', cacheTtl }) : store.get<Subscription>(key, 'json'));
  return record?.unsubscribeToken
    ? { version: Number(record.version) || 0, subscription: storedRecord(record), migratable: true, revision: Number(record.revision) || 0 }
    : null;
}

/**
 * Phase 1 reads a reader that phase 2 already moved (KV holds only the index)
 * from their object, and never moves them back: a phase 1 Worker still running
 * beside phase 2, or one a rollback brought back, would otherwise empty the
 * object that phase 2 reads, and a stale KV read there would lose the reader.
 *
 * A KV record is also checked against the object: an object a cancellation
 * closed means the record is a stale copy, so it reads as no subscription and
 * a sync, the digest or a retry cannot act on it. A phase 1 save reopens the
 * object before it writes KV, so a real re-subscription is never hidden.
 */
async function readPhase1Slot(env: WorkerEnv, uid: string) {
  const first = await readKvRecord(env, uid);
  const { slot } = await callSubscriptionStore(env, uid, { action: 'read' });
  // A record written before the last cancellation is a cached copy of the
  // cancelled subscription, even once a save reopened the object: it reads as a
  // miss, so its token and settings never answer for the re-subscription.
  const sinceCancelled = (record: typeof first) => (record && record.revision >= (slot.cancelledAt || 0) ? record : null);
  let kv = sinceCancelled(first);
  // A miss over an object a save reopened may be a cached miss of the record
  // that save wrote: read once more with the shortest cache KV allows.
  if (!kv && !slot.subscription && slot.migratable && slot.version > 0) kv = sinceCancelled(await readKvRecord(env, uid, KV_MIN_CACHE_TTL_SECONDS));

  // A reader phase 2 moved is read from their object even when a cached KV copy
  // still holds the full record: acting on that copy would reopen and empty it.
  if (kv && !slot.subscription) {
    const cancelled = !slot.migratable && !slot.subscription;
    // The object's cleanup journal goes with the KV record: a cancellation
    // removes what it lists before the schedule key (deleteScheduleIndex).
    const cleanup = slot.cleanup ? { cleanup: slot.cleanup } : {};
    // `behind`: the record may be older than the last save (see readKvRecord),
    // so the last check before a send would cancel a digest prepared from it.
    return {
      slot: cancelled ? { ...kv, subscription: null, migratable: false, ...cleanup } : { ...kv, reactivation: slot.reactivation, consentRevision: slot.consentRevision, ...cleanup },
      inKv: true,
      objectVersion: slot.version,
      behind: !cancelled && kv.revision !== slot.version,
    };
  }
  // No KV record, yet a save reopened the object: that read may be a cached
  // miss of a record the save wrote, so the reader is held, not absent. A
  // cancellation closes the object, so a cancelled reader never reads as held.
  // `token` is the unsubscribe token that save gave the subscription, so a
  // save computed from this miss keeps the links of its earlier emails.
  const behind = !slot.subscription && slot.migratable && slot.version > 0;
  // A reader the welcome opt-in subscribed (`resident`) is written to their
  // object again when they subscribe after a cancellation, never to KV. Their
  // schedule key then only ever holds the index, so an index write of the
  // opt-in or of a sync that lands late puts the same value and cannot replace
  // a record.
  return { slot, inKv: !slot.subscription && !slot.resident, objectVersion: slot.version, behind, token: behind ? slot.token : undefined };
}

/**
 * Phase 1: closes the reader's object before a cancellation deletes the KV
 * record, even when this read finds no record, since it may be a stale one.
 * Returns what the reader held first, because closing drops the object's copy.
 * The KV record is deleted here, whatever the read found, unless the journal
 * lists entries (`indexKept`): once the object is closed, every later phase 1
 * read treats a KV record as a stale copy.
 * With an unsubscribe link's `token`, nothing is closed or deleted when a save
 * reopened the object for another subscription, or, with `expectedVersion`,
 * when anything changed the object since the link's check (`closed: false`).
 * Account deletion passes `keys`, which gets the link index and delivery state
 * of what the cancellation ends before the close: a retry after the close
 * answer was lost finds the object closed and empty.
 * `indexKept`: phase 1 left the KV key for the caller to delete once the
 * object's cleanup journal is empty (deleteScheduleIndex).
 */
async function closeBeforeCancelling(env: WorkerEnv, uid: string, token?: string, expectedVersion?: number, keys?: Set<string>) {
  const keep = (ending: Subscription | null) => {
    if (!keys || !ending) return;
    keys.add(deliveryStateKey(uid, ending));
    if (ending.unsubscribeToken) keys.add(`${UNSUBSCRIBE_PREFIX}${ending.unsubscribeToken}`);
  };
  if (!subscriptionInKv(env)) {
    // Phase 2: a record that reads as missing may be a cached miss of one a
    // Worker from before the object saved. A cancellation closes the object
    // whatever was read, so no later read moves that record in. The close
    // lands only on the version read: a record another request moved in, or a
    // save, since then is read again and cancelled with its token and delivery
    // state instead of dropped unseen. A link's close is checked by the link.
    for (let attempt = 0; attempt < SUBSCRIPTION_WRITE_ATTEMPTS; attempt += 1) {
      const slot = await readSubscriptionSlot(env, uid);
      // An open object whose record has not moved in still names the token
      // its last save gave the subscription. A KV read too old to move in
      // names that subscription's delivery state only when it is a copy of
      // the same subscription: a stale copy of one cancelled since names that
      // one's, and a cached miss names none. The cancellation removes what is named.
      const unmoved = slot.migratable && (slot.token || slot.unmoved)
        ? { ...slot.unmoved, unsubscribeToken: slot.token || slot.unmoved?.unsubscribeToken }
        : null;
      const ending = slot.subscription ?? unmoved;
      keep(ending);
      const closed = !slot.migratable || (await markSubscription(env, uid, false, token, expectedVersion ?? slot.version)).accepted;
      if (!closed && expectedVersion === undefined) continue;
      return { closed, held: closed ? ending : null, indexKept: false };
    }
    throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
  }
  const { slot } = await readPhase1Slot(env, uid);
  keep(slot.subscription);
  const close = await markSubscription(env, uid, false, token, expectedVersion);
  if (!close.accepted) return { closed: false, held: null, indexKept: false };
  // While the cleanup journal lists entries (the read's, or the one this mark
  // added for a record the object held), the schedule key is how a later
  // request finds this reader: it goes once they are removed (deleteScheduleIndex).
  const indexKept = Boolean((close.slot.cleanup ?? slot.cleanup)?.length);
  if (!indexKept) await kvWrite(() => env.NOTIFICATION_STORE!.delete(`${SUBSCRIPTION_PREFIX}${uid}`));
  return { closed: true, held: slot.subscription, indexKept };
}

/**
 * The reader's subscription as their object holds it (email-subscription-store.ts).
 * An object that is still open (never written, never closed by a Worker that
 * handled an unsubscribe) takes, once, the KV record that a Worker from before
 * the object saved; from then on the object is the only record, and a KV copy
 * of any age is never read again. An object a cancellation closed never takes
 * one, however stale the KV copy that still holds it.
 *
 * KV reads can be stale: an unsubscribe a Worker from before phase 1 handled
 * deletes the KV record, and a copy cached here can still hold it, without any
 * mark in the object. The record is read with the shortest cache KV allows and
 * read again after the move; when it is gone by then, the move is undone. That
 * only narrows the case phase 1 exists for: phase 2 follows once no Worker from
 * before phase 1 runs (see worker/README.md). A KV read older than the last
 * phase 1 save is not moved either: until a read returns that save's record,
 * the reader reads as not subscribed and nothing is moved.
 */
async function readSubscriptionSlot(env: WorkerEnv, uid: string): Promise<StoredSlot & { unmoved?: Subscription; migrated?: boolean; migratedLink?: boolean }> {
  if (subscriptionInKv(env)) return (await readPhase1Slot(env, uid)).slot;
  const { slot } = await callSubscriptionStore(env, uid, { action: 'read' });
  const store = env.NOTIFICATION_STORE;
  if (!slot.migratable || !store) return slot;
  const key = `${SUBSCRIPTION_PREFIX}${uid}`;
  const readLegacy = () => store.get<Subscription>(key, { type: 'json', cacheTtl: KV_MIN_CACHE_TTL_SECONDS });
  const legacy = await readLegacy();
  if (!legacy?.unsubscribeToken) {
    // A record without a token cannot be moved or unsubscribed from; drop the
    // personal copy and keep only what an index holds.
    if (legacy && Object.keys(legacy).some(field => field !== 'uid')) await store.delete(key);
    return slot;
  }
  // Only the record the last phase 1 save wrote moves: its revision is the
  // object version that save reached (0 before any save). Any other revision is
  // a stale KV read of an older record, so the reader moves on a later read.
  // `unmoved` lets a cancellation remove that record's token and delivery
  // state (closeBeforeCancelling), and a save of the same subscription keep
  // them (changeSubscription).
  if ((Number(legacy.revision) || 0) !== slot.version) return { ...slot, unmoved: legacy };
  const moved = await callSubscriptionStore(env, uid, { action: 'write', expectedVersion: slot.version, subscription: storedRecord(legacy) });
  // A phase 1 save that reopened the object first (while two versions run
  // during the switch) makes what was read an older copy too.
  if (!moved.accepted) return moved.slot.subscription || !moved.slot.migratable ? moved.slot : { ...moved.slot, unmoved: legacy };
  if (!await readLegacy()) {
    const undone = await callSubscriptionStore(env, uid, { action: 'write', expectedVersion: moved.slot.version, subscription: null });
    return undone.slot;
  }
  // Restore a missing unsubscribe link before extending the schedule index,
  // so a failed link write does not leave a fresh 120-day index over a broken
  // link (and an existing link is not rewritten during a cancellation's read).
  let migratedLink = false;
  if (moved.slot.subscription?.enabled) {
    const linkKey = `${UNSUBSCRIBE_PREFIX}${legacy.unsubscribeToken}`;
    if (await store.get(linkKey) !== uid) {
      await store.put(linkKey, uid, { expirationTtl: LINK_INDEX_TTL_SECONDS });
      migratedLink = true;
    }
  }
  // Leave KV only the index a save writes, not a second copy of the record.
  await store.put(key, JSON.stringify({ uid }), { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
  return { ...moved.slot, migrated: true, migratedLink };
}

function withVersion(slot: StoredSlot): Subscription | null {
  return slot.subscription ? { ...slot.subscription, version: slot.version } : null;
}

function storedRecord(subscription: Subscription) {
  const record = { ...subscription };
  delete record.version;
  delete record.revision;
  return record;
}

/**
 * Writes what `next` makes of the reader's current subscription: a record,
 * `null` to delete it, or `undefined` to leave it. A write that lost the race
 * to another one is computed again from the record that won.
 *
 * `behind`: the read may not show the reader's latest record. With
 * `current`, a phase 1 KV record is older than the last save (readPhase1Slot);
 * without it, a phase 1 save reopened the object and its record may exist
 * where the read missed it: a cached miss, an older KV copy, or a record lost
 * for good, which KV cannot tell apart. `sameSubscription` is an older KV copy
 * that names the token the object holds (phase 2). `heldToken` is the token
 * the object holds where a phase 1 KV read found no record (readPhase1Slot).
 */
async function changeSubscription(
  env: WorkerEnv,
  uid: string,
  next: (current: Subscription | null, behind: boolean, sameSubscription?: Subscription, heldToken?: string) => Subscription | null | undefined | Promise<Subscription | null | undefined>,
) {
  let phase1 = subscriptionInKv(env) ? await readPhase1Slot(env, uid) : null;
  let slot: StoredSlot & { unmoved?: Subscription } = phase1 ? phase1.slot : await readSubscriptionSlot(env, uid);
  for (let attempt = 0; phase1?.inKv && attempt < SUBSCRIPTION_WRITE_ATTEMPTS; attempt += 1) {
    // Phase 1: KV is the record. The object hears first, so no later read sees
    // the record as anything but what this write makes it. Reopening it lands
    // only on the object version this record was computed from: a cancellation
    // in between closed it, and the write is computed again from what it left.
    // A reader phase 2 moved stays in their object and is written below.
    const previous = slot.subscription;
    const record = await next(previous, phase1.behind, undefined, phase1.token);
    if (record === undefined) return { changed: false, previous, subscription: withVersion(slot), inKv: true, slot };
    const key = `${SUBSCRIPTION_PREFIX}${uid}`;
    if (record === null) {
      // The key stays while the cleanup journal lists entries, as in closeBeforeCancelling.
      const cleanup = (await markSubscription(env, uid, false)).slot.cleanup ?? slot.cleanup;
      if (!cleanup?.length) await kvWrite(() => env.NOTIFICATION_STORE!.delete(key));
      return { changed: true, previous, subscription: null, inKv: true, slot: { ...slot, cleanup }, indexKept: Boolean(cleanup?.length) };
    }
    // The object keeps the record's token, which the unsubscribe link checks
    // while KV may still return the index and record of a cancelled subscription.
    const reopened = await callSubscriptionStore(env, uid, { action: 'mark', migratable: true, expectedVersion: phase1.objectVersion, token: record.unsubscribeToken, email: record.email });
    if (reopened.accepted) {
      // The object's version, not one past the KV read: that read may be stale,
      // and two saves computed from it would write the same version.
      const version = reopened.slot.version;
      // Tried once more a second later: the schedule's renewal may have just written this key.
      await kvWrite(() => env.NOTIFICATION_STORE!.put(key, JSON.stringify({ ...storedRecord(record), version, revision: version }), { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS }));
      return { changed: true, previous, subscription: withVersion({ version, subscription: storedRecord(record), migratable: true }), inKv: true, slot: reopened.slot };
    }
    phase1 = await readPhase1Slot(env, uid);
    slot = phase1.slot;
  }
  if (phase1?.inKv) throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
  for (let attempt = 0; attempt < SUBSCRIPTION_WRITE_ATTEMPTS; attempt += 1) {
    const previous = slot.subscription;
    // An open object that a phase 1 save reopened and whose record has not
    // moved in: the KV read missed that record, returned an older copy, or the
    // record is lost (see readSubscriptionSlot).
    const behind = !previous && slot.migratable && slot.version > 0;
    // An older copy that names the token the object holds is the same
    // subscription, so a save keeps its token and delivery state: the links of
    // its earlier emails still cancel, a later cancellation names that state,
    // and the papers it records as sent are not sent again.
    const sameSubscription = behind && slot.token && slot.unmoved?.unsubscribeToken === slot.token ? slot.unmoved : undefined;
    const record = await next(previous, behind, sameSubscription);
    if (record === undefined) return { changed: false, previous, subscription: withVersion(slot), inKv: false, slot };
    const result = await callSubscriptionStore(env, uid, {
      action: 'write',
      expectedVersion: slot.version,
      subscription: record && storedRecord(record),
    });
    // A deleting write's answer lists what the object's cleanup journal holds,
    // its own entry included, and so does a refused write's, the entry of a
    // cancellation that won included (email-subscription-store.ts), so the
    // slot taken from it below still names that entry's keys.
    if (result.accepted) return { changed: true, previous, subscription: withVersion(result.slot), inKv: false, slot: result.slot };
    // A phase 1 save that reopened the object in between (while two versions
    // run during the switch) leaves the copy this write read an older one.
    slot = result.slot.subscription || !result.slot.migratable ? result.slot : { ...result.slot, unmoved: slot.unmoved };
  }
  throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
}

/**
 * A read that found no subscription while the reader's object says a KV record
 * may still exist: a save or a reminder grant reopened the object and no
 * cancellation closed it since, so the miss may be a cached or not yet moved
 * KV record, not an unsubscribe.
 */
function waitingForKv(slot: StoredSlot) {
  return slot.migratable && !slot.subscription && (slot.version > 0 || Boolean(slot.reactivation));
}

/**
 * `behind`: phase 1 read a KV record behind the object (see readPhase1Slot).
 * `settled`: refuse with `EMAIL_UNAVAILABLE` when the read is waiting for KV,
 * rather than answer as not subscribed.
 */
async function loadSubscriptionRecord(env: WorkerEnv, key: string, read?: Awaited<ReturnType<typeof readPhase1Slot>>, settled = false) {
  const phase1 = read ?? (subscriptionInKv(env) ? await readPhase1Slot(env, subscriptionUid(key)) : null);
  const slot = phase1 ? phase1.slot : await readSubscriptionSlot(env, subscriptionUid(key));
  if (settled && waitingForKv(slot)) throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
  const subscription = withVersion(slot);
  if (!subscription) return null;
  const stateKey = deliveryStateKey(key, subscription);
  const state = await env.NOTIFICATION_STORE!.get<DeliveryState>(stateKey, 'json');
  const migrated = !phase1 && 'migrated' in slot && Boolean(slot.migrated);
  const migratedLink = !phase1 && 'migratedLink' in slot && Boolean(slot.migratedLink);
  return { subscription, state, stateKey, behind: Boolean(phase1?.behind), migrated, migratedLink };
}

function subscriptionWithState(record: NonNullable<Awaited<ReturnType<typeof loadSubscriptionRecord>>>) {
  return {
    ...record.subscription,
    ...deliveryStateFromSubscription(record.subscription),
    ...(record.state || {}),
  };
}

async function loadSubscriptionWithState(env: WorkerEnv, key: string, settled = false) {
  const record = await loadSubscriptionRecord(env, key, undefined, settled);
  return record && subscriptionWithState(record);
}

async function updateDeliveryState(env: WorkerEnv, key: string, expectedSubscription: Subscription | null, buildPatch: (state: DeliveryState, subscription: Subscription) => DeliveryState) {
  const subscription = withVersion(await readSubscriptionSlot(env, subscriptionUid(key)));
  if (!subscription) return null;
  if (
    expectedSubscription
    && subscriptionGeneration(subscription) !== subscriptionGeneration(expectedSubscription)
  ) {
    return null;
  }
  const stateKey = deliveryStateKey(key, subscription);
  const storedState = await env.NOTIFICATION_STORE!.get<DeliveryState>(stateKey, 'json');
  const currentState = {
    ...deliveryStateFromSubscription(subscription),
    ...(storedState || {}),
  };
  const mergedState = { ...currentState, ...buildPatch(currentState, subscription) };
  await env.NOTIFICATION_STORE!.put(stateKey, JSON.stringify(mergedState), {
    expirationTtl: DELIVERY_STATE_TTL_SECONDS,
  });
  return { ...subscription, ...mergedState };
}

/**
 * Deletes the reader's subscription in their object first, so no later read
 * finds it, then the KV indexes and delivery state that pointed at it. A save
 * from another tab can land between the two steps, and its index write can
 * come before this delete, so the index is put back when the object holds a
 * subscription again; without it the schedule would skip that reader.
 *
 * An unsubscribe link passes its `token`: the object then cancels only the
 * subscription that holds it, in the same request that checks it, and a save
 * that subscribed the reader again since the link was checked is left alone.
 * Returns false when that save's subscription holds the object, or when the
 * object moved past `expectedVersion`.
 */
async function deleteSubscription(env: WorkerEnv, uid: string, subscription: Subscription | null, token?: string, expectedVersion?: number) {
  if (!env.NOTIFICATION_STORE) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const { closed, held, indexKept } = await closeBeforeCancelling(env, uid, token, expectedVersion);
  if (!closed) return false;
  const change = await changeSubscription(env, uid, current => (
    current && (!token || current.unsubscribeToken === token) ? null : undefined
  ));
  const { changed, previous } = change;
  if (!changed && previous) {
    // A save subscribed the reader again after the close landed, so the link
    // leaves that subscription alone. The close still ended the link's
    // subscription, and nothing later names its delivery state, so it goes
    // now; the link removes its index (handleEmailUnsubscribe).
    const keys = new Set([held, subscription].filter(Boolean).map(record => deliveryStateKey(uid, record)));
    // Defensive: no save after a close reuses the ended delivery state today; if one did, this keeps it.
    keys.delete(deliveryStateKey(uid, previous));
    await Promise.all([...keys].map(key => env.NOTIFICATION_STORE!.delete(key)));
    return false;
  }
  // What the cancellation ended: the record its write deleted, the one its
  // close dropped, and the link's. A save that lands between the close and the
  // write, where the record had not moved in, makes them two subscriptions.
  const ended = [previous, held, subscription].filter((record): record is Subscription => Boolean(record));
  const keys = new Set((ended.length ? ended : [null]).map(record => deliveryStateKey(uid, record)));
  ended.forEach(record => { if (record.unsubscribeToken) keys.add(`${UNSUBSCRIBE_PREFIX}${record.unsubscribeToken}`); });
  await Promise.all([...keys].map(key => env.NOTIFICATION_STORE!.delete(key)));
  // Also deletes and acknowledges what the object's cleanup journal lists,
  // this cancellation's entry included, before the schedule key.
  await deleteScheduleIndex(env, uid, keys, { slot: change.slot, indexKept: indexKept || Boolean(change.indexKept) });
  return true;
}

/**
 * Deletes the KV keys that the reader's object lists in its cleanup journal
 * (`CleanupEntry`, email-subscription-store.ts): the delivery state and link
 * index of each record the object deleted, whose request may have failed
 * before it deleted them. Never the keys of the subscription `slot` holds, and
 * not those in `deleted`, which this request removed already. Returns the
 * entries to acknowledge once deleted; a failed delete throws, so none is, and
 * the next request that meets the reader deletes them again.
 */
async function deleteJournaledKeys(env: WorkerEnv, uid: string, slot: StoredSlot, deleted = new Set<string>()) {
  const entries = slot.cleanup ?? [];
  // Defensive: tokens and state ids are random, so no entry names a later subscription's keys today; if one did, this keeps them.
  const live = new Set([slot.subscription?.unsubscribeToken, slot.token].filter(Boolean).map(token => `${UNSUBSCRIBE_PREFIX}${token}`));
  if (slot.subscription) live.add(deliveryStateKey(uid, slot.subscription));
  const keys = new Set(entries.flatMap(entry => [
    deliveryStateKey(uid, { stateId: entry.stateId }),
    ...(entry.token ? [`${UNSUBSCRIBE_PREFIX}${entry.token}`] : []),
  ]));
  await Promise.all([...keys].filter(key => !live.has(key) && !deleted.has(key)).map(key => env.NOTIFICATION_STORE!.delete(key)));
  return entries.map(entry => entry.at);
}

/**
 * Removes the entries `done` names from the object's journal and returns what
 * the object holds afterwards, entries added since included; sends nothing,
 * and returns null, when there are none.
 */
async function acknowledgeCleanup(env: WorkerEnv, uid: string, done: number[]) {
  return done.length ? (await callSubscriptionStore(env, uid, { action: 'read', ack: done })).slot : null;
}

/**
 * Removes the reader's schedule index, then puts it back when their object
 * holds an enabled subscription again: a save from another tab can write its
 * index just before this delete, and the schedule would skip that reader.
 * First it deletes what the object's cleanup journal lists (except the keys in
 * `deleted`, which the caller removed) and acknowledges it. The index stays
 * while entries remain, since it is how a later request or the cron finds the
 * reader again: a failed delete or acknowledgement throws before it goes.
 * A cancellation passes the slot it read or wrote last (`known`), so an empty
 * journal costs no request; the schedule reads the object here. In phase 2
 * the index is put back when an entry appears after the delete. Phase 1
 * deletes the KV key the cancellation kept (`indexKept`). That key may hold
 * the record itself, so phase 1 keeps it when a save reopened the object
 * since, and puts it back only for a reader whose record the object holds.
 * Phase 2 keeps it too while the object's latest answer shows it open.
 */
async function deleteScheduleIndex(env: WorkerEnv, uid: string, deleted?: Set<string>, known?: { slot: StoredSlot; indexKept: boolean }) {
  const indexKey = `${SUBSCRIPTION_PREFIX}${uid}`;
  const phase1 = subscriptionInKv(env);
  const slot = known ? known.slot : (await callSubscriptionStore(env, uid, { action: 'read' })).slot;
  const after = await acknowledgeCleanup(env, uid, await deleteJournaledKeys(env, uid, slot, deleted));
  if (after?.cleanup?.length || (phase1 && after?.migratable)) return;
  if (phase1) {
    if (known?.indexKept) await kvWrite(() => env.NOTIFICATION_STORE!.delete(indexKey));
    // In phase 1 a key that holds the record itself is not an index.
    if (await readKvRecord(env, uid)) return;
  } else if ((after ?? slot).migratable) {
    // In phase 2 the key may still be a record while the object is open: it
    // has not moved in yet, and a read that missed it may be a stale one, so
    // a later window moves it. The acknowledgement's answer is the latest: a
    // phase 1 save during the switch may have reopened the object since the
    // cancellation's write and put its record at this key.
    return;
  }
  await kvWrite(() => env.NOTIFICATION_STORE!.delete(indexKey));
  const { slot: now } = await callSubscriptionStore(env, uid, { action: 'read' });
  if (now.subscription?.enabled || (!phase1 && now.cleanup?.length)) await env.NOTIFICATION_STORE!.put(indexKey, JSON.stringify({ uid }), { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
}

/**
 * Account deletion: drop the newsletter records even when the account never
 * subscribed. Missing KV is not a failure here — there is nothing to erase.
 * A retry passes the same `keys`: once the subscription is gone, only the
 * earlier attempt still knows its unsubscribe index and delivery state.
 */
export async function purgeEmailSubscription(env: WorkerEnv, uid: string, keys = new Set<string>()) {
  if (!env?.NOTIFICATION_STORE || !uid) return { purged: false };
  const key = `${SUBSCRIPTION_PREFIX}${uid}`;
  // A KV record that a closed object hides (one a Worker from before the
  // object saved) still names its token and delivery state, which the reads
  // below treat as cancelled and do not return. Phase 1 reads it first, since
  // closeBeforeCancelling deletes it; phase 2's object steps never delete the
  // KV key, so it is read after them there, and a failed KV read cannot stop
  // a deleted account's subscription being cleared from its object.
  const collectHiddenRecord = async () => {
    const raw = await env.NOTIFICATION_STORE!.get<Subscription>(key, 'json');
    if (raw?.unsubscribeToken) keys.add(`${UNSUBSCRIBE_PREFIX}${raw.unsubscribeToken}`).add(deliveryStateKey(uid, raw));
  };
  if (subscriptionInKv(env)) await collectHiddenRecord();
  // `keys` gets what the close ends before it lands: a retry after the close
  // or a later step fails finds no record to learn its token and delivery state from.
  const { held } = await closeBeforeCancelling(env, uid, undefined, undefined, keys);
  const { previous: changed, slot } = await changeSubscription(env, uid, current => (current ? null : undefined));
  if (!subscriptionInKv(env)) await collectHiddenRecord();
  const previous = changed || held;
  keys.add(key).add(deliveryStateKey(uid, previous || { uid }));
  if (previous?.unsubscribeToken) keys.add(`${UNSUBSCRIBE_PREFIX}${previous.unsubscribeToken}`);
  // While the object's cleanup journal lists entries (this purge's own
  // deletion included), the schedule key stays until they are deleted and
  // acknowledged, in one more request, and while any remain: it is how a
  // later request or the cron finds them.
  const journaled = Boolean(slot.cleanup?.length);
  await Promise.all([...keys].filter(pending => !journaled || pending !== key).map(pending => (
    pending === key ? kvWrite(() => env.NOTIFICATION_STORE!.delete(pending)) : env.NOTIFICATION_STORE!.delete(pending)
  )));
  if (!journaled) return { purged: true };
  const after = await acknowledgeCleanup(env, uid, await deleteJournaledKeys(env, uid, slot, keys));
  if (!after?.cleanup?.length) await kvWrite(() => env.NOTIFICATION_STORE!.delete(key));
  return { purged: true };
}

/**
 * Account deletion, once the sign-in account is gone: the reader's object keeps
 * its marks for 30 more days, then deletes them (forget in
 * email-subscription-store.ts). Never before the Auth delete, which can still be
 * refused and the account kept. It reads no KV, so a purge that KV fails does
 * not leave the object without its end date.
 */
export async function endEmailSubscription(env: WorkerEnv, uid: string) {
  if (!env.EMAIL_SUBSCRIPTIONS) return;
  await callSubscriptionStore(env, uid, { action: 'forget' });
}

/** The follows and previews of a request body, as a subscription stores them. */
function digestBodyItems(body: Pick<PreferencesBody, 'follows' | 'previewItems'>) {
  return {
    follows: Array.isArray(body.follows)
      ? (body.follows.map(sanitizeFollow).filter(Boolean) as Follow[]).slice(0, MAX_FOLLOWS)
      : [],
    previewItems: Array.isArray(body.previewItems)
      ? (body.previewItems.map(sanitizePaper).filter(Boolean) as DigestPaper[]).slice(0, MAX_PREVIEW_ITEMS)
      : [],
  };
}

/**
 * The record a save or an opt-in stores, made from the reader's `current` one.
 * `state` is the delivery state read for `current`: with one, the copies of its
 * fields that a record from before delivery states still carries are dropped.
 * `sameSubscription` and `heldToken` are changeSubscription's.
 */
function subscriptionRecord({ current, state, settings, identity, follows, previewItems, interests, sameSubscription, heldToken }: {
  current: Subscription | null; state: DeliveryState | null; settings: Partial<Preferences>; identity: EmailIdentity;
  follows: Follow[]; previewItems: DigestPaper[]; interests: string[]; sameSubscription?: Subscription; heldToken?: string;
}): Subscription {
  const now = new Date().toISOString();
  return {
    ...(state && current ? stripDeliveryState(current) : (current || {})),
    ...settings,
    uid: identity.uid,
    email: identity.email,
    displayName: identity.displayName,
    follows,
    previewItems,
    interests,
    // Every email of a subscription carries the same link (ENG-193).
    unsubscribeToken: current?.unsubscribeToken || sameSubscription?.unsubscribeToken || heldToken || crypto.randomUUID().replace(/-/g, ''),
    // An older KV copy of the same subscription keeps its delivery state,
    // including none for a record from before delivery states had an id.
    ...(!current ? { stateId: sameSubscription ? sameSubscription.stateId : crypto.randomUUID().replace(/-/g, '') } : {}),
    createdAt: current?.createdAt || now,
    updatedAt: now,
  };
}

/**
 * What an opt-in decides from, read the way every write reads the reader.
 * `current`: the reader's record, in KV (a phase 1 record written since
 * the last cancellation) or in their object. `behind`: no record was read, yet
 * the object says one may exist where this read cannot show it (waitingForKv,
 * or a KV copy too old to move in). `objectVersion` is always the object's own
 * version, never a KV record's `version` or `revision`. `unannounced` is the
 * token of a subscription a welcome yes created in the object whose start no
 * request has been answered with yet. `indexOnly`: the record is in the
 * reader's object and their schedule key only ever holds the index (phase 2,
 * or a reader the welcome opt-in subscribed in phase 1; see readPhase1Slot),
 * so the opt-in may write that index. A reader phase 2 moved whom a rollback
 * left in phase 1 is not one: phase 1 writes them to KV again after a
 * cancellation, where an index put that landed late would replace the record,
 * so their indexes are left to their app's sync, as before.
 */
async function readOptInState(env: WorkerEnv, uid: string) {
  const phase1 = subscriptionInKv(env) ? await readPhase1Slot(env, uid) : null;
  const slot: StoredSlot & { unmoved?: Subscription } = phase1 ? phase1.slot : await readSubscriptionSlot(env, uid);
  const current = slot.subscription;
  return {
    current,
    behind: !current && (waitingForKv(slot) || (slot.migratable && Boolean(slot.unmoved))),
    objectVersion: phase1 ? phase1.objectVersion : slot.version,
    indexOnly: Boolean(current) && !phase1?.inKv && (!phase1 || Boolean(slot.resident)),
    unannounced: slot.unannounced,
  };
}

/**
 * `POST /notifications/opt-in`: starts the weekly email for a reader who said
 * yes to it on the welcome screen, unless they have ever decided about it.
 *
 * The gate is the version of the reader's object. It is 0 only while nothing
 * has reached that object: since phase 1 every save that subscribes, every
 * unsubscribe (Settings, the email's link, the app's shut-off) and every
 * account purge raises it in the object's own transaction, and the object
 * keeps it while the account exists. So the subscription is written only at `expectedVersion: 0`,
 * in both deploy phases: a decision recorded first makes the write fail and
 * the answer `declined`, one that lands afterwards cancels the subscription as
 * usual. An unsubscribe that a Worker from before phase 1 handled left no mark
 * and does not count.
 *
 * `created` is answered at most once per account, and the reader's object
 * decides it, never a KV read. The write marks the subscription as unannounced
 * in its own transaction. The request that has written both indexes asks the
 * object to announce it (`announce`), and the one the object says yes to
 * answers `created`: the first attempt when all goes well, or the retry that
 * completes a creation whose index write failed. Every other request answers
 * `on`. An answer lost after the object announced it is not repeated.
 *
 * `consent` names the welcome wording the yes was given under and is kept only
 * as the record's `welcomeConsent`. Each wording's promise is checked here too:
 * the topics one needs a leaf interest, the first-follow one a digest follow.
 * The record goes into the object in phase 1 as well, like a reader phase 2
 * moved, so KV holds only its two indexes and never a copy with the address.
 *
 * The Worker writes the two indexes, the link first and the schedule index
 * only once the link is there, so a put that fails never leaves a reader the
 * schedule reaches and whose unsubscribe link does not work. Nothing waits on
 * them but this request: the reader's object is never held while KV answers, so
 * an unsubscribe never waits behind an index write. The indexes are not the
 * truth, only pointers the schedule and the unsubscribe link check against the
 * object. A put that lands late, after a failure, after this request gave up
 * or after a later decision, writes `{"uid"}` at a key that for this reader
 * never holds anything else (readPhase1Slot), or a link index that cancels
 * nothing once the object holds another token. After its puts the route asks
 * the object what it holds, and removes what it wrote for a subscription that
 * was cancelled meanwhile.
 *
 * One account may send ten of these an hour, counted in the quota ledger under
 * the hashed uid after the body is validated. No ORCID or Firestore read and
 * no email.
 */
async function startDigestOptIn(request: Request, env: WorkerEnv, identity: EmailIdentity) {
  const store = env.NOTIFICATION_STORE;
  if (!store) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const body = await readBoundedJson<OptInBody>(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new EmailNotificationError('EMAIL_INVALID_REQUEST', 400);
  const consent = typeof body.consent === 'string' && DIGEST_OPT_IN_CONSENTS.includes(body.consent) ? body.consent : null;
  if (!consent) throw new EmailNotificationError('EMAIL_INVALID_REQUEST', 400);
  const { follows, previewItems } = digestBodyItems(body);
  const interests = sanitizeInterests(body.interests);
  if (consent === DIGEST_CONSENT_FROM_SIGNUP ? !interests.length : !follows.length) throw new EmailNotificationError('EMAIL_FOLLOWS_REQUIRED', 409);

  const { uid, email } = identity;
  // Reserved before the reader's object or KV is touched, and not given back:
  // a refused or failed attempt has made its reads too.
  const quota = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
    periodKey: `email-opt-in:hour:${Math.floor(Date.now() / (60 * 60 * 1000))}`,
    subject: uid,
    subjectLimit: OPT_IN_ACCOUNT_HOURLY_LIMIT,
    // The hour paces one account and counts nothing app-wide.
    globalLimit: OPT_IN_ACCOUNT_HOURLY_LIMIT,
    globalAmount: 0,
  });
  if (quota.code) throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
  if (!quota.accepted) throw new EmailNotificationError('EMAIL_OPT_IN_RATE_LIMIT', 429);

  const key = `${SUBSCRIPTION_PREFIX}${uid}`;
  // Writes both indexes of a subscription the object holds, then asks the
  // object what it holds now. `created` when the object announces the start,
  // `on` when the subscription is there and was announced before, and
  // `changed` when it was cancelled or replaced while the indexes were
  // written: what this request wrote for it is then removed.
  const complete = async (subscription: Subscription, announce: boolean) => {
    const linkKey = `${UNSUBSCRIBE_PREFIX}${subscription.unsubscribeToken}`;
    let expired = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    // The link first, and the schedule index only once the link is there: the
    // schedule never reaches a reader whose unsubscribe link answers 400. One
    // deadline covers both puts, and nothing more is written once it has passed.
    const indexed = await Promise.race([
      (async () => {
        await store.put(linkKey, uid, { expirationTtl: LINK_INDEX_TTL_SECONDS });
        if (expired) return false;
        await store.put(key, JSON.stringify({ uid }), { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
        return true;
      })().catch(() => false),
      new Promise<false>((resolve) => {
        deadline = setTimeout(() => {
          expired = true;
          resolve(false);
        }, INDEX_WRITE_DEADLINE_MS);
      }),
    ]);
    clearTimeout(deadline);
    // A put that failed, or one still unanswered at the deadline. Retryable:
    // the record is in the object, and the retry writes both indexes again.
    if (!indexed) throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
    const { slot } = await callSubscriptionStore(env, uid, announce ? { action: 'announce', token: subscription.unsubscribeToken } : { action: 'read' });
    if (slot.subscription?.unsubscribeToken === subscription.unsubscribeToken) return slot.announced ? 'created' as const : 'on' as const;
    // Best effort, each step tried once more after a second: KV refuses a
    // second write to one key within a second, and these keys were written
    // just now. The answer is what the object holds either way. What is left
    // goes by itself: the link index expires (LINK_INDEX_TTL_SECONDS), and the
    // schedule's next window removes an index that points at no subscription.
    // The log names no error text: a KV error can quote the key, and with it
    // the unsubscribe token or the uid.
    const tidy = (step: () => Promise<unknown>) => kvWrite(step).catch((error: unknown) => {
      const reason = error as { code?: unknown; name?: unknown } | null;
      console.warn('Could not remove an index the opt-in wrote', String(reason?.code || reason?.name || 'unknown'));
    });
    await tidy(() => store.delete(linkKey));
    // The schedule key goes only when the reader has no subscription: one
    // they made since owns it. deleteScheduleIndex leaves a record alone and
    // puts the index back if they subscribe while it runs.
    if (!slot.subscription) await tidy(() => deleteScheduleIndex(env, uid));
    return 'changed' as const;
  };
  // The answer for a reader the opt-in may not write for; null at version 0,
  // and `changed` when the reader's object moved on under this read.
  const settled = async ({ current, behind, objectVersion, indexOnly, unannounced }: Awaited<ReturnType<typeof readOptInState>>) => {
    if (current?.enabled) {
      let outcome: 'on' | 'created' = 'on';
      if (indexOnly && current.unsubscribeToken) {
        // A welcome yes created this subscription and no request was answered
        // with its start (its index write failed, or its Worker stopped): this
        // one completes it. Otherwise an index lost since is written again,
        // since this request may be its only retry; a read that misses a key
        // that exists only costs a put of the same value. A KV record (phase
        // 1) is its own schedule key, and the reader's app restores its link.
        const starting = unannounced === current.unsubscribeToken;
        const missing = starting || await Promise.all([store.get(key), store.get(`${UNSUBSCRIBE_PREFIX}${current.unsubscribeToken}`)])
          .then(([index, owner]) => !index || owner !== uid);
        if (missing) {
          const completed = await complete(current, starting);
          if (completed === 'changed') return 'changed' as const;
          outcome = completed;
        }
      }
      const state = await store.get<DeliveryState>(deliveryStateKey(key, current), 'json');
      return { outcome, preferences: publicSubscription({ ...current, ...deliveryStateFromSubscription(current), ...(state || {}) }, email) };
    }
    if (current) return { outcome: 'declined', preferences: publicSubscription(current, email) };
    // Answering `declined` here would show the digest as off while a record
    // the read missed may still send: the app retries instead.
    if (behind) throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
    return objectVersion === 0 ? null : { outcome: 'declined', preferences: publicSubscription(null, email) };
  };

  // A second read when something reached the reader's object under the first:
  // its version is then above 0 for good, so that read answers and nothing is written.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = await settled(await readOptInState(env, uid));
    if (answer === 'changed') continue;
    if (answer) return answer;
    const record: Subscription = {
      ...subscriptionRecord({ current: null, state: null, settings: sanitizePreferences({ enabled: true }), identity, follows, previewItems, interests }),
      welcomeConsent: consent,
    };
    const written = await callSubscriptionStore(env, uid, { action: 'write', expectedVersion: 0, subscription: record, welcome: true });
    if (!written.accepted) continue;
    const completed = await complete(record, true);
    if (completed !== 'changed') return { outcome: completed, preferences: publicSubscription(record, email) };
  }
  throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
}

async function saveSubscription(request: Request, env: WorkerEnv, identity: EmailIdentity) {
  if (!env.NOTIFICATION_STORE) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const store = env.NOTIFICATION_STORE;
  const body = await readBoundedJson(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new EmailNotificationError('EMAIL_INVALID_REQUEST', 400);
  }
  const preferences = sanitizePreferences(body);
  // `sync` marks the app's background refresh of follows and previews. The tab
  // that sends it may have loaded before the reader unsubscribed or changed the
  // digest elsewhere, so a sync never creates or re-enables a subscription and
  // keeps the stored settings. The reader's object orders it after every write
  // it follows, so a sync that lands after an unsubscribe finds nothing to refresh.
  const sync = body.sync === true;
  const key = `${SUBSCRIPTION_PREFIX}${identity.uid}`;
  if (!sync && !preferences.enabled) {
    await deleteSubscription(env, identity.uid, null);
    return publicSubscription(null, identity.email);
  }

  const { follows, previewItems } = digestBodyItems(body);
  const read: { state: DeliveryState | null; selectionChanged: boolean } = { state: null, selectionChanged: false };
  const { changed, subscription, inKv } = await changeSubscription(env, identity.uid, async (current, behind, sameSubscription, heldToken) => {
    // The read found no record over an object a save reopened (see
    // changeSubscription), so the reader's record may exist where this read
    // cannot show it. Answering that the digest is off would turn it off in
    // the app while the record may still send, so a sync writes nothing and
    // the app retries. In phase 1 the reader's own save writes the record
    // again with the token the object holds and a new delivery state, so a
    // record that is really lost comes back at their next save. In phase 2
    // such a save writes nothing either, unless the KV read returned an older
    // copy of the same subscription, whose token and delivery state it keeps:
    // a record that is really lost gets this answer every time, which blocks
    // switching to phase 2 (worker/README.md, phase 2).
    if (!current && behind && (sync || (!subscriptionInKv(env) && !sameSubscription))) throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
    if (sync && !current?.enabled) return undefined;
    read.state = current ? await store.get<DeliveryState>(deliveryStateKey(key, current), 'json') : null;
    const existing = current ? { ...current, ...deliveryStateFromSubscription(current), ...(read.state || {}) } : null;
    // A client that omits interests keeps the stored categories.
    const interests = sanitizeInterests(Array.isArray(body.interests) ? body.interests : current?.interests);
    if (!follows.length && !interests.length && !await readDigestOrcid(env, identity.uid)) {
      throw new EmailNotificationError('EMAIL_FOLLOWS_REQUIRED', 409);
    }
    // A sync keeps the stored settings, except from a phase 1 KV record behind
    // the object: that copy may predate the save the tab's settings came from,
    // so the tab's settings are kept, and only `enabled` stays the stored one.
    const settings = !sync ? preferences : behind ? { ...preferences, enabled: current!.enabled } : {};
    read.selectionChanged = Boolean(existing?.heldDigest) && heldDigestSelectionKey(existing!) !== heldDigestSelectionKey({
      ...current,
      ...settings,
      email: identity.email,
      follows,
      interests,
    });
    // A subscriber's app syncs on every open, usually with nothing new. In
    // phase 1 a KV record behind the object (a save whose KV write failed after
    // it reopened the object) is written again even so: the schedule holds it
    // until a save does, while Settings shows the digest as on.
    if (
      sync
      && !behind
      && current!.unsubscribeToken
      && current!.email === identity.email
      && current!.displayName === identity.displayName
      && JSON.stringify(current!.follows) === JSON.stringify(follows)
      && JSON.stringify(current!.previewItems) === JSON.stringify(previewItems)
      && JSON.stringify(current!.interests || []) === JSON.stringify(interests)
    ) {
      return undefined;
    }
    return subscriptionRecord({ current, state: read.state, settings, identity, follows, previewItems, interests, sameSubscription, heldToken });
  });
  if (!subscription?.enabled) return publicSubscription(subscription, identity.email);

  // The schedule finds subscribers by the KV index, and the unsubscribe link by
  // the token's. Both only point at the object, which a stale copy cannot
  // override. A sync that changes nothing still checks them: a save whose
  // index write failed would leave a subscriber the schedule never reaches or
  // whose unsubscribe link answers 400, and this sync may be its only retry.
  // An index left after an unsubscribe points at no subscription; the schedule removes it.
  const unsubscribeKey = `${UNSUBSCRIBE_PREFIX}${subscription.unsubscribeToken}`;
  // While KV holds the record (phase 1) the schedule's key is the record itself.
  // Otherwise a key that still holds a record, left by a move or a save whose
  // index write failed, becomes the index too, so KV keeps no copy of it.
  const [indexed, owner] = changed ? [null, null] : await Promise.all([inKv ? null : store.get<Subscription>(key, 'json'), store.get(unsubscribeKey)]);
  // The link first, and the schedule index only once the link is there, so a
  // put that fails never leaves a reader the schedule reaches and whose
  // unsubscribe link answers 400.
  if (owner !== identity.uid) await store.put(unsubscribeKey, identity.uid, { expirationTtl: LINK_INDEX_TTL_SECONDS });
  if (!inKv && !(indexed && !indexed.unsubscribeToken)) await store.put(key, JSON.stringify({ uid: identity.uid }), { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
  if (changed && read.selectionChanged) {
    await updateDeliveryState(env, key, subscription, () => ({ heldDigest: null }));
  }
  return publicSubscription({ ...subscription, ...(read.state || {}) }, identity.email);
}

function mapOpenAlexPaper(work: DigestOpenAlexWork, follow: Follow | null) {
  const doi = cleanText(work?.doi, 300).replace(/^https?:\/\/doi\.org\//i, '');
  return sanitizePaper({
    id: normalizeId(work?.id) || doi,
    doi,
    title: work?.display_name || work?.title,
    authors: (work?.authorships || []).map(authorship => authorship?.author?.display_name).filter(Boolean) as string[],
    published: work?.publication_date,
    journal: work?.primary_location?.source?.display_name,
    citationCount: work?.cited_by_count,
    openAccess: work?.open_access?.is_oa,
    landingPageUrl: work?.best_oa_location?.landing_page_url || work?.primary_location?.landing_page_url,
    // The card's own resolution: the subfield or field OpenAlex filed it under.
    area: areaKeyForPaper({ primaryTopic: work?.primary_topic }),
    abstract: usableOpenAlexAbstract(work),
    _followedEntityMatches: follow ? [follow] : [],
  });
}

function reconstructOpenAlexAbstract(index: Record<string, number[]> | null = {}) {
  const words: string[] = [];
  Object.entries(index || {}).forEach(([word, positions]) => {
    (positions || []).forEach(position => { words[position] = word; });
  });
  return words.filter(Boolean).join(' ');
}

function openAlexWorkForTopicRelevance(work: DigestOpenAlexWork = {}) {
  return {
    title: work.display_name || work.title,
    abstract: reconstructOpenAlexAbstract(work.abstract_inverted_index),
    concepts: work.concepts || [],
    topics: work.topics || [],
    primaryTopic: work.primary_topic || null,
    keywords: work.keywords || [],
    categories: work.categories || [],
  };
}

function openAlexRequestKey(url: string | URL) {
  const key = new URL(url);
  key.searchParams.delete('api_key');
  return key.toString();
}

// A digest's OpenAlex request is a public question -- a followed entity or a
// search string, plus the run date -- so readers who follow the same thing in
// one schedule run can share one answer. What is shared is the parsed response,
// before any reader-specific filter or mapping, so no digest changes. A failed
// request is dropped from the map: a later reader asks again, with the same
// retries it would have had on its own. Without a map (the test email), every
// call goes upstream as before. Answers stay whole and in memory for the rest
// of the run, so the map is capped; once full, a new question is asked unshared
// rather than pushing out an answer a later reader may still need. Reserve
// each upstream attempt once, including retries.
function fetchOpenAlexDigestPayload(
  url: URL,
  sourceReport: SourceReport | null | undefined,
  openAlexRequests: OpenAlexRequests | null,
  limit = MAX_SHARED_OPENALEX_REQUESTS,
  reserve: OpenAlexReservation | null = null,
) {
  const request = async () => {
    const response = await fetchDigestSource(url, { headers: { accept: 'application/json' } }, {
      source: 'openalex',
      report: sourceReport,
      beforeAttempt: reserve ? () => reserve(url) : undefined,
    });
    const payload = await response.json<OpenAlexPayload>();
    if (!Array.isArray(payload?.results)) {
      throw new DigestSourceError('openalex', 'EMAIL_SOURCE_OPENALEX_INVALID_RESPONSE');
    }
    return payload;
  };
  if (!openAlexRequests) return request();
  const key = openAlexRequestKey(url);
  const pending = openAlexRequests.get(key);
  if (pending) return pending;
  if (openAlexRequests.size >= limit) return request();
  const shared = request();
  openAlexRequests.set(key, shared);
  shared.catch(() => {
    if (openAlexRequests.get(key) === shared) openAlexRequests.delete(key);
  });
  return shared;
}

async function fetchOpenAlexUpdates(follow: Follow, env: WorkerEnv, now = Date.now(), sourceReport?: SourceReport | null, openAlexRequests: OpenAlexRequests | null = null, reserve: OpenAlexReservation | null = null) {
  const id = normalizeId(follow.canonicalId);
  const url = addOpenAlexCredentials(new URL('https://api.openalex.org/works'), env);
  const cutoff = new Date(now - DIGEST_FRESHNESS_DAYS * DAY_MS).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  let filter = `from_publication_date:${cutoff},to_publication_date:${today}`;

  if (follow.type === 'author' && /^A\d+$/i.test(id)) filter += `,author.id:${id}`;
  else if (follow.type === 'institution') {
    const institutionId = normalizeId(follow.externalIds?.ror || id);
    filter += /^I\d+$/i.test(institutionId)
      ? `,institutions.id:${institutionId}`
      : `,institutions.ror:https://ror.org/${institutionId}`;
  } else if (follow.type === 'topic' && /^T\d+$/i.test(id)) filter += `,topics.id:${id}`;
  else if (follow.type === 'topic' && /^C\d+$/i.test(id)) filter += `,concepts.id:${id}`;
  else {
    const searchQuery = follow.type === 'topic' ? topicSearchQuery(follow) : cleanText(follow.displayName, 200);
    if (!searchQuery) return [];
    url.searchParams.set('search', searchQuery);
  }

  url.searchParams.set('filter', filter);
  url.searchParams.set('sort', 'publication_date:desc');
  url.searchParams.set('per-page', '6');
  return trackDigestSource(sourceReport, 'openalex', async () => {
    const payload = await fetchOpenAlexDigestPayload(url, sourceReport, openAlexRequests, undefined, reserve);
    let works = payload?.results || [];
    if (follow.type === 'topic' && isQueryTopicId(id)) {
      const query = topicSearchQuery(follow);
      works = works.filter(work => filterRelevantQueryTopicPapers(
        [openAlexWorkForTopicRelevance(work)],
        { query, categoryIds: follow.metadata?.categoryIds || [] },
      ).length > 0);
    }
    return works.map(work => mapOpenAlexPaper(work, follow)).filter(Boolean);
  });
}

async function fetchExplorationUpdates(env: WorkerEnv, now: number, sourceReport: SourceReport, openAlexRequests: OpenAlexRequests | null, reserve: OpenAlexReservation) {
  const url = addOpenAlexCredentials(new URL('https://api.openalex.org/works'), env);
  const cutoff = new Date(now - 4 * DAY_MS).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  url.searchParams.set(
    'filter',
    `from_publication_date:${cutoff},to_publication_date:${today},is_retracted:false`,
  );
  url.searchParams.set('sort', 'cited_by_count:desc');
  url.searchParams.set('per-page', '8');
  return trackDigestSource(sourceReport, 'openalex', async () => {
    const payload = await fetchOpenAlexDigestPayload(url, sourceReport, openAlexRequests, undefined, reserve);
    return (payload?.results || []).map(work => mapOpenAlexPaper(work, null)).filter(Boolean);
  });
}

async function fetchProjectUpdates(follow: Follow, env: WorkerEnv, sourceReport?: SourceReport | null, openAlexRequests: OpenAlexRequests | null = null, reserve: OpenAlexReservation | null = null) {
  const requestUrl = openAireProjectPublicationsUrl(follow.canonicalId, { pageSize: 10 });
  const { results } = await trackDigestSource(sourceReport, 'openaire', async () => {
    const response = await fetchDigestSource(requestUrl, { headers: { accept: 'application/json' } }, {
      source: 'openaire',
      report: sourceReport,
    });
    return readOpenAirePage<OpenAireProduct>(await response.json());
  });
  const dois = results.flatMap(row => openAirePids(row, 'doi').map(doi => cleanText(doi, 300)).filter(Boolean)).slice(0, 10);
  if (!dois.length) return [];

  const openAlexUrl = addOpenAlexCredentials(new URL('https://api.openalex.org/works'), env);
  openAlexUrl.searchParams.set('filter', `doi:${dois.map(doi => doi.replace(/^https?:\/\/doi\.org\//i, '')).join('|')}`);
  openAlexUrl.searchParams.set('per-page', '10');
  return trackDigestSource(sourceReport, 'openalex', async () => {
    const openAlexPayload = await fetchOpenAlexDigestPayload(openAlexUrl, sourceReport, openAlexRequests, undefined, reserve);
    return (openAlexPayload?.results || []).map(work => mapOpenAlexPaper(work, follow)).filter(Boolean);
  });
}

async function mapWithConcurrency<T, Result>(items: T[], concurrency: number, mapper: (item: T) => Promise<Result>) {
  const output = new Array<PromiseSettledResult<Result>>(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        output[index] = { status: 'fulfilled', value: await mapper(items[index]) };
      } catch (error) {
        output[index] = { status: 'rejected', reason: error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return output;
}

function publicationTime(paper: DigestPaper) {
  const value = Date.parse(paper.published || '');
  return Number.isFinite(value) ? value : 0;
}

function mergePaperRecords(current: DigestPaper, paper: DigestPaper) {
  const matches = [...(current.matches || []), ...(paper.matches || [])];
  const area = current.area || paper.area;
  const abstract = (current.abstract?.length || 0) >= (paper.abstract?.length || 0)
    ? current.abstract
    : paper.abstract;
  return {
    ...current,
    ...paper,
    id: current.id || paper.id,
    doi: current.doi || paper.doi,
    title: (current.title?.length as number) >= (paper.title?.length || 0) ? current.title : paper.title,
    authors: (current.authors?.length as number) >= (paper.authors?.length || 0) ? current.authors : paper.authors,
    published: current.published || paper.published,
    journal: current.journal || paper.journal,
    url: current.url || paper.url,
    openAccess: Boolean(current.openAccess || paper.openAccess),
    citationCount: Math.max(current.citationCount || 0, paper.citationCount || 0),
    matches: matches.filter((match, index) => matches.findIndex(candidate => (
      candidate.type === match.type && candidate.canonicalId === match.canonicalId
    )) === index),
    ...(area ? { area } : {}),
    ...(abstract ? { abstract } : {}),
  };
}

function mergePapers(papers: Array<DigestPaper | null>) {
  const mergedByIdentity = new Map<string, DigestPaper>();
  (papers.filter(Boolean) as DigestPaper[]).forEach((paper) => {
    const identityKeys = paperIdentityKeys(paper);
    const existingRecords = [...new Set(identityKeys
      .map(key => mergedByIdentity.get(key))
      .filter(Boolean) as DigestPaper[])];
    if (!existingRecords.length) {
      identityKeys.forEach(key => mergedByIdentity.set(key, paper));
      return;
    }

    const next = existingRecords.reduce(
      (mergedPaper, current) => mergePaperRecords(current, mergedPaper),
      paper,
    );
    const existingSet = new Set(existingRecords);
    mergedByIdentity.forEach((value, key) => {
      if (existingSet.has(value)) mergedByIdentity.set(key, next);
    });
    identityKeys.forEach(key => mergedByIdentity.set(key, next));
  });
  return [...new Set(mergedByIdentity.values())]
    .sort((a, b) => publicationTime(b) - publicationTime(a));
}

function digestPaperScore(paper: DigestPaper, now = Date.now()) {
  const publishedAt = publicationTime(paper);
  if (
    !publishedAt
    || publishedAt > now + FUTURE_DATE_TOLERANCE_MS
    || !paper.authors?.length
    || !paper.url
  ) {
    return Number.NEGATIVE_INFINITY;
  }

  const ageDays = Math.max(0, (now - publishedAt) / DAY_MS);
  const recencyScore = 48 * Math.exp(-ageDays / 10);
  const citationScore = Math.min(22, Math.log1p(Math.max(0, paper.citationCount || 0)) * 6);
  const matchCount = new Set((paper.matches || []).map(match => (
    `${match.type}:${match.canonicalId}`
  ))).size;
  const followingScore = matchCount ? Math.min(48, 32 + (matchCount - 1) * 8) : 0;
  const metadataScore = (paper.journal ? 4 : 0) + (paper.openAccess ? 2 : 0) + 6;
  return recencyScore + citationScore + followingScore + metadataScore;
}

function getPaperFollowKeys(paper: Partial<DigestPaper> = {}) {
  return [...new Set((paper.matches || []).map(match => (
    `${match.type}:${match.canonicalId}`
  )))];
}

function sharesFollow(left: DigestPaper, right?: DigestPaper) {
  const rightKeys = new Set(getPaperFollowKeys(right));
  return getPaperFollowKeys(left).some(key => rightKeys.has(key));
}

function blockedFollowKeys(selected: DigestPaper[]) {
  if (selected.length < 2) return new Set();
  const previous = new Set(getPaperFollowKeys(selected.at(-1)));
  const beforePrevious = new Set(getPaperFollowKeys(selected.at(-2)));
  return new Set([...previous].filter(key => beforePrevious.has(key)));
}

function selectDigestPapers(papers: Array<DigestPaper | null>, {
  limit = 5,
  now = Date.now(),
  exploration = false,
  excludedKeys = [],
}: { limit?: number; now?: number; exploration?: boolean; excludedKeys?: string[] | Set<string> } = {}) {
  const excluded = excludedKeys instanceof Set ? excludedKeys : new Set(excludedKeys);
  const minimumScore = exploration ? EXPLORATION_PAPER_MIN_SCORE : FOLLOWED_PAPER_MIN_SCORE;
  const ranked = mergePapers(papers)
    .filter(paper => !paperIdentityKeys(paper).some(key => excluded.has(key)))
    .filter(paper => exploration ? !(paper.matches || []).length : (paper.matches || []).length > 0)
    .map(paper => ({ paper, score: digestPaperScore(paper, now) }))
    .filter(candidate => (
      Number.isFinite(candidate.score)
      && candidate.score >= minimumScore
      && (!exploration || (candidate.paper.citationCount as number) >= EXPLORATION_MIN_CITATIONS)
    ))
    .sort((left, right) => (
      right.score - left.score
      || publicationTime(right.paper) - publicationTime(left.paper)
      || paperKey(left.paper).localeCompare(paperKey(right.paper))
    ));

  if (exploration) return ranked.slice(0, Math.max(0, limit)).map(candidate => candidate.paper);

  const selected: DigestPaper[] = [];
  while (ranked.length && selected.length < limit) {
    const blocked = blockedFollowKeys(selected);
    const hasAlternative = blocked.size > 0 && ranked.some(candidate => (
      !getPaperFollowKeys(candidate.paper).some(key => blocked.has(key))
    ));
    let bestIndex = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    ranked.forEach((candidate, index) => {
      if (hasAlternative && getPaperFollowKeys(candidate.paper).some(key => blocked.has(key))) return;
      const adjustedScore = candidate.score - (sharesFollow(candidate.paper, selected.at(-1)) ? 8 : 0);
      if (adjustedScore > bestScore) {
        bestIndex = index;
        bestScore = adjustedScore;
      }
    });
    const [next] = ranked.splice(bestIndex >= 0 ? bestIndex : 0, 1);
    selected.push(next.paper);
  }
  return selected;
}

function digestFollowsForWindow(follows: Follow[] | undefined, now = Date.now()) {
  const allFollows = Array.isArray(follows) ? follows : [];
  if (allFollows.length <= MAX_QUERIED_FOLLOWS) return allFollows;
  const dayIndex = Math.floor(now / DAY_MS);
  const offset = dayIndex % allFollows.length;
  return allFollows.slice(offset).concat(allFollows.slice(0, offset)).slice(0, MAX_QUERIED_FOLLOWS);
}

// Email shares the exploration tier with readers' searches.
async function reserveOpenAlexForEmail(env: WorkerEnv, url: URL, now: number, test = false) {
  const { units, kind } = openAlexCostFor(url);
  const reservation = await reserveOpenAlexBudget(env, '', { units, kind, tier: 'exploration' }, new Date(now).toISOString())
    .catch(() => null);
  if (reservation && !reservation.error) return;
  const refused = reservation?.error?.status === 429;
  if (test) {
    throw refused
      ? new TestOpenAlexBudgetError('EMAIL_TEST_OPENALEX_BUDGET', 429)
      : new TestOpenAlexBudgetError('EMAIL_UNAVAILABLE', 503);
  }
  throw new DigestSourceError('openalex', refused ? 'EMAIL_SOURCE_OPENALEX_BUDGET' : 'EMAIL_SOURCE_OPENALEX_LEDGER_UNAVAILABLE');
}

function digestOpenAlexWorkId(value: unknown) {
  const id = normalizeId(value).replace(/^openalex:/i, '').toUpperCase();
  return /^W\d+$/.test(id) ? id : '';
}

function openAlexWorkDois(work: OpenAlexWork) {
  return [work.doi, work.ids?.doi, ...(work.locations || []).map(location => location.doi)]
    .map(doi => canonicalDoiOf(doi)).filter(Boolean);
}

function citedWorkIds(works: OpenAlexWork[], mine: Set<string>, notMine: Set<string>, resolved: Paper[]) {
  const accepted = new Set([...mine].filter(key => key.startsWith('openalex:')).map(digestOpenAlexWorkId).filter(Boolean));
  const attributed: string[] = [];
  for (const paper of resolved) {
    const id = digestOpenAlexWorkId(paper.openAlexId || paper.id);
    const doi = canonicalDoiOf(paper);
    if (id && !notMine.has(`doi:${doi}`)) accepted.add(id);
  }
  for (const work of works) {
    const id = digestOpenAlexWorkId(work.id);
    if (!id) continue;
    const dois = openAlexWorkDois(work);
    if (dois.some(doi => notMine.has(`doi:${doi}`))) accepted.delete(id);
    else if (dois.some(doi => mine.has(`doi:${doi}`))) accepted.add(id);
    else attributed.push(id);
  }
  return [...new Set([...accepted, ...attributed])]
    .filter(id => !notMine.has(`openalex:${id.toLowerCase()}`));
}

async function collectDigestCitations(subscription: Subscription, env: WorkerEnv, orcid: DigestOrcid, now: number): Promise<DigestCitations | undefined> {
  try {
    const uid = subscription.uid!;
    const decisions = await digestFirestore(env).getDocument<{ connectedAt?: string; mine?: string[]; notMine?: string[] }>(['users', uid, 'orcid', 'works']);
    const current = decisions?.connectedAt === orcid.connectedAt ? decisions : null;
    const mine = new Set(Array.isArray(current?.mine)
      ? current.mine.filter(key => typeof key === 'string').map(key => key.toLowerCase())
      : []);
    const notMine = new Set(Array.isArray(current?.notMine)
      ? current.notMine.filter(key => typeof key === 'string').map(key => key.toLowerCase())
      : []);
    const fetchWorks = async (url: URL) => {
      await reserveOpenAlexForEmail(env, url, now);
      const payload = await fetchJsonWithTimeout<OpenAlexPayload>(url, { headers: { accept: 'application/json' } }, DIGEST_SOURCE_TIMEOUT_MS);
      if (!Array.isArray(payload?.results)) throw new DigestSourceError('openalex', 'EMAIL_SOURCE_OPENALEX_INVALID_RESPONSE');
      return payload.results;
    };

    const attributedUrl = addOpenAlexCredentials(new URL('https://api.openalex.org/works'), env);
    attributedUrl.searchParams.set('filter', `author.orcid:${orcid.id}`);
    attributedUrl.searchParams.set('select', 'id,doi,locations');
    attributedUrl.searchParams.set('sort', 'publication_date:desc');
    attributedUrl.searchParams.set('per-page', '200');
    const attributed = await fetchWorks(attributedUrl);
    const attributedDois = new Set(attributed.flatMap(openAlexWorkDois));
    const unresolved = [...mine].filter(key => key.startsWith('doi:') && !notMine.has(key) && !attributedDois.has(key.slice(4)));
    const resolved = env.PAPER_STORE && unresolved.length ? await readPapersByIds(env, unresolved) : [];
    const ownedIds = new Set(citedWorkIds(attributed, mine, notMine, resolved));
    if (!ownedIds.size) return;

    const previousCutoff = Date.parse(subscription.citationThrough || subscription.lastSentAt || '');
    const since = utcDay(Number.isFinite(previousCutoff) ? previousCutoff + DAY_MS : now - WEEK_MS);
    const today = utcDay(now);
    if (since > today) return;
    const citingUrl = openAlexCitingWorksUrl([...ownedIds].slice(0, MAX_CITED_WORKS), env);
    citingUrl.searchParams.set('filter', `${citingUrl.searchParams.get('filter')},from_publication_date:${since},to_publication_date:${today}`);
    citingUrl.searchParams.set('per-page', '50');
    const sentKeys = new Set(subscription.sentPaperKeys || []);
    const belongsToReader = (value: unknown) => typeof value === 'string'
      && value.replace(/^https?:\/\/orcid\.org\//i, '').toUpperCase() === orcid.id;
    const readerOwnsWork = (work: OpenAlexWork) => {
      const id = digestOpenAlexWorkId(work.id);
      if (ownedIds.has(id)) return true;
      const keys = openAlexWorkDois(work).map(doi => `doi:${doi}`);
      return !notMine.has(`openalex:${id.toLowerCase()}`) && !keys.some(key => notMine.has(key))
        && keys.some(key => mine.has(key));
    };
    const papers = mergePapers((await fetchWorks(citingUrl))
      .filter(work => work.publication_date && work.publication_date >= since && work.publication_date <= today
        && !readerOwnsWork(work)
        && !work.is_authors_truncated && Array.isArray(work.authorships) && work.authorships.length > 0
        && !work.authorships.some(({ author }) => belongsToReader(author?.orcid)
          || (Array.isArray(author?.observed_orcids) && author.observed_orcids.some(belongsToReader))))
      .map(work => mapOpenAlexPaper(work, null)))
      .filter(paper => !paperIdentityKeys(paper).some(key => sentKeys.has(key)))
      .slice(0, MAX_CITING_PAPERS);
    return { connectedAt: orcid.connectedAt, papers };
  } catch {
    // Citations are optional when Firestore, the ledger or OpenAlex is unavailable.
  }
}

// `mapWithConcurrency` settles every follow, which would turn the refusal into
// one failed source among others.
function rethrowTestOpenAlexBudgetError(results: PromiseSettledResult<unknown>[]) {
  for (const result of results) {
    if (result.status === 'rejected' && result.reason instanceof TestOpenAlexBudgetError) throw result.reason;
  }
}

/**
 * The edition of a reader who follows nothing the digest covers: the most
 * cited papers of the week in each leaf they chose, one leaf after another so
 * that each is heard, from the paper store alone (ENG-163). No interests, no
 * papers.
 */
async function collectInterestPapers(subscription: Subscription, env: WorkerEnv, { test = false, now = Date.now() }: DeliveryOptions = {}) {
  const sourceReport = createSourceReport();
  const interests = sanitizeInterests(subscription.interests);
  if (!interests.length) return { papers: [] as DigestPaper[], sourceReport };
  let rows;
  try {
    rows = await trackDigestSource(sourceReport, 'paper-store', () => readLeafHighlights(
      env,
      interests,
      new Date(now - INTEREST_DIGEST_DAYS * DAY_MS).toISOString(),
      INTEREST_PAPERS_PER_LEAF,
    ));
  } catch {
    sourceReport.requiredFailed = 1;
    throw new EmailDigestTransientError(sourceReport);
  }
  const byLeaf = interests.map(leaf => rows
    .filter(row => row.leaf === leaf)
    .map(row => sanitizePaper({ ...row.paper, area: areaKeyForPaper(row.paper) } as PaperInput))
    .filter((paper): paper is NonNullable<typeof paper> => Boolean(paper?.url && paper.authors.length))
    .map(paper => ({ ...paper, interest: leaf })));
  const taken = test ? new Set<string>() : new Set(subscription.sentPaperKeys || []);
  const maximum = subscription.maxPapers || 5;
  const papers: DigestPaper[] = [];
  // Each turn, every leaf adds its next paper not yet sent or taken.
  const next = byLeaf.map(() => 0);
  for (let added = true; added && papers.length < maximum;) {
    added = false;
    byLeaf.forEach((leafPapers, leaf) => {
      while (next[leaf] < leafPapers.length && papers.length < maximum) {
        const paper = leafPapers[next[leaf]++];
        const keys = paperIdentityKeys(paper);
        if (keys.some(key => taken.has(key))) continue;
        keys.forEach(key => taken.add(key));
        papers.push(paper);
        added = true;
        break;
      }
    });
  }
  return { papers, sourceReport };
}

async function collectDigestPapers(subscription: Subscription, env: WorkerEnv, {
  test = false,
  now = Date.now(),
  openAlexRequests = null,
}: CollectOptions = {}) {
  const follows = digestFollowsForWindow(subscription.follows, now);
  if (!follows.length) return collectInterestPapers(subscription, env, { test, now });
  const sourceReport = createSourceReport();
  const arxivFollows = follows.filter(follow => arxivCategoriesForFollow(follow).length > 0);
  const indexedFollows = follows.filter(follow => arxivCategoriesForFollow(follow).length === 0);
  // A test fails whole on its first refusal and the ledger remembers none: a
  // one-unit list asked after a ten-unit search was refused would be accepted,
  // billing readers' share and calling OpenAlex for an email that is never sent.
  // Requests already waiting on the ledger keep their own answer.
  let testRefusal: unknown = null;
  const reserve: OpenAlexReservation = async (url) => {
    if (testRefusal) throw testRefusal;
    try {
      await reserveOpenAlexForEmail(env, url, now, test);
    } catch (error) {
      if (test) testRefusal ??= error;
      throw error;
    }
  };
  const indexedFreshPromise = mapWithConcurrency(indexedFollows, 4, follow => (
    follow.type === 'project'
      ? fetchProjectUpdates(follow, env, sourceReport, openAlexRequests, reserve)
      : fetchOpenAlexUpdates(follow, env, now, sourceReport, openAlexRequests, reserve)
  ));
  const arxivFreshPromise = (async () => {
    if (!arxivFollows.length) return { papers: [], requiredFailed: 0 };
    try {
      return {
        papers: await fetchArxivTopicUpdates(arxivFollows, env, sourceReport, test ? 'test-email' : 'digest'),
        requiredFailed: 0,
      };
    } catch (error) {
      console.warn('arXiv digest unavailable, using OpenAlex fallback', (error as EmailNotificationError)?.code || 'EMAIL_SOURCE_ARXIV_UNAVAILABLE');
      const fallbackResults = await mapWithConcurrency(
        arxivFollows,
        2,
        follow => fetchOpenAlexUpdates(follow, env, now, sourceReport, openAlexRequests, reserve),
      );
      rethrowTestOpenAlexBudgetError(fallbackResults);
      return {
        papers: fallbackResults
          .filter(result => result.status === 'fulfilled')
          .flatMap(result => result.value),
        requiredFailed: fallbackResults.filter(result => result.status === 'rejected').length,
      };
    }
  })();
  const [indexedResults, arxivResult] = await Promise.all([indexedFreshPromise, arxivFreshPromise]);
  rethrowTestOpenAlexBudgetError(indexedResults);
  const indexedFresh = indexedResults
    .filter(result => result.status === 'fulfilled')
    .flatMap(result => result.value);
  sourceReport.requiredFailed = (
    indexedResults.filter(result => result.status === 'rejected').length
    + arxivResult.requiredFailed
  );
  const combined = mergePapers([
    ...indexedFresh,
    ...arxivResult.papers,
    ...(subscription.previewItems || []),
  ]);
  const cutoff = now - DIGEST_FRESHNESS_DAYS * DAY_MS;
  const maximum = subscription.maxPapers || 5;
  const sentKeys = test ? new Set<string>() : new Set(subscription.sentPaperKeys || []);
  const followedSelection = selectDigestPapers(
    combined.filter(paper => publicationTime(paper) >= cutoff),
    { limit: maximum, now, excludedKeys: sentKeys },
  );
  let discovery: DigestPaper[] = [];
  if (
    !test
    && followedSelection.length < maximum
    && (followedSelection.length > 0 || sourceReport.requiredFailed === 0)
  ) {
    const selectedKeys = new Set([
      ...sentKeys,
      ...followedSelection.flatMap(paperIdentityKeys),
    ]);
    try {
      const exploration = await fetchExplorationUpdates(env, now, sourceReport, openAlexRequests, reserve);
      discovery = selectDigestPapers(exploration, {
        limit: 1,
        now,
        exploration: true,
        excludedKeys: selectedKeys,
      });
    } catch (error) {
      console.warn('Digest exploration unavailable', (error as EmailNotificationError)?.code || 'EMAIL_SOURCE_OPENALEX_UNAVAILABLE');
    }
  }
  const papers = [...followedSelection, ...discovery].slice(0, maximum);
  if (!papers.length && sourceReport.requiredFailed > 0) {
    throw new EmailDigestTransientError(sourceReport);
  }
  return { papers, sourceReport };
}

export function configuredEmailProvider(env: WorkerEnv) {
  return env.RESEND_API_KEY && env.RESEND_FROM_EMAIL ? 'resend' : '';
}

function resolveResendSender(env: WorkerEnv) {
  return cleanText(env.RESEND_FROM_EMAIL, 320);
}

const kvDeliveryLedgerLocks = new WeakMap<KVNamespace, Map<string, Promise<unknown>>>();

function utcDay(now = Date.now()) {
  const timestamp = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return new Date(timestamp).toISOString().slice(0, 10);
}

function dailySendLimit(env: WorkerEnv) {
  const configuredLimit = Number(env.EMAIL_DAILY_SEND_LIMIT);
  return Number.isFinite(configuredLimit) && configuredLimit > 0
    ? Math.floor(configuredLimit)
    : DEFAULT_DAILY_SEND_LIMIT;
}

function deliveryReservationSeed(subscription: Subscription, { test = false, now = Date.now() }: DeliveryOptions = {}) {
  const timestamp = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const uid = cleanText(subscription?.uid, 160) || 'unknown';
  const window = test
    ? `test-${Math.floor(timestamp / TEST_IDEMPOTENCY_WINDOW_MS)}`
    : `digest-${utcDay(timestamp)}`;
  return `papertok:${window}:${uid}:${subscriptionGeneration(subscription)}`;
}

function buildDeliveryReservationId(subscription: Subscription, options: DeliveryOptions = {}) {
  return hashDeliveryReservationId(deliveryReservationSeed(subscription, options));
}

async function hashDeliveryReservationId(seed: string) {
  const digest = new Uint8Array(await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(seed),
  ));
  const bytes = digest.slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function withKvDeliveryLedgerLock<T>(store: KVNamespace, key: string, operation: () => Promise<T>) {
  let locks = kvDeliveryLedgerLocks.get(store);
  if (!locks) {
    locks = new Map();
    kvDeliveryLedgerLocks.set(store, locks);
  }
  const previous = locks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  locks.set(key, current);
  return current.finally(() => {
    if (locks.get(key) === current) locks.delete(key);
  });
}

/**
 * The KV emulation of the ledger is serialized by a WeakMap that only exists
 * inside one isolate, so it cannot stop two isolates from duplicating a send or
 * overrunning the daily limit. It stays available for tests and local runs
 * behind an explicit opt-in; a deployment that loses the Durable Object binding
 * must fail loudly instead of degrading into a mode with no guarantees.
 */
function emailDeliveryLedgerMode(env: WorkerEnv) {
  if (env?.EMAIL_DELIVERY_LEDGER?.idFromName && (env?.EMAIL_DELIVERY_LEDGER as Partial<Env['EMAIL_DELIVERY_LEDGER']> | undefined)?.get) return 'durable';
  if (cleanText(env?.EMAIL_DELIVERY_LEDGER_FALLBACK, 20).toLowerCase() === 'kv') return 'kv';
  return 'missing';
}

export function getEmailDeliveryLedgerHealth(env: WorkerEnv) {
  const mode = emailDeliveryLedgerMode(env);
  if (mode === 'durable') return { mode, ok: true };
  return {
    mode,
    ok: false,
    code: mode === 'kv' ? 'EMAIL_DELIVERY_LEDGER_FALLBACK' : 'EMAIL_DELIVERY_LEDGER_MISSING',
  };
}

async function callEmailDeliveryLedger(env: WorkerEnv, payload: DeliveryLedgerPayload, now = Date.now()): Promise<DeliveryLedgerResult> {
  const day = utcDay(now);
  const ledgerNow = Date.now();
  const mode = emailDeliveryLedgerMode(env);
  if (mode === 'missing') {
    throw new EmailNotificationError('EMAIL_DELIVERY_LEDGER_UNAVAILABLE', 503);
  }
  if (mode === 'durable') {
    const id = env.EMAIL_DELIVERY_LEDGER!.idFromName(day);
    const stub = env.EMAIL_DELIVERY_LEDGER!.get(id);
    const response = await stub.fetch('https://papertok.internal/email-delivery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, now: new Date(ledgerNow).toISOString() }),
    });
    const result = await response.json<DeliveryLedgerResult>().catch(() => null);
    if (!response.ok || !result) {
      throw new EmailNotificationError('EMAIL_DELIVERY_LEDGER_UNAVAILABLE', 503);
    }
    return result;
  }

  if (!env.NOTIFICATION_STORE) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const key = `${DELIVERY_LEDGER_PREFIX}${day}`;
  return withKvDeliveryLedgerLock(env.NOTIFICATION_STORE, key, async () => {
    const current = await env.NOTIFICATION_STORE!.get<DeliveryLedgerState>(key, 'json');
    const outcome = applyEmailDeliveryLedgerAction(current, {
      ...payload,
      now: new Date(ledgerNow).toISOString(),
    });
    if (outcome.status >= 400) {
      throw new EmailNotificationError('EMAIL_DELIVERY_LEDGER_UNAVAILABLE', 503);
    }
    if (payload.action !== 'inspect') {
      await env.NOTIFICATION_STORE!.put(key, JSON.stringify(outcome.state), {
        expirationTtl: DELIVERY_LEDGER_TTL_SECONDS,
      });
    }
    return outcome.result;
  });
}

async function inspectEmailDelivery(env: WorkerEnv, reservationId: string, now: number) {
  return callEmailDeliveryLedger(env, {
    action: 'inspect',
    reservationId,
  }, now);
}

async function reserveEmailDelivery(env: WorkerEnv, reservationId: string, now: number, draft?: DeliveryDraftInput) {
  const result = await callEmailDeliveryLedger(env, {
    action: 'reserve',
    reservationId,
    limit: dailySendLimit(env),
    retryMinAgeMs: DELIVERY_PENDING_RETRY_MIN_AGE_MS,
    retryWindowMs: DELIVERY_PENDING_RETRY_WINDOW_MS,
    ...(draft ? { draft } : {}),
  }, now);
  if (!result.accepted) {
    if (result.alert) captureEmailSendLimit();
    throw new EmailNotificationError('EMAIL_PROVIDER_LIMIT', 429);
  }
  return result;
}

async function commitEmailDelivery(env: WorkerEnv, reservationId: string, delivery: DeliveryInput, now: number) {
  return callEmailDeliveryLedger(env, {
    action: 'commit',
    reservationId,
    delivery,
  }, now);
}

async function releaseEmailDelivery(env: WorkerEnv, reservationId: string, now: number) {
  try {
    await callEmailDeliveryLedger(env, { action: 'release', reservationId }, now);
  } catch (error) {
    console.warn('Could not release email delivery reservation', (error as EmailNotificationError)?.code || 'EMAIL_DELIVERY_LEDGER_UNAVAILABLE');
  }
}

async function buildProviderIdempotencyKey(subscription: Subscription, options: DeliveryOptions = {}) {
  return buildDeliveryReservationId(subscription, options);
}

function buildResendIdempotencyKey(subscription: Subscription, { test = false, now = Date.now() }: DeliveryOptions = {}) {
  const timestamp = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const sendWindow = test
    ? Math.floor(timestamp / TEST_IDEMPOTENCY_WINDOW_MS)
    : new Date(timestamp).toISOString().slice(0, 10);
  const uid = cleanText(subscription?.uid, 160).replace(/[^a-zA-Z0-9_-]/g, '') || 'unknown';
  return `${test ? 'test' : 'digest'}-${uid}-${sendWindow}`.slice(0, 256);
}

function resendSendErrorCode(status: number, payload: ProviderPayload = {}) {
  const providerMessage = cleanText(`${payload?.name || ''} ${payload?.message || ''}`, 1_000);
  const testRecipientRestricted = status === 403 && (
    /only send testing emails/i.test(providerMessage)
    || /own email address/i.test(providerMessage)
    || /verify a domain/i.test(providerMessage)
    || /resend\.dev/i.test(providerMessage)
  );
  if (testRecipientRestricted) return 'EMAIL_TEST_RECIPIENT_RESTRICTED';
  if (status === 401 || status === 403) return 'EMAIL_PROVIDER_AUTH_FAILED';
  if (status === 429) return ['daily_quota_exceeded', 'monthly_quota_exceeded'].includes(payload?.name || '')
    ? 'EMAIL_PROVIDER_LIMIT'
    : 'EMAIL_PROVIDER_RATE_LIMIT';
  return 'EMAIL_SEND_FAILED';
}

function providerOutcomeDefinitelyRejected(status: number) {
  if (status === 429) return true;
  if ([408, 409, 425].includes(status) || status >= 500) return false;
  return status >= 400 && status < 500;
}

const EMAIL_COPY = {
  nameplate: 'PaperTok',
  subject: (week: string) => `Your papers for the week of ${week}`,
  greeting: (name: string) => (name ? `Hi ${name},` : 'Hi there,'),
  paperCount: (count: number) => (count === 1 ? '1 new paper' : `${count} new papers`),
  emptyHeadline: 'Your email is ready',
  introduction: 'Welcome to your weekly selection of papers we think you might find interesting.',
  interestsIntroduction: 'You do not follow a topic, author, institution or project yet, so these are notable new papers this week in the subjects you chose.',
  fromInterests: 'From your interests',
  outsideFollows: 'Outside your follows',
  alsoInEdition: 'More to read',
  leadLabel: 'Start here',
  byline: (authors: string) => `By ${authors}`,
  andOthers: 'and others',
  authorUnavailable: 'Authors unavailable',
  readPaper: 'Read the paper',
  testSubject: 'PaperTok: test email',
  testKicker: 'Test email',
  testBody: 'Your PaperTok email works. We prepare your weekly edition on Monday when there are new papers. Sending limits may delay delivery.',
  empty: 'We have not found recent publications for this edition.',
  closingTitle: "That's all for this edition.",
  closingBody: 'There is more waiting in your feed.',
  openInbox: 'Explore my feed',
  footer: 'You are receiving this email because you turned on email updates in PaperTok.',
  unsubscribe: 'Unsubscribe',
  emailUpdates: 'Email updates',
  unavailable: 'Service unavailable',
  unavailableBody: 'Your email settings could not be reached. Please try this link again later.',
  invalidLink: 'Invalid unsubscribe link',
  invalidLinkBody: 'This link is not valid or no longer works, so it did not change your email settings. In Settings you can see whether email updates are on and turn them off.',
  openSettings: 'Open Settings',
  confirmTitle: 'Confirm unsubscribe',
  confirmBody: 'Do you want to stop receiving PaperTok updates by email?',
  confirmAction: 'Disable emails',
  disabledTitle: 'Emails disabled',
  disabledBody: 'You will no longer receive PaperTok updates by email.',
  returnToPaperTok: 'Return to PaperTok',
};

/**
 * PaperTok is English-only. Stored subscriptions may still carry a legacy
 * `language: 'es'`; they simply receive English email now.
 */
function subscriptionLanguage(subscription?: Subscription | null): string;
function subscriptionLanguage() {
  return 'en';
}

// The light theme's paper, ink and rules (src/styles/variables.css). A mail
// client cannot read the app's custom properties, so the values are copied.
const EMAIL_PALETTE = Object.freeze({
  page: '#ebeae5', // --bg-secondary: the ink wash around the sheet
  sheet: '#fbf8f0', // --bg-card
  ink: '#1d2b53', // --text-primary, --border-ink
  inkHover: '#3e4a6b', // --accent-primary-hover: the unsubscribe page's button
  secondary: '#46527a', // --text-secondary
  tertiary: '#5a6488', // --text-tertiary
  frame: '#d6ccb6', // --border-default
  brand: '#ffd21e', // --brand-yellow: the PT mark and nothing else
});

// The app's three voices, each followed by what a mail client without web
// fonts (most of them) will actually draw.
const EMAIL_FONTS = Object.freeze({
  serif: "Newsreader,'Iowan Old Style',Georgia,serif",
  sans: "Inter,-apple-system,'Segoe UI',Arial,sans-serif",
  mono: "'IBM Plex Mono',Menlo,Consolas,monospace",
});

const DIGEST_EXCERPT_LENGTH = 180;
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// Spelled out by hand rather than through Intl, so the dateline cannot change
// with whatever locale data the runtime ships.
function editionDate(now: number) {
  const date = new Date(now);
  return `${WEEKDAY_NAMES[date.getUTCDay()]}, ${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** The Monday that opens the edition's week, so each week's subject differs. */
function editionWeek(now: number) {
  const date = new Date(now);
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - ((date.getUTCDay() + 6) % 7)));
  return `${monday.getUTCDate()} ${MONTH_NAMES[monday.getUTCMonth()]}`;
}

// Counted in code points, so a cut never leaves half of an astral character.
function truncateAtWord(value: string, maxLength: number) {
  const characters = Array.from(value);
  if (characters.length <= maxLength) return value;
  const head = characters.slice(0, maxLength).join('');
  const boundary = head.lastIndexOf(' ');
  const kept = boundary > 0 ? head.slice(0, boundary) : characters.slice(0, maxLength - 1).join('');
  return `${kept.replace(/[\s,;:.]+$/, '')}…`;
}

/**
 * The lead story's excerpt: the abstract up to a word boundary. A formula is
 * kept whole or left out, never cut, so no `$` and no half `<sub>` reaches
 * the reader.
 */
function renderScientificExcerpt(value: unknown, maxLength = DIGEST_EXCERPT_LENGTH) {
  const parts: Array<{ text: string; html?: string }> = [];
  let length = 0;
  let cut = false;
  for (const chunk of splitEmailScientificText(value)) {
    if (chunk.type === 'math') {
      const math = renderEmailMath(chunk.value);
      if (length + math.plain.length > maxLength) {
        cut = true;
        break;
      }
      parts.push({ html: mathSpan(math.html), text: math.plain });
      length += math.plain.length;
      continue;
    }
    if (length + chunk.value.length <= maxLength) {
      parts.push({ text: chunk.value });
      length += chunk.value.length;
      continue;
    }
    const head = chunk.value.slice(0, maxLength - length + 1);
    const boundary = head.lastIndexOf(' ');
    if (boundary > 0) parts.push({ text: chunk.value.slice(0, boundary) });
    cut = true;
    break;
  }
  if (cut && parts.length && !parts.at(-1)!.html) {
    parts.at(-1)!.text = parts.at(-1)!.text.replace(/[\s,;:.]+$/, '');
  }
  const text = parts.map(part => part.text).join('');
  if (!text.trim()) return { html: '', text: '' };
  const html = parts.map(part => part.html || escapeHtmlCharacters(part.text)).join('');
  return cut ? { html: `${html}…`, text: `${text}…` } : { html, text };
}

function isDiscovery(paper: DigestPaper) {
  return !(paper.matches || []).length && !paper.interest;
}

/** What a paper's tag says: the subject an interest paper came from, or that a discovery is outside the follows. */
function storyTag(paper: DigestPaper) {
  if (paper.interest) return getCategoryLabel(paper.interest);
  return isDiscovery(paper) ? EMAIL_COPY.outsideFollows : '';
}

function fieldLabel(area = '') {
  return Object.hasOwn(CATEGORIES, area) ? CATEGORIES[area].label : '';
}

function paperByline(paper: DigestPaper, { lead = false } = {}) {
  const authors = (paper.authors || []).filter(Boolean);
  if (!authors.length) return EMAIL_COPY.authorUnavailable;
  const names = authors.length <= 3
    ? authors.join(', ')
    : `${authors.slice(0, 3).join(', ')} ${EMAIL_COPY.andOthers}`;
  return lead ? EMAIL_COPY.byline(names) : names;
}

const DIGEST_PREHEADER_MAX_LENGTH = 120;

/** The subject names no paper; the preheader beside it carries the lead title. */
function digestPreheader(papers: DigestPaper[]) {
  const opening = `${EMAIL_COPY.paperCount(papers.length)}${papers.length === 1 ? ': ' : ', starting with: '}`;
  return `${opening}${truncateAtWord(renderScientificText(papers[0].title), DIGEST_PREHEADER_MAX_LENGTH - opening.length)}`;
}

function monoStyle({ size = 11, color = EMAIL_PALETTE.tertiary, tracking = '0.06em' }: { size?: number; color?: string; tracking?: string } = {}) {
  return `font:600 ${size}px/1.5 ${EMAIL_FONTS.mono};letter-spacing:${tracking};text-transform:uppercase;color:${color}`;
}

function storyLink(paper: DigestPaper) {
  return `<a href="${escapeHtml(paper.url || PAPER_TOK_URL)}" style="color:${EMAIL_PALETTE.ink};text-decoration:underline;text-decoration-color:${EMAIL_PALETTE.frame};text-decoration-thickness:1px;text-underline-offset:4px">${renderScientificHtml(paper.title)}</a>`;
}

// Phosphor's bold CaretRight (the app's icon set) in paper ink, rasterised
// because mail clients strip inline SVG. Decorative: the label stands alone.
const EMAIL_CARET_URL = 'https://papertok.app/email/caret-right.png';

/** The link carries the padding so all of it is clickable; Outlook, which drops padding on a link, reads the cell's. */
function emailButton(href: string, label: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:${EMAIL_PALETTE.ink};border-radius:3px;mso-padding-alt:14px 20px 14px 22px"><a href="${escapeHtml(href)}" style="display:inline-block;padding:14px 20px 14px 22px;font:600 15px/1 ${EMAIL_FONTS.sans};color:${EMAIL_PALETTE.sheet};text-decoration:none">${escapeHtml(label)}&nbsp;<img src="${EMAIL_CARET_URL}" width="12" height="12" alt="" style="display:inline-block;width:12px;height:12px;border:0;vertical-align:-1px"></a></td></tr></table>`;
}

function sectionHeading(label: string, count = 0) {
  return `<h2 class="pt-h2" style="margin:0 0 18px;font:500 30px/1.15 ${EMAIL_FONTS.serif};letter-spacing:-0.02em;color:${EMAIL_PALETTE.ink}">${escapeHtml(label)}${count ? ` <span style="font-weight:700">(${count})</span>` : ''}</h2>`;
}

// A gray hairline on every side sets each paper apart from the next.
const STORY_FRAME = `border:1px solid ${EMAIL_PALETTE.frame};border-radius:3px`;

function storyDetails(paper: DigestPaper, { lead = false } = {}) {
  return `<p style="margin:${lead ? 0 : '8px 0 0'};font:400 14px/1.5 ${EMAIL_FONTS.sans};color:${EMAIL_PALETTE.secondary}">${escapeHtml(paperByline(paper, { lead }))}</p>
${storyTag(paper) ? `<p style="margin:10px 0 0"><span style="display:inline-block;padding:3px 7px;border:1px solid ${EMAIL_PALETTE.frame};border-radius:2px;${monoStyle({ size: 10, color: EMAIL_PALETTE.secondary })}">${escapeHtml(storyTag(paper))}</span></p>` : ''}`;
}

function renderLeadStory(paper: DigestPaper, label: string) {
  const excerpt = renderScientificExcerpt(paper.abstract);
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:36px 0 40px">
${sectionHeading(label)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="${STORY_FRAME}"><tr><td class="pt-card" style="padding:24px 26px 26px">
<h3 class="pt-lead" style="margin:0 0 14px;font:600 26px/1.2 ${EMAIL_FONTS.serif};letter-spacing:-0.015em;color:${EMAIL_PALETTE.ink}">${storyLink(paper)}</h3>
${excerpt.html ? `<p style="margin:0 0 16px;font:400 17px/1.55 ${EMAIL_FONTS.serif};color:${EMAIL_PALETTE.ink}">${excerpt.html}</p>` : ''}
${storyDetails(paper, { lead: true })}
<div style="margin:22px 0 0">${emailButton(paper.url || PAPER_TOK_URL, EMAIL_COPY.readPaper)}</div>
</td></tr></table>
</td></tr></table>`;
}

function renderBriefs(papers: DigestPaper[]) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${papers.map(paper => `<tr><td style="padding:0 0 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="${STORY_FRAME}"><tr><td class="pt-card" style="padding:18px 22px 20px">
<h3 style="margin:0;font:600 21px/1.28 ${EMAIL_FONTS.serif};letter-spacing:-0.01em;color:${EMAIL_PALETTE.ink}">${storyLink(paper)}</h3>
${storyDetails(paper)}
</td></tr></table></td></tr>`).join('')}<tr><td style="height:26px;line-height:26px;font-size:0">&nbsp;</td></tr></table>`;
}

function joinNames(names: string[]) {
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The edition's known fields, named once below the introduction. */
function editionIndex(papers: DigestPaper[]) {
  const names = [...new Set(papers.map(paper => fieldLabel(paper.area).toLowerCase()).filter(Boolean))];
  return names.length ? `About ${joinNames(names)}.` : '';
}

/** Tables and inline styles keep the digest readable across mail clients. */
function renderDigest(subscription: Subscription, papers: DigestPaper[], unsubscribeUrl: string, test: boolean, { now = Date.now(), citations = [] as DigestPaper[] } = {}) {
  const firstName = cleanText(subscription?.displayName, 160).split(' ')[0];
  const greeting = EMAIL_COPY.greeting(firstName);
  const dateline = editionDate(now);
  // collectDigestPapers ranks the followed papers first, the discovery last.
  const lead = papers[0] || null;
  // collectInterestPapers fills the whole edition when nothing it covers is followed.
  const fromInterests = Boolean(lead?.interest);
  const leadLabel = fromInterests ? EMAIL_COPY.fromInterests : EMAIL_COPY.leadLabel;
  const introduction = fromInterests ? EMAIL_COPY.interestsIntroduction : EMAIL_COPY.introduction;
  const rest = papers.filter(paper => paper !== lead);
  const others = [...rest.filter(paper => !isDiscovery(paper)), ...rest.filter(isDiscovery)];
  const subject = test ? EMAIL_COPY.testSubject : EMAIL_COPY.subject(editionWeek(now));
  const count = papers.length + citations.length;
  const citationHeading = 'Cited your work';
  const preheader = test ? EMAIL_COPY.testBody : count ? digestPreheader([...papers, ...citations]) : EMAIL_COPY.empty;
  const headline = count ? `${EMAIL_COPY.paperCount(count)} for you` : EMAIL_COPY.emptyHeadline;
  const { ink, sheet, secondary, tertiary } = EMAIL_PALETTE;
  const { serif, sans, mono } = EMAIL_FONTS;
  const index = editionIndex(papers);

  const testNotice = test
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:26px 0 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px dashed ${EMAIL_PALETTE.frame}"><tr><td style="padding:14px 16px">
<p style="margin:0;${monoStyle({ color: ink })}">${escapeHtml(EMAIL_COPY.testKicker)}</p>
<p style="margin:6px 0 0;font:400 15px/1.55 ${sans};color:${secondary}">${escapeHtml(EMAIL_COPY.testBody)}</p>
</td></tr></table></td></tr></table>`
    : '';
  const stories = lead
    ? `${renderLeadStory(lead, leadLabel)}${others.length ? `${sectionHeading(EMAIL_COPY.alsoInEdition, others.length)}${renderBriefs(others)}` : ''}`
    : count ? '' : `<p style="margin:0;padding:30px 0;font:400 16px/1.55 ${sans};color:${secondary}">${escapeHtml(EMAIL_COPY.empty)}</p>`;

  const html = `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(subject)}</title>
<style>
@media (max-width:620px){
.pt-outer{padding:0!important}
.pt-shell{padding:24px 20px 30px!important}
.pt-h1{font-size:32px!important}
.pt-h2{font-size:25px!important}
.pt-lead{font-size:23px!important}
.pt-card{padding:20px 18px 22px!important}
}
</style>
</head><body style="margin:0;padding:0;background:${EMAIL_PALETTE.page};color:${ink};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${EMAIL_PALETTE.page}"><tr><td class="pt-outer" align="center" style="padding:32px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${sheet};border:1px solid ${EMAIL_PALETTE.frame}"><tr><td class="pt-shell" style="padding:30px 40px 36px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td valign="middle" style="width:40px"><div aria-hidden="true" style="width:30px;height:30px;background:${EMAIL_PALETTE.brand};border-radius:3px;text-align:center;font:600 12px/30px ${mono};color:${ink}">PT</div></td>
<td valign="middle"><p style="margin:0;font:600 21px/1 ${serif};letter-spacing:-0.01em;color:${ink}">${escapeHtml(EMAIL_COPY.nameplate)}</p></td>
<td align="right" valign="middle" style="${monoStyle({ size: 10, tracking: '0.05em' })}">${escapeHtml(dateline)}</td>
</tr></table>
<div style="margin:18px 0 0;border-top:2px solid ${ink};height:0;line-height:0;font-size:0">&nbsp;</div>
<p style="margin:32px 0 0;font:italic 400 19px/1.4 ${serif};color:${secondary}">${escapeHtml(greeting)}</p>
<h1 class="pt-h1" style="margin:6px 0 0;font:600 40px/1.08 ${serif};letter-spacing:-0.025em;color:${ink}">${escapeHtml(headline)}</h1>
${lead ? `<p style="margin:16px 0 0;font:400 16px/1.6 ${sans};color:${secondary}">${escapeHtml(introduction)}</p>` : ''}
${index ? `<p style="margin:6px 0 0;font:400 16px/1.6 ${sans};color:${secondary}">${escapeHtml(index)}</p>` : ''}
${testNotice}
${stories}
${citations.length ? `<div style="margin:30px 0 0">${sectionHeading(citationHeading)}${renderBriefs(citations)}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:2px solid ${ink}">
<tr><td style="padding:28px 0 0">
${lead ? `<p style="margin:0 0 6px;font:600 22px/1.25 ${serif};color:${ink}">${escapeHtml(EMAIL_COPY.closingTitle)}</p>` : ''}
<p style="margin:0 0 18px;font:400 15px/1.55 ${sans};color:${secondary}">${escapeHtml(EMAIL_COPY.closingBody)}</p>
${emailButton(PAPER_TOK_URL, EMAIL_COPY.openInbox)}
</td></tr>
<tr><td style="padding:30px 0 0;font:400 12px/1.6 ${sans};color:${tertiary}">${escapeHtml(EMAIL_COPY.footer)} <a href="${escapeHtml(unsubscribeUrl)}" style="color:${secondary};text-decoration:underline">${escapeHtml(EMAIL_COPY.unsubscribe)}</a>.</td></tr>
</table>
</td></tr></table>
</td></tr></table>
</body></html>`;

  const storyText = (paper: DigestPaper, { isLead = false } = {}) => {
    const lines = [renderScientificText(paper.title)];
    if (isLead) {
      const excerpt = renderScientificExcerpt(paper.abstract).text;
      if (excerpt) lines.push(excerpt);
    }
    lines.push(paperByline(paper, { lead: isLead }));
    if (storyTag(paper)) lines.push(storyTag(paper));
    lines.push(paper.url || PAPER_TOK_URL);
    return lines.join('\n');
  };
  const blocks = [
    `${EMAIL_COPY.nameplate.toUpperCase()}\n${dateline}`,
    [greeting, headline, ...(lead ? [introduction] : []), ...(index ? [index] : [])].join('\n'),
    ...(test ? [`${EMAIL_COPY.testKicker.toUpperCase()}\n${EMAIL_COPY.testBody}`] : []),
    ...(lead ? [`${leadLabel.toUpperCase()}\n${storyText(lead, { isLead: true })}`] : count ? [] : [EMAIL_COPY.empty]),
    ...(others.length ? [`${EMAIL_COPY.alsoInEdition.toUpperCase()} (${others.length})`, ...others.map(paper => storyText(paper))] : []),
    ...(citations.length ? [citationHeading.toUpperCase(), ...citations.map(paper => storyText(paper))] : []),
    `${lead ? `${EMAIL_COPY.closingTitle} ` : ''}${EMAIL_COPY.closingBody}\n${EMAIL_COPY.openInbox}: ${PAPER_TOK_URL}\n\n${EMAIL_COPY.footer}\n${EMAIL_COPY.unsubscribe}: ${unsubscribeUrl}`,
  ];
  return { html, text: blocks.join('\n\n'), subject };
}

// Deliberately the same shape as `fetchWithDeadline` in `provider-runtime.js`, down
// to the caller-signal rule. This one used to arm an `AbortController` and clear
// its timer in a `finally`, which reads as bounded and is not: `fetch` resolves
// when the **headers** arrive, so the timer was gone before a byte of the body
// had been read -- and every caller here reads the body afterwards, the Identity
// Toolkit lookup that guards each protected route among them. `AbortSignal.timeout`
// has no timer to clear and stays armed until the response has been read in full.
// Sharing the name with a helper that behaved differently is what let the old
// shape survive a sweep for exactly this bug, so the contracts now match: a
// caller signal is *added* to the deadline, never a replacement for it, and
// `AbortSignal.any` keeps whichever fired first as the reason.
function fetchWithDeadline(input: RequestInfo | URL, init: RequestInit | undefined, timeoutMs: number) {
  const deadline = AbortSignal.timeout(timeoutMs);
  return fetch(input, {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
  });
}

async function fetchEmailProvider(input: RequestInfo | URL, init: RequestInit) {
  return fetchWithDeadline(input, init, EMAIL_PROVIDER_TIMEOUT_MS);
}

async function sendWithResend(subscription: Pick<Subscription, 'email'>, content: DeliveryDraft['content'], unsubscribeUrl: string | null, env: WorkerEnv, idempotencyKey: string) {
  const from = resolveResendSender(env);
  const response = await fetchEmailProvider(`${RESEND_API}/emails`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      'content-type': 'application/json',
      'user-agent': 'PaperTok/1.0',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      from,
      to: [subscription.email],
      subject: content.subject,
      html: content.html,
      text: content.text,
      ...(unsubscribeUrl ? { headers: {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      } } : {}),
    }),
  });
  const payload = await response.json<ProviderPayload>().catch((): ProviderPayload => ({}));
  if (!response.ok) {
    const code = resendSendErrorCode(response.status, payload);
    if (code === 'EMAIL_PROVIDER_LIMIT') captureEmailSendLimit();
    console.error('Resend rejected email', response.status, code);
    const error = new EmailNotificationError(code, response.status === 429 ? 429 : 502);
    error.deliveryRejected = providerOutcomeDefinitelyRejected(response.status);
    throw error;
  }
  return payload?.id || null;
}

function compactSourceReport(report: SourceReportInput = {}) {
  return {
    attempted: Math.max(0, Number(report.attempted) || 0),
    succeeded: Math.max(0, Number(report.succeeded) || 0),
    failed: Math.max(0, Number(report.failed) || 0),
    requestAttempts: Math.max(0, Number(report.requestAttempts) || 0),
    retried: Math.max(0, Number(report.retried) || 0),
    requiredFailed: Math.max(0, Number(report.requiredFailed) || 0),
    bySource: Object.fromEntries(Object.entries(report.bySource || {}).map(([source, counts]) => [source, {
      attempted: Math.max(0, Number(counts?.attempted) || 0),
      succeeded: Math.max(0, Number(counts?.succeeded) || 0),
      failed: Math.max(0, Number(counts?.failed) || 0),
      requestAttempts: Math.max(0, Number(counts?.requestAttempts) || 0),
      retried: Math.max(0, Number(counts?.retried) || 0),
    }])),
    failureCodes: Object.fromEntries(Object.entries(report.failureCodes || {})
      .filter(([, count]) => Number(count) > 0)),
  };
}

function lastDeliveryStatus(status: string, at: string, {
  kind = 'digest',
  paperCount = 0,
  partial = false,
  code,
  sourceReport,
}: StatusOptions = {}) {
  return {
    status,
    kind,
    at,
    paperCount: Math.max(0, Number(paperCount) || 0),
    partial: Boolean(partial),
    ...(code ? { code: cleanText(code, 100) } : {}),
    ...(sourceReport ? { sources: compactSourceReport(sourceReport) } : {}),
  };
}

function deliveryStatePatch(currentState: DeliveryState, delivery: Delivery, status = 'sent') {
  const sentAt = delivery.sentAt || new Date().toISOString();
  if (delivery.kind === 'test') {
    return {
      lastTestAt: sentAt,
      lastTestDelivery: lastDeliveryStatus(status, sentAt, {
        kind: 'test',
        paperCount: delivery.paperCount,
        partial: delivery.partial,
        sourceReport: delivery.sources,
      }),
    };
  }
  const sentPaperKeys = [...new Set([
    ...(currentState.sentPaperKeys || []),
    ...(delivery.paperKeys || []),
  ])].slice(-MAX_SENT_PAPER_KEYS);
  return {
    lastCheckedAt: sentAt,
    lastSentAt: sentAt,
    ...citationCutoffPatch(currentState, delivery.citationThrough),
    sentPaperKeys,
    heldDigest: null,
    owedCurrentWeek: false,
    lastDelivery: lastDeliveryStatus(status, sentAt, {
      paperCount: delivery.paperCount,
      partial: delivery.partial,
      sourceReport: delivery.sources,
    }),
  };
}

function papersForCurrentSubscription(papers: DigestPaper[], subscription: Subscription, test: boolean) {
  const sentKeys = test ? new Set<string>() : new Set(subscription.sentPaperKeys || []);
  const followKeys = new Set((subscription.follows || []).map(follow => (
    `${follow.type}:${follow.canonicalId}`
  )));
  const interests = new Set(sanitizeInterests(subscription.interests));
  return papers.filter(paper => (
    !paperIdentityKeys(paper).some(key => sentKeys.has(key))
    && (!(paper.matches || []).length || getPaperFollowKeys(paper).some(key => followKeys.has(key)))
    && (!paper.interest || (!followKeys.size && interests.has(paper.interest)))
  )).slice(0, subscription.maxPapers || 5);
}

function buildDeliveryDraft(subscription: Subscription, papers: DigestPaper[], env: WorkerEnv, {
  test = false,
  now = Date.now(),
  sourceReport = createSourceReport(),
  editionAt = now,
  citations,
}: SendOptions = {}) {
  const workerBase = cleanText(env.WORKER_PUBLIC_URL, 500)
    || 'https://api.papertok.app';
  const unsubscribeUrl = `${workerBase}/notifications/unsubscribe?token=${encodeURIComponent(subscription.unsubscribeToken!)}`;
  return {
    provider: 'resend',
    recipient: {
      email: subscription.email,
      displayName: subscription.displayName,
    },
    content: renderDigest(subscription, papers, unsubscribeUrl, test, { now: editionAt, citations: citations?.papers }),
    unsubscribeUrl,
    subscriptionVersion: subscription.version ?? 0,
    ...(citations?.papers.length ? { orcidConnectedAt: citations.connectedAt } : {}),
    delivery: {
      kind: test ? 'test' : 'digest',
      sentAt: new Date(now).toISOString(),
      ...(citations ? { citationThrough: utcDay(editionAt) } : {}),
      paperCount: papers.length + (citations?.papers.length || 0),
      paperKeys: test ? [] : [...papers, ...(citations?.papers || [])].flatMap(paperIdentityKeys),
      partial: sourceReport.failed > 0,
      sources: compactSourceReport(sourceReport),
    },
  };
}

async function deliverReservedDraft(env: WorkerEnv, reservationId: string, draft: Omit<DeliveryDraft, 'recipient'> & { recipient: Pick<Subscription, 'email' | 'displayName'> }, now: number, {
  ledgerTime = now,
}: { ledgerTime?: number } = {}): Promise<DeliveryOutcome> {
  const idempotencyKey = reservationId;
  if (draft.provider !== 'resend') {
    // A pre-migration Brevo response may have been lost. Treat the old
    // reservation as uncertain instead of sending a duplicate through Resend.
    await commitEmailDelivery(env, reservationId, draft.delivery, ledgerTime);
    return { reconciled: true, uncertain: true, delivery: draft.delivery };
  }
  let providerId;
  try {
    providerId = await sendWithResend(draft.recipient, draft.content, draft.unsubscribeUrl, env, idempotencyKey);
  } catch (error) {
    if ((error as EmailNotificationError)?.deliveryRejected) await releaseEmailDelivery(env, reservationId, now);
    if (error instanceof EmailNotificationError) throw error;
    const unknown = new EmailNotificationError('EMAIL_SEND_OUTCOME_UNKNOWN', 502);
    unknown.transient = true;
    throw unknown;
  }
  await commitEmailDelivery(env, reservationId, draft.delivery, ledgerTime);
  return { sent: true, providerId, delivery: draft.delivery };
}

/**
 * Reconciling a ledger reservation only makes sense while the delivery state
 * has not caught up with it. A committed reservation survives three days, so
 * treating it as pending work spent every cron window of the following day
 * replaying a delivery that was already recorded.
 */
function deliveryAlreadySettled(subscription: Subscription, deliveredAt?: string) {
  const settled = Date.parse(subscription?.lastSentAt || '');
  const delivered = Date.parse(deliveredAt || '');
  return Number.isFinite(settled) && Number.isFinite(delivered) && settled >= delivered;
}

/**
 * Whether a draft was prepared from the subscription as it stands. Every write
 * to the reader's subscription raises its version, so any change since cancels
 * it. A draft without a version (0: reserved before drafts carried one, or
 * prepared from a KV record no phase 1 save has written yet) matches only a
 * record no save has versioned since, so a later address or follows change
 * cancels it too; and every draft goes only to the address held now. A Brevo
 * draft is never sent, only recorded as uncertain, so nothing needs to match.
 */
function draftMatchesSubscription(draft: { provider?: string; subscriptionVersion?: number; recipient?: { email?: string } }, subscription: Subscription) {
  if (draft.provider !== 'resend') return true;
  return (draft.subscriptionVersion || 0) === (subscription.version || 0)
    && draft.recipient?.email === subscription.email;
}

/**
 * The last check before a reserved draft goes to Resend; the caller sends with
 * no other await in between. The reader's object is read last, so a save or an
 * unsubscribe that lands before that read cancels the draft. In phase 1 the KV
 * record counts only while its revision is the object's version: a KV read can
 * return the record from before the last save, and a save reopens the object,
 * raising its version, before it writes KV.
 *
 * Before that, the draft's unsubscribe link: its index is written again, which
 * also renews its expiry, so an email never goes out with a link that answers
 * 400. A save whose link write failed, while an index of the reader's
 * schedule key outlived the cancellation before it, left exactly that.
 * A test email follows its own save, which wrote that key a moment before, so
 * the write is tried once more after a second (kvWrite), still before the
 * object is read. `link-unavailable` when KV cannot write it: the send waits for
 * a later window. An index written here for a subscription the object no
 * longer holds is deleted again, also when it was there and a cancellation
 * removed it meanwhile.
 */
async function checkDraft(env: WorkerEnv, key: string, draft: Parameters<typeof draftMatchesSubscription>[0] & { orcidConnectedAt?: string; unsubscribeUrl?: string | null }) {
  const uid = subscriptionUid(key);
  if (draft.orcidConnectedAt
    && (await readDigestOrcid(env, uid).catch(() => null))?.connectedAt !== draft.orcidConnectedAt) return 'orcid-changed';
  const store = env.NOTIFICATION_STORE!;
  const token = draft.provider === 'resend' && draft.unsubscribeUrl ? new URL(draft.unsubscribeUrl).searchParams.get('token') : null;
  const linkKey = token && `${UNSUBSCRIBE_PREFIX}${token}`;
  let written = false;
  if (linkKey) {
    try {
      written = (await store.get(linkKey)) !== uid;
      await kvWrite(() => store.put(linkKey, uid, { expirationTtl: LINK_INDEX_TTL_SECONDS }));
    } catch {
      return 'link-unavailable';
    }
  }
  const kv = subscriptionInKv(env) ? await readKvRecord(env, uid) : null;
  const { slot } = await callSubscriptionStore(env, uid, { action: 'read' });
  const current = slot.subscription ? slot
    : kv && slot.migratable && kv.revision === slot.version ? kv : null;
  const subscription = current && withVersion(current);
  if (subscription?.enabled && draftMatchesSubscription(draft, subscription)) return 'current';
  // The object, read after the write, names another subscription, or is closed and holds none.
  const named = slot.subscription?.unsubscribeToken ?? slot.token;
  const spent = named ? named !== token : !slot.migratable && !slot.subscription;
  // Best effort: an index left here expires with the rest (LINK_INDEX_TTL_SECONDS).
  if (linkKey && (written || spent) && subscription?.unsubscribeToken !== token && slot.token !== token) await kvWrite(() => store.delete(linkKey)).catch(() => undefined);
  return 'subscription-changed';
}

async function resumeScheduledDelivery(subscription: Subscription, env: WorkerEnv, {
  now = Date.now(),
  key = `${SUBSCRIPTION_PREFIX}${subscription.uid}`,
}: { now?: number; key?: string } = {}): Promise<DeliveryOutcome | null> {
  const ledgerTimes = [now, now - DAY_MS];
  for (const ledgerTime of ledgerTimes) {
    const reservationId = await buildDeliveryReservationId(subscription, { now: ledgerTime });
    const existing = await inspectEmailDelivery(env, reservationId, ledgerTime);
    if (existing.status === 'missing') continue;
    if (existing.status === 'committed' && existing.delivery) {
      if (deliveryAlreadySettled(subscription, existing.delivery.sentAt || existing.committedAt)) {
        continue;
      }
      return { reconciled: true, delivery: existing.delivery };
    }
    if (existing.status !== 'reserved') return { pending: true };

    const latest = await loadSubscriptionWithState(env, key);
    if (!latest?.enabled) return { pending: true, cancelled: true };
    const draft = existing.draft;
    if (!draft?.delivery) return { pending: true };
    const reservedAt = Date.parse(existing.reservedAt || '');
    const reservationAge = Number.isFinite(reservedAt) ? Date.now() - reservedAt : Number.POSITIVE_INFINITY;
    const retryExpired = (
      reservationAge > DELIVERY_PENDING_RETRY_WINDOW_MS
      || Number(existing.attempts || 1) >= 2
    );
    if (retryExpired) {
      await commitEmailDelivery(env, reservationId, draft.delivery, ledgerTime);
      // Committing keeps the uncertain outcome honest in the ledger, but a
      // delivery the state already records must not be replayed: it would push
      // lastSentAt backwards and cost the reader the digest due right now.
      if (deliveryAlreadySettled(latest, draft.delivery.sentAt)) continue;
      return { reconciled: true, uncertain: true, delivery: draft.delivery };
    }
    // The draft holds the address and papers of the version it was prepared
    // from. Once the reader has changed anything, it is not sent again.
    if (!draftMatchesSubscription(draft, latest)) return { pending: true, cancelled: true };

    const reservation = await reserveEmailDelivery(env, reservationId, ledgerTime);
    if (!reservation.retry || !reservation.draft) return { pending: true };
    // The last check, after the reservation and right before the send: an
    // unsubscribe or a change saved before it cancels this retry and gives the
    // reservation back.
    const current = await checkDraft(env, key, reservation.draft);
    // The earlier send may have reached Resend. Keep its ledger entry so an
    // ORCID change or outage cannot turn a potentially sent edition into a new send.
    if (current === 'orcid-changed') return { pending: true, cancelled: true };
    // Nothing is sent with a link that may answer 400. The reservation stays,
    // and a later window settles it as uncertain without sending, as for any
    // retry that did not go out; the first attempt may have reached Resend.
    if (current === 'link-unavailable') return { pending: true };
    if (current === 'subscription-changed') {
      await releaseEmailDelivery(env, reservationId, ledgerTime);
      return { pending: true, cancelled: true };
    }
    return deliverReservedDraft(env, reservationId, reservation.draft, now, { ledgerTime });
  }
  return null;
}

async function sendDigest(subscription: Subscription, papers: DigestPaper[], env: WorkerEnv, {
  test = false,
  now = Date.now(),
  key = `${SUBSCRIPTION_PREFIX}${subscription.uid}`,
  sourceReport = createSourceReport(),
  editionAt = now,
  citations,
}: SendOptions = {}): Promise<DeliveryOutcome> {
  const provider = configuredEmailProvider(env);
  if (!provider) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const reservationId = await buildDeliveryReservationId(subscription, { test, now });
  const latest = await loadSubscriptionWithState(env, key);
  if (!latest?.enabled || (!citations && !hasDigestSource(latest) && (!test || !await readDigestOrcid(env, latest.uid)))) {
    return { cancelled: true, invalid: Boolean(latest?.enabled) };
  }
  if (!test && !isSubscriptionDue(latest, new Date(now))) {
    return { cancelled: true };
  }
  const maximum = latest.maxPapers || 5;
  const selected = papersForCurrentSubscription(papers, latest, test);
  if (citations && (await readDigestOrcid(env, latest.uid).catch(() => null))?.connectedAt !== citations.connectedAt) citations = undefined;
  if (citations) {
    const sentKeys = new Set(latest.sentPaperKeys || []);
    const unsent = citations.papers.filter(paper => !paperIdentityKeys(paper).some(key => sentKeys.has(key)));
    const citingKeys = new Set(unsent.flatMap(paperIdentityKeys));
    const hasDistinctStory = selected.some(paper => !paperIdentityKeys(paper).some(key => citingKeys.has(key)));
    const citingPapers = unsent.slice(0, maximum - Number(hasDistinctStory));
    citations = { ...citations, papers: citingPapers };
  }
  const citationKeys = new Set(citations?.papers.flatMap(paperIdentityKeys));
  const currentPapers = selected.filter(paper => !paperIdentityKeys(paper).some(key => citationKeys.has(key)))
    .slice(0, maximum - (citations?.papers.length || 0));
  if (!test && !currentPapers.length && !citations?.papers.length) {
    return { cancelled: true, reconciled: true };
  }
  const draft = buildDeliveryDraft(latest, currentPapers, env, {
    test,
    now,
    sourceReport,
    editionAt,
    citations,
  });
  const reservation = await reserveEmailDelivery(env, reservationId, now, draft);
  if (reservation.duplicate) {
    if (reservation.status === 'committed' && reservation.delivery) {
      return { reconciled: true, delivery: reservation.delivery };
    }
    if (!reservation.retry) return { pending: true };
  }
  const reservedDraft = reservation.draft || draft;
  // The last check, right before the send: a draft goes out only while the
  // subscription is the version it was prepared from. A new address, a follow
  // removed or an unsubscribe since then cancels it.
  const verdict = await checkDraft(env, key, reservedDraft);
  if (verdict !== 'current') {
    if (reservation.duplicate) return { pending: true };
    await releaseEmailDelivery(env, reservationId, now);
    if (verdict !== 'link-unavailable') return { cancelled: true };
    // Not sent with a link that may answer 400: the schedule tries again in a
    // later window, and a test email answers a retryable failure.
    const postponed = new EmailNotificationError('EMAIL_UNSUBSCRIBE_LINK_UNAVAILABLE', 503);
    postponed.transient = true;
    throw postponed;
  }
  return deliverReservedDraft(env, reservationId, reservedDraft, now);
}

// The ledger holds these units by uid, so unsubscribing, which deletes the
// delivery state and its `lastTestAt`, cannot reset them, and concurrent
// requests cannot all pass. They are taken before any source is read and are
// not given back: a test that fails after its reservation has already made its
// source calls.
async function reserveTestEmail(env: WorkerEnv, uid: string, now: number) {
  // The minute paces one account and counts nothing app-wide (`globalAmount`
  // 0), so a burst across accounts is refused by the day's limit, with its code.
  for (const [periodKey, subjectLimit, globalAmount, code] of [
    [`email-test:minute:${Math.floor(now / TEST_IDEMPOTENCY_WINDOW_MS)}`, 1, 0, 'EMAIL_TEST_RATE_LIMIT'],
    [`email-test:day:${utcDay(now)}`, TEST_ACCOUNT_DAILY_LIMIT, 1, 'EMAIL_TEST_DAILY_LIMIT'],
  ] as const) {
    const quota = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
      periodKey, subject: uid, subjectLimit, globalLimit: TEST_GLOBAL_DAILY_LIMIT, globalAmount,
    });
    if (quota.code) throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
    if (!quota.accepted) throw new EmailNotificationError(code, 429);
  }
}

async function testSubscription(env: WorkerEnv, identity: EmailIdentity) {
  if (!env.NOTIFICATION_STORE) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const key = `${SUBSCRIPTION_PREFIX}${identity.uid}`;
  const subscription = await loadSubscriptionWithState(env, key);
  if (!subscription?.enabled) throw new EmailNotificationError('EMAIL_SUBSCRIPTION_REQUIRED', 409);
  const now = Date.now();
  await reserveTestEmail(env, identity.uid, now);
  if (!hasDigestSource(subscription) && !await readDigestOrcid(env, identity.uid)) {
    throw new EmailNotificationError('EMAIL_FOLLOWS_REQUIRED', 409);
  }
  const { papers, sourceReport } = await collectDigestPapers(subscription, env, { test: true, now });
  const result = await sendDigest(subscription, papers, env, {
    test: true,
    now,
    key,
    sourceReport,
  });
  if (result.pending) throw new EmailNotificationError('EMAIL_TEST_RATE_LIMIT', 429);
  if (result.invalid || result.cancelled) throw new EmailNotificationError('EMAIL_SUBSCRIPTION_REQUIRED', 409);
  const updated = await updateDeliveryState(
    env,
    key,
    subscription,
    state => deliveryStatePatch(state, result.delivery!, result.reconciled ? 'reconciled' : 'sent'),
  );
  if (!updated) throw new EmailNotificationError('EMAIL_SUBSCRIPTION_REQUIRED', 409);
  return {
    ok: true,
    providerId: result.providerId || null,
    paperCount: result.delivery!.paperCount,
    followCount: updated.follows?.length || 0,
    preferences: publicSubscription(updated, identity.email),
  };
}

async function handleReactivation(request: Request, env: WorkerEnv, identity: Pick<EmailIdentity, 'uid' | 'email'>, emailVerified: boolean, visit: boolean) {
  const reading = request.method === 'GET';
  let expectedConsentRevision: number | undefined;
  if (!reading) {
    const body = await readBoundedJson<{ enabled?: unknown; revision?: unknown }>(request, 128);
    if (!visit && body?.enabled === false && Object.keys(body).length === 1) {
      const { slot } = await callSubscriptionStore(env, identity.uid, { action: 'reactivation-off' });
      return { enabled: false, revision: slot.consentRevision };
    }
    if (!body || (!visit && body.enabled !== true) || Object.keys(body).length !== (visit ? 1 : 2)
      || typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) {
      throw new EmailNotificationError('EMAIL_INVALID_REQUEST', 400);
    }
    if (!emailVerified) throw new EmailNotificationError('EMAIL_ADDRESS_NOT_VERIFIED', 403);
    expectedConsentRevision = body.revision;
  }

  if (!env.NOTIFICATION_STORE) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const phase1 = subscriptionInKv(env) ? await readPhase1Slot(env, identity.uid) : null;
  const slot = phase1?.slot ?? await readSubscriptionSlot(env, identity.uid);
  const revision = slot.consentRevision ?? 0;
  if (!reading && expectedConsentRevision !== revision) {
    throw new EmailNotificationError('EMAIL_REACTIVATION_CHANGED', 409);
  }
  if (phase1?.behind || waitingForKv(slot)) {
    throw new EmailNotificationError('EMAIL_UNAVAILABLE', 503);
  }
  const token = slot.subscription?.unsubscribeToken;
  const eligible = Boolean(slot.subscription?.enabled && slot.subscription.email === identity.email && token);
  const consent = eligible && slot.reactivation?.email === identity.email && slot.reactivation?.token === token;
  if (reading) return { enabled: consent, revision };
  if (visit && !consent) throw new EmailNotificationError('EMAIL_REACTIVATION_CHANGED', 409);
  if (!eligible) throw new EmailNotificationError('EMAIL_REACTIVATION_REQUIRES_DIGEST', 409);

  const result = await callSubscriptionStore(env, identity.uid, {
    action: visit ? 'visit' : 'reactivation-on',
    expectedVersion: phase1?.objectVersion ?? slot.version,
    expectedConsentRevision,
    email: identity.email,
    token,
  });
  if (!result.accepted) throw new EmailNotificationError('EMAIL_REACTIVATION_CHANGED', 409);
  return visit ? { ok: true } : { enabled: true, revision: result.slot.consentRevision };
}

async function notificationIdentity(request: Request, env: WorkerEnv, allowCache: boolean) {
  let verified;
  try {
    // Only the settings read may use the 60 s identity cache. A write stores the
    // reader's address and name or sends mail, and account deletion purges the
    // subscription before it deletes Auth, so a cached identity would let a
    // deleted account's token create the subscription again.
    verified = await verifyFirebaseIdentity(request, env, { allowCache });
  } catch (error) {
    if (!(error instanceof WorkerAuthError)) throw error;
    const code = error.code === 'AUTH_REQUIRED' ? 'EMAIL_AUTH_REQUIRED'
      : error.code === 'AUTH_NOT_CONFIGURED' ? 'EMAIL_NOT_CONFIGURED' : 'EMAIL_UNAVAILABLE';
    throw new EmailNotificationError(code, error.status);
  }
  if (!verified.email) throw new EmailNotificationError('EMAIL_AUTH_REQUIRED', 401);
  return verified;
}

export async function handleEmailReactivationRequest(request: Request, env: WorkerEnv, pathname: string) {
  const visit = pathname === '/notifications/visit';
  if (visit ? request.method !== 'POST' : !['GET', 'PUT'].includes(request.method)) {
    throw new EmailNotificationError('EMAIL_METHOD_NOT_ALLOWED', 405);
  }
  const identity = await notificationIdentity(request, env, false);
  return handleReactivation(request, env, identity, identity.emailVerified, visit);
}

export async function handleEmailNotificationRequest(request: Request, env: WorkerEnv, pathname: string) {
  const verified = await notificationIdentity(request, env, request.method === 'GET');
  if (!verified.ownsEmail) throw new EmailNotificationError('EMAIL_ADDRESS_NOT_VERIFIED', 403);
  // The verifier already collapsed and capped the name.
  const identity = { uid: verified.uid, email: verified.email, displayName: verified.displayName ?? '' };
  if (!env.NOTIFICATION_STORE) throw new EmailNotificationError('EMAIL_NOT_CONFIGURED', 503);
  const key = `${SUBSCRIPTION_PREFIX}${identity.uid}`;

  if (pathname === '/notifications/preferences' && request.method === 'GET') {
    // Settings reads a miss as an unsubscribe, so a miss that may be a cached
    // or unmoved KV record is a failed read instead, and Settings keeps
    // reminder withdrawal available.
    const subscription = await loadSubscriptionWithState(env, key, true);
    return { preferences: publicSubscription(subscription, identity.email) };
  }
  if (pathname === '/notifications/preferences' && request.method === 'PUT') {
    return { preferences: await saveSubscription(request, env, identity) };
  }
  if (pathname === '/notifications/opt-in' && request.method === 'POST') {
    return startDigestOptIn(request, env, identity);
  }
  if (pathname === '/notifications/test' && request.method === 'POST') {
    return testSubscription(env, identity);
  }
  throw new EmailNotificationError('EMAIL_METHOD_NOT_ALLOWED', 405);
}

// Every unsubscribe answer is a page, errors included, and all of them carry
// these headers: the token is in the URL, so nothing may cache, frame or
// refer it onwards.
const UNSUBSCRIBE_PAGE_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

/**
 * The page an unsubscribe link opens, set on the digest's paper and ink: its
 * masthead in miniature over a double rule, a mono kicker, a serif headline,
 * one sentence and an ink action. A browser page rather than an email, so one
 * stylesheet carries what style attributes cannot (focus, hover, the phone
 * size). The CSP admits nothing else: no script and no web fonts, so each
 * voice falls back through its stack, as it does in most mail clients.
 */
function unsubscribePage(status: number, { title, body, action }: { title: string; body: string; action: string }) {
  const { page, sheet, ink, inkHover, secondary, tertiary, frame, brand } = EMAIL_PALETTE;
  const { serif, sans, mono } = EMAIL_FONTS;
  const html = `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light only">
<title>${escapeHtml(title)} | PaperTok</title>
<style>
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;padding:clamp(16px,9vh,88px) 16px 48px;background:${page};color:${ink};font:400 16px/1.55 ${sans}}
.pt-sheet{max-width:520px;margin:0 auto;padding:26px 32px 32px;background:${sheet};border:1px solid ${frame}}
.pt-masthead{display:flex;align-items:center;justify-content:center;gap:12px;padding:0 0 16px;border-bottom:3px double ${ink}}
.pt-mark{flex:none;width:30px;height:30px;border-radius:3px;background:${brand};box-shadow:2px 2px 0 ${ink};font:600 13px/30px ${mono};text-align:center;color:${ink}}
.pt-nameplate{margin:0;font:600 24px/1 ${serif};letter-spacing:-0.02em}
.pt-kicker{margin:28px 0 0;font:600 11px/1.5 ${mono};letter-spacing:0.06em;text-transform:uppercase;color:${tertiary}}
h1{margin:8px 0 12px;font:600 34px/1.12 ${serif};letter-spacing:-0.02em;text-wrap:balance}
.pt-body{margin:0;color:${secondary};text-wrap:pretty}
.pt-actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;margin-top:26px}
.pt-actions form{margin:0}
.pt-button{display:inline-flex;align-items:center;justify-content:center;min-height:40px;padding:0 16px;border:1px solid ${ink};border-radius:3px;background:${ink};color:${sheet};font:600 14px/1 ${sans};text-decoration:none;white-space:nowrap;cursor:pointer;-webkit-appearance:none;appearance:none}
.pt-link{display:inline-flex;align-items:center;min-height:40px;margin:0 -4px;padding:0 4px;font:600 14px/1 ${sans};color:${ink};text-decoration:underline;text-underline-offset:3px}
.pt-button:focus-visible,.pt-link:focus-visible{outline:2px solid ${ink};outline-offset:2px}
@media (hover:hover) and (pointer:fine){.pt-button:hover{background:${inkHover}}.pt-link:hover{text-decoration-thickness:2px}}
@media (prefers-reduced-motion:no-preference){.pt-button{transition:background-color 150ms ease-out,scale 150ms ease-out}.pt-button:active{scale:0.97}}
@media (max-width:480px){.pt-sheet{padding:22px 18px 26px}h1{font-size:28px}}
</style>
</head><body>
<div class="pt-sheet">
<header class="pt-masthead"><span class="pt-mark" aria-hidden="true">PT</span><p class="pt-nameplate">${escapeHtml(EMAIL_COPY.nameplate)}</p></header>
<main>
<p class="pt-kicker">${escapeHtml(EMAIL_COPY.emailUpdates)}</p>
<h1>${escapeHtml(title)}</h1>
<p class="pt-body">${escapeHtml(body)}</p>
<div class="pt-actions">${action}</div>
</main>
</div>
</body></html>`;
  return new Response(html, { status, headers: UNSUBSCRIBE_PAGE_HEADERS });
}

function pageButtonLink(href: string, label: string) {
  return `<a class="pt-button" href="${href}">${escapeHtml(label)}</a>`;
}

export async function handleEmailUnsubscribe(request: Request, env: WorkerEnv) {
  const requestUrl = new URL(request.url);
  // English-only: a legacy `lang` query parameter (e.g. `lang=es` in links from
  // older emails) and the Accept-Language header are ignored.
  const copy = EMAIL_COPY;
  if (!env.NOTIFICATION_STORE) {
    return unsubscribePage(503, {
      title: copy.unavailable,
      body: copy.unavailableBody,
      action: pageButtonLink(PAPER_TOK_URL, copy.returnToPaperTok),
    });
  }
  // Cut short, already used, or from an earlier subscription that a
  // cancellation ended (every email of the current subscription carries the
  // same link, and it keeps working): the page cannot tell which, nor whether
  // the reader is still subscribed, so it says the link changed nothing and
  // leads to the setting.
  const invalidLinkPage = () => unsubscribePage(400, {
    title: copy.invalidLink,
    body: copy.invalidLinkBody,
    action: pageButtonLink(PAPER_TOK_SETTINGS_URL, copy.openSettings),
  });
  const token = cleanText(requestUrl.searchParams.get('token'), 100);
  if (!/^[a-zA-Z0-9_-]{16,100}$/.test(token)) {
    return invalidLinkPage();
  }
  const uid = await env.NOTIFICATION_STORE.get(`${UNSUBSCRIBE_PREFIX}${token}`);
  if (!uid) return invalidLinkPage();
  const subscription = await loadSubscriptionWithState(env, `${SUBSCRIPTION_PREFIX}${uid}`);
  const object = (await callSubscriptionStore(env, uid, { action: 'read' })).slot;
  // Nothing proves or disproves the link yet: the page changes nothing and
  // asks to try again once KV has caught up.
  const tryAgainPage = () => unsubscribePage(503, {
    title: copy.unavailable,
    body: copy.unavailableBody,
    action: pageButtonLink(PAPER_TOK_URL, copy.returnToPaperTok),
  });
  // An open object that names no token was last reopened by a Worker from
  // before ENG-193 (or never written by phase 1), so it cannot tell this link's
  // subscription from an earlier, cancelled one. The record KV returns has to:
  // one that names this link and was written since the object's last
  // cancellation belongs to the current subscription. One from before that
  // cancellation is a copy of the cancelled subscription (readPhase1Slot), so the
  // link is spent. One since the cancellation that names another token is the
  // current subscription's, so this link is not. A miss, even with the shortest
  // KV cache, or a cancelled copy of another subscription, proves nothing
  // (ENG-193).
  let proved = false;
  const legacy = object.migratable && !object.token;
  if (legacy) {
    // As readPhase1Slot reads: a miss, or a copy from before the cancellation,
    // is read again with the shortest KV cache.
    const first = await readKvRecord(env, uid);
    const kvRecord = first && first.revision >= (object.cancelledAt || 0)
      ? first
      : (await readKvRecord(env, uid, KV_MIN_CACHE_TTL_SECONDS)) ?? first;
    const names = kvRecord?.subscription?.unsubscribeToken === token;
    const sinceCancelled = Boolean(kvRecord && kvRecord.revision >= (object.cancelledAt || 0));
    if (!kvRecord || (!names && !sinceCancelled)) return tryAgainPage();
    proved = names && sinceCancelled;
  }
  // Otherwise a cached miss of a record just saved still works while the object
  // names this link's token. A subscription keeps one token for all its emails,
  // so a link from any email of the current subscription, not only the most
  // recent, still matches; only the links of an earlier, cancelled subscription
  // stop working. A record the object holds is the latest: another request
  // may have moved it in after the read above.
  const current = object.subscription ?? subscription;
  const valid = legacy
    ? proved
    : current ? current.unsubscribeToken === token : object.migratable && object.token === token;
  if (!valid) {
    // A second POST from the same link (a double click, or a mail client's
    // one-click POST before the reader's) may read a stale KV copy of the token
    // index and record; the object a cancellation closed says it already worked.
    // The index goes too, in case it is not a stale copy but one a first POST
    // left when it failed after closing the object.
    if (!current && !object.migratable && request.method === 'POST') {
      const indexKey = `${UNSUBSCRIBE_PREFIX}${token}`;
      await env.NOTIFICATION_STORE.delete(indexKey);
      // A cancellation whose request failed after its write may have left its
      // delivery state too; the object's cleanup journal names it.
      await acknowledgeCleanup(env, uid, await deleteJournaledKeys(env, uid, object, new Set([indexKey])));
      return unsubscribePage(200, { title: copy.disabledTitle, body: copy.disabledBody, action: pageButtonLink(PAPER_TOK_URL, copy.returnToPaperTok) });
    }
    await env.NOTIFICATION_STORE.delete(`${UNSUBSCRIBE_PREFIX}${token}`);
    return invalidLinkPage();
  }
  if (request.method === 'POST') {
    // The close lands only on the object version this check read, and only
    // while the object still holds this link's subscription. When anything
    // changed the object since the check, it is read again: a cancellation
    // already did what the link asks; another subscription's token makes the
    // link spent; a save of the same subscription (the object still names this
    // link) gets one more close on the version just read, since a mail
    // provider's one-click POST is seldom retried; anything else, such as a
    // Worker from before ENG-193 reopening it without a token, leaves the link
    // to a retry, with nothing written.
    let closed = await deleteSubscription(env, uid, subscription, token, object.version);
    if (!closed) {
      const now = (await callSubscriptionStore(env, uid, { action: 'read' })).slot;
      // Closed and empty is cancelled; a phase 2 object that holds a record is
      // closed too. What a failed cancellation left goes as on a second POST.
      if (!now.migratable && !now.subscription) {
        await acknowledgeCleanup(env, uid, await deleteJournaledKeys(env, uid, now));
        return unsubscribePage(200, { title: copy.disabledTitle, body: copy.disabledBody, action: pageButtonLink(PAPER_TOK_URL, copy.returnToPaperTok) });
      }
      const holder = now.token ?? now.subscription?.unsubscribeToken;
      if (holder !== undefined && holder !== token) {
        await env.NOTIFICATION_STORE.delete(`${UNSUBSCRIBE_PREFIX}${token}`);
        return invalidLinkPage();
      }
      if (holder === token) closed = await deleteSubscription(env, uid, subscription, token, now.version);
      if (!closed) return tryAgainPage();
    }
    if (!subscription) await env.NOTIFICATION_STORE.delete(`${UNSUBSCRIBE_PREFIX}${token}`);
  }

  const title = request.method === 'POST' ? copy.disabledTitle : copy.confirmTitle;
  const body = request.method === 'POST' ? copy.disabledBody : copy.confirmBody;
  const action = request.method === 'GET'
    ? `<form method="post" action="${escapeHtml(requestUrl.pathname)}?token=${encodeURIComponent(token)}"><button type="submit" class="pt-button">${escapeHtml(copy.confirmAction)}</button></form>
<a class="pt-link" href="${PAPER_TOK_URL}">${escapeHtml(copy.returnToPaperTok)}</a>`
    : pageButtonLink(PAPER_TOK_URL, copy.returnToPaperTok);
  return unsubscribePage(200, { title, body, action });
}

export async function getEmailScheduleHealth(env: WorkerEnv, now = Date.now()): Promise<{ available: boolean; fresh: boolean; code?: string; scheduledAt?: string | null; completedAt?: string | null } & Partial<Omit<ScheduleSummary, 'scheduledAt' | 'completedAt'>>> {
  if (!env.NOTIFICATION_STORE) {
    return { available: false, fresh: false, code: 'EMAIL_SCHEDULE_NOT_CONFIGURED' };
  }
  try {
    const summary = await env.NOTIFICATION_STORE.get<ScheduleSummary>(SCHEDULE_STATUS_KEY, 'json');
    if (!summary) return { available: false, fresh: false, code: 'EMAIL_SCHEDULE_NOT_RUN' };
    const completedAt = cleanText(summary.completedAt, 40);
    const completedTime = Date.parse(completedAt);
    const fresh = Number.isFinite(completedTime) && now - completedTime <= 30 * 60 * 60 * 1000;
    const count = (field: keyof ScheduleSummary) => Math.max(0, Number(summary[field]) || 0);
    return {
      available: true,
      fresh,
      ...(fresh ? {} : { code: 'EMAIL_SCHEDULE_STALE' }),
      scheduledAt: cleanText(summary.scheduledAt, 40) || null,
      completedAt: completedAt || null,
      scanned: count('scanned'),
      processed: count('processed'),
      deferred: count('deferred'),
      due: count('due'),
      sent: count('sent'),
      empty: count('empty'),
      invalid: count('invalid'),
      reconciled: count('reconciled'),
      uncertain: count('uncertain'),
      partial: count('partial'),
      skipped: count('skipped'),
      failed: count('failed'),
      failureCodes: Object.fromEntries(Object.entries(summary.failureCodes || {})
        .map(([code, value]): [string, number] => [cleanText(code, 100), Math.max(0, Number(value) || 0)])
        .filter(([code, value]) => code && value > 0)
        .slice(0, 24)),
    };
  } catch {
    return { available: false, fresh: false, code: 'EMAIL_SCHEDULE_UNAVAILABLE' };
  }
}

export async function checkEmailProviderHealth(env: WorkerEnv) {
  const provider = 'resend';
  if (!configuredEmailProvider(env)) {
    return { configured: false, available: false, provider, code: 'EMAIL_NOT_CONFIGURED' };
  }

  try {
    const response = await fetchWithDeadline(`${RESEND_API}/domains?limit=100`, {
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        accept: 'application/json',
        'user-agent': 'PaperTok/1.0',
      },
    }, EMAIL_HEALTH_TIMEOUT_MS);
    if (response.status === 401 || response.status === 403) {
      const errorPayload = await response.json<ProviderPayload>().catch((): ProviderPayload => ({}));
      // A "sending access" (restricted) Resend key can send emails but is not
      // allowed to list domains, so this probe comes back as 401 with
      // name "restricted_api_key". This does not prove that the sender domain
      // is verified, so report unknown sender status rather than an auth failure.
      // See https://resend.com/docs/api-reference/errors
      // Status alone is not enough: a bare 401/403 without this marker means a
      // genuinely rejected key (revoked, suspended, blocked) and must fail closed.
      const isRestrictedKey = response.status === 401 && (
        errorPayload?.name === 'restricted_api_key'
        || /restricted/i.test(errorPayload?.message || '')
      );
      if (isRestrictedKey) {
        return {
          configured: true,
          available: false,
          provider,
          permissionLimited: true,
          code: 'EMAIL_SENDER_STATUS_UNKNOWN',
        };
      }
      console.warn('Resend health probe rejected', response.status, errorPayload?.name || 'unknown');
      return { configured: true, available: false, provider, code: 'EMAIL_PROVIDER_AUTH_FAILED' };
    }
    if (!response.ok) return { configured: true, available: false, provider, code: 'EMAIL_PROVIDER_UNAVAILABLE' };
    const payload = await response.json<{ data?: Array<{ name?: string; status?: string }> }>()
      .catch((): { data?: Array<{ name?: string; status?: string }> } => ({}));
    if (!Array.isArray(payload.data)) {
      return { configured: true, available: false, provider, code: 'EMAIL_PROVIDER_UNAVAILABLE' };
    }
    const senderDomain = resolveResendSender(env).replace(/^.*@/, '').replace(/>$/, '').toLowerCase();
    const senderDomainRecord = payload.data.find(domain => domain.name?.toLowerCase() === senderDomain);
    const verified = senderDomainRecord?.status === 'verified';
    if (senderDomainRecord?.status === 'partially_verified') {
      return { configured: true, available: false, provider, code: 'EMAIL_SENDER_STATUS_UNKNOWN' };
    }
    return {
      configured: true,
      available: verified,
      provider,
      ...(verified ? { senderMode: 'verified-domain' } : { code: 'EMAIL_SENDER_NOT_VERIFIED' }),
    };
  } catch {
    return { configured: true, available: false, provider, code: 'EMAIL_PROVIDER_UNAVAILABLE' };
  }
}

// A source failure can retry on Tuesday. A definitively rejected send can
// retry through Sunday: the local ledger refuses before reserving and Resend's
// 429 response is a refusal. Other send failures may have delivered, so only
// their existing reservation is recovered.
function isWeeklySourceFailureRetry(subscription: Subscription, now: Date, dayStart: number) {
  if (now.getUTCDay() !== 2) return false;
  const weekStart = dayStart - DAY_MS;
  const lastSent = Date.parse(subscription.lastSentAt || '');
  if (Number.isFinite(lastSent) && lastSent >= weekStart) return false;
  const lastDelivery = subscription.lastDelivery;
  const failedAt = Date.parse(lastDelivery?.at || '');
  return lastDelivery?.status === 'failed'
    && lastDelivery.code === DIGEST_SOURCES_UNAVAILABLE
    && Number.isFinite(failedAt)
    && failedAt >= weekStart
    && failedAt <= now.getTime();
}

function isWeeklyRejectedSendRetry(subscription: Subscription, now: Date, dayStart: number) {
  if (now.getUTCDay() === 1) return false;
  const weekStart = dayStart - ((now.getUTCDay() + 6) % 7) * DAY_MS;
  const lastSent = Date.parse(subscription.lastSentAt || '');
  if (Number.isFinite(lastSent) && lastSent >= weekStart) return false;
  const lastDelivery = subscription.lastDelivery;
  const failedAt = Date.parse(lastDelivery?.at || '');
  return lastDelivery?.status === 'failed'
    && ['EMAIL_PROVIDER_LIMIT', 'EMAIL_PROVIDER_RATE_LIMIT'].includes(lastDelivery.code || '')
    && Number.isFinite(failedAt)
    && failedAt >= weekStart
    && failedAt <= now.getTime();
}

// Monday, whatever frequency the record stored: see DIGEST_FREQUENCY.
function isSubscriptionCalendarDue(subscription: Subscription, now: Date) {
  if (!subscription?.enabled) return false;
  const lastSent = Date.parse((subscription.lastSentAt || 0) as string);
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return (now.getUTCDay() === 1 && (!lastSent || lastSent < dayStart))
    || (now.getUTCDay() !== 1 && subscription.owedCurrentWeek === true)
    || isWeeklySourceFailureRetry(subscription, now, dayStart)
    || isWeeklyRejectedSendRetry(subscription, now, dayStart);
}

function isSubscriptionDue(subscription: Subscription, now: Date) {
  if (!isSubscriptionCalendarDue(subscription, now)) return false;
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const lastSent = Date.parse(subscription.lastSentAt || '');
  if (subscription.owedCurrentWeek && Number.isFinite(lastSent) && lastSent >= dayStart) return false;
  const lastDeliveryAt = Date.parse((subscription.lastDelivery?.at || 0) as string);
  if (!Number.isFinite(lastDeliveryAt) || lastDeliveryAt < dayStart) return true;
  const elapsed = now.getTime() - lastDeliveryAt;
  // An ORCID connection can make a source-less subscription eligible without a preference save.
  if (subscription.lastDelivery?.status === 'invalid') return !hasDigestSource(subscription);
  if (subscription.lastDelivery?.status === 'failed' && subscription.lastDelivery.code === 'EMAIL_PROVIDER_LIMIT') return false;
  if (subscription.lastDelivery?.status === 'empty') return elapsed >= EMPTY_RETRY_INTERVAL_MS;
  if (subscription.lastDelivery?.status === 'failed') return elapsed >= FAILURE_RETRY_INTERVAL_MS;
  return true;
}

function shouldInspectPreviousDay(subscription: Subscription, now: Date) {
  return isSubscriptionCalendarDue(subscription, now) || [2, 3].includes(now.getUTCDay());
}

function allowsNewScheduledDelivery(now: Date) {
  return !(now.getUTCHours() === 13 && now.getUTCMinutes() >= 40);
}

async function loadScheduleCursor(store: KVNamespace) {
  try {
    return cleanText(await store.get(SCHEDULE_CURSOR_KEY), 2_000) || undefined;
  } catch {
    return undefined;
  }
}

async function persistScheduleCursor(store: KVNamespace, cursor: string | undefined) {
  if (cursor) await store.put(SCHEDULE_CURSOR_KEY, cursor);
  else await store.delete(SCHEDULE_CURSOR_KEY);
}

type ListedKey = { name: string; expiration?: number };
type RenewalHint = {
  active: boolean;
  behind: boolean;
  linkKey: string;
  migratedKey: boolean;
  migratedLink: boolean;
};
// `left` is for keys that are due; `linkLeft` is for restoring a live
// subscriber's missing link while the schedule key still has months to run, so
// a backlog of missing links can never use up the renewals of due keys.
type RenewalBudget = { left: number; linkLeft: number; deferred: number; behindExpiring: number; links: Set<string> };

/**
 * Renews the expiry of a reader's KV keys while their subscription is active:
 * the unsubscribe-link index and the schedule's key. `hint` is what the
 * schedule's read showed; the object is read again here, before and after the
 * writes, and decides what the schedule key may hold.
 *
 * Active in phase 1 means a record that is on, with the object open at the
 * version the record carries (not behind, see readPhase1Slot), or an index for
 * a subscription the object holds. Whenever the object holds a subscription
 * (phase 2, or phase 1 after a rollback), the schedule key is written as its
 * `{"uid"}` index, even where KV still held a record. Phase 2 renewal never
 * writes anything but `{"uid"}`; phase 1 never writes back a record whose
 * revision is not the object's current version, and replaces a full record
 * with `{"uid"}` if a phase 2 Worker moved the reader in between.
 *
 * The unsubscribe link is written before the schedule key, even when it is
 * currently missing, so a failed link write keeps the schedule key due in the
 * next window and a lost link recovers. A missing link for a live subscription
 * is also restored in the next window whatever the schedule key's expiry says.
 * Each renewal write or delete is tried once (without a 1 s retry) so a delayed
 * retry cannot land over a save made in that second. After its writes the
 * object is read again: a cancellation that landed in between has the written
 * keys deleted once more (except the schedule key while the cleanup journal
 * lists entries).
 *
 * A key the list shows without an expiry, written before keys had one, gets one
 * unless the object holds no subscription and a cancellation closed it (a
 * record predating `cancelledAt` is deleted in phase 1, or replaced with an
 * expiring `{"uid"}` index when cleanup is pending; a record at or above
 * `cancelledAt` belongs to a re-subscription made since `before` and is left
 * alone; phase 2 leaves deleted keys alone unless cleanup is pending) or the KV
 * value is a parsed record without an unsubscribe token (never written back;
 * phase 1 deletes one without an expiry unless cleanup is pending). An inactive
 * reader's key that already expires is left to expire.
 */
async function renewSubscriptionKeys(env: WorkerEnv, key: ListedKey, now: Date, hint: RenewalHint, renewals: RenewalBudget) {
  const left = key.expiration ? key.expiration - now.getTime() / 1000 : undefined;
  if (hint.behind && left !== undefined && left < SUBSCRIPTION_KEY_BEHIND_WARN_BELOW_SECONDS) {
    renewals.behindExpiring += 1;
  }
  const store = env.NOTIFICATION_STORE!;
  const uid = subscriptionUid(key.name);
  const keyDue = !hint.migratedKey && (left === undefined || (hint.active && left < SUBSCRIPTION_KEY_RENEW_BELOW_SECONDS));
  const migratedLinkDue = hint.migratedKey && !hint.migratedLink && hint.active && (left === undefined || left < SUBSCRIPTION_KEY_RENEW_BELOW_SECONDS);
  const linkMissing = !keyDue && !migratedLinkDue && !hint.migratedLink && Boolean(hint.active && hint.linkKey)
    && await store.get(hint.linkKey) !== uid;
  if (!keyDue && !migratedLinkDue && !linkMissing) return;
  const budget = keyDue || migratedLinkDue ? 'left' : 'linkLeft';
  if (renewals[budget] <= 0) {
    renewals.deferred += 1;
    return;
  }
  renewals[budget] -= 1;
  const phase1 = subscriptionInKv(env);
  const index = JSON.stringify({ uid });
  const { slot: before } = await callSubscriptionStore(env, uid, { action: 'read' });
  const raw = await store.get(key.name);
  if (raw === null && !before.subscription) return;
  let value: unknown = null;
  if (raw !== null) {
    try {
      value = JSON.parse(raw);
    } catch {
      // Not a value this Worker wrote: in phase 1 it only gets an expiry.
    }
  }
  const parsed = value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).some(field => field !== 'uid')
    ? value as Subscription
    : null;
  if (!before.subscription && !before.migratable) {
    // Only a record written before the last cancellation belongs to the closed
    // state; a higher revision belongs to a re-subscription made since `before`.
    if (parsed && (Number(parsed.revision) || 0) >= (before.cancelledAt || 0)) return;
    if (before.cleanup?.length) {
      // Cleanup is pending: keep only the index with an expiry, never a personal record.
      if (left === undefined) await store.put(key.name, index, { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
      return;
    }
    if (!phase1) return;
    if (parsed) {
      if (left === undefined) await store.delete(key.name);
      return;
    }
    if (left === undefined) await store.put(key.name, raw!, { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
    return;
  }
  if (!before.subscription && parsed && (typeof parsed.unsubscribeToken !== 'string' || !parsed.unsubscribeToken)) {
    // A parsed record without an unsubscribe token cannot be moved or
    // unsubscribed from (readKvRecord/readSubscriptionSlot). Never write it
    // back; in phase 2 readSubscriptionSlot already deleted it, and a cached
    // read may still return it here.
    if (before.cleanup?.length) {
      if (left === undefined) await store.put(key.name, index, { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
    } else if (phase1 && left === undefined) {
      await store.delete(key.name);
    }
    return;
  }
  if (!before.subscription) {
    // Phase 2 renewal never writes anything but `{"uid"}` — never a cached legacy
    // record, and never over an unmoved phase 1 record.
    if (!phase1) {
      if (!parsed && left === undefined) await store.put(key.name, index, { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
      return;
    }
    // Phase 1 never writes back a record whose revision is not the object's
    // current version: it is an older copy (e.g. a cached read from before a
    // save or cancellation).
    if (parsed && (Number(parsed.revision) || 0) !== before.version) return;
  }
  const live = before.subscription
    ? Boolean(before.subscription.enabled)
    : Boolean(phase1 && parsed?.enabled);
  if (left !== undefined && !live) return;
  const written = before.subscription ? index : raw!;
  const token = live ? (before.subscription ?? parsed)?.unsubscribeToken : undefined;
  const linkKey = token ? `${UNSUBSCRIBE_PREFIX}${token}` : '';
  const writeKey = keyDue || Boolean(before.subscription && parsed);
  // Each renewal mutation is tried once: KV refuses a second write to a key
  // within a second, and a retry a second later could land over a save made in
  // that second; a failed key stays due for the next window.
  if (linkKey) {
    renewals.links.add(linkKey);
    await store.put(linkKey, uid, { expirationTtl: LINK_INDEX_TTL_SECONDS });
  }
  if (writeKey) {
    await store.put(key.name, written, { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
  }
  if (!live && !parsed) return;
  const { slot: after } = await callSubscriptionStore(env, uid, { action: 'read' });
  if (after.subscription) {
    // A phase 2 Worker moved the reader while phase 1 wrote the full record:
    // replace it with the `{"uid"}` index instead of leaving personal data in KV.
    if (writeKey && written !== index) await store.put(key.name, index, { expirationTtl: SUBSCRIPTION_KEY_TTL_SECONDS });
    if (linkKey && after.subscription.unsubscribeToken !== token) await store.delete(linkKey);
    return;
  }
  if (after.migratable) return;
  if (writeKey && !after.cleanup?.length) await store.delete(key.name);
  if (linkKey) await store.delete(linkKey);
}

/**
 * Gives an expiry to the unsubscribe-link indexes that have none, a page per
 * window: those written before links expired, and any a Worker from before
 * this one writes after a rollback. Once it has passed every link it rests for
 * LINK_EXPIRY_SWEEP_REST_MS and then starts again. The link of an active
 * subscription is renewed with its reader's keys (renewSubscriptionKeys); links
 * written by renewal in this run (`skipKeys`) are skipped so eventual
 * consistency in KV `list` does not collide with them within the same second.
 * A link that fails both attempts is counted in a fixed warning and skipped so
 * later pages still advance; the next pass revisits it after the rest period.
 * A link a cancellation deletes while this reads it can be put back, now with
 * an expiry: it points at no subscription, and the next POST from that link
 * removes it.
 */
async function sweepUnexpiringLinks(store: KVNamespace, now: Date, skipKeys: ReadonlySet<string>) {
  const state = cleanText(await store.get(LINK_EXPIRY_SWEEP_KEY), 2_000);
  const finished = state.startsWith(LINK_EXPIRY_SWEEP_DONE);
  if (finished && now.getTime() - Number(state.slice(LINK_EXPIRY_SWEEP_DONE.length)) < LINK_EXPIRY_SWEEP_REST_MS) return;
  const cursor = finished ? undefined : state || undefined;
  let page;
  try {
    page = await store.list({ prefix: UNSUBSCRIBE_PREFIX, cursor, limit: LINK_EXPIRY_SWEEP_PAGE_SIZE });
  } catch (error) {
    if (!cursor) throw error;
    // A cursor KV no longer accepts starts the sweep again.
    await kvWrite(() => store.delete(LINK_EXPIRY_SWEEP_KEY));
    return;
  }
  const pending = (page.keys as ListedKey[]).filter(key => !key.expiration && !skipKeys.has(key.name));
  const results = await mapWithConcurrency(pending, LINK_EXPIRY_SWEEP_CONCURRENCY, async (key) => {
    const uid = await store.get(key.name);
    if (uid !== null) await kvWrite(() => store.put(key.name, uid, { expirationTtl: LINK_INDEX_TTL_SECONDS }));
  });
  const failed = results.filter(result => result.status === 'rejected').length;
  if (failed) {
    // A count only, never the key or error message: a KV error can name a token.
    console.warn('Could not give some unsubscribe links an expiry; advancing sweep', failed);
  }
  await kvWrite(() => store.put(
    LINK_EXPIRY_SWEEP_KEY,
    page.list_complete || !page.cursor ? `${LINK_EXPIRY_SWEEP_DONE}${now.getTime()}` : page.cursor,
  ));
}

function failureCodeCounts(sourceReport?: SourceReportInput, code?: string) {
  const counts = { ...(sourceReport?.failureCodes || {}) };
  if (code) counts[code] = (counts[code] || 0) + 1;
  return counts;
}

function mergeSourceReports(target: SourceReport, report?: SourceReportInput) {
  if (!report) return target;
  (['attempted', 'succeeded', 'failed', 'requestAttempts', 'retried', 'requiredFailed'] as const).forEach((field) => {
    target[field] += Math.max(0, Number(report[field]) || 0);
  });
  Object.entries(report.bySource || {}).forEach(([source, counts]) => {
    const bucket = sourceBucket(target, source)!;
    (['attempted', 'succeeded', 'failed', 'requestAttempts', 'retried'] as const).forEach((field) => {
      bucket[field] += Math.max(0, Number(counts?.[field]) || 0);
    });
  });
  Object.entries(report.failureCodes || {}).forEach(([code, count]) => {
    target.failureCodes[code] = (target.failureCodes[code] || 0) + Math.max(0, Number(count) || 0);
  });
  return target;
}

// A cutoff only moves forward: a later send must not bring back days a lookup already covered.
function citationCutoffPatch(state: DeliveryState, through: string | undefined) {
  return through && through > (state.citationThrough || '') ? { citationThrough: through } : {};
}

async function recordSubscriptionOutcome(env: WorkerEnv, key: string, subscription: Subscription, status: string, at: string, {
  code,
  paperCount = 0,
  partial = false,
  sourceReport,
  heldDigest,
  citationLookupWeek,
  citationThrough,
}: StatusOptions & { heldDigest?: DeliveryState['heldDigest']; citationLookupWeek?: string; citationThrough?: string } = {}) {
  return updateDeliveryState(env, key, subscription, state => ({
    lastCheckedAt: at,
    ...citationCutoffPatch(state, citationThrough),
    ...(['empty', 'invalid'].includes(status) ? { owedCurrentWeek: false } : {}),
    ...(heldDigest === undefined ? {} : { heldDigest }),
    ...(citationLookupWeek ? { citationLookupWeek } : {}),
    lastDelivery: lastDeliveryStatus(status, at, {
      code,
      paperCount,
      partial,
      sourceReport,
    }),
  }));
}

async function persistScheduledDelivery(env: WorkerEnv, key: string, subscription: Subscription, delivery: DeliveryOutcome, now: Date, selectedAt: string | undefined): Promise<ScheduledOutcome> {
  const status = delivery.uncertain ? 'uncertain' : delivery.reconciled ? 'reconciled' : 'sent';
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const weekStart = dayStart - ((now.getUTCDay() + 6) % 7) * DAY_MS;
  const selectedTime = Date.parse(selectedAt || '');
  const carriedFromLastWeek = Number.isFinite(selectedTime) && selectedTime < weekStart && selectedTime >= weekStart - 7 * DAY_MS;
  const updated = await updateDeliveryState(
    env,
    key,
    subscription,
    state => ({
      ...deliveryStatePatch(state, delivery.delivery!, status),
      owedCurrentWeek: carriedFromLastWeek,
    }),
  );
  if (!updated && delivery.sent) {
    return {
      sent: true,
      partial: Boolean(delivery.delivery!.partial),
      sources: compactSourceReport(delivery.delivery!.sources),
      failureCodes: failureCodeCounts(delivery.delivery!.sources),
    };
  }
  if (!updated) return { skipped: true };
  return {
    [status]: true,
    partial: Boolean(delivery.delivery!.partial),
    sources: compactSourceReport(delivery.delivery!.sources),
    failureCodes: failureCodeCounts(
      delivery.delivery!.sources,
      delivery.uncertain ? 'EMAIL_SEND_OUTCOME_UNCONFIRMED' : undefined,
    ),
  };
}

async function processScheduledSubscription(
  env: WorkerEnv,
  key: ListedKey,
  now: Date,
  openAlexRequests: OpenAlexRequests,
  renewals: RenewalBudget,
): Promise<ScheduledOutcome> {
  const phase1 = subscriptionInKv(env) ? await readPhase1Slot(env, subscriptionUid(key.name)) : undefined;
  const record = await loadSubscriptionRecord(env, key.name, phase1);
  const hint: RenewalHint = {
    active: Boolean(record?.subscription.enabled && !record.behind),
    behind: Boolean(record ? record.subscription.enabled && record.behind : phase1?.behind),
    linkKey: record?.subscription.enabled && !record.behind && record.subscription.unsubscribeToken
      ? `${UNSUBSCRIBE_PREFIX}${record.subscription.unsubscribeToken}`
      : '',
    migratedKey: Boolean(record?.migrated),
    migratedLink: Boolean(record?.migratedLink),
  };
  if (hint.migratedLink && hint.linkKey) renewals.links.add(hint.linkKey);
  let outcome: ScheduledOutcome;
  try {
    // Phase 1 removes what the object's cleanup journal lists for a reader
    // without a subscription, as phase 2 does in deleteScheduleIndex: a
    // cancellation that failed kept the schedule key for this. The key stays,
    // since a read that missed a record may be a stale one.
    if (phase1?.slot.cleanup?.length && !record) {
      await acknowledgeCleanup(env, subscriptionUid(key.name), await deleteJournaledKeys(env, subscriptionUid(key.name), phase1.slot));
    }
    // A reader the welcome opt-in subscribed has only an index at the schedule
    // key, never a record (readPhase1Slot). One left for a closed, empty object,
    // by an index write that landed after an unsubscribe or an account deletion,
    // points at nothing, so phase 1 removes it too (deleteScheduleIndex keeps a
    // record, and puts the index back if they subscribe meanwhile). Renewal in
    // `finally` still runs after it, even when it fails.
    if (phase1 && !record && phase1.slot.resident && !phase1.slot.migratable) await deleteScheduleIndex(env, subscriptionUid(key.name));
    outcome = await processLoadedSubscription(env, key, now, openAlexRequests, record);
  } finally {
    // Even when journal cleanup or the digest fails: the key's expiry does not wait on them.
    await renewSubscriptionKeys(env, key, now, hint, renewals).catch((error: unknown) => {
      // A fixed code, never the message: a KV error can name the key, and so the
      // reader's uid or unsubscribe token. Writing the link first keeps the
      // schedule key due in the next window when renewal fails.
      console.warn('Could not renew the expiry of an email subscription key', error instanceof EmailNotificationError ? error.code : 'EMAIL_KEY_RENEWAL_FAILED');
    });
  }
  // A listed key whose KV read returned nothing counts too, when the object
  // holds a reopened reader (see readPhase1Slot): a cached miss must not make
  // the window look clean.
  if (!phase1?.behind) return outcome;
  // Phase 1: a KV record behind the object is held until a save writes it
  // again. Counted in every window, enabled or not and due or not, so a window
  // without held readers shows none remain (worker/README.md, phase 2 step 0).
  const failureCodes = { ...outcome.failureCodes };
  failureCodes.EMAIL_SUBSCRIPTION_HELD = (failureCodes.EMAIL_SUBSCRIPTION_HELD || 0) + 1;
  return { ...outcome, failureCodes };
}

async function processLoadedSubscription(
  env: WorkerEnv,
  key: { name: string },
  now: Date,
  openAlexRequests: OpenAlexRequests,
  record: Awaited<ReturnType<typeof loadSubscriptionRecord>>,
): Promise<ScheduledOutcome> {
  const subscription = record && subscriptionWithState(record);
  // An index a save wrote just after an unsubscribe points at no subscription.
  // In phase 1 the key is the record itself, and a read that missed it may be
  // a stale one, so only a cancellation deletes it; the caller has removed the
  // index of a reader the welcome opt-in subscribed, which is never a record.
  if (!subscription && !subscriptionInKv(env)) await deleteScheduleIndex(env, subscriptionUid(key.name));
  if (!subscription?.enabled || !shouldInspectPreviousDay(subscription, now)) return { skipped: true };
  const checkedAt = now.toISOString();
  let sourceReport: SourceReport | undefined;
  let attemptedPapers: DigestPaper[] | undefined;
  let citations: DigestCitations | undefined;
  let heldSelectedAt: string | undefined;
  let citationLookupWeek: string | undefined;
  // Set when this run's lookup finished with nothing to send, so no later send re-reads those days.
  let citationThrough: string | undefined;
  try {
    const resumed = await resumeScheduledDelivery(subscription, env, {
      now: now.getTime(),
      key: key.name,
    });
    if (resumed) {
      if (resumed.pending || resumed.cancelled) return { skipped: true };
      return persistScheduledDelivery(
        env, key.name, subscription, resumed, now,
        subscription.heldDigest?.selectionKey === heldDigestSelectionKey(subscription)
          ? subscription.heldDigest.selectedAt
          : undefined,
      );
    }

    const hasStandardSource = hasDigestSource(subscription);
    // A phase 1 record behind its object cannot pass the final send check.
    if (!isSubscriptionDue(subscription, now) || !allowsNewScheduledDelivery(now) || record?.behind) {
      return { skipped: true };
    }
    let orcid: DigestOrcid | null = null;
    try {
      orcid = await readDigestOrcid(env, subscription.uid);
    } catch {
      if (!hasStandardSource) {
        // Keep the retry tied to the rejected send. The weekly lookup has already been used.
        if (subscription.heldDigest?.citations) {
          return { failed: true, failureCodes: { EMAIL_ORCID_PROFILE_UNAVAILABLE: 1 } };
        }
        throw new EmailDigestTransientError(createSourceReport());
      }
    }
    if (!hasStandardSource && !orcid) {
      const code = 'EMAIL_SUBSCRIPTION_INVALID';
      if (subscription.lastDelivery?.status !== 'invalid') {
        await recordSubscriptionOutcome(env, key.name, subscription, 'invalid', checkedAt, { code, heldDigest: null });
      }
      return { invalid: true, failureCodes: { [code]: 1 } };
    }

    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const weekStart = dayStart - ((now.getUTCDay() + 6) % 7) * DAY_MS;
    const held = subscription.heldDigest;
    const selectedAt = Date.parse(held?.selectedAt || '');
    const selectionKey = heldDigestSelectionKey(subscription);
    if (
      held && (held.papers.length || (held.citations && held.citations.connectedAt === orcid?.connectedAt))
      && held.selectionKey === selectionKey
      && Number.isFinite(selectedAt)
      && selectedAt >= weekStart - 7 * DAY_MS
      && selectedAt <= now.getTime()
    ) {
      attemptedPapers = held.papers;
      if (held.citations?.connectedAt === orcid?.connectedAt) citations = held.citations;
      sourceReport = mergeSourceReports(createSourceReport(), held.sourceReport);
      heldSelectedAt = held.selectedAt;
    } else {
      const week = utcDay(weekStart);
      if (orcid && subscription.citationLookupWeek === week && !hasStandardSource) return { skipped: true };
      if (orcid && subscription.citationLookupWeek !== week) {
        const quota = await reserveRequestQuota(env.REQUEST_QUOTA_LEDGER, {
          periodKey: `email-citations:week:${week}`,
          subject: subscription.uid!, subjectLimit: 1, globalLimit: 1, globalAmount: 0,
          expiresAt: weekStart + WEEK_MS,
        }).catch(() => null);
        // The owner of the weekly reservation can still be selecting or sending this edition.
        if (quota?.scope === 'user') return { skipped: true };
        if (quota?.accepted) citationLookupWeek = week;
      }
      const collected = await collectDigestPapers(subscription, env, { now: now.getTime(), openAlexRequests })
        .catch((error: unknown) => {
          if (error instanceof EmailDigestTransientError) return error;
          throw error;
        });
      if (orcid && citationLookupWeek) {
        citations = await collectDigestCitations(subscription, env, orcid, now.getTime());
        if (citations && !citations.papers.length) citationThrough = utcDay(now.getTime());
      }
      if (collected instanceof EmailDigestTransientError && !citations?.papers.length) throw collected;
      attemptedPapers = collected instanceof EmailDigestTransientError ? [] : collected.papers;
      sourceReport = collected.sourceReport;
    }
    if (!attemptedPapers.length && !citations?.papers.length) {
      await recordSubscriptionOutcome(env, key.name, subscription, 'empty', checkedAt, { sourceReport, heldDigest: null, citationLookupWeek, citationThrough });
      return {
        empty: true,
        partial: false,
        sources: compactSourceReport(sourceReport),
        failureCodes: failureCodeCounts(sourceReport),
      };
    }

    const delivery = await sendDigest(subscription, attemptedPapers, env, {
      now: now.getTime(),
      key: key.name,
      sourceReport,
      editionAt: heldSelectedAt ? Date.parse(heldSelectedAt) : undefined,
      citations,
    });
    if (delivery.pending) return { skipped: true, sources: compactSourceReport(sourceReport) };
    if (delivery.invalid) {
      const code = 'EMAIL_SUBSCRIPTION_INVALID';
      await recordSubscriptionOutcome(env, key.name, subscription, 'invalid', checkedAt, { code, sourceReport, heldDigest: null, citationLookupWeek });
      return {
        invalid: true,
        sources: compactSourceReport(sourceReport),
        failureCodes: failureCodeCounts(sourceReport, code),
      };
    }
    if (delivery.cancelled) {
      if (citationLookupWeek) await updateDeliveryState(env, key.name, subscription, state => ({ citationLookupWeek, ...citationCutoffPatch(state, citationThrough) }));
      return { skipped: true, sources: compactSourceReport(sourceReport) };
    }
    return persistScheduledDelivery(env, key.name, subscription, delivery, now, heldSelectedAt);
  } catch (error) {
    captureWorkerException(error, 'schedule');
    sourceReport ||= (error as EmailNotificationError)?.sourceReport;
    const code = cleanText((error as EmailNotificationError)?.code, 100) || 'EMAIL_SCHEDULE_PROCESSING_FAILED';
    console.warn('Scheduled email subscription failed', code);
    try {
      await recordSubscriptionOutcome(
        env,
        key.name,
        subscription,
        'failed',
        checkedAt,
        {
          code,
          sourceReport,
          citationLookupWeek,
          citationThrough,
          heldDigest: ['EMAIL_PROVIDER_LIMIT', 'EMAIL_PROVIDER_RATE_LIMIT'].includes(code) && (attemptedPapers?.length || citations)
            ? {
              papers: attemptedPapers || [],
              ...(citations ? { citations } : {}),
              sourceReport: compactSourceReport(sourceReport),
              selectedAt: heldSelectedAt || checkedAt,
              selectionKey: heldDigestSelectionKey(subscription),
            }
            : null,
        },
      );
    } catch (recordError) {
      console.warn('Could not persist subscription delivery failure', (recordError as Error)?.message || recordError);
    }
    return {
      failed: true,
      partial: false,
      sources: compactSourceReport(sourceReport),
      failureCodes: failureCodeCounts(sourceReport, code),
    };
  }
}

async function recordScheduleOutcome(env: WorkerEnv, summary: ScheduleSummary) {
  console.info('Email notification schedule completed', JSON.stringify(summary));
  if (!env.NOTIFICATION_STORE) return;
  try {
    await env.NOTIFICATION_STORE.put(SCHEDULE_STATUS_KEY, JSON.stringify(summary));
  } catch (error) {
    console.warn('Could not persist email notification schedule outcome', (error as EmailNotificationError)?.message || error);
  }
  try {
    const historyKey = `${SCHEDULE_HISTORY_PREFIX}${summary.scheduledAt}`;
    await env.NOTIFICATION_STORE.put(historyKey, JSON.stringify(summary), {
      expirationTtl: SCHEDULE_HISTORY_TTL_SECONDS,
    });
  } catch (error) {
    console.warn('Could not persist email notification schedule history', (error as EmailNotificationError)?.message || error);
  }
}

export async function runEmailNotificationSchedule(env: WorkerEnv, scheduledTime = Date.now()) {
  const now = new Date(scheduledTime);
  const startedAt = Date.now();
  const provider = configuredEmailProvider(env);
  const ledgerMissing = Boolean(provider && env.NOTIFICATION_STORE) && emailDeliveryLedgerMode(env) === 'missing';
  if (ledgerMissing) {
    console.error('Email delivery ledger binding is missing; refusing to send without an atomic daily limit');
  }
  // The schedule also scans Thursday through Sunday for subscriptions held by
  // an earlier day's provider limit.
  const disabled = !env.NOTIFICATION_STORE || !provider || ledgerMissing;
  if (disabled && env.NOTIFICATION_STORE) {
    // A fixed line: every key of a subscription expires 120 days after its last
    // write, and only a running schedule renews them (renewSubscriptionKeys).
    console.warn('Email schedule disabled: subscription keys are not renewed and expire 120 days after their last write');
  }
  if (!env.NOTIFICATION_STORE || disabled) {
    const summary: ScheduleSummary = {
      scheduledAt: now.toISOString(),
      completedAt: new Date().toISOString(),
      provider: provider || null,
      scanned: 0,
      processed: 0,
      deferred: 0,
      due: 0,
      sent: 0,
      empty: 0,
      invalid: 0,
      reconciled: 0,
      uncertain: 0,
      partial: 0,
      skipped: 1,
      failed: 0,
      sources: compactSourceReport(),
      failureCodes: ledgerMissing ? { EMAIL_DELIVERY_LEDGER_MISSING: 1 } : {},
      ...(disabled ? { disabled: true } : {}),
    };
    await recordScheduleOutcome(env, summary);
    return summary;
  }
  let cursor = await loadScheduleCursor(env.NOTIFICATION_STORE);
  let scanned = 0;
  let processed = 0;
  let deferred = 0;
  let sent = 0;
  let empty = 0;
  let invalid = 0;
  let reconciled = 0;
  let uncertain = 0;
  let partial = 0;
  let skipped = 0;
  let failed = 0;
  const sources = createSourceReport();
  const failureCodes: Record<string, number> = {};
  // One per run, never module-level: the isolate outlives the run, so a shared
  // map would hand one run's answers to the next and grow without bound.
  const openAlexRequests: OpenAlexRequests = new Map();
  const renewals: RenewalBudget = { left: SUBSCRIPTION_KEY_RENEWALS_PER_RUN, linkLeft: SUBSCRIPTION_KEY_RENEWALS_PER_RUN, deferred: 0, behindExpiring: 0, links: new Set() };
  let inventoryComplete = false;
  while (!inventoryComplete) {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= SCHEDULE_PROCESSING_BUDGET_MS - SCHEDULE_MIN_BATCH_REMAINING_MS) {
      deferred = 1;
      skipped += 1;
      failureCodes.EMAIL_SCHEDULE_TIME_BUDGET = 1;
      break;
    }
    let page;
    try {
      page = await env.NOTIFICATION_STORE.list({
        prefix: SUBSCRIPTION_PREFIX,
        cursor,
        limit: SCHEDULE_PAGE_SIZE,
      });
    } catch (error) {
      if (!cursor) throw error;
      console.warn('Email schedule cursor was invalid; restarting subscription scan');
      cursor = undefined;
      await persistScheduleCursor(env.NOTIFICATION_STORE, undefined);
      continue;
    }
    const batch = page.keys || [];
    const results = await Promise.allSettled(batch.map(key => processScheduledSubscription(
      env,
      key,
      now,
      openAlexRequests,
      renewals,
    )));
    processed += batch.length;
    scanned += batch.length;
    sent += results.filter(result => result.status === 'fulfilled' && result.value?.sent).length;
    empty += results.filter(result => result.status === 'fulfilled' && result.value?.empty).length;
    invalid += results.filter(result => result.status === 'fulfilled' && result.value?.invalid).length;
    reconciled += results.filter(result => result.status === 'fulfilled' && result.value?.reconciled).length;
    uncertain += results.filter(result => result.status === 'fulfilled' && result.value?.uncertain).length;
    partial += results.filter(result => result.status === 'fulfilled' && result.value?.partial).length;
    skipped += results.filter(result => result.status === 'fulfilled' && result.value?.skipped).length;
    failed += results.filter(result => (
      result.status === 'rejected' || (result.status === 'fulfilled' && result.value?.failed)
    )).length;
    results.forEach((result) => {
      if (result.status === 'fulfilled') mergeSourceReports(sources, result.value?.sources);
      const counts = result.status === 'fulfilled'
        ? result.value?.failureCodes
        : { EMAIL_SCHEDULE_PROCESSING_FAILED: 1 };
      Object.entries(counts || {}).forEach(([code, count]) => {
        failureCodes[code] = (failureCodes[code] || 0) + Number(count || 0);
      });
    });
    cursor = page.list_complete ? undefined : page.cursor;
    inventoryComplete = Boolean(page.list_complete || !page.cursor);
    try {
      await persistScheduleCursor(env.NOTIFICATION_STORE, cursor);
    } catch (error) {
      console.warn('Could not persist email schedule cursor', (error as EmailNotificationError)?.message || error);
    }
    if (!batch.length && !cursor) inventoryComplete = true;
  }
  // Counts only, never identifiers.
  if (renewals.deferred) console.warn('Email subscription keys left for the next window by the renewal cap', renewals.deferred);
  if (renewals.behindExpiring) console.warn('Email subscription keys expiring while their record is behind its object', renewals.behindExpiring);
  try {
    await sweepUnexpiringLinks(env.NOTIFICATION_STORE, now, renewals.links);
  } catch {
    // A fixed message, never the error's: a KV error can name a link's key.
    console.warn('Could not give the unsubscribe links an expiry');
  }
  const summary: ScheduleSummary = {
    scheduledAt: now.toISOString(),
    completedAt: new Date().toISOString(),
    provider,
    scanned,
    processed,
    deferred,
    due: sent + empty + invalid + reconciled + uncertain + failed,
    sent,
    empty,
    invalid,
    reconciled,
    uncertain,
    partial,
    skipped,
    failed,
    sources: compactSourceReport(sources),
    failureCodes,
  };
  await recordScheduleOutcome(env, summary);
  return summary;
}

export const emailNotificationInternals = {
  // Exported for the F2 deadline regressions: the tests need to hand them a
  // 25 ms deadline instead of waiting out the real one.
  fetchDigestSource,
  fetchWithDeadline,
  buildDeliveryReservationId,
  buildProviderIdempotencyKey,
  buildResendIdempotencyKey,
  collectDigestPapers,
  compactSourceReport,
  configuredEmailProvider,
  sanitizeFollow,
  sanitizePaper,
  sanitizePreferences,
  topicSearchQuery,
  fetchOpenAlexUpdates,
  fetchOpenAlexDigestPayload,
  saveSubscription,
  startDigestOptIn,
  loadSubscriptionWithState,
  mergePapers,
  arxivCategoriesForFollow,
  parseArxivDigestFeed,
  selectDigestPapers,
  isSubscriptionDue,
  isSubscriptionCalendarDue,
  resendSendErrorCode,
  renderScientificHtml,
  renderDigest,
  readBoundedJson,
  allowsNewScheduledDelivery,
  digestFollowsForWindow,
  providerOutcomeDefinitelyRejected,
  deliveryLedgerPrefix: DELIVERY_LEDGER_PREFIX,
  deliveryStatePrefix: DELIVERY_STATE_PREFIX,
  scheduleCursorKey: SCHEDULE_CURSOR_KEY,
  scheduleHistoryPrefix: SCHEDULE_HISTORY_PREFIX,
  scheduleStatusKey: SCHEDULE_STATUS_KEY,
};

// Petri holding up her key (PetriKey), rasterised because mail clients do not
// draw SVG. Decorative: the email reads the same with images blocked.
const VERIFICATION_ART_URL = 'https://papertok.app/email/petri-key.png';

/** The verification screens' empty state, set as an email: Petri, title, line and ink action. */
function renderInstitutionVerificationEmail(email: string, link: string) {
  const { page: wash, sheet: paper, ink, secondary, tertiary, frame: rule, brand } = EMAIL_PALETTE;
  const { serif, sans } = EMAIL_FONTS;
  const href = escapeHtmlCharacters(link);
  const address = escapeHtmlCharacters(email);
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light">
<title>Verify your university email</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&amp;family=Newsreader:opsz,wght@6..72,600&amp;family=IBM+Plex+Mono:wght@600&amp;display=swap" rel="stylesheet">
<style>@media (max-width:620px){.pt-shell{padding:32px 20px 28px!important}.pt-title{font-size:24px!important}}</style>
</head><body style="margin:0;padding:0;background:${wash};color:${ink};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">Confirm ${address} to link your university to PaperTok. It works once, within one hour.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${wash}"><tr><td align="center" style="padding:28px 10px">
<table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px;background:${paper};border:1px solid ${ink};border-radius:3px"><tr><td class="pt-shell" align="center" style="padding:40px 40px 32px;text-align:center">
<img src="${VERIFICATION_ART_URL}" width="128" height="128" alt="" style="display:block;margin:0 auto 16px;border:0">
<h1 class="pt-title" style="margin:0 auto;max-width:28ch;font:600 28px/1.2 ${serif};letter-spacing:-0.01em;color:${ink}">Verify your university email</h1>
<p style="margin:12px auto 0;max-width:38ch;font:400 15px/1.55 ${sans};color:${secondary}">Confirm that <strong style="font-weight:600;color:${ink}">${address}</strong> is yours to link your university to PaperTok.</p>
<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:24px auto 0"><tr><td style="background:${ink};border-radius:3px"><a href="${href}" style="display:inline-block;padding:13px 22px;font:600 14px/1 ${sans};color:${paper};text-decoration:none">Verify and link university</a></td></tr></table>
<p style="margin:16px auto 0;max-width:40ch;font:400 13px/1.55 ${sans};color:${tertiary}">Open it in the browser where you asked for it, signed in to the same account. It works once, within one hour.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:32px;border-top:1px dashed ${rule}"><tr><td align="left" style="padding:18px 0 0;text-align:left;font:400 12px/1.6 ${sans};color:${tertiary}">
If the button does not work, paste this link into the same browser:<br>
<a href="${href}" style="color:${secondary};text-decoration:underline;word-break:break-all">${href}</a>
<p style="margin:10px 0 0">If you did not ask to link a university, ignore this email. Do not share the link.</p>
</td></tr></table>
</td></tr></table>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:18px"><tr>
<td valign="middle" style="padding-right:8px"><div aria-hidden="true" style="width:20px;height:20px;background:${brand};border-radius:3px;text-align:center;font:600 9px/20px ${EMAIL_FONTS.mono};color:${ink}">PT</div></td>
<td valign="middle" style="${monoStyle({ color: tertiary })}">PaperTok</td>
</tr></table>
</td></tr></table>
</body></html>`;
}

/** Verification credentials stay out of the resumable digest ledger. */
export async function sendInstitutionVerificationEmail(
  env: WorkerEnv, email: string, reservationSeed: string, createLink: () => Promise<string>,
) {
  if (!configuredEmailProvider(env)) {
    throw new EmailNotificationError('INSTITUTION_VERIFICATION_UNAVAILABLE', 503);
  }
  const now = Date.now();
  const reservationId = await hashDeliveryReservationId(reservationSeed);
  const reservation = await reserveEmailDelivery(env, reservationId, now);
  if (reservation.duplicate) {
    if (reservation.status === 'committed') return;
    throw new EmailNotificationError('INSTITUTION_VERIFICATION_UNCERTAIN', 503);
  }
  let sending = false;
  try {
    const link = await createLink();
    const content = {
      subject: 'Verify your university email for PaperTok',
      text: `Verify your university email\n\nConfirm that ${email} is yours to link your university to PaperTok. Open this link in the browser where you asked for it, signed in to the same account:\n${link}\n\nIt works once, within one hour.\n\nIf you did not ask to link a university, ignore this email. Do not share the link.`,
      html: renderInstitutionVerificationEmail(email, link),
    };
    sending = true;
    await sendWithResend({ email }, content, null, env, reservationId);
    await commitEmailDelivery(env, reservationId, { kind: 'verification', sentAt: new Date(now).toISOString() }, now);
  } catch (error) {
    if (!sending || (error instanceof EmailNotificationError && error.deliveryRejected)) {
      await releaseEmailDelivery(env, reservationId, now);
      throw error;
    }
    // A timeout may follow acceptance. Keep its budget reserved and the browser
    // request usable; resending automatically could deliver a second credential.
    throw new EmailNotificationError('INSTITUTION_VERIFICATION_UNCERTAIN', 503);
  }
}
