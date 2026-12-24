import assert from 'node:assert/strict';
import test from 'node:test';
import type { DesktopBridge, DesktopPlatform } from '../types/desktop.d.ts';
import {
  desktopPlatform,
  desktopShortcut,
  fileManagerName,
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
  assert.equal(thisComputer(), 'this Mac');
  assert.equal(fileManagerName(), 'Finder');
  assert.equal(desktopShortcut('⇧⌘P'), '⇧⌘P');

  withDesktopPlatform('macos', () => {
    assert.equal(desktopPlatform(), 'macos');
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
    assert.equal(thisComputer(), 'this computer');
    assert.equal(yourComputer(), 'your computer');
    assert.equal(fileManagerName(), 'file manager');
    assert.equal(showInFileManagerLabel(), 'Show in file manager');
    assert.equal(showProjectInFileManagerLabel(), 'Show project in file manager');
    assert.equal(trashName(), 'Trash');
    assert.equal(desktopShortcut('⌘J'), 'Ctrl+J');
  });
});
