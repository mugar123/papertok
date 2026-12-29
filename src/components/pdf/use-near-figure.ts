import { useEffect, useRef, useState } from 'react';

export const FIGURE_MARGIN = '300% 0px';

/** Start expensive downloads and decoding only as a figure approaches the reader. */
export function useNearFigure(defer: boolean) {
  const frame = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(!defer);
  useEffect(() => {
    if (near) return;
    const element = frame.current;
    const root = element?.closest('.ft-scroll');
    if (!element || !root || typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setNear(true);
    }, { root, rootMargin: FIGURE_MARGIN });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);
  return { frame, near };
}
