import { describe, expect, it, vi } from 'vitest'
import { LocalLock, runDistributedLock } from './lock'
import type { DistributedLockOperations } from './lock'
import type { CacheLockOptions } from './types'
import { sleep } from './utils'

const options = (
  overrides: Partial<CacheLockOptions> = {},
): CacheLockOptions => ({
  timeoutSeconds: 1,
  acquireIntervalMs: 5,
  watchDogSeconds: 20,
  ...overrides,
})

const immediateLock: DistributedLockOperations = {
  acquire: async () => true,
  renew: async () => true,
  release: async () => true,
}

it('本地锁和分布式锁都异步拒绝 NaN 超时', async () => {
  const fn = () => 'ok'
  const invalid = options({ timeoutSeconds: NaN })
  const message = 'timeoutSeconds: must be greater than or equal to 0'
  await expect(new LocalLock().run('key', fn, NaN)).rejects.toThrow(message)
  await expect(
    runDistributedLock('key', fn, invalid, immediateLock),
  ).rejects.toThrow(message)
})

describe('LocalLock', () => {
  it('等待超时立即腾出名额，但新任务仍须等持锁任务结束', async () => {
    const lock = new LocalLock(1)
    const events: string[] = []
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = async () => {
      events.push('开始')
      await hold
      events.push('结束')
    }
    const holding = lock.run('key', first, 0)
    expect(events).toEqual(['开始'])
    await expect(
      lock.run('key', () => events.push('超时'), 0.01),
    ).rejects.toThrow('async-lock timed out in queue key')

    const next = lock.run('key', () => events.push('接替'), 0)
    release()
    await Promise.all([holding, next])
    expect(events).toEqual(['开始', '结束', '接替'])
  })

  it('不向可选形参传入完成回调，原样拒绝抛出的 undefined', async () => {
    const fail = (reason?: Error) => {
      throw reason
    }
    await expect(new LocalLock().run('key', fail, 0)).rejects.toBeUndefined()
  })
})

describe('runDistributedLock', () => {
  it('超出运行时定时器范围时拒绝操作，不降为 1 毫秒', async () => {
    const seconds = 2 ** 31 / 1000
    const fn = () => 'ok'
    await expect(new LocalLock().run('key', fn, seconds)).rejects.toThrow(
      '定时器范围',
    )
    await expect(
      runDistributedLock(
        'key',
        fn,
        options({ watchDogSeconds: seconds }),
        immediateLock,
      ),
    ).rejects.toThrow('定时器范围')
  })

  it('直接向上传递锁后端错误，不当成锁竞争重试', async () => {
    const callback = vi.fn()
    const operations = {
      ...immediateLock,
      acquire: async () => {
        throw new Error('redis unavailable')
      },
    }

    await expect(
      runDistributedLock('key', callback, options(), operations),
    ).rejects.toThrow('redis unavailable')
    expect(callback).not.toHaveBeenCalled()
  })

  it('获取操作超时后释放迟到的锁，不执行回调', async () => {
    const callback = vi.fn()
    const config = options({ timeoutSeconds: 0.01 })
    const operations = {
      ...immediateLock,
      acquire: async () => {
        await sleep(30)
        return true
      },
      release: vi.fn(immediateLock.release),
    }

    await expect(
      runDistributedLock('key', callback, config, operations),
    ).rejects.toThrow('lock acquire failed')
    await sleep(30)
    expect(operations.release).toHaveBeenCalled()
    expect(callback).not.toHaveBeenCalled()
  })

  it('等待间隔不会越过截止时间后执行回调', async () => {
    const callback = vi.fn()
    const config = options({ timeoutSeconds: 0.01, acquireIntervalMs: 100 })
    const operations = {
      ...immediateLock,
      acquire: async () => false,
    }

    await expect(
      runDistributedLock('key', callback, config, operations),
    ).rejects.toThrow('lock acquire failed')
    expect(callback).not.toHaveBeenCalled()
  })

  it('续约串行执行，续约失败会在回调结束后报告', async () => {
    let activeRenewals = 0
    let maxActiveRenewals = 0
    const operations = {
      ...immediateLock,
      renew: async () => {
        activeRenewals += 1
        maxActiveRenewals = Math.max(maxActiveRenewals, activeRenewals)
        await sleep(15)
        activeRenewals -= 1
        throw new Error('renew failed')
      },
    }

    await expect(
      runDistributedLock(
        'key',
        () => sleep(40),
        options({ watchDogSeconds: 0.01 }),
        operations,
      ),
    ).rejects.toThrow('renew failed')
    expect(maxActiveRenewals).toBe(1)
  })

  it('续约同步抛错仍会释放，按业务、续约、释放顺序保留错误', async () => {
    const renewError = new Error('renew failed')
    const fn = async () => {
      await sleep(30)
      throw undefined
    }
    const config = options({ watchDogSeconds: 0.01 })
    const result = runDistributedLock('key', fn, config, {
      ...immediateLock,
      renew: () => {
        throw renewError
      },
      release: async () => false,
    })
    await expect(result).rejects.toMatchObject({
      errors: [
        undefined,
        renewError,
        expect.objectContaining({ message: 'lock ownership lost, key: key' }),
      ],
    })
  })

  it('每次分布式锁请求使用独立 owner，并复用在续约和释放中', async () => {
    const acquiredOwners: string[] = []
    const renewedOwners: string[] = []
    const releasedOwners: string[] = []
    const operations: DistributedLockOperations = {
      acquire: async (owner) => {
        acquiredOwners.push(owner)
        return true
      },
      renew: async (owner) => {
        renewedOwners.push(owner)
        return acquiredOwners.includes(owner)
      },
      release: async (owner) => {
        releasedOwners.push(owner)
        return acquiredOwners.includes(owner)
      },
    }

    const active = options({ watchDogSeconds: 0.005 })
    await Promise.all([
      runDistributedLock('first', () => sleep(20), active, operations),
      runDistributedLock('second', () => sleep(20), active, operations),
    ])
    expect(new Set(acquiredOwners).size).toBe(2)
    expect(new Set(renewedOwners)).toEqual(new Set(acquiredOwners))
    expect(releasedOwners).toEqual(acquiredOwners)
  })

  it('聚合异常时保留不能转换为字符串的原始异常', async () => {
    const cause = Object.create(null)
    const lock = runDistributedLock(
      'key',
      () => {
        throw cause
      },
      options(),
      {
        ...immediateLock,
        release: async () => false,
      },
    )
    await expect(lock).rejects.toMatchObject({
      errors: [
        cause,
        expect.objectContaining({ message: 'lock ownership lost, key: key' }),
      ],
    })
  })

  it('业务错误和释放错误都能从 AggregateError 读取', async () => {
    const operations = {
      ...immediateLock,
      release: async () => {
        throw new Error('release failed')
      },
    }

    await expect(
      runDistributedLock(
        'key',
        () => {
          throw new Error('business failed')
        },
        options(),
        operations,
      ),
    ).rejects.toMatchObject({
      errors: [
        expect.objectContaining({ message: 'business failed' }),
        expect.objectContaining({ message: 'release failed' }),
      ],
    })
  })
})
