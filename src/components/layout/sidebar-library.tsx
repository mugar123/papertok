import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { useRecentPapers } from './recent-papers.ts';
import { libraryChanges, ownListsCache } from '../../utils/profile-session-caches.ts';
import { getListOrderKey, readListOrder, readStoredLists } from '../../utils/user-scoped-storage.ts';
import { inSavedOrder } from '../lists/mac-library-model.ts';
import { useSidebarFold } from './use-sidebar-fold.ts';

export default function SidebarLibrary({ uid, children }: { uid: string; children: React.ReactNode }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const recent = useRecentPapers(uid);
  // Keyed by account. An agent write briefly invalidates the cache.
  // Keep the latest confirmed list (even []) until its replacement arrives.
  const [lists, setLists] = useState(() => ownListsCache.get(uid) ?? readStoredLists(uid) ?? []);
  useEffect(() => {
    const refresh = () => {
      const current = ownListsCache.get(uid);
      if (current) setLists(current);
    };
    libraryChanges.addEventListener(uid, refresh);
    refresh();
    return () => libraryChanges.removeEventListener(uid, refresh);
  }, [uid]);
  const [order, setOrder] = useState(() => readListOrder(uid));
  useEffect(() => {
    const key = getListOrderKey(uid);
    const refresh = () => setOrder(readListOrder(uid));
    libraryChanges.addEventListener(key, refresh);
    return () => libraryChanges.removeEventListener(key, refresh);
  }, [uid]);

  const listsFold = useSidebarFold(uid, 'Lists');
  const recentFold = useSidebarFold(uid, 'Recent');

  return (
    <>
      <div className="ds-list-label">
        <ul className="ds-places">{children}</ul>
        <button type="button" aria-label="Create list" title="New list" onClick={() => {
          void navigate('/lists', { state: { createList: true } });
        }}><Plus size={14} aria-hidden /></button>
        {lists.length > 0 && (
          <button type="button" className="ds-disclosure" aria-label={listsFold.open ? 'Hide lists' : 'Show lists'} {...listsFold.disclosure}>
            <CaretRight size={12} weight="bold" aria-hidden />
          </button>
        )}
      </div>
      {lists.length > 0 && (
        <div {...listsFold.fold}><ul className="ds-places" aria-label="Personal lists">
          {inSavedOrder(lists, order, list => list.id).map(list => {
            const path = '/lists/' + encodeURIComponent(list.id);
            return (
              <li key={list.id}>
                <Link to={path} className="ds-place" title={list.name} aria-current={pathname === path ? 'page' : undefined}>
                  <Folder size={15} aria-hidden /><span dir="auto">{list.name || 'Untitled list'}</span>
                </Link>
              </li>
            );
          })}
        </ul></div>
      )}
      {recent.length > 0 && <>
        <div className="ds-list-label">
          <button type="button" className="ds-disclosure ds-disclosure--label" {...recentFold.disclosure}>
            Recent papers<CaretRight size={12} weight="bold" aria-hidden />
          </button>
        </div>
        <div {...recentFold.fold}><ul className="ds-places" aria-label="Recent papers">
          {recent.map(({ id, path, title }) => (
            <li key={id}>
              <Link to={path} className="ds-place" title={title} aria-current={pathname === path ? 'page' : undefined}
                state={{ storedBy: uid, recentId: id, fromLibrary: pathname === '/lists' || pathname.startsWith('/lists/') }}>
                <FileText size={15} aria-hidden /><span dir="auto">{title}</span>
              </Link>
            </li>
          ))}
        </ul></div>
      </>}
    </>
  );
}
