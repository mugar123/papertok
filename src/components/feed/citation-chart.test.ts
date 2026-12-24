import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCitationMapLayout } from '../../utils/citation-map.ts';
import { citationArcs } from './citation-chart.ts';

test('arc picking includes both sides of the curve and excludes points beyond reach', () => {
  const layout = buildCitationMapLayout({
    width: 900, height: 600, mostCited: true,
    center: { year: 2020, citationCountKnown: true, citationCount: 40 },
    references: [{ id: 'a', year: 2010, citationCountKnown: true, citationCount: 40 }],
    citations: [],
  });
  const { nearest } = citationArcs(layout);
  const node = layout.nodes[0];
  const x = Math.round((node.x + layout.centerX) / 2);
  assert.equal(nearest({ x, y: node.y - 19 }), node.key);
  assert.equal(nearest({ x, y: node.y + 19 }), node.key);
  assert.equal(nearest({ x, y: node.y + 21 }), null);
});
