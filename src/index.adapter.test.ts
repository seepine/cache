import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Cache } from '.'
import type { CacheAdapter, CacheLockOptions, CacheMultiLevelOpts } from '.'
import { runDistributedLock } from './lock'
import { encodeNamespace, sleep } from './utils'
import { LRUCache } from 'lru-cache'

class CustomClient implements CacheAdapter {
  protected store = new LRUCache<string, any>({ max: 100 })

  async lock<T>(
    key: string,
    fn: () => Promise<T> | T,
    options: CacheLockOptions,
  ): Promise<T> {
    return runDistributedLock(key, fn, options, {
      acquire: async (owner, ttlSeconds) => {
        if (this.store.has(key)) {
          return false
        }
        this.store.set(key, owner, { ttl: ttlSeconds * 1000 })
        return true
      },
      renew: async (owner, ttlSeconds) => {
        if (this.store.get(key) !== owner) {
          return false
        }
        this.store.set(key, owner, { ttl: ttlSeconds * 1000 })
        return true
      },
      release: async (owner) => {
        if (this.store.get(key) !== owner) {
          return false
        }
        this.store.delete(key)
        return true
      },
    })
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    this.store.set(key, value, {
      ttl: ttl !== undefined && ttl > 0 ? ttl * 1000 : undefined,
    })
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.store.get(key) as T | undefined
  }

  async del(key: string): Promise<void> {
    this.store.delete(key)
  }

  async expire(key: string, ttl: number): Promise<void> {
    const value = this.store.get(key)
    if (value !== undefined) {
      await this.set(key, value, ttl)
    }
  }

  async clear(namespace: string): Promise<void> {
    const prefix = `${encodeNamespace(namespace)}:cache:`
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix)) {
        this.store.delete(key)
      }
    }
  }

  async close(): Promise<void> {}
}

describe('Cache（adapter 模式）', () => {
  let client: CustomClient
  let cache: Cache

  const createMultiLevelCache = (
    options: Partial<CacheMultiLevelOpts> = {},
  ): Cache => {
    return new Cache({ adapter: client, multiLevelEnabled: true, ...options })
  }

  beforeEach(() => {
    client = new CustomClient()
    cache = new Cache({ adapter: client })
  })

  afterEach(async () => {
    await cache.clear()
    await cache.close()
  })

  it('仅使用 Adapter 时不创建本地 LRU', async () => {
    await cache.set('name', 'tom')
    expect(await cache.get('name')).toBe('tom')
    expect(
      Object.values(cache).some((value) => value instanceof LRUCache),
    ).toBe(false)
  })

  it('set undefined 后不保存内部包装对象', async () => {
    await cache.set('empty', undefined)
    expect(await cache.get('empty')).toBeUndefined()
    expect(await client.get('cache:cache:empty')).toBeUndefined()
  })

  it('一级缓存按最近最少使用顺序淘汰，二级缓存不受影响', async () => {
    cache = createMultiLevelCache({ multiLevelMaxEntries: 2 })
    const get = vi.spyOn(client, 'get')
    await cache.set('a', 1)
    await cache.set('b', 2)
    expect(await cache.get('a')).toBe(1)
    await cache.set('c', 3)

    expect(await cache.get('a')).toBe(1)
    expect(await cache.get('c')).toBe(3)
    expect(get).not.toHaveBeenCalled()
    expect(await cache.get('b')).toBe(2)
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('加载锁和业务锁不会共用可修改的配置对象', async () => {
    const lock = vi.spyOn(client, 'lock')
    await cache.getOrSet('first', () => 'ok')

    const loadOptions = lock.mock.calls[0]![2]
    loadOptions.timeoutSeconds = 7
    await cache.getOrSet('second', () => 'ok')
    await cache.lock('second', () => 'ok', 2)

    expect(
      lock.mock.calls.map(([key, , options]) => [key, options.timeoutSeconds]),
    ).toEqual([
      ['cache:load:first', 7],
      ['cache:load:second', 0],
      ['cache:lock:second', 2],
    ])
  })

  it('getOrSet 将 1h 换算为 3600 秒传给 Adapter', async () => {
    const set = vi.spyOn(client, 'set')
    await cache.getOrSet('name', () => 'tom', '1h')
    expect(set).toHaveBeenCalledWith(
      'cache:cache:name',
      expect.anything(),
      3600,
    )
  })

  it('set 使用字符串 TTL（1s）后会过期', async () => {
    await cache.set('code', '1234', '1s')
    expect(await cache.get('code')).toBe('1234')

    await sleep(1200)
    expect(await cache.get('code')).toBeUndefined()
  })

  it('close：即使 adapter.close 抛错，也不会抛异常', async () => {
    vi.spyOn(client, 'close').mockRejectedValue(new Error('close failed'))

    await expect(cache.close()).resolves.toBeUndefined()
  })

  it('clear 后当前缓存数据会被清掉', async () => {
    cache = new Cache({ adapter: client, namespace: 'app' })

    await cache.set('name', 'tom')
    await client.set('other:cache:name', 'jack')

    await cache.clear()

    expect(await cache.get('name')).toBeUndefined()
    expect(await client.get('other:cache:name')).toBe('jack')
  })

  it('multiLevel 开启时，del 后缓存会失效', async () => {
    cache = createMultiLevelCache()

    await cache.set('name', 'tom')
    await cache.del('name')
    expect(await cache.get('name')).toBeUndefined()
  })

  it('multiLevel 开启时，一级缓存命中后即使二级删了也能读到', async () => {
    cache = createMultiLevelCache({ multiLevelTtl: 50 })

    await cache.set('name', 'tom')
    const stored = await client.get<{ data: string }>('cache:cache:name')
    expect(stored?.data).toBe('tom')
    await client.del('cache:cache:name')
    expect(await client.get('cache:cache:name')).toBeUndefined()

    expect(await cache.get('name')).toBe('tom')
    await sleep(80)
    expect(await cache.get('name')).toBeUndefined()
  })

  it('multiLevel 开启时，clear 会把一级缓存也清掉', async () => {
    cache = createMultiLevelCache()

    await cache.set('name', 'tom')
    await cache.clear()

    expect(await cache.get('name')).toBeUndefined()
  })

  const mutations = [
    { op: 'del', mutate: () => cache.del('name'), expected: undefined },
    { op: 'set', mutate: () => cache.set('name', '新值'), expected: '新值' },
    { op: 'clear', mutate: () => cache.clear(), expected: undefined },
  ]

  it.each(mutations)(
    '多级缓存的迟到读不会在 $op 后回填旧值',
    async ({ mutate, expected }) => {
      await cache.set('name', 'tom')
      cache = createMultiLevelCache()

      const get = client.get.bind(client)
      vi.spyOn(client, 'get').mockImplementationOnce(async (key) => {
        const snapshot = await get(key)
        await mutate()
        return snapshot
      })

      expect(await cache.get('name')).toBe('tom')
      expect(await cache.get('name')).toBe(expected)
    },
  )

  it.each(mutations)(
    '多级缓存的写响应晚于 $op 时不能重新发布旧值',
    async ({ mutate, expected }) => {
      cache = createMultiLevelCache()
      const set = client.set.bind(client)
      vi.spyOn(client, 'set').mockImplementationOnce(
        async (key, value, ttl) => {
          await set(key, value, ttl)
          await mutate()
        },
      )

      await cache.set('name', '旧值')
      expect(await cache.get('name')).toBe(expected)
    },
  )

  it('并发读写按序完成时仍会回填最近的有效值', async () => {
    cache = createMultiLevelCache()
    await Promise.all([cache.set('key', 1), cache.set('key', 2)])
    await client.del('cache:cache:key')
    expect(await cache.get('key')).toBe(2)

    const writer = new Cache({ adapter: client })
    await writer.set('other', 3)
    await Promise.all([cache.get('other'), cache.get('other')])
    await client.del('cache:cache:other')
    expect(await cache.get('other')).toBe(3)
  })

  it('短业务 TTL 不会被一级缓存延长', async () => {
    cache = createMultiLevelCache({ multiLevelTtl: 5000 })
    await cache.set('short', 'value', '2s')

    expect(await client.get<{ data: string }>('cache:cache:short')).toEqual(
      expect.objectContaining({ data: 'value' }),
    )

    await sleep(1200)
    expect(await cache.get('short')).toBe('value')

    await sleep(1000)
    expect(await cache.get('short')).toBeUndefined()
  })

  it('二级回填不会超过 Adapter 中记录的业务过期时间', async () => {
    const writer = new Cache({ adapter: client })
    cache = createMultiLevelCache({ multiLevelTtl: 5000 })
    await writer.set('refill', 'value', '2s')
    await sleep(500)

    const get = vi.spyOn(client, 'get')
    expect(await cache.get('refill')).toBe('value')
    expect(get).toHaveBeenCalledTimes(1)

    await sleep(600)
    expect(await cache.get('refill')).toBe('value')
    expect(get).toHaveBeenCalledTimes(2)

    await sleep(1000)
    expect(await cache.get('refill')).toBeUndefined()
  })

  it('旧格式 Adapter 值可读但不回填一级缓存', async () => {
    cache = createMultiLevelCache()
    await client.set(
      'cache:cache:legacy',
      { expireAt: Date.now() + 20, ttl: 20, data: 'old' },
      1,
    )

    const get = vi.spyOn(client, 'get')
    const expected = { expireAt: expect.any(Number), ttl: 20, data: 'old' }
    expect(await cache.get('legacy')).toEqual(expected)
    expect(await cache.get('legacy')).toEqual(expected)
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('multiLevel 开启时，一级缓存未命中会从二级读取并回填', async () => {
    cache = createMultiLevelCache({ multiLevelTtl: 50 })

    const get = vi.spyOn(client, 'get')
    await cache.set('name', 'tom')
    expect(await cache.get('name')).toBe('tom')
    expect(get).not.toHaveBeenCalled()

    await sleep(80)

    // 一级过期后只读取一次二级，之后命中回填的一级缓存
    expect(await cache.get('name')).toBe('tom')
    expect(get).toHaveBeenCalledTimes(1)
    expect(await cache.get('name')).toBe('tom')
    expect(get).toHaveBeenCalledTimes(1)
  })
})

describe('Cache.lock（adapter 模式）', () => {
  let client: CustomClient
  let cache: Cache

  beforeEach(() => {
    client = new CustomClient()
    cache = new Cache({ adapter: client, lockAcquireIntervalMs: 5 })
  })

  afterEach(async () => {
    await cache.clear()
    await cache.close()
  })

  it('clear 后其他实例仍须等待同键业务锁释放和加载完成', async () => {
    const options = {
      adapter: client,
      lockAcquireIntervalMs: 5,
      lockTimeoutSeconds: 0.5,
    }
    cache = new Cache(options)
    const other = new Cache(options)
    const events: string[] = []
    let waitingLock!: Promise<void>
    let waitingLoad!: Promise<string>
    await cache.lock('k', async () => {
      await cache.getOrSet('k', async () => {
        await cache.clear()
        waitingLock = other.lock('k', () => {
          events.push('下一位')
        })
        waitingLoad = other.getOrSet('k', () => '重复加载')
        await sleep(20)
        events.push('加载完成')
        return 'ok'
      })
      events.push('业务完成')
    })
    await waitingLock
    expect(await waitingLoad).toBe('ok')
    expect(events).toEqual(['加载完成', '业务完成', '下一位'])
  })

  it('拿到锁后执行函数，并在结束时释放锁', async () => {
    cache = new Cache({
      adapter: client,
      lockWatchDogSeconds: 0.01,
      lockAcquireIntervalMs: 5,
    })

    const result = await cache.lock(
      'order',
      async () => {
        await sleep(30)
        return 'ok'
      },
      1,
    )

    expect(result).toBe('ok')
    expect(await client.get('cache:lock:order')).toBeUndefined()
  })

  it('超过 timeout 还拿不到锁时会报错', async () => {
    const cache1 = new Cache({ adapter: client, lockAcquireIntervalMs: 5 })
    const cache2 = new Cache({ adapter: client, lockAcquireIntervalMs: 5 })

    const holding = cache1.lock(
      'timeout',
      async () => {
        await sleep(80)
        return 'hold'
      },
      1,
    )

    await sleep(10)

    await expect(cache2.lock('timeout', async () => 'x', 0.02)).rejects.toThrow(
      'lock acquire failed',
    )

    await expect(holding).resolves.toBe('hold')
  })

  it('lock 传入 timeout=0 时也可以正常获取锁', async () => {
    await expect(cache.lock('timeout-zero', async () => 'ok', 0)).resolves.toBe(
      'ok',
    )
  })
})
