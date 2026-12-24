import { EASE_DRAWER, EASE_OUT, MOTION_BASE_S, MOTION_SHEET_S } from '../../utils/motion-curves.ts';
import type { ColumnLayout } from './column-layout.ts';
import { afterFirstPaint } from '../../utils/start-on-first-frame.ts';

// Carry the controls and columns attached to the moving edge. The file rail
// stays put when chat opens beside the preview.
const CARRIED = {
  left: '.le-bar-start, .le-bar-title, .le-files-col:not([data-closed]), .le-resizer[data-side="start"], .le-source-column, .le-foot-line',
  right: '.le-bar-end, .le-preview-col, .le-resizer[data-side="end"]',
};

type ColumnOffsets = { source: number; preview: number; stacked?: boolean; changingRows?: boolean };

function movesDrawer(property: unknown) {
  return property === 'transform' || property === '--le-chat-offset';
}

export type EditorPush = {
  /** Its parts have not arrived yet. */
  travelling: () => boolean;
  remaining: () => ColumnOffsets;
  fit: (offsets: ColumnOffsets) => void;
  joinFold: (moves: Animation[]) => void;
  stop: () => void;
};

/**
 * The editor's edge moves with the agent's panel (agent-panel.css). The editor is laid out
 * once, at the width the panel leaves it; what stood beside the panel's edge is then carried from
 * that edge, where the panel is drawn now, to its new place by a transform, on the panel's own
 * clock and curve. The preview can change width without redrawing its PDF at every frame. Like the
 * panel, it keeps the look it had until the first frame after the change is drawn: WebKit starts
 * an animation's clock in the commit, and that commit sets the editor's new width. A change while
 * it travels turns it around from where the panel stands, in the share of the time the panel's
 * own turned transition takes.
 *
 * `shift`: how far the editor's edge moved, in CSS pixels, positive towards the right.
 * `panel`: the agent's panel, or null while it is not loaded: the editor then starts from the
 * place its edge had.
 */
export function pushEditor(pane: HTMLElement, panel: HTMLElement | null, shift: number, opening: boolean, before: EditorPush | null, edge: 'left' | 'right' = 'left'): EditorPush | null {
  const turning = before?.travelling() ? before.remaining() : null;
  const columns = turning ?? { source: 0, preview: 0 };
  before?.stop();
  const opposite = edge === 'right' ? 'left' : 'right';
  const from = panel ? panel.getBoundingClientRect()[opposite] - pane.getBoundingClientRect()[edge] : -shift;
  const parts = [...pane.querySelectorAll<HTMLElement>(CARRIED[edge])].filter(part => typeof part.animate === 'function');
  if (Math.abs(from) < 1 || parts.length === 0) return null;
  const curve = opening ? EASE_DRAWER : EASE_OUT;
  // A turned transition takes the share of its time that the way back is of the whole way.
  const share = shift === 0 ? 1 : Math.min(1, Math.abs(from / shift));
  // The drawer can start a few milliseconds after the current frame. During
  // that interval its CSS transition still paints the first keyframe. Keep
  // the preview, grid adjustments and project fold on that same frame.
  const travels = parts.map(part => part.animate(
    [{ transform: `translateX(${from}px)` }, { transform: 'translateX(0)' }],
    { composite: edge === 'right' ? 'add' : 'replace', fill: 'backwards', duration: (opening ? MOTION_SHEET_S : MOTION_BASE_S) * 1000 * share, easing: `cubic-bezier(${curve.join(', ')})` },
  ));
  // A right-hand drawer pins the preview's right edge. Replace a pending
  // width adjustment on a reversal so the separator follows it just once.
  const fitRight = () => {
    // Drop replaced moves from the clock group too. Setting startTime
    // on a cancelled animation would otherwise restart its old offset.
    for (const move of travels.splice(parts.length)) move.cancel();
    travels.push(...fitColumns(pane, travels[0], columns, from));
  };
  // The grid still has the old tracks until ResizeObserver reports the new width.
  // Keep the unfinished offsets on the reversing slide, then add the change in tracks.
  if (turning) {
    // The drawer reverses on this frame. A new Web Animation would otherwise start a frame later.
    const start = pane.ownerDocument.timeline?.currentTime;
    if (start != null) for (const travel of travels) travel.startTime = start;
    if (edge === 'left') travels.push(...fitColumns(pane, travels[0], columns));
    else if (columns.source || columns.preview) fitRight();
  }
  // The pane is already at its final width. Let the moving group paint
  // beyond that edge on its way in, underneath the sliding panel.
  pane.dataset.agentTravel = (edge === 'right' ? from > 0 : from < 0) ? 'in' : 'out';
  let release = () => {};
  let travelling = true;
  let fold: Animation[] = [];
  const group = () => [...travels, ...fold.filter(move => move.playState !== 'idle')];
  const play = () => {
    if (travelling) group().forEach(travel => travel.play());
  };
  // The compositor can assign the transform a clock a frame after
  // layout animations start. Hold the grid until both can use that clock.
  // This also respects the shorter duration of a reversed transition.
  let following: Animation | undefined;
  const followDrawer = () => {
    const drawer = panel?.getAnimations?.().find(animation =>
      'transitionProperty' in animation && movesDrawer(animation.transitionProperty));
    if (!drawer || drawer.playState === 'idle') return false;
    if (drawer === following) return true;
    following = drawer;
    release();
    const match = () => {
      if (!travelling || following !== drawer) return;
      if (drawer.startTime == null || drawer.playState === 'idle') return play();
      const duration = drawer.effect?.getTiming().duration;
      for (const move of group()) {
        if (typeof duration === 'number' && move.effect?.getTiming().duration !== duration) {
          move.effect?.updateTiming({ duration });
        }
        move.startTime = drawer.startTime;
      }
    };
    // On a quick reversal the editor's CSS offset can finish in one frame,
    // before ready unpauses the grid. Start both on this frame and keep
    // the shortened duration chosen by the browser.
    if (turning && drawer.startTime == null && drawer.currentTime === 0 && drawer.playState === 'running'
      && 'transitionProperty' in drawer && drawer.transitionProperty === '--le-chat-offset') {
      const now = drawer.timeline?.currentTime;
      if (typeof now === 'number') drawer.startTime = now;
    }
    if (drawer.startTime != null) match();
    else {
      for (const move of group()) {
        move.pause();
        // On a reversal pause() can preserve an entire speculative frame
        // while the composited drawer is still at its first sample.
        move.currentTime = 0;
      }
      void drawer.ready.then(match, match);
    }
    return true;
  };
  const align = (event: TransitionEvent) => {
    if (event.target === panel && movesDrawer(event.propertyName)) followDrawer();
  };
  if (!turning) {
    travels.forEach(travel => travel.pause());
    release = afterFirstPaint(() => {
      if (!followDrawer()) play();
    });
  }
  panel?.addEventListener('transitionrun', align);
  if (turning) followDrawer();
  void Promise.allSettled(travels.map(travel => travel.finished)).then(() => {
    if (!travelling) return;
    travelling = false;
    panel?.removeEventListener('transitionrun', align);
    delete pane.dataset.agentTravel;
  });
  return {
    travelling: () => travelling,
    remaining: () => {
      const remaining = 1 - (travels[0].effect?.getComputedTiming().progress ?? 1);
      return { source: columns.source * remaining, preview: columns.preview * remaining, stacked: columns.stacked };
    },
    fit: offsets => {
      if (!travelling) return;
      columns.source += offsets.source;
      columns.preview += offsets.preview;
      // The first paint releases the whole group, including columns fitted while paused.
      if (edge === 'right') {
        columns.stacked = offsets.stacked;
        columns.changingRows = offsets.changingRows;
        if (offsets.changingRows) columns.preview = 0;
        fitRight();
      } else travels.push(...fitColumns(pane, travels[0], offsets));
    },
    joinFold: moves => {
      // A click before the drawer's first frame must not let the project
      // occupy space that the closing drawer has not yet given back.
      const driver = travels[0];
      if (!travelling || !driver.effect || (driver.effect.getComputedTiming().progress ?? 0) > 0) return;
      fold = moves;
      const { duration, easing } = driver.effect.getTiming();
      for (const move of fold) {
        if (typeof duration === 'number') move.effect?.updateTiming({ duration, easing });
        if (driver.playState === 'running' && driver.startTime !== null) move.startTime = driver.startTime;
        else move.pause();
      }
    },
    stop: () => {
      release();
      panel?.removeEventListener('transitionrun', align);
      // Stopped, it leaves no mark: a push that takes over sets its own after this.
      travelling = false;
      delete pane.dataset.agentTravel;
      travels.forEach(travel => travel.cancel());
      for (const move of fold) if (move.playState === 'paused') move.play();
    },
  };
}

type Fit = Pick<ColumnLayout, 'files' | 'preview'> & { width: number };

/** The grid fits the new width after ResizeObserver reports it. Account for the rail and
 * preview changing size in that commit, on the clock already moving the editor. */
export function alignEditorColumns(pane: HTMLElement, before: Fit, after: Fit, push: EditorPush | null) {
  const offsets = {
    source: before.files - after.files,
    preview: before.preview !== null && after.preview !== null ? after.preview - before.preview : 0,
    stacked: after.preview === null,
    changingRows: (before.preview === null) !== (after.preview === null),
  };
  const sidebar = pane.getAnimations?.().find(animation => animation.id === 'reader-column');
  if (!sidebar) {
    push?.fit(offsets);
    return;
  }
  const moves = fitColumns(pane, sidebar, offsets);
  if (moves.length) void sidebar.finished.catch(() => moves.forEach(move => move.cancel()));
}

function fitColumns(pane: HTMLElement, driver: Animation, offsets: ColumnOffsets, rightFrom?: number) {
  if (!driver.effect) return [];
  const { duration, easing } = driver.effect.getTiming();
  const moves: Animation[] = [];
  const animate = (selector: string, frames: Keyframe[], composite: CompositeOperation = 'replace') => {
    for (const part of pane.querySelectorAll<HTMLElement>(selector)) {
      const move = part.animate(frames, { id: driver.id, duration, easing, composite, fill: 'backwards' });
      if (driver.playState === 'paused') move.pause();
      else if (driver.startTime !== null) move.startTime = driver.startTime;
      moves.push(move);
    }
  };
  const carry = (selector: string, offset: number) => {
    if (Math.abs(offset) < 1) return;
    animate(selector, [{ transform: `translateX(${offset}px)` }, { transform: 'translateX(0)' }], 'add');
  };
  carry('.le-source-column, .le-resizer[data-side="start"]', offsets.source);
  if (rightFrom !== undefined) {
    // At every point in the slide the three widths add up to the visible
    // editor width. A reversal starts at the drawer's measured edge.
    const fitWidth = (selector: string, delta: number) => {
      if (Math.abs(delta) < 1) return;
      animate(selector, [{ marginRight: `${-delta}px` }, { marginRight: '0px' }], 'add');
    };
    fitWidth('.le-files-col:not([data-closed])', offsets.source);
    if (!offsets.changingRows) fitWidth('.le-source-column', rightFrom - offsets.source + offsets.preview);
  }
  if (offsets.changingRows) {
    animate('.le-preview-col', [{ opacity: 0 }, { opacity: 1 }]);
  }
  if (rightFrom !== undefined && offsets.stacked) {
    // The preview takes an entire row. Keep its left edge on the pane
    // while the right edge moves with the drawer.
    animate('.le-preview-col', [{ marginLeft: `${-rightFrom}px` }, { marginLeft: '0px' }], 'add');
  } else if (rightFrom !== undefined && Math.abs(offsets.preview) >= 1) {
    // The column already travels with the drawer. Fit just its left edge
    // and the separator. PdfPages fits the sheet and retains its current
    // raster until the slide settles. Scaling its viewport would also
    // shrink the scrollable height, leaving a gap below the page.
    const delta = offsets.preview;
    carry('.le-resizer[data-side="end"]', delta);
    animate('.le-preview-col', [{ marginLeft: `${delta}px` }, { marginLeft: '0px' }], 'add');
  } else {
    carry('.le-preview-col, .le-resizer[data-side="end"]', offsets.preview);
  }
  if (moves.length && driver.playState === 'running' && driver.startTime === null) {
    void driver.ready.then(() => {
      if (driver.startTime === null) return;
      for (const move of moves) {
        if (move.playState !== 'idle') move.startTime = driver.startTime;
      }
    }, () => moves.forEach(move => move.cancel()));
  }
  return moves;
}

/** Capture the drawn columns before the project rail changes. A fold
 * only moves the preview's left edge. Keep any simultaneous drawer
 * animation in charge of the other edge, including a partial reversal. */
export function prepareFileSlide(body: HTMLElement) {
  const source = body.querySelector<HTMLElement>('.le-source-column');
  const preview = body.querySelector<HTMLElement>('.le-preview-col');
  const files = body.querySelector<HTMLElement>('.le-files-col');
  const rail = files?.getBoundingClientRect();
  const code = source?.getBoundingClientRect();
  const pdf = preview?.getBoundingClientRect();
  return (opening: boolean) => {
    const moves: Animation[] = [];
    const timing: KeyframeAnimationOptions = {
      duration: (opening ? MOTION_SHEET_S : MOTION_BASE_S) * 1000,
      easing: `cubic-bezier(${EASE_DRAWER.join(', ')})`,
      composite: 'add',
      fill: 'backwards',
    };
    const shift = (part: HTMLElement | null, delta: number) => {
      if (!part?.animate || Math.abs(delta) < 1) return;
      moves.push(part.animate([{ transform: `translateX(${delta}px)` }, { transform: 'translateX(0)' }], timing));
    };
    if (source?.animate && code) {
      const after = source.getBoundingClientRect();
      const left = code.left - after.left;
      const right = after.right - code.right;
      if (Math.abs(left) >= 1 || Math.abs(right) >= 1) {
        moves.push(source.animate([
          { marginLeft: `${left}px`, marginRight: `${right}px` },
          { marginLeft: '0px', marginRight: '0px' },
        ], timing));
      }
    }
    if (preview?.animate && pdf) {
      const after = preview.getBoundingClientRect();
      const left = pdf.left - after.left;
      if (Math.abs(after.top - pdf.top) <= 1 && Math.abs(left) >= 1) {
        moves.push(preview.animate([{ marginLeft: `${left}px` }, { marginLeft: '0px' }], timing));
        shift(body.querySelector('.le-resizer[data-side="end"]'), left);
      }
    }
    if (files?.animate && rail) {
      // Animate the file rail and its handle on the same timeline as the
      // grid, including a quick repeat click before the first slide ends.
      const delta = rail.left - files.getBoundingClientRect().left;
      if (Math.abs(delta) >= 1) {
        moves.push(files.animate([
          { translate: `${delta}px`, visibility: 'visible' },
          { translate: '0px', visibility: 'visible' },
        ], { ...timing, composite: 'replace' }));
        if (opening) shift(body.querySelector('.le-resizer[data-side="start"]'), delta);
      }
    }
    return moves;
  };
}
