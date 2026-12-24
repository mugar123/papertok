import test from 'node:test';
import assert from 'node:assert/strict';
import { agentStateLabel, agentUsageView, agentVersionLine, usagePercentText, usageResetText, usageWindowName } from './agent-display.ts';

test('an agent reads as Checking while the bridge looks again, then as its state', () => {
  const ready = { id: 'claude' as const, state: 'ready' as const };
  assert.deepEqual(agentStateLabel(ready, true), { text: 'Checking', tone: 'neutral' });
  assert.deepEqual(agentStateLabel(undefined, false), { text: 'Checking', tone: 'neutral' });
  assert.deepEqual(agentStateLabel(ready, false), { text: 'Ready', tone: 'success' });
  assert.equal(agentStateLabel({ id: 'antigravity', state: 'ready' }, false).text, 'Installed');
  assert.equal(agentStateLabel({ id: 'codex', state: 'signed_out' }, false).text, 'Signed out');
  assert.equal(agentStateLabel({ id: 'codex', state: 'not_installed' }, false).text, 'Not installed');
  assert.equal(agentStateLabel({ id: 'codex', state: 'error', errorCode: 'not_executable' }, false).text, 'Error');
});

test('the version line holds only what the agent reported', () => {
  assert.equal(agentVersionLine({ id: 'claude', state: 'ready', version: '2.1.320', plan: 'max' }), '2.1.320 · MAX');
  assert.equal(agentVersionLine({ id: 'codex', state: 'signed_out', version: '0.63.0' }), '0.63.0');
  assert.equal(agentVersionLine({ id: 'antigravity', state: 'not_installed' }), '');
});

test('usage null is "not reported", absent or empty usage shows nothing', () => {
  assert.deepEqual(agentUsageView({ id: 'codex', state: 'ready', usage: null }), { kind: 'not_reported' });
  assert.deepEqual(agentUsageView({ id: 'codex', state: 'signed_out' }), { kind: 'unknown' });
  assert.deepEqual(agentUsageView({ id: 'codex', state: 'ready', usage: [] }), { kind: 'unknown' });
  const windows = [{ kind: 'session', usedPercent: 0 }];
  assert.deepEqual(agentUsageView({ id: 'claude', state: 'ready', usage: windows }), { kind: 'windows', windows });
});

test('a window is named by its length when the agent gives one', () => {
  assert.equal(usageWindowName({ kind: 'session', windowMinutes: 300, usedPercent: 1 }), '5-hour window');
  assert.equal(usageWindowName({ kind: 'weekly', windowMinutes: 10080, usedPercent: 1 }), 'This week');
  assert.equal(usageWindowName({ kind: 'x', windowMinutes: 1440, usedPercent: 1 }), '24-hour window');
  assert.equal(usageWindowName({ kind: 'x', windowMinutes: 2880, usedPercent: 1 }), '2-day window');
  assert.equal(usageWindowName({ kind: 'x', windowMinutes: 90, usedPercent: 1 }), '90-minute window');
  assert.equal(usageWindowName({ kind: 'session', usedPercent: 1 }), 'Session');
  assert.equal(usageWindowName({ kind: 'weekly', usedPercent: 1 }), 'This week');
  assert.equal(usageWindowName({ kind: 'opus_weekly', usedPercent: 1 }), 'opus_weekly');
});

test('a percentage never rounds a little use to none or a nearly used window to full', () => {
  assert.equal(usagePercentText(0), '0%');
  assert.equal(usagePercentText(0.3), '<1%');
  assert.equal(usagePercentText(38.4), '38%');
  assert.equal(usagePercentText(38.5), '39%');
  assert.equal(usagePercentText(99.6), '99%');
  assert.equal(usagePercentText(100), '100%');
});

test('a reset reads as a time today, a weekday this week and a date later, in the reader\'s zone', () => {
  const now = new Date('2026-11-26T10:00:00Z'); // a Thursday
  const utc = { timeZone: 'UTC' };
  assert.equal(usageResetText('2026-11-26T14:20:00Z', now, utc), 'resets 14:20');
  assert.equal(usageResetText('2026-11-27T00:05:00Z', now, utc), 'resets Fri 00:05');
  assert.equal(usageResetText('2026-11-30T09:00:00Z', now, utc), 'resets Mon 09:00');
  assert.equal(usageResetText('2026-12-03T09:00:00Z', now, utc), 'resets Dec 3');
  // 14:20 UTC is 23:20 in Tokyo, still the same day there; 15:20 UTC is the next one.
  assert.equal(usageResetText('2026-11-26T14:20:00Z', now, { timeZone: 'Asia/Tokyo' }), 'resets 23:20');
  assert.equal(usageResetText('2026-11-26T15:20:00Z', now, { timeZone: 'Asia/Tokyo' }), 'resets Fri 00:20');
});

test('no reset is shown when the agent gave none, or one already past', () => {
  const now = new Date('2026-11-26T10:00:00Z');
  assert.equal(usageResetText(undefined, now), null);
  assert.equal(usageResetText('not a time', now), null);
  assert.equal(usageResetText('2026-11-26T09:59:00Z', now), null);
});
