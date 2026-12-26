import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';

export function QueryMenuItems({ query, search, remove }: { query: string; search: () => void; remove?: () => void }) {
  return (
    <>
      <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={search}>
        <MagnifyingGlass size={15} />{remove ? 'Search again' : 'Search'}
      </ContextMenuItem>
      <ContextMenuCopy value={query}>Copy search</ContextMenuCopy>
      {remove && (
        <ContextMenuItem aria-keyshortcuts="Meta+Backspace" onClick={remove}>
          <X size={15} />Remove from recent
        </ContextMenuItem>
      )}
    </>
  );
}
