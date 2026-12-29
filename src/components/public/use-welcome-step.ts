import { useState, type MouseEvent } from 'react';
import useMediaQuery from '../../hooks/use-media-query.ts';

export default function useWelcomeStep(count: number) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [{ stepIndex, direction }, setStep] = useState({ stepIndex: 0, direction: 1 });

  function goTo(next: number, event: MouseEvent<HTMLButtonElement>) {
    if (next === stepIndex || next < 0 || next >= count) return;
    // Buttons activated by keyboard or assistive technology have no click count.
    setStep({ stepIndex: next, direction: event.detail === 0 ? 0 : Math.sign(next - stepIndex) });
  }

  return { stepIndex, direction, still: reduced || direction === 0, goTo };
}
