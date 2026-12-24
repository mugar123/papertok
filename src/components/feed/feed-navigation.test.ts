import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { bindFeedNavigation } from './feed-navigation.ts';

function setup(t: TestContext) {
  const feed = document.createElement('div');
  const toolbar = document.createElement('button');
  document.body.append(feed, toolbar);
  Object.defineProperty(feed, 'clientHeight', { value: 700 });
  const cards = Array.from({ length: 4 }, () => {
    const card = document.createElement('div');
    card.tabIndex = -1;
    card.className = 'feed-snap-item';
    card.append(document.createElement('button'));
    feed.append(card);
    return card;
  });
  const requests: number[] = [];
  Object.assign(feed, { scrollTo({ top, behavior }: ScrollToOptions) {
    requests.push(top!);
    if (behavior === 'instant') feed.scrollTop = top!;
  } });
  const interrupt = t.mock.fn();
  const gesture = { busy: false, release: t.mock.fn() };
  const navigation = bindFeedNavigation(feed, interrupt, gesture);
  t.after(() => { navigation.disconnect(); feed.remove(); toolbar.remove(); });
  const end = () => feed.dispatchEvent(new window.Event('scrollend'));
  return { cards, toolbar, feed, navigation, requests, end, interrupt, gesture };
}

test('focus follows a settled paper without leaving a toolbar or a control on that paper', t => {
  const { cards, toolbar, feed, end } = setup(t);
  cards[0].querySelector('button')!.focus();
  feed.scrollTop = 698;
  end();
  assert.ok(cards[0].contains(document.activeElement));
  feed.scrollTop = 699;
  end();
  assert.equal(document.activeElement, cards[1]);
  const button = cards[1].querySelector('button')!;
  button.focus();
  end();
  assert.equal(document.activeElement, button);
  toolbar.focus();
  feed.scrollTop = 1400;
  end();
  assert.equal(document.activeElement, toolbar);
});

test('a key takes the feed from a wheel gesture, whose frames settle nothing', t => {
  const { cards, feed, navigation, end, gesture } = setup(t);
  cards[0].querySelector('button')!.focus();
  gesture.busy = true;
  feed.scrollTop = 700;
  end();
  assert.ok(cards[0].contains(document.activeElement));
  // The gesture says when its paper is in place.
  gesture.busy = false;
  navigation.settle();
  assert.equal(document.activeElement, cards[1]);
  navigation.step(1, false, 4, false);
  assert.equal(gesture.release.mock.callCount(), 1);
  assert.equal(navigation.destination, 2);
});

test('instant travel and a reversal before the first frame settle without scrollend', t => {
  const { cards, navigation, requests } = setup(t);
  cards[2].focus();
  navigation.step(1, false, 4, false);
  navigation.step(-1, false, 4, false);
  assert.deepEqual(requests, [700, 0]);
  assert.equal(document.activeElement, cards[0]);
  navigation.step(1, false, 4, true);
  assert.equal(document.activeElement, cards[1]);
  assert.equal(navigation.destination, null);
});

test('distinct presses accumulate but a held arrow waits for the requested paper', t => {
  const { feed, navigation, requests, end } = setup(t);
  navigation.step(1, false, 4, false);
  navigation.step(1, true, 4, false);
  navigation.step(1, false, 4, false);
  assert.deepEqual(requests, [700, 1400]);
  feed.scrollTop = 1200;
  navigation.step(1, true, 4, false);
  assert.deepEqual(requests, [700, 1400, 2100]);
  feed.scrollTop = 2100;
  end();
  assert.equal(navigation.destination, null);
});

test('manual navigation interrupts the read timer and gestures discard the automatic destination', t => {
  const { navigation, feed, interrupt } = setup(t);
  navigation.step(1, false, 4, false);
  assert.equal(interrupt.mock.callCount(), 1);
  for (const type of ['wheel', 'touchstart', 'pointerdown']) {
    navigation.move(1, false);
    assert.equal(navigation.destination, 1);
    assert.ok(feed.dispatchEvent(new window.Event(type, { cancelable: true })));
    assert.equal(navigation.destination, null);
  }
  assert.equal(interrupt.mock.callCount(), 4);
});
