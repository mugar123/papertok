// Each cache charges payload bytes plus an allowance for its objects and map entries.
export class FeedCache<Key, Value> {
  private readonly entries = new Map<Key, { value: Value; bytes: number; expiresAt: number }>();
  private bytes = 0;

  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  private remove(key: Key, bytes: number) {
    this.entries.delete(key);
    this.bytes -= bytes;
  }

  get(key: Key, now: number) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.remove(key, entry.bytes);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: Key, value: Value, bytes: number, expiresAt: number) {
    const previous = this.entries.get(key);
    if (previous) this.remove(key, previous.bytes);
    if (bytes > this.maxBytes) return;
    for (const [oldest, entry] of this.entries) {
      if (this.bytes + bytes <= this.maxBytes) break;
      this.remove(oldest, entry.bytes);
    }
    this.entries.set(key, { value, bytes, expiresAt });
    this.bytes += bytes;
  }
}

function createCaches(db: D1Database) {
  return {
    db,
    // About 16,000 current 256-byte vectors at 512 charged bytes each.
    vectors: new FeedCache<number, Int8Array>(8 * 1024 * 1024),
    // The candidates' terms beside their vectors while `LEXICAL_RANKING` is
    // `hybrid` (paper-store.ts), null for a vector stored without them: about
    // 16,000 of about 190 bytes at 446 charged bytes each. Empty otherwise.
    lexicalTerms: new FeedCache<number, Uint32Array | null>(7 * 1024 * 1024),
    notable: new FeedCache<string, Set<number>>(2 * 1024 * 1024),
  };
}

let caches: ReturnType<typeof createCaches> | undefined;

export function feedCaches(db: D1Database) {
  // A changed binding starts cold. Keep only one binding's caches per isolate.
  if (caches?.db !== db) caches = createCaches(db);
  return caches;
}
