import { AsyncLocalStorage } from 'node:async_hooks'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from 'vitest'
import { MemoryAdapter } from './adapt/memory'
import { Cache } from '.'
import { sleep } from './utils'

describe('Cache（基础功能）', () => {
  let cache: Cache

  beforeEach(() => {
    cache = new Cache()
  })

  afterEach(async () => {
    await cache.clear()
    await cache.close()
  })

  it('set 后可以 get 到值', async () => {
    await cache.set('name', 'tom')
    expect(await cache.get('name')).toBe('tom')
  })

  it('del 后就读不到值', async () => {
    await cache.set('name', 'tom')
    await cache.del('name')
    expect(await cache.get('name')).toBeUndefined()
  })

  it('clear 后，所有 key 都会被清掉', async () => {
    await cache.set('name', 'tom')
    await cache.set('age', 18)

    await cache.clear()

    expect(await cache.get('name')).toBeUndefined()
    expect(await cache.get('age')).toBeUndefined()
  })

  it('未传 Adapter 时默认使用 MemoryAdapter', async () => {
    await cache.set('default', 'memory')
    expect(cache['adapter']).toBeInstanceOf(MemoryAdapter)
    expect(await cache.get('default')).toBe('memory')
  })

  it('未传 Adapter 时可以启用多级缓存', async () => {
    cache = new Cache({ multiLevelEnabled: true })
    await cache.set('multi', 'memory')
    expect(cache['adapter']).toBeInstanceOf(MemoryAdapter)
    expect(await cache.get('multi')).toBe('memory')
  })

  it('纯内存与多级缓存都保留空值和类似内部记录的对象', async () => {
    const record = { __cacheValueVersion: 1, expireAt: null, ttl: 0, data: 1 }
    for (const multiLevelEnabled of [false, true]) {
      const local = new Cache({ multiLevelEnabled })
      for (const value of [null, 0, false, '', record]) {
        await local.set('key', value)
        expect(await local.getOrSet('key', () => '不应重新加载')).toBe(value)
      }
      await local.set('key', undefined)
      expect(await local.get('key')).toBeUndefined()
      await local.close()
    }
  })

  it('二进制只接受 ArrayBuffer，拒绝写入时保留原值', async () => {
    const bytes = Uint8Array.of(1, 2).buffer
    await cache.set('bytes', bytes)
    // @ts-expect-error Buffer 不是允许的二进制输入
    const writing = cache.set('bytes', Buffer.from([3]))
    await expect(writing).rejects.toThrow('ArrayBuffer')
    expect(await cache.get('bytes')).toBe(bytes)
  })

  it('getOrSet 拒绝不支持的二进制加载结果，之后可以正常加载', async () => {
    cache = new Cache({ multiLevelEnabled: true })
    // @ts-expect-error 异步加载函数也不能返回视图
    const loading = cache.getOrSet('bytes', async () => Uint8Array.of(1))
    await expect(loading).rejects.toThrow('ArrayBuffer')
    const load = vi.fn(async () => Uint8Array.of(1, 2).buffer)
    const first = await cache.getOrSet('bytes', load)
    expectTypeOf(first).toEqualTypeOf<ArrayBuffer>()
    expect(first).toBeInstanceOf(ArrayBuffer)
    expect(await cache.getOrSet('bytes', load)).toBe(first)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('set 和 getOrSet 拒绝小数秒，不会覆盖缓存或执行加载', async () => {
    await cache.set('token', 'ok', 0)
    await expect(cache.set('token', 'new', 0.5)).rejects.toThrow(
      'invalid ttl value',
    )
    expect(await cache.get('token')).toBe('ok')

    const load = vi.fn(() => 'new')
    await expect(cache.getOrSet('missing', load, 1.5)).rejects.toThrow(
      'invalid ttl value',
    )
    expect(load).not.toHaveBeenCalled()
  })

  it('数字秒数和带单位的 TTL 按相同时间过期', async () => {
    await cache.set('token', 'ok', 1)
    await cache.set('code', '1234', '1s')
    expect(await cache.get('token')).toBe('ok')
    expect(await cache.get('code')).toBe('1234')

    await sleep(1200)
    expect(await cache.get('token')).toBeUndefined()
    expect(await cache.get('code')).toBeUndefined()
  })

  it('getOrSet：第一次执行函数，第二次直接读缓存', async () => {
    let count = 0
    const getFn = async () => {
      count += 1
      return 'hello'
    }

    expect(await cache.getOrSet('greet', getFn)).toBe('hello')
    expect(await cache.getOrSet('greet', getFn)).toBe('hello')
    expect(count).toBe(1)
  })

  it('getOrSet：当函数返回 undefined 时不缓存', async () => {
    let count = 0
    const getFn = async () => {
      count += 1
      return undefined
    }

    expect(await cache.getOrSet('empty', getFn)).toBeUndefined()
    expect(await cache.getOrSet('empty', getFn)).toBeUndefined()
    expect(count).toBe(2)
  })

  it('getOrSet：加锁后如果别人已写入，直接返回已存在值', async () => {
    const getFn = vi.fn()
    const get = vi.spyOn(cache, 'get')
    // 第一次读取已经未命中，等锁前由另一个写入填充缓存。
    const loading = cache.getOrSet('race-key', getFn)
    await cache.set('race-key', 'from-cache')

    expect(await loading).toBe('from-cache')
    expect(get).toHaveBeenCalledTimes(2)
    expect(getFn).not.toHaveBeenCalled()
  })
})

describe('Cache.lock（无 adapter）', () => {
  let cache: Cache

  beforeEach(() => {
    cache = new Cache()
  })

  afterEach(async () => {
    await cache.clear()
    await cache.close()
  })

  it('业务锁内同键加载和命中不阻塞，清空缓存后排队任务仍互斥', async () => {
    cache = new Cache({ lockTimeoutSeconds: 0.5 })
    const events: string[] = []
    const first = cache.lock('user:1', async () => {
      events.push('开始')
      const load = () =>
        cache.getOrSet('user:1', async () => {
          events.push('加载')
          await cache.clear()
          return 'ok'
        })
      expect(await Promise.all([load(), load()])).toEqual(['ok', 'ok'])
      expect(await cache.getOrSet('user:1', () => '未命中')).toBe('ok')
      events.push('结束')
    })
    const second = cache.lock('user:1', () => events.push('下一位'))

    await Promise.all([first, second])
    expect(events).toEqual(['开始', '加载', '结束', '下一位'])
  })

  it('同一个 key 会串行执行', async () => {
    let running = 0
    let maxRunning = 0

    const runTask = () =>
      cache.lock('order', async () => {
        running += 1
        maxRunning = Math.max(maxRunning, running)
        await sleep(20)
        running -= 1
        return 'ok'
      })

    const result = await Promise.all([runTask(), runTask(), runTask()])

    expect(result).toEqual(['ok', 'ok', 'ok'])
    expect(maxRunning).toBe(1)
  })

  it('同一把锁的排队回调保留各自的异步上下文，包括无上下文的调用', async () => {
    const context = new AsyncLocalStorage<string>()
    const run = () =>
      cache.lock('order', async () => {
        await Promise.resolve()
        return context.getStore()
      })

    const result = await Promise.all([
      context.run('first', run),
      run(),
      context.run('last', run),
    ])
    expect(result).toEqual(['first', undefined, 'last'])
  })

  it('getOrSet：前一个请求失败后，排队请求在自己的上下文中加载数据', async () => {
    const context = new AsyncLocalStorage<string>()
    const first = context.run('first', () =>
      cache.getOrSet('key', () => {
        throw new Error('加载失败')
      }),
    )
    const second = context.run('second', () =>
      cache.getOrSet('key', () => context.getStore()),
    )

    await expect(first).rejects.toThrow('加载失败')
    expect(await second).toBe('second')
    expect(await cache.get('key')).toBe('second')
  })

  it('超时时间小于 0 时会报错', async () => {
    const badCache = new Cache({ lockTimeoutSeconds: -1 })

    await expect(badCache.lock('bad', async () => 'x')).rejects.toThrow(
      'timeoutSeconds: must be greater than or equal to 0',
    )
  })
})
