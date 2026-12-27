import type { TestContext } from 'node:test';
import { memoryStorage } from '../../src/test-support/memory-storage.ts';
import { restorePropertiesAfterTest } from './restore-properties.ts';

export function stubLocalStorage(t: TestContext) {
  const storage = memoryStorage();
  restorePropertiesAfterTest(t, globalThis, ['localStorage']);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  return storage.values;
}
