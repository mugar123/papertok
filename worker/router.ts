import { readBoundedBytes } from './bounded-body.ts';
import { MAX_REQUEST_BYTES as MAX_REWRITE_REQUEST_BYTES } from './ai-rewrite.ts';
import { INSTITUTION_VERIFICATION_PATH, handleInstitutionVerificationRequest } from './institution-verification.ts';
import { captureWorkerException, captureWorkerTranslationFailure } from './error-tracking.ts';
import type { UpstreamError } from './provider-runtime.ts';
import type { VerifiedIdentity } from './firebase-auth.ts';

type ProviderError = UpstreamError & { resetAt?: string };
type SourceHandler = (request: Request, env: WorkerEnv, identity?: VerifiedIdentity | null) => Promise<Response>;
import type { WorkerEnv } from './env.ts';

import {
  AIExplanationError,
  peekAIQuota,
  verifyFirebaseAccount,
} from './ai-explanation.ts';
import { handlePassageAnnotation } from './ai-annotation.ts';
import { fullPaperTranslationAvailable, handleFullPaperTranslation } from './ai-full-paper-translation.ts';
import { READ_ALOUD_PATH, VOICE_PAPERS_PATH, handleReadAloud, handleVoicePapers } from './read-aloud-tts.ts';
import {
  EmailNotificationError,
  handleEmailNotificationRequest,
  handleEmailReactivationRequest,
  handleEmailUnsubscribe,
} from './email-notifications.ts';
import { verifyFirebaseIdentity, WorkerAuthError } from './firebase-auth.ts';
import { handlePublicListRequest, PUBLIC_LIST_PATHS, PublicListApiError } from './public-list-api.ts';
import { ACCOUNT_DELETE_PATH, AccountDeletionError, handleAccountDeletionRequest } from './account-deletion.ts';
import { AUTHOR_METRIC_SAVE_PATH } from '../src/utils/author-metrics.ts';
import { handleAuthorSave } from './author-metrics.ts';
import { FirestoreAdminError } from './firestore-admin.ts';
import { INSTITUTION_PATHS, InstitutionLinkError, handleInstitutionLinkRequest } from './institution-link.ts';
import { INSTITUTION_ACCESS_PATH, InstitutionAccessError, handleInstitutionAccess } from './institution-access.ts';
import { INSTITUTION_SERVICES_PATH, handleInstitutionServices } from './institution-services.ts';
import { ZOTERO_PATHS, ZoteroError, handleZoteroRequest } from './zotero.ts';
import { ORCID_PATHS, OrcidError, handleOrcidRequest } from './orcid.ts';
import { allowedOrigins, corsHeaders, json, RESPONSE_SECURITY_HEADERS } from './http.ts';
import { handleOpenAlex } from './openalex-api.ts';
import { handleCitationGraph } from './citation-graph.ts';
import { handleOpenAccess } from './open-access.ts';
import { handleArxiv } from './arxiv-api.ts';
import { PaperStoreError } from './paper-store.ts';
import { handleCorpusFeed } from './paper-feed.ts';
import { FeedTimings } from './feed-timings.ts';
import { handlePdfProxy } from './pdf-proxy.ts';
import { INSTITUTION_LOGO_PATH, handleInstitutionLogo } from './institution-logo.ts';
import { handleRelated, handleSemanticScholar } from './semantic-scholar.ts';
import { handleScopus } from './scopus-api.ts';
import { handlePhysicsLiterature } from './physics-api.ts';
import { handleShareRoute } from './share-route.ts';
import { MCP_PATH, handleMcpRequest } from './mcp-server.ts';
import { AGENT_TOKEN_PATH, AgentTokenError, handleAgentTokenRequest } from './agent-token.ts';
import { getConfigurationHealth, handleAIHealth, handleEmailHealth, handleOpenAlexBudget, handleOpenAlexHealth, handleScopusHealth } from './health-api.ts';
import {
  handleBioRxiv,
  handleCore,
  handleEuropePmc,
  handleHuggingFacePapers,
  handleHuggingFaceResources,
  handleICite,
  handleNasa,
  handleOpenReview,
  handleOsti,
  handlePaperFigures,
  handleFullText,
  handlePubmed,
} from './source-api.ts';

const PROTECTED_PROVIDER_PATHS = new Set([
  '/related',
  '/citation-graph',
  '/sources/core',
  '/sources/physics',
  '/sources/scopus',
]);

// What the router tells a client to wait when the upstream refused without
// saying for how long. Semantic Scholar's 429 carries no `retry-after` (measured
// 2026-09-03) and its window is one second: the introductory key admits one
// request per second and refuses the rest of that second at once, so a minute
// is fifty-nine seconds of a reader waiting for a slot that opened long ago. A
// minute stays the answer everywhere else, where the window really is a minute.
const UPSTREAM_RETRY_AFTER_FALLBACK_SECONDS = Object.freeze<Record<string, string>>({
  '/sources/s2': '2',
  '/related': '2',
});
const DEFAULT_UPSTREAM_RETRY_AFTER_SECONDS = '60';

function upstreamRetryAfter(pathname: string, error: ProviderError) {
  return error?.retryAfter
    || UPSTREAM_RETRY_AFTER_FALLBACK_SECONDS[pathname]
    || DEFAULT_UPSTREAM_RETRY_AFTER_SECONDS;
}

// One mapping for every route that spends a provider. `/sources/*` had it and
// `/related` did not, so the same Semantic Scholar 429 reached the browser from
// one route as `429 UPSTREAM_RATE_LIMITED retry-after` and from the other as
// `502 Related papers unavailable` -- the one shape a client retries at once,
// which is the one thing that makes a rate limit worse.
function upstreamFailureResponse(pathname: string, error: ProviderError, origin: string, env: WorkerEnv, label: string) {
  const isScopus = pathname === '/sources/scopus';
  const rateLimited = error?.status === 429;
  // `AbortSignal.timeout` rejects with a `TimeoutError`, and a stall has no
  // status to relay -- so it gets a name instead of the generic 502 body.
  const timedOut = error?.name === 'TimeoutError';
  const status = rateLimited ? 429 : 502;
  return json({
    error: label,
    ...(rateLimited ? { code: 'UPSTREAM_RATE_LIMITED' } : {}),
    ...(timedOut ? { code: 'UPSTREAM_TIMEOUT' } : {}),
    // For every route, not only Scopus: a 400 we caused and an outage they had
    // both used to leave here as the same 502, and the number that told them
    // apart stayed in `wrangler tail` -- which is how the OpenReview `tcdate`
    // bug went unseen for weeks.
    ...(error?.status ? { upstreamStatus: error.status } : {}),
    ...(isScopus && error?.resetAt ? { resetAt: error.resetAt } : {}),
  }, status, {
    ...corsHeaders(origin, env),
    ...(rateLimited ? { 'retry-after': upstreamRetryAfter(pathname, error) } : {}),
  });
}

// A credential that could not be checked is a refusal, not an outage to route
// around: the protected provider routes answer it the same way.
function authFailureCode(error: unknown) {
  return error instanceof WorkerAuthError ? error.code : 'PROVIDER_AUTH_UNAVAILABLE';
}

function providerAuthFailure(error: unknown, origin: string, env: WorkerEnv) {
  const status = error instanceof WorkerAuthError ? error.status : 503;
  return json({ code: authFailureCode(error) }, status, {
    ...corsHeaders(origin, env),
    'cache-control': 'no-store',
    ...(status === 429 ? { 'retry-after': '60' } : {}),
  });
}

// The answer to `POST /store/papers`, with the error code it carries, if any.
async function answerCorpusFeed(
  request: Request, env: WorkerEnv, origin: string, context: Pick<ExecutionContext, 'waitUntil'> | undefined, timings: FeedTimings,
): Promise<{ response: Response; code?: string }> {
  let identity: VerifiedIdentity;
  const started = Date.now();
  try {
    identity = await verifyFirebaseIdentity(request, env);
  } catch (error) {
    captureWorkerException(error);
    return { response: providerAuthFailure(error, origin, env), code: authFailureCode(error) };
  } finally {
    timings.since('auth', started);
  }
  const headers = { ...corsHeaders(origin, env), 'cache-control': 'private, no-store' };
  try {
    const answer = await handleCorpusFeed(request, env, identity, context ? work => context.waitUntil(work) : undefined, timings);
    return { response: json(answer, 200, headers) };
  } catch (error) {
    if (error instanceof PaperStoreError) {
      return { response: json({ code: error.code }, error.status, error.status === 429 ? { ...headers, 'retry-after': '60' } : headers), code: error.code };
    }
    captureWorkerException(error);
    console.error('Paper store failed', error);
    return { response: json({ code: 'PAPER_STORE_FAILED' }, 502, headers), code: 'PAPER_STORE_FAILED' };
  }
}

async function authenticateProtectedProviderRequest(request: Request, env: WorkerEnv, pathname: string) {
  if (!PROTECTED_PROVIDER_PATHS.has(pathname)) return null;
  return verifyFirebaseIdentity(request, env);
}

// What a log line may say about a request: the route's fixed part. The query
// string is never read, `/share/*` keeps no key and `/openalex/*` no id, and a
// segment that is not a lowercase route word ends the route, so a DOI, a
// token or an address never reaches Workers Logs.
export function routeForLog(pathname: string) {
  // The one fixed route three segments deep. Cut to two, its failures would
  // read as those of `/health/openalex`, the probe that costs an OpenAlex call.
  if (pathname === '/health/openalex/budget') return pathname;
  const segments = pathname.split('/').slice(1, 3);
  if (segments[0] === 'share') return '/share';
  const fixed: string[] = [];
  for (const segment of segments) {
    if (!/^[a-z][a-z0-9-]*$/.test(segment)) break;
    fixed.push(segment);
  }
  return `/${fixed.join('/')}`;
}

const DOMAIN_SOURCE_HANDLERS: Record<string, SourceHandler> = {
  '/sources/biorxiv': handleBioRxiv,
  '/sources/europepmc': handleEuropePmc,
  '/sources/pubmed': handlePubmed,
  '/sources/s2': handleSemanticScholar,
  '/sources/core': handleCore,
  '/sources/osti': handleOsti,
  '/sources/nasa': handleNasa,
  '/sources/physics': handlePhysicsLiterature,
  '/sources/scopus': handleScopus,
  '/sources/openreview': handleOpenReview,
  '/sources/huggingface': handleHuggingFacePapers,
  '/enrich/icite': handleICite,
  '/resources/huggingface': handleHuggingFaceResources,
  '/resources/figures': handlePaperFigures,
  '/resources/full-text': handleFullText,
};

export async function handleRequest(request: Request, env: WorkerEnv, context?: Pick<ExecutionContext, 'waitUntil'>): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get('origin') || '';
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders(origin, env),
        'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-max-age': '86400',
      },
    });
  }
  if (url.pathname === AUTHOR_METRIC_SAVE_PATH) {
    const headers = { ...corsHeaders(origin, env), 'cache-control': 'no-store' };
    if (!allowedOrigins(env).has(origin)) return new Response(null, { status: 403, headers });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } });
    try {
      return new Response(null, { status: await handleAuthorSave(request, env), headers });
    } catch (error) {
      const status = error instanceof WorkerAuthError ? error.status
        : error instanceof FirestoreAdminError && error.status === 400 ? 400 : 503;
      return new Response(null, { status, headers });
    }
  }
  // Cloudflare sirve su propio robots.txt gestionado para cualquier host de
  // una zona, y por defecto dice `Allow: /`. Para una API eso esta al reves:
  // nada enlaza a estas rutas, pero un rastreador que las encuentre gasta los
  // presupuestos de OpenAlex, PubMed y Semantic Scholar, que son globales y no
  // por llamante -- la misma bolsa de la que lee el feed de invitados. Se
  // contesta antes que nada porque un rastreador no manda `origin`.
  //
  // Cloudflare's managed robots.txt may answer before this handler on the
  // custom domain. Check AI Crawl Control before changing this response.
  //
  // Share cards are the exception: a preview bot that honours robots.txt,
  // Twitterbot among them, fetches a card from here and draws no picture if
  // it is disallowed. A card costs a lookup only as its page does.
  if (url.pathname === '/robots.txt') {
    return new Response('User-agent: *\nAllow: /share/image/\nDisallow: /\n', {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=86400',
      },
    });
  }
  // The pages a crawler reads for a shared link (worker/share-pages.ts).
  // Ahead of every Origin gate: the caller is Vercel relaying a preview bot
  // or a search engine, which sends none, and nothing here reads a session.
  if (url.pathname.startsWith('/share/')) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
      });
    }
    return handleShareRoute(request, env);
  }
  // The public MCP server (worker/mcp-server.ts). Its clients are remote
  // agents that send no Origin, and it answers POST, so it comes before the
  // GET-only provider routes whose handlers its tools call in-process.
  if (url.pathname === MCP_PATH) {
    try {
      return await handleMcpRequest(request, env);
    } catch (error) {
      captureWorkerException(error);
      console.error('MCP request failed', error);
      return json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }, 500, { 'cache-control': 'no-store' });
    }
  }
  // Mints the token an agent presents to `/mcp` for a signed-in reader
  // (worker/agent-token.ts). The app asks for it, so the Origin must be ours.
  if (url.pathname === AGENT_TOKEN_PATH) {
    if (!origin || !allowedOrigins(env).has(origin)) {
      return json({ code: 'ORIGIN_NOT_ALLOWED' }, 403, { 'cache-control': 'no-store' });
    }
    const headers = { ...corsHeaders(origin, env), 'cache-control': 'no-store' };
    if (request.method !== 'POST') return json({ code: 'METHOD_NOT_ALLOWED' }, 405, { ...headers, allow: 'POST' });
    try {
      return json(await handleAgentTokenRequest(request, env), 200, headers);
    } catch (error) {
      captureWorkerException(error);
      const known = error instanceof AgentTokenError || error instanceof WorkerAuthError;
      if (!known) console.error('Agent token request failed', error);
      return json({ code: known ? error.code : 'AGENT_TOKEN_FAILED' }, known ? error.status : 502, {
        ...headers,
        ...(error instanceof AgentTokenError && error.retryAfter ? { 'retry-after': error.retryAfter } : {}),
      });
    }
  }
  if (url.pathname === '/notifications/unsubscribe' && ['GET', 'POST'].includes(request.method)) {
    return handleEmailUnsubscribe(request, env);
  }
  if (url.pathname.startsWith('/notifications/')) {
    if (origin && !allowedOrigins(env).has(origin)) return json({ code: 'EMAIL_ORIGIN_NOT_ALLOWED' }, 403);
    try {
      const handler = url.pathname === '/notifications/reactivation' || url.pathname === '/notifications/visit'
        ? handleEmailReactivationRequest
        : handleEmailNotificationRequest;
      const payload = await handler(request, env, url.pathname);
      return json(payload, 200, {
        ...corsHeaders(origin, env),
        'cache-control': 'private, no-store',
      });
    } catch (error) {
      captureWorkerException(error);
      const knownError = error instanceof EmailNotificationError;
      return json({ code: knownError ? error.code : 'EMAIL_UNAVAILABLE' }, knownError ? error.status : 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
      });
    }
  }
  if (url.pathname === ACCOUNT_DELETE_PATH) {
    if (!origin || !allowedOrigins(env).has(origin)) {
      return json({ code: 'ORIGIN_NOT_ALLOWED' }, 403, { 'cache-control': 'no-store' });
    }
    try {
      const payload = await handleAccountDeletionRequest(request, env);
      return json(payload, payload.complete ? 200 : 202, {
        ...corsHeaders(origin, env),
        'cache-control': 'private, no-store',
      });
    } catch (error) {
      captureWorkerException(error);
      const known = error instanceof AccountDeletionError || error instanceof WorkerAuthError;
      return json({ code: known ? error.code : 'ACCOUNT_DELETION_FAILED' }, known ? error.status : 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
      });
    }
  }
  if (INSTITUTION_PATHS.has(url.pathname) || url.pathname === INSTITUTION_VERIFICATION_PATH) {
    if (!origin || !allowedOrigins(env).has(origin)) {
      return json({ code: 'ORIGIN_NOT_ALLOWED' }, 403, { 'cache-control': 'no-store' });
    }
    try {
      const payload = url.pathname === INSTITUTION_VERIFICATION_PATH
        ? await handleInstitutionVerificationRequest(request, env)
        : await handleInstitutionLinkRequest(request, env);
      return json(payload, 200, { ...corsHeaders(origin, env), 'cache-control': 'private, no-store' });
    } catch (error) {
      captureWorkerException(error);
      const known = error instanceof InstitutionLinkError || error instanceof WorkerAuthError;
      if (!known) console.error('Institution link failed', error);
      return json({ code: known ? error.code : 'INSTITUTION_LINK_FAILED' }, known ? error.status : 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
      });
    }
  }
  if (ZOTERO_PATHS.has(url.pathname)) {
    // The OAuth callback is derived from this Origin, so it must be one of ours.
    if (!origin || !allowedOrigins(env).has(origin)) {
      return json({ code: 'ORIGIN_NOT_ALLOWED' }, 403, { 'cache-control': 'no-store' });
    }
    try {
      return json(await handleZoteroRequest(request, env, origin), 200, { ...corsHeaders(origin, env), 'cache-control': 'private, no-store' });
    } catch (error) {
      captureWorkerException(error);
      const known = error instanceof ZoteroError || error instanceof WorkerAuthError;
      if (!known) console.error('Zotero request failed', error);
      return json({ code: known ? error.code : 'ZOTERO_FAILED' }, known ? error.status : 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
        ...(error instanceof ZoteroError && error.retryAfter ? { 'retry-after': error.retryAfter } : {}),
      });
    }
  }
  if (ORCID_PATHS.has(url.pathname)) {
    // The OAuth redirect address is derived from this Origin, so it must be one of ours.
    if (!origin || !allowedOrigins(env).has(origin)) {
      return json({ code: 'ORIGIN_NOT_ALLOWED' }, 403, { 'cache-control': 'no-store' });
    }
    try {
      return json(await handleOrcidRequest(request, env, origin), 200, { ...corsHeaders(origin, env), 'cache-control': 'private, no-store' });
    } catch (error) {
      captureWorkerException(error);
      const known = error instanceof OrcidError || error instanceof WorkerAuthError;
      if (!known) console.error('ORCID request failed', error);
      return json({ code: known ? error.code : 'ORCID_FAILED' }, known ? error.status : 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
        ...(error instanceof OrcidError && error.retryAfter ? { 'retry-after': error.retryAfter } : {}),
      });
    }
  }
  if (url.pathname === INSTITUTION_ACCESS_PATH) {
    if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED' }, 405, corsHeaders(origin, env));
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    try {
      // Before the cache: the answer is the institution's and shared, but
      // only a signed-in reader may draw on the resolvers behind it, and a
      // miss is charged to that reader.
      const identity = await verifyFirebaseIdentity(request, env);
      return await handleInstitutionAccess(request, env, identity);
    } catch (error) {
      captureWorkerException(error);
      const known = error instanceof InstitutionAccessError || error instanceof WorkerAuthError;
      if (!known) console.error('Institution access failed', error);
      return json({ code: known ? error.code : 'ACCESS_LOOKUP_UNAVAILABLE' }, known ? error.status : 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
      });
    }
  }
  if (url.pathname === INSTITUTION_SERVICES_PATH) {
    if (request.method !== 'GET') return json({ code: 'METHOD_NOT_ALLOWED' }, 405, corsHeaders(origin, env));
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    try {
      const identity = await verifyFirebaseIdentity(request, env);
      return await handleInstitutionServices(request, env, identity);
    } catch (error) {
      captureWorkerException(error);
      const known = error instanceof InstitutionAccessError || error instanceof WorkerAuthError;
      if (!known) console.error('Institution services failed', error);
      return json({ code: known ? error.code : 'ACCESS_LOOKUP_UNAVAILABLE' }, known ? error.status : 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
      });
    }
  }
  if (PUBLIC_LIST_PATHS.has(url.pathname)) {
    // Writes to a world-readable collection: an unknown Origin is refused
    // outright rather than merely left without CORS headers.
    if (!origin || !allowedOrigins(env).has(origin)) {
      return json({ code: 'ORIGIN_NOT_ALLOWED' }, 403, { 'cache-control': 'no-store' });
    }
    try {
      const payload = await handlePublicListRequest(request, env, url.pathname);
      return json(payload, 200, {
        ...corsHeaders(origin, env),
        'cache-control': 'private, no-store',
      });
    } catch (error) {
      captureWorkerException(error);
      const known = error instanceof PublicListApiError || error instanceof WorkerAuthError;
      return json({ code: known ? error.code : 'PUBLISH_FAILED' }, known ? error.status : 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
      });
    }
  }
  if (url.pathname === '/ai/translate-paper') {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders(origin, env));
    if (!fullPaperTranslationAvailable(env)) {
      return json({ code: 'AI_NOT_CONFIGURED' }, 404, { ...corsHeaders(origin, env), 'cache-control': 'no-store' });
    }
    if (!allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    try {
      const body = await handleFullPaperTranslation(request, env);
      return new Response(body, { headers: {
        ...corsHeaders(origin, env),
        ...RESPONSE_SECURITY_HEADERS,
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'private, no-store',
      } });
    } catch (error) {
      const knownError = error instanceof AIExplanationError;
      const code = knownError ? error.code : 'AI_UNAVAILABLE';
      const status = knownError ? error.status : 502;
      captureWorkerTranslationFailure(code, status);
      return json(
        { code, ...(knownError && error.quota ? { quota: error.quota } : {}) },
        status,
        { ...corsHeaders(origin, env), 'cache-control': 'no-store' },
      );
    }
  }
  // One passage, explained in place. Same daily allowance as /ai/rewrite —
  // it is the same model doing the same kind of work, just less of it — so it
  // is deliberately NOT free: a route that spends nothing is a route with no
  // ceiling.
  if (url.pathname === '/ai/annotate') {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders(origin, env));
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    try {
      const payload = await handlePassageAnnotation(request, env);
      return json(payload, 200, {
        ...corsHeaders(origin, env),
        'cache-control': 'private, no-store',
      });
    } catch (error) {
      captureWorkerException(error);
      const knownError = error instanceof AIExplanationError;
      return json(
        {
          code: knownError ? error.code : 'AI_UNAVAILABLE',
          ...(knownError && error.quota ? { quota: error.quota } : {}),
        },
        knownError ? error.status : 502,
        { ...corsHeaders(origin, env), 'cache-control': 'no-store' },
      );
    }
  }
  if (url.pathname === READ_ALOUD_PATH || url.pathname === VOICE_PAPERS_PATH) {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders(origin, env));
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    try {
      if (url.pathname === VOICE_PAPERS_PATH) {
        return json(await handleVoicePapers(request, env), 200, { ...corsHeaders(origin, env), 'cache-control': 'private, no-store' });
      }
      const { body, type, key } = await handleReadAloud(request, env, context ? work => context.waitUntil(work) : undefined);
      // The audio's name, which the viewer hands back to mark a paper whose every paragraph has audio.
      return new Response(body, {
        headers: {
          ...corsHeaders(origin, env),
          ...(key ? { 'x-tts-audio': key, 'access-control-expose-headers': 'retry-after, x-tts-audio' } : {}),
          'content-type': type,
          'cache-control': 'private, no-store',
        },
      });
    } catch (error) {
      captureWorkerException(error);
      const knownError = error instanceof AIExplanationError;
      return json(
        {
          code: knownError ? error.code : 'AI_UNAVAILABLE',
          ...(knownError && error.quota ? { quota: error.quota } : {}),
        },
        knownError ? error.status : 502,
        { ...corsHeaders(origin, env), 'cache-control': 'no-store' },
      );
    }
  }
  if (url.pathname === '/ai/rewrite') {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders(origin, env));
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    try {
      const sessions = env.PAPER_REWRITE_SESSION;
      if (!sessions) throw new AIExplanationError('AI_NOT_CONFIGURED', 503);
      // One object per request isolates generation CPU; its answer is relayed
      // as it streams, so the Free Worker does not execute per model fragment.
      // The request's own body, a few kilobytes, is read here first: the object
      // can refuse before reading it, and a body still streaming into an object
      // that has answered throws in the runtime.
      const body = await readBoundedBytes(request, MAX_REWRITE_REQUEST_BYTES);
      if (!body) throw new AIExplanationError('AI_REQUEST_TOO_LARGE', 413);
      return await sessions.get(sessions.newUniqueId()).fetch(new Request(request, { body }));
    } catch (error) {
      captureWorkerException(error);
      const knownError = error instanceof AIExplanationError;
      return json(
        {
          code: knownError ? error.code : 'AI_UNAVAILABLE',
          ...(knownError && error.quota ? { quota: error.quota } : {}),
        },
        knownError ? error.status : 502,
        { ...corsHeaders(origin, env), 'cache-control': 'no-store' },
      );
    }
  }
  // The personal corpus feed checks identity and is never cached.
  if (url.pathname === '/store/papers') {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, corsHeaders(origin, env));
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    // A request slower than the feed's budget leaves one line of its steps
    // (feed-timings.ts). The runtime cancels a request whose client went away
    // (the app gives up at 3.5 s, or 10 s on a first screen; a tab closes), so such a request writes its
    // line when its signal aborts, with the steps it finished
    // (`enable_request_signal` in wrangler.toml). Its answer is not handed to
    // waitUntil: an abandoned page reads no more D1, starts no provider
    // lookup and writes no ranking cache that a retry's page would then lose.
    const started = Date.now();
    const route = routeForLog(url.pathname);
    const timings = new FeedTimings();
    const abandoned = () => timings.logIfSlow(route, Date.now() - started, { aborted: true });
    request.signal.addEventListener('abort', abandoned, { once: true });
    const { response, code } = await answerCorpusFeed(request, env, origin, context, timings);
    request.signal.removeEventListener('abort', abandoned);
    timings.logIfSlow(route, Date.now() - started, { status: response.status, code });
    if (env.CF_VERSION_METADATA?.id) {
      response.headers.set('x-papertok-worker-version', env.CF_VERSION_METADATA.id);
      if (response.headers.has('access-control-allow-origin')) {
        response.headers.set('access-control-expose-headers', 'retry-after, x-papertok-worker-version');
      }
    }
    return response;
  }
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, corsHeaders(origin, env));
  if (url.pathname === '/health') {
    return json(getConfigurationHealth(env), 200, corsHeaders(origin, env));
  }
  if (url.pathname === '/health/email') {
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    return handleEmailHealth(request, env);
  }
  if (url.pathname.startsWith('/openalex/')) {
    try {
      return await handleOpenAlex(request, env);
    } catch (error) {
      captureWorkerException(error);
      // This was the one route that returned its handler bare. A connection
      // reset or a transient DNS failure rose uncaught, and an uncaught throw
      // carries no `access-control-allow-origin`: the browser sees an opaque
      // CORS error and the 429 relay this route works to preserve is lost.
      console.error('OpenAlex relay failed', error);
      // A stall already waited out the whole deadline, and OpenAlex received the
      // call and billed it. 504 tells the client not to send it again: retrying
      // every 5xx turned one stall into three billed calls and some 25 s.
      if ((error as Error)?.name === 'TimeoutError') {
        return json({ code: 'UPSTREAM_TIMEOUT' }, 504, {
          ...corsHeaders(origin, env),
          'cache-control': 'no-store',
        });
      }
      return json({ code: 'OPENALEX_UNREACHABLE' }, 502, {
        ...corsHeaders(origin, env),
        'cache-control': 'no-store',
      });
    }
  }
  if (url.pathname === '/health/openalex') {
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    return handleOpenAlexHealth(request, env);
  }
  if (url.pathname === '/health/openalex/budget') {
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    return handleOpenAlexBudget(request, env);
  }
  if (url.pathname === '/health/scopus') {
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    return handleScopusHealth(request, env);
  }
  // Read-only, and deliberately its own route rather than a field on
  // `/health/ai`: this one is per user and needs a session, and health is
  // public. The reader asks for it when it opens so it can show the remaining
  // daily uses without spending one to find out.
  if (url.pathname === '/ai/quota') {
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    try {
      const account = await verifyFirebaseAccount(request, env);
      return json(await peekAIQuota(env, account.uid, { unlimited: account.unlimitedAI }), 200, {
        ...corsHeaders(origin, env),
        'cache-control': 'private, no-store',
      });
    } catch (error) {
      captureWorkerException(error);
      const knownError = error instanceof AIExplanationError;
      return json(
        { code: knownError ? error.code : 'AI_UNAVAILABLE' },
        knownError ? error.status : 502,
        { ...corsHeaders(origin, env), 'cache-control': 'no-store' },
      );
    }
  }
  if (url.pathname === '/health/ai') {
    if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
    return handleAIHealth(request, env);
  }
  let protectedIdentity;
  try {
    protectedIdentity = await authenticateProtectedProviderRequest(request, env, url.pathname);
  } catch (error) {
    captureWorkerException(error);
    return providerAuthFailure(error, origin, env);
  }
  if (url.pathname === '/related') {
    try {
      return await handleRelated(request, env, protectedIdentity);
    } catch (error) {
      captureWorkerException(error);
      console.error('Related papers failed', error);
      return upstreamFailureResponse('/related', error as ProviderError, origin, env, 'Related papers unavailable');
    }
  }
  if (url.pathname === '/citation-graph') {
    try {
      return await handleCitationGraph(request, env, protectedIdentity);
    } catch (error) {
      captureWorkerException(error);
      console.error('Citation graph failed', error);
      return json({ error: 'Citation graph unavailable' }, 502, corsHeaders(origin, env));
    }
  }
  if (url.pathname === '/oa') {
    try {
      return await handleOpenAccess(request, env);
    } catch (error) {
      captureWorkerException(error);
      return upstreamFailureResponse('/oa', error as ProviderError, origin, env, 'Open-access lookup unavailable');
    }
  }
  if (url.pathname === INSTITUTION_LOGO_PATH) {
    try {
      return await handleInstitutionLogo(request, env);
    } catch (error) {
      captureWorkerException(error);
      return json({ code: 'LOGO_UNAVAILABLE' }, 502, { ...corsHeaders(origin, env), 'cache-control': 'no-store' });
    }
  }
  if (url.pathname === '/pdf') {
    try {
      return await handlePdfProxy(request, env);
    } catch (error) {
      captureWorkerException(error);
      console.error('PDF relay failed', error);
      return json({ code: 'PDF_UNAVAILABLE' }, 502, { ...corsHeaders(origin, env), 'cache-control': 'no-store' });
    }
  }
  if (url.pathname === '/arxiv') {
    try {
      return await handleArxiv(request, env);
    } catch (error) {
      captureWorkerException(error);
      console.error('arXiv route failed', error);
      return upstreamFailureResponse('/arxiv', error as ProviderError, origin, env, 'arXiv unavailable');
    }
  }
  if (DOMAIN_SOURCE_HANDLERS[url.pathname]) {
    try {
      return await DOMAIN_SOURCE_HANDLERS[url.pathname](request, env, protectedIdentity);
    } catch (error) {
      captureWorkerException(error);
      console.error(`Specialist source failed: ${url.pathname}`, error);
      const label = url.pathname === '/sources/scopus' ? 'Scopus unavailable' : 'Specialist source unavailable';
      return upstreamFailureResponse(url.pathname, error as ProviderError, origin, env, label);
    }
  }
  return json({ error: 'Not found' }, 404, corsHeaders(origin, env));
}
