import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import fs, {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from 'fs/promises'
import { basename, join } from 'path'
import { Cache } from '../index'
import { FileAdapter } from './file'
import { sleep } from '../utils'

describe('FileAdapter（基础功能）', () => {
  let dir: string
  let client: FileAdapter

  beforeEach(async () => {
    await mkdir('.tmp', { recursive: true })
    dir = await mkdtemp(join('.tmp', 'file-adapter-'))
    client = new FileAdapter(dir)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await client.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('set 后，get 可以拿到同样的字符串', async () => {
    await client.set('name', 'tom')
    expect(await client.get<string>('name')).toBe('tom')
  })

  it('set 可以保存对象，get 原样返回', async () => {
    const obj = { a: 1, b: ['x', 'y'] }
    await client.set('obj', obj)
    expect(await client.get<typeof obj>('obj')).toEqual(obj)
  })

  it('set 可以按原始字节保存 ArrayBuffer', async () => {
    const bytes = Uint8Array.from([0, 1, 127, 128, 255])

    await client.set('array-buffer', bytes.buffer)

    const result = await client.get<ArrayBuffer>('array-buffer')
    expect(result).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(result!))).toEqual(Array.from(bytes))

    const paths = cacheFilePaths(dir, 'array-buffer')
    expect(Array.from(await readFile(paths.data))).toEqual(Array.from(bytes))
    expect(JSON.parse(await readFile(paths.meta, 'utf-8'))).toMatchObject({
      type: 'binary',
    })
  })

  it('拒绝直接写入 Blob，不生成缓存文件', async () => {
    // @ts-expect-error Blob 需要由调用方先转为 ArrayBuffer
    const writing = client.set('blob', new Blob(['data']))
    await expect(writing).rejects.toThrow('ArrayBuffer')
    expect(await readdir(dir)).toHaveLength(0)
  })

  it.each([false, true])(
    'getOrSet 首次加载和文件命中均为 ArrayBuffer，多级缓存：%s',
    async (multiLevelEnabled) => {
      const cache = new Cache({ adapter: client, multiLevelEnabled })
      // @ts-expect-error 首次加载也不能返回 Buffer
      const invalid = cache.getOrSet('binary', () => Buffer.from([1, 2]))
      await expect(invalid).rejects.toThrow('ArrayBuffer')
      const load = vi.fn(() => Uint8Array.of(1, 2, 255).buffer)
      for (let i = 0; i < 2; i++) {
        const result = await cache.getOrSet('binary', load)
        expect(result).toBeInstanceOf(ArrayBuffer)
        expect(Array.from(new Uint8Array(result))).toEqual([1, 2, 255])
      }
      expect(load).toHaveBeenCalledTimes(1)
    },
  )

  it('set 传入过期时间时，到期后会返回 undefined 并删除文件', async () => {
    await client.set('age', '18', 1)
    expect(await client.get<string>('age')).toBe('18')

    await sleep(1200)
    expect(await client.get('age')).toBeUndefined()

    const files = await readdir(dir)
    expect(files).toHaveLength(0)
  })

  it('set 使用固定长度 SHA-256 摘要作为文件名', async () => {
    const key = 'user:secret'
    await client.set(key, 1)
    const files = await readdir(dir)
    const paths = cacheFilePaths(dir, key)

    expect(files.sort()).toEqual([paths.dataName, paths.metaName].sort())
    expect(files.every((file) => /^[a-f0-9]{64}_(meta|data)$/.test(file))).toBe(
      true,
    )
  })

  it('set 可以持久化包含长中文 JSON 内容的 key', async () => {
    const key = `tool_${JSON.stringify({ input: '中文内容'.repeat(1000) })}`
    const value = { cached: true }

    await client.set(key, value)

    expect(await client.get(key)).toEqual(value)
    const files = await readdir(dir)
    expect(files).toHaveLength(2)
    expect(files.every((file) => Buffer.byteLength(file) === 69)).toBe(true)
  })

  it('set 写入期间，并发 get 会等待完整数据', async () => {
    const release = delayNextWrite()
    const setting = client.set('delayed-binary', Uint8Array.of(1, 2).buffer)
    const reading = client.get<ArrayBuffer>('delayed-binary')
    await sleep(10)
    release()

    await setting
    const result = await reading
    expect(Array.from(new Uint8Array(result!))).toEqual([1, 2])
    expect(await readdir(dir)).toHaveLength(2)
  })

  it.each(['data', 'meta'] as const)(
    '%s 路径被目录占用时，set 失败不会留下另一半文件',
    async (part) => {
      const blocked = cacheFilePaths(dir, 'broken')[part]
      await mkdir(blocked)

      await expect(client.set('broken', 'value')).rejects.toThrow()
      expect(await readdir(dir)).toEqual([basename(blocked)])
    },
  )

  it('get 在 key 不存在时返回 undefined', async () => {
    expect(await client.get('not-exists')).toBeUndefined()
  })

  it('get 在 meta 文件结构被破坏时返回 undefined 并清理文件', async () => {
    await client.set('bad-meta', 'ok')
    await writeFile(cacheFilePaths(dir, 'bad-meta').meta, '{}')

    expect(await client.get('bad-meta')).toBeUndefined()
    expect(await readdir(dir)).toHaveLength(0)
  })

  it.each(['{not json', '{}'])(
    'get 在 JSON 损坏或缺少 data 字段时清理文件：%s',
    async (content) => {
      await client.set('bad-data', 'ok')
      await writeFile(cacheFilePaths(dir, 'bad-data').data, content)

      expect(await client.get('bad-data')).toBeUndefined()
      expect(await readdir(dir)).toHaveLength(0)
    },
  )

  it('get 在 data 文件缺失时返回 undefined 并清理 meta 文件', async () => {
    await client.set('missing-data', 'ok')
    await unlink(cacheFilePaths(dir, 'missing-data').data)

    expect(await client.get('missing-data')).toBeUndefined()
    expect(await readdir(dir)).toHaveLength(0)
  })

  it('del 后就读不到值', async () => {
    await client.set('session', 'ok')
    await client.del('session')
    expect(await client.get('session')).toBeUndefined()
  })

  it('del 一个不存在的 key 不会报错', async () => {
    await expect(client.del('never-exists')).resolves.toBeUndefined()
  })

  it('expire 可以延长已有 key 的过期时间', async () => {
    await client.set('k', 'v', 1)
    await client.expire('k', 60)
    await sleep(1200)
    expect(await client.get<string>('k')).toBe('v')
  })

  it('expire 清理临时文件失败时仍抛出原始的重命名错误', async () => {
    await client.set('k', 'v')
    const renameError = new Error('重命名失败')
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(renameError)
    const cleanup = vi.spyOn(fs, 'unlink')
    cleanup.mockRejectedValueOnce(new Error('清理失败'))

    await expect(client.expire('k', 60)).rejects.toBe(renameError)
    expect(cleanup).toHaveBeenCalled()
  })

  it('expire 不会让已过期但尚未读取的缓存复活', async () => {
    await client.set('k', 'v', 1)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1001)
    await client.expire('k', 60)

    expect(await client.get('k')).toBeUndefined()
    expect(await readdir(dir)).toHaveLength(0)
  })

  it('expire(0) 立即删除缓存，无需等到下次读取', async () => {
    await client.set('k', 'v')
    await client.expire('k', 0)

    expect(await readdir(dir)).toHaveLength(0)
    expect(await client.get('k')).toBeUndefined()
  })

  it('expire 一个不存在的 key 是 no-op', async () => {
    await expect(client.expire('missing', 60)).resolves.toBeUndefined()
  })

  it.each([-1, 0.5, NaN])('set 和 expire 拒绝无效秒数 %s', async (ttl) => {
    await client.set('k', 'v')
    await expect(client.set('k', 'new', ttl)).rejects.toThrow(
      'invalid ttl value',
    )
    await expect(client.expire('k', ttl)).rejects.toThrow('invalid ttl value')
    expect(await client.get('k')).toBe('v')
  })

  it('clear 只清理目标缓存文件，保留其他命名空间、旧文件和无关文件', async () => {
    const cache = new Cache({ adapter: client, namespace: 'app' })
    const other = new Cache({ adapter: client, namespace: 'app:cache:sub' })
    await cache.set('sub:cache:key', 'a')
    await other.set('key', 'b')
    await client.set('legacy', '旧数据')
    const cacheDir = join(dir, digest('app'), 'cache')
    await writeFile(join(cacheDir, 'notes_meta'), '保留')
    await mkdir(join(cacheDir, 'nested'))
    await writeFile(join(cacheDir, 'nested', 'file'), '保留')

    await cache.clear()

    expect(await cache.get('sub:cache:key')).toBeUndefined()
    expect(await other.get('key')).toBe('b')
    expect(await client.get('legacy')).toBe('旧数据')
    expect((await readdir(cacheDir)).sort()).toEqual(['nested', 'notes_meta'])
    expect(await readFile(join(cacheDir, 'nested', 'file'), 'utf8')).toBe(
      '保留',
    )
  })

  it('clear 不会释放业务锁或加载锁等待队列', async () => {
    const options = {
      adapter: client,
      namespace: 'app',
      lockTimeoutSeconds: 0.5,
      lockAcquireIntervalMs: 5,
    }
    const cache = new Cache(options)
    const other = new Cache(options)
    const events: string[] = []
    let waitingLock!: Promise<void>
    let waitingLoad!: Promise<string>

    await cache.lock('k', async () => {
      await cache.getOrSet('k', async () => {
        await cache.set('other', '清除')
        await cache.clear()
        expect(await cache.get('other')).toBeUndefined()
        waitingLock = other.lock('k', () => {
          events.push('下一把业务锁')
        })
        waitingLoad = other.getOrSet('k', () => '重复加载')
        await sleep(20)
        events.push('加载完成')
        return 'ok'
      })
      events.push('业务锁完成')
    })

    await waitingLock
    expect(await waitingLoad).toBe('ok')
    expect(events).toEqual(['加载完成', '业务锁完成', '下一把业务锁'])
  })

  it('clear 会等待正在进行的写入后再清理缓存', async () => {
    const release = delayNextWrite()
    const setting = client.set(':cache:delayed-clear', 'value')
    const clearing = client.clear('')
    await sleep(10)
    release()

    await setting
    await clearing
    expect(await client.get(':cache:delayed-clear')).toBeUndefined()
  })

  it('空白命名空间按原值清理，清理前后都可以写入缓存', async () => {
    await client.clear(' ')
    await client.set(':cache:key', '空串')
    await client.set(' :cache:key', '空格')
    await client.clear(' ')
    expect(await client.get(' :cache:key')).toBeUndefined()
    expect(await client.get(':cache:key')).toBe('空串')
    await client.set(' :cache:key', '新值')
    expect(await client.get(' :cache:key')).toBe('新值')
  })

  it('文件操作队列达到上限时拒绝新任务', async () => {
    const limited = new FileAdapter(dir, { maxPending: 0 })
    const release = delayNextWrite()
    const setting = limited.set('first', 'value')

    await expect(limited.set('second', 'value')).rejects.toThrow(
      'Too many pending tasks',
    )
    release()
    await setting
    await limited.close()
  })

  it('close 可以正常调用', async () => {
    await expect(client.close()).resolves.toBeUndefined()
  })

  it('缓存目录被外部清除后可以重新写入', async () => {
    const key = 'app:cache:k'
    await client.set(key, 'old')
    await rm(join(dir, digest('app'), 'cache'), { recursive: true })
    await client.set(key, 'new')
    expect(await client.get(key)).toBe('new')
  })

  it('不同实例可以共享同一目录', async () => {
    const a = new FileAdapter(dir)
    const b = new FileAdapter(dir)
    await a.set('k', '1')
    expect(await b.get<string>('k')).toBe('1')
    await a.close()
    await b.close()
  })
})

const digest = (key: string): string =>
  createHash('sha256').update(key).digest('hex')

const cacheFilePaths = (dir: string, key: string) => {
  const keyHash = digest(key)
  const metaName = `${keyHash}_meta`
  const dataName = `${keyHash}_data`
  return {
    meta: join(dir, metaName),
    data: join(dir, dataName),
    metaName,
    dataName,
  }
}

/** 暂停下一次文件写入，返回用于恢复写入的函数。 */
const delayNextWrite = (): (() => void) => {
  const { promise, resolve } = Promise.withResolvers<void>()
  const write = fs.writeFile
  vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
    await promise
    await write(...args)
  })
  return resolve
}
