import test from 'node:test';
import assert from 'node:assert/strict';
import { journalPublication, journalTopics, journalYears } from './journal-profile.ts';

test('publication details separate the linking ISSN and never guess print or electronic versions', () => {
  assert.deepEqual(journalPublication({
    host_organization_name: ' American Physical Society ', issn_l: '0031-9007',
    issn: ['00319007', '1079-7114', '10797114', 'bad', '2434-561x'],
  }), { publisher: 'American Physical Society', linking: '0031-9007', others: ['1079-7114', '2434-561X'] });
  assert.deepEqual(journalPublication({ issn: null, issn_l: 'openalex' }), { publisher: '', linking: '', others: [] });
});

test('journal history retains a reported zero and omits invalid, future and missing years', () => {
  const rows = [[2026, 82], [2025, 0], [2023, 1842], [2022, NaN], [2021, -3], [2028, 1], [1991, 21]]
    .map(([year, works_count]) => ({ year, works_count }));
  assert.deepEqual(journalYears(rows, 2026), rows.slice(0, 3));
  assert.deepEqual(journalYears(undefined, 2026), []);
});

test('the journal inspector counts the actual papers in view by primary topic, never a secondary source or a title match', () => {
  const item = (id: string, display_name: string, venueId = 'S3') => ({ venueId, primaryTopic: { id, display_name } });
  assert.deepEqual(journalTopics('S3', [
    item('T1', 'Matter'), item('https://openalex.org/T2', 'Stars', 'https://openalex.org/S3'),
    item('T2', 'Same topic named differently'), item('T3', 'Stars'), item('T4', 'Other journal', 'S4'),
    item('T5', ''), item('https://example.org/T9', 'Bad link'), item('C123', 'An older concept'),
    item('T10', 'Physics'), item('T11', 'Extra'),
  ]), [
    { id: 'T2', display_name: 'Stars', count: 2 },
    { id: 'T1', display_name: 'Matter', count: 1 },
    { id: 'T3', display_name: 'Stars', count: 1 },
    { id: 'T10', display_name: 'Physics', count: 1 },
  ]);
});
