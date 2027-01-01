import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { LocalLock } from '../lock'
import type { CacheAdapter, CacheInput, CacheLockOptions } from '../types'
import { assertCacheInput, encodeNamespace, validateTtlSeconds } from '../utils'

const DELETE_BATCH_SIZE = 32

/** data 文件保存 JSON 包装对象或原始字节，meta 只记录时间和类型。 */
type MetaPayload = {
  time: number
  expireAt: number
  type: 'json' | 'binary'
}

type FilePaths = { dir: string; meta: string; data: string }

const digest = (value: string): string => {
  return createHash('sha256').update(value).digest('hex')
}

/** 解析失败或结构不符时，由调用方清理整个文件对。 */
const parseObject = (raw: Buffer): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(raw.toString())
    if (typeof value === 'object' && value !== null) {
      return value as Record<string, unknown>
    }
  } catch {
    return undefined
  }
}

/** 仅忽略文件不存在的错误。 */
const ignoreMissing = (error: NodeJS.ErrnoException): undefined => {
  if (error.code !== 'ENOENT') {
    throw error
  }
}

/** 即使有删除失败，也要等本批所有操作结束后再释放文件锁。 */
const unlinkBatch = async (files: string[]): Promise<void> => {
  const results = await Promise.allSettled(files.map(fs.unlink))
  for (const result of results) {
    if (result.status === 'rejected') {
      ignoreMissing(result.reason)
    }
  }
}

type FileAdapterOptions = {
  /** 文件操作队列与本地锁每个锁键最多等待的任务数，默认 1000。 */
  maxPending?: number
}

/** 文件操作和锁仅在同一实例内互斥，跨进程互斥请使用 Redis。 */
export class FileAdapter implements CacheAdapter {
  private readonly localLock: LocalLock
  private readonly operationLock: LocalLock

  constructor(
    public dir: string,
    options: FileAdapterOptions = {},
  ) {
    this.localLock = new LocalLock(options.maxPending)
    this.operationLock = new LocalLock(options.maxPending)
  }

  lock<T>(
    key: string,
    fn: () => Promise<T> | T,
    options: CacheLockOptions,
  ): Promise<T> {
    return this.localLock.run(key, fn, options.timeoutSeconds)
  }

  /** 未带用途前缀的普通键沿用扁平路径，不参与命名空间清理。 */
  private _filePaths(key: string): FilePaths {
    const match = /^([^:]*):(cache|lock|load):/.exec(key)
    let dir = this.dir
    if (match) {
      const group = match[2] === 'cache' ? 'cache' : 'locks'
      dir = join(dir, digest(match[1]!), group)
    }
    const base = join(dir, digest(key))
    return { dir, meta: `${base}_meta`, data: `${base}_data` }
  }

  private _runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.operationLock.run('file-adapter', operation, 0)
  }

  private _deletePair(paths: FilePaths): Promise<void> {
    return unlinkBatch([paths.meta, paths.data])
  }

  /** 清理损坏或过期的文件对，仅返回有效元数据。 */
  private async _readValidMeta(
    paths: FilePaths,
  ): Promise<MetaPayload | undefined> {
    const raw = await fs.readFile(paths.meta).catch(ignoreMissing)
    if (!raw) {
      return undefined
    }

    const { time, expireAt, type } = parseObject(raw) ?? {}
    if (
      typeof time === 'number' &&
      Number.isFinite(time) &&
      typeof expireAt === 'number' &&
      Number.isFinite(expireAt) &&
      (expireAt === 0 || expireAt > Date.now()) &&
      (type === 'json' || type === 'binary')
    ) {
      return { time, expireAt, type }
    }
    await this._deletePair(paths)
    return undefined
  }

  async set<T>(
    key: string,
    value: CacheInput<T>,
    expireSeconds = 0,
  ): Promise<void> {
    assertCacheInput(value)
    const ttl = validateTtlSeconds(expireSeconds) * 1000
    await this._runExclusive(async () => {
      const paths = this._filePaths(key)
      const time = Date.now()
      const binary = value instanceof ArrayBuffer
      const data = binary
        ? new Uint8Array(value)
        : JSON.stringify({ data: value })
      const meta: MetaPayload = {
        time,
        expireAt: ttl === 0 ? 0 : time + ttl,
        type: binary ? 'binary' : 'json',
      }
      await this._writePair(paths, data, JSON.stringify(meta))
    })
  }

  /** 等两个文件都写完再重试或清理，避免迟到的写入污染下一个任务。 */
  private async _writePair(
    paths: FilePaths,
    data: string | Uint8Array,
    meta: string,
  ): Promise<void> {
    const write = () => {
      return Promise.allSettled([
        fs.writeFile(paths.data, data),
        fs.writeFile(paths.meta, meta),
      ])
    }
    let results = await write()
    if (
      results.every(
        (result) =>
          result.status === 'rejected' && result.reason.code === 'ENOENT',
      )
    ) {
      await fs.mkdir(paths.dir, { recursive: true })
      results = await write()
    }
    const failed = results.find((result) => result.status === 'rejected')
    if (!failed) {
      return
    }
    // 两项都失败时不删除已有文件；只有部分成功时才清理文件对。
    if (results.some((result) => result.status === 'fulfilled')) {
      await this._deletePair(paths).catch(() => {})
    }
    throw failed.reason
  }

  get<T>(key: string): Promise<T | undefined> {
    return this._runExclusive(async () => {
      const paths = this._filePaths(key)
      const meta = await this._readValidMeta(paths)
      if (!meta) {
        return undefined
      }

      const data = await fs.readFile(paths.data).catch(ignoreMissing)
      if (data && meta.type === 'binary') {
        // 只复制有效字节，不暴露 Buffer 的共享底层内存。
        return new Uint8Array(data).buffer as T
      }
      const parsed = data && parseObject(data)
      if (parsed && Object.hasOwn(parsed, 'data')) {
        return parsed.data as T
      }
      await this._deletePair(paths)
      return undefined
    })
  }

  del(key: string): Promise<void> {
    return this._runExclusive(() => this._deletePair(this._filePaths(key)))
  }

  async expire(key: string, expireSeconds: number): Promise<void> {
    const ttl = validateTtlSeconds(expireSeconds) * 1000
    await this._runExclusive(async () => {
      const paths = this._filePaths(key)
      const meta = await this._readValidMeta(paths)
      if (!meta) {
        return
      }
      if (ttl === 0) {
        return this._deletePair(paths)
      }

      meta.expireAt = Date.now() + ttl
      const tmp = `${paths.meta}.tmp.${process.pid}.${Date.now()}`
      try {
        await fs.writeFile(tmp, JSON.stringify(meta))
        await fs.rename(tmp, paths.meta)
      } catch (error) {
        // 清理失败不能覆盖写入或重命名元数据时的错误。
        await fs.unlink(tmp).catch(() => {})
        throw error
      }
    })
  }

  clear(namespace: string): Promise<void> {
    return this._runExclusive(async () => {
      const dir = join(this.dir, digest(encodeNamespace(namespace)), 'cache')
      const entries = await fs
        .readdir(dir, { withFileTypes: true })
        .catch(ignoreMissing)
      const batch: string[] = []
      for (const entry of entries ?? []) {
        if (!entry.isFile() || !/^[a-f0-9]{64}_(meta|data)$/.test(entry.name)) {
          continue
        }
        batch.push(join(dir, entry.name))
        if (batch.length === DELETE_BATCH_SIZE) {
          await unlinkBatch(batch)
          batch.length = 0
        }
      }
      if (batch.length) {
        await unlinkBatch(batch)
      }
    })
  }

  async close(): Promise<void> {}
}
