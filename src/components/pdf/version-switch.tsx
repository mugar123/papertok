import { useLayoutEffect, useRef } from 'react';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group.tsx';
import { afterFirstPaint } from '../../utils/start-on-first-frame.ts';
import './version-switch.css';

export type ShownVersion = 'original' | 'edited';

const VERSIONS: readonly ShownVersion[] = ['original', 'edited'];
const LABELS: Record<ShownVersion, string> = { original: 'Original', edited: 'My version' };
/** The chip's drawn width before scaling: it is scaled to each label, so a switch lays nothing out again. */
const CHIP_WIDTH = 100;

/**
 * Puts the chip under a label, sliding from where it is or at once. Returns false while the bar has
 * no layout (a viewer mounted out of sight), when there is nothing to measure.
 */
function placeChip(group: HTMLElement, chip: HTMLElement, version: ShownVersion, slide: boolean) {
  const label = group.querySelector<HTMLElement>(`[data-version="${version}"]`);
  if (!label || label.offsetWidth === 0) return false;
  const transform = `translateX(${label.offsetLeft}px) scaleX(${label.offsetWidth / CHIP_WIDTH})`;
  if (slide) {
    chip.style.transform = transform;
    return true;
  }
  chip.dataset.instant = '';
  chip.style.transform = transform;
  chip.dataset.placed = '';
  // The jump is styled before the transition returns; otherwise the next frame would slide it.
  getComputedStyle(chip).getPropertyValue('transform');
  delete chip.dataset.instant;
  return true;
}

/**
 * Original or My version, in the reader's bar. The raised chip marks the version whose document is
 * on screen (`shown`), never one still being read, so a version that fails to read leaves it on
 * Original. A change shown with motion slides it on the frame the article starts its own reveal, the
 * first painted frame after the new document commits (reader-document-motion.ts waits for the same
 * frame). A change shown at once (`instant`: the keyboard, a viewer out of sight) places it at once,
 * as Reduce Motion does (version-switch.css). A switch that first appears as My version arrives with
 * motion starts the chip on Original, where the reader was, and slides it over with the new text; one
 * that appears on My version without motion places it there at once.
 *
 * A press is answered before any document is read: the label gives under the pointer
 * (version-switch.css), and a version still being read (`pending`) runs a thread of ink under its
 * label until its document is on screen or could not be read.
 */
export function VersionSwitch({ shown, pending = null, instant, hidden, onChoose }: {
  /** The version whose document the reader shows now. */
  shown: ShownVersion;
  /** The version asked for whose document is still being read. */
  pending?: ShownVersion | null;
  /** The document changes at once rather than with motion. */
  instant: boolean;
  /** Under a tab that does not show the paper: kept in place, out of sight and out of reach. */
  hidden: boolean;
  /** Either label pressed, the shown one too: pressing it again cancels a version still being read. */
  onChoose: (version: ShownVersion, by: { keyboard: boolean }) => void;
}) {
  const group = useRef<HTMLDivElement | null>(null);
  const chip = useRef<HTMLSpanElement | null>(null);
  // The version the chip is on or sliding to; null until it could be measured.
  const at = useRef<ShownVersion | null>(null);
  useLayoutEffect(() => {
    const track = group.current;
    const indicator = chip.current;
    if (!track || !indicator) return undefined;
    const put = (version: ShownVersion, slide: boolean) => {
      at.current = placeChip(track, indicator, version, slide && at.current !== null) ? version : null;
    };
    let waiting: (() => void) | null = null;
    const jump = instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (at.current === null) put(shown === 'edited' && !jump ? 'original' : shown, false);
    if (at.current !== null && at.current !== shown) {
      if (jump) put(shown, false);
      // Reverse a live CSS transition from its current position before painting another
      // frame toward the outgoing version. A fresh slide still waits for the text.
      else if (indicator.getAnimations?.().some(animation => animation.playState === 'running')) put(shown, true);
      else waiting = afterFirstPaint(() => { waiting = null; put(shown, true); });
    }
    // Measure again if the labels resize as their font loads.
    const observer = new ResizeObserver(() => put(waiting ? at.current ?? shown : shown, true));
    observer.observe(track);
    track.querySelectorAll('[data-version]').forEach(label => observer.observe(label));
    return () => {
      observer.disconnect();
      waiting?.();
    };
  }, [shown, instant]);
  return (
    <ToggleGroup
      ref={group}
      size="sm"
      className="pdf-view-switch pdf-version-switch"
      data-hidden={hidden || undefined}
      inert={hidden}
      aria-label="Which version"
      value={[shown]}
    >
      <span ref={chip} className="pdf-version-chip" aria-hidden="true" />
      {VERSIONS.map(version => (
        <ToggleGroupItem key={version} value={version} data-version={version} className="pdf-version-item"
          data-pending={pending === version ? '' : undefined} aria-busy={pending === version || undefined}
          // A click with no count came from a key (or assistive technology).
          onPressedChange={(_, { event }) => onChoose(version, { keyboard: !(event instanceof MouseEvent && event.detail > 0) })}>
          {LABELS[version]}
          <span className="pdf-version-thread" aria-hidden="true"><span /></span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
