import assert from 'node:assert/strict';
import test from 'node:test';
import { liveState } from './use-overleaf-live.ts';

test('live editing reads as live, sending, connecting, stopped or off from the native status', () => {
  assert.deepEqual(liveState(null), { state: 'unknown', label: 'Checking live editing…' });
  assert.deepEqual(liveState({ connected: true, pending: false, error: null, documents: 1 }), { state: 'live', label: 'Live · 1 file' });
  assert.deepEqual(liveState({ connected: true, pending: true, error: null, documents: 3 }), { state: 'sending', label: 'Live · sending edits · 3 files' });
  assert.deepEqual(liveState({ connected: false, pending: true, error: null, documents: 0 }), { state: 'connecting', label: 'Connecting live…' });
  assert.deepEqual(liveState({ connected: false, pending: false, error: 'Socket closed', documents: 0 }), { state: 'error', label: 'Live editing stopped' });
  assert.deepEqual(liveState({ connected: false, pending: false, error: null, documents: 0 }), { state: 'off', label: 'Not live' });
});
