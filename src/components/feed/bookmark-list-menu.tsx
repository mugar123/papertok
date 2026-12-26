import type { ReactElement } from 'react';
import type { Paper } from '../../models/paper.ts';

import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { ListBullets } from '@phosphor-icons/react/dist/csr/ListBullets';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { useFeed } from '../../context/feed-context.tsx';
import { useOrganizerPaper } from '../../hooks/use-desktop-paper-notes.ts';
import { paperSaveTarget } from '../../hooks/use-quick-save.ts';
import { readAccountLists } from '../../services/account-warmup.ts';
import { auth } from '../../services/firebase.ts';
import { subscribeListMembership } from '../../services/paper-list-membership.ts';
import { patientRead } from '../../utils/bounded-read.ts';
import { getIcon } from '../../utils/icons.ts';
import { snapshotIsAuthoritative, storedPaperIds } from '../../utils/own-lists.ts';
import { ownListsAreFresh, ownListsCache } from '../../utils/profile-session-caches.ts';
import { readStoredLists } from '../../utils/user-scoped-storage.ts';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../ui/context-menu.tsx';

function ListChoices({ uid, paper, waiting, onChoose }: {
  uid: string; paper: Paper; waiting: boolean; onChoose: (id: string, name: string) => void;
}) {
  // Show the account's lists immediately. A choice and the organizer both
  // join this lookup before writing under a possibly older paper ID.
  const feed = useFeed();
  const { desktopNotes, interactionIdFor } = feed;
  const interactionId = interactionIdFor(paper) ?? paper.id;
  const organizer = useOrganizerPaper(desktopNotes, paper, interactionId);
  const listPaperIds = paperSaveTarget(uid, paper, feed).listPaperIds(organizer.record?.organizer);
  const [initialLists] = useState(() => ownListsCache.get(uid) ?? readStoredLists(uid));
  const [failed, setFailed] = useState(false);
  const subscribe = useCallback((notify: () => void) => {
    const unsubscribe = subscribeListMembership(notify);
    const owner = auth.currentUser;
    if (owner?.uid !== uid || ownListsAreFresh(uid)) return unsubscribe;
    const controller = new AbortController();
    const accept = () => {
      if (!controller.signal.aborted && auth.currentUser === owner) notify();
    };
    patientRead(() => readAccountLists(uid), {
      label: 'bookmark lists', isAnswer: snapshotIsAuthoritative, signal: controller.signal, onLateResult: accept,
    }).then(accept).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [uid]);
  const lists = useSyncExternalStore(subscribe, () => ownListsCache.get(uid)) ?? initialLists;

  if (!lists?.length) return (
    <ContextMenuItem disabled>
      <span role="status">{lists ? 'No lists yet' : failed ? 'Could not load lists' : 'Loading lists…'}</span>
    </ContextMenuItem>
  );
  const failedCheck = Boolean(desktopNotes && (organizer.status === 'denied' || organizer.status === 'failed'
    || (organizer.status === 'ready' && !organizer.record?.organizer)));
  const choices = lists.map(list => {
    const included = storedPaperIds(list, listPaperIds).length > 0;
    const name = list.name || 'Untitled list';
    const Icon = getIcon(list.emoji ?? list.icon ?? '');
    return (
      <ContextMenuItem key={list.id} disabled={included || waiting || failedCheck} onClick={() => onChoose(list.id, name)}>
        <Icon size={16} aria-hidden="true" />
        <span className="min-w-0 break-words">{name}</span>
        <Check size={15} className={included ? 'ml-auto' : 'ml-auto invisible'} aria-hidden="true" />
        {included && <span className="sr-only">Already saved</span>}
      </ContextMenuItem>
    );
  });
  return <>
    {choices}
    {(failedCheck || organizer.status === 'slow') && <>
      <ContextMenuItem disabled><span role="status">
        {organizer.status === 'slow' ? 'Still checking previous saves…' : 'Could not check previous saves.'}
      </span></ContextMenuItem>
      <ContextMenuItem closeOnClick={false} onClick={organizer.retry}>Retry</ContextMenuItem>
    </>}
  </>;
}

/**
 * `waiting`: the account's saves are not known yet, so a quick pick would
 * count a save the paper may already have. "Save and organize…" stays: the
 * sheet waits for what it does not know.
 */
export default function BookmarkListMenu({ trigger, uid, paper, waiting = false, onChoose, onOrganize }: {
  trigger: ReactElement; uid: string; paper: Paper; waiting?: boolean; onChoose: (id: string, name: string) => void; onOrganize: () => void;
}) {
  const anchor = useRef<HTMLElement | null>(null);
  const organize = useRef(false);
  const [open, setOpen] = useState(false);
  return (
    <ContextMenu open={open} onOpenChange={(next, details) => {
      if (next && details.event.type.startsWith('touch')) { details.cancel(); return; }
      setOpen(next);
    }} onOpenChangeComplete={next => {
      if (!next && organize.current) { organize.current = false; onOrganize(); }
    }}>
      <ContextMenuTrigger render={trigger} ref={node => { anchor.current = node; }}
        aria-haspopup="menu" aria-keyshortcuts="Shift+F10"
        onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(true);
        }}
      />
      <ContextMenuContent anchor={anchor} side="bottom" sideOffset={6} align="start"
        aria-label="Save to list"
        finalFocus={() => document.activeElement === document.body || document.activeElement?.closest('[role="menu"]') ? anchor.current : false}>
        <div aria-hidden="true" className="px-2.5 py-1 text-xs text-muted-foreground">Save to list</div>
        {open && <ListChoices uid={uid} paper={paper} waiting={waiting} onChoose={onChoose} />}
        <hr role="separator" />
        <ContextMenuItem aria-keyshortcuts="Shift+Meta+S" onClick={() => { organize.current = true; }}>
          <ListBullets size={16} aria-hidden="true" /> Save and organize…
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
