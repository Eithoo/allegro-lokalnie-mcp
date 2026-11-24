/**
 * @fileoverview Bounded Least Recently Used (LRU) cache with optional TTL.
 */

interface CacheEntry<V> {
  readonly value: V;
  readonly expiresAt: number | null;
}

/**
 * Bounded LRU cache backed by ES2022 `Map` insertion-order guarantees.
 */
export class LruCache<K, V> {
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number | null;
  private readonly store = new Map<K, CacheEntry<V>>();

  constructor(maxEntries = 500, defaultTtlMs: number | null = null) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('LruCache maxEntries must be a positive integer.');
    }
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
  }

  /**
   * Retrieves a value by key and promotes it to most-recently-used position.
   * Returns `undefined` if absent or expired (`Date.now() >= expiresAt`).
   */
  public get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }

    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  /**
   * Inserts or updates a key-value pair, evicting the oldest entry if capacity is exceeded.
   * Non-positive or non-finite TTLs delete any existing key and skip storing without evicting others.
   */
  public set(key: K, value: V, customTtlMs?: number): void {
    const effectiveTtl = customTtlMs ?? this.defaultTtlMs;
    if (effectiveTtl !== null && (!Number.isFinite(effectiveTtl) || effectiveTtl <= 0)) {
      this.store.delete(key);
      return;
    }

    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    const expiresAt = effectiveTtl !== null ? Date.now() + effectiveTtl : null;
    this.store.set(key, { value, expiresAt });
  }

  /**
   * Checks whether a non-expired entry exists for `key` without mutating recency order.
   */
  public has(key: K): boolean {
    const entry = this.store.get(key);
    if (!entry) {
      return false;
    }
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Removes all entries from the cache.
   */
  public clear(): void {
    this.store.clear();
  }

  /**
   * Current number of entries in the cache.
   */
  public get size(): number {
    return this.store.size;
  }
}
