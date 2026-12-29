import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseNativeFullText } from './reader-native-version.ts';

Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });

// What the desktop app's converter gives for a paper with one of every shape. Its own test
// (reader-latex/tests.rs) holds the converter to this file, and this one holds the page to it.
const CONVERTED = new URL('../../src-tauri/src/editor/reader-latex/fixtures/contract/expected.json', import.meta.url);

test('the page keeps everything the desktop converter writes, and only resolves its figure files', () => {
  const build = 'a'.repeat(64);
  const base = `/reader-assets/${'0'.repeat(32)}/${build}/`;
  const text = readFileSync(CONVERTED, 'utf8');
  assert.match(text, /"papertok-asset:[0-9a-f]{64}\.png"/, 'the converted paper has a picture');
  assert.match(text, /"papertok-asset:[0-9a-f]{64}\.pdf"/, 'and a PDF figure');
  const shown: unknown = JSON.parse(JSON.stringify(parseNativeFullText(JSON.parse(text), build, base)));
  assert.deepEqual(shown, {
    ...JSON.parse(text.replaceAll('papertok-asset:', `tauri://localhost${base}`)),
    sourceUrl: `papertok-editor://${build}`,
  });
});
