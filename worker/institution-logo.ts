import type { WorkerEnv } from './env.ts';
import { reserveCallerMinute } from './caller-quota.ts';
import { allowedOrigins, corsHeaders, json } from './http.ts';
import { fetchWithDeadline } from './provider-runtime.ts';

export const INSTITUTION_LOGO_PATH = '/institution-logo';

const LOGO_CALLER_MINUTE = 60;
const LOGO_CACHE_SECONDS = 30 * 24 * 60 * 60;
// A site with no icon may add one; asked again after a day.
const MISSING_LOGO_CACHE_SECONDS = 24 * 60 * 60;
const LOGO_TIMEOUT_MS = 4_000;
const LOGO_MAX_BYTES = 100_000;
const LOGO_SIZE = 128;
const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The hostname an institution's homepage names, without `www.`; '' for anything else. */
export function logoDomain(value: unknown) {
  const domain = String(value || '').trim().toLowerCase().replace(/^www\./, '');
  return HOSTNAME.test(domain) ? domain : '';
}

/**
 * An institution's site icon, by its homepage's domain. The Worker asks one
 * fixed host (Google's favicon service) for it, so a reader's browser never
 * reaches a third party and the route cannot be pointed at another address.
 * A domain without an icon answers 404, cached for a day.
 */
export async function handleInstitutionLogo(request: Request, env: WorkerEnv) {
  const origin = request.headers.get('origin') || '';
  if (!origin || !allowedOrigins(env).has(origin)) return json({ error: 'Origin not allowed' }, 403);
  const noStore = { ...corsHeaders(origin, env), 'cache-control': 'no-store' };
  const domain = logoDomain(new URL(request.url).searchParams.get('domain'));
  if (!domain) return json({ code: 'INVALID_DOMAIN' }, 400, noStore);

  const cacheKey = new Request(`https://papertok.internal/cache/institution-logo?domain=${domain}&sz=${LOGO_SIZE}`, { method: 'GET' });
  const cached = await caches.default.match(cacheKey);
  if (cached) return withCors(cached, origin, env);

  const caller = await reserveCallerMinute(request, env, 'institution-logo', LOGO_CALLER_MINUTE);
  if (!caller.reading.accepted) {
    return json({ code: caller.reading.code ? 'PROVIDER_QUOTA_NOT_CONFIGURED' : 'PROVIDER_RATE_LIMITED' }, caller.reading.code ? 503 : 429, {
      ...noStore,
      'retry-after': caller.retryAfter,
    });
  }

  const upstream = await fetchWithDeadline(`https://www.google.com/s2/favicons?domain=${domain}&sz=${LOGO_SIZE}`, {}, LOGO_TIMEOUT_MS).catch(() => null);
  if (!upstream) return json({ code: 'LOGO_UNAVAILABLE' }, 502, noStore);
  // Only the service's 404 confirms that this domain has no icon.
  if (upstream.status === 404) {
    const missing = new Response(null, { status: 404, headers: { 'cache-control': `public, max-age=${MISSING_LOGO_CACHE_SECONDS}` } });
    await caches.default.put(cacheKey, missing.clone());
    return withCors(missing, origin, env);
  }
  const type = upstream.headers.get('content-type') || '';
  const bytes = upstream.ok && type.startsWith('image/') ? await upstream.arrayBuffer() : null;
  if (!bytes || bytes.byteLength > LOGO_MAX_BYTES) {
    const retryAfter = upstream.headers.get('retry-after');
    return json({ code: 'LOGO_UNAVAILABLE' }, 502, { ...noStore, ...(retryAfter ? { 'retry-after': retryAfter } : {}) });
  }
  const response = new Response(bytes, {
    status: 200,
    headers: {
      'content-type': type,
      'x-content-type-options': 'nosniff',
      'cache-control': `public, max-age=${LOGO_CACHE_SECONDS}`,
    },
  });
  await caches.default.put(cacheKey, response.clone());
  return withCors(response, origin, env);
}

// The cached copy is shared by every origin, so CORS is added on the way out.
function withCors(response: Response, origin: string, env: WorkerEnv) {
  const served = new Response(response.body, response);
  for (const [name, value] of Object.entries(corsHeaders(origin, env))) served.headers.set(name, value);
  return served;
}
