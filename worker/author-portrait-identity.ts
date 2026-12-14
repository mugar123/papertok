import { isValidOrcidId } from '../src/utils/orcid-id.ts';
import { readBoundedJson } from './bounded-body.ts';
import type { WorkerEnv } from './env.ts';
import { handleOpenAlex } from './openalex-api.ts';

export class AuthorPortraitIdentityError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfter?: string;
  constructor(code: string, status: number, retryAfter?: string) { super(code); this.code = code; this.status = status; this.retryAfter = retryAfter; }
}

export function normalizePortraitIdentity(input: { authorId?: unknown; orcid?: unknown }) {
  if ((input.authorId !== undefined && typeof input.authorId !== 'string') || (input.orcid !== undefined && typeof input.orcid !== 'string')) return null;
  const rawAuthor = typeof input.authorId === 'string' ? input.authorId : '';
  const authorId = rawAuthor.replace(/^https:\/\/openalex\.org\//, '').toUpperCase();
  const rawOrcid = typeof input.orcid === 'string' ? input.orcid : '';
  const orcid = rawOrcid.replace(/^https:\/\/orcid\.org\//, '');
  if ((rawAuthor && !/^A[1-9]\d{0,14}$/.test(authorId)) || (rawOrcid && !isValidOrcidId(orcid)) || (!authorId && !orcid)) return null;
  return { authorId, orcid };
}

/** Resolves identifiers only through the existing OpenAlex relay; names and fetch URLs are not inputs. */
export async function resolvePortraitOrcid(request: Request, env: WorkerEnv, input: { authorId: string; orcid: string }, signal: AbortSignal): Promise<string> {
  const normalized = normalizePortraitIdentity(input);
  if (!normalized) throw new AuthorPortraitIdentityError('INVALID_AUTHOR_PORTRAIT_REQUEST', 400);
  if (!normalized.authorId) return normalized.orcid;
  const upstream = await handleOpenAlex(new Request(`https://papertok.internal/openalex/authors/${normalized.authorId}?select=id,orcid`, { headers: request.headers, signal }), env);
  if (upstream.status === 404) return '';
  if (!upstream.ok) throw new AuthorPortraitIdentityError('AUTHOR_PORTRAIT_IDENTITY_UNAVAILABLE', upstream.status === 429 ? 429 : 502, upstream.headers.get('retry-after') || undefined);
  const author = await readBoundedJson<Record<string, unknown>>(upstream, 16_000, {
    tooLarge: () => new AuthorPortraitIdentityError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502),
    invalid: () => new AuthorPortraitIdentityError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502),
  });
  if (author.id !== `https://openalex.org/${normalized.authorId}`) throw new AuthorPortraitIdentityError('AUTHOR_PORTRAIT_INVALID_SOURCE', 502);
  const resolved = typeof author.orcid === 'string' ? author.orcid.replace(/^https:\/\/orcid\.org\//, '') : '';
  const orcid = isValidOrcidId(resolved) ? resolved : '';
  if (normalized.orcid && orcid !== normalized.orcid) throw new AuthorPortraitIdentityError('AUTHOR_PORTRAIT_IDENTITY_MISMATCH', 400);
  return orcid;
}
