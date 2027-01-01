import { describe, expect, it } from 'vitest'
import type { TtlValue } from './types'
import { genRandomInteger, parseTtlSecond, sleep } from './utils'

describe('genRandomInteger', () => {
  it.each([
    [1, 10],
    [0, 100],
    [-10, -1],
    [-5, 5],
  ])('生成 [%i, %i] 范围内的整数', (min, max) => {
    const result = genRandomInteger(min, max)
    expect(Number.isInteger(result)).toBe(true)
    expect(result).toBeGreaterThanOrEqual(min)
    expect(result).toBeLessThanOrEqual(max)
  })

  it('上下限相同时返回该值', () => {
    expect(genRandomInteger(5, 5)).toBe(5)
  })
})

describe('parseTtlSecond', () => {
  it.each<[TtlValue | undefined, number]>([
    [undefined, 0],
    [0, 0],
    ['0s', 0],
    [5000, 5000],
    ['10s', 10],
    ['5m', 5 * 60],
    ['2h', 2 * 60 * 60],
    ['3d', 3 * 24 * 60 * 60],
    ['1y', 365 * 24 * 60 * 60],
  ])('将 %s 解析为 %i 秒', (ttl, seconds) => {
    expect(parseTtlSecond(ttl)).toBe(seconds)
  })

  it.each([-1, 0.5, 1.5, NaN, Infinity])('拒绝无效秒数 %s', (ttl) => {
    expect(() => parseTtlSecond(ttl)).toThrow('invalid ttl value')
  })

  it('拒绝换算到毫秒后溢出的 TTL', () => {
    expect(() => parseTtlSecond(Number.MAX_VALUE)).toThrow('invalid ttl value')
    expect(() => parseTtlSecond('999999999999999y')).toThrow(
      'invalid ttl value',
    )
  })

  it.each(['10x', 'abs', '10', '10w', '0.5s', '1.5m', '1.0h'])(
    '拒绝无效格式或单位 %s',
    (ttl) => {
      expect(() => parseTtlSecond(ttl as TtlValue)).toThrow(
        'invalid ttl format',
      )
    },
  )
})

describe('sleep', () => {
  it('等待指定的毫秒数', async () => {
    const start = performance.now()
    await sleep(100)
    // 定时器可能提前约 1ms 触发，放宽断言避免 CI 环境抖动
    expect(performance.now() - start).toBeGreaterThanOrEqual(95)
  })
})
