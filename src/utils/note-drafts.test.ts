import assert from 'node:assert/strict';
import test from 'node:test';
import { createNoteDrafts, forgetNoteDrafts, noteDraftsFor } from './note-drafts.ts';

const at = (quote: string) => ({ sectionId: 's1', paragraphIndex: 0, quote });
const here = at('the words');
const failure = { passage: here, base: '', message: 'Could not save.' };
type Drafts = ReturnType<typeof createNoteDrafts>;
/** Adjusts the words of `from` onto `passage`. A field with nothing written in it was opened on “others”. */
const move = (drafts: Drafts, from: string, to: string, passage: ReturnType<typeof at>, saved?: string) =>
  drafts.move({ id: from, passage: drafts.read(from)?.passage ?? at('others') }, { id: to, passage }, saved);
/** The ids Notes lists as unsaved. */
const held = (drafts: Drafts) => drafts.list().filter(item => item.held).map(item => item.id);
/** The unsaved cards of Notes: the words of each, or what it says was not saved if it has none. */
const cards = (drafts: Drafts) => Object.fromEntries(drafts.list().filter(item => item.held)
  .map(({ id, worded, failed }) => [id, worded ? drafts.read(id)?.note : failed?.color ? { highlight: failed.color } : { note: 'still there' }]));

test('words are kept over the note they were begun on until they are saved or dropped', () => {
  const drafts = createNoteDrafts();
  drafts.type('h1', 'Mi', here, 'Old.');
  // The note under them changes while they are typed: they are still over the one the reader saw.
  drafts.type('h1', 'Mine.', here, 'Theirs.');
  assert.deepEqual([drafts.read('h1')?.note, drafts.read('h1')?.base], ['Mine.', 'Old.']);
  assert.deepEqual(held(drafts), ['h1']);
  assert.equal(drafts.land('h1', 'Mine.', 'Mine.'), true);
  assert.equal(drafts.read('h1'), undefined);
  assert.deepEqual(held(drafts), []);
});

test('the list stays the same while words are typed, and changes as they start or stop being a note', () => {
  const drafts = createNoteDrafts();
  let changes = 0;
  const stop = drafts.subscribe(() => { changes += 1; });
  drafts.type('h1', 'M', here, '');
  const list = drafts.list();
  drafts.type('h1', 'Mine.', here, '');
  assert.equal(drafts.list(), list);
  assert.equal(changes, 2);
  drafts.type('h1', ' ', here, '');
  assert.deepEqual(held(drafts), []);
  drafts.type('h2', 'Another.', at('others'), '');
  drafts.type('h1', 'Again.', here, '');
  assert.deepEqual(held(drafts), ['h2', 'h1'], 'the latest begun goes first, and stays there');
  // Typed back to the note it has, there is nothing to save.
  drafts.cancel('h2');
  drafts.type('h2', 'Old.', at('others'), 'Old.');
  assert.deepEqual(held(drafts), ['h1']);
  stop();
  const told = changes;
  drafts.cancel('h1');
  assert.equal(changes, told);
});

test('a field left empty changes nothing, and what was sent and not saved is back in it', () => {
  const drafts = createNoteDrafts();
  drafts.type('h1', '', here, 'Old.');
  drafts.leave('h1');
  assert.deepEqual([drafts.read('h1')?.note, held(drafts)], ['Old.', []], 'the note is still on its highlight');
  // Words that were never sent are gone once they are deleted.
  drafts.type('h2', 'Mine.', at('others'), '');
  drafts.type('h2', ' ', at('others'), '');
  drafts.leave('h2');
  assert.equal(drafts.read('h2'), undefined);

  // An edit and a new note, emptied after they failed.
  drafts.fail('h1', { ...failure, sent: 'New.', base: 'Old.' });
  drafts.type('h1', '', here, 'Old.');
  drafts.fail('h2', { ...failure, passage: at('others'), sent: 'Sent.', color: 'teal' });
  drafts.type('h2', '', at('others'), '');
  assert.deepEqual(cards(drafts), {});
  drafts.leave('h1');
  drafts.leave('h2');
  assert.deepEqual(cards(drafts), { h2: 'Sent.', h1: 'New.' });
  // And before: the field was opened on what looked saved, and is still open.
  drafts.land('h2', 'Sent.', 'Sent.');
  drafts.type('h2', '', at('others'), 'Sent.');
  drafts.fail('h2', { ...failure, passage: at('others'), sent: 'Sent.', color: 'teal' });
  assert.equal(drafts.read('h2')?.note, '');
  drafts.leave('h2');
  assert.deepEqual(cards(drafts), { h2: 'Sent.', h1: 'New.' });
  // One thrown away does not come back.
  drafts.cancel('h1');
  drafts.type('h1', '', here, 'Old.');
  drafts.leave('h1');
  assert.deepEqual([cards(drafts), drafts.read('h1')?.note], [{ h2: 'Sent.' }, 'Old.']);
  // A note being taken off is empty as it is.
  drafts.fail('h3', { ...failure, sent: '', base: 'Old.' });
  drafts.leave('h3');
  assert.deepEqual(cards(drafts), { h3: { note: 'still there' }, h2: 'Sent.' });
});

test('words typed in a field with nothing of the reader’s are over the note its highlight has then', () => {
  const drafts = createNoteDrafts();
  drafts.type('h1', 'New.', here, 'Old.');
  drafts.cancel('h1');
  drafts.type('h1', 'From elsewhere. Mine.', here, 'From elsewhere.');
  assert.equal(drafts.read('h1')?.base, 'From elsewhere.');
});

test('words go with their passage as it is adjusted, and leave what they meet where it was', () => {
  const drafts = createNoteDrafts();
  drafts.type('h1', 'Mine.', here, '');
  move(drafts, 'h1', 'h2', at('the words and'));
  assert.deepEqual(cards(drafts), { h2: 'Mine.' });
  assert.deepEqual(drafts.read('h2')?.passage, at('the words and'));
  move(drafts, 'h2', 'h2', at('the words and'));
  move(drafts, 'h1', 'h7', here);
  assert.deepEqual(cards(drafts), { h2: 'Mine.' });

  // Onto a note that was not saved, a highlight that was not, and one that was, with its note.
  drafts.type('h3', 'Unsaved.', at('a note'), '');
  drafts.fail('h4', { ...failure, passage: at('a highlight'), sent: '', color: 'violet' });
  move(drafts, 'h2', 'h3', at('a note'));
  assert.deepEqual(cards(drafts), { h4: { highlight: 'violet' }, h3: 'Mine.\n\nUnsaved.' });
  move(drafts, 'h3', 'h4', at('a highlight'));
  assert.deepEqual(cards(drafts), { h4: 'Mine.', h3: 'Unsaved.' });
  assert.equal(drafts.list().find(item => item.id === 'h4')?.failed?.color, 'violet', 'it is still to be saved in its colour');
  move(drafts, 'h4', 'h5', at('a highlight with a note'), 'Saved.');
  assert.deepEqual([cards(drafts), drafts.read('h5')?.base], [{ h5: 'Mine.\n\nSaved.', h4: { highlight: 'violet' }, h3: 'Unsaved.' }, 'Saved.']);
  // Words typed there move on with all there was in the field.
  drafts.type('h5', 'Mine.\n\nSaved. And this.', at('a highlight with a note'), 'Saved.');
  move(drafts, 'h5', 'h6', at('no highlight'));
  assert.deepEqual(cards(drafts), { h6: 'Mine.\n\nSaved. And this.', h4: { highlight: 'violet' }, h3: 'Unsaved.' });
  assert.equal(drafts.read('h6')?.base, '');

  // The note of a highlight that is gone stays behind: written again, it is one to save.
  drafts.fail('h8', { ...failure, sent: 'New.', base: 'Old.' });
  move(drafts, 'h8', 'h9', at('elsewhere'));
  drafts.type('h9', 'Old.', at('elsewhere'), '');
  assert.equal(cards(drafts).h9, 'Old.');
  // An edit begun before the note changed on another device is still one of the note it was begun on.
  drafts.type('h10', 'New.', at('an edit'), 'Old.');
  move(drafts, 'h9', 'h10', at('an edit'), 'Theirs.');
  assert.deepEqual([drafts.read('h10')?.note, drafts.read('h10')?.base], ['Old.\n\nNew.', 'Old.']);
  // The note of a highlight they only passed over does not go on with them.
  drafts.type('h11', 'Mine.', at('others'), '');
  move(drafts, 'h11', 'h12', at('a highlight'), 'Saved.');
  move(drafts, 'h12', 'h13', at('further on'));
  assert.deepEqual([drafts.read('h13')?.note, drafts.read('h12')], ['Mine.', undefined]);
});

test('thrown away or left with nothing written, words that met others leave both as they were', () => {
  for (const close of ['cancel', 'leave'] as const) {
    const drafts = createNoteDrafts();
    const mine = () => drafts.fail('h1', { ...failure, sent: '', color: 'teal' });
    mine();
    drafts.type('h2', 'Unsaved. ', at('a note'), '');
    const before = cards(drafts);
    // A highlight that was not saved, with its field open, onto a note that was not either.
    move(drafts, 'h1', 'h2', at('a note'));
    const { failed, highlight } = drafts.read('h2')!;
    assert.deepEqual([cards(drafts), failed?.color, highlight?.color], [{ h2: 'Unsaved. ' }, 'teal', 'teal'], 'both go in its colour');
    drafts[close]('h2');
    assert.deepEqual(cards(drafts), before, close);
    // Onto a highlight with a note: that one is saved, and in its own colour.
    move(drafts, 'h1', 'h3', at('a highlight'), 'Saved.');
    assert.deepEqual([drafts.read('h3')?.note, drafts.read('h3')?.failed], ['Saved.', undefined]);
    drafts[close]('h3');
    assert.deepEqual(cards(drafts), before, close);
    // A field with nothing in it, onto either of the two.
    for (const [id, passage] of [['h1', here], ['h2', at('a note')]] as const) {
      move(drafts, 'h9', id, passage);
      drafts[close](id);
      assert.deepEqual(cards(drafts), before, close);
    }
    // A space typed there is nothing written.
    move(drafts, 'h1', 'h2', at('a note'));
    drafts.type('h2', 'Unsaved.  ', at('a note'), '');
    drafts[close]('h2');
    assert.deepEqual(cards(drafts), before, close);
    // Emptied there, or with that refused.
    move(drafts, 'h1', 'h3', at('a highlight'), 'Saved.');
    drafts.type('h3', '', at('a highlight'), 'Saved.');
    drafts.fail('h3', { ...failure, passage: at('a highlight'), sent: '', base: 'Saved.' });
    drafts[close]('h3');
    assert.deepEqual(cards(drafts), close === 'cancel' ? before : { ...before, h3: { note: 'still there' } }, close);
    // Thrown away since, they do not come back with the card they were on.
    drafts.discard('h1');
    drafts.cancel('h3');
    assert.deepEqual(cards(drafts), { h2: 'Unsaved. ' }, close);
  }
  // Words of the reader's own are only left out if they are thrown away.
  const drafts = createNoteDrafts();
  drafts.type('h1', 'Mine.', here, '');
  drafts.type('h2', 'Unsaved.', at('a note'), '');
  move(drafts, 'h1', 'h2', at('a note'));
  drafts.leave('h2');
  assert.deepEqual(cards(drafts), { h2: 'Mine.\n\nUnsaved.' });
  // Refused together, they are still two.
  drafts.fail('h2', { ...failure, passage: at('a note'), sent: 'Mine.\n\nUnsaved.', color: 'teal' });
  drafts.cancel('h2');
  assert.deepEqual(cards(drafts), { h2: 'Unsaved.' });
  // Words highlighted again since keep that highlight, not the one there was.
  drafts.fail('h1', { ...failure, sent: '', color: 'teal' });
  move(drafts, 'h1', 'h2', at('a note'));
  drafts.fail('h1', { ...failure, sent: '', color: 'violet' });
  drafts.cancel('h2');
  assert.deepEqual([held(drafts), cards(drafts).h1], [['h1', 'h2'], { highlight: 'violet' }]);
});

test('words that were refused are back if they are deleted by hand, wherever they were taken, and not if they are thrown away', () => {
  const refused = 'Mine.';
  /** They go onto a note of another passage, which the account has if `saved`. */
  const onto = (saved?: string, typed = refused) => {
    const drafts = createNoteDrafts();
    drafts.fail('h1', { ...failure, sent: refused, color: 'teal' });
    drafts.type('h1', typed, here, '');
    if (saved === undefined) drafts.fail('h2', { ...failure, passage: at('a note'), sent: 'Theirs.', color: 'violet' });
    move(drafts, 'h1', 'h2', at('a note'), saved);
    return drafts;
  };
  for (const saved of [undefined, 'Theirs.']) {
    const theirs = saved ? {} : { h2: 'Theirs.' };
    const thrown = onto(saved);
    assert.deepEqual(cards(thrown), { h2: 'Mine.\n\nTheirs.' });
    thrown.cancel('h2');
    assert.deepEqual(cards(thrown), theirs);
    for (const sentThere of [false, true]) {
      // The note that was there is all that is left: also if both were refused there.
      const drafts = onto(saved);
      if (sentThere) drafts.fail('h2', { ...failure, passage: at('a note'), sent: 'Mine.\n\nTheirs.', base: saved ?? '', color: 'violet' });
      drafts.type('h2', 'Theirs.', at('a note'), saved ?? '');
      drafts.leave('h2');
      assert.deepEqual(cards(drafts), { ...theirs, h1: refused });
    }
    const emptied = onto(saved);
    emptied.type('h2', '', at('a note'), saved ?? '');
    emptied.leave('h2');
    assert.deepEqual(cards(emptied), { ...theirs, h1: refused });
  }
  // The note they were over lands.
  const drafts = onto(undefined, '');
  assert.equal(drafts.land('h2', 'Theirs.', 'Theirs.', true), true);
  assert.deepEqual(cards(drafts), { h1: refused });

  // Refused together there, they go on by themselves, as they were.
  const alone = onto();
  alone.fail('h2', { ...failure, passage: at('a note'), sent: 'Mine.\n\nTheirs.', color: 'violet' });
  move(alone, 'h2', 'h3', at('further on'));
  assert.deepEqual(cards(alone), { h3: refused, h2: 'Theirs.' });
  alone.type('h3', '', at('further on'), '');
  alone.leave('h3');
  assert.deepEqual(cards(alone), { h3: refused, h2: 'Theirs.' });
  // Refused there, with what was typed since, they go on as words that were refused.
  const further = onto();
  further.fail('h2', { ...failure, passage: at('a note'), sent: 'Mine.\n\nTheirs.', color: 'violet' });
  further.type('h2', 'Mine.\n\nTheirs. More.', at('a note'), '');
  move(further, 'h2', 'h3', at('further on'));
  assert.deepEqual([cards(further), further.read('h3')?.failed?.message], [{ h3: 'Mine.\n\nTheirs. More.', h2: 'Theirs.' }, failure.message]);
  further.type('h3', '', at('further on'), '');
  further.leave('h3');
  assert.deepEqual(cards(further), { h3: 'Mine.\n\nTheirs.', h2: 'Theirs.' });
  // So do those refused on a highlight with no note, which adds nothing to them.
  const passing = createNoteDrafts();
  passing.fail('h2', { ...failure, passage: at('a highlight'), sent: '', color: 'violet' });
  passing.type('h1', refused, here, '');
  move(passing, 'h1', 'h2', at('a highlight'));
  passing.fail('h2', { ...failure, passage: at('a highlight'), sent: refused, color: 'violet' });
  move(passing, 'h2', 'h3', at('further on'));
  passing.type('h3', '', at('further on'), '');
  passing.leave('h3');
  assert.deepEqual(cards(passing), { h3: refused, h2: { highlight: 'violet' } });
  // Written and refused on one card on the way to another, they are back on the words their field was opened on.
  const passed = createNoteDrafts();
  passed.fail('h1', { ...failure, sent: '', color: 'teal' });
  passed.fail('h2', { ...failure, passage: at('a note'), sent: 'Theirs.', color: 'violet' });
  move(passed, 'h3', 'h1', here);
  passed.type('h1', refused, here, '');
  passed.fail('h1', { ...failure, sent: refused, color: 'teal' });
  move(passed, 'h1', 'h2', at('a note'));
  passed.type('h2', '', at('a note'), '');
  passed.leave('h2');
  assert.deepEqual(cards(passed), { h1: { highlight: 'teal' }, h2: 'Theirs.', h3: refused });
  assert.deepEqual(passed.read('h3')?.passage, at('others'));
  // And those written over others that were.
  further.type('h4', 'Another.', at('more'), 'Sent.');
  further.fail('h4', { ...failure, passage: at('more'), sent: 'Sent.', color: 'teal' });
  further.fail('h4', { ...failure, passage: at('more'), sent: 'Another.', color: 'teal' });
  move(further, 'h4', 'h5', at('and more'));
  assert.equal(further.read('h5')?.failed?.message, failure.message);
  further.type('h5', '', at('and more'), '');
  further.leave('h5');
  assert.deepEqual([cards(further).h5, cards(further).h4], ['Another.', 'Sent.']);
});

test('a save that fails gives its words back, under what was typed since', () => {
  const drafts = createNoteDrafts();
  // Refused with its field still open, it is what the field has.
  drafts.type('h1', 'Mine. ', here, '');
  drafts.fail('h1', { ...failure, sent: 'Mine.', color: 'teal' });
  assert.deepEqual([drafts.read('h1')?.note, cards(drafts)], ['Mine. ', { h1: 'Mine. ' }]);
  drafts.cancel('h1');
  assert.equal(drafts.read('h1'), undefined);

  // Given up on later, with its highlight closed or being written on again.
  drafts.fail('h1', { ...failure, sent: 'Sent.', base: 'Old.' });
  assert.deepEqual([cards(drafts), drafts.read('h1')?.base], [{ h1: 'Sent.' }, 'Old.']);
  drafts.land('h1', 'Sent.', 'Sent.');
  drafts.type('h1', 'Another.', here, 'Sent.');
  drafts.fail('h1', { ...failure, sent: 'Sent.', base: 'Old.' });
  assert.deepEqual([cards(drafts), drafts.read('h1')?.base], [{ h1: 'Another.' }, 'Old.']);
  drafts.cancel('h1');
  assert.deepEqual(cards(drafts), { h1: 'Sent.' });
  drafts.cancel('h1');
  assert.deepEqual([cards(drafts), drafts.read('h1')?.note], [{}, 'Old.']);

  // The words typed over it move on by themselves.
  drafts.type('h2', 'Another.', at('others'), 'Sent.');
  drafts.fail('h2', { ...failure, passage: at('others'), sent: 'Sent.', color: 'teal' });
  move(drafts, 'h2', 'h3', at('others and'));
  assert.deepEqual([cards(drafts), drafts.read('h3')?.failed], [{ h3: 'Another.', h2: 'Sent.' }, undefined]);
  drafts.cancel('h3');
  assert.deepEqual(held(drafts), ['h2']);
  // Words taken to a note while it was being saved leave it there when it fails.
  drafts.type('h4', 'Mine.', at('more'), '');
  move(drafts, 'h4', 'h5', at('a note'), 'Sent too.');
  drafts.fail('h5', { ...failure, passage: at('a note'), sent: 'Sent too.', color: 'teal' });
  assert.deepEqual(cards(drafts), { h5: 'Mine.\n\nSent too.', h2: 'Sent.' });
  drafts.cancel('h5');
  assert.deepEqual(cards(drafts), { h5: 'Sent too.', h2: 'Sent.' });
  // Also if nothing was taken there: a field left empty, or a highlight that was not saved.
  drafts.discard('h5');
  drafts.fail('h4', { ...failure, passage: at('more'), sent: '', color: 'violet' });
  for (const from of ['h6', 'h4']) {
    move(drafts, from, 'h5', at('a note'), 'Sent too.');
    drafts.fail('h5', { ...failure, passage: at('a note'), sent: 'Sent too.', color: 'teal' });
    drafts.cancel('h5');
    assert.deepEqual(cards(drafts), { h5: 'Sent too.', h4: { highlight: 'violet' }, h2: 'Sent.' }, from);
    drafts.discard('h5');
  }
});

test('a save refused at once leaves what was not saved before it, under it', () => {
  const written = () => {
    const drafts = createNoteDrafts();
    drafts.type('h1', 'Another.', here, 'Sent.');
    drafts.fail('h1', { ...failure, sent: 'Sent.', color: 'teal' });
    return drafts;
  };
  // The words of the field, thrown away as they are or once they are back from having been deleted.
  for (const emptied of [false, true]) {
    const drafts = written();
    drafts.fail('h1', { ...failure, sent: 'Another.', color: 'teal' });
    if (emptied) {
      drafts.type('h1', '', here, '');
      drafts.leave('h1');
    }
    assert.deepEqual(cards(drafts), { h1: 'Another.' });
    drafts.cancel('h1');
    assert.deepEqual(cards(drafts), { h1: 'Sent.' });
  }

  // Typed back to the one under it, there is only that one.
  const same = written();
  same.fail('h1', { ...failure, sent: 'Another.', color: 'teal' });
  same.type('h1', 'Sent. ', here, '');
  same.leave('h1');
  assert.deepEqual(cards(same), { h1: 'Sent.' });
  same.cancel('h1');
  assert.deepEqual(cards(same), {});

  // A highlight on the same words: it is under both.
  const marked = written();
  marked.fail('h1', { ...failure, sent: '', color: 'violet' });
  assert.deepEqual(cards(marked), { h1: 'Another.' });
  marked.cancel('h1');
  assert.deepEqual(cards(marked), { h1: 'Sent.' });
  // Deleted by hand and left, the note that was sent is back.
  marked.type('h1', '', here, '');
  marked.leave('h1');
  assert.deepEqual(cards(marked), { h1: 'Sent.' });
  marked.cancel('h1');
  assert.deepEqual(cards(marked), { h1: { highlight: 'violet' } });
});

test('the note the account has, typed again, leaves nothing to save, and is kept if an edit lands in its place', () => {
  const drafts = createNoteDrafts();
  const said = () => drafts.list().find(item => item.id === 'h1')?.failed;
  // The edit gives it other words, or takes it off.
  for (const sent of ['New.', '']) for (const close of ['settle', 'leave'] as const) {
    const refused = () => drafts.fail('h1', { ...failure, sent, base: 'Old.' });
    // Over an edit that was not saved.
    refused();
    drafts.type('h1', 'Old. ', here, 'Old.');
    assert.deepEqual([cards(drafts), said()], [{}, undefined], 'nothing of it failed');
    drafts[close]('h1');
    assert.deepEqual([cards(drafts), said(), drafts.read('h1')?.note], [{}, undefined, 'Old.'], close);
    assert.equal(drafts.land('h1', sent, sent, true), true);
    assert.deepEqual(cards(drafts), { h1: 'Old.' }, close);
    drafts.discard('h1');
    // Over one still being saved, which looked saved.
    drafts.type('h1', 'Old.', here, sent);
    refused();
    drafts[close]('h1');
    assert.deepEqual([cards(drafts), said(), drafts.read('h1')?.note], [{}, undefined, 'Old.'], close);
    // It is not back from under it once a field opens there and goes.
    drafts.cancel('h1');
    assert.deepEqual([cards(drafts), drafts.read('h1')?.note], [{}, 'Old.'], close);
    drafts.discard('h1');
  }
  drafts.settle('h1');
  assert.equal(drafts.read('h1'), undefined);
});

test('a highlight that was not saved outlives the words written on it', () => {
  const drafts = createNoteDrafts();
  drafts.fail('h1', { ...failure, sent: '', color: 'teal' });
  assert.deepEqual(cards(drafts), { h1: { highlight: 'teal' } });
  drafts.type('h1', 'A thought.', here, '');
  assert.deepEqual(cards(drafts), { h1: 'A thought.' });
  drafts.cancel('h1');
  assert.deepEqual(cards(drafts), { h1: { highlight: 'teal' } });

  // Nor does it go with words that were sent and not saved either, refused at once or given up on.
  const alone = drafts.read('h1')?.failed;
  drafts.type('h1', 'A thought.', here, '');
  const { highlight } = drafts.read('h1')!;
  drafts.fail('h1', { ...failure, sent: 'A thought.', color: 'teal', highlight });
  drafts.land('h1', 'A thought.', 'A thought.');
  drafts.fail('h1', { ...failure, sent: 'A thought.', color: 'teal', highlight });
  assert.equal(drafts.read('h1')?.sent, 'A thought.');
  drafts.type('h1', '', here, '');
  drafts.leave('h1');
  assert.deepEqual(cards(drafts), { h1: 'A thought.' });
  drafts.cancel('h1');
  assert.deepEqual([drafts.read('h1')?.note, drafts.read('h1')?.failed], ['', alone]);
  // Nor with words taken to it from another passage, whose highlight was not saved: it keeps its colour.
  drafts.fail('h5', { ...failure, passage: at('others'), sent: '', color: 'violet' });
  drafts.type('h5', 'Mine.', at('others'), '');
  move(drafts, 'h5', 'h1', here);
  const both = drafts.read('h1')!;
  assert.equal(both.failed?.color, 'teal');
  drafts.land('h1', 'Mine.', 'Mine.');
  drafts.fail('h1', { ...failure, sent: 'Mine.', color: 'teal', highlight: both.highlight });
  drafts.cancel('h1');
  assert.deepEqual(cards(drafts), { h1: { highlight: 'teal' } });
  // Nor with a note sent before the highlight failed, which fails after it.
  drafts.fail('h6', { ...failure, sent: '', color: 'teal' });
  drafts.fail('h6', { ...failure, sent: 'A thought.', color: 'teal' });
  drafts.cancel('h6');
  assert.deepEqual(cards(drafts), { h6: { highlight: 'teal' }, h1: { highlight: 'teal' } });
  drafts.discard('h6');
  // Nor does it go on with words, or an empty field, taken to it while it was being saved.
  for (const words of ['Mine.', '']) {
    if (words) drafts.type('h6', words, at('others'), '');
    move(drafts, 'h6', 'h7', at('a highlight'), '');
    drafts.fail('h7', { ...failure, passage: at('a highlight'), sent: '', color: 'violet' });
    move(drafts, 'h7', 'h8', at('further on'));
    assert.deepEqual(cards(drafts), { ...(words && { h8: words }), h7: { highlight: 'violet' }, h1: { highlight: 'teal' } });
    drafts.discard('h7');
    drafts.discard('h8');
  }
  // If they land after all, so has the highlight. A field open on it stays empty.
  assert.equal(drafts.land('h1', 'A thought.', 'A thought.', true), true);
  assert.deepEqual([cards(drafts), drafts.read('h1')?.note], [{}, '']);
  // Words stretched onto it since join the note that landed.
  drafts.type('h9', 'Mine.', at('others'), '');
  move(drafts, 'h9', 'h1', here, 'A thought.');
  assert.equal(drafts.read('h1')?.note, 'Mine.\n\nA thought.');
  drafts.discard('h1');
  // A new note is one with its highlight.
  drafts.fail('h4', { ...failure, sent: 'A thought.', color: 'teal' });
  drafts.cancel('h4');
  assert.equal(drafts.read('h4'), undefined);

  // Its colour alone was not saved: the note it has stays.
  drafts.fail('h2', { ...failure, sent: '', base: 'Old.', color: 'teal' });
  assert.equal(drafts.read('h2')?.note, 'Old.');
  // Nor are words that were being written begun again on the note it got meanwhile.
  drafts.type('h7', 'Mine.', here, 'Old.');
  drafts.fail('h7', { ...failure, sent: '', base: 'Theirs.', color: 'teal' });
  assert.deepEqual([drafts.read('h7')?.note, drafts.read('h7')?.base], ['Mine.', 'Old.']);
  drafts.discard('h7');
  // A note that was not taken off is only that.
  drafts.fail('h3', { ...failure, sent: '', base: 'Old.' });
  assert.deepEqual(cards(drafts), { h3: { note: 'still there' }, h2: { highlight: 'teal' } });
  drafts.cancel('h3');
  assert.deepEqual([cards(drafts), drafts.read('h3')?.note], [{ h2: { highlight: 'teal' } }, 'Old.']);
});

test('a save that lands late leaves only what was typed since, over what the account holds', () => {
  const drafts = createNoteDrafts();
  assert.equal(drafts.land('h1', 'Sent.', 'Sent.', true), true);
  drafts.fail('h1', { ...failure, sent: 'Sent.' });
  drafts.type('h1', 'Sent. ', here, '');
  assert.equal(drafts.land('h1', 'Sent.', 'Sent.', true), true, 'a space is nothing to save');
  assert.equal(drafts.read('h1'), undefined);

  drafts.fail('h1', { ...failure, sent: 'Sent.' });
  drafts.type('h1', 'Sent. And more.', here, '');
  const saved = 'Sent.\n\nFrom your agent\nCheck it.';
  assert.equal(drafts.land('h1', 'Sent.', saved, true), false);
  assert.deepEqual([drafts.read('h1')?.note, drafts.read('h1')?.base, drafts.read('h1')?.failed], ['Sent. And more.\n\nFrom your agent\nCheck it.', saved, undefined]);

  // With no more than that written, as it was sent or as the account holds it, nothing is left.
  for (const words of ['Sent.', saved]) {
    drafts.fail('h2', { ...failure, sent: 'Sent.' });
    drafts.type('h2', words, here, '');
    assert.equal(drafts.land('h2', 'Sent.', saved, true), true);
    assert.equal(drafts.read('h2'), undefined);
  }
  drafts.fail('h2', { ...failure, sent: '', base: 'Old.' });
  drafts.land('h2', '', '', true);
  assert.equal(drafts.read('h2'), undefined, 'the note was taken off');

  // An emptied field stays empty.
  drafts.fail('h2', { ...failure, sent: 'Sent.' });
  drafts.type('h2', '', here, '');
  assert.equal(drafts.land('h2', 'Sent.', saved, true), true);
  assert.equal(drafts.read('h2')?.note, '');
  drafts.discard('h2');

  // A highlight lands under the note being written on it, which was not begun on the one it has there.
  drafts.fail('h2', { ...failure, sent: '', color: 'teal' });
  drafts.type('h2', 'A thought.', here, '');
  assert.equal(drafts.land('h2', '', 'Theirs.', true), false);
  assert.deepEqual([drafts.read('h2')?.note, drafts.read('h2')?.base, drafts.read('h2')?.failed], ['A thought.', '', undefined]);
  drafts.cancel('h2');
  assert.deepEqual(held(drafts), ['h1'], 'it is no longer a highlight that was not saved');
  // Under a note that was not saved either, whose field was emptied: the note is still to be saved.
  for (const over of ['its own field', 'one that came to it'] as const) {
    drafts.fail('h2', { ...failure, sent: '', color: 'teal' });
    drafts.type('h2', 'Sent.', here, '');
    drafts.fail('h2', { ...failure, sent: 'Sent.', color: 'teal' });
    if (over !== 'its own field') move(drafts, 'h9', 'h2', here);
    drafts.type('h2', '', here, '');
    drafts.land('h2', '', '', true);
    assert.equal(drafts.read('h2')?.note, '');
    drafts.leave('h2');
    assert.equal(cards(drafts).h2, 'Sent.', over);
    drafts.discard('h2');
  }
  // The highlight tried by itself failed after the note: saved, neither says it.
  drafts.fail('h2', { ...failure, sent: 'Sent.', color: 'teal' });
  drafts.fail('h2', { ...failure, sent: '', color: 'teal' });
  drafts.land('h2', '', '', true);
  assert.deepEqual([cards(drafts).h2, drafts.read('h2')?.failed], ['Sent.', undefined]);
  drafts.discard('h2');
  // Or whose field has the note of its highlight again, the one it had or the one it has by now.
  for (const now of ['Old.', 'Theirs.']) {
    drafts.type('h2', 'Old. And more.', here, 'Old.');
    drafts.fail('h2', { ...failure, sent: 'Sent.', base: 'Old.' });
    drafts.type('h2', now, here, now);
    drafts.land('h2', '', now, true);
    drafts.cancel('h2');
    assert.equal(cards(drafts).h2, 'Sent.', now);
    drafts.discard('h2');
  }
  // So does a note, under another begun while it was being saved. If that one was refused, it still says so.
  for (const refused of [false, true]) {
    drafts.type('h2', 'Another.', here, 'Sent.');
    drafts.fail('h2', { ...failure, sent: 'Sent.', color: 'teal' });
    if (refused) drafts.fail('h2', { ...failure, sent: 'Another.', color: 'teal' });
    assert.equal(drafts.land('h2', 'Sent.', 'Sent.', true), false);
    assert.equal(drafts.read('h2')?.failed?.message, refused ? failure.message : undefined);
    drafts.cancel('h2');
    assert.deepEqual(held(drafts), ['h1']);
  }

  // The reader asked to take it off since, and was refused: it is still there, and its card says so.
  drafts.fail('h5', { ...failure, sent: 'Sent.', base: 'Old.' });
  drafts.type('h5', '', here, 'Old.');
  drafts.fail('h5', { ...failure, sent: '', base: 'Old.' });
  assert.equal(drafts.land('h5', 'Sent.', 'Sent.', true), true);
  const saysSo = () => assert.equal(drafts.list().find(item => item.id === 'h5' && item.held)?.failed?.message, failure.message);
  assert.deepEqual(cards(drafts).h5, { note: 'still there' });
  saysSo();
  // Also if its highlight was refused in another colour since.
  drafts.fail('h5', { ...failure, sent: '', base: 'Sent.', color: 'violet' });
  drafts.land('h5', 'Sent, too.', 'Sent, too.', true);
  saysSo();
  drafts.discard('h5');

  // Under words taken to it, which had a highlight of their own.
  drafts.fail('h3', { ...failure, passage: at('others'), sent: '', color: 'violet' });
  drafts.fail('h4', { ...failure, passage: at('more'), sent: 'Sent.', color: 'teal' });
  move(drafts, 'h3', 'h4', at('more'));
  assert.equal(drafts.land('h4', 'Sent.', 'Sent.', true), true);
  assert.deepEqual(cards(drafts), { h3: { highlight: 'violet' }, h1: 'Sent. And more.\n\nFrom your agent\nCheck it.' });
  // What landed is no longer one that was refused: it is not back if those words are deleted.
  drafts.type('h1', '', here, saved);
  drafts.leave('h1');
  assert.deepEqual(held(drafts), ['h3']);
});

test('a note the reader went back to is not lost to an edit of it that lands late', () => {
  const drafts = createNoteDrafts();
  drafts.fail('h1', { ...failure, sent: 'New.', base: 'Old.' });
  drafts.cancel('h1');
  assert.deepEqual([cards(drafts), drafts.read('h1')?.note], [{}, 'Old.']);
  // Nor if its field was opened and left before.
  drafts.leave('h1');
  assert.equal(drafts.land('h1', 'New.', 'New.', true), true);
  assert.deepEqual([cards(drafts), drafts.read('h1')?.base], [{ h1: 'Old.' }, 'New.']);
  drafts.cancel('h1');
  assert.deepEqual([cards(drafts), drafts.read('h1')?.note], [{}, 'New.']);
  // Nor if other words were stretched onto it before, and went on.
  drafts.fail('h3', { ...failure, sent: 'New.', base: 'Old.' });
  drafts.cancel('h3');
  drafts.type('h4', 'Mine.', at('others'), '');
  move(drafts, 'h4', 'h3', here, 'Old.');
  move(drafts, 'h3', 'h5', at('the words and others'));
  drafts.land('h3', 'New.', 'New.', true);
  assert.deepEqual(cards(drafts), { h5: 'Mine.', h3: 'Old.' });
  drafts.discard('h3');
  drafts.discard('h5');
  // Nor if its words were highlighted again before, in the colour they have.
  drafts.fail('h6', { ...failure, sent: 'New.', base: 'Old.' });
  drafts.cancel('h6');
  drafts.fail('h6', { ...failure, sent: '', base: 'Old.', color: 'teal' });
  drafts.land('h6', '', 'Old.', true);
  assert.deepEqual(cards(drafts), {});
  drafts.land('h6', 'New.', 'New.', true);
  assert.deepEqual(cards(drafts), { h6: 'Old.' });
  drafts.discard('h6');
  // Once it has changed on another device, what is there is the note that words stretched onto it join.
  const elsewhere = createNoteDrafts();
  elsewhere.fail('h1', { ...failure, sent: 'New.', base: 'Old.' });
  elsewhere.cancel('h1');
  elsewhere.type('h2', 'Mine.', at('others'), '');
  move(elsewhere, 'h2', 'h1', here, 'Theirs.');
  assert.deepEqual(elsewhere.list().map(item => elsewhere.read(item.id)?.note), ['Mine.\n\nTheirs.']);
  // The one there was, typed by hand over it, is one to save.
  elsewhere.discard('h1');
  elsewhere.fail('h1', { ...failure, sent: 'New.', base: 'Old.' });
  elsewhere.cancel('h1');
  move(elsewhere, 'h3', 'h1', here, 'Old.');
  elsewhere.type('h1', 'Old.', here, 'Theirs.');
  elsewhere.leave('h1');
  assert.deepEqual(cards(elsewhere), { h1: 'Old.' });
  // Any other save there takes its place.
  drafts.fail('h1', { ...failure, sent: 'Newer.', base: 'Theirs.' });
  drafts.cancel('h1');
  assert.equal(drafts.land('h1', '', 'Theirs, and more.'), true);
  assert.equal(drafts.read('h1'), undefined);
  // Not cancelled, the edit is what the reader wants there.
  drafts.fail('h2', { ...failure, sent: 'New.', base: 'Old.' });
  assert.equal(drafts.land('h2', 'New.', 'New.', true), true);
  assert.equal(drafts.read('h2'), undefined);
});

test('what is thrown away comes back whole when the account keeps its highlight, unless it was written again', () => {
  const drafts = createNoteDrafts();
  drafts.fail('h1', { ...failure, sent: 'Sent.', base: 'Old.' });
  const before = drafts.read('h1');
  const restore = drafts.discard('h1');
  assert.deepEqual(held(drafts), []);
  restore();
  assert.equal(drafts.read('h1'), before);

  const overNewer = drafts.discard('h1');
  drafts.type('h1', 'Newer.', here, 'Old.');
  overNewer();
  assert.equal(drafts.read('h1')?.note, 'Newer.');
  drafts.discard('nothing')();
  assert.deepEqual(held(drafts), ['h1']);
  // Its field was open, and had been emptied.
  drafts.fail('h2', { ...failure, sent: 'Sent.', base: 'Old.' });
  drafts.type('h2', '', here, 'Old.');
  drafts.discard('h2')();
  assert.equal(drafts.read('h2')?.note, 'Sent.');
});

test('each failure is told once, and the same words failing again are told again', () => {
  const drafts = createNoteDrafts();
  const untold = () => drafts.list().filter(item => item.untold).map(item => item.id);
  drafts.fail('h1', { ...failure, sent: 'One.' });
  drafts.fail('h2', { ...failure, sent: 'Two.' });
  assert.deepEqual(untold(), ['h2', 'h1']);
  const first = drafts.read('h1')!.failed!.attempt;
  drafts.tell();
  assert.deepEqual(untold(), []);
  drafts.fail('h1', { ...failure, sent: 'One.' });
  assert.deepEqual(untold(), ['h1']);
  assert.notEqual(drafts.read('h1')!.failed!.attempt, first);
  // Its card says the last one.
  drafts.fail('h1', { ...failure, message: 'Too long.', sent: 'One.' });
  assert.deepEqual(drafts.list().map(item => item.failed?.message), ['Could not save.', 'Too long.']);
  // Nor are they when the words written over them go.
  drafts.type('h1', 'Another.', here, '');
  drafts.fail('h1', { ...failure, sent: 'One.' });
  drafts.tell();
  drafts.cancel('h1');
  assert.deepEqual([cards(drafts).h1, untold()], ['One.', []]);
});

test('a paper keeps its unsaved notes for the account that wrote them, until it signs out', () => {
  noteDraftsFor('reader', 'p1').type('h1', 'Mine.', here, '');
  assert.equal(noteDraftsFor('reader', 'p1').read('h1')?.note, 'Mine.');
  assert.equal(noteDraftsFor('reader', 'p2').read('h1'), undefined);
  assert.equal(noteDraftsFor('other', 'p1').read('h1'), undefined);
  forgetNoteDrafts('reader');
  assert.equal(noteDraftsFor('reader', 'p1').read('h1'), undefined);
});
