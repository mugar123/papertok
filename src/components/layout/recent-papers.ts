import type { Paper } from '../../models/paper.ts';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { auth } from '../../services/firebase.ts';
import { openedPapers, recordOpening, subscribeOpenings } from '../../utils/opened-papers.ts';
import { getPublicPaperPath } from '../../utils/public-navigation.ts';

export function useRecentPapers(uid: string) {
  const rows = useSyncExternalStore(subscribeOpenings, () => openedPapers(uid));
  return [...rows].reverse().map(([id, { title }]) => ({ id, title, path: getPublicPaperPath(id)! }));
}

export function recordArticleOpening(uid: string | undefined, paper: Paper) {
  return Boolean(uid && auth.currentUser?.uid === uid && recordOpening(uid, paper));
}

// A mounted card can outlive its account, or remain underneath a cited
// paper. Repainting it or uncovering the reader is not a new opening.
export function usePaperOpening(uid: string | undefined, paper: Paper, active: boolean) {
  const visit = useRef({ uid, id: '' });
  useEffect(() => {
    if (!active || !uid || !paper.id || visit.current.id === paper.id) return;
    // History can restore a card before authentication finishes. Once the
    // visit has an owner, never carry its paper over to a different account.
    if (visit.current.uid && visit.current.uid !== uid) return;
    if (recordArticleOpening(uid, paper)) visit.current = { uid, id: paper.id };
  }, [active, uid, paper]);
}
