import assert from 'node:assert/strict';
import test from 'node:test';
import { toast } from 'sonner';
import { beginSaveNotice, destinationNotice, isLatestSaveNotice, pendingSaveNotice, savePressNotice } from './picker-undo-toast.ts';
import { actionStart } from '../ui/toast.ts';

globalThis.requestAnimationFrame ??= callback => Number(setTimeout(() => callback(0), 0));
const titles = () => toast.getToasts().flatMap(notice => 'title' in notice ? [notice.title] : []);
const action = { label: 'Undo', onClick: () => {} };

for (const conflict of [false, true]) {
  test(`a note retry after ${conflict ? 'a conflict' : 'a refusal'} keeps an earlier bookmark failure relevant`, t => {
    t.after(() => { toast.dismiss(); });
    const paperId = 'note-retry-' + conflict;
    const bookmark = toast.success('Saved to Read later', savePressNotice(paperId, action));
    toast.dismiss(bookmark);
    const note = pendingSaveNotice(paperId, actionStart(), 'Saving changes…');
    if (conflict) note.dismiss();
    else toast.dismiss(note.fail('Could not save your note'));
    pendingSaveNotice(paperId, actionStart(), 'Saving changes…').confirm('Changes saved', { metadataOnly: true });
    assert.equal(isLatestSaveNotice(paperId, bookmark, { destinationsOnly: true }), true);
    pendingSaveNotice(paperId, actionStart(), 'Saving changes…').confirm('Saved to Methods');
    assert.equal(isLatestSaveNotice(paperId, bookmark, { destinationsOnly: true }), false);
  });
}

test('a save replaces the previous action for that paper while its exit is still running', t => {
  t.after(() => { toast.dismiss(); });

  const a = beginSaveNotice('issue:1');
  const b = beginSaveNotice('issue:1:appendix');
  toast.success('Saved to Read later', { id: a });
  toast.success('Saved to Reading', { id: b });

  const next = beginSaveNotice('issue:1');
  toast('Removed from your saved papers', { id: next });
  assert.notEqual(next, a);
  assert.deepEqual(titles(), ['Saved to Reading', 'Removed from your saved papers']);
});

test('each press has its own notice and only the latest can change that paper', t => {
  t.after(() => { toast.dismiss(); });

  const first = savePressNotice('issue:2', action);
  toast.success('Saved to Read later', first);
  const second = savePressNotice('issue:2', action);
  toast('Removed from your saved papers', second);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(titles(), ['Saved to Read later', 'Removed from your saved papers']);
  const earlier = toast.getToasts().find(shown => shown.id === first.id);
  assert.ok(earlier && !('action' in earlier && earlier.action));

  toast.success('Saved to Read later', savePressNotice('issue:3', action));
  toast.success('Saved to Read later', savePressNotice('issue:2', action));
  assert.deepEqual(titles(), ['Saved to Read later', 'Removed from your saved papers', 'Saved to Read later', 'Saved to Read later']);
  assert.equal(toast.getToasts().filter(shown => 'action' in shown && Boolean(shown.action)).length, 2, 'one current action per paper');
  assert.notEqual(toast.getToasts().at(-1)?.id, first.id, 'the paper pressed last has the newest notice');
});

test('a press after the paper’s notice was put away, or given to a list choice, starts a new notice', t => {
  t.after(() => { toast.dismiss(); });

  const first = savePressNotice('issue:4', action);
  toast.success('Saved to Read later', first);
  toast.dismiss(first.id);
  const second = savePressNotice('issue:4', action);
  toast('Removed from your saved papers', second);
  assert.notEqual(second.id, first.id);

  toast.success('Saved to Reading', { id: beginSaveNotice('issue:4') });
  assert.deepEqual(titles(), ['Saved to Reading'], 'the list choice put the press’s notice away');
  const third = savePressNotice('issue:4', action);
  toast('Removed from your saved papers', third);
  assert.deepEqual(titles(), ['Removed from your saved papers']);
});

test('the picker names removed destinations, including a move from Read later to a list', () => {
  assert.deepEqual(destinationNotice([], ['Methods']), { title: 'Removed from Methods' });
  assert.deepEqual(destinationNotice([], ['Read later', 'Methods']), { title: 'Removed from Read later and Methods' });
  assert.deepEqual(destinationNotice(['References'], ['Read later']), { title: 'Saved to References', description: 'Removed from Read later' });
  assert.deepEqual(destinationNotice([], []), { title: 'Changes saved' });
});

test('a late press on a prior Undo does nothing, even after the newer notice leaves', t => {
  t.after(() => { toast.dismiss(); });
  let undos = 0;
  const previous = savePressNotice('article', { label: 'Undo', onClick: () => { undos++; } });
  toast('Removed from your saved papers', previous);
  const next = toast.success('Saved to Read later', savePressNotice('article', action));
  toast.dismiss(next);
  const event = new Event('click', { cancelable: true });
  previous.action.onClick(event);
  assert.equal(undos, 0);
  assert.ok(event.defaultPrevented);
});
