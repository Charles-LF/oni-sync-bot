/**
 * 极简 TTL 缓存：给控制台的统计接口用。
 *
 * 排行榜这类聚合必须扫表，页面上每次刷新都算一遍毫无意义，
 * 这里做「N 毫秒内复用同一结果」，并让并发请求共用同一个 Promise（防止缓存击穿）。
 */
export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export class TtlCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly pending = new Map<string, Promise<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** 已缓存且未过期时直接返回，否则调用 loader */
  async get(key: string, loader: () => Promise<T>): Promise<T> {
    const cached = this.store.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.value;

    const inflight = this.pending.get(key);
    if (inflight) return inflight;

    const task = (async () => {
      try {
        const value = await loader();
        this.store.set(key, { value, expiresAt: this.now() + this.ttlMs });
        return value;
      } finally {
        this.pending.delete(key);
      }
    })();

    this.pending.set(key, task);
    return task;
  }

  /** 手动失效（例如写入新数据后） */
  delete(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
    this.pending.clear();
  }

  get size(): number {
    return this.store.size;
  }
}
