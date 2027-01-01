import { MemoryAdapter } from './adapt/memory'
import { NearCache, type CacheValue } from './near-cache'
import type {
  CacheAdapter,
  CacheConstructorOpts,
  CacheInput,
  CacheLockOptions,
  TtlValue,
} from './types'
import { assertCacheInput, encodeNamespace, parseTtlSecond } from './utils'
export * from './types'
export { MemoryAdapter }
export type GloalKeys = string

/** 仅对本库写入的版本化记录解包，旧值原样读取但不回填。 */
const isCacheValue = <T>(value: unknown): value is CacheValue<T> => {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Partial<CacheValue<T>>
  return (
    record.__cacheValueVersion === 1 &&
    Number.isFinite(record.ttl) &&
    (record.expireAt === null || Number.isFinite(record.expireAt)) &&
    'data' in record
  )
}

export class Cache<Keys = GloalKeys> {
  private readonly namespace: string
  private readonly prefix: string
  private readonly adapter: CacheAdapter
  private readonly lockOptions: CacheLockOptions
  private readonly direct: boolean
  private readonly nearCache?: NearCache

  constructor(opts: CacheConstructorOpts = {}) {
    this.namespace = opts.namespace ?? 'cache'
    this.prefix = `${encodeNamespace(this.namespace)}:`
    this.adapter = opts.adapter ?? new MemoryAdapter()
    this.lockOptions = {
      timeoutSeconds: opts.lockTimeoutSeconds ?? 0,
      acquireIntervalMs: opts.lockAcquireIntervalMs ?? 100,
      watchDogSeconds: opts.lockWatchDogSeconds ?? 20,
    }
    // 仅实例独占的单层内存缓存无需跨层传递过期元数据。
    this.direct = !opts.adapter && !opts.multiLevelEnabled
    if (!opts.multiLevelEnabled) {
      return
    }

    const max = opts.multiLevelMaxEntries ?? 999
    const ttl = opts.multiLevelTtl ?? 5000
    this.nearCache = new NearCache(max, ttl)
  }

  private _buildKey(purpose: 'cache' | 'lock' | 'load', key: Keys): string {
    return `${this.prefix}${purpose}:${key}`
  }

  private _runLock<T>(
    purpose: 'lock' | 'load',
    key: Keys,
    fn: () => Promise<T> | T,
    timeoutSeconds?: number,
  ): Promise<T> {
    return this.adapter.lock(this._buildKey(purpose, key), fn, {
      ...this.lockOptions,
      timeoutSeconds: timeoutSeconds ?? this.lockOptions.timeoutSeconds,
    })
  }

  async set<T>(key: Keys, value: CacheInput<T>, ttl?: TtlValue): Promise<this> {
    return this._write(key, value, parseTtlSecond(ttl))
  }

  /** set 和 getOrSet 共用写入逻辑，业务 TTL 已换算为整数秒。 */
  private async _write(
    key: Keys,
    value: unknown,
    seconds: number,
  ): Promise<this> {
    if (value === undefined) {
      await this.del(key)
      return this
    }
    const cacheKey = this._buildKey('cache', key)
    if (this.direct) {
      await this.adapter.set(cacheKey, value, seconds)
      return this
    }
    assertCacheInput(value)
    const ttlMs = seconds * 1000
    const record: CacheValue<unknown> | undefined =
      value instanceof ArrayBuffer
        ? undefined
        : {
            __cacheValueVersion: 1,
            expireAt: ttlMs > 0 ? Date.now() + ttlMs : null,
            ttl: ttlMs,
            data: value,
          }
    const nearCache = this.nearCache
    const write = nearCache?.begin(cacheKey, 'write')
    let canFill: boolean | undefined
    try {
      await this.adapter.set(cacheKey, record ?? value, seconds)
    } finally {
      canFill = nearCache?.finish(cacheKey, write)
    }
    nearCache?.update(cacheKey, canFill ? record : undefined)
    return this
  }

  get<T>(key: Keys): Promise<T | undefined> {
    const cacheKey = this._buildKey('cache', key)
    return this.direct ? this.adapter.get<T>(cacheKey) : this._read<T>(cacheKey)
  }

  /** 旧格式值可读，但不回填一级缓存。 */
  private async _read<T>(cacheKey: string): Promise<T | undefined> {
    const nearCache = this.nearCache
    const cached = nearCache?.get(cacheKey)
    if (cached) {
      return cached.data as T
    }

    const read = nearCache?.begin(cacheKey, 'read')
    let value: T | CacheValue<T> | undefined
    let canFill: boolean | undefined
    try {
      value = await this.adapter.get<T | CacheValue<T>>(cacheKey)
    } finally {
      canFill = nearCache?.finish(cacheKey, read)
    }
    if (!isCacheValue<T>(value)) {
      return value
    }
    if (value.expireAt !== null && Date.now() >= value.expireAt) {
      return undefined
    }
    if (canFill) {
      nearCache?.update(cacheKey, value)
    }
    return value.data
  }

  async del(key: Keys): Promise<void> {
    const cacheKey = this._buildKey('cache', key)
    await this.adapter.del(cacheKey)
    this.nearCache?.invalidate(cacheKey)
  }

  async getOrSet<T>(
    key: Keys,
    getFn: () => Promise<CacheInput<T>> | CacheInput<T>,
    ttl?: TtlValue,
  ): Promise<T> {
    const seconds = parseTtlSecond(ttl)
    const cached = await this.get<T>(key)
    if (cached !== undefined) {
      return cached
    }
    const load = async (): Promise<T> => {
      const existing = await this.get<T>(key)
      if (existing !== undefined) {
        return existing
      }
      const result = await getFn()
      if (result !== undefined) {
        await this._write(key, result, seconds)
      }
      return result
    }
    return this._runLock('load', key, load)
  }

  async clear(): Promise<void> {
    await this.adapter.clear(this.namespace)
    this.nearCache?.clear()
  }

  async lock<T>(
    key: Keys,
    fn: () => Promise<T> | T,
    timeoutSeconds?: number,
  ): Promise<T> {
    return this._runLock('lock', key, fn, timeoutSeconds)
  }

  async close(): Promise<void> {
    try {
      await this.adapter.close()
    } catch {}
  }
}
