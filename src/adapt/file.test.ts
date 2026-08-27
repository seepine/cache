import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from 'fs/promises'
import { join } from 'path'
import { FileAdapter } from './file'

describe('FileAdapter（基础功能）', () => {
  let dir: string
  let client: FileAdapter

  beforeEach(async () => {
    await mkdir('.tmp', { recursive: true })
    dir = await mkdtemp(join('.tmp', 'file-adapter-'))
    client = new FileAdapter(dir)
  })

  afterEach(async () => {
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

  it('set 可以保存 Blob，并在读取时返回 ArrayBuffer', async () => {
    const bytes = Uint8Array.from([10, 20, 30, 40])

    await client.set('blob', new Blob([bytes]))

    const result = await client.get<ArrayBuffer>('blob')
    expect(result).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(result!))).toEqual(Array.from(bytes))
  })

  it('set 可以保存 Buffer 和带偏移量的 Uint8Array', async () => {
    const source = Uint8Array.from([99, 1, 2, 3, 99])
    const view = source.subarray(1, 4)
    const buffer = Buffer.from([4, 5, 6])

    await client.set('uint8-array', view)
    await client.set('buffer', buffer)

    const viewResult = await client.get<ArrayBuffer>('uint8-array')
    const bufferResult = await client.get<ArrayBuffer>('buffer')
    expect(Array.from(new Uint8Array(viewResult!))).toEqual([1, 2, 3])
    expect(Array.from(new Uint8Array(bufferResult!))).toEqual([4, 5, 6])
  })

  it('set 传入过期时间时，到期后会返回 undefined 并删除文件', async () => {
    await client.set('age', '18', 1)
    expect(await client.get<string>('age')).toBe('18')

    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(await client.get('age')).toBeUndefined()

    const files = await readdir(dir)
    expect(files).toHaveLength(0)
  })

  it('set 使用 base64url 编码文件名，并分别保存元数据和数据', async () => {
    await client.set('user:secret', 1)
    const files = await readdir(dir)
    const paths = cacheFilePaths(dir, 'user:secret')

    expect(files.sort()).toEqual([paths.dataName, paths.metaName].sort())
    expect(files.every((file) => !file.includes('user:secret'))).toBe(true)
    expect(files.every((file) => !file.includes(':'))).toBe(true)
  })

  it('setnx：同一个 key 第二次设置会失败并 reject', async () => {
    await client.setnx('only-once', 'first')
    await expect(client.setnx('only-once', 'second')).rejects.toThrow(
      'setnx cache failed',
    )
  })

  it('setnx 传入 value 含循环引用时仍能安全抛出', async () => {
    const obj: any = { a: 1 }
    obj.self = obj
    await client.setnx('loop', 'first')
    await expect(client.setnx('loop', obj)).rejects.toThrow(
      'setnx cache failed',
    )
  })

  it('setnx 序列化失败时会回滚 meta 文件', async () => {
    const obj: any = { a: 1 }
    obj.self = obj

    await expect(client.setnx('invalid', obj)).rejects.toThrow(
      'Converting circular structure to JSON',
    )
    expect(await readdir(dir)).toHaveLength(0)
    await expect(client.setnx('invalid', 'ok')).resolves.toBeUndefined()
  })

  it('setnx 支持过期时间，第二次调用仍因键存在而失败', async () => {
    await client.setnx('k', 'v', 60)
    await expect(client.setnx('k', 'v2', 60)).rejects.toThrow(
      'setnx cache failed',
    )
  })

  it('setnx 可以重新设置已过期的 key', async () => {
    await client.setnx('expired', 'first', 0.01)
    await new Promise((resolve) => setTimeout(resolve, 20))

    await expect(client.setnx('expired', 'second')).resolves.toBeUndefined()
    expect(await client.get('expired')).toBe('second')
  })

  it('setnx 可以清理缺失 data 文件的 key 后重新设置', async () => {
    await client.set('incomplete', 'first')
    await unlink(cacheFilePaths(dir, 'incomplete').data)

    await expect(client.setnx('incomplete', 'second')).resolves.toBeUndefined()
    expect(await client.get('incomplete')).toBe('second')
  })

  it('setnx 可以保存 ArrayBuffer', async () => {
    const bytes = Uint8Array.from([1, 2, 3])

    await client.setnx('binary', bytes.buffer)

    const result = await client.get<ArrayBuffer>('binary')
    expect(Array.from(new Uint8Array(result!))).toEqual(Array.from(bytes))
  })

  it('setnx 写入 Blob 期间，并发 get 会等待完整数据', async () => {
    let markStarted!: () => void
    let releaseWrite!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })

    class DelayedBlob extends Blob {
      override async arrayBuffer(): Promise<ArrayBuffer> {
        markStarted()
        await writeGate
        return super.arrayBuffer()
      }
    }

    const setting = client.setnx('delayed-binary', new DelayedBlob(['data']))
    await started
    const reading = client.get<ArrayBuffer>('delayed-binary')
    await new Promise((resolve) => setTimeout(resolve, 10))
    releaseWrite()

    await setting
    const result = await reading
    expect(Buffer.from(result!)).toEqual(Buffer.from('data'))
    expect(await readdir(dir)).toHaveLength(2)
  })

  it('get 在 key 不存在时返回 undefined', async () => {
    expect(await client.get('not-exists')).toBeUndefined()
  })

  it('get 在 meta 文件结构被破坏时返回 undefined 并清理文件', async () => {
    await client.set('bad-meta', 'ok')
    await writeRaw(cacheFilePaths(dir, 'bad-meta').meta, '{}')

    expect(await client.get('bad-meta')).toBeUndefined()
    expect(await readdir(dir)).toHaveLength(0)
  })

  it('get 在 JSON data 文件内容被破坏时返回 undefined 并清理文件', async () => {
    await client.set('bad-data', 'ok')
    await writeRaw(cacheFilePaths(dir, 'bad-data').data, '{not json')

    expect(await client.get('bad-data')).toBeUndefined()
    expect(await readdir(dir)).toHaveLength(0)
  })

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
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(await client.get<string>('k')).toBe('v')
  })

  it('expire 一个不存在的 key 是 no-op', async () => {
    await expect(client.expire('missing', 60)).resolves.toBeUndefined()
  })

  it('expire 校验非有限数值时抛错', async () => {
    await client.set('k', 'v')
    await expect(client.expire('k', NaN)).rejects.toThrow('expire cache failed')
    await expect(client.expire('k', -1)).rejects.toThrow('expire cache failed')
  })

  it('clear(前缀) 只会清理这个前缀的数据', async () => {
    const ns = 'user'
    const keyA = `${ns}:name`
    const keyB = `${ns}:age`
    const otherKey = 'order:id'

    await client.set(keyA, 'tom')
    await client.set(keyB, '18')
    await client.set(otherKey, '1001')
    await client.clear(ns)

    expect(await client.get(keyA)).toBeUndefined()
    expect(await client.get(keyB)).toBeUndefined()
    expect(await client.get<string>(otherKey)).toBe('1001')
  })

  it("clear('') 可以清空全部数据", async () => {
    await client.set('name', 'tom')
    await client.set('user:age', '18')

    await client.clear('')

    expect(await client.get('name')).toBeUndefined()
    expect(await client.get('user:age')).toBeUndefined()
  })

  it("clear('') 会清空整个目录，包括非缓存文件", async () => {
    await client.set('a', 1)
    await writeRaw(join(dir, '.DS_Store'), 'mac')
    await client.clear('')
    const files = await readdir(dir)
    expect(files).toHaveLength(0)
  })

  it('clear(前缀) 对非缓存文件名解码失败时安全跳过，不影响其它文件', async () => {
    await client.set('a', 1)
    await client.set('user:1', 'tom')
    // 写入非 base64url 编码的非法文件名
    await writeRaw(join(dir, 'not-base64!!!'), 'junk')
    await client.clear('user')
    const files = await readdir(dir)
    const userPaths = cacheFilePaths(dir, 'user:1')
    // 解码失败的文件被保留，user:1 被删除，其它保留
    expect(files).toContain('not-base64!!!')
    expect(files).not.toContain(userPaths.metaName)
    expect(files).not.toContain(userPaths.dataName)
    // 'a' 不在 user 前缀下，仍保留
    expect(await client.get('a')).toBe(1)
  })

  it('close 可以正常调用', async () => {
    await expect(client.close()).resolves.toBeUndefined()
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

const cacheFilePaths = (dir: string, key: string) => {
  const encodedKey = Buffer.from(key, 'utf-8').toString('base64url')
  const metaName = `${encodedKey}_meta`
  const dataName = `${encodedKey}_data`
  return {
    meta: join(dir, metaName),
    data: join(dir, dataName),
    metaName,
    dataName,
  }
}

/**
 * 直接写文件的辅助函数，用于构造被破坏的缓存文件
 */
const writeRaw = async (fp: string, content: string): Promise<void> => {
  await writeFile(fp, content, 'utf-8')
}
