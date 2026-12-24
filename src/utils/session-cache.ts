/**
 * A small keep-while-the-tab-lives cache for screens that unmount and remount
 * constantly (the lists page, and the save-to-list modal opening and closing).
 *
 * Every one of those remounts used to start from nothing and re-read
 * everything it had shown two seconds earlier — each pass a fresh set of
 * uncancellable round trips, and the user staring at a skeleton for data the
 * page had just had in its hands. A component seeds its state from here and
 * paints immediately; the fresh read still runs and replaces both the state
 * and the cache, so the cost of a remount drops from "wait for the network"
 * to "one quiet revalidation behind data already on screen".
 *
 * Recency-bounded: `set` and `get` refresh an entry's position and the oldest
 * entry falls out past `maxEntries`. Module-scoped by design — this is a
 * per-tab session cache, not storage; nothing here survives a reload.
 */
export function createSessionCache<T = unknown>({ maxEntries = 16, budget }: {
  maxEntries?: number;
  budget?: { limit: number; measure: (value: T, key: string) => number };
} = {}) {
  const entries = new Map<string, { value: T; size: number }>();
  let total = 0;

  function remove(key: string) {
    const entry = entries.get(key);
    if (!entry) return;
    total -= entry.size;
    entries.delete(key);
  }

  return {
    get(key: string) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key: string, value: T) {
      const size = budget?.measure(value, key) ?? 0;
      remove(key);
      // A single oversized item should not displace the rest of the cache.
      if (budget && size > budget.limit) return;
      entries.set(key, { value, size });
      total += size;
      while (entries.size > maxEntries || (budget && total > budget.limit)) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        remove(oldest.value);
      }
    },
    delete: remove,
    /** Removes every entry whose key `matches`. */
    deleteWhere(matches: (key: string) => boolean) {
      for (const key of entries.keys()) {
        if (matches(key)) remove(key);
      }
    },
    clear() {
      entries.clear();
      total = 0;
    },
  };
}

/** A cache `createSessionCache` made, holding values of type `T`. */
export type SessionCache<T> = ReturnType<typeof createSessionCache<T>>;
