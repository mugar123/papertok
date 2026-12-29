import type { PaperFollowMatch } from '../models/paper.ts';
import { isDesktop } from '../services/desktop.ts';
import { getFollowDisplayName } from './follow-display-name.ts';
import { journalFollowId } from './following.ts';

const FOLLOW_PATH_TYPES = new Set(['author', 'topic', 'institution', 'project']);

function getNavigationId(entity: Partial<PaperFollowMatch>) {
  const canonicalId = String(entity?.canonicalId || '').trim();
  if (
    entity?.type === 'author'
    && (!canonicalId || canonicalId.startsWith('legacy:'))
  ) {
    return String(entity?.displayName || '').trim();
  }
  return canonicalId || String(entity?.displayName || '').trim();
}

export function getFollowedEntityPath(entity: Partial<PaperFollowMatch>) {
  if (entity?.type === 'journal' && isDesktop()) {
    const id = journalFollowId(entity.canonicalId);
    return id ? `/explorer/source/${id}` : '/settings/following';
  }
  if (!FOLLOW_PATH_TYPES.has(entity?.type as string)) return '/settings/following';

  const navigationId = getNavigationId(entity);
  if (!navigationId) return '/settings/following';

  const query = new URLSearchParams();
  const displayName = getFollowDisplayName(entity).trim();
  const funder = String(entity.metadata?.funder || '').trim();
  const arxivId = String(entity.metadata?.arxivId || '').trim();

  if (displayName) query.set('name', displayName);
  if (entity.type === 'project' && funder) query.set('funder', funder);
  if (entity.type === 'author' && arxivId) query.set('arxivId', arxivId);

  const suffix = query.toString();
  return `/explorer/${entity.type}/${encodeURIComponent(navigationId)}${suffix ? `?${suffix}` : ''}`;
}
