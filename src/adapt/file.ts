/**
 * 基于本地文件系统的缓存适配器
 *
 * 注意：本适配器基于文件系统 IO 实现，单实例内串行安全，
 * 但 read-modify-write 类的操作（如 expire）通过 tmp+rename 实现原子替换，
 * 不保证多个 FileAdapter 实例或多进程对同一 dir 的强一致性。
 * 如需跨进程强一致，请使用 Redis 适配器。
 */
import AsyncLock from 'async-lock'
import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'fs/promises'
import type { CacheAdapter } from '../types'
import { join } from 'path'

/** 安全序列化，避免错误信息中的值含循环引用或 BigInt 时再次抛错 */
const safeStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? '[unserializable]'
  } catch {
    return '[unserializable]'
  }
}

const encodeKey = (key: string) =>
  Buffer.from(key, 'utf-8').toString('base64url')

const decodeKey = (encoded: string) =>
  Buffer.from(encoded, 'base64url').toString('utf-8')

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

const META_SUFFIX = '_meta'
const DATA_SUFFIX = '_data'

const isBinary = (value: unknown): value is BinaryValue =>
  value instanceof ArrayBuffer ||
  ArrayBuffer.isView(value) ||
  (typeof Blob !== 'undefined' && value instanceof Blob)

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
  private ensureDirPromise: Promise<void> | null = null
  private operationLock = new AsyncLock({ maxPending: 999999 })

  constructor(dir: string) {
    this.dir = dir
  }

  private async ensureDir(): Promise<void> {
    if (!this.ensureDirPromise) {
      this.ensureDirPromise = mkdir(this.dir, { recursive: true }).then(
        () => undefined,
      )
    }
    await this.ensureDirPromise
  }

  private filePath(key: string): string {
    return join(this.dir, encodeKey(key))
  }

  private metaPath(key: string): string {
    return `${this.filePath(key)}${META_SUFFIX}`
  }

  private dataPath(key: string): string {
    return `${this.filePath(key)}${DATA_SUFFIX}`
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.operationLock.acquire('file-adapter', operation)
  }

  private async deletePair(key: string): Promise<void> {
    await Promise.all([
      unlinkSafe(this.metaPath(key)),
      unlinkSafe(this.dataPath(key)),
    ])
  }

  private async writePair(
    key: string,
    meta: MetaPayload,
    dataPayload: Buffer,
  ): Promise<void> {
    await Promise.all([
      writeFile(this.metaPath(key), JSON.stringify(meta), 'utf-8'),
      writeFile(this.dataPath(key), dataPayload),
    ])
  }

  async set<T>(key: string, value: T, expireSeconds = 0): Promise<void> {
    await this.runExclusive(async () => {
      await this.ensureDir()
      const type: DataType = isBinary(value) ? 'binary' : 'json'
      const expireAt = expireSeconds > 0 ? Date.now() + expireSeconds * 1000 : 0
      const meta: MetaPayload = { time: Date.now(), expireAt, type }
      const dataPayload = await serialize(value, type)
      await this.writePair(key, meta, dataPayload)
    })
  }

  async setnx<T>(key: string, value: T, expireSeconds?: number): Promise<void> {
    await this.runExclusive(async () => {
      await this.ensureDir()
      const metaFp = this.metaPath(key)
      const dataFp = this.dataPath(key)
      const type: DataType = isBinary(value) ? 'binary' : 'json'
      const expireAt =
        expireSeconds !== undefined && expireSeconds > 0
          ? Date.now() + expireSeconds * 1000
          : 0
      const meta: MetaPayload = { time: Date.now(), expireAt, type }
      const existingMetaRaw = await readFileSafe(metaFp)
      if (existingMetaRaw) {
        const existingMeta = parseMeta(existingMetaRaw)
        const isExpired =
          existingMeta !== undefined &&
          existingMeta.expireAt > 0 &&
          Date.now() >= existingMeta.expireAt
        if (!existingMeta || isExpired || !(await fileExists(dataFp))) {
          await this.deletePair(key)
        }
      }
      // meta 文件已存在时不创建 data 文件，避免覆盖现有缓存数据
      try {
        await writeFile(metaFp, JSON.stringify(meta), {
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
        const dataPayload = await serialize(value, type)
        await writeFile(dataFp, dataPayload)
      } catch (e) {
        // 写入失败回滚 meta，避免遗留空 meta 但无 data 的脏键
        await unlinkSafe(metaFp)
        throw e
      }
    })
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.runExclusive(async () => {
      const metaRaw = await readFileSafe(this.metaPath(key))
      if (!metaRaw) return undefined
      const meta = parseMeta(metaRaw)
      if (!meta) {
        await this.deletePair(key)
        return undefined
      }
      if (meta.expireAt > 0 && Date.now() >= meta.expireAt) {
        await this.deletePair(key)
        return undefined
      }
      // meta 与 data 必须成对存在，缺失视为缓存未命中并清理
      const dataBuf = await readFileSafe(this.dataPath(key))
      if (!dataBuf) {
        await this.deletePair(key)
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
        await this.deletePair(key)
        return undefined
      }
    })
  }

  async del(key: string): Promise<void> {
    await this.runExclusive(() => this.deletePair(key))
  }

  async expire(key: string, expireSeconds: number): Promise<void> {
    if (!Number.isFinite(expireSeconds) || expireSeconds < 0) {
      throw new Error(
        `expire cache failed, key: ${key}, expireSeconds: must be a finite non-negative number, got ${expireSeconds}`,
      )
    }
    await this.runExclusive(async () => {
      const metaFp = this.metaPath(key)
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
      const trimmed = namespace.trim()
      const prefix = trimmed.length > 0 ? `${trimmed}:` : ''
      let files: string[]
      try {
        files = await readdir(this.dir)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
        throw e
      }
      // meta / data 文件成对出现，按“键编码”去重后再统一删除
      const seen = new Set<string>()
      const targets: string[] = []
      for (const f of files) {
        let keyPart: string
        if (f.endsWith(META_SUFFIX)) {
          keyPart = f.slice(0, -META_SUFFIX.length)
        } else if (f.endsWith(DATA_SUFFIX)) {
          keyPart = f.slice(0, -DATA_SUFFIX.length)
        } else {
          // 兼容旧格式的裸文件
          keyPart = f
        }
        if (seen.has(keyPart)) continue
        if (prefix !== '') {
          try {
            if (!decodeKey(keyPart).startsWith(prefix)) continue
          } catch {
            continue
          }
        }
        seen.add(keyPart)
        targets.push(keyPart)
      }
      await Promise.all(
        targets.flatMap((k) => {
          const meta = join(this.dir, `${k}${META_SUFFIX}`)
          const data = join(this.dir, `${k}${DATA_SUFFIX}`)
          return [
            unlink(meta).catch(() => {}),
            unlink(data).catch(() => {}),
            // 删除可能存在的旧格式裸文件
            unlink(join(this.dir, k)).catch(() => {}),
          ]
        }),
      )
    })
  }

  async close(): Promise<void> {
    // no-op
  }
}
