import { motion, useReducedMotion } from 'framer-motion';
import type { ReactNode } from 'react';
import { Button } from '../../ui/button.tsx';
import { enter } from './motion.ts';

export function SuggestionChips({ suggestions, onSelect, disabled, arrive }: {
  suggestions: { label: string; icon: ReactNode; hint?: string }[];
  onSelect: (label: string) => void;
  disabled: boolean;
  arrive: boolean;
}) {
  const reduce = useReducedMotion();
  return (
    <ul className="orb-chips" aria-label="Suggestions">
      {suggestions.map(({ label, icon, hint }, index) => (
        <motion.li
          key={label}
          initial={reduce || !arrive ? false : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ ...enter, delay: index * .05 }}
        >
          <Button variant="ghost" title={hint} aria-description={hint} disabled={disabled} focusableWhenDisabled onClick={() => onSelect(label)}>
            {icon}
            {label}
          </Button>
        </motion.li>
      ))}
    </ul>
  );
}
