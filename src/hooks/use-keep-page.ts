import { useContext, useEffect, useId } from 'react';
import { KeepPageContext } from '../context/contexts.ts';

/** While `open`, the Mac app keeps this page mounted behind the pages opened from it (use-kept-routes.ts). */
export function useKeepPage(open: boolean) {
  const keep = useContext(KeepPageContext);
  const holder = useId();
  useEffect(() => {
    if (!keep || !open) return;
    keep(holder, true);
    return () => keep(holder, false);
  }, [keep, holder, open]);
}
