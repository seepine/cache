import { LRUCache } from 'lru-cache'
import { LocalLock } from '../lock'
import { CacheAdapter } from '../types'
import type { CacheInput, CacheLockOptions } from '../types'
import { assertCacheInput, encodeNamespace, validateTtlSeconds } from '../utils'

type MemoryAdapterOptions = {
  maxEntries?: number
  maxPending?: number
}

export class MemoryAdapter extends CacheAdapter {
  private readonly localLock: LocalLock
  private readonly store: LRUCache<string, {}>
  private readonly namespaces = new Map<string, Set<string>>()
  private singlePrefix?: string

  constructor(options: MemoryAdapterOptions = {}) {
    super()
    const maxEntries = options.maxEntries ?? 99999
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError('maxEntries 必须为正安全整数')
    }
    this.localLock = new LocalLock(options.maxPending)
    this.store = new LRUCache({
      maxSize: maxEntries,
      ttlResolution: 0,
      perf: Date,
      noDisposeOnSet: true,
      onInsert: (_, key, reason) => {
        if (reason === 'add') this._track(key)
      },
      dispose: (_, key) => {
        if (!this.singlePrefix) this._indexKey(key, false)
      },
    })
  }

  /** 独占一个命名空间时直接清空 LRU，首次混用时才为已有键建立索引。 */
  private _track(key: string): void {
    if (this.store.size === 1) {
      this.singlePrefix = /^[^:]*:cache:/.exec(key)?.[0]
    }
    if (!this.singlePrefix) return this._indexKey(key, true)
    if (key.startsWith(this.singlePrefix)) return

    this.singlePrefix = undefined
    // 包括尚未被惰性删除的过期键，避免它们继续占用容量。
    this.store.allowStale = true
    try {
      for (const stored of this.store.keys()) this._indexKey(stored, true)
    } finally {
      this.store.allowStale = false
    }
  }

  /** 仅索引缓存键；过期、主动删除和容量淘汰共用 LRU 的移除通知。 */
  private _indexKey(key: string, add: boolean): void {
    const end = key.indexOf(':')
    if (end < 0 || !key.startsWith(':cache:', end)) return
    const namespace = key.slice(0, end)
    const keys = this.namespaces.get(namespace)
    if (add) {
      if (keys) keys.add(key)
      else this.namespaces.set(namespace, new Set([key]))
    } else if (keys?.delete(key) && !keys.size) {
      this.namespaces.delete(namespace)
    }
  }

  lock<T>(
    key: string,
    fn: () => Promise<T> | T,
    options: CacheLockOptions,
  ): Promise<T> {
    return this.localLock.run(key, fn, options.timeoutSeconds)
  }

  async set<T>(
    key: string,
    value: CacheInput<T>,
    expireSeconds = 0,
  ): Promise<void> {
    assertCacheInput(value)
    const ttl = validateTtlSeconds(expireSeconds) * 1000
    this.store.set(key, value as {}, { ttl, size: 1 })
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.store.get(key) as T | undefined
  }

  async del(key: string): Promise<void> {
    this.store.delete(key)
  }

  async expire(key: string, expireSeconds: number): Promise<void> {
    const ttl = validateTtlSeconds(expireSeconds) * 1000
    if (ttl === 0) return this.del(key)
    const value = this.store.get(key)
    if (value !== undefined) this.store.set(key, value, { ttl, size: 1 })
  }

  async clear(namespace: string): Promise<void> {
    const encoded = encodeNamespace(namespace)
    if (this.singlePrefix === `${encoded}:cache:`) return this.store.clear()
    const keys = this.namespaces.get(encoded)
    if (!keys) return
    for (const key of keys) this.store.delete(key)
  }

  async close(): Promise<void> {}
}
