import type { ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { EASE_OUT } from '../../utils/motion-curves.ts';

/**
 * Words that change in place. The old ones leave a little faster than the new ones arrive, and a
 * 2px blur bridges the two, so the eye reads one line changing rather than two crossing.
 */
export function Swap({ id, className, children }: { id: string; className?: string; children: ReactNode }) {
  const reduce = useReducedMotion();
  return (
    <span className={`ag-swap${className ? ` ${className}` : ''}`}>
      <AnimatePresence initial={false}>
        <motion.span
          key={id}
          initial={reduce ? { opacity: 0 } : { opacity: 0, transform: 'translateY(5px)', filter: 'blur(2px)' }}
          animate={reduce ? { opacity: 1 } : { opacity: 1, transform: 'translateY(0px)', filter: 'blur(0px)' }}
          exit={reduce ? { opacity: 0, transition: { duration: .1 } } : { opacity: 0, transform: 'translateY(-5px)', filter: 'blur(2px)', transition: { duration: .12, ease: EASE_OUT } }}
          transition={{ duration: .18, ease: EASE_OUT }}
        >
          {children}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
