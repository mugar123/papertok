import type { Paper, PaperAuthor, PaperFollowMatch } from '../models/paper.ts';
import { journalFollowId, type FollowEntity } from './following.ts';
import { getFollowDisplayName } from './follow-display-name.ts';

type FollowType = PaperFollowMatch['type'];

export type CardFollow =
  | { type: FollowType; name: string; source: 'request' }
  | { type: 'author' | 'journal'; name: string; source: 'card' };

// The order a card with several follows names one in.
const TYPES: FollowType[] = ['author', 'topic', 'institution', 'project', 'journal'];

// A merged paper may only carry the source id in the corpus match.
// When the paper names its primary source, that source takes precedence.
export function matchesJournalFollow(id: string | undefined, venueId: Paper['venueId'], matches: Paper['_followedEntityMatches']) {
  const journal = journalFollowId(id);
  if (!journal) return false;
  if (venueId) return journalFollowId(venueId) === journal;
  return matches?.some(match => typeof match === 'object' && match?.type === 'journal'
    && journalFollowId(match.canonicalId) === journal) ?? false;
}

/**
 * The follow a card names: the first type that matched, in a fixed order.
 * `followedAuthor` is an author of the paper the reader follows,
 * the card's own check, which also holds outside the Following tab. Legacy
 * string matches carry no type and are skipped. A match counts only while
 * `isFollowing` still holds it, so a card kept in a feed or its cache stops
 * saying so after an unfollow. The reader's stored name takes precedence.
 * When the corpus only echoed the id, the card can still name the type.
 */
export function followedOnCard(
  matches: Paper['_followedEntityMatches'],
  followedAuthor: PaperAuthor | string | null,
  isFollowing: (match: PaperFollowMatch) => boolean,
  storedFollow?: (match: Pick<PaperFollowMatch, 'type' | 'canonicalId'>) => FollowEntity | undefined,
  venueId?: Paper['venueId'],
): CardFollow | null {
  const followed = (matches || []).filter((match): match is PaperFollowMatch => (
    Boolean(match) && typeof match === 'object' && TYPES.includes(match.type)
    && (match.type !== 'journal' || matchesJournalFollow(match.canonicalId, venueId, matches))
    && isFollowing(match)
  ));
  for (const type of TYPES) {
    const match = followed.find(candidate => candidate.type === type);
    if (match) {
      const stored = storedFollow?.(match);
      let name = stored ? getFollowDisplayName(stored).trim() : '';
      if ((!name || name === match.canonicalId) && match.displayName.trim() !== match.canonicalId) {
        name = getFollowDisplayName(match).trim();
      }
      return { type, name: name === match.canonicalId ? '' : name, source: 'request' };
    }
    if (type === 'author' && followedAuthor) {
      const name = typeof followedAuthor === 'string' ? followedAuthor : followedAuthor.name;
      return { type, name, source: 'card' };
    }
  }
  const journal = journalFollowId(venueId);
  if (journal) {
    const stored = storedFollow?.({ type: 'journal', canonicalId: journal });
    if (stored && isFollowing(stored)) {
      const name = getFollowDisplayName(stored).trim();
      return { type: 'journal', name: name === journal ? '' : name, source: 'card' };
    }
  }
  return null;
}
