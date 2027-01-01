import { randomUUID } from 'node:crypto'
import type { CacheLockOptions } from './types'
import { sleep } from './utils'

export type DistributedLockOperations = {
  acquire: (owner: string, ttlSeconds: number) => Promise<boolean>
  renew: (owner: string, ttlSeconds: number) => Promise<boolean>
  release: (owner: string) => Promise<boolean>
}

type Timer = ReturnType<typeof setTimeout>
type WaitQueue = Set<() => void>
// Node 超过此范围会把延时缩短为 1ms，而非按期触发。
const MAX_DELAY = 2 ** 31 - 1

/** 等待时间为 0 表示无限等待。 */
const timeoutMs = (key: string, timeoutSeconds: number): number => {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
    throw new Error(
      `lock cache failed, key: ${key}, timeoutSeconds: must be greater than or equal to 0`,
    )
  }
  const delay = timeoutSeconds * 1000
  if (delay > MAX_DELAY) {
    throw new RangeError('timeoutSeconds 超出定时器范围')
  }
  return delay
}

const queueTimeout = (key: string): Error => {
  return new Error(`async-lock timed out in queue ${key}`)
}

export class LocalLock {
  private readonly queues = new Map<string, WaitQueue>()

  constructor(private readonly maxPending = 1000) {
    if (!Number.isSafeInteger(maxPending) || maxPending < 0) {
      throw new RangeError('maxPending 必须为非负安全整数')
    }
  }

  /** 队列只负责唤醒，不能在上一位持锁者的事务上下文中执行下一个回调。 */
  private async _wait(
    key: string,
    queue: WaitQueue,
    delay: number,
  ): Promise<void> {
    if (queue.size >= this.maxPending) {
      throw new Error(`Too many pending tasks in queue ${key}`)
    }
    let timer: Timer | undefined
    await new Promise<void>((resolve, reject) => {
      queue.add(resolve)
      if (delay) {
        timer = setTimeout(() => {
          queue.delete(resolve)
          reject(queueTimeout(key))
        }, delay)
      }
    })
    clearTimeout(timer)
  }

  /** 同键按入队顺序交接锁，回调无论成功或失败都要释放。 */
  async run<T>(
    key: string,
    fn: () => Promise<T> | T,
    timeoutSeconds: number,
  ): Promise<T> {
    const delay = Math.ceil(timeoutMs(key, timeoutSeconds))
    if (typeof fn !== 'function') {
      throw new Error('You must pass a function to execute')
    }
    let deadline = 0
    let queue = this.queues.get(key)
    if (queue) {
      deadline = delay ? Date.now() + delay : 0
      await this._wait(key, queue, delay)
    } else {
      queue = new Set()
      this.queues.set(key, queue)
    }

    try {
      // 事件循环阻塞时，唤醒可能早于超时定时器。
      if (deadline && Date.now() >= deadline) {
        throw queueTimeout(key)
      }
      return await fn()
    } finally {
      const [next] = queue
      if (next) {
        queue.delete(next)
        next()
      } else {
        this.queues.delete(key)
      }
    }
  }
}

/** 等待单次获取，超时返回 undefined，后端错误原样传递。 */
const waitForAcquire = async (
  task: Promise<boolean>,
  deadline: number,
): Promise<boolean | undefined> => {
  if (deadline === Infinity) {
    return task
  }
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    return
  }

  let timer: Timer | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), remaining)
  })
  try {
    return await Promise.race([task, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** 获取分布式锁，持锁期间串行续约，回调结束后释放。 */
export const runDistributedLock = async <T>(
  key: string,
  fn: () => Promise<T> | T,
  options: CacheLockOptions,
  operations: DistributedLockOperations,
): Promise<T> => {
  const { timeoutSeconds, acquireIntervalMs, watchDogSeconds } = options
  const delay = timeoutMs(key, timeoutSeconds)
  if (!Number.isFinite(acquireIntervalMs) || acquireIntervalMs <= 0) {
    throw new RangeError('lockAcquireIntervalMs 必须为正有限数')
  }
  if (!Number.isFinite(watchDogSeconds) || watchDogSeconds <= 0) {
    throw new RangeError('lockWatchDogSeconds 必须为正有限数')
  }

  const interval = watchDogSeconds * 1000
  if (acquireIntervalMs > MAX_DELAY || interval > MAX_DELAY) {
    throw new RangeError('锁重试或续约间隔超出定时器范围')
  }

  const owner = randomUUID()
  const lockTtl = watchDogSeconds * 2 + 5
  const deadline = delay ? Date.now() + delay : Infinity
  const timeoutError = (): Error => {
    return new Error(
      `lock acquire failed, key: ${key}, timeoutSeconds: ${timeoutSeconds} while acquiring distributed lock`,
    )
  }

  while (true) {
    if (Date.now() >= deadline) {
      throw timeoutError()
    }
    const task = operations.acquire(owner, lockTtl)
    const acquired = await waitForAcquire(task, deadline)
    const remaining = deadline - Date.now()
    if (acquired === undefined || remaining <= 0) {
      // 后端请求无法取消，迟到获锁只在后台释放，不延迟超时响应。
      void task.then((ok) => ok && operations.release(owner)).catch(() => {})
      throw timeoutError()
    }
    if (acquired) {
      break
    }
    await sleep(Math.min(acquireIntervalMs, remaining))
  }

  const errors: unknown[] = []
  const checkOwnership = (owned: boolean): void => {
    if (!owned) {
      throw new Error(`lock ownership lost, key: ${key}`)
    }
  }
  let timer: Timer | undefined
  let renewal: Promise<void> | undefined
  const scheduleRenewal = (): void => {
    timer = setTimeout(() => {
      renewal = renew()
    }, interval)
  }
  const renew = async (): Promise<void> => {
    try {
      checkOwnership(await operations.renew(owner, lockTtl))
      if (timer !== undefined) {
        scheduleRenewal()
      }
    } catch (error) {
      errors.push(error)
    }
  }

  scheduleRenewal()
  let result!: T
  try {
    result = await fn()
  } catch (error) {
    // 业务错误始终排在续约错误之前。
    errors.unshift(error)
  }

  clearTimeout(timer)
  timer = undefined
  await renewal
  try {
    checkOwnership(await operations.release(owner))
  } catch (error) {
    errors.push(error)
  }

  if (errors.length === 1) {
    throw errors[0]
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, errors.map(errorMessage).join('; '))
  }
  return result
}

/** 格式化失败也不能丢掉原始错误。 */
const errorMessage = (error: unknown): string => {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return '无法转换为文本的错误'
  }
}
