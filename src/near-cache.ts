import { LRUCache } from 'lru-cache'

export type CacheValue<T> = {
  __cacheValueVersion: 1
  expireAt: number | null
  ttl: number
  data: T
}

type Request = { kind: 'read' | 'write' }

/** 管理一级缓存，以及并发请求的回填资格。 */
export class NearCache {
  private readonly entries: LRUCache<string, CacheValue<unknown>>
  private readonly pending = new Map<string, Request>()

  constructor(max: number, ttl: number) {
    if (!Number.isSafeInteger(max) || max <= 0) {
      throw new RangeError('multiLevelMaxEntries 必须为正安全整数')
    }
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new RangeError('multiLevelTtl 必须为正有限数')
    }
    this.entries = new LRUCache({ max, ttl, ttlResolution: 0, perf: Date })
  }

  get(key: string): CacheValue<unknown> | undefined {
    return this.entries.get(key)
  }

  /** 同键只记录首次发起的读或最后发起的写。 */
  begin(key: string, kind: Request['kind']): Request | undefined {
    if (kind === 'read' && this.pending.has(key)) {
      return
    }
    const request = { kind }
    this.pending.set(key, request)
    return request
  }

  /** 写入结束也会让并发旧读失去回填资格，但不会取消更新的写入。 */
  finish(key: string, request?: Request): boolean {
    const current = this.pending.get(key)
    if (!request || !current) {
      return false
    }
    const latest = current === request
    if (latest || (request.kind === 'write' && current.kind === 'read')) {
      this.pending.delete(key)
    }
    return latest
  }

  /** 未提供可回填的记录时，只移除热点值，保留其他在途请求。 */
  update(key: string, record?: CacheValue<unknown>): void {
    if (!record) {
      this.entries.delete(key)
      return
    }
    // 一级缓存比已知业务过期时间至少提前一秒失效。
    const ttl =
      record.expireAt === null
        ? this.entries.ttl
        : Math.min(this.entries.ttl, record.expireAt - Date.now() - 1000)
    if (ttl > 0) {
      this.entries.set(key, record, { ttl })
    } else {
      this.entries.delete(key)
    }
  }

  /** 删除热点值并使同键的在途请求失去回填资格。 */
  invalidate(key: string): void {
    this.pending.delete(key)
    this.entries.delete(key)
  }

  clear(): void {
    this.pending.clear()
    this.entries.clear()
  }
}
