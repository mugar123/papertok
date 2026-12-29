import type { Paper } from '../models/paper.ts';
type Geometry = typeof CITATION_MAP_GEOMETRY;
interface Box { left: number; right: number; top: number; bottom: number }
/**
 * Geometry for the citation map.
 *
 * Horizontal is time: each paper stands at its year, so what the paper cites
 * gathers to the left of it and what cites it to the right, with the centre
 * paper's own year between them.
 *
 * Vertical is citations, logarithmic, with a labelled scale. Citation counts
 * follow a power law: on a linear axis one heavily cited neighbour pins every
 * other node to the floor and the axis stops saying anything.
 *
 * A star can shift sideways within its year. Its height always matches its
 * citation count. In the Mac app, papers without room for a separate target
 * share the nearest one and keep their own coordinates for the plot.
 *
 * The list includes papers missing a year or citation count. Only papers
 * with both measurements appear on the map.
 */

export const CITATION_MAP_GEOMETRY = {
  /** Room on the left for the citation scale's labels. */
  scalePadding: 44,
  /** Height of the year labels below the plot. */
  yearRailHeight: 24,
  sidePadding: 26,
  topPadding: 14,
  bottomPadding: 14,
  /** Each star has a 24px square target (WCAG 2.2 SC 2.5.8). */
  minGap: 24,
  labelWidth: 104,
  labelHeight: 14,
  flipMargin: 60,
  /** The centre's chip ("This paper · 2016"), its gap from the mark, and
      how near the right edge it moves to the mark's left. */
  chipWidth: 136,
  chipHeight: 14,
  chipGap: 16,
  chipFlipAt: 180,
  nodeDelayBase: 220,
  nodeDelayStep: 24,
  edgeDelayBase: 160,
  edgeDelayStep: 16,
  /** Decades of slack above and below the real range, so nothing touches the edge. */
  domainPadding: 0.2,
  /** A neighbourhood that spans less than this reads as a single row without it. */
  minDomainSpan: 0.6,
  /** Half a year of slack on each side, so the first and last year are not on the edge. */
  yearPadding: 0.5,
  minYearSpan: 4,
  /** Year labels stand at least this far apart. */
  minYearTickGap: 44,
  /** A decade this tall has room for the 2 and 5 steps between its powers of ten. */
  roomyDecade: 220,
};

/** `maxFrameZoom` is how far a filter may bring the camera in. Papers published
    beside the centre span almost nothing, and framing them edge to edge leaves
    the view without a second year to read them against. */
export const DESKTOP_CITATION_MAP = { maxZoomX: 10, maxZoomY: 8, maxFrameZoom: 4, step: 1.6 };

export interface CitationMapZoom { x: number; y: number }

/**
 * The stretch of a plot that carries data along one axis, as the layout below
 * lays it out: where it starts and how long it is. The paddings are fixed
 * while the plot grows, so a zoom scales this stretch and nothing else.
 * Fractions of it run left to right and top to bottom. `reserve` is the room
 * the layout keeps at the far end for a centre with no year or no known count
 * (the layout's own `reserve`), which shortens the stretch by as much.
 */
export function citationMapSpan(size: number, axis: 'x' | 'y', reserve = 0) {
  const geometry = CITATION_MAP_GEOMETRY;
  const half = geometry.minGap / 2;
  const lead = axis === 'x' ? geometry.scalePadding : geometry.topPadding;
  const trail = axis === 'x' ? geometry.sidePadding : geometry.bottomPadding;
  return { start: lead + half, length: Math.max(1, size - lead - trail - half - reserve) };
}

/** The fraction of the plot that stands `pointer` pixels into a view scrolled to `scroll`. */
export function citationMapFractionAt(scroll: number, pointer: number, size: number, axis: 'x' | 'y', reserve = 0) {
  const span = citationMapSpan(size, axis, reserve);
  return (scroll + pointer - span.start) / span.length;
}

/** The scroll offset that puts fraction `at` of the plot `pointer` pixels into the view. */
export function citationMapScrollFor(at: number, pointer: number, size: number, axis: 'x' | 'y', reserve = 0) {
  const span = citationMapSpan(size, axis, reserve);
  return span.start + at * span.length - pointer;
}

/**
 * The years in view, as a window over the whole range drawn `viewport` pixels
 * wide (the timeline under the map, which is the fitted map flattened).
 */
export function citationMapWindow(scrollLeft: number, size: number, viewport: number, reserve = 0) {
  const fit = citationMapSpan(viewport, 'x', reserve);
  const toFit = (pointer: number) => fit.start + citationMapFractionAt(scrollLeft, pointer, size, 'x', reserve) * fit.length;
  const clamp = (value: number) => Math.min(viewport, Math.max(0, value));
  return { start: clamp(toFit(0)), end: clamp(toFit(viewport)) };
}

/** The reverse: the time zoom and the scroll offset that show a window of the timeline. */
export function citationMapZoomToWindow(start: number, end: number, viewport: number, reserve = 0) {
  const fit = citationMapSpan(viewport, 'x', reserve);
  const from = (start - fit.start) / fit.length;
  const to = (end - fit.start) / fit.length;
  const wanted = (viewport / Math.max(to - from, 1e-6) + viewport - fit.length) / viewport;
  const zoom = Math.min(DESKTOP_CITATION_MAP.maxZoomX, Math.max(1, wanted));
  return { zoom, scrollLeft: citationMapScrollFor((from + to) / 2, viewport / 2, Math.round(viewport * zoom), 'x', reserve) };
}

/**
 * What a press on the timeline under the Mac map takes hold of: a handle of
 * the window (a 24px target, WCAG 2.2 SC 2.5.8, kept inside the strip where
 * the window meets its end; a window too narrow for both gives each the
 * nearer half), the window itself, or the strip outside it.
 */
export function citationTimelineZone(x: number, window: { start: number; end: number }, width: number, handle = 24) {
  const { start, end } = window;
  const startZone = Math.min(Math.max(0, start - handle / 2), width - handle);
  const endZone = Math.max(Math.min(width, end + handle / 2), handle);
  const onStart = x >= startZone && x <= startZone + handle;
  const onEnd = x >= endZone - handle && x <= endZone;
  if (onStart && onEnd) return x - start < end - x ? 'start' : 'end';
  if (onStart) return 'start';
  if (onEnd) return 'end';
  return x > start && x < end ? 'slide' : 'jump';
}

/** What a zoomed map shows: how far each axis is zoomed and where its view is scrolled to. */
export interface CitationMapView extends CitationMapZoom { left: number; top: number }

/** The whole map in its view: where it opens, and what 0, Fit and All go back to. */
export const CITATION_MAP_FITTED: CitationMapView = Object.freeze({ x: 1, y: 1, left: 0, top: 0 });

/**
 * The places a zoomed map holds for its next layout: every star keeps the
 * sideways shift it has now, and one the zoom has taken off the map keeps the
 * one it had, so it comes back where it stood. Returns `held` itself when
 * nothing moved.
 */
export function heldCitationMapSlots(held: ReadonlyMap<string, number>, nodes: { key: string; offset: number }[]) {
  if (nodes.every(node => held.get(node.key) === node.offset)) return held;
  const next = new Map(held);
  for (const node of nodes) next.set(node.key, node.offset);
  return next;
}

/** A view the map can actually take: zooms inside their limits, scrolled no further than the plot reaches. */
export function clampCitationMapView(view: CitationMapView, viewport: { width: number; height: number }): CitationMapView {
  const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
  // Zooming in and out by the same steps lands a rounding error off the
  // fitted map (1.6 × 1 / 1.6 is 1.0000000000000002): that is the fitted map.
  const snap = (value: number) => (Math.abs(value - 1) < 1e-6 ? 1 : value);
  const x = clamp(snap(view.x), 1, DESKTOP_CITATION_MAP.maxZoomX);
  const y = clamp(snap(view.y), 1, DESKTOP_CITATION_MAP.maxZoomY);
  return {
    x,
    y,
    left: clamp(view.left, 0, Math.max(0, Math.round(viewport.width * x) - viewport.width)),
    top: clamp(view.top, 0, Math.max(0, Math.round(viewport.height * y) - viewport.height)),
  };
}

/**
 * How far the centre of the view has travelled between two zooms, as a
 * fraction, once the plot's stretch has gone from `from` to `to` pixels and is
 * `now`. The edges of the view move evenly between their two ends, so whatever
 * both views show never leaves the screen on the way. A centre that moves
 * evenly instead throws the target out of view while the scale catches up.
 */
export function citationMapTravel(from: number, to: number, now: number, progress: number) {
  return Math.abs(to / from - 1) < 1e-3 ? progress : (1 / from - 1 / now) / (1 / from - 1 / to);
}

/**
 * The view that frames a set of papers, given as fractions of the plot: what
 * "References" and "Citations" jump to. It keeps room at the edges for the
 * scale on the left and a label on the right, and stops at `maxFrameZoom`.
 */
export function citationMapFrame(
  points: { x: number; y: number }[],
  viewport: { width: number; height: number },
  reserve: { x: number; y: number } = { x: 0, y: 0 },
): CitationMapView {
  if (!points.length) return CITATION_MAP_FITTED;
  const xs = points.map(point => point.x);
  const ys = points.map(point => point.y);
  const fitted = (low: number, high: number, room: number, size: number, axis: 'x' | 'y') => {
    const fit = citationMapSpan(size, axis, reserve[axis]);
    return Math.min(DESKTOP_CITATION_MAP.maxFrameZoom, (Math.max(room, 1) / Math.max(high - low, 1e-6) + size - fit.length) / size);
  };
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const { x, y } = clampCitationMapView({
    x: fitted(left, right, viewport.width - 260, viewport.width, 'x'),
    y: fitted(top, bottom, viewport.height - 120, viewport.height, 'y'),
    left: 0,
    top: 0,
  }, viewport);
  return clampCitationMapView({
    x,
    y,
    left: citationMapScrollFor((left + right) / 2, viewport.width / 2, Math.round(viewport.width * x), 'x', reserve.x),
    top: citationMapScrollFor((top + bottom) / 2, viewport.height / 2, Math.round(viewport.height * y), 'y', reserve.y),
  }, viewport);
}

function hasCount<T extends Partial<Paper>>(paper: T | null | undefined): paper is T & { citationCount: number } {
  return paper?.citationCountKnown === true && typeof paper.citationCount === 'number'
    && Number.isFinite(paper.citationCount) && paper.citationCount >= 0;
}

export function isMappableCitationPaper<T extends Partial<Paper>>(paper: T | null | undefined): paper is T & { citationCount: number } {
  return Boolean(yearOf(paper) && hasCount(paper));
}

export function formatCitationTick(value: number) {
  if (value >= 1000000) return `${value / 1000000}M`;
  if (value >= 1000) return `${value / 1000}K`;
  return String(value);
}

function yearOf(paper: Partial<Paper> | null | undefined) {
  const year = Number(paper?.year);
  return Number.isFinite(year) && year > 0 ? year : null;
}

function logDomain(logs: number[], geometry: Geometry) {
  if (!logs.length) return { low: 0, high: geometry.minDomainSpan };

  let low = Math.min(...logs);
  let high = Math.max(...logs);
  if (high - low < geometry.minDomainSpan) {
    const missing = (geometry.minDomainSpan - (high - low)) / 2;
    low -= missing;
    high += missing;
  }
  return { low: low - geometry.domainPadding, high: high + geometry.domainPadding };
}

function yearDomain(years: number[], geometry: Geometry, minimumSpan: number) {
  if (!years.length) return { first: 0, last: minimumSpan };
  let first = Math.min(...years);
  let last = Math.max(...years);
  if (last - first < minimumSpan) {
    const missing = (minimumSpan - (last - first)) / 2;
    first -= missing;
    last += missing;
  }
  return { first: first - geometry.yearPadding, last: last + geometry.yearPadding };
}

// Give both relations a chance at their own targets when one year is crowded.
function interleave<T>(references: T[], citations: T[]) {
  const order: Array<{ paper: T; relation: 'reference' | 'citation'; rank: number }> = [];
  for (let index = 0; index < Math.max(references.length, citations.length); index += 1) {
    if (index < references.length) order.push({ paper: references[index], relation: 'reference', rank: index });
    if (index < citations.length) order.push({ paper: citations[index], relation: 'citation', rank: index });
  }
  return order;
}

const overlaps = (a: Box, b: Box, touch = 0) => a.left < b.right - touch && b.left < a.right - touch
  && a.top < b.bottom - touch && b.top < a.bottom - touch;

// On the Mac map, boxes that only touch do not overlap. Neighbours stand a
// whole target apart, and the rounding of sums such as `x + 24 - 12` decided
// by a fraction of a pixel's millionth whether they collided. That map is laid
// out again at every step of a zoom, where the answer could change from one
// step to the next and send a star sideways. Elsewhere the rule is unchanged.
const TOUCH = 1e-6;

export function buildCitationMapLayout<T extends Partial<Paper>>({
  width = 0,
  height = 0,
  center = null,
  references = [],
  citations = [],
  mostCited = false,
  slots,
  fittedWidth,
  only,
  geometry = CITATION_MAP_GEOMETRY,
}: {
  width?: number; height?: number; center?: T | null; references?: T[]; citations?: T[]; geometry?: Geometry; mostCited?: boolean;
  /** The sideways shift each star had on the map before this one, by node
      key. A zoomed map tries it first, so a star keeps its place as the map
      grows instead of hopping back to its year the moment there is room. */
  slots?: ReadonlyMap<string, number>;
  /** The width of the fitted map a zoomed one grows from. The narrowest year
      range a narrow map allows is worked out from it, so a zoom never changes
      the years the map spans. */
  fittedWidth?: number;
  /** Stands this side of the graph alone. The scales, and so every place on
      the map, still answer to all the papers. */
  only?: 'reference' | 'citation';
} = {}) {
  const ready = width > 0 && height > 0;
  // Until the neighbourhood lands there is no scale, so the centre stands at
  // the middle of the plot; it then moves to where its own year and count put it.
  const midX = width / 2;
  const midY = height / 2;
  const plot = {
    left: geometry.scalePadding,
    right: Math.max(geometry.scalePadding, width - geometry.sidePadding),
    top: geometry.topPadding,
    bottom: Math.max(geometry.topPadding, height - geometry.bottomPadding),
  };

  const candidates = (papers: T[]) => {
    const mappable = papers.filter(isMappableCitationPaper);
    return mostCited ? mappable.sort((a, b) => b.citationCount - a.citationCount) : mappable;
  };
  const mappableReferences = candidates(references);
  const mappableCitations = candidates(citations);
  const centerImpactKnown = hasCount(center);
  const centerYear = yearOf(center);
  const scaled = [...mappableReferences, ...mappableCitations];
  if (centerImpactKnown) scaled.push(center);
  // A measured zero needs its own height. Keep the usual log axis on maps
  // whose smallest measured count is positive.
  const showZero = mostCited && scaled.some(paper => paper.citationCount === 0);
  const scale = (count: number) => Math.log10(showZero ? count + 1 : Math.max(1, count));
  const { low, high } = logDomain(scaled.map(paper => scale(paper.citationCount)), geometry);
  const years = scaled.map(yearOf).filter(year => year !== null);
  if (centerYear && !centerImpactKnown) years.push(centerYear);

  // Each node is a 24px square. The scale starts half of one in from the
  // left and the top, where its labels are, so a star at the first year or
  // the top count stands inside the plot rather than on them. The right and
  // bottom keep their room: that is where recent papers crowd the centre.
  const half = geometry.minGap / 2;
  const unknownX = width - geometry.scalePadding - half;
  const unknownY = plot.bottom;
  const showUnknownYear = mostCited && center && !centerYear;
  const showUnknownCount = mostCited && center && !centerImpactKnown;
  // The room kept at the plot's far end for a centre that has no year or no
  // known count: what `citationMapSpan` needs to find the data's stretch again.
  const reserve = { x: 0, y: 0 };
  if (showUnknownYear) {
    reserve.x = plot.right - (unknownX - geometry.minYearTickGap * 1.5);
    plot.right -= reserve.x;
  }
  if (showUnknownCount) {
    reserve.y = geometry.minGap * 1.5;
    plot.bottom -= reserve.y;
  }
  const plotWidth = Math.max(0, plot.right - plot.left - half);
  const plotHeight = Math.max(0, plot.bottom - plot.top - half);
  // Keep room for a second target in the centre's year on a narrow map,
  // judged on the fitted map so that its zoom spans the same years.
  const spanWidth = fittedWidth === undefined ? plotWidth : Math.max(0, plotWidth - (width - fittedWidth));
  const minimumYearSpan = mostCited
    ? Math.min(geometry.minYearSpan, Math.max(1, Math.floor(spanWidth / (2 * (geometry.minGap + 1)) - 2 * geometry.yearPadding)))
    : geometry.minYearSpan;
  const { first, last } = yearDomain(years, geometry, minimumYearSpan);
  const xForYear = (year: number) => plot.left + half + ((year - first) / (last - first)) * plotWidth;
  const impactFraction = (count: number) => Math.min(1, Math.max(0, (scale(count) - low) / (high - low)));
  const yForImpact = (count: number) => plot.bottom - impactFraction(count) * plotHeight;
  const pxPerYear = plotWidth / (last - first);

  const centerX = ready && centerYear ? xForYear(centerYear) : ready && showUnknownYear ? unknownX : midX;
  const centerY = ready && centerImpactKnown ? yForImpact(center.citationCount) : ready && showUnknownCount ? unknownY : midY;

  const ticks = [];
  const yearTicks: { year: number | string; x: number }[] = [];
  if (ready) {
    // Powers of ten; a neighbourhood narrower than two of them gets the 2
    // and 5 steps between as well, so the scale always has more than one mark.
    const powers = [];
    for (let exponent = Math.ceil(low); exponent <= Math.floor(high); exponent += 1) {
      const value = 10 ** exponent;
      if (scale(value) <= high) powers.push(value);
    }
    // A zoomed desktop map gives each decade room for the steps as well.
    const roomy = mostCited && plotHeight / (high - low) >= geometry.roomyDecade;
    const values = powers.length >= 2 && !roomy ? powers : [];
    if (!values.length) {
      for (let exponent = Math.floor(low); exponent <= Math.ceil(high); exponent += 1) {
        for (const step of [1, 2, 5]) {
          const value = step * 10 ** exponent;
          if (value >= 1 && scale(value) >= low && scale(value) <= high) values.push(value);
        }
      }
    }
    if (showZero) values.unshift(0);
    if (!mostCited || scaled.length) {
      for (const value of values) {
        const y = yForImpact(value);
        if (mostCited && ticks.length && ticks[ticks.length - 1].y - y < geometry.labelHeight) continue;
        ticks.push({ value, y, label: formatCitationTick(value) });
      }
    }
    const step = [1, 2, 5, 10, 20, 50].find(candidate => candidate * pxPerYear >= geometry.minYearTickGap) || 100;
    for (let year = Math.ceil(first / step) * step; year <= last && (years.length > 0 || !mostCited); year += step) {
      yearTicks.push({ year, x: xForYear(year) });
    }
    if (showUnknownYear) yearTicks.push({ year: 'Year unknown', x: unknownX });
    if (showUnknownCount) ticks.push({ value: -1, label: 'Unknown', y: unknownY });
  }

  // The centre mark claims a square too.
  const square = (x: number, y: number) => ({ left: x - half, right: x + half, top: y - half, bottom: y + half });
  const clash = (a: Box, b: Box) => overlaps(a, b, mostCited ? TOUCH : 0);
  type Neighbor = { paper: T; relation: 'reference' | 'citation'; x: number; y: number };
  type Target = { x: number; y: number; box: Box; neighbors: Neighbor[] };
  // Every target and label fits in one target's height. Only its row and the
  // two adjacent rows can obstruct a new target, even on a zoomed map.
  const rows = new Map<number, Target[]>();
  const rowOf = (y: number) => Math.floor(y / geometry.minGap);
  const occupy = (box: Box) => {
    const x = (box.left + box.right) / 2;
    const y = (box.top + box.bottom) / 2;
    const row = rowOf(y);
    const targets = rows.get(row) ?? [];
    const neighbors: Neighbor[] = [];
    targets.push({ x, y, box, neighbors });
    rows.set(row, targets);
    return neighbors;
  };
  const nearest = (box: Box) => {
    const x = (box.left + box.right) / 2;
    const y = (box.top + box.bottom) / 2;
    const row = rowOf(y);
    let distance = Infinity;
    let found: Target | undefined;
    for (let r = row - 1; r <= row + 1; r++) {
      const targets = rows.get(r);
      if (!targets) continue;
      for (const target of targets) {
        if (!clash(box, target.box)) continue;
        const d = (x - target.x) ** 2 + (y - target.y) ** 2;
        // At an exact midpoint, keep the same group when slots change the
        // order in which the two stars are placed.
        if (d < distance - TOUCH || (found && Math.abs(d - distance) <= TOUCH && target.x < found.x)) {
          distance = d;
          found = target;
        }
      }
    }
    return found;
  };
  const centerNeighbors = occupy(square(centerX, centerY));
  // Sideways only, and never past the middle of the gap to the next year.
  const maxShift = Math.max(0, pxPerYear / 2 - 1);
  const offsets = [0];
  for (let step = geometry.minGap; step <= maxShift; step += geometry.minGap) offsets.push(step, -step);

  const keyOf = (entry: { paper: T; relation: string; rank: number }) =>
    `${entry.relation}:${entry.paper.doi || entry.paper.id || entry.rank}`;
  const placed = [];
  if (ready) {
    // Stars that already have a place take it first, in rank order; the rest,
    // in rank order too, take what is left. Zooming in only moves the held
    // stars apart, so each finds its place free again, and a layout handed the
    // places it has just given out gives out the same ones.
    const order = interleave(only === 'citation' ? [] : mappableReferences, only === 'reference' ? [] : mappableCitations);
    const queue = slots
      ? [...order.filter(entry => slots.has(keyOf(entry))), ...order.filter(entry => !slots.has(keyOf(entry)))]
      : order;
    const crowded: Neighbor[] = [];
    for (const entry of queue) {
      const wantedX = xForYear(yearOf(entry.paper)!);
      const y = yForImpact(entry.paper.citationCount);
      // A place held from a roomier map is kept only while it stays this
      // side of the middle of the gap to the next year.
      const kept = slots?.get(keyOf(entry));
      const held = kept !== undefined && Math.abs(kept) <= maxShift ? kept : undefined;
      const offset = (held === undefined ? offsets : [held, ...offsets.filter(other => other !== held)])
        .find(candidate => wantedX + candidate - half >= 0 && wantedX + candidate + half <= width
          && !nearest(square(wantedX + candidate, y)));
      if (offset === undefined) {
        if (mostCited) crowded.push({ paper: entry.paper, relation: entry.relation, x: wantedX, y });
        continue;
      }
      const x = wantedX + offset;
      const neighbors = occupy(square(x, y));
      placed.push({ ...entry, x, y, offset, neighbors });
    }
    if (slots) {
      // Held places affect placement only. Keep label priority and keyboard
      // traversal in the same order before and after the new places settle.
      const side = { reference: 0, citation: 1 };
      placed.sort((a, b) => a.rank - b.rank || side[a.relation] - side[b.relation]);
    }
    // A later star may be closer than the one that first blocked this point.
    for (const point of crowded) {
      const group = nearest(square(point.x, point.y))?.neighbors ?? centerNeighbors;
      group.push(point);
    }
  }

  // Labels go where they fit: on the preferred side (away from the right
  // edge), else the other, else none until the node is hovered or focused.
  // A label never covers another node's target or another label.
  const flipAt = width - geometry.labelWidth - geometry.flipMargin;
  // The centre's chip is placed first, so no star's label lands on it.
  const preferredChipSide = centerX > width - geometry.chipFlipAt ? 'left' : 'right';
  const chipBox = (side: string) => {
    const left = side === 'right' ? centerX + geometry.chipGap : centerX - geometry.chipGap - geometry.chipWidth;
    return { left, right: left + geometry.chipWidth, top: centerY - half, bottom: centerY + half };
  };
  const chipSide = mostCited ? [preferredChipSide, preferredChipSide === 'right' ? 'left' : 'right'].find(side => {
    const box = chipBox(side);
    return box.left >= plot.left && box.right <= width && !nearest(box);
  }) : preferredChipSide;
  if (chipSide) occupy(chipBox(chipSide));
  const labelBox = (node: { x: number; y: number }, side: string) => {
    const labelHalf = mostCited ? half : geometry.labelHeight / 2;
    const top = node.y - labelHalf;
    const bottom = node.y + labelHalf;
    return side === 'right'
      ? { left: node.x + half, right: node.x + half + geometry.labelWidth, top, bottom }
      : { left: node.x - half - geometry.labelWidth, right: node.x - half, top, bottom };
  };
  const labelFits = (box: Box) => box.left >= 0 && box.right <= width && !nearest(box);

  const counters = { reference: 0, citation: 0 };
  const nodes = placed.map((node) => {
    const preferred = node.x > flipAt ? 'left' : 'right';
    const other = preferred === 'right' ? 'left' : 'right';
    const side = [preferred, other].find(s => labelFits(labelBox(node, s)));
    if (side) occupy(labelBox(node, side));
    // On desktop, reveal the rest with the sixth star regardless of page size.
    const index = mostCited ? Math.min(5, counters[node.relation]) : counters[node.relation];
    counters[node.relation] += 1;
    return {
      key: keyOf(node),
      paper: node.paper,
      relation: node.relation,
      x: node.x,
      y: node.y,
      offset: node.offset,
      side: side ?? preferred,
      labelHidden: !side,
      neighbors: node.neighbors,
      delay: (mostCited ? 0 : geometry.nodeDelayBase) + index * geometry.nodeDelayStep,
      edgeDelay: (mostCited ? 0 : geometry.edgeDelayBase) + index * geometry.edgeDelayStep,
    };
  });

  // Every paper the scales were drawn for, as fractions of the plot (left to
  // right, top to bottom): the timeline under the desktop map, and what its
  // "References" and "Citations" jumps frame. The centre comes last and only
  // with the coordinates it has.
  const overview = [];
  if (ready && mostCited) {
    const fractionOf = (paper: T & { citationCount: number }) => ({
      x: (yearOf(paper)! - first) / (last - first),
      y: 1 - impactFraction(paper.citationCount),
    });
    for (const relation of ['reference', 'citation'] as const) {
      for (const paper of relation === 'reference' ? mappableReferences : mappableCitations) {
        overview.push({ relation, paper, ...fractionOf(paper) });
      }
    }
    if (centerYear && centerImpactKnown) overview.push({ relation: 'center' as const, paper: center, ...fractionOf(center) });
  }

  return {
    ready,
    centerX,
    centerY,
    centerNeighbors,
    chipSide,
    plot,
    ticks,
    yearTicks,
    nodes,
    overview,
    years: { first, last },
    reserve,
  };
}

export function nearestCitationLink<N extends { key: string; x: number; y: number }>(
  nodes: N[],
  center: { x: number; y: number },
  point: { x: number; y: number },
  reach = 20,
) {
  let nearest: string | null = null;
  let best = reach;
  for (const node of nodes) {
    const dx = node.x - center.x;
    const dy = node.y - center.y;
    const length = dx * dx + dy * dy;
    const t = length ? Math.min(1, Math.max(0, ((point.x - center.x) * dx + (point.y - center.y) * dy) / length)) : 0;
    const distance = Math.hypot(point.x - (center.x + t * dx), point.y - (center.y + t * dy));
    if (distance <= best) {
      best = distance;
      nearest = node.key;
    }
  }
  return nearest;
}
