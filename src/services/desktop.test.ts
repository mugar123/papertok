import assert from 'node:assert/strict';
import test from 'node:test';
import type { DesktopBridge, DesktopPlatform } from '../types/desktop.d.ts';
import {
  desktopPlatform,
  desktopShortcut,
  externalLinkDestination,
  fileManagerName,
  platformKeys,
  primaryModifier,
  showInFileManagerLabel,
  showProjectInFileManagerLabel,
  thisComputer,
  trashName,
  yourComputer,
} from './desktop.ts';

function withDesktopPlatform(platform: DesktopPlatform | undefined, run: () => void) {
  const host = globalThis as { paperTokDesktop?: Partial<DesktopBridge> };
  const had = 'paperTokDesktop' in host;
  const previous = host.paperTokDesktop;
  host.paperTokDesktop = platform ? { platform } : {};
  try {
    run();
  } finally {
    if (had) host.paperTokDesktop = previous;
    else delete host.paperTokDesktop;
  }
}

test('desktop platform copy adapts between macOS, Windows and Linux', () => {
  assert.equal(desktopPlatform(), null);
  assert.equal(externalLinkDestination(), 'in a new tab');
  assert.equal(thisComputer(), 'this Mac');
  assert.equal(fileManagerName(), 'Finder');
  assert.equal(desktopShortcut('⇧⌘P'), '⇧⌘P');

  withDesktopPlatform('macos', () => {
    assert.equal(desktopPlatform(), 'macos');
    assert.equal(externalLinkDestination(), 'in your browser');
    assert.equal(thisComputer(), 'this Mac');
    assert.equal(yourComputer(), 'your Mac');
    assert.equal(fileManagerName(), 'Finder');
    assert.equal(showInFileManagerLabel(), 'Show in Finder');
    assert.equal(showProjectInFileManagerLabel(), 'Show project in Finder');
    assert.equal(trashName(), 'Trash');
    assert.equal(desktopShortcut('⌘K'), '⌘K');
    assert.equal(desktopShortcut('⌥⌘B'), '⌥⌘B');
  });

  withDesktopPlatform('windows', () => {
    assert.equal(desktopPlatform(), 'windows');
    assert.equal(externalLinkDestination(), 'in your browser');
    assert.equal(thisComputer(), 'this computer');
    assert.equal(yourComputer(), 'your computer');
    assert.equal(fileManagerName(), 'File Explorer');
    assert.equal(showInFileManagerLabel(), 'Show in File Explorer');
    assert.equal(showProjectInFileManagerLabel(), 'Show project in File Explorer');
    assert.equal(trashName(), 'Recycle Bin');
    assert.equal(desktopShortcut('⌘K'), 'Ctrl+K');
    assert.equal(desktopShortcut('⇧⌘P'), 'Ctrl+Shift+P');
    assert.equal(desktopShortcut('⌥⌘B'), 'Ctrl+Alt+B');
    assert.equal(desktopShortcut('⌘↩'), 'Ctrl+Enter');
    assert.equal(desktopShortcut('⌘−'), 'Ctrl+-');
  });

  withDesktopPlatform('linux', () => {
    assert.equal(desktopPlatform(), 'linux');
    assert.equal(externalLinkDestination(), 'in your browser');
    assert.equal(thisComputer(), 'this computer');
    assert.equal(yourComputer(), 'your computer');
    assert.equal(fileManagerName(), 'file manager');
    assert.equal(showInFileManagerLabel(), 'Show in file manager');
    assert.equal(showProjectInFileManagerLabel(), 'Show project in file manager');
    assert.equal(trashName(), 'Trash');
    assert.equal(desktopShortcut('⌘J'), 'Ctrl+J');
  });
});

function held(...modifiers: string[]) {
  return {
    metaKey: modifiers.includes('Meta'),
    ctrlKey: modifiers.includes('Control'),
    getModifierState: (key: string) => modifiers.includes(key),
  };
}

test('the command modifier is Command on macOS and the web, and Control on Windows and Linux', () => {
  const read = () => ({
    meta: primaryModifier(held('Meta')),
    control: primaryModifier(held('Control')),
    both: primaryModifier(held('Meta', 'Control')),
    none: primaryModifier(held()),
  });
  const command = { meta: true, control: false, both: false, none: false };
  const control = { meta: false, control: true, both: false, none: false };
  assert.deepEqual(read(), command);
  withDesktopPlatform('macos', () => assert.deepEqual(read(), command));
  for (const platform of ['windows', 'linux'] as const) {
    withDesktopPlatform(platform, () => {
      assert.deepEqual(read(), control, platform);
      assert.equal(primaryModifier(held('Control', 'Alt')), true, platform);
      assert.equal(primaryModifier(held('Control', 'Alt', 'AltGraph')), false, platform);
    });
  }
});

test('announced shortcuts name Control on Windows and Linux and stay as written elsewhere', () => {
  const shortcuts = ['Meta+O', 'Shift+Meta+R', 'Alt+Meta+C', 'Enter Meta+Alt+Enter', 'Shift+F10', undefined];
  const read = () => shortcuts.map(keys => platformKeys(keys));
  const unchanged = ['Meta+O', 'Shift+Meta+R', 'Alt+Meta+C', 'Enter Meta+Alt+Enter', 'Shift+F10', undefined];
  assert.deepEqual(read(), unchanged);
  withDesktopPlatform('macos', () => assert.deepEqual(read(), unchanged));
  for (const platform of ['windows', 'linux'] as const) {
    withDesktopPlatform(platform, () => assert.deepEqual(read(),
      ['Control+O', 'Control+Shift+R', 'Control+Alt+C', 'Enter Control+Alt+Enter', 'Shift+F10', undefined], platform));
  }
});
