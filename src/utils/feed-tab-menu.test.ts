import test from 'node:test';
import assert from 'node:assert/strict';
import { clickOpensFeedTabMenu, deleteFeedTitle, feedMovedAnnouncement, feedTabMoves, holdOutcome, tabAfterDelete } from './feed-tab-menu.ts';

const feeds = [
  { id: 'aaaaaaaa', name: 'Physics' },
  { id: 'bbbbbbbb', name: 'Oceans' },
  { id: 'cccccccc', name: 'Robots' },
];

test('the first feed cannot move left and the last cannot move right', () => {
  assert.deepEqual(feedTabMoves(feeds, 'aaaaaaaa'), { left: false, right: true });
  assert.deepEqual(feedTabMoves(feeds, 'bbbbbbbb'), { left: true, right: true });
  assert.deepEqual(feedTabMoves(feeds, 'cccccccc'), { left: true, right: false });
});

test('a lone feed and a feed that is gone offer no move', () => {
  assert.deepEqual(feedTabMoves([feeds[0]], 'aaaaaaaa'), { left: false, right: false });
  assert.deepEqual(feedTabMoves(feeds, 'zzzzzzzz'), { left: false, right: false });
});

test('a move is announced with the position the feed moves to', () => {
  assert.equal(feedMovedAnnouncement(feeds, 'bbbbbbbb', -1), 'Moved Oceans to position 1 of 3.');
  assert.equal(feedMovedAnnouncement(feeds, 'bbbbbbbb', 1), 'Moved Oceans to position 3 of 3.');
});

test('a move past an end, or of a feed that is gone, says nothing', () => {
  assert.equal(feedMovedAnnouncement(feeds, 'aaaaaaaa', -1), '');
  assert.equal(feedMovedAnnouncement(feeds, 'cccccccc', 1), '');
  assert.equal(feedMovedAnnouncement(feeds, 'zzzzzzzz', 1), '');
});

test('focus after a delete goes to the feed tab that takes its place, else the tab before, else For you', () => {
  const tabs = ['home', 'following', 'feed:aaaaaaaa', 'feed:bbbbbbbb', 'feed:cccccccc'];
  assert.equal(tabAfterDelete(tabs, 'feed:bbbbbbbb'), 'feed:cccccccc');
  assert.equal(tabAfterDelete(tabs, 'feed:cccccccc'), 'feed:bbbbbbbb', 'the last feed hands over to the one before');
  assert.equal(tabAfterDelete(['home', 'following', 'feed:aaaaaaaa'], 'feed:aaaaaaaa'), 'following', 'a lone feed hands over to Following');
  assert.equal(tabAfterDelete(tabs, 'feed:zzzzzzzz'), 'home', 'a tab already gone hands over to For you');
});

test('a menu opening on a tab a finger is pressing ends the press, whatever event opened it', () => {
  assert.equal(holdOutcome('feed:aaaaaaaa', 'feed:aaaaaaaa', () => true), 'held');
  assert.equal(holdOutcome('feed:aaaaaaaa', 'feed:aaaaaaaa', () => false), 'refused', 'the line moved under the finger');
});

test('a menu opening with no touch pressing that tab is a mouse or the keyboard', () => {
  let asked = false;
  assert.equal(holdOutcome(null, 'feed:aaaaaaaa', () => { asked = true; return false; }), 'none');
  assert.equal(holdOutcome('feed:bbbbbbbb', 'feed:aaaaaaaa', () => false), 'none');
  assert.equal(asked, false, 'the line is not asked about when no finger pressed this tab');
});

const click = { button: 0, detail: 1, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
const doubleClick = { ...click, detail: 2 };

for (const platform of ['macos', 'windows', 'linux'] as const) {
  test(`${platform}: a plain double click opens the menu and a single click follows the link`, () => {
    assert.equal(clickOpensFeedTabMenu(doubleClick, platform), true);
    assert.equal(clickOpensFeedTabMenu(click, platform), false);
  });

  test(`${platform}: Alt, Meta, Shift or another button leaves the click alone`, () => {
    for (const base of [click, doubleClick, { ...click, ctrlKey: true }]) {
      for (const change of [{ altKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }, { button: 2 }]) {
        assert.equal(clickOpensFeedTabMenu({ ...base, ...change }, platform), false, JSON.stringify({ ...base, ...change }));
      }
    }
  });
}

test('Control-click, single or double, opens the menu on macOS only', () => {
  for (const base of [click, doubleClick]) {
    assert.equal(clickOpensFeedTabMenu({ ...base, ctrlKey: true }, 'macos'), true);
    assert.equal(clickOpensFeedTabMenu({ ...base, ctrlKey: true }, 'windows'), false);
    assert.equal(clickOpensFeedTabMenu({ ...base, ctrlKey: true }, 'linux'), false);
  }
});

test('no click opens the menu in a browser', () => {
  assert.equal(clickOpensFeedTabMenu(doubleClick, null), false);
  assert.equal(clickOpensFeedTabMenu({ ...click, ctrlKey: true }, null), false);
});

test('the confirmation names the feed inside quotes, isolated from the sentence', () => {
  assert.equal(deleteFeedTitle('Physics'), 'Delete “\u2068Physics\u2069”?');
  assert.equal(deleteFeedTitle('Physics').replace(/[\u2068\u2069]/g, ''), 'Delete “Physics”?');
});
