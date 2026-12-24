import assert from 'node:assert/strict';
import test from 'node:test';
import { base64Blob } from './editor-bytes.ts';

test('a base64 payload becomes a Blob of its bytes and type', async () => {
  const blob = base64Blob('JVBERi0=', 'application/pdf');
  assert.equal(blob.type, 'application/pdf');
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [0x25, 0x50, 0x44, 0x46, 0x2d]);
});
