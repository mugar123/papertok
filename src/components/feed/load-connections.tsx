import type { RefObject } from 'react';
import { useCallback } from 'react';
import { ArrowClockwise } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { Button } from '../ui/button.tsx';
import { Working } from '../ui/working.tsx';
import './citation-index.css';

/**
 * Asks for the next page of connections, or again for the one that failed. It is one
 * button through the request, so it keeps the keyboard focus, and both labels share
 * one place, so it keeps its size. When it leaves with the focus, `focusAfter` takes it.
 */
export function LoadConnections({ busy, retry = false, focusAfter, onLoad }: {
  busy: boolean; retry?: boolean; focusAfter: RefObject<HTMLElement | null>; onLoad: () => void;
}) {
  const passFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (button === document.activeElement) focusAfter.current?.focus({ preventScroll: true });
    };
  }, [focusAfter]);
  const Icon = retry ? ArrowClockwise : Plus;
  return (
    <Button className="graph-more" ref={passFocus} size="sm" variant="outline"
      disabled={busy} focusableWhenDisabled aria-busy={busy || undefined} onClick={onLoad}>
      <span className="graph-more-label" data-shown={!busy || undefined} aria-hidden={busy || undefined}>
        <Icon size={14} aria-hidden="true" />{retry ? 'Retry' : 'Load more connections'}
      </span>
      <span className="graph-more-label" data-shown={busy || undefined} aria-hidden={!busy || undefined}>
        <Working>Loading connections…</Working>
      </span>
    </Button>
  );
}
