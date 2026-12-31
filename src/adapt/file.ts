/**
 * 基于本地文件系统的缓存适配器
 *
 * 注意：本适配器基于文件系统 IO 实现，单实例内串行安全，
 * 但 read-modify-write 类的操作（如 expire）通过 tmp+rename 实现原子替换，
 * 不保证多个 FileAdapter 实例或多进程对同一 dir 的强一致性。
 * 如需跨进程强一致，请使用 Redis 适配器。
 * clear 仅删除当前命名空间缓存目录下的缓存文件，不清理锁及旧版扁平文件。
 */
import AsyncLock from 'async-lock'
import { createHash } from 'crypto'
import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'fs/promises'
import { join } from 'path'
import type { CacheAdapter } from '../types'
import { encodeNamespace } from '../utils'

/** 安全序列化，避免错误信息中的值含循环引用或 BigInt 时再次抛错 */
const safeStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? '[unserializable]'
  } catch {
    return '[unserializable]'
  }
}

/**
 * 标识 data 文件的数据类型
 * - json: 非二进制数据，JSON 序列化后存储到独立文件
 * - binary: 二进制数据（ArrayBuffer、ArrayBufferView、Blob），按原始字节存储到独立文件
 */
type DataType = 'json' | 'binary'
type BinaryValue = ArrayBuffer | ArrayBufferView | Blob

/** meta 文件结构：仅保存时间信息与 data 类型，data 单独存放在 data 文件中 */
type MetaPayload = {
  time: number
  expireAt: number
  type: DataType
}

const parseMeta = (raw: Buffer): MetaPayload | undefined => {
  try {
    const value: unknown = JSON.parse(raw.toString('utf-8'))
    if (typeof value !== 'object' || value === null) return undefined

    const meta = value as Partial<MetaPayload>
    if (
      typeof meta.time !== 'number' ||
      !Number.isFinite(meta.time) ||
      typeof meta.expireAt !== 'number' ||
      !Number.isFinite(meta.expireAt) ||
      meta.expireAt < 0 ||
      (meta.type !== 'json' && meta.type !== 'binary')
    ) {
      return undefined
    }
    return {
      time: meta.time,
      expireAt: meta.expireAt,
      type: meta.type,
    }
  } catch {
    return undefined
  }
}

type FilePaths = { dir: string; meta: string; data: string }

const digest = (value: string): string => {
  return createHash('sha256').update(value).digest('hex')
}

const isBinary = (value: unknown): value is BinaryValue =>
  value instanceof ArrayBuffer ||
  ArrayBuffer.isView(value) ||
  (typeof Blob !== 'undefined' && value instanceof Blob)

/** 普通写入和条件写入使用相同的过期时间及类型规则。 */
const createMeta = (value: unknown, expireSeconds = 0): MetaPayload => {
  const time = Date.now()
  return {
    time,
    expireAt: expireSeconds > 0 ? time + expireSeconds * 1000 : 0,
    type: isBinary(value) ? 'binary' : 'json',
  }
}

/** 将缓存值序列化为 data 文件内容 */
const serialize = async (data: unknown, type: DataType): Promise<Buffer> => {
  if (type === 'json') {
    return Buffer.from(JSON.stringify({ data }), 'utf-8')
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(data))
  }
  if (ArrayBuffer.isView(data)) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    return Buffer.from(bytes)
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return Buffer.from(new Uint8Array(await data.arrayBuffer()))
  }
  throw new Error('不支持的二进制数据类型')
}

/**
 * 安全读取文件，ENOENT 返回 undefined
 */
const readFileSafe = async (fp: string): Promise<Buffer | undefined> => {
  try {
    return await readFile(fp)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

const fileExists = async (fp: string): Promise<boolean> => {
  try {
    await access(fp)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

const unlinkSafe = async (fp: string): Promise<void> => {
  try {
    await unlink(fp)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

export class FileAdapter implements CacheAdapter {
  dir: string
  private operationLock = new AsyncLock({ maxPending: 999999 })

  constructor(dir: string) {
    this.dir = dir
  }

  /** 未带用途前缀的普通键沿用扁平路径，不参与命名空间清理。 */
  private filePaths(key: string): FilePaths {
    const match = /^([^:]*):(cache|lock|load):/.exec(key)
    let dir = this.dir
    if (match) {
      const group = match[2] === 'cache' ? 'cache' : 'locks'
      dir = join(dir, digest(match[1]!), group)
    }
    const base = join(dir, digest(key))
    return { dir, meta: `${base}_meta`, data: `${base}_data` }
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.operationLock.acquire('file-adapter', operation)
  }

  private async deletePair(paths: FilePaths): Promise<void> {
    await Promise.all([unlinkSafe(paths.meta), unlinkSafe(paths.data)])
  }

  /** 清理损坏或过期的文件对，仅返回有效元数据。 */
  private async readValidMeta(
    paths: FilePaths,
  ): Promise<MetaPayload | undefined> {
    const raw = await readFileSafe(paths.meta)
    if (!raw) {
      return undefined
    }
    const meta = parseMeta(raw)
    if (!meta || (meta.expireAt > 0 && Date.now() >= meta.expireAt)) {
      await this.deletePair(paths)
      return undefined
    }
    return meta
  }

  async set<T>(key: string, value: T, expireSeconds = 0): Promise<void> {
    await this.runExclusive(async () => {
      const paths = this.filePaths(key)
      await mkdir(paths.dir, { recursive: true })
      const meta = createMeta(value, expireSeconds)
      const dataPayload = await serialize(value, meta.type)
      await Promise.all([
        writeFile(paths.meta, JSON.stringify(meta), 'utf-8'),
        writeFile(paths.data, dataPayload),
      ])
    })
  }

  async setnx<T>(key: string, value: T, expireSeconds?: number): Promise<void> {
    await this.runExclusive(async () => {
      const paths = this.filePaths(key)
      await mkdir(paths.dir, { recursive: true })
      const meta = createMeta(value, expireSeconds)
      const existing = await this.readValidMeta(paths)
      if (existing && !(await fileExists(paths.data))) {
        await this.deletePair(paths)
      }
      // meta 文件已存在时不创建 data 文件，避免覆盖现有缓存数据
      try {
        await writeFile(paths.meta, JSON.stringify(meta), {
          encoding: 'utf-8',
          flag: 'wx',
        })
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === 'EEXIST') {
          throw new Error(
            `setnx cache failed, key: ${key}, value: ${safeStringify(value)}, expireSeconds: ${expireSeconds}`,
          )
        }
        throw e
      }
      try {
        const dataPayload = await serialize(value, meta.type)
        await writeFile(paths.data, dataPayload)
      } catch (e) {
        // 写入失败回滚 meta，避免遗留空 meta 但无 data 的脏键
        await unlinkSafe(paths.meta)
        throw e
      }
    })
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.runExclusive(async () => {
      const paths = this.filePaths(key)
      const meta = await this.readValidMeta(paths)
      if (!meta) {
        return undefined
      }
      // meta 与 data 必须成对存在，缺失视为缓存未命中并清理
      const dataBuf = await readFileSafe(paths.data)
      if (!dataBuf) {
        await this.deletePair(paths)
        return undefined
      }
      if (meta.type === 'binary') {
        // 二进制数据统一返回独立的 ArrayBuffer，避免暴露 Buffer 的共享底层内存
        const ab = new ArrayBuffer(dataBuf.byteLength)
        new Uint8Array(ab).set(dataBuf)
        return ab as unknown as T
      }
      try {
        const parsed = JSON.parse(dataBuf.toString('utf-8')) as { data: T }
        return parsed.data
      } catch {
        await this.deletePair(paths)
        return undefined
      }
    })
  }

  async del(key: string): Promise<void> {
    await this.runExclusive(() => this.deletePair(this.filePaths(key)))
  }

  async expire(key: string, expireSeconds: number): Promise<void> {
    if (!Number.isFinite(expireSeconds) || expireSeconds < 0) {
      throw new Error(
        `expire cache failed, key: ${key}, expireSeconds: must be a finite non-negative number, got ${expireSeconds}`,
      )
    }
    await this.runExclusive(async () => {
      const metaFp = this.filePaths(key).meta
      const metaRaw = await readFileSafe(metaFp)
      if (!metaRaw) return
      const meta = parseMeta(metaRaw)
      if (!meta) return
      meta.expireAt = Date.now() + expireSeconds * 1000
      const tmp = `${metaFp}.tmp.${process.pid}.${Date.now()}`
      try {
        await writeFile(tmp, JSON.stringify(meta), 'utf-8')
        await rename(tmp, metaFp)
      } catch (e) {
        await unlinkSafe(tmp)
        throw e
      }
    })
  }

  async clear(namespace: string): Promise<void> {
    await this.runExclusive(async () => {
      const dir = join(this.dir, digest(encodeNamespace(namespace)), 'cache')
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          return
        }
        throw e
      }
      for (const entry of entries) {
        if (entry.isFile() && /^[a-f0-9]{64}_(meta|data)$/.test(entry.name)) {
          await unlinkSafe(join(dir, entry.name))
        }
      }
    })
  }

  async close(): Promise<void> {
    // no-op
  }
}
