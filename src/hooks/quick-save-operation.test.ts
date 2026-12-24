import test from 'node:test';
import assert from 'node:assert/strict';
import { markThenConfirm, saveRequests, unmarkThenConfirm, writeSaveDestinations } from './quick-save-operation.ts';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('a tap while a save waits for Firestore is kept, shown at once and run once the save settles', async () => {
  const requests = saveRequests();
  const write = deferred();
  const runs: boolean[] = [];
  let notified = 0;
  requests.subscribe(() => { notified += 1; });
  const run = (target: boolean) => { runs.push(target); return (runs.length === 1 ? write.promise : Promise.resolve()).then(() => target); };

  const first = requests.tap('reader/paper', true, run);
  assert.equal(requests.wanted('reader/paper'), true, 'the first press is visible while its write runs');
  const second = requests.tap('reader/paper', false, run);
  assert.deepEqual(runs, [true], 'one operation at a time');
  assert.equal(requests.wanted('reader/paper'), false, 'the button shows the second tap before the first save settles');
  assert.ok(notified > 0);
  write.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(runs, [true, false]);
  assert.equal(requests.wanted('reader/paper'), undefined);
});

test('taps while an operation runs leave only the last one, and a refused operation still lets it run', async () => {
  const requests = saveRequests();
  const write = deferred();
  const runs: boolean[] = [];
  const run = (target: boolean) => { runs.push(target); return (runs.length === 1 ? write.promise : Promise.resolve()).then(() => target); };

  const first = requests.tap('reader/paper', false, run);
  void requests.tap('reader/paper', true, run);
  void requests.tap('reader/paper', false, run);
  const last = requests.tap('reader/paper', true, run);
  assert.equal(requests.wanted('reader/paper'), true);
  write.reject(new Error('permission-denied'));
  await assert.rejects(first, /permission-denied/);
  await last;
  assert.deepEqual(runs, [false, true], 'one follow-up, toward the last state asked for');
});

test('the follow-up starts from the state the running operation left, not from the screen', async () => {
  const requests = saveRequests();
  const write = deferred();
  const calls: Array<[boolean, boolean | undefined]> = [];
  // A save that is refused and taken back: the paper is left unsaved.
  const refusedSave = (target: boolean, from: boolean | undefined) => { calls.push([target, from]); return write.promise.then(() => false); };
  const run = async (target: boolean, from: boolean | undefined) => { calls.push([target, from]); return target; };

  const first = requests.tap('reader/paper', true, refusedSave);
  const second = requests.tap('reader/paper', false, run);
  write.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(calls, [[true, undefined], [false, false]]);

  await requests.tap('reader/paper', true, run);
  assert.deepEqual(calls.at(-1), [true, undefined], 'a new chain reads the screen again');
});

test('another paper never waits on a running operation', async () => {
  const requests = saveRequests();
  const write = deferred();
  requests.tap('reader/a', true, () => write.promise.then(() => true)).catch(() => {});
  let other = 0;
  await requests.tap('reader/b', true, async () => { other += 1; return true; });
  assert.equal(other, 1);
  assert.equal(requests.wanted('reader/b'), undefined);
  write.resolve();
});

function save({ alreadySaved = false } = {}) {
  const calls: string[] = [];
  const document = deferred();
  const pending = markThenConfirm({
    alreadySaved,
    issued: document.promise,
    mark: async () => { calls.push('mark'); },
    unmark: async () => { calls.push('unmark'); },
    confirm: async () => { calls.push('confirm'); },
    onSaved: () => { calls.push('saved'); },
  });
  return { calls, document, pending };
}

test('a save fills the button before Firestore answers', async () => {
  const s = save();
  assert.deepEqual(s.calls, ['mark']);
  s.document.resolve();
  await s.pending;
  assert.deepEqual(s.calls, ['mark', 'confirm', 'saved']);
});

test('a refused save puts the button back and reports the refusal', async () => {
  const s = save();
  s.document.reject(new Error('permission-denied'));
  await assert.rejects(s.pending, /permission-denied/);
  assert.deepEqual(s.calls, ['mark', 'unmark']);
});

test('a refused Undo on a paper saved again by hand leaves that save alone', async () => {
  const s = save({ alreadySaved: true });
  s.document.reject(new Error('unavailable'));
  await assert.rejects(s.pending, /unavailable/);
  assert.deepEqual(s.calls, ['mark']);
});

test('a confirmed new save reports once after both writes, while a refused confirmation reports nothing', async () => {
  const document = deferred();
  const membership = deferred();
  const events: string[] = [];
  const pending = markThenConfirm({
    alreadySaved: false,
    issued: document.promise,
    mark: async () => {},
    unmark: async () => {},
    confirm: () => membership.promise,
    onSaved: () => { events.push('saved'); },
  });
  assert.deepEqual(events, []);
  document.resolve();
  await Promise.resolve();
  assert.deepEqual(events, []);
  membership.resolve();
  await pending;
  assert.deepEqual(events, ['saved']);

  const refusedEvents: string[] = [];
  await assert.rejects(markThenConfirm({
    alreadySaved: false,
    issued: null,
    mark: async () => {},
    unmark: async () => {},
    confirm: async () => { throw new Error('permission-denied'); },
    onSaved: () => { refusedEvents.push('saved'); },
  }), /permission-denied/);
  assert.deepEqual(refusedEvents, []);
});

test('restoring an already saved paper does not report another save', async () => {
  const events: string[] = [];
  await markThenConfirm({
    alreadySaved: true,
    issued: null,
    mark: async () => {},
    unmark: async () => {},
    confirm: async () => {},
    onSaved: () => { events.push('saved'); },
  });
  assert.deepEqual(events, []);
});

test('a save waits for its interaction write and never reports a refused saved mark', async () => {
  const interaction = deferred();
  const events: string[] = [];
  const pending = markThenConfirm({
    alreadySaved: false,
    issued: Promise.resolve(),
    mark: () => interaction.promise,
    unmark: async () => { events.push('unmarked'); },
    confirm: async () => {},
    onSaved: () => { events.push('saved'); },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, []);
  interaction.resolve();
  await pending;
  assert.deepEqual(events, ['saved']);

  const refusedEvents: string[] = [];
  const refusal = new Error('interaction-write-refused');
  const refused = Promise.reject(refusal);
  void refused.catch(() => {});
  await assert.rejects(markThenConfirm({
    alreadySaved: false,
    issued: Promise.resolve(),
    mark: () => refused,
    unmark: async () => { refusedEvents.push('unmarked'); },
    confirm: async () => {},
    onSaved: () => { refusedEvents.push('saved'); },
  }), error => error === refusal);
  assert.deepEqual(refusedEvents, ['unmarked']);
});

test('removal waits for the saved-state write even when no list holds the paper', async () => {
  const interaction = deferred();
  const events: string[] = [];
  const pending = unmarkThenConfirm({
    unmark: () => interaction.promise,
    confirm: async () => { events.push('confirmed'); return true; },
    restore: async () => { events.push('restored'); },
    onRemoved: () => { events.push('removed'); },
  });
  await Promise.resolve();
  assert.deepEqual(events, []);
  interaction.resolve();
  assert.equal(await pending, true);
  assert.deepEqual(events, ['confirmed', 'removed']);
});

test('a refused saved-state write restores the mark and never reports removal', async () => {
  const events: string[] = [];
  const refusal = new Error('permission-denied');
  const interaction = Promise.reject(refusal);
  void interaction.catch(() => {});
  await assert.rejects(unmarkThenConfirm({
    unmark: () => interaction,
    confirm: async () => true,
    restore: async () => { events.push('restored'); },
    onRemoved: () => { events.push('removed'); },
  }), error => error === refusal);
  assert.deepEqual(events, ['restored']);
});

test('a refused Read later write or incomplete list lookup does not report removal', async () => {
  for (const incomplete of [false, true]) {
    const events: string[] = [];
    const pending = unmarkThenConfirm({
      unmark: async () => {},
      confirm: async () => {
        if (incomplete) return null;
        throw new Error('read-later-write-refused');
      },
      restore: async () => { events.push('restored'); },
      onRemoved: () => { events.push('removed'); },
    });
    if (incomplete) assert.equal(await pending, null);
    else await assert.rejects(pending, /read-later-write-refused/);
    assert.deepEqual(events, ['restored']);
  }
});

test('a refused Read later write leaves persisted list memberships intact for removal and Undo', async () => {
  for (const removing of [false, true]) {
    const lists = new Set(removing ? ['reading'] : []);
    await assert.rejects(writeSaveDestinations({
      previousReadLater: removing,
      nextReadLater: !removing,
      writeReadLater: async () => { throw new Error('read-later-refused'); },
      writeLists: async () => {
        if (removing) lists.delete('reading');
        else lists.add('reading');
      },
    }), /read-later-refused/);
    assert.deepEqual([...lists], removing ? ['reading'] : []);
  }
});

test('a refused list batch restores the previous persisted Read later value for removal and Undo', async () => {
  for (const previousReadLater of [false, true]) {
    let readLater = previousReadLater;
    await assert.rejects(writeSaveDestinations({
      previousReadLater,
      nextReadLater: !previousReadLater,
      writeReadLater: async value => { readLater = value; },
      writeLists: async () => { throw new Error('membership-refused'); },
    }), /membership-refused/);
    assert.equal(readLater, previousReadLater);
  }
});

test('a list choice queued behind a removal stays visible until a duplicate check settles', async () => {
  const requests = saveRequests();
  const removal = deferred();
  const lookup = deferred();
  const shown: (boolean | undefined)[] = [];
  requests.subscribe(() => { shown.push(requests.wanted('paper')); });
  const first = requests.tap('paper', false, () => removal.promise.then(() => false));
  const choice = requests.after('paper', () => lookup.promise, { saveToList: true });
  assert.deepEqual(shown, [false, true]);
  removal.resolve();
  await first;
  assert.equal(requests.wanted('paper'), true);
  lookup.resolve();
  await choice;
  assert.deepEqual(shown, [false, true, undefined]);
  assert.equal(requests.running('paper'), false);
});

test('a failed list check cannot clear the next tap or consume its write', async () => {
  const requests = saveRequests();
  const lookup = deferred();
  const write = deferred();
  const targets: boolean[] = [];
  const choice = requests.after('paper', () => lookup.promise, { saveToList: true });
  const tap = requests.tap('paper', false, async target => {
    targets.push(target);
    await write.promise;
    return target;
  });
  assert.equal(requests.wanted('paper'), false);
  assert.deepEqual(targets, []);
  lookup.reject(new Error('Unavailable'));
  await assert.rejects(choice, /Unavailable/);
  assert.equal(requests.wanted('paper'), false);
  assert.deepEqual(targets, [false]);
  write.resolve();
  await tap;
  assert.equal(requests.wanted('paper'), undefined);
});

test('two explicit list choices wait for the last write even when the first choice fails', async () => {
  const requests = saveRequests();
  const first = deferred();
  const steps: string[] = [];
  const start = requests.tap('reader/paper', true, () => first.promise.then(() => true));
  const listA = requests.after('reader/paper', async () => { steps.push('A'); throw new Error('List removed'); });
  const listB = requests.after('reader/paper', async () => { steps.push('B'); });
  await requests.after('reader/other', async () => { steps.push('other'); });
  assert.deepEqual(steps, ['other']);
  first.resolve();
  await start;
  await assert.rejects(listA, /List removed/);
  await listB;
  assert.deepEqual(steps, ['other', 'A', 'B']);
});

test('a later list choice or a tap supersedes the earlier Undo result for this paper alone', async () => {
  const requests = saveRequests();
  const write = deferred();
  const results: Record<string, boolean> = {};
  const undo = requests.after('reader/paper', async latest => {
    await write.promise;
    results.undo = latest();
  });
  const list = requests.after('reader/paper', async latest => { results.list = latest(); });
  const tap = requests.tap('reader/paper', true, async () => true);
  const other = requests.after('reader/other', async latest => {
    await write.promise;
    results.other = latest();
  });
  write.resolve();
  await Promise.all([undo, list, tap, other]);
  assert.deepEqual(results, { undo: false, other: true, list: false });
});

test('taps on either side of an explicit undo cannot replace one another', async () => {
  const requests = saveRequests();
  const writing = deferred();
  const order: string[] = [];
  const tap = async (target: boolean) => { order.push(target ? 'save' : 'remove'); return target; };
  const save = requests.tap('paper', true, () => writing.promise.then(() => true));
  const remove = requests.tap('paper', false, tap);
  const undo = requests.after('paper', async () => { order.push('undo'); });
  const again = requests.tap('paper', true, tap);
  writing.resolve();
  await Promise.all([save, remove, undo, again]);
  assert.deepEqual(order, ['remove', 'undo', 'save']);
  assert.equal(requests.wanted('paper'), undefined);
});
