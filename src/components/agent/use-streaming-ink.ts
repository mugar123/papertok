import { useLayoutEffect, useRef, useState } from 'react';
import { EASE_OUT, MOTION_BASE_S } from '../../utils/motion-curves.ts';

const STAGES = ['ag-arriving', 'ag-writing', 'ag-setting', 'ag-settling', 'ag-dry'];
const DURATION = MOTION_BASE_S * 1000;
// Words now arrive a few at a time (use-smooth-text.ts), so each has longer to settle.
const STEP_MS = 240 / STAGES.length;
const EASING = `cubic-bezier(${EASE_OUT.join(', ')})`;

// A whole block can fade on the compositor. For words appended *inside*
// an existing line, native highlights preserve the text node, selection,
// formula markup and scroll position. Never wrap individual tokens.
function incomingWords() {
  const highlights = window.CSS?.highlights;
  const stages = STAGES.map(() => new Set<StaticRange>());
  let timer: number | undefined;
  const clear = (i: number) => {
    const paint = highlights?.get(STAGES[i]);
    if (paint) {
      for (const range of stages[i]) paint.delete(range);
      if (!paint.size) highlights.delete(STAGES[i]);
    }
    stages[i].clear();
  };
  const add = (i: number, range: StaticRange) => {
    const name = STAGES[i];
    const paint = highlights.get(name) ?? new Highlight();
    paint.add(range);
    stages[i].add(range);
    if (!highlights.has(name)) highlights.set(name, paint);
  };
  const advance = () => {
    for (let i = stages.length - 1; i >= 0; i--) {
      clear(i);
      if (i) for (const range of stages[i - 1]) add(i, range);
    }
    timer = stages.some(stage => stage.size) ? window.setTimeout(advance, STEP_MS) : undefined;
  };
  return {
    append(node: Node, startOffset = 0) {
      if (!highlights || !window.StaticRange || !window.Highlight || node.nodeType !== Node.TEXT_NODE) return;
      if (!node.parentElement?.matches('.scientific-text, code') || node.parentElement.closest('.ag-result')) return;
      const endOffset = node.nodeValue?.length ?? 0;
      if (startOffset >= endOffset) return;
      add(0, new StaticRange({ startContainer: node, startOffset, endContainer: node, endOffset }));
      timer ??= window.setTimeout(advance, STEP_MS);
    },
    cancel() {
      window.clearTimeout(timer);
      timer = undefined;
      stages.forEach((_, i) => clear(i));
    },
  };
}

/** Run once per newly delivered block, even when the answer comes in one event. */
export function useStreamingInk(streaming: boolean, fresh: boolean) {
  const prose = useRef<HTMLDivElement>(null);
  const [start] = useState({ fresh, streaming });
  const finish = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const root = prose.current;
    if (!root || (!start.fresh && !start.streaming)) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const ink = incomingWords();
    const active = new Set<Animation>();
    const cancel = () => {
      active.forEach(animation => animation.cancel());
      active.clear();
      ink.cancel();
    };
    const receive = (records: MutationRecord[], initial = false) => {
      if (root.closest('[inert], [data-hidden]')) return;
      const blocks: Element[] = [];
      const added = (node: Node) => {
        if (!(node instanceof Element)) {
          if (!reduced.matches) ink.append(node);
          return;
        }
        if (node.matches('p, h3, h4, pre, li') && !node.closest('.ag-links') && !node.querySelector('.ag-result')) blocks.push(node);
        else if (node.matches('ul:not(.ag-links), ol')) Array.from(node.children).forEach(added);
        else if (!reduced.matches && node.matches('.scientific-text, code')) node.childNodes.forEach(child => ink.append(child));
      };
      if (initial) root.childNodes.forEach(added);
      for (const record of records) {
        if (record.type === 'childList') record.addedNodes.forEach(added);
        else if (!reduced.matches && record.target.nodeValue?.startsWith(record.oldValue ?? '')) ink.append(record.target, record.oldValue?.length);
      }
      // A pasted page should not allocate an animation for every line.
      const arriving = initial && blocks.length > 8 ? [root] : blocks.slice(-8);
      arriving.forEach((node) => {
        if (!node.animate || !node.isConnected) return;
        const motion = node.animate([
          { opacity: 0, transform: 'none' },
          { opacity: 1, transform: 'none' },
        ], { duration: DURATION, fill: 'backwards', easing: EASING });
        active.add(motion);
        motion.onfinish = motion.oncancel = () => { active.delete(motion); };
      });
    };
    if (start.fresh) receive([], true);
    const observer = new MutationObserver(records => receive(records));
    if (start.streaming) {
      observer.observe(root, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
      // React can commit the final delta and completion together. Drain that
      // batch and let its short fade finish rather than clearing it mid-frame.
      finish.current = () => {
        receive(observer.takeRecords());
        observer.disconnect();
        finish.current = null;
      };
    }
    reduced.addEventListener('change', cancel);
    return () => {
      observer.disconnect();
      finish.current = null;
      reduced.removeEventListener('change', cancel);
      cancel();
    };
  }, [start]);
  useLayoutEffect(() => {
    if (!streaming) finish.current?.();
  }, [streaming]);
  return prose;
}
