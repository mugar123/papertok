import '../../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, renderHook } from '@testing-library/react';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { useReaderAgentPanel } from './use-reader-agent-panel.ts';

for (const { platform, command, other } of [
  { platform: 'macos', command: 'metaKey', other: 'ctrlKey' },
  { platform: 'windows', command: 'ctrlKey', other: 'metaKey' },
]) {
  test(`the ${platform} command modifier with J toggles the agent chat, and the other one does not`, t => {
    mockDesktop(() => null);
    Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform });
    t.after(() => {
      cleanup();
      Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    });
    const { result } = renderHook(() => useReaderAgentPanel({
      panelId: 'agent', topbar: null, shortcut: true, notesOpen: false, onNotesChange() {},
    }));
    fireEvent.keyDown(window, { key: 'j', [other]: true });
    assert.equal(result.current.agent.open, false);
    fireEvent.keyDown(window, { key: 'j', [command]: true });
    assert.equal(result.current.agent.open, true);
    fireEvent.keyDown(window, { key: 'j', [command]: true });
    assert.equal(result.current.agent.open, false);
  });
}
