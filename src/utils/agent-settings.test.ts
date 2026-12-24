import test from 'node:test';
import assert from 'node:assert/strict';
import { agentBinaryPathProblem, agentTokenScopes, forgetAgentSettings, nextAgentPanelWidth, readAgentSettings, saveAgentBinaryOverride, saveAgentSettings, subscribeAgentSettings } from './agent-settings.ts';
import { clearUserScopedStorage, getAgentSettingsStorageKey } from './user-scoped-storage.ts';

function createStorage() {
  const values = new Map<string, string>();
  return {
    full: false,
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) {
      if (this.full) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      values.set(key, value);
    },
    removeItem: (key: string) => { values.delete(key); },
  };
}

test('an account with nothing stored gets every permission and the default width', () => {
  const settings = readAgentSettings('ada', createStorage());
  assert.deepEqual(settings, {
    panelWidth: 400,
    defaultAgent: null,
    enabledAgents: { claude: true, codex: true, antigravity: true },
    models: {},
    permissions: { readAccount: true, createLists: true, createFeeds: true, annotatePaper: true, editPaperSource: true },
    binaryOverrides: {},
    lastProjectId: 'none',
  });
});

test('a saved change is read back and leaves the other fields alone', () => {
  const storage = createStorage();
  saveAgentSettings('ada', { permissions: { createFeeds: false, annotatePaper: false }, defaultAgent: 'codex' }, storage);
  saveAgentSettings('ada', { enabledAgents: { antigravity: false }, lastProjectId: 'thesis', models: { claude: 'opus' } }, storage);
  saveAgentSettings('ada', { models: { codex: 'gpt-6.2-sol' } }, storage);
  const settings = readAgentSettings('ada', storage);
  assert.equal(settings.defaultAgent, 'codex');
  assert.deepEqual(settings.permissions, { readAccount: true, createLists: true, createFeeds: false, annotatePaper: false, editPaperSource: true });
  assert.deepEqual(settings.enabledAgents, { claude: true, codex: true, antigravity: false });
  assert.equal(settings.lastProjectId, 'thesis');
  assert.deepEqual(settings.models, { claude: 'opus', codex: 'gpt-6.2-sol' });
  assert.deepEqual(saveAgentSettings('ada', { models: { claude: undefined } }, storage).models, { codex: 'gpt-6.2-sol' });
});

test('each account has its own settings', () => {
  const storage = createStorage();
  saveAgentSettings('ada', { panelWidth: 512 }, storage);
  assert.equal(readAgentSettings('ada', storage).panelWidth, 512);
  assert.equal(readAgentSettings('grace', storage).panelWidth, 400);
});

test('source editing defaults on for older settings and keeps an explicit refusal per account', () => {
  const storage = createStorage();
  storage.setItem(getAgentSettingsStorageKey('ada')!, JSON.stringify({ permissions: { annotatePaper: false } }));
  assert.equal(readAgentSettings('ada', storage).permissions.editPaperSource, true);
  saveAgentSettings('ada', { permissions: { editPaperSource: false } }, storage);
  forgetAgentSettings('ada');
  assert.equal(readAgentSettings('ada', storage).permissions.editPaperSource, false);
  assert.equal(readAgentSettings('ada', storage).permissions.annotatePaper, false);
  assert.equal(readAgentSettings('grace', storage).permissions.editPaperSource, true);
  storage.setItem(getAgentSettingsStorageKey('grace')!, JSON.stringify({ permissions: { editPaperSource: 'yes' } }));
  assert.equal(readAgentSettings('grace', storage).permissions.editPaperSource, true);
});

test('the width is kept between the narrowest and the widest panel', () => {
  const storage = createStorage();
  assert.equal(saveAgentSettings('ada', { panelWidth: 90 }, storage).panelWidth, 320);
  assert.equal(saveAgentSettings('ada', { panelWidth: 2000 }, storage).panelWidth, 640);
  assert.equal(saveAgentSettings('ada', { panelWidth: 431.6 }, storage).panelWidth, 432);
});

test('malformed stored fields take their defaults', () => {
  const storage = createStorage();
  storage.setItem(getAgentSettingsStorageKey('ada')!, JSON.stringify({
    panelWidth: 'wide',
    defaultAgent: 'hal',
    enabledAgents: { claude: 'yes', codex: false },
    models: { claude: '--dangerously-skip-permissions', codex: 'gpt-6.2-sol', hal: 'hal-9000' },
    permissions: ['all'],
    binaryOverrides: { claude: '  /opt/bin/claude ', codex: 7, hal: '/bin/hal' },
    lastProjectId: 12,
  }));
  assert.deepEqual(readAgentSettings('ada', storage), {
    panelWidth: 400,
    defaultAgent: null,
    enabledAgents: { claude: true, codex: false, antigravity: true },
    models: { codex: 'gpt-6.2-sol' },
    permissions: { readAccount: true, createLists: true, createFeeds: true, annotatePaper: true, editPaperSource: true },
    binaryOverrides: { claude: '/opt/bin/claude' },
    lastProjectId: 'none',
  });
  storage.setItem(getAgentSettingsStorageKey('grace')!, '{not json');
  assert.equal(readAgentSettings('grace', storage).panelWidth, 400);
});

test('signing out sweeps the account settings', () => {
  const storage = createStorage();
  saveAgentSettings('ada', { panelWidth: 500 }, storage);
  saveAgentSettings('grace', { panelWidth: 600 }, storage);
  clearUserScopedStorage('ada', storage);
  forgetAgentSettings('ada');
  assert.equal(readAgentSettings('ada', storage).panelWidth, 400);
  assert.equal(readAgentSettings('grace', storage).panelWidth, 600);
});

test('a change storage refuses still holds for the session and is heard', () => {
  const storage = createStorage();
  storage.full = true;
  let heard = 0;
  const unsubscribe = subscribeAgentSettings(() => { heard += 1; });
  saveAgentSettings('linus', { permissions: { readAccount: false } }, storage);
  unsubscribe();
  saveAgentSettings('linus', { panelWidth: 480 }, storage);
  assert.equal(heard, 1);
  assert.equal(readAgentSettings('linus', storage).permissions.readAccount, false);
  assert.equal(readAgentSettings('linus', storage).panelWidth, 480);
  forgetAgentSettings('linus');
  assert.equal(readAgentSettings('linus', storage).permissions.readAccount, true);
});

test('unchanged settings read as the same object', () => {
  const storage = createStorage();
  saveAgentSettings('ada', { panelWidth: 420 }, storage);
  assert.equal(readAgentSettings('ada', storage), readAgentSettings('ada', storage));
});

test('no account reads the defaults and saves nothing', () => {
  const storage = createStorage();
  assert.equal(saveAgentSettings(null, { panelWidth: 600 }, storage).panelWidth, 400);
  assert.equal(storage.length, 0);
});

test('a path set by hand for one agent is kept apart from the others and can be cleared', () => {
  const storage = createStorage();
  saveAgentBinaryOverride('ada', 'codex', ' /opt/homebrew/bin/codex ', storage);
  saveAgentBinaryOverride('ada', 'claude', '/Users/ada/.local/bin/claude', storage);
  assert.deepEqual(readAgentSettings('ada', storage).binaryOverrides, { codex: '/opt/homebrew/bin/codex', claude: '/Users/ada/.local/bin/claude' });
  saveAgentBinaryOverride('ada', 'codex', null, storage);
  assert.deepEqual(readAgentSettings('ada', storage).binaryOverrides, { claude: '/Users/ada/.local/bin/claude' });
  assert.deepEqual(readAgentSettings('grace', storage).binaryOverrides, {});
});

test('a path to an agent must be a full path on one line', () => {
  assert.equal(agentBinaryPathProblem('/opt/homebrew/bin/codex'), null);
  assert.equal(agentBinaryPathProblem('  /Applications/Antigravity.app/Contents/MacOS/agy  '), null);
  assert.equal(agentBinaryPathProblem('   '), 'empty');
  assert.equal(agentBinaryPathProblem('codex'), 'relative');
  assert.equal(agentBinaryPathProblem('~/bin/claude'), 'relative');
  assert.equal(agentBinaryPathProblem(`/${'a'.repeat(1024)}`), 'too_long');
  assert.equal(agentBinaryPathProblem('/bin/claude\n--dangerous'), 'control');
});

test('the token scopes are the permissions that are on', () => {
  assert.deepEqual(agentTokenScopes({ readAccount: true, createLists: true, createFeeds: true, annotatePaper: true, editPaperSource: true }), ['account:read', 'lists:write', 'feeds:write']);
  assert.deepEqual(agentTokenScopes({ readAccount: false, createLists: true, createFeeds: false, annotatePaper: true, editPaperSource: true }), ['lists:write']);
  // Highlight and source tools are local: neither asks the Worker for a scope.
  assert.deepEqual(agentTokenScopes({ readAccount: false, createLists: false, createFeeds: false, annotatePaper: true, editPaperSource: true }), []);
  assert.deepEqual(agentTokenScopes({ readAccount: true, createLists: true, createFeeds: true, annotatePaper: false, editPaperSource: false }), ['account:read', 'lists:write', 'feeds:write']);
});

test('clicks on the panel’s edge step it wider through a few widths, then back to the narrowest', () => {
  const clicked = (from: number, widest: number, times: number) => {
    const widths: number[] = [];
    let width = from;
    for (let click = 0; click < times; click += 1) {
      width = nextAgentPanelWidth(width, widest);
      widths.push(width);
    }
    return widths;
  };
  assert.deepEqual(clicked(400, 640, 4), [520, 640, 320, 400]);
  assert.deepEqual(clicked(460, 640, 2), [520, 640], 'a dragged width goes to the next step');
  assert.deepEqual(clicked(515, 640, 1), [640], 'a step a few pixels away is skipped');
  assert.deepEqual(clicked(320, 450, 3), [400, 450, 320], 'a narrow window ends the steps at what it allows');
  assert.deepEqual(clicked(320, 320, 2), [320, 320], 'a window that allows only the narrowest keeps it');
});
