/**
 * Minimal Map-backed LRU cache. Re-inserts on get() so most-recently-used
 * entries stay at the tail and the least-recently-used entry is evicted from the head.
 */
export class LruCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly maxEntries: number) {
    if (maxEntries < 1) {
      throw new RangeError('LruCache maxEntries must be >= 1');
    }
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val === undefined && !this.map.has(key)) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val as V);
    return val;
  }

  set(key: K, value: V): this {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(key, value);
    return this;
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}
