import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sleep } from '../utils'
import { MemoryAdapter } from './memory'

describe('MemoryAdapter', () => {
  const lockOptions = {
    timeoutSeconds: 1,
    acquireIntervalMs: 5,
    watchDogSeconds: 20,
  }
  let adapter: MemoryAdapter

  beforeEach(() => {
    adapter = new MemoryAdapter({ maxEntries: 4 })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await adapter.close()
  })

  it('支持设置、读取和删除', async () => {
    await adapter.set('key', 'value')
    expect(await adapter.get('key')).toBe('value')
    await adapter.del('key')
    expect(await adapter.get('key')).toBeUndefined()
  })

  it('直接写入时拒绝视图和其他二进制容器', async () => {
    for (const value of [
      new DataView(new ArrayBuffer(2)),
      new Blob(),
      new SharedArrayBuffer(1),
    ]) {
      // @ts-expect-error 适配器也只接受 ArrayBuffer 作为二进制值
      await expect(adapter.set('binary', value)).rejects.toThrow('ArrayBuffer')
    }
    expect(await adapter.get('binary')).toBeUndefined()
  })

  it('expire(key, 0) 立即删除缓存', async () => {
    await adapter.set('key', 'value', 60)
    await adapter.expire('key', 0)
    expect(await adapter.get('key')).toBeUndefined()
  })

  it.each([-1, 0.5, NaN, Infinity])(
    'set 和 expire 拒绝无效秒数 %s',
    async (ttl) => {
      await adapter.set('key', 'value')
      await expect(adapter.set('key', 'new', ttl)).rejects.toThrow()
      await expect(adapter.expire('key', ttl)).rejects.toThrow()
      expect(await adapter.get('key')).toBe('value')
    },
  )

  it('按最近最少使用顺序淘汰条目', async () => {
    adapter = new MemoryAdapter({ maxEntries: 2 })
    await adapter.set('a', 1)
    await adapter.set('b', 2)
    expect(await adapter.get('a')).toBe(1)
    await adapter.set('c', 3)

    expect(await adapter.get('b')).toBeUndefined()
    expect(await adapter.get('a')).toBe(1)
    expect(await adapter.get('c')).toBe(3)
  })

  it('同一个锁键会串行执行', async () => {
    let running = 0
    let maxRunning = 0
    const run = () => {
      return adapter.lock(
        'lock-key',
        async () => {
          running += 1
          maxRunning = Math.max(maxRunning, running)
          await sleep(5)
          running -= 1
        },
        lockOptions,
      )
    }

    await Promise.all([run(), run(), run()])
    expect(maxRunning).toBe(1)
  })

  it('达到等待队列上限时快速拒绝，释放后恢复', async () => {
    adapter = new MemoryAdapter({ maxPending: 0 })
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const holding = adapter.lock('limited', () => hold, lockOptions)
    const next = () => {
      return adapter.lock('limited', () => 'ok', lockOptions)
    }

    await expect(next()).rejects.toThrow('Too many pending tasks')
    release()
    await holding
    await expect(next()).resolves.toBe('ok')
  })

  it('clear 只删除指定命名空间的缓存，不删锁或其他命名空间', async () => {
    await adapter.set('app:cache:a', 1)
    await adapter.set('app:lock:a', 2)
    await adapter.set('other:cache:a', 3)

    expect(await adapter.get('app:cache:a')).toBe(1)
    expect(await adapter.get('app:lock:a')).toBe(2)
    expect(await adapter.get('other:cache:a')).toBe(3)

    await adapter.clear('app')

    expect(await adapter.get('app:cache:a')).toBeUndefined()
    expect(await adapter.get('app:lock:a')).toBe(2)
    expect(await adapter.get('other:cache:a')).toBe(3)
  })

  it('clear 释放 A 的过期条目，插入 C 不淘汰常驻的 B', async () => {
    adapter = new MemoryAdapter({ maxEntries: 2 })
    await adapter.set('B:cache:k', 'B')
    await adapter.set('A:cache:k', 'A', 1)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1001)
    await adapter.clear('A')
    await adapter.set('C:cache:k', 'C')
    expect(await adapter.get('B:cache:k')).toBe('B')
    expect(await adapter.get('C:cache:k')).toBe('C')
  })

  it('覆写值跨过旧 TTL 和 LRU 淘汰后仍按转义命名空间清理', async () => {
    adapter = new MemoryAdapter({ maxEntries: 2 })
    const key = 'app%3A%25:cache:k'
    const otherKey = 'app%253A%25:cache:k'
    await adapter.set(key, '旧值', 1)
    await adapter.set('app%3A%25:cache:old', 1)
    await adapter.set(key, '新值')
    await adapter.set(otherKey, 2)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1001)
    expect(await adapter.get('app%3A%25:cache:old')).toBeUndefined()
    expect(await adapter.get(key)).toBe('新值')
    await adapter.clear('app:%')
    expect(await adapter.get(key)).toBeUndefined()
    expect(await adapter.get(otherKey)).toBe(2)
  })

  it('续期只修改仍然有效的缓存，不能恢复过期值', async () => {
    await adapter.set('expired', 1, 1)
    await adapter.set('active', 2, 1)
    await adapter.expire('active', 60)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1001)
    await adapter.expire('expired', 60)
    expect(await adapter.get('expired')).toBeUndefined()
    expect(await adapter.get('active')).toBe(2)
  })

  it.each([0, -1, 1.5, Infinity, NaN])('拒绝无效容量 %s', (maxEntries) => {
    expect(() => new MemoryAdapter({ maxEntries })).toThrow('maxEntries')
  })
})
