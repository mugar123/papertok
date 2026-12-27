import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CITATION_MAP_GEOMETRY,
  DESKTOP_CITATION_MAP,
  buildCitationMapLayout,
  citationMapFrame,
  citationMapScrollFor,
  citationMapSpan,
  citationMapTravel,
  citationMapWindow,
  citationMapZoomToWindow,
  citationTimelineZone,
  clampCitationMapView,
  heldCitationMapSlots,
  formatCitationTick,
  isMappableCitationPaper,
  nearestCitationLink,
} from './citation-map.ts';

function paper(overrides: Partial<import('../models/paper.ts').Paper> = {}) {
  return {
    id: overrides.id || `paper-${overrides.year || 2000}-${overrides.citationCount ?? 0}`,
    title: 'A paper',
    year: 2010,
    citationCount: 100,
    citationCountKnown: true,
    ...overrides,
  };
}

function series<T>(count: number, build: (index: number) => T) {
  return Array.from({ length: count }, (_, index) => build(index));
}

const BOX = { width: 682, height: 396 };

function layout(overrides: Partial<Parameters<typeof buildCitationMapLayout>[0]> = {}) {
  return buildCitationMapLayout({
    ...BOX,
    center: paper({ id: 'center', year: 2017, citationCount: 131204 }),
    references: [],
    citations: [],
    ...overrides,
  });
}

const half = CITATION_MAP_GEOMETRY.minGap / 2;
const square = (node: { x: number; y: number }) => ({ left: node.x - half, right: node.x + half, top: node.y - half, bottom: node.y + half });
// Sharing a pixel, not a rounding error: neighbours stand exactly a target apart.
const overlaps = (a: ReturnType<typeof square>, b: ReturnType<typeof square>) => a.left < b.right - 1e-6 && b.left < a.right - 1e-6
  && a.top < b.bottom - 1e-6 && b.top < a.bottom - 1e-6;

function assertNoSharedTargets(result: ReturnType<typeof layout>) {
  const boxes = result.nodes.map(square);
  boxes.push(square({ x: result.centerX, y: result.centerY }));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      assert.equal(overlaps(boxes[i], boxes[j]), false, `targets ${i} and ${j} share pixels`);
    }
  }
}

test('a paper is mappable only when both of its coordinates are known', () => {
  assert.equal(isMappableCitationPaper(paper()), true);
  // A count of zero is a measurement; an unknown count is not, and the
  // citation axis cannot place what nobody counted.
  assert.equal(isMappableCitationPaper(paper({ citationCount: 0 })), true);
  assert.equal(isMappableCitationPaper(paper({ citationCountKnown: false })), false);
  assert.equal(isMappableCitationPaper(paper({ citationCount: undefined })), false);
  assert.equal(isMappableCitationPaper(paper({ citationCount: Number.NaN })), false);
  assert.equal(isMappableCitationPaper(paper({ year: undefined })), false);
  assert.equal(isMappableCitationPaper(paper({ year: Number.NaN })), false);
  assert.equal(isMappableCitationPaper(null), false);
});

test('the layout waits for a measured box instead of dividing by zero', () => {
  const pending = layout({ width: 0, height: 0, references: [paper()] });
  assert.equal(pending.ready, false);
  assert.equal(pending.nodes.length, 0);
  assert.ok(Number.isFinite(pending.centerX));
  assert.ok(Number.isFinite(pending.centerY));
});

test('time runs left to right and citations run bottom to top', () => {
  const result = layout({
    references: [
      paper({ id: 'old', year: 2001, citationCount: 50 }),
      paper({ id: 'newer', year: 2012, citationCount: 50 }),
    ],
    citations: [
      paper({ id: 'quiet', year: 2020, citationCount: 10 }),
      paper({ id: 'loud', year: 2021, citationCount: 10000 }),
    ],
  });
  const at = (id: string) => result.nodes.find(node => node.paper.id === id)!;
  assert.ok(at('old').x < at('newer').x, 'an older paper stands further left');
  assert.ok(at('newer').x < result.centerX, 'a paper from before the centre stands to its left');
  assert.ok(at('quiet').x > result.centerX, 'a paper from after the centre stands to its right');
  assert.ok(at('loud').y < at('quiet').y, 'a more cited paper stands higher');
});

test('a node is never moved up or down to make room: its height is its count', () => {
  // Five papers from one year with one count all want the same spot.
  const crowd = series(5, index => paper({ id: `same-${index}`, year: 2015, citationCount: 300 }));
  const result = layout({ references: crowd });
  const heights = new Set(result.nodes.map(node => Math.round(node.y * 1000)));
  assert.equal(heights.size, 1, 'every placed node keeps the height of its own count');
  assertNoSharedTargets(result);
});

test('papers that want the same spot spread sideways, within their own year', () => {
  const crowd = series(4, index => paper({ id: `same-${index}`, year: 2015, citationCount: 300 }));
  const result = layout({ references: crowd });
  const neighbour = layout({ references: [paper({ id: 'a', year: 2015, citationCount: 300 }), paper({ id: 'b', year: 2016, citationCount: 300 })] });
  const [first, next] = neighbour.nodes.map(node => node.x).sort((p, q) => p - q);
  const pxPerYear = next - first;
  for (const node of result.nodes) {
    assert.ok(Math.abs(node.x - first) < pxPerYear / 2, 'a spread node stays within half a year of its own');
  }
});

test('no two targets ever share a pixel, the centre mark included', () => {
  const references = series(30, index => paper({ id: `r-${index}`, year: 2000 + (index % 8), citationCount: 10 ** (1 + (index % 4)) }));
  const citations = series(30, index => paper({ id: `c-${index}`, year: 2018 + (index % 6), citationCount: 10 ** (index % 3) }));
  assertNoSharedTargets(layout({ references, citations }));
  assertNoSharedTargets(layout({ width: 360, height: 300, references, citations }));
});

test('crowding drops nodes into the list rather than shrinking their targets', () => {
  const crowd = series(40, index => paper({ id: `same-${index}`, year: 2015, citationCount: 300 }));
  const result = layout({ references: crowd });
  assert.ok(result.nodes.length < 40, 'a single crowded spot cannot hold forty targets');
});

test('a crowded map keeps the leading papers of both neighbourhoods', () => {
  // Both ranked lists want the same spot; the first of each must survive.
  const references = series(20, index => paper({ id: `r-${index}`, year: 2017, citationCount: 300 }));
  const citations = series(20, index => paper({ id: `c-${index}`, year: 2017, citationCount: 300 }));
  const result = layout({ references, citations, center: paper({ id: 'center', year: 2010, citationCount: 5 }) });
  const ids = result.nodes.map(node => node.paper.id);
  assert.ok(ids.includes('r-0'), 'the most cited reference is drawn');
  assert.ok(ids.includes('c-0'), 'the most recent citation is drawn');
});

test('every node and the centre stay inside the plot', () => {
  const result = layout({
    references: series(8, index => paper({ id: `r-${index}`, year: 1990 + index * 3, citationCount: 10 ** index })),
    citations: series(8, index => paper({ id: `c-${index}`, year: 2018 + index, citationCount: index * 5 })),
  });
  for (const node of [...result.nodes, { x: result.centerX, y: result.centerY }]) {
    assert.ok(node.x - half >= 0 && node.x + half <= BOX.width, 'inside horizontally');
    assert.ok(node.y >= result.plot.top && node.y <= result.plot.bottom, 'inside vertically');
  }
});

test('a neighbourhood with one citation count does not collapse onto the floor or ceiling', () => {
  const result = layout({
    center: paper({ id: 'center', year: 2017, citationCount: 40 }),
    references: [paper({ id: 'a', year: 2010, citationCount: 40 })],
  });
  const node = result.nodes[0];
  assert.ok(node.y > result.plot.top && node.y < result.plot.bottom, 'the shared count sits inside the scale');
});

test('citation ticks are powers of ten, larger ones higher, inside the plot', () => {
  const result = layout({
    references: [paper({ id: 'a', citationCount: 3 }), paper({ id: 'b', citationCount: 40000 })],
  });
  assert.ok(result.ticks.length >= 2);
  for (const tick of result.ticks) {
    assert.equal(Math.log10(tick.value) % 1, 0, `${tick.value} is a power of ten`);
    assert.ok(tick.y >= result.plot.top && tick.y <= result.plot.bottom);
  }
  const ys = result.ticks.map(tick => tick.y);
  assert.deepEqual([...ys].sort((p, q) => q - p), ys, 'larger values sit higher');
});

test('year ticks are round years, far enough apart to read', () => {
  const result = layout({
    references: [paper({ id: 'a', year: 1975 })],
    citations: [paper({ id: 'b', year: 2024 })],
  });
  assert.ok(result.yearTicks.length >= 2);
  for (let index = 1; index < result.yearTicks.length; index += 1) {
    const gap = result.yearTicks[index].x - result.yearTicks[index - 1].x;
    assert.ok(gap >= CITATION_MAP_GEOMETRY.minYearTickGap, 'labels do not crowd');
  }
});

test('tick labels stay short at every scale', () => {
  assert.equal(formatCitationTick(1), '1');
  assert.equal(formatCitationTick(1000), '1K');
  assert.equal(formatCitationTick(10000), '10K');
  assert.equal(formatCitationTick(1000000), '1M');
});

test('a label near the right edge sits on the other side of its node', () => {
  const result = layout({ citations: [paper({ id: 'late', year: 2030, citationCount: 100 })] });
  const node = result.nodes[0];
  assert.ok(node.x > BOX.width - CITATION_MAP_GEOMETRY.labelWidth - CITATION_MAP_GEOMETRY.flipMargin);
  assert.equal(node.side, 'left');
});

test('a label with no free room waits for hover or focus instead of covering another node', () => {
  const crowd = series(6, index => paper({ id: `same-${index}`, year: 2015, citationCount: 300 }));
  const result = layout({ references: crowd });
  const labelBox = (node: ReturnType<typeof layout>['nodes'][number]) => {
    const top = node.y - CITATION_MAP_GEOMETRY.labelHeight / 2;
    const bottom = node.y + CITATION_MAP_GEOMETRY.labelHeight / 2;
    return node.side === 'right'
      ? { left: node.x + half, right: node.x + half + CITATION_MAP_GEOMETRY.labelWidth, top, bottom }
      : { left: node.x - half - CITATION_MAP_GEOMETRY.labelWidth, right: node.x - half, top, bottom };
  };
  for (const node of result.nodes.filter(entry => !entry.labelHidden)) {
    for (const other of result.nodes) {
      if (other !== node) assert.equal(overlaps(labelBox(node), square(other)), false, 'a shown label covers no target');
    }
  }
  assert.ok(result.nodes.some(node => node.labelHidden), 'the crowd leaves some labels for hover');
});

test('the centre keeps its own spot; a neighbour that wants it is moved aside', () => {
  const result = layout({
    center: paper({ id: 'center', year: 2017, citationCount: 1000 }),
    references: [paper({ id: 'r', year: 2017, citationCount: 1000 })],
  });
  const node = result.nodes[0];
  assert.equal(Math.round(node.y), Math.round(result.centerY), 'same count, same height');
  assert.notEqual(Math.round(node.x), Math.round(result.centerX), 'moved sideways, not onto the centre');
});

test('a centre with an unknown citation count stands mid-height rather than at an invented count', () => {
  const result = layout({
    center: paper({ id: 'center', year: 2017, citationCountKnown: false }),
    references: [paper({ id: 'r', year: 2010, citationCount: 10 })],
  });
  assert.equal(result.centerY, BOX.height / 2);
});

test('the stagger restarts for each neighbourhood so a full map does not queue up', () => {
  const result = layout({
    width: 2400, height: 900,
    references: series(8, index => paper({ id: `r-${index}`, year: 2000 + index, citationCount: 10 + index * 100 })),
    citations: series(8, index => paper({ id: `c-${index}`, year: 2018 + index, citationCount: 10 + index * 100 })),
  });
  const first = (relation: 'reference' | 'citation') => result.nodes.find(node => node.relation === relation)!;
  const last = result.nodes.filter(node => node.relation === 'citation').at(-1)!;
  assert.equal(last.delay, 388);
  assert.equal(last.edgeDelay, 272);
  assert.equal(first('reference').delay, CITATION_MAP_GEOMETRY.nodeDelayBase);
  assert.equal(first('citation').delay, CITATION_MAP_GEOMETRY.nodeDelayBase);
});

test('an empty neighbourhood still draws the centre', () => {
  const result = layout();
  assert.equal(result.ready, true);
  assert.equal(result.nodes.length, 0);
  assert.ok(Number.isFinite(result.centerX) && Number.isFinite(result.centerY));
});

test('a narrow neighbourhood gets the 2 and 5 steps, so the scale has more than one mark', () => {
  const result = layout({
    center: paper({ id: 'center', year: 2017, citationCount: 900 }),
    references: [paper({ id: 'a', year: 2010, citationCount: 700 }), paper({ id: 'b', year: 2012, citationCount: 1500 })],
  });
  assert.ok(result.ticks.length >= 2, 'more than one mark');
  for (const tick of result.ticks) {
    const lead = tick.value / 10 ** Math.floor(Math.log10(tick.value));
    assert.ok([1, 2, 5].includes(lead), `${tick.value} is a 1, 2 or 5 step`);
  }
});

test('a star at the first year or the top count stays clear of the scale beside and above the plot', () => {
  const result = layout({
    references: [paper({ id: 'oldest', year: 1950, citationCount: 90000 })],
  });
  const node = result.nodes.find(entry => entry.paper.id === 'oldest');
  assert.ok(node, 'the oldest, most cited paper is drawn');
  assert.ok(node.x - half >= result.plot.left, 'its target starts inside the plot, not on the scale labels');
  assert.ok(node.y - half >= result.plot.top, 'its target starts below the scale name');
});

test('no star label lands on the centre chip', () => {
  const geometry = CITATION_MAP_GEOMETRY;
  const result = layout({
    // Just left of the centre at its count: a label on its right would run
    // into the chip, which stands right of the mark here.
    citations: [paper({ id: 'beside', year: 2016, citationCount: 131204 })],
  });
  assert.equal(result.chipSide, 'right');
  const chipLeft = result.centerX + geometry.chipGap;
  const chip = {
    left: chipLeft,
    right: chipLeft + geometry.chipWidth,
    top: result.centerY - geometry.chipHeight / 2,
    bottom: result.centerY + geometry.chipHeight / 2,
  };
  for (const node of result.nodes.filter(entry => !entry.labelHidden)) {
    const top = node.y - geometry.labelHeight / 2;
    const bottom = node.y + geometry.labelHeight / 2;
    const label = node.side === 'right'
      ? { left: node.x + half, right: node.x + half + geometry.labelWidth, top, bottom }
      : { left: node.x - half - geometry.labelWidth, right: node.x - half, top, bottom };
    assert.ok(!overlaps(label, chip), `${node.paper.id}'s label covers the chip`);
  }
});

test('a press picks the nearest link, not the one drawn last, and nothing out of reach', () => {
  const center = { x: 100, y: 100 };
  const nodes = [
    { key: 'upper', x: 300, y: 90 },
    { key: 'lower', x: 300, y: 110 },
  ];
  assert.equal(nearestCitationLink(nodes, center, { x: 250, y: 94 }), 'upper');
  assert.equal(nearestCitationLink(nodes, center, { x: 250, y: 106 }), 'lower');
  assert.equal(nearestCitationLink(nodes, center, { x: 250, y: 150 }), null);
  assert.equal(nearestCitationLink(nodes, center, { x: 320, y: 110 }), 'lower', 'past the star the distance is to the star');
  assert.equal(nearestCitationLink(nodes, center, { x: 330, y: 110 }), null);
});

test('a fitted desktop map draws every measured paper that fits without changing list order', () => {
  const group = (prefix: string) => [
    paper({ id: prefix + '-unknown', citationCount: 10000, citationCountKnown: false }),
    paper({ id: prefix + '-undated', citationCount: 20000, year: undefined }),
    ...series(12, i => paper({ id: prefix + i, citationCount: i, year: (prefix === 'r' ? 1980 : 2010) + i })),
  ];
  const references = group('r');
  const citations = group('c');
  const result = layout({ width: 2000, height: 800, references, citations, mostCited: true });
  for (const [relation, prefix] of [['reference', 'r'], ['citation', 'c']]) {
    assert.deepEqual(result.nodes.filter(node => node.relation === relation).map(node => node.paper.id),
      series(12, i => prefix + (11 - i)));
  }
  assert.deepEqual(citations.map(p => p.id), group('c').map(p => p.id));
  assertNoSharedTargets(result);
});

test('a desktop centre with missing metadata stays outside the measured years and citation counts', () => {
  const result = layout({ mostCited: true, center: paper({ year: undefined, citationCountKnown: false }), citations: [paper()] });
  assert.equal(result.yearTicks.find(tick => tick.year === 'Year unknown')?.x, result.centerX);
  assert.equal(result.ticks.find(tick => tick.label === 'Unknown')?.y, result.centerY);
  assert.ok(result.centerX > result.nodes[0].x && result.centerY > result.nodes[0].y);
});

test('an unmeasured desktop neighbourhood shows only the unknown axes', () => {
  const unknown = paper({ year: undefined, citationCountKnown: false });
  const result = layout({ mostCited: true, center: unknown, citations: [unknown] });
  assert.deepEqual(result.yearTicks.map(tick => tick.year), ['Year unknown']);
  assert.deepEqual(result.ticks.map(tick => tick.label), ['Unknown']);
});

test('a narrow desktop map can place a most-cited paper beside a centre with the same date and count', () => {
  const result = layout({ width: 300, mostCited: true, center: paper(),
    citations: series(8, i => paper({ id: 'neighbour-' + i })) });
  assert.ok(result.nodes.length > 0);
  assertNoSharedTargets(result);
});

// ── The zoomed desktop map ──

const crowd = () => ({
  references: series(30, i => paper({ id: 'r' + i, citationCount: 40 + i * 37, year: 2004 + (i % 9) })),
  citations: series(30, i => paper({ id: 'c' + i, citationCount: 1 + (i % 6), year: 2018 + (i % 2) })),
});

// Forty a side over five or six years: most of them only fit once the map is zoomed.
const dense = () => ({
  center: paper({ id: 'center', year: 2024, citationCount: 54 }),
  references: series(40, i => paper({ id: 'r' + i, year: 2016 + (i % 6), citationCount: 30 + ((i * 7919) % 5000) })),
  citations: series(40, i => paper({ id: 'c' + i, year: 2021 + (i % 5), citationCount: 1 + ((i * 31) % 40) })),
});

type Layout = ReturnType<typeof layout>;
const offsetsOf = (result: Layout) => new Map(result.nodes.map(node => [node.key, node.offset]));

function represented(result: Layout) {
  return [...result.centerNeighbors, ...result.nodes.flatMap(node => [node, ...node.neighbors])]
    .map(entry => [entry.relation, entry.paper.id]).sort();
}

test('the fitted map represents all measured papers once and zoom separates crowded groups', () => {
  const papers = crowd();
  const fitted = layout({ width: 1200, height: 700, mostCited: true, ...papers });
  const expected = [
    ...papers.references.map(item => ['reference', item.id]),
    ...papers.citations.map(item => ['citation', item.id]),
  ].sort();
  assert.deepEqual(represented(fitted), expected);
  assert.ok(fitted.nodes.some(node => node.neighbors.length));
  assertNoSharedTargets(fitted);
  const grown = layout({ width: 3600, height: 2100, mostCited: true, slots: offsetsOf(fitted), ...papers });
  assert.deepEqual(represented(grown), expected);
  assert.deepEqual(grown.years, fitted.years);
  assert.deepEqual(grown.overview, fitted.overview);
  assert.ok(grown.nodes.length > fitted.nodes.length);
  assertNoSharedTargets(grown);
});

test('a paper on the centre and two crowded stars keep their own coordinates and relation', () => {
  const references = [
    paper({ id: 'same', year: 2017, citationCount: 131204 }),
    paper({ id: 'low', year: 1990, citationCount: 2 }),
    paper({ id: 'missing-year', year: undefined }),
  ];
  const citations = [
    paper({ id: 'close', year: 1990, citationCount: 3 }),
    paper({ id: 'missing-count', year: 1990, citationCountKnown: false }),
  ];
  const result = layout({ width: 375, height: 320, mostCited: true, references, citations });
  assert.deepEqual(result.centerNeighbors, [
    { paper: references[0], relation: 'reference', x: result.centerX, y: result.centerY },
  ]);
  assert.equal(result.nodes.length, 1);
  const [node] = result.nodes;
  assert.equal(node.paper.id, 'close');
  assert.equal(node.neighbors.length, 1);
  assert.equal(node.neighbors[0].paper, references[1]);
  assert.equal(node.neighbors[0].relation, 'reference');
  assert.equal(node.neighbors[0].x, node.x);
  assert.ok(node.neighbors[0].y > node.y, 'a lower count stays lower even inside a group');
  assertNoSharedTargets(result);
});

test('a crowded point joins the nearest star even when that star is placed later', () => {
  const references = [2000, 2002, 2003].map(year => paper({ year }));
  const result = layout({ mostCited: true, width: 342, center: paper({ year: 2025, citationCount: 1000 }), references });
  assert.equal(result.nodes.length, 2);
  assert.equal(result.nodes[0].neighbors.length, 0);
  assert.equal(result.nodes[1].paper, references[2]);
  assert.equal(result.nodes[1].neighbors[0].paper, references[1]);
  assertNoSharedTargets(result);
});

test('desktop zero has its own measured axis position below one and above unknown', () => {
  const result = layout({ mostCited: true, center: paper({ citationCountKnown: false }),
    citations: [paper({ id: 'zero', year: 2020, citationCount: 0 }), paper({ id: 'one', year: 2023, citationCount: 1 })] });
  const zero = result.nodes.find(node => node.paper.id === 'zero')!;
  const one = result.nodes.find(node => node.paper.id === 'one')!;
  assert.ok(one.y < zero.y && zero.y < result.centerY);
  assert.equal(result.ticks.find(tick => tick.label === '0')?.y, zero.y);
  assert.equal(result.ticks.find(tick => tick.label === '1')?.y, one.y);
  assert.equal(result.ticks.find(tick => tick.label === 'Unknown')?.y, result.centerY);
  assertNoSharedTargets(result);
});

test('the last paper on a long map enters with the first group', () => {
  const references = series(50, i => paper({ id: 'r' + i, citationCount: i, year: 1960 + i }));
  const result = layout({ width: 2500, height: 700, mostCited: true, references });
  assert.equal(result.nodes.length, references.length);
  assert.ok(result.nodes.every(node => node.delay <= 120 && node.edgeDelay <= 120));
});

test('a star keeps the sideways place it took on the fitted map when the map is zoomed', () => {
  const fitted = layout({ width: 1200, height: 700, mostCited: true, ...crowd() });
  const shifted = fitted.nodes.filter(node => node.offset !== 0);
  assert.ok(shifted.length > 0, 'the fixture crowds at least one year');
  const zoomed = layout({ width: 2400, height: 1400, mostCited: true, slots: offsetsOf(fitted), ...crowd() });
  for (const node of fitted.nodes) {
    assert.equal(zoomed.nodes.find(other => other.key === node.key)?.offset, node.offset, node.key);
  }
  assertNoSharedTargets(zoomed);
  const free = layout({ width: 2400, height: 1400, mostCited: true, ...crowd() });
  assert.ok(shifted.some(node => free.nodes.find(other => other.key === node.key)?.offset !== node.offset),
    'without its place, a star goes back to its year as soon as there is room');
});

test('a zoom keeps keyboard order and group membership stable when new positions settle', () => {
  const papers = {
    mostCited: true,
    center: paper({ year: 2024, citationCount: 1000 }),
    references: [1990, 1992, 1994, 1993].map(year => paper({ year })),
  };
  const fitted = layout({ ...papers, width: 362 });
  assert.equal(fitted.nodes.length, 2);
  // 1992 now fits. The last paper is equally close to 1992 and 1994.
  const expanded = layout({ ...papers, width: 572, slots: offsetsOf(fitted) });
  const settled = layout({ ...papers, width: 572, slots: offsetsOf(expanded) });
  assert.equal(expanded.nodes.length, 3);
  assert.deepEqual(settled.nodes, expanded.nodes);
});

test('a layout handed the places it has just given out gives out the same ones', () => {
  // The sheet stores each zoomed layout's places and lays the map out again
  // with them; a second layout that differed would make it lay out forever.
  const fitted = layout({ width: 1200, height: 700, mostCited: true, ...dense() });
  for (const zoom of [1.3, 2, 3.7, 8]) {
    const size = { width: Math.round(1200 * zoom), height: Math.round(700 * zoom), mostCited: true, ...dense() };
    const first = layout({ ...size, slots: offsetsOf(fitted) });
    const held = heldCitationMapSlots(offsetsOf(fitted), first.nodes);
    const second = layout({ ...size, slots: held });
    assert.deepEqual(second.nodes.map(node => [node.key, node.x, node.y]), first.nodes.map(node => [node.key, node.x, node.y]), `zoom ${zoom}`);
    assert.equal(heldCitationMapSlots(held, second.nodes), held, `zoom ${zoom}: nothing left to hold`);
  }
});

test('zooming in never moves a star sideways or takes one off the map, in a narrow window too', () => {
  // 319px is the plot of the narrowest window the Mac app allows.
  for (const width of [319, 375, 1200]) {
    for (const stretch of [(zoom: number) => ({ x: zoom, y: zoom }), (zoom: number) => ({ x: zoom, y: 1 })]) {
      let previous = layout({ width, height: 700, mostCited: true, ...dense() });
      let held: ReadonlyMap<string, number> = offsetsOf(previous);
      for (let zoom = 1.03; zoom <= 8; zoom *= 1.03) {
        const axes = stretch(zoom);
        const next = layout({
          width: Math.round(width * axes.x), height: Math.round(700 * axes.y), mostCited: true,
          slots: held, fittedWidth: width, ...dense(),
        });
        const now = offsetsOf(next);
        for (const node of previous.nodes) {
          assert.ok(now.has(node.key), `${width}px, zoom ${zoom.toFixed(2)}: ${node.key} left the map`);
          assert.equal(now.get(node.key), node.offset, `${width}px, zoom ${zoom.toFixed(2)}: ${node.key} moved sideways`);
        }
        assertNoSharedTargets(next);
        held = heldCitationMapSlots(held, next.nodes);
        previous = next;
      }
      assert.ok(previous.nodes.length > 20, `${width}px: ${previous.nodes.length} stars at the furthest zoom`);
    }
  }
});

test('a zoom never changes the years a narrow map spans', () => {
  const papers = {
    references: series(4, i => paper({ id: 'r' + i, year: 2023, citationCount: 100 + i })),
    citations: series(4, i => paper({ id: 'c' + i, year: 2025, citationCount: 3 + i })),
  };
  for (const center of [paper({ id: 'center', year: 2024, citationCount: 54 }), paper({ id: 'center', year: undefined, citationCount: 54 })]) {
    const fitted = layout({ width: 319, height: 640, mostCited: true, ...papers, center });
    for (const zoom of [1.3, 2, 6]) {
      const zoomed = layout({ width: Math.round(319 * zoom), height: Math.round(640 * zoom), mostCited: true, fittedWidth: 319, ...papers, center });
      assert.deepEqual(zoomed.years, fitted.years, `zoom ${zoom}`);
    }
  }
});

test('a place held from a roomier map never takes a star past the middle of the gap to the next year', () => {
  const wide = layout({ width: 6000, height: 700, mostCited: true, ...dense() });
  const far = new Map(wide.nodes.map(node => [node.key, 96]));
  const narrow = layout({ width: 1200, height: 700, mostCited: true, slots: far, ...dense() });
  const span = citationMapSpan(1200, 'x');
  const pxPerYear = span.length / (narrow.years.last - narrow.years.first);
  for (const node of narrow.nodes) assert.ok(Math.abs(node.offset) <= pxPerYear / 2, `${node.key} shifted ${node.offset}px with ${pxPerYear.toFixed(1)}px a year`);
});

test('the overview stands every paper the scales were drawn for inside the plot, the centre last', () => {
  const { overview } = layout({ width: 1200, height: 700, mostCited: true, ...crowd() });
  assert.equal(overview.length, 61);
  assert.equal(overview.at(-1)?.relation, 'center');
  for (const spot of overview) assert.ok(spot.x >= 0 && spot.x <= 1 && spot.y >= 0 && spot.y <= 1, JSON.stringify(spot));
  assert.deepEqual(layout({ ...crowd() }).overview, [], 'only the desktop map has one');
});

test('a desktop decade with room to spare is marked at its 2 and 5 steps too', () => {
  const labels = (height: number) => layout({ width: 1200, height, mostCited: true, ...crowd() }).ticks.map(tick => tick.label);
  assert.ok(!labels(500).includes('20'));
  assert.ok(labels(2400).includes('20') && labels(2400).includes('500'));
});

test('the stretch that carries the data is where the layout stands the papers, beside a centre with or without a year and a count', () => {
  const centres = {
    known: paper({ id: 'center', year: 2024, citationCount: 54 }),
    'no year': paper({ id: 'center', year: undefined, citationCount: 54 }),
    'no count': paper({ id: 'center', year: 2024, citationCountKnown: false }),
  };
  for (const [name, center] of Object.entries(centres)) {
    for (const [width, height] of [[1200, 700], [3000, 1900]]) {
      const result = layout({ width, height, mostCited: true, ...dense(), center });
      const x = citationMapSpan(width, 'x', result.reserve.x);
      const y = citationMapSpan(height, 'y', result.reserve.y);
      assert.ok(result.nodes.length > 10);
      for (const node of result.nodes) {
        const spot = result.overview.find(entry => entry.relation === node.relation && entry.paper === node.paper)!;
        assert.ok(Math.abs(x.start + spot.x * x.length - (node.x - node.offset)) < 1e-6, `${name} ${width}: ${node.key} x`);
        assert.ok(Math.abs(y.start + spot.y * y.length - node.y) < 1e-6, `${name} ${height}: ${node.key} y`);
      }
    }
  }
});

test('the window on the strip starts at the year the view starts at', () => {
  for (const center of [paper({ id: 'center', year: 2024, citationCount: 54 }), paper({ id: 'center', year: undefined, citationCount: 54 })]) {
    const papers = { ...dense(), center };
    const fitted = layout({ width: 1200, height: 700, mostCited: true, ...papers });
    const zoomed = layout({ width: 3600, height: 2100, mostCited: true, ...papers });
    const strip = citationMapSpan(1200, 'x', fitted.reserve.x);
    for (const node of zoomed.nodes.slice(0, 6)) {
      // Scrolled so this star's year stands at the view's left edge…
      const left = node.x - node.offset;
      const window = citationMapWindow(left, 3600, 1200, fitted.reserve.x);
      // …the window starts where the fitted map stands that year.
      const spot = fitted.overview.find(entry => entry.relation === node.relation && entry.paper === node.paper)!;
      assert.ok(Math.abs(window.start - (strip.start + spot.x * strip.length)) < 1e-6, `${node.key}: ${window.start}`);
    }
  }
});

test('asking the strip for a window of years zooms time to show that window', () => {
  assert.deepEqual(citationMapWindow(0, 1200, 1200), { start: 0, end: 1200 }, 'the fitted map is the whole strip');
  const { zoom, scrollLeft } = citationMapZoomToWindow(700, 1000, 1200);
  assert.ok(zoom > 3 && zoom <= DESKTOP_CITATION_MAP.maxZoomX);
  const shown = citationMapWindow(scrollLeft, Math.round(1200 * zoom), 1200);
  assert.ok(Math.abs(shown.start - 700) < 1 && Math.abs(shown.end - 1000) < 1, JSON.stringify(shown));
  assert.equal(citationMapZoomToWindow(600, 601, 1200).zoom, DESKTOP_CITATION_MAP.maxZoomX, 'a sliver stops at the furthest zoom');
});

test('a jump frames its papers inside the view, clear of the scale and with room for a label', () => {
  const viewport = { width: 1200, height: 700 };
  const points = [{ x: 0.82, y: 0.7 }, { x: 0.9, y: 0.95 }, { x: 0.97, y: 0.78 }];
  const view = citationMapFrame(points, viewport);
  assert.ok(view.x > 1 && view.y > 1);
  for (const point of points) {
    const x = citationMapScrollFor(point.x, 0, Math.round(viewport.width * view.x), 'x') - view.left;
    const y = citationMapScrollFor(point.y, 0, Math.round(viewport.height * view.y), 'y') - view.top;
    assert.ok(x > CITATION_MAP_GEOMETRY.scalePadding && x < viewport.width - CITATION_MAP_GEOMETRY.labelWidth, `x ${x}`);
    assert.ok(y > 24 && y < viewport.height - 24, `y ${y}`);
  }
  assert.deepEqual(citationMapFrame([], viewport), { x: 1, y: 1, left: 0, top: 0 });
});

test('a view is held to what the map can show', () => {
  const viewport = { width: 1200, height: 700 };
  const most = DESKTOP_CITATION_MAP.maxZoomY;
  assert.deepEqual(clampCitationMapView({ x: 0.4, y: 99, left: -50, top: 1e6 }, viewport), { x: 1, y: most, left: 0, top: 700 * most - 700 });
});

test('zooming in and back out by the same steps lands on the fitted map, not a rounding error off it', () => {
  const viewport = { width: 1200, height: 700 };
  let view = { x: 1, y: 1, left: 0, top: 0 };
  for (const factor of [1.6, 1.6, 1.6, 1 / 1.6, 1 / 1.6, 1 / 1.6]) view = clampCitationMapView({ ...view, x: view.x * factor, y: view.y * factor }, viewport);
  assert.deepEqual(view, { x: 1, y: 1, left: 0, top: 0 });
});

test('a press on the strip takes a 24px handle, the window or the strip outside it', () => {
  const window = { start: 300, end: 600 };
  assert.equal(citationTimelineZone(289, window, 1200), 'start', 'a handle reaches 12px either side of its edge');
  assert.equal(citationTimelineZone(611, window, 1200), 'end');
  assert.equal(citationTimelineZone(450, window, 1200), 'slide');
  assert.equal(citationTimelineZone(100, window, 1200), 'jump');
  assert.equal(citationTimelineZone(700, window, 1200), 'jump');
  // The whole range: both handles stay inside the strip, 24px wide.
  assert.equal(citationTimelineZone(0, { start: 0, end: 1200 }, 1200), 'start');
  assert.equal(citationTimelineZone(23, { start: 0, end: 1200 }, 1200), 'start');
  assert.equal(citationTimelineZone(1177, { start: 0, end: 1200 }, 1200), 'end');
  assert.equal(citationTimelineZone(1200, { start: 0, end: 1200 }, 1200), 'end');
  // A window narrower than two handles gives each the nearer half.
  assert.equal(citationTimelineZone(498, { start: 495, end: 505 }, 1200), 'start');
  assert.equal(citationTimelineZone(503, { start: 495, end: 505 }, 1200), 'end');
});

test('one side of the graph is placed alone on the scales the whole graph has', () => {
  const box = { width: 1200, height: 700, mostCited: true };
  const whole = layout({ ...box, ...crowd() });
  for (const only of ['reference', 'citation'] as const) {
    const side = layout({ ...box, ...crowd(), only, slots: offsetsOf(whole) });
    assert.deepEqual(represented(side), represented(whole).filter(([relation]) => relation === only));
    assert.equal(side.nodes.some(node => node.neighbors.some(neighbor => neighbor.relation !== only)), false, 'no group counts the other side');
    assertNoSharedTargets(side);
    assert.deepEqual([side.years, side.ticks, side.overview], [whole.years, whole.ticks, whole.overview]);
    assert.deepEqual([side.centerX, side.centerY], [whole.centerX, whole.centerY]);
  }
});

test('framing a few papers beside the centre stops at 400%, not at the zoom limit', () => {
  const viewport = { width: 1200, height: 700 };
  const near = citationMapFrame([{ x: 0.9, y: 0.2 }, { x: 0.901, y: 0.205 }], viewport);
  assert.deepEqual([near.x, near.y], [4, 4]);
  assert.ok(DESKTOP_CITATION_MAP.maxZoomX > 4 && DESKTOP_CITATION_MAP.maxZoomY > 4, 'the reader can still go closer');
  const wide = citationMapFrame([{ x: 0, y: 0 }, { x: 0.9, y: 0.9 }], viewport);
  assert.ok(wide.x < 1.2 && wide.y < 1.2);
});

test('a move between two views never carries the papers it goes to outside them', () => {
  const paperAt = 0.97;
  const whole = { zoom: 1, centre: 0.5 };
  const framed = { zoom: 4, centre: paperAt };
  for (const [from, to] of [[whole, framed], [framed, whole]]) {
    // Where the paper stands across the view, 0 at its left edge and 1 at its right.
    const seen = (zoom: number, centre: number) => 0.5 + (paperAt - centre) * zoom;
    const landing = seen(to.zoom, to.centre);
    let prior = seen(from.zoom, from.centre);
    for (let step = 1; step <= 20; step += 1) {
      const zoom = from.zoom * (to.zoom / from.zoom) ** (step / 20);
      const now = seen(zoom, from.centre + (to.centre - from.centre) * citationMapTravel(from.zoom, to.zoom, zoom, step / 20));
      assert.ok(now >= 0 && now <= 1, `${now} at ${zoom}`);
      assert.ok(Math.abs(now - landing) <= Math.abs(prior - landing) + 1e-9);
      prior = now;
    }
    assert.ok(Math.abs(prior - landing) < 1e-9);
  }
  assert.equal(citationMapTravel(2, 2, 2, 0.4), 0.4, 'a pan without a zoom follows the clock');
});
