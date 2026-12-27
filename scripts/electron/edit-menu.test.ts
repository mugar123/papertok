import assert from 'node:assert/strict';
import test from 'node:test';
import { editMenu } from './edit-menu.ts';

const field: Parameters<ReturnType<typeof editMenu>['open']>[0] = {
  isEditable: true, formControlType: 'input-text', x: 41, y: 29, mediaType: 'none', hasImageContents: false,
  editFlags: {
    canUndo: true, canRedo: false, canCopy: true, canCut: true, canPaste: false,
    canSelectAll: true,
  },
  misspelledWord: 'titel', dictionarySuggestions: ['title', 'tile'],
};
function setup() {
  const calls: string[] = [];
  const menu = editMenu({
    copyImageAt(x, y) { calls.push(`image ${x},${y}`); },
    replaceMisspelling(word) { calls.push(word); },
    undo() { calls.push('undo'); }, redo() { calls.push('redo'); },
    cut() { calls.push('cut'); }, copy() { calls.push('copy'); },
    paste() { calls.push('paste'); }, selectAll() { calls.push('selectAll'); },
  });
  return { calls, menu };
}

test('the PaperTok menu gets suggestions and available edits, without field values', () => {
  const { menu, calls } = setup();
  const { commands, ticket } = menu.open(field)!;
  assert.deepEqual(commands.filter(item => item.suggestion).map(item => item.suggestion), ['title', 'tile']);
  assert.deepEqual(commands.filter(item => item.enabled && !item.suggestion).map(item => item.action), ['undo', 'cut', 'copy', 'selectAll']);
  assert.equal(menu.choose(ticket, 1), true);
  assert.deepEqual(calls, ['tile']);
  const locked = menu.open({ ...field, isEditable: false })!;
  assert.deepEqual(locked.commands.map(item => item.action), ['copy', 'selectAll']);
  const password = menu.open({ ...field, formControlType: 'input-password' })!;
  assert.deepEqual(password.commands.map(item => item.action), ['undo', 'redo', 'paste', 'selectAll']);
});

test('editing requires a current, enabled command and each menu allows one choice', () => {
  const { menu, calls } = setup();
  const stale = menu.open(field)!;
  const fresh = menu.open(field)!;
  const copy = fresh.commands.findIndex(c => c.action === 'copy');
  const paste = fresh.commands.findIndex(c => c.action === 'paste');
  assert.equal(menu.choose(stale.ticket, copy), false);
  assert.equal(menu.choose(fresh.ticket, copy), true);
  assert.equal(menu.choose(fresh.ticket, copy), false);
  assert.equal(menu.choose(menu.open(field)!.ticket, paste), false);
  assert.equal(menu.choose(menu.open(field)!.ticket, 'copy'), false);
  const leaving = menu.open(field)!;
  menu.reset();
  assert.equal(menu.choose(leaving.ticket, copy), false);
  assert.deepEqual(calls, ['copy']);
});

test('image copying requires decoded content at the original point and page menus stay with PaperTok', () => {
  const { menu, calls } = setup();
  const page = { ...field, formControlType: 'none' as const, isEditable: false };
  assert.equal(menu.open(page), undefined);
  const image = { ...page, mediaType: 'image' as const };
  assert.equal(menu.open(image), undefined);
  const { commands, ticket } = menu.open({ ...image, hasImageContents: true })!;
  assert.deepEqual(commands.map(item => item.action), ['copyImage']);
  assert.equal(menu.choose(ticket, 0), true);
  assert.deepEqual(calls, ['image 41,29']);
});
