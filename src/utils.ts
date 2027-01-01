import type { TtlValue } from './types'

/** 转义命名空间中的分隔符，避免与用途段或已转义的字面量冲突。 */
export const encodeNamespace = (namespace: string): string =>
  namespace.replaceAll('%', '%25').replaceAll(':', '%3A')

/** 暂停指定时间（毫秒）。 */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** 生成闭区间内的随机整数。 */
export const genRandomInteger = (min: number, max: number): number =>
  Math.floor(Math.random() * (max - min + 1)) + min

const unitSeconds = { y: 31536000, d: 86400, h: 3600, m: 60, s: 1 }

/** Cache 和直接调用的 Adapter 都只接受非负整数秒。 */
export const validateTtlSeconds = (seconds: number): number => {
  if (
    !Number.isInteger(seconds) ||
    seconds < 0 ||
    seconds * 1000 > Number.MAX_SAFE_INTEGER
  ) {
    throw new RangeError(`invalid ttl value: ${seconds}`)
  }
  return seconds
}

/** 将带单位的整数简写换算成秒，省略时不过期。 */
export const parseTtlSecond = (ttl: TtlValue = 0): number => {
  if (typeof ttl === 'number') return validateTtlSeconds(ttl)

  const match = /^(\d+)([ydhms])$/.exec(ttl)
  if (!match) throw new Error(`invalid ttl format: ${ttl}`)
  const unit = match[2] as keyof typeof unitSeconds
  return validateTtlSeconds(Number(match[1]) * unitSeconds[unit])
}

/** 避免把不支持的二进制输入当作普通 JSON 写入。 */
export const assertCacheInput = (value: unknown): void => {
  if (
    ArrayBuffer.isView(value) ||
    value instanceof Blob ||
    value instanceof SharedArrayBuffer
  ) {
    throw new TypeError('二进制缓存值只支持 ArrayBuffer')
  }
}
