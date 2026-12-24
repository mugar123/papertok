import test from 'node:test';
import assert from 'node:assert/strict';
import { activityAxis, activityYears } from './author-activity.ts';

test('the chart draws ten years ending this year, and a year before the earliest reported one is unknown', () => {
  const { years, values, firstKnown } = activityYears([
    { year: 2026, works_count: 2 },
    { year: 2025, works_count: 7 },
    { year: 2023, works_count: 5 },
    { year: 2020, works_count: 2 },
  ], 2026);

  assert.deepEqual(years, [2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026]);
  assert.deepEqual(values, [null, null, null, 2, 0, 0, 5, 0, 7, 2]);
  assert.equal(firstKnown, 2020);
});

test('a career longer than the chart starts at its first slot with every year known', () => {
  const { values, firstKnown } = activityYears([
    { year: 2026, works_count: 1 },
    { year: 2012, works_count: 4 },
  ], 2026);

  assert.equal(firstKnown, 2017);
  assert.deepEqual(values, [0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
});

test('the count axis reaches the tallest bar in at most four whole-number steps', () => {
  assert.deepEqual(activityAxis(7), { top: 8, ticks: [0, 2, 4, 6, 8] });
  assert.deepEqual(activityAxis(61), { top: 80, ticks: [0, 20, 40, 60, 80] });
  assert.deepEqual(activityAxis(84), { top: 100, ticks: [0, 25, 50, 75, 100] });
  assert.deepEqual(activityAxis(3), { top: 3, ticks: [0, 1, 2, 3] });
  assert.deepEqual(activityAxis(1), { top: 1, ticks: [0, 1] });
  assert.deepEqual(activityAxis(1200), { top: 1500, ticks: [0, 500, 1000, 1500] });
});

test('an author with no papers in the window still gets an axis', () => {
  assert.deepEqual(activityAxis(0), { top: 1, ticks: [0, 1] });
});
