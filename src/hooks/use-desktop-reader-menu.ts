import { useContext, useLayoutEffect, useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import type { ReaderCard, ReaderRecord } from '../components/feed/paper-menu.tsx';
import { DesktopNavigationContext } from '../context/desktop-navigation-context.ts';
import type { DesktopNavigation } from '../utils/desktop-navigation.ts';

type Entry = { owner?: symbol; card?: ReaderRecord | ReaderCard; listeners: Set<() => void> };
const sessions = new WeakMap<DesktopNavigation, Map<string, Entry>>();

// A reopened viewer can outlive its original PaperCard. Keep only mounted actions and active subscribers.
function readerMenu(navigation: DesktopNavigation, key: string, surface: string) {
  let cards = sessions.get(navigation);
  if (!cards) { cards = new Map(); sessions.set(navigation, cards); }
  const directory = cards;
  const owner = Symbol();
  let saved: ReaderRecord | null = null;
  const entry = () => {
    let slot = directory.get(key);
    if (!slot) { slot = { listeners: new Set() }; directory.set(key, slot); }
    return slot;
  };
  const prune = (slot: Entry) => { if (!slot.owner && !slot.listeners.size) directory.delete(key); };
  return {
    hasGraphCard: () => surface === 'connections' && directory.get(key)?.owner === owner,
    snapshot: () => directory.get(key)?.card ?? saved,
    subscribe(listener: () => void) {
      const slot = entry();
      slot.listeners.add(listener);
      return () => { slot.listeners.delete(listener); prune(slot); };
    },
    publish(card: ReaderCard) {
      const slot = entry();
      slot.owner = owner;
      slot.card = card;
      for (const listener of slot.listeners) listener();
    },
    detach() {
      const slot = directory.get(key);
      if (slot?.owner !== owner) return;
      delete slot.owner;
      // History can reopen this reader before Explorer remounts the card.
      // Keep its record with the history entry and leave the directory free to prune.
      if (slot.card) {
        const { about, links, shareUrl } = slot.card;
        saved = { about, links, shareUrl };
        slot.card = saved;
      }
      for (const listener of slot.listeners) listener();
      prune(slot);
    },
  };
}

export function useDesktopReaderMenu(surface: string, paperId: string) {
  const desktop = useContext(DesktopNavigationContext);
  const route = useLocation().key;
  const menu = useMemo(() => desktop && readerMenu(desktop, JSON.stringify([route, surface, paperId]), surface),
    [desktop, route, surface, paperId]);
  useLayoutEffect(() => () => menu?.detach(), [menu]);
  return menu;
}
