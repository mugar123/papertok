type Card = { feed: string; paper: string };
type ParentVisit = { index: number; screen: Visit };
type Layer = { tag: string; reopen: () => boolean; parent: ParentVisit };
type Visit = { route: string; url: string; layers: Layer[]; card?: Card };
type Destination = { index: number; underlay?: Visit };
type Feed = { route: string; similar: boolean; visible: () => string | undefined; find: (paper: string) => number; scroll: (index: number) => void };
type Parked = { unpark: () => void; discard: () => void };
type MountedLayer = { close: () => void; leaving: false | 'pop' | 'dismiss' | 'evict'; parked?: Parked };

/** A departing layer holds Back, Forward and restores until it unmounts or parks under a page. */
const stillLeaving = (layer: MountedLayer) => layer.leaving !== false && !layer.parked;

// WebKit retains at most 100 back/forward entries, including the current entry.
const HISTORY_CAPACITY = 100;

function sameScreen(a: Visit, b: Visit) {
  return a.url === b.url && a.layers.length === b.layers.length &&
    a.layers.every((layer, i) => layer === b.layers[i]) && a.card?.feed === b.card?.feed &&
    a.card?.paper === b.card?.paper;
}

/** The router's state of an entry (`usr`) without the motion its route arrived with, when it has one. */
function withoutArrivalMotion(state: unknown) {
  const usr = (state as { usr?: unknown } | null)?.usr;
  if (!usr || typeof usr !== 'object' || !('pageMotion' in usr)) return {};
  const kept: Record<string, unknown> = { ...usr };
  delete kept.pageMotion;
  return { usr: kept };
}

/** Native history owns traversal. Only entries observed by this account's mounted app are destinations. */
export class DesktopNavigation {
  private visits = new Map<number, Visit>();
  private feeds = new Map<string, Feed>();
  private mounted = new Map<Layer, MountedLayer>();
  private listeners = new Set<() => void>();
  private index = -1;
  private moving: Destination | null = null;
  private underlay: Visit | undefined;
  private restoring: Layer | null = null;
  private connected = false;
  private renderedRoute = '';
  private unrecordedLayers = 0;

  private readonly history: Pick<History, 'state' | 'go' | 'pushState'>;

  constructor(history: Pick<History, 'state' | 'go' | 'pushState'>) { this.history = history; }

  connect() {
    this.connected = true;
    return () => { this.connected = false; };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private notify() {
    for (const listener of this.listeners) listener();
  }

  private get current() { return this.underlay ?? this.visits.get(this.index); }

  private commitUnderlay() {
    if (this.underlay) this.visits.set(this.index, this.underlay);
    this.underlay = undefined;
  }

  route(key: string, url: string, action: string, eligible: boolean) {
    const index: unknown = this.history.state?.idx;
    if (typeof index !== 'number') return;
    this.renderedRoute = key;
    if (!eligible) {
      this.restoring = null;
      this.underlay = undefined;
      this.visits.clear();
      this.index = index;
      this.reconcile();
      return;
    }
    const known = this.visits.get(index);
    if (known?.route === key && known.url === url) {
      this.index = index;
      this.reconcile();
      return;
    }
    this.commitUnderlay();
    if (action === 'PUSH') this.truncate(index);
    if (action === 'POP' && !known) this.visits.clear();
    this.remember(index, { route: key, url, layers: [] });
    this.reconcile();
  }

  private truncate(start: number) {
    for (const index of this.visits.keys()) if (index >= start) this.visits.delete(index);
  }

  private remember(index: number, visit: Visit) {
    this.index = index;
    this.visits.set(index, visit);
    const first = index - HISTORY_CAPACITY + 1;
    for (const key of this.visits.keys()) if (key < first) this.visits.delete(key);
  }

  private push(visit: Visit, layer = false) {
    const index = this.index + 1;
    // Keep React Router's key and user state for a same-route visit. Its next route
    // push reads idx from the current entry, including our card and overlay entries.
    // A layer's entry (a reader, Similar) leaves out the motion the route arrived with
    // (`pageMotion`, use-page-transition-custom.ts): with it, a page opened from a reader over a
    // page reached from the agent's chat left without sliding off the reader. A card's entry is
    // that same page at another card, and keeps it as the page's own entry does.
    try {
      const state = this.history.state;
      this.history.pushState({ ...state, idx: index, ...(layer ? withoutArrivalMotion(state) : {}) }, '');
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error;
      return false;
    }
    this.commitUnderlay();
    this.truncate(index);
    this.remember(index, visit);
    return true;
  }

  pop = () => {
    this.index = this.history.state?.idx ?? -1;
    this.underlay = this.moving?.index === this.index ? this.moving.underlay : undefined;
    this.moving = null;
    this.restoring = null;
    this.reconcile();
  };

  private reconcileParked(discard: 'pop' | 'evict' = 'pop') {
    const layers = this.current?.layers ?? [];
    // Keep a parked reader through descendant pages so the last Back can uncover its existing DOM.
    // Its exact layer identity matters: retargeting pushes a new visit but keeps the original parent.
    for (const [layer, mounted] of this.mounted) {
      const { parked } = mounted;
      if (!parked) continue;
      if (layers.includes(layer)) {
        mounted.parked = undefined;
        mounted.leaving = false;
        parked.unpark();
      } else if (![...this.visits].some(([index, entry]) => index < this.index && entry.layers.includes(layer))) {
        mounted.parked = undefined;
        mounted.leaving = discard;
        parked.discard();
      }
    }
  }

  reconcile() {
    const visit = this.current;
    const layers = visit?.layers ?? [];
    // A traversal or owner restoration supersedes cleanup that only recorded an ongoing scroll.
    for (const mounted of this.mounted.values()) if (mounted.leaving === 'evict') mounted.leaving = 'pop';
    this.reconcileParked();
    for (const [layer, mounted] of [...this.mounted].reverse()) {
      if (!layers.includes(layer) && !mounted.leaving) {
        mounted.leaving = 'pop';
        mounted.close();
      }
    }
    if (visit?.route === this.renderedRoute && ![...this.mounted.values()].some(stillLeaving)) {
      const missing = layers.find(layer => !this.mounted.has(layer));
      if (missing && this.restoring !== missing) {
        this.restoring = missing;
        if (!missing.reopen()) this.restoring = null;
      }
      if (!missing && visit?.card) this.restoreCard(visit);
    }
    this.notify();
  }

  isRestoringLayer(tag: string) { return this.restoring?.tag === tag; }

  openLayer(tag: string, close: () => void, reopen: () => boolean) {
    const restoring = this.restoring;
    if (!restoring) this.confirmCard();
    const visit = this.current;
    if (!visit || this.history.state?.idx !== this.index) return;
    const restored = restoring?.tag === tag && visit.layers.includes(restoring);
    let opened = restored ? restoring : { tag, reopen, parent: { index: this.index, screen: visit } };
    if (restored) {
      this.restoring = null;
    } else if (this.unrecordedLayers || !this.push({ ...visit, layers: [...visit.layers, opened], card: undefined }, true)) {
      // A modal can open after WebKit's write limit. Closing it must consume no entry.
      this.unrecordedLayers++;
      this.notify();
      return { release: () => { this.unrecordedLayers--; this.reconcile(); } };
    }
    const mounted: MountedLayer = { close, leaving: false };
    this.mounted.set(opened, mounted);
    this.reconcile();
    return {
      dismiss: () => {
        if (!mounted.leaving) mounted.leaving = 'dismiss';
        this.notify();
      },
      // Only a layer closed by navigation can wait under later pages. It stays there while its visit
      // is reachable behind them; Back uncovers it without rebuilding the reader during the animation.
      park: (unpark: () => void, discard: () => void) => {
        if (mounted.leaving !== 'pop' || mounted.parked) return false;
        mounted.parked = { unpark, discard };
        this.reconcile();
        return true;
      },
      retarget: (nextReopen: () => boolean) => {
        const current = this.current;
        if (!current || mounted.leaving || current.layers.at(-1) !== opened) return;
        this.mounted.delete(opened);
        opened = { tag, parent: opened.parent, reopen: nextReopen };
        const next = { ...current, layers: [...current.layers.slice(0, -1), opened], card: undefined };
        if (!this.push(next, true)) {
          this.commitUnderlay();
          this.truncate(this.index + 1);
          this.visits.set(this.index, next);
        }
        this.mounted.set(opened, mounted);
        this.reconcile();
      },
      release: () => {
        if (!this.mounted.delete(opened)) return;
        if (this.connected && (mounted.leaving === false || mounted.leaving === 'dismiss') && this.current?.layers.includes(opened) &&
            this.history.state?.idx === this.index) {
          this.returnToParent(opened.parent);
        } else if (this.connected) {
          // Keep the unmount barrier for an earlier reader, without snapping a feed after eviction.
          if (mounted.leaving === 'evict' && !this.current?.layers.length) this.notify();
          else this.reconcile();
        }
      },
    };
  }

  private ownsFeed(visit: Visit, feed: Feed) {
    const top = visit.layers.at(-1);
    return visit.route === feed.route && (feed.similar ? top?.tag === 'similar' : !top);
  }

  private restoreCard(visit: Visit) {
    if (!visit.card) return;
    const feed = this.feeds.get(visit.card.feed);
    if (!feed || !this.ownsFeed(visit, feed)) return;
    const index = feed.find(visit.card.paper);
    if (index >= 0) feed.scroll(index);
  }

  feed(key: string, feed: Feed) {
    const visible = feed.visible();
    this.feeds.set(key, feed);
    const visit = this.current;
    if (visit && this.ownsFeed(visit, feed)) {
      if (visit.card && feed.find(visit.card.paper) >= 0) this.restoreCard(visit);
      else if (visible) visit.card = { feed: key, paper: visible };
    }
    this.notify();
    return () => { if (this.feeds.get(key) === feed) this.feeds.delete(key); };
  }

  confirmCard() {
    const visit = this.current;
    if (!visit || this.unrecordedLayers) return;
    for (const [key, feed] of this.feeds) {
      if (!this.ownsFeed(visit, feed)) continue;
      const paper = feed.visible();
      if (paper) this.card(key, paper);
      break;
    }
  }

  card(key: string, paper: string) {
    const visit = this.current;
    const feed = this.feeds.get(key);
    if (!visit || !feed || this.moving || this.unrecordedLayers || this.index !== this.history.state?.idx || !this.ownsFeed(visit, feed)) return;
    if (!visit.card) visit.card = { feed: key, paper };
    else if (visit.card.paper !== paper) {
      const next = { ...visit, card: { feed: key, paper } };
      if (!this.push(next)) {
        // WebKit rate-limited same-document writes. Keep the current entry on the visible paper.
        this.commitUnderlay();
        this.truncate(this.index + 1);
        this.visits.set(this.index, next);
      }
      // Recording a scroll can evict a parked reader, but must not restore the card's position.
      this.reconcileParked('evict');
      this.notify();
    }
  }

  private returnToParent(parent: ParentVisit) {
    if (this.visits.get(parent.index) === parent.screen) this.traverse({ index: parent.index });
    else this.traverse({ index: Math.min(...this.visits.keys()), underlay: parent.screen });
  }

  private destination(direction: -1 | 1): Destination | undefined {
    const current = this.current;
    if (!current || this.moving || this.unrecordedLayers || this.history.state?.idx !== this.index ||
        [...this.mounted.values()].some(stillLeaving)) return;
    const first = Math.min(...this.visits.keys());
    if (this.index === first && (this.underlay || direction === -1)) {
      // Evicted parents of the oldest dialog share its native slot. Back and Forward
      // can still close/reopen each layer without a push that would destroy later routes.
      const head = this.visits.get(first)!;
      const chain = [...head.layers.map(layer => layer.parent.screen), head];
      const position = chain.indexOf(current);
      const target = position >= 0 ? chain[position + direction] : undefined;
      if (target) return { index: first, underlay: target === head ? undefined : target };
    }
    for (let index = this.index + direction; this.visits.has(index); index += direction) {
      const target = this.visits.get(index)!;
      const feed = target.card && this.feeds.get(target.card.feed);
      if (feed && this.ownsFeed(target, feed) && target.card && feed.find(target.card.paper) < 0) continue;
      if (!sameScreen(current, target)) return { index };
    }
  }

  /**
   * Whether Back to history entry `index` reopens an overlay of this `tag` there: the entry is one
   * this session visited and still keeps. A page opened from the reader offers its way back to
   * the paper only while this holds, which a reload or a long walk through a feed ends.
   */
  holds(index: number, tag: string) {
    return this.visits.get(index)?.layers.some(layer => layer.tag === tag) ?? false;
  }

  canGoBack = () => this.destination(-1) !== undefined;
  canGoForward = () => this.destination(1) !== undefined;

  private traverse(target: Destination) {
    if (this.moving) return;
    if (target.index === this.index) {
      this.underlay = target.underlay;
      this.restoring = null;
      this.reconcile();
    } else {
      this.moving = target;
      this.history.go(target.index - this.index);
      this.notify();
    }
  }

  move(direction: -1 | 1) {
    const target = this.destination(direction);
    if (target) this.traverse(target);
  }

}

/** Resolve a saved overlay against the instance mounted for this account and route. */
export class DesktopOverlayTarget<T> {
  private owners = new WeakMap<DesktopNavigation, { route: string; show: (value: T) => void }>();

  bind(navigation: DesktopNavigation, route: string, show: (value: T) => void) {
    const owner = { route, show };
    this.owners.set(navigation, owner);
    navigation.reconcile();
    return () => {
      if (this.owners.get(navigation) === owner) this.owners.delete(navigation);
    };
  }

  reopen(navigation: DesktopNavigation, route: string, value: T) {
    const owner = this.owners.get(navigation);
    if (!owner || owner.route !== route) return false;
    owner.show(value);
    return true;
  }
}
