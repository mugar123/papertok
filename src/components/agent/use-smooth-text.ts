import { useEffect, useRef, useState } from 'react';

const DRAIN_PER_S = 5; // A burst is written out over about 200ms, whatever its size.
const SLOWEST = 90; // Characters a second when little is waiting.
const STEP_MS = 32;

/** The end of the word (or of the whole link, whose address is never read) at or after `from`. */
function wordEnd(text: string, from: number) {
  const space = text.slice(from).search(/\s/);
  let end = space === -1 ? text.length : from + space + 1;
  const address = text.lastIndexOf('](', end);
  if (address !== -1 && text.indexOf(')', address) >= end) end = text.indexOf(')', address) + 1;
  return end;
}

/**
 * The part of an arriving answer to show now. Agents deliver text in uneven bursts; this writes it
 * out word by word at a steady pace that quickens with what is waiting. With Reduce Motion the
 * whole text is shown, and so is what had already arrived when the chat opened.
 */
export function useSmoothText(text: string, streaming: boolean, fresh: boolean) {
  const [follows] = useState(() => (streaming || fresh) && !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [shown, setShown] = useState(() => (follows && fresh ? 0 : text.length));
  const target = useRef(text);
  useEffect(() => { target.current = text; }, [text]);
  const done = !follows || (!streaming && shown >= text.length);
  const at = useRef(shown);
  useEffect(() => {
    if (done) return;
    let due = at.current;
    let last = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      frame = requestAnimationFrame(tick);
      const waited = Math.min(now - last, 100);
      if (waited < STEP_MS) return;
      last = now;
      const whole = target.current;
      const waiting = whole.length - at.current;
      due = waiting > 0 ? Math.max(due, at.current) + Math.max(SLOWEST, waiting * DRAIN_PER_S) * waited / 1000 : at.current;
      if (due <= at.current) return;
      at.current = Math.min(whole.length, wordEnd(whole, Math.floor(due)));
      setShown(at.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [done]);
  return follows ? { text: text.slice(0, shown), streaming: !done } : { text, streaming };
}
