import { useReducedMotion, type Transition } from 'framer-motion';
import { EASE_OUT } from '../../../utils/motion-curves.ts';

// OrbUI's critically damped entry and press springs. History, keyboard
// arrivals and reduced motion render at their final position immediately.
export const enter = { type: 'spring', visualDuration: .3, bounce: 0 } satisfies Transition;

export function usePop() {
  const reduce = useReducedMotion();
  return {
    initial: reduce ? false as const : { opacity: 0, scale: .9 },
    animate: { opacity: 1, scale: 1 },
    exit: { opacity: 0, scale: reduce ? 1 : .9 },
    transition: { duration: .16, ease: EASE_OUT },
  };
}
