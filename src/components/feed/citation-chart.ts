import type { Paper } from '../../models/paper.ts';
import { buildCitationMapLayout, CITATION_MAP_GEOMETRY, isMappableCitationPaper } from '../../utils/citation-map.ts';

type ChartLayout = ReturnType<typeof buildCitationMapLayout>;
type Point = { x: number; y: number };

/** Only years that have coordinates can claim a column. The centre has its own
 * year line even when its citation count is unavailable. */
export function publicationYears(center: Partial<Paper>, references: Paper[], citations: Paper[]) {
  const values = new Set<number>();
  if (center.year && Number.isFinite(center.year) && center.year > 0) values.add(center.year);
  for (const paper of [...references, ...citations]) {
    if (paper.year && isMappableCitationPaper(paper)) values.add(paper.year);
  }
  return [...values].sort((a, b) => a - b);
}

/** For the compressed axis, pass ordinal positions to the same collision and
 * log-scale layout as the proportional axis. Return the original records:
 * selection, menus and export always operate on actual publication dates. */
export function citationChart(input: Parameters<typeof buildCitationMapLayout>[0], years: number[] | null): ChartLayout {
  if (!input || !years) return buildCitationMapLayout(input);
  const columns = new Map(years.map((year, i) => [year, i + 1]));
  const project = (record: Partial<Paper>) => ({
    record, id: record.id, doi: record.doi,
    year: record.year ? columns.get(record.year) : undefined,
    citationCount: record.citationCount, citationCountKnown: record.citationCountKnown,
  });
  const layout = buildCitationMapLayout({
    ...input,
    center: input.center ? project(input.center) : null,
    references: input.references?.map(project),
    citations: input.citations?.map(project),
    geometry: { ...CITATION_MAP_GEOMETRY, minYearSpan: 1 },
  });
  const restore = <T extends { paper: ReturnType<typeof project> }>(item: T) => ({ ...item, paper: item.paper.record });
  const yearTicks = layout.yearTicks.filter(tick => typeof tick.year === 'string');
  if (layout.ready) {
    // Keep the focus year and both ends legible even when the intermediate
    // years have to be skipped on a narrow axis.
    const step = (layout.plot.right - layout.plot.left - CITATION_MAP_GEOMETRY.minGap / 2) / years.length;
    const occupied = new Set<number>();
    const focus = columns.get(input.center?.year ?? 0);
    for (const column of [focus, 1, years.length, ...columns.values()]) {
      if (!column || occupied.has(column)) continue;
      const x = layout.plot.right - (years.length - column + .5) * step;
      if (yearTicks.some(tick => Math.abs(tick.x - x) < CITATION_MAP_GEOMETRY.minYearTickGap)) continue;
      yearTicks.push({ year: years[column - 1], x });
      occupied.add(column);
    }
    yearTicks.sort((a, b) => a.x - b.x);
  }
  return {
    ...layout,
    nodes: layout.nodes.map(node => ({ ...restore(node), neighbors: node.neighbors.map(restore) })),
    centerNeighbors: layout.centerNeighbors.map(restore),
    overview: layout.overview.map(restore),
    yearTicks,
  };
}

interface Label extends Point {
  width: number;
  compact: boolean;
  side: 'left' | 'right' | 'center';
}

/** Retain the main title when the full title has a long subtitle. The complete
 * record stays in the index, tooltip and accessible button name. */
export function citationTitle(title = '') {
  const separator = title.indexOf(': ');
  return title.length > 24 && separator >= 4 ? title.slice(0, separator) : title;
}

/** Claim targets before text. A dense graph can drop a subtitle or a label
 * without moving the data or covering a neighbour's 24 px button. */
export function citationLabels(layout: ChartLayout, width: number, height: number) {
  const labels = new Map<string, Label>();
  if (!layout.ready) return labels;
  const { centerX, centerY, plot } = layout;
  const taken: { left: number; top: number; right: number; bottom: number }[] = [];
  const reserve = (x: number, y: number) => taken.push({ left: x - 13, top: y - 13, right: x + 13, bottom: y + 13 });
  reserve(centerX, centerY);
  for (const node of layout.nodes) reserve(node.x, node.y);
  const place = (key: string, point: Point, length: number, compact: boolean) => {
    const h = key === 'overlap' ? 28 : compact ? 22 : 40;
    const { x, y } = point;
    const outward = x < centerX ? 'left' : 'right';
    const beside = (side: 'left' | 'right') => ({ x: side === 'left' ? x - length - 14 : x + 14, y: y - h / 2, side });
    const across = (top: number) => ({
      x: Math.max(plot.left + 4, Math.min(width - length - 4, x - length / 2)), y: top, side: 'center' as const,
    });
    const above = across(y - h - 17);
    const below = across(y + 17);
    const near = beside(outward);
    const far = beside(outward === 'left' ? 'right' : 'left');
    const choices = key === 'center' ? [above, below, near, far]
      : [near, { ...near, y: near.y - 10 }, { ...near, y: near.y + 10 },
        y < centerY ? above : below, far, y < centerY ? below : above];
    for (const choice of choices) {
      const left = Math.round(choice.x);
      const top = Math.round(choice.y);
      const right = left + length;
      const bottom = top + h;
      if (left < plot.left || right > width - 3 || top < 3 || bottom > height - 3) continue;
      if (taken.some(box => right > box.left && left < box.right && bottom > box.top && top < box.bottom)) continue;
      taken.push({ left: left - 3, right: right + 3, top: top - 3, bottom: bottom + 3 });
      labels.set(key, { x: left, y: top, side: choice.side, width: length, compact });
      return true;
    }
    return false;
  };
  const center = { x: centerX, y: centerY };
  const dense = layout.nodes.length > 24;
  if (dense || !place('center', center, 132, false)) place('center', center, 86, true);
  // Coincident papers have a separate target beside the centre. If the
  // chart cannot fit it safely the map key carries the same control.
  if (layout.centerNeighbors.length) {
    const digits = String(layout.centerNeighbors.length).length;
    place('overlap', center, 20 + 8 * digits, true);
  }
  const limit = Math.max(124, Math.min(196, Math.round(width / 5)));
  const compactWidth = width < 480 ? 88 : 108;
  for (const node of layout.nodes) {
    if (node.neighbors.length) continue;
    // Fit a readable title against the outer margin before trying the side
    // that carries the connections back to the central paper.
    const room = Math.floor(node.x < centerX ? node.x - plot.left - 14 : width - node.x - 17);
    const length = Math.min(limit, room >= 116 ? room : limit, Math.max(116, citationTitle(node.paper.title).length * 7 + 16));
    if (dense || !place(node.key, node, length, false)) place(node.key, node, compactWidth, true);
  }
  return labels;
}

/** Give papers published in the same year distinct arcs. The arrow sits
 * halfway along the curve and always points from the citer to the cited work. */
export function citationArcs({ nodes, centerX, centerY, plot }: ChartLayout) {
  const columns = new Map<string, ChartLayout['nodes']>();
  const paths = new Map<string, { path: string; arrow?: string }>();
  // Index the same segments used for picking. A pointer move only needs
  // segments within reach of its cell, even on a zoomed plot.
  const reach = 20;
  const cell = (value: number) => Math.floor(value / 48);
  const cells = new Map<string, { key: string; a: Point; b: Point }[]>();
  for (const node of nodes) {
    const key = `${node.paper.year}:${node.y < centerY}`;
    const column = columns.get(key) ?? [];
    column.push(node);
    columns.set(key, column);
  }
  for (const column of columns.values()) {
    column.sort((a, b) => Math.abs(a.y - centerY) - Math.abs(b.y - centerY));
    for (const [index, node] of column.entries()) {
      const dx = node.x - centerX;
      const dy = node.y - centerY;
      const spread = column.length === 1 ? .8 : .97 - .94 * index / (column.length - 1);
      const bend = Math.sign(dx || 1) * Math.min(110, Math.abs(dy) * .42);
      const cx = Math.abs(dx) > 24 ? centerX + dx * spread
        : centerX + (centerX + bend > plot.right ? -bend : bend);
      const cy = centerY + dy * .24;
      const x = (centerX + 2 * cx + node.x) / 4;
      const y = (centerY + 2 * cy + node.y) / 4;
      const angle = Math.atan2(dy, dx) * 180 / Math.PI + (node.relation === 'reference' ? 0 : 180);
      // Approximate the curve once per layout, within half a pixel of the
      // quadratic at every midpoint. Pointer moves only test line segments.
      const bendX = centerX - 2 * cx + node.x;
      const bendY = centerY - 2 * cy + node.y;
      const steps = Math.max(1, Math.ceil(Math.sqrt(Math.hypot(bendX, bendY) / 2)));
      const points = Array.from({ length: steps + 1 }, (_, step) => {
        const t = step / steps;
        return { x: centerX + t * (dx - (1 - t) * bendX), y: centerY + t * (dy - (1 - t) * bendY) };
      });
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const segment = { key: node.key, a, b };
        for (let col = cell(Math.min(a.x, b.x) - reach); col <= cell(Math.max(a.x, b.x) + reach); col++) {
          for (let row = cell(Math.min(a.y, b.y) - reach); row <= cell(Math.max(a.y, b.y) + reach); row++) {
            const id = col + ':' + row;
            if (!cells.has(id)) cells.set(id, []);
            cells.get(id)?.push(segment);
          }
        }
      }
      paths.set(node.key, {
        path: `M${centerX},${centerY} Q${cx},${cy} ${node.x},${node.y}`,
        arrow: Math.hypot(dx, dy) >= 60 ? `translate(${x} ${y}) rotate(${angle})` : undefined,
      });
    }
  }
  function nearest(point: Point) {
    let best = reach * reach;
    let nearest: string | null = null;
    const segments = cells.get(cell(point.x) + ':' + cell(point.y));
    for (const { key, a: { x, y }, b } of segments ?? []) {
      const dx = b.x - x;
      const dy = b.y - y;
      const length = dx * dx + dy * dy;
      const t = length ? Math.min(1, Math.max(0, ((point.x - x) * dx + (point.y - y) * dy) / length)) : 0;
      const distance = (point.x - x - t * dx) ** 2 + (point.y - y - t * dy) ** 2;
      if (distance <= best) {
        best = distance;
        nearest = key;
      }
    }
    return nearest;
  }
  return { paths, nearest };
}
