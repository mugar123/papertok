import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeSession, type NativeModule } from './native-session.ts';

function sessionHolding(held: string) {
  let login: { uid: string; attempt: number } | undefined;
  let attempt = 0;
  let account: unknown = null;
  let running = false;
  const commands: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const native: NativeModule = {
    async invoke(command, args) {
      commands.push(command);
      if (command === held) {
        started.resolve();
        await release.promise;
      }
      if (command === 'editor_set_account') account = args.uid;
      if (command === 'agent_start_turn') running = true;
      return { value: command === 'editor_overleaf_login' ? ++attempt : null };
    },
    async reset() {
      running = false;
      if (held === 'reset') {
        started.resolve();
        await release.promise;
      }
      account = null;
    },
  };
  const bridge = nativeSession(() => native, {
    open(uid, id) { login = { uid, attempt: id }; },
    close(id = login?.attempt) { if (id === login?.attempt) login = undefined; },
    active() { return login; },
    async candidate() { return undefined; },
  });
  return {
    ...bridge, started: started.promise, release: release.resolve, commands,
    state: () => ({ login, account, running }),
  };
}

test('agent files wait for an account switch, but a pending picker never blocks sign-out', async () => {
  const opening = sessionHolding('editor_set_account');
  const activate = opening.invoke('editor_set_account', { uid: 'one' });
  await opening.started;
  const projects = opening.invoke('agent_projects_list', { uid: 'one' });
  await Promise.resolve();
  assert.deepEqual(opening.commands, ['editor_set_account']);
  opening.release();
  await Promise.all([activate, projects]);
  assert.deepEqual(opening.commands, ['editor_set_account', 'agent_projects_list']);

  const picking = sessionHolding('agent_project_documents_add');
  await picking.invoke('editor_set_account', { uid: 'one' });
  const result = picking.invoke('agent_project_documents_add', { uid: 'one' });
  await picking.started;
  await picking.invoke('editor_set_account', { uid: null });
  assert.equal(picking.state().account, null);
  await picking.invoke('editor_set_account', { uid: 'one' });
  picking.release();
  assert.ok('error' in await result);
});

test('a stale project request queued behind activation never opens any files', async () => {
  const bridge = sessionHolding('editor_set_account');
  const first = bridge.invoke('editor_set_account', { uid: 'one' });
  const queued = bridge.invoke('agent_projects_list', { uid: 'one' });
  const next = bridge.invoke('editor_set_account', { uid: 'two' });
  await bridge.started;
  bridge.release();
  await Promise.all([first, next]);
  assert.ok('error' in await queued);
  assert.deepEqual(bridge.commands, ['editor_set_account', 'editor_set_account']);
  assert.equal(bridge.state().account, 'two');
});

for (const command of ['agent_account_delete', 'editor_overleaf_logout']) {
  test(command + ' finishing after an account switch leaves the new sign-in open', async () => {
    const bridge = sessionHolding(command);
    await bridge.invoke('editor_set_account', { uid: 'one' });
    await bridge.invoke('editor_overleaf_login', { uid: 'one' });
    const closing = bridge.invoke(command, { uid: 'one' });
    await bridge.started;
    await bridge.invoke('editor_set_account', { uid: 'two' });
    assert.equal(bridge.state().login, undefined);
    await bridge.invoke('editor_overleaf_login', { uid: 'two' });
    bridge.release();
    await closing;
    assert.equal(bridge.state().login?.uid, 'two');
  });
}

for (const command of ['editor_overleaf_login', 'editor_set_account', 'agent_start_turn']) {
  test('a reload releases an unfinished ' + command + ' and drops queued sign-ins', async () => {
    const bridge = sessionHolding(command);
    const old = bridge.invoke(command, { uid: 'one' });
    await bridge.started;
    const queued = bridge.invoke('editor_overleaf_login', { uid: 'one' });
    bridge.reset();
    const next = bridge.invoke('editor_set_account', { uid: 'two' });
    bridge.release();
    const [first, second] = await Promise.all([old, queued, next]);
    assert.ok('error' in first && 'error' in second);
    assert.deepEqual(bridge.commands, [command, 'editor_set_account']);
    assert.deepEqual(bridge.state(), { account: 'two', running: false, login: undefined });
  });
}

test('a new page cannot inspect the old project or activate an account until reset finishes', async () => {
  const bridge = sessionHolding('reset');
  await bridge.invoke('editor_set_account', { uid: 'one' });
  bridge.reset();
  await bridge.started;
  const reads = bridge.invoke('editor_reader_latest', { uid: 'one' });
  const activation = bridge.invoke('editor_set_account', { uid: 'two' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(bridge.commands, ['editor_set_account']);
  bridge.release();
  await Promise.all([reads, activation]);
  assert.equal(bridge.state().account, 'two');
});

test('cancellation follows an in-flight sign-in and a later attempt can open', async () => {
  const bridge = sessionHolding('editor_overleaf_login');
  const opening = bridge.invoke('editor_overleaf_login', { uid: 'one' });
  await bridge.started;
  const closing = bridge.invoke('editor_overleaf_cancel_login', { uid: 'one' });
  bridge.release();
  await Promise.all([opening, closing]);
  assert.equal(bridge.state().login, undefined);
  await bridge.invoke('editor_overleaf_login', { uid: 'one' });
  assert.equal(bridge.state().login?.uid, 'one');
});
