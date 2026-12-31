import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test'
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
const describeDisposable =
  TEST_REDIS_URL && ALLOW_CLEAR_ALL ? describe : describe.skip

const testRunId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const testPrefix = `cache-test:${testRunId}`
const sentinelPrefix = `cache-test-sentinel:${testRunId}`
const sentinelKey = `${sentinelPrefix}:keep`

describeWithRedis('BunRedisAdapter（基础功能）', () => {
  let client: BunRedisAdapter
  let namespace: string
  let namespaceCount = 0
  const testKey = (name: string) => `${namespace}:${name}`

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
    namespace = `${testPrefix}:${namespaceCount}`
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
        await verifyClient.clear(sentinelPrefix)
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

  it('clear(前缀) 只会清理这个前缀的数据', async () => {
    const keyA = testKey('name')
    const keyB = testKey('age')

    await client.set(keyA, 'tom')
    await client.set(keyB, '18')
    await client.clear(namespace)

    expect(await client.get(keyA)).toBeUndefined()
    expect(await client.get(keyB)).toBeUndefined()
    expect(await client.get<string>(sentinelKey)).toBe('keep')
  })
})

describeDisposable('BunRedisAdapter.clear 全量清理（仅可销毁测试库）', () => {
  let client: BunRedisAdapter

  beforeEach(() => {
    client = new BunRedisAdapter(getTestRedisUrl())
  })

  afterEach(async () => {
    try {
      await client.clear('')
    } finally {
      await client.close()
    }
  })

  it("clear('') 可以清空全部数据", async () => {
    const keyA = `${testPrefix}:full:name`
    const keyB = `${testPrefix}:full:user:age`
    await client.set(keyA, 'tom')
    await client.set(keyB, '18')

    await client.clear('')

    expect(await client.get(keyA)).toBeUndefined()
    expect(await client.get(keyB)).toBeUndefined()
  })
})

describeWithRedis('BunRedisAdapter.close', () => {
  it('close 可以正常调用', async () => {
    const client = new BunRedisAdapter(getTestRedisUrl())
    await expect(client.close()).resolves.toBeUndefined()
  })
})
