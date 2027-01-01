import { RedisClient, type RedisOptions } from 'bun'
import { LocalLock, runDistributedLock } from '../lock'
import type { CacheAdapter, CacheInput, CacheLockOptions } from '../types'
import { assertCacheInput, encodeNamespace, validateTtlSeconds } from '../utils'
export type { RedisOptions } from 'bun'

const RENEW_LOCK_SCRIPT =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("PEXPIRE", KEYS[1], ARGV[2]) else return 0 end'
const RELEASE_LOCK_SCRIPT =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end'

/** Redis 的 PX 和 PEXPIRE 接收整数毫秒。 */
const lockTtlMs = (seconds: number): string => {
  return String(Math.ceil(seconds * 1000))
}

export class BunRedisAdapter implements CacheAdapter {
  private readonly client: RedisClient
  private readonly queue = new LocalLock(Number.MAX_SAFE_INTEGER)

  /** 未传 URL 时使用 Bun 的默认 Redis 连接配置。 */
  constructor(url?: string, options?: RedisOptions) {
    this.client = new RedisClient(url, options)
  }

  /** 执行针对单个锁键的原子操作。 */
  private async _evalLock(
    script: string,
    key: string,
    ...args: string[]
  ): Promise<boolean> {
    const result = await this.client.send('EVAL', [script, '1', key, ...args])
    return Number(result) === 1
  }

  lock<T>(
    key: string,
    fn: () => Promise<T> | T,
    options: CacheLockOptions,
  ): Promise<T> {
    const run = () => {
      return runDistributedLock(key, fn, options, {
        acquire: async (owner, seconds) => {
          const args = [key, owner, 'NX', 'PX', lockTtlMs(seconds)]
          return (await this.client.send('SET', args)) === 'OK'
        },
        renew: (owner, seconds) => {
          return this._evalLock(
            RENEW_LOCK_SCRIPT,
            key,
            owner,
            lockTtlMs(seconds),
          )
        },
        release: (owner) => {
          return this._evalLock(RELEASE_LOCK_SCRIPT, key, owner)
        },
      })
    }
    // 无限等待时先在实例内排队，避免所有等待者同时轮询。每个任务仍须拿到 Redis 锁。
    return options.timeoutSeconds === 0 ? this.queue.run(key, run, 0) : run()
  }

  async set<T>(
    key: string,
    value: CacheInput<T>,
    expireSeconds = 0,
  ): Promise<void> {
    assertCacheInput(value)
    const ttl = validateTtlSeconds(expireSeconds)
    const binary = value instanceof ArrayBuffer
    const data = binary ? Buffer.from(value).toString('base64') : value
    const payload = JSON.stringify({ time: Date.now(), binary, data })
    const result =
      ttl > 0
        ? await this.client.set(key, payload, 'EX', ttl)
        : await this.client.set(key, payload)
    if (result !== 'OK') {
      throw new Error(
        `set cache failed, key: ${key}, expireSeconds: ${expireSeconds}`,
      )
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    const raw = await this.client.get(key)
    if (!raw) {
      return undefined
    }
    try {
      const { binary, data } = JSON.parse(raw)
      if (binary) {
        return new Uint8Array(Buffer.from(data, 'base64')).buffer as T
      }
      return data as T
    } catch {
      return undefined
    }
  }

  async del(key: string): Promise<void> {
    await this.client.del(key)
  }

  async expire(key: string, expireSeconds: number): Promise<void> {
    await this.client.expire(key, validateTtlSeconds(expireSeconds))
  }

  /** 逐批扫描，命名空间里的 glob 特殊字符必须按字面量匹配。 */
  async clear(namespace: string): Promise<void> {
    const literal = encodeNamespace(namespace).replace(/[\\*?[\]]/g, '\\$&')
    const pattern = `${literal}:cache:*`
    let cursor = '0'
    do {
      const [next, keys] = await this.client.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        100,
      )
      if (keys.length) {
        await this.client.del(...keys)
      }
      cursor = next
    } while (cursor !== '0')
  }

  async close(): Promise<void> {
    this.client.close()
  }
}
