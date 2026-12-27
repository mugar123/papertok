import { DEFAULT_PUBLIC_ORIGIN, getPublicEntityPath, getPublicListPath, getPublicPaperPath, PUBLIC_ENTITY_TYPES } from './public-navigation.ts';

type ProfileKind = 'author' | 'institution' | 'topic' | 'concept' | 'project' | 'source';
const profileKind = (kind: string): kind is ProfileKind => PUBLIC_ENTITY_TYPES.includes(kind);

/**
 * What a link in the agent's answer points at. Public lists have their own
 * kind so they never use a private list's prefetch, state or Undo.
 */
export type AgentLink =
  | { kind: 'paper'; key: string; path: string }
  | { kind: 'list'; id: string; path: string }
  | { kind: 'feed'; id: string; path: string }
  | { kind: 'shared-list' | ProfileKind; id: string; path: string }
  | { kind: 'external'; href: string };

const MAX_HREF_LENGTH = 2048;
const MAX_ID_LENGTH = 160;

function decode(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** An id a list or feed document can have: one path segment, nothing Firestore refuses. */
function documentId(segments: string[]) {
  if (segments.length !== 1) return null;
  const id = decode(segments[0]);
  if (!id || id.length > MAX_ID_LENGTH || id.includes('/') || id === '.' || id === '..' || /^__.*__$/.test(id)) return null;
  return id;
}

/**
 * Reads a link's address. Null means the link is not followed at all: not
 * http(s), carrying credentials, or too long to be one.
 *
 * On PaperTok's own origin `/paper/<key>` takes a minted key or a readable
 * identity (`arxiv:1706.03762`, a DOI with its slash); `/lists/<id>` and
 * `/feeds/<id>` take one id. Only the app's profile routes and published
 * list links also open here. Other addresses stay external.
 */
export function readAgentLink(href: unknown): AgentLink | null {
  if (typeof href !== 'string' || !href || href.length > MAX_HREF_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(href.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  if (url.origin !== DEFAULT_PUBLIC_ORIGIN) return { kind: 'external', href: url.href };

  const [section, ...rest] = url.pathname.split('/').filter(Boolean);
  if (section === 'paper' && rest.length > 0) {
    const identity = decode(rest.join('/'));
    const path = identity ? getPublicPaperPath(identity) : null;
    if (path) return { kind: 'paper', key: decodeURIComponent(path.slice('/paper/'.length)), path };
  }
  if (section === 'lists' || section === 'feeds') {
    const id = documentId(rest);
    if (id) {
      const path = `/${section}/${encodeURIComponent(id)}`;
      return section === 'lists' ? { kind: 'list', id, path } : { kind: 'feed', id, path };
    }
  }
  if (section === 'public' && rest[0] === 'list') {
    const id = documentId(rest.slice(1));
    const path = id && /^[a-f0-9]{32}$/.test(id) && getPublicListPath(id);
    if (path) return { kind: 'shared-list', id, path };
  }
  if (section === 'explorer' || (section === 'public' && rest[0] === 'entity')) {
    const [kind, ...identifier] = section === 'explorer' ? rest : rest.slice(1);
    const id = documentId(identifier);
    const publicPath = id && getPublicEntityPath(kind, id);
    if (publicPath && profileKind(kind)) {
      const path = section === 'public' ? publicPath : `/explorer/${kind}/${encodeURIComponent(id)}`;
      const query = new URLSearchParams();
      for (const key of ['name', 'paper', 'arxivId', 'funder']) {
        const value = url.searchParams.get(key);
        if (value) query.set(key, value);
      }
      return { kind, id, path: query.size ? `${path}?${query}` : path };
    }
  }
  return { kind: 'external', href: url.href };
}
