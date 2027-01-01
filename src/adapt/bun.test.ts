import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test'
import { Cache } from '../index'
import { sleep } from '../utils'
import { BunRedisAdapter } from './bun'

const TEST_REDIS_URL = process.env.CACHE_TEST_REDIS_URL
const ALLOW_CLEAR_ALL = process.env.CACHE_TEST_REDIS_ALLOW_CLEAR_ALL === '1'

function getTestRedisUrl(): string {
  if (!TEST_REDIS_URL) {
    throw new Error('缺少 CACHE_TEST_REDIS_URL，跳过 Bun Redis 集成测试')
  }
  return TEST_REDIS_URL
}

const describeWithRedis = TEST_REDIS_URL ? describe : describe.skip
const itDisposable = ALLOW_CLEAR_ALL ? it : it.skip

const testRunId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const testPrefix = `cache-test-${testRunId}`
const sentinelKey = `cache-test-sentinel:${testRunId}:keep`

describeWithRedis('BunRedisAdapter（基础功能）', () => {
  let client: BunRedisAdapter
  let namespace: string
  let namespaceCount = 0
  const testKey = (name: string) => `${namespace}:cache:${name}`

  beforeAll(async () => {
    const setupClient = new BunRedisAdapter(getTestRedisUrl())
    try {
      await setupClient.set(sentinelKey, 'keep')
    } finally {
      await setupClient.close()
    }
  })

  beforeEach(() => {
    namespaceCount += 1
    namespace = `${testPrefix}-${namespaceCount}`
    client = new BunRedisAdapter(getTestRedisUrl())
  })

  afterEach(async () => {
    try {
      await client.clear(namespace)
    } finally {
      await client.close()
    }
  })

  afterAll(async () => {
    const verifyClient = new BunRedisAdapter(getTestRedisUrl())
    try {
      expect(await verifyClient.get<string>(sentinelKey)).toBe('keep')
    } finally {
      try {
        await verifyClient.del(sentinelKey)
      } finally {
        await verifyClient.close()
      }
    }
  })

  it('set 后，get 可以拿到同样的字符串', async () => {
    const key = testKey('name')
    await client.set(key, 'tom')
    expect(await client.get<string>(key)).toBe('tom')
  })

  it('旧持有者结束时不会删除新持有者的 Redis 锁', async () => {
    const key = `${namespace}:lock:ownership`
    let markAcquired!: () => void
    let finish!: () => void
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve
    })
    const hold = new Promise<void>((resolve) => {
      finish = resolve
    })
    const holding = client.lock(
      key,
      async () => {
        markAcquired()
        await hold
      },
      { timeoutSeconds: 1, acquireIntervalMs: 5, watchDogSeconds: 20 },
    )
    await acquired
    await client.set(key, 'new-owner', 30)
    finish()
    await expect(holding).rejects.toThrow('lock ownership lost')
    expect(await client.get<string>(key)).toBe('new-owner')
    await client.del(key)
  })

  it('直接写入只接受 ArrayBuffer 作为二进制值', async () => {
    const key = testKey('binary')
    await client.set(key, Uint8Array.of(0, 255).buffer)
    // @ts-expect-error Buffer 不能直接写入
    const writing = client.set(key, Buffer.from([3]))
    await expect(writing).rejects.toThrow('ArrayBuffer')
    const result = await client.get<ArrayBuffer>(key)
    expect(result).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(result!))).toEqual([0, 255])
  })

  it('set 和 expire 按整数秒设置过期时间', async () => {
    const first = testKey('set')
    const second = testKey('expire')
    await client.set(first, 'a', 1)
    await client.set(second, 'b')
    await client.expire(second, 1)
    expect(await client.get<string>(first)).toBe('a')
    expect(await client.get<string>(second)).toBe('b')

    await sleep(1200)
    expect(await client.get(first)).toBeUndefined()
    expect(await client.get(second)).toBeUndefined()
  })

  it('set 和 expire 拒绝小数秒，不改变原值', async () => {
    const key = testKey('invalid-ttl')
    await client.set(key, 'keep')
    await expect(client.set(key, 'new', 0.5)).rejects.toThrow(
      'invalid ttl value',
    )
    await expect(client.expire(key, 1.5)).rejects.toThrow('invalid ttl value')
    expect(await client.get<string>(key)).toBe('keep')
  })

  it('set 传 0 不过期，expire 传 0 立即删除', async () => {
    const key = testKey('zero-ttl')
    await client.set(key, 'value', 0)
    expect(await client.get<string>(key)).toBe('value')
    await client.expire(key, 0)
    expect(await client.get(key)).toBeUndefined()
  })

  it('业务对象中的 binary 字段不影响 JSON 读写', async () => {
    const key = testKey('binary-marker-json')
    const value = { binary: true, data: 'AQI=' }
    await client.set(key, value)
    expect(await client.get<typeof value>(key)).toEqual(value)
  })

  it('getOrSet 首次加载和 Redis 命中都返回相同字节的 ArrayBuffer', async () => {
    const cache = new Cache({
      adapter: client,
      namespace,
      multiLevelEnabled: true,
    })
    let loads = 0
    const load = () => {
      loads++
      return Uint8Array.of(0, 1, 255).buffer
    }
    for (let i = 0; i < 2; i++) {
      const result = await cache.getOrSet('binary', load)
      expect(result).toBeInstanceOf(ArrayBuffer)
      expect(Array.from(new Uint8Array(result))).toEqual([0, 1, 255])
    }
    expect(loads).toBe(1)
  })

  it('使用相同 Redis 锁键时串行执行回调', async () => {
    const key = `${namespace}:lock:serial`
    const options = {
      timeoutSeconds: 1,
      acquireIntervalMs: 5,
      watchDogSeconds: 0.01,
    }
    let active = 0
    let maxActive = 0

    await Promise.all(
      Array.from({ length: 3 }, () =>
        client.lock(
          key,
          async () => {
            active += 1
            maxActive = Math.max(maxActive, active)
            await sleep(10)
            active -= 1
          },
          options,
        ),
      ),
    )
    expect(maxActive).toBe(1)
  })

  it('不同客户端的默认锁仍由 Redis 互斥', async () => {
    const other = new BunRedisAdapter(getTestRedisUrl())
    const options = {
      timeoutSeconds: 0,
      acquireIntervalMs: 5,
      watchDogSeconds: 1,
    }
    const key = `${namespace}:lock:shared`
    const events: string[] = []
    let waiting!: Promise<number>
    try {
      await client.lock(
        key,
        async () => {
          waiting = other.lock(key, () => events.push('下一位'), options)
          await sleep(20)
          events.push('第一位结束')
        },
        options,
      )
      await waiting
      expect(events).toEqual(['第一位结束', '下一位'])
    } finally {
      await other.close()
    }
  })

  it('同一客户端并发加载只运行一次加载函数，其他请求读取落库值', async () => {
    const cache = new Cache({ adapter: client, namespace })
    let loads = 0
    const read = () => cache.getOrSet('shared', () => ++loads)
    const values = await Promise.all(Array.from({ length: 16 }, read))
    expect(loads).toBe(1)
    expect(values).toEqual(Array(16).fill(1))
    expect(await cache.get<number>('shared')).toBe(1)
  })

  it('get 在 key 不存在时返回 undefined', async () => {
    expect(await client.get(testKey('not-exists'))).toBeUndefined()
  })

  it('del 后就读不到值', async () => {
    const key = testKey('session')
    await client.set(key, 'ok')
    await client.del(key)
    expect(await client.get(key)).toBeUndefined()
  })

  /** 同时验证清理边界，并按原始键名回收测试数据。 */
  async function checkClearScope(
    target: string,
    removed: string[],
    kept: string[],
  ): Promise<void> {
    const keys = [...removed, ...kept]
    try {
      for (const key of keys) {
        await client.set(key, key)
      }
      await client.clear(target)
      for (const key of removed) {
        expect(await client.get(key)).toBeUndefined()
      }
      for (const key of kept) {
        expect(await client.get<string>(key)).toBe(key)
      }
    } finally {
      for (const key of keys) {
        await client.del(key)
      }
    }
  }

  it('clear 只删除当前命名空间的缓存，保留两类锁和其他数据', async () => {
    await checkClearScope(
      namespace,
      [testKey('name'), testKey('age')],
      [
        `${namespace}:lock:name`,
        `${namespace}:load:name`,
        `${namespace}:name`,
        `${namespace}2:cache:name`,
      ],
    )
    expect(await client.get<string>(sentinelKey)).toBe('keep')
  })

  it('clear 超过一批时只删除当前命名空间并保留相邻键', async () => {
    const removed = Array.from({ length: 101 }, (_, index) =>
      testKey(`batch-${index}`),
    )
    await checkClearScope(namespace, removed, [
      `${namespace}:lock:batch-neighbor`,
      `${namespace}:load:batch-neighbor`,
      `${namespace}2:cache:batch-neighbor`,
    ])
  })

  it('通配符和反斜杠按字面量匹配', async () => {
    const special = `${namespace}*?[ab]\\x`
    await checkClearScope(
      special,
      [`${special}:cache:k`],
      [`${namespace}12ax:cache:k`],
    )
  })

  itDisposable('空串和空格分别只清理自己的缓存（仅可销毁测试库）', async () => {
    const empty = `:cache:${testPrefix}`
    const space = ` :cache:${testPrefix}`
    const lock = `:lock:${testPrefix}`
    await checkClearScope('', [empty], [space, lock])
    await checkClearScope(' ', [space], [empty, lock])
  })

  it('命名空间包含用途分隔符时不会与业务键冲突', async () => {
    const base = new Cache({ adapter: client, namespace })
    const nested = new Cache({
      adapter: client,
      namespace: `${namespace}:cache:sub`,
    })
    const literal = new Cache({
      adapter: client,
      namespace: `${namespace}%3Acache%3Asub`,
    })
    try {
      await base.set('sub:cache:key', 'base')
      await nested.set('key', 'nested')
      await literal.set('key', 'literal')
      await base.clear()
      expect(await base.get('sub:cache:key')).toBeUndefined()
      expect(await nested.get<string>('key')).toBe('nested')
      await nested.clear()
      expect(await nested.get('key')).toBeUndefined()
      expect(await literal.get<string>('key')).toBe('literal')
    } finally {
      await nested.del('key')
      await literal.del('key')
    }
  })
})

describeWithRedis('BunRedisAdapter.close', () => {
  it('close 可以正常调用', async () => {
    const client = new BunRedisAdapter(getTestRedisUrl())
    await expect(client.close()).resolves.toBeUndefined()
  })
})
