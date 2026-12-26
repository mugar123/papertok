import { useLayoutEffect, useRef } from 'react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { Button } from '../ui/button.tsx';
import { EASE_OUT, MOTION_BASE_S, MOTION_FAST_S } from '../../utils/motion-curves.ts';
import './agent-follow.css';

interface FollowNoticeProps {
  agent: string;
  made: number;
  onFollow: () => void;
  /** Where focus goes when the notice leaves with its control focused. */
  returnFocus: () => HTMLElement | null;
}

/** Offers a way back to the tour only while the reader has taken over scrolling. */
export function AgentFollow({ visible, ...notice }: FollowNoticeProps & { visible: boolean }) {
  return <AnimatePresence>{visible && <FollowNotice {...notice} />}</AnimatePresence>;
}

function FollowNotice({ agent, made, onFollow, returnFocus }: FollowNoticeProps) {
  const present = useIsPresent();
  const reduceMotion = useReducedMotion();
  const bar = useRef<HTMLDivElement | null>(null);
  const leaving = useRef(returnFocus);
  useLayoutEffect(() => { leaving.current = returnFocus; });
  useLayoutEffect(() => {
    if (!present && bar.current?.contains(document.activeElement)) leaving.current()?.focus({ preventScroll: true });
  }, [present]);
  // A layout cleanup runs while the bar is still in the document, so focus can still be found in it.
  useLayoutEffect(() => () => {
    if (bar.current?.contains(document.activeElement)) leaving.current()?.focus({ preventScroll: true });
  }, []);
  return (
    <motion.div className="ag-follow" ref={bar} inert={!present} aria-hidden={!present || undefined}
      initial={{ opacity: 0, y: reduceMotion ? 0 : -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: reduceMotion ? 0 : -4 }}
      transition={{ duration: reduceMotion ? 0 : present ? MOTION_BASE_S : MOTION_FAST_S, ease: EASE_OUT }}>
      <Highlighter size={14} aria-hidden="true" className="ag-follow-glyph" />
      <span className="ag-follow-label">{agent}'s highlights</span>
      <span className="ag-follow-count" aria-hidden="true">{made}</span>
      <Button
        variant="outline"
        size="sm"
        className="ag-follow-toggle"
        title="Resume following the highlights"
        onClick={onFollow}
      >
        Follow
      </Button>
    </motion.div>
  );
}
