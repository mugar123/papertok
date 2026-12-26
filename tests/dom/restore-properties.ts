import type { TestContext } from 'node:test';

// Deleting a temporary own property exposes the inherited value again.
export function restorePropertiesAfterTest(t: TestContext, target: object, names: string[]) {
  for (const name of names) {
    const original = Object.getOwnPropertyDescriptor(target, name);
    t.after(() => {
      if (original) Object.defineProperty(target, name, original);
      else Reflect.deleteProperty(target, name);
    });
  }
}
