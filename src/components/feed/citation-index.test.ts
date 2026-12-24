import test from 'node:test';
import assert from 'node:assert/strict';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { ALL_CONNECTIONS, authorsLine, filterConnections, indexConnections } from './citation-index.ts';

const result = (id: string, year: number | null, count?: number) => ({
  ...paperLegacyAdapter({ id, doi: '10.1234/' + id, title: 'Light in ' + id, authors: ['Emilia García'] }),
  year, citationCountKnown: count !== undefined, citationCount: count,
});
const entries = indexConnections(
  [result('argon', 2017, 0), result('neon', 2025)],
  [result('helium', null, 2), result('air', 2024, 17)],
);

test('the connection index finds loaded papers by words, accent-insensitive author, year or DOI', () => {
  const match = filterConnections(entries, { ...ALL_CONNECTIONS, query: 'garcia 2017 LIGHT' });
  assert.equal(match.rows[0].paper.title, 'Light in argon');
  assert.deepEqual(match.counts, { all: 1, references: 1, citations: 0 });
  assert.equal(filterConnections(entries, { ...ALL_CONNECTIONS, query: '10.1234/air' }).rows.length, 1);
  assert.equal(filterConnections(entries, { ...ALL_CONNECTIONS, query: 'radon' }).rows.length, 0);
});

test('zero is mappable. Unknown impact and missing years remain discoverable and sort last', () => {
  const titles = (options: Partial<typeof ALL_CONNECTIONS>) =>
    filterConnections(entries, { ...ALL_CONNECTIONS, ...options }).rows.map(row => row.paper.title);
  assert.deepEqual(titles({}), ['Light in air', 'Light in helium', 'Light in argon', 'Light in neon']);
  assert.deepEqual(titles({ scope: 'unmapped' }), ['Light in helium', 'Light in neon']);
  assert.deepEqual(titles({ order: 'Newest first' }), ['Light in neon', 'Light in air', 'Light in argon', 'Light in helium']);
  assert.deepEqual(titles({ order: 'Oldest first', scope: 'citations' }), ['Light in air', 'Light in helium']);
});

test('a point can contain both directions. Its papers stay distinct when new pages arrive', () => {
  const paper = result('water', 2023, 5);
  const first = indexConnections([paper], [paper]);
  const group = new Set(first.map(entry => entry.key));
  const later = indexConnections([paper, result('ice', 2023, 5)], [paper, result('steam', 2023, 5)]);
  const filtered = filterConnections(later, { ...ALL_CONNECTIONS, scope: 'citations', group });
  assert.deepEqual(filtered.counts, { all: 2, references: 1, citations: 1 });
  assert.deepEqual(filtered.rows.map(entry => entry.key), [first[1].key]);
});

test('the author line stops at two people and keeps names stored as "Last, First" apart', () => {
  const line = (...authors: string[]) => authorsLine({ authors });
  assert.equal(line('John D. Hunter'), 'John D. Hunter');
  assert.equal(line('Edward F. Schlafly', 'Douglas P. Finkbeiner'), 'Edward F. Schlafly, Douglas P. Finkbeiner');
  assert.equal(line('B. P. Abbott', 'R. Abbott', 'T. D. Abbott'), 'B. P. Abbott, R. Abbott et al.');
  assert.equal(line('Abbott, B. P.', 'Abbott, R.', 'Abbott, T. D.'), 'Abbott, B. P.; Abbott, R. et al.');
  assert.equal(line(), '');
});
