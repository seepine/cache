import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { FileAdapter } from './file'

describe('FileAdapter（基础功能）', () => {
  let dir: string
  let client: FileAdapter

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'file-adapter-'))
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

  it('set 传入过期时间时，到期后会返回 undefined 并删除文件', async () => {
    await client.set('age', '18', 1)
    expect(await client.get<string>('age')).toBe('18')

    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(await client.get('age')).toBeUndefined()

    const files = await readdir(dir)
    expect(files).toHaveLength(0)
  })

  it('set 写入的内容是 base64url 编码后的文件名，无法从文件名反推原 key', async () => {
    await client.set('user:secret', 1)
    const files = await readdir(dir)
    expect(files).toHaveLength(1)
    expect(files[0]).not.toContain('user:secret')
    expect(files[0]).not.toContain(':')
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

  it('setnx 支持过期时间，第二次调用仍因键存在而失败', async () => {
    await client.setnx('k', 'v', 60)
    await expect(client.setnx('k', 'v2', 60)).rejects.toThrow(
      'setnx cache failed',
    )
  })

  it('get 在 key 不存在时返回 undefined', async () => {
    expect(await client.get('not-exists')).toBeUndefined()
  })

  it('get 在文件内容被破坏时返回 undefined', async () => {
    await client.set('bad', 'ok')
    const files = (await readdir(dir)) as string[]
    expect(files.length).toBeGreaterThan(0)
    await writeRaw(join(dir, files[0]!), '{not json')
    expect(await client.get('bad')).toBeUndefined()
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
    // 解码失败的文件被保留，user:1 被删除，其它保留
    expect(files).toContain('not-base64!!!')
    expect(files).not.toContain('user:1')
    // 'a' 不在 user 前缀下，仍保留
    expect(await client.get('a')).toBe(1)
  })

  it('close 可以正常调用', async () => {
    await expect(client.close()).resolves.toBeUndefined()
  })

  it('多个实例可以同时操作同一目录（单进程并发）', async () => {
    const a = new FileAdapter(dir)
    const b = new FileAdapter(dir)
    await a.set('k', '1')
    expect(await b.get<string>('k')).toBe('1')
    await a.close()
    await b.close()
  })
})

/**
 * 直接写文件的辅助函数，用于构造被破坏的缓存文件
 */
const writeRaw = async (fp: string, content: string): Promise<void> => {
  await writeFile(fp, content, 'utf-8')
}
