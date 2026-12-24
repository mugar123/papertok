import { useMemo, useSyncExternalStore } from 'react';

export default function useMediaQuery(query: string) {
  const store = useMemo(() => {
    const media = window.matchMedia(query);
    return {
      matches: () => media.matches,
      subscribe(onChange: () => void) {
        media.addEventListener('change', onChange);
        return () => media.removeEventListener('change', onChange);
      },
    };
  }, [query]);
  return useSyncExternalStore(store.subscribe, store.matches);
}
