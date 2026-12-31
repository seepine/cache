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

  it('set 传入过期时间时，1秒后会过期', async () => {
    const key = testKey('age')
    await client.set(key, '18', 1)
    expect(await client.get<string>(key)).toBe('18')

    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(await client.get(key)).toBeUndefined()
  })

  it('setnx：同一个 key 第二次设置会失败', async () => {
    const key = testKey('only-once')
    await client.setnx(key, 'first')
    await expect(client.setnx(key, 'second')).rejects.toThrow(
      'setnx cache failed',
    )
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
