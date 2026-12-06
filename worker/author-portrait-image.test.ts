import assert from 'node:assert/strict';
import test from 'node:test';
import { readPortraitDimensions } from './author-portrait-image.ts';

// Encoded 64 × 80 solid-color rasters; these include compressed pixels.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABQCAIAAAAm3eQSAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAvUlEQVRoge2SwQ0AQRCCLPHeVkL5VwaZrIkFADF8Pb3oBEygekV2od5ddAImUL0iu1DvLjoBE6hekV2odxedgAlUr8gu1LuLTsAEqldkF+rdRSdgAtUrsgv17qITMIHqFdmFenfRCZhA9YrsQr276ARMoHpFdqHeXXQCJlC9IrtQ7y46AROoXpFdqHcXnYAJVK/ILtS7i07ABKpXZBfq3UUnYALVK7IL9e6iEzCB6hXZhXp30QmYQPWKvHyhH98sqUtZvNqWAAAAAElFTkSuQmCC';
const JPEG = '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCABQAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAIF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AkAEtYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//9k=';
const WEBP = 'UklGRkgAAABXRUJQVlA4IDwAAADQAwCdASpAAFAAPm02mUmkIqKhIagAgA2JaQAADHThw4cOHDhwrAAA/u4KYtF/+LuxHGS3C2jVYKAAAAA=';

test('reads dimensions from complete PNG, JPEG and WebP containers', () => {
  for (const [encoded, contentType] of [[PNG, 'image/png'], [JPEG, 'image/jpeg'], [WEBP, 'image/webp']]) {
    assert.deepEqual(readPortraitDimensions(Buffer.from(encoded, 'base64')), { width: 64, height: 80, contentType });
  }
});

test('rejects truncated images, appended payloads, corrupt PNG chunks and non-raster content', () => {
  for (const encoded of [PNG, JPEG, WEBP]) {
    const bytes = Buffer.from(encoded, 'base64');
    assert.equal(readPortraitDimensions(bytes.subarray(0, 30)), null);
    assert.equal(readPortraitDimensions(bytes.subarray(0, bytes.length - 1)), null);
    assert.equal(readPortraitDimensions(Buffer.concat([bytes, Buffer.from('<script>') ])), null);
  }
  const corrupt = Buffer.from(PNG, 'base64');
  corrupt[30] ^= 1;
  assert.equal(readPortraitDimensions(corrupt), null);
  assert.equal(readPortraitDimensions(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(readPortraitDimensions(new Uint8Array(2_000_001)), null);
});
