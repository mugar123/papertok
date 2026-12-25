import assert from 'node:assert/strict';
import test from 'node:test';
import { setWindowTheme } from './window-theme.ts';

type Source = Parameters<typeof setWindowTheme>[0]['themeSource'];

/** Records every write, so an assignment of the value already there still counts. */
function setup() {
  const writes: Source[] = [];
  const target = {
    get themeSource(): Source { return writes.at(-1) ?? 'system'; },
    set themeSource(value: Source) { writes.push(value); },
  };
  return { target, writes };
}

for (const platform of ['win32', 'linux'] as const) {
  test(`the native frame follows each theme preference on ${platform}`, () => {
    const { target, writes } = setup();
    assert.equal(setWindowTheme(target, platform, 'dark'), true);
    assert.equal(setWindowTheme(target, platform, 'light'), true);
    assert.equal(setWindowTheme(target, platform, 'system'), true);
    assert.deepEqual(writes, ['dark', 'light', 'system']);
  });
}

test('macOS accepts each theme preference without changing its native theme', () => {
  const { target, writes } = setup();
  assert.equal(setWindowTheme(target, 'darwin', 'dark'), true);
  assert.equal(setWindowTheme(target, 'darwin', 'light'), true);
  assert.equal(setWindowTheme(target, 'darwin', 'system'), true);
  assert.deepEqual(writes, []);
});

for (const platform of ['win32', 'linux', 'darwin'] as const) {
  test(`an unknown theme is refused and changes nothing on ${platform}`, () => {
    const { target, writes } = setup();
    for (const value of [undefined, 'auto', '', { theme: 'dark' }, 'DARK']) {
      assert.equal(setWindowTheme(target, platform, value), false);
    }
    assert.deepEqual(writes, []);
  });
}
