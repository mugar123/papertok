import assert from 'node:assert/strict';
import test from 'node:test';
import { DesktopNavigation, DesktopOverlayTarget } from './desktop-navigation.ts';

function fixture() {
  let limited = false;
  let index = 0;
  const entries = [{ idx: 0, key: 'feed' }];
  let requested: number | undefined;
  const history = {
    get state() { return entries[index]; },
    pushState(state: typeof entries[number]) {
      if (limited) throw new DOMException('Too many calls', 'SecurityError');
      entries.splice(++index, Infinity, state);
    },
    go(delta: number) { requested = index + delta; },
  };
  const nav = new DesktopNavigation(history);
  nav.connect();
  nav.route('feed', '/feed', 'POP', true);
  const titles = ['Alpha', 'Beta', 'Gamma'];
  let visible = 'Alpha';
  nav.feed('for-you', {
    route: 'feed', similar: false, visible: () => visible, find: paper => titles.indexOf(paper),
    scroll: at => { visible = titles[at]; },
  });
  function traverse() {
    assert.notEqual(requested, undefined, 'a real traversal was requested');
    index = requested!;
    requested = undefined;
    nav.pop();
    nav.route(entries[index].key, '/' + entries[index].key, 'POP', true);
    return visible;
  }
  return { nav, history, traverse, see(title: string) { visible = title; }, limit(value = true) { limited = value; }, pushRoute(path: string) {
    history.pushState({ idx: index + 1, key: path });
    nav.route(path, '/' + path, 'PUSH', true);
  } };
}

test('Back and Forward restore visited papers, and a new paper replaces the forward branch', () => {
  const { nav, traverse } = fixture();
  assert.equal(nav.canGoBack(), false);
  assert.equal(nav.canGoForward(), false);
  nav.card('for-you', 'Beta');
  nav.move(-1);
  assert.equal(traverse(), 'Alpha');
  nav.move(1);
  assert.equal(traverse(), 'Beta');
  nav.move(-1);
  assert.equal(traverse(), 'Alpha');
  nav.card('for-you', 'Gamma');
  assert.equal(nav.canGoBack(), true);
  assert.equal(nav.canGoForward(), false);
  nav.move(-1);
  assert.equal(traverse(), 'Alpha');
  nav.move(1);
  assert.equal(traverse(), 'Gamma');
});

test('closing a reader through Back or X retains its exact reopening action above Similar', () => {
  const { nav, traverse } = fixture();
  const visible: string[] = [];
  function open(name: string): () => void {
    visible.push(name);
    const release = nav.openLayer(name, () => {
      visible.pop();
      release.release();
    }, () => { open(name); return true; })!;
    return release.release;
  }
  open('similar');
  const closeReader = open('Beta reader');
  visible.pop();
  closeReader();
  traverse();
  assert.deepEqual(visible, ['similar']);
  nav.move(1);
  traverse();
  assert.deepEqual(visible, ['similar', 'Beta reader']);
  nav.move(-1);
  traverse();
  nav.move(-1);
  traverse();
  assert.deepEqual(visible, []);
  nav.move(1);
  traverse();
  nav.move(1);
  traverse();
  assert.deepEqual(visible, ['similar', 'Beta reader']);
});

test('another account or a reload cannot traverse a previous session, even on the same feed', () => {
  const { nav, history, pushRoute } = fixture();
  nav.card('for-you', 'Beta');
  pushRoute('following');
  const other = new DesktopNavigation(history);
  other.connect();
  other.route('following', '/following', 'POP', true);
  assert.equal(other.canGoBack(), false);
  assert.equal(other.canGoForward(), false);
  other.route('onboard', '/onboarding', 'REPLACE', false);
  other.route('feed', '/feed', 'REPLACE', true);
  assert.equal(other.canGoBack(), false);
  assert.equal(other.canGoForward(), false);
});

test('Forward reopens the saved title in the newly mounted settings reader', () => {
  const { nav, pushRoute, traverse } = fixture();
  pushRoute('reading');
  const reader = new DesktopOverlayTarget<string>();
  let title: string | null = null;
  function mount() {
    const show = (value: string) => {
      title = value;
      const release = nav.openLayer('reader', () => { title = null; release?.release(); },
        () => reader.reopen(nav, 'reading', value));
    };
    return { show, unmount: reader.bind(nav, 'reading', show) };
  }
  const original = mount();
  original.show('Saved summary');
  nav.move(-1);
  traverse();
  assert.equal(title, null);
  nav.move(-1);
  traverse();
  original.unmount();
  nav.move(1);
  traverse();
  mount();
  nav.move(1);
  traverse();
  assert.equal(title, 'Saved summary');
  nav.move(-1);
  traverse();
  assert.equal(title, null);
});

test('a rate-limited feed keeps the last visible paper and dismissal consumes no real entry', () => {
  const { nav, limit, traverse, see } = fixture();
  see('Beta');
  nav.card('for-you', 'Beta');
  limit();
  see('Gamma');
  nav.card('for-you', 'Gamma');
  const close = nav.openLayer('reader', () => {}, () => false);
  assert.equal(nav.canGoBack(), false);
  limit(false);
  const child = nav.openLayer('nested', () => {}, () => false);
  child?.release();
  assert.equal(nav.canGoBack(), false);
  close?.release();
  nav.move(-1);
  assert.equal(traverse(), 'Alpha');
  nav.move(1);
  assert.equal(traverse(), 'Gamma');
});

test('reanchored Similar restores both recommendations and waits for the previous dialog to finish closing', () => {
  const { nav, traverse } = fixture();
  let anchor: string | null;
  let mounted: ReturnType<typeof nav.openLayer>;
  function show(value: string) {
    anchor = value;
    mounted = nav.openLayer('similar', () => { anchor = null; }, () => show(value));
    return true;
  }
  show('Alpha');
  anchor = 'Beta';
  mounted?.retarget?.(() => show('Beta'));
  nav.move(-1);
  traverse();
  assert.equal(anchor, null);
  assert.equal(nav.canGoForward(), false);
  mounted?.release();
  assert.equal(anchor, 'Alpha');
  nav.move(1);
  traverse();
  mounted?.release();
  assert.equal(anchor, 'Beta');
  mounted?.dismiss?.();
  assert.equal(nav.canGoBack(), false);
  mounted?.release();
  traverse();
  assert.equal(nav.canGoForward(), true);
});

test('a route or reader opened immediately after the wheel confirms the visible parent', () => {
  const { nav, traverse, see, pushRoute } = fixture();
  see('Beta');
  nav.confirmCard();
  pushRoute('recent');
  nav.move(-1);
  assert.equal(traverse(), 'Beta');
  see('Gamma');
  const close = nav.openLayer('reader', () => close?.release(), () => false);
  nav.move(-1);
  assert.equal(traverse(), 'Gamma');
  nav.move(-1);
  assert.equal(traverse(), 'Beta');
});

test('evicted visits stop Back and a long-lived Similar still closes to its source paper', () => {
  const { nav, traverse } = fixture();
  for (let i = 0; i < 150; i++) nav.card('for-you', i % 2 ? 'Beta' : 'Gamma');
  for (let i = 0; i < 99; i++) { nav.move(-1); traverse(); }
  assert.equal(nav.canGoBack(), false);
  nav.move(1);
  traverse();
  assert.equal(nav.canGoBack(), true);

  const { nav: nested, traverse: pop } = fixture();
  const layer = nested.openLayer('similar', () => {}, () => false);
  const papers = ['One', 'Two'];
  nested.feed('recommendations', { similar: true, route: 'feed', find: id => papers.indexOf(id),
    visible: () => 'One', scroll: () => {} });
  for (let i = 0; i < 150; i++) nested.card('recommendations', papers[(i + 1) % 2]);
  layer?.release();
  assert.equal(pop(), 'Alpha');
  assert.equal(nested.canGoBack(), false);
  assert.equal(nested.canGoForward(), true);
});

test('closing a reader whose parent slot now holds the feed restores Similar, then Forward restores the reader', () => {
  const { nav, traverse, pushRoute } = fixture();
  const dialogs: string[] = [];
  const mounted = new Map<string, NonNullable<ReturnType<typeof nav.openLayer>>>();
  function show(name: string) {
    dialogs.push(name);
    const handle = nav.openLayer(name, () => close(name), () => show(name));
    if (handle) mounted.set(name, handle);
    return true;
  }
  function close(name: string) {
    dialogs.splice(dialogs.indexOf(name), 1);
    mounted.get(name)?.release();
    mounted.delete(name);
  }
  show('similar');
  show('pdf');
  for (let n = 0; n < 98; n++) pushRoute('tab-' + n);
  for (let n = 0; n < 98; n++) { nav.move(-1); traverse(); }
  assert.deepEqual(dialogs, ['similar', 'pdf']);
  close('pdf');
  traverse();
  assert.deepEqual(dialogs, ['similar']);
  nav.move(1);
  traverse();
  assert.deepEqual(dialogs, ['similar', 'pdf']);
  nav.move(-1);
  traverse();
  assert.deepEqual(dialogs, ['similar']);
  close('similar');
  assert.deepEqual(dialogs, []);
  nav.move(1);
  assert.deepEqual(dialogs, ['similar']);
  nav.move(1);
  traverse();
  assert.deepEqual(dialogs, ['similar', 'pdf']);
  for (let n = 0; n < 98; n++) {
    assert.equal(nav.canGoForward(), true);
    nav.move(1);
    traverse();
  }
  assert.equal(nav.canGoForward(), false);
});

test('a page opened from the reader leaves the paper one Back away, and its Back reopens it', () => {
  const { nav, pushRoute, traverse } = fixture();
  const reader = new DesktopOverlayTarget<string>();
  const opened: string[] = [];
  let layer: ReturnType<DesktopNavigation['openLayer']>;
  reader.bind(nav, 'feed', (value) => {
    opened.push(value);
    // The viewer hears the close and plays its leave; it lets go of its entry once that ends.
    layer = nav.openLayer('pdf', () => {}, () => reader.reopen(nav, 'feed', value));
  });
  reader.reopen(nav, 'feed', 'Alpha');
  // A link in the agent's chat: the route changes under the open viewer, whose leave ends later.
  pushRoute('lists/agent_4f2a');
  layer?.dismiss?.();
  layer?.release();
  assert.equal(nav.canGoForward(), false, 'the list is still the page on screen');
  assert.equal(nav.canGoBack(), true);
  nav.move(-1);
  traverse();
  assert.deepEqual(opened, ['Alpha', 'Alpha'], 'Back from the list reopens the paper');
  assert.equal(nav.isRestoringLayer('pdf'), false);
});

test('a feed opened from the reader goes back to the paper in one step past the cards read since, while that reader is still kept', () => {
  const { nav, history, pushRoute, traverse } = fixture();
  const reader = new DesktopOverlayTarget<string>();
  const opened: string[] = [];
  let layer: ReturnType<DesktopNavigation['openLayer']>;
  reader.bind(nav, 'feed', (value) => {
    opened.push(value);
    layer = nav.openLayer('pdf', () => {}, () => reader.reopen(nav, 'feed', value));
  });
  reader.reopen(nav, 'feed', 'Alpha');
  const readerEntry = history.state.idx;
  pushRoute('feeds/agent');
  layer?.dismiss?.();
  layer?.release();
  // The reader stops on two more cards of the feed: each is an entry of its own, over the feed's.
  const cards = ['One', 'Two', 'Three'];
  let shown = 'One';
  nav.feed('agent-feed', { route: 'feeds/agent', similar: false, visible: () => shown, find: card => cards.indexOf(card), scroll: (at) => { shown = cards[at]; } });
  nav.card('agent-feed', 'Two');
  nav.card('agent-feed', 'Three');
  assert.equal(history.state.idx, readerEntry + 3);
  assert.equal(nav.holds(readerEntry, 'pdf'), true);
  assert.equal(nav.holds(readerEntry + 1, 'pdf'), false, 'the feed’s own entries hold no paper');
  history.go(readerEntry - history.state.idx);
  traverse();
  assert.deepEqual(opened, ['Alpha', 'Alpha'], 'the paper reopens');

  // After a reload the entry is still in the window's history, and the reader is not.
  const reloaded = new DesktopNavigation(history);
  reloaded.connect();
  reloaded.route('feed', '/feed', 'POP', true);
  assert.equal(reloaded.holds(readerEntry, 'pdf'), false);
});

/** A reader open over the feed, as app.tsx keeps it: `log` records what the navigation asks of it. */
function openReader(nav: DesktopNavigation) {
  const reader = new DesktopOverlayTarget<string>();
  const opened: string[] = [];
  const log: string[] = [];
  let layer: ReturnType<DesktopNavigation['openLayer']>;
  reader.bind(nav, 'feed', (value) => {
    opened.push(value);
    layer = nav.openLayer('pdf', () => { log.push('close'); }, () => reader.reopen(nav, 'feed', value));
  });
  reader.reopen(nav, 'feed', 'Alpha');
  const park = () => layer?.park?.(() => { log.push('unpark'); }, () => {
    log.push('discard');
    layer?.release();
  });
  return { opened, log, park, release: () => layer?.release() };
}

test('a layer pushed over a route keeps the router state but not the motion the route arrived with, and a card keeps both', () => {
  // A feed reached from the agent's chat arrives without moving (`pageMotion: 'still'`).
  const arrival = { pageMotion: 'still', fromReader: true };
  const entries: Array<Record<string, unknown>> = [{ idx: 0, key: 'feed', usr: arrival }];
  let index = 0;
  const history = {
    get state() { return entries[index]; },
    pushState(state: Record<string, unknown>) { entries.splice(++index, Infinity, state); },
    go() {},
  };
  const nav = new DesktopNavigation(history);
  nav.connect();
  nav.route('feed', '/feed', 'POP', true);
  let visible = 'Alpha';
  nav.feed('agent', { route: 'feed', similar: false, visible: () => visible, find: paper => ['Alpha', 'Beta'].indexOf(paper), scroll: () => {} });
  // The next card is that same page: Back to it is as still as Back to the feed's own entry.
  visible = 'Beta';
  nav.card('agent', 'Beta');
  assert.deepEqual(history.state, { idx: 1, key: 'feed', usr: arrival });
  // Back to a reader's entry is no arrival at the feed: the page opened over it slides off.
  nav.openLayer('pdf', () => {}, () => true);
  assert.deepEqual(history.state, { idx: 2, key: 'feed', usr: { fromReader: true } });
  assert.deepEqual(entries[0], { idx: 0, key: 'feed', usr: arrival }, 'the feed keeps its own');
});

test('a reader parked under the page opened from it is uncovered by Back, not opened anew', () => {
  const { nav, pushRoute, traverse } = fixture();
  const { opened, log, park } = openReader(nav);
  // An author's page opened from the reader: the step closes the viewer, which parks once its hold ends.
  pushRoute('explorer/author/A1');
  assert.deepEqual(log, ['close']);
  assert.equal(park(), true);
  nav.move(-1);
  traverse();
  assert.deepEqual(log, ['close', 'unpark']);
  assert.deepEqual(opened, ['Alpha'], 'nothing was opened anew');
  // Forward to the author again: the viewer is closed by the step, and can park again.
  nav.move(1);
  traverse();
  assert.deepEqual(log, ['close', 'unpark', 'close']);
  assert.equal(park(), true);
});

test('Back before the reader has finished holding uncovers it as soon as it parks', () => {
  const { nav, history, pushRoute, traverse } = fixture();
  const { opened, log, park } = openReader(nav);
  pushRoute('explorer/author/A1');
  // The window's own Back (a swipe, ⌘[): the app's waits for a leave to end, the window does not.
  history.go(-1);
  traverse();
  assert.deepEqual(opened, ['Alpha'], 'a reader still holding is not opened a second time');
  assert.equal(park(), true);
  assert.deepEqual(log, ['close', 'unpark']);
});

test('a parked reader survives descendant pages and Back uncovers the same reader', () => {
  const { nav, pushRoute, traverse } = fixture();
  const { opened, log, park } = openReader(nav);
  pushRoute('explorer/author/A1');
  park();
  pushRoute('explorer/institution/I1');
  pushRoute('explorer/institution/I2');
  assert.deepEqual(log, ['close']);
  nav.move(-1);
  traverse();
  // Replacing a descendant branch still leaves the reader behind it.
  pushRoute('explorer/institution/I3');
  nav.move(-1);
  traverse();
  nav.move(-1);
  traverse();
  nav.move(-1);
  traverse();
  assert.deepEqual(log, ['close', 'unpark']);
  assert.deepEqual(opened, ['Alpha'], 'Back reuses the reader through every descendant page');
});

test('a reader can finish parking after several pages have already opened', () => {
  const { nav, pushRoute, traverse } = fixture();
  const { opened, log, park } = openReader(nav);
  pushRoute('explorer/author/A1');
  pushRoute('explorer/institution/I1');
  assert.equal(park(), true);
  assert.deepEqual(log, ['close']);
  nav.move(-1);
  traverse();
  nav.move(-1);
  traverse();
  assert.deepEqual(log, ['close', 'unpark']);
  assert.deepEqual(opened, ['Alpha']);
});

test('a retargeted reader is retained by its own visit rather than its original parent', () => {
  const { nav, pushRoute, traverse } = fixture();
  const log: string[] = [];
  const layer = nav.openLayer('pdf', () => { log.push('close'); }, () => { log.push('reopen original'); return true; });
  layer?.retarget?.(() => { log.push('reopen reference'); return true; });
  pushRoute('explorer/author/A1');
  layer?.park?.(() => { log.push('unpark'); }, () => { log.push('discard'); });
  pushRoute('explorer/institution/I1');
  assert.deepEqual(log, ['close']);
  nav.move(-1);
  traverse();
  nav.move(-1);
  traverse();
  assert.deepEqual(log, ['close', 'unpark']);
});

test('a parked reader is discarded once its visit is evicted from history', () => {
  const { nav, pushRoute } = fixture();
  const { log, park } = openReader(nav);
  pushRoute('explorer/author/A1');
  park();
  for (let i = 0; i < 98; i++) pushRoute('explorer/institution/I' + i);
  assert.deepEqual(log, ['close'], 'the reader is still reachable at the oldest retained entry');
  pushRoute('explorer/institution/I99');
  assert.deepEqual(log, ['close', 'discard']);
  pushRoute('explorer/institution/I100');
  assert.deepEqual(log, ['close', 'discard'], 'discard is not repeated');
});

test('a parked reader is discarded when leaving the account history scope', () => {
  const { nav, pushRoute } = fixture();
  const { log, park } = openReader(nav);
  pushRoute('explorer/author/A1');
  park();
  nav.route('onboard', '/onboarding', 'REPLACE', false);
  assert.deepEqual(log, ['close', 'discard']);
  nav.route('onboard', '/onboarding', 'REPLACE', false);
  assert.deepEqual(log, ['close', 'discard'], 'discard is not repeated');
});

test('feed cards release an evicted parked reader without snapping the ongoing scroll', () => {
  const { nav, pushRoute } = fixture();
  const { log, park } = openReader(nav);
  pushRoute('explorer/author/A1');
  park();
  pushRoute('feed');
  let top = 0;
  nav.feed('for-you', {
    route: 'feed', similar: false, visible: () => String(Math.round(top / 100)), find: paper => Number(paper),
    scroll: index => { top = index * 100; },
  });
  for (let i = 1; i <= 97; i++) { top = i * 100; nav.card('for-you', String(i)); }
  assert.deepEqual(log, ['close']);
  // Click capture confirms the nearest card before its control runs, even halfway through a scroll.
  top = 9840;
  nav.confirmCard();
  assert.equal(nav.holds(1, 'pdf'), false);
  assert.deepEqual(log, ['close', 'discard']);
  assert.equal(top, 9840, 'unmounting the evicted reader must not snap an ongoing scroll');
  top = 9900;
  nav.card('for-you', '99');
  assert.deepEqual(log, ['close', 'discard']);
  assert.equal(top, 9900);
});

test('Back during an evicted reader unmount still restores the visited feed card', () => {
  const { nav, history, pushRoute, traverse } = fixture();
  const layer = nav.openLayer('pdf', () => {}, () => true)!;
  pushRoute('explorer/author/A1');
  let discarded = false;
  layer.park?.(() => {}, () => { discarded = true; });
  pushRoute('feed');
  let top = 0;
  nav.feed('for-you', {
    route: 'feed', similar: false, visible: () => String(Math.round(top / 100)), find: paper => Number(paper),
    scroll: index => { top = index * 100; },
  });
  for (let i = 1; i <= 98; i++) { top = i * 100; nav.card('for-you', String(i)); }
  assert.equal(discarded, true);
  history.go(-1);
  traverse();
  assert.equal(top, 9800, 'restoration waits for the discarded reader to unmount');
  layer.release();
  assert.equal(top, 9700, 'the intervening Back restores its target after unmount');
});

for (const latePark of [false, true]) test(`Back across a newer reader waits for its unmount before reopening the earlier one (late park: ${latePark})`, () => {
  const { nav, history, pushRoute, traverse } = fixture();
  const opened: string[] = [];
  const discarded: string[] = [];
  function open(name: string) {
    opened.push(name);
    return nav.openLayer('pdf', () => {}, () => { open(name); return true; })!;
  }
  const first = open('Alpha');
  pushRoute('explorer/author/A1');
  first.park?.(() => {}, () => {});
  first.release();
  const second = open('Beta');
  pushRoute('explorer/institution/I1');
  const park = () => second.park?.(() => {}, () => { discarded.push('Beta'); });
  if (!latePark) park();
  history.go(-3);
  traverse();
  if (latePark) park();
  assert.deepEqual(discarded, ['Beta']);
  assert.deepEqual(opened, ['Alpha', 'Beta'], 'React must unmount the discarded viewer before mounting an earlier paper');
  second.release();
  assert.deepEqual(opened, ['Alpha', 'Beta', 'Alpha']);
});

test('only a reader closed by a step to a page opened from it can park', () => {
  const { nav } = fixture();
  const reader = new DesktopOverlayTarget<string>();
  let layer: ReturnType<DesktopNavigation['openLayer']>;
  reader.bind(nav, 'feed', (value) => {
    layer = nav.openLayer('pdf', () => {}, () => reader.reopen(nav, 'feed', value));
  });
  reader.reopen(nav, 'feed', 'Alpha');
  const park = () => layer?.park?.(() => {}, () => {});
  assert.equal(park(), false, 'a reader still open');
  // Its X or Escape: the reader goes where it is, and nothing is left to wait under a page.
  layer?.dismiss?.();
  assert.equal(park(), false, 'a reader closed with its X');
});

test('a parked reader is let go once, however far Back goes past it', () => {
  const { nav, history, pushRoute, traverse } = fixture();
  const { log, park } = openReader(nav);
  pushRoute('explorer/author/A1');
  park();
  // Two steps at once from the author's page, past the paper's entry to the feed's.
  history.go(-2);
  traverse();
  assert.deepEqual(log, ['close', 'discard']);
});
