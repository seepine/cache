/**
 * 基于本地文件系统的缓存适配器
 *
 * 注意：本适配器基于文件系统 IO 实现，单实例内串行安全，
 * 但 read-modify-write 类的操作（如 expire）通过 tmp+rename 实现原子替换，
 * 不保证跨多进程对同一 dir 的强一致性。
 * 如需跨进程强一致，请使用 Redis 适配器。
 */
import {
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'fs/promises'
import type { CacheAdapter } from '../types'
import { join } from 'path'

/**
 * 安全序列化，避免 value 含循环引用或 BigInt 时 stringify 自身抛错
 * @param v 待序列化值
 * @returns 序列化结果，失败时返回 '[unserializable]'
 */
const safeStringify = (v: unknown): string => {
  try {
    return JSON.stringify(v)
  } catch {
    return '[unserializable]'
  }
}

const encodeKey = (key: string) =>
  Buffer.from(key, 'utf-8').toString('base64url')

const decodeKey = (encoded: string) =>
  Buffer.from(encoded, 'base64url').toString('utf-8')

export class FileAdapter implements CacheAdapter {
  dir: string
  private ensureDirPromise: Promise<void> | null = null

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

  async set<T>(key: string, value: T, expireSeconds = 0): Promise<void> {
    await this.ensureDir()
    const expireAt = expireSeconds > 0 ? Date.now() + expireSeconds * 1000 : 0
    const payload = JSON.stringify({ time: Date.now(), expireAt, data: value })
    await writeFile(this.filePath(key), payload, 'utf-8')
  }

  async setnx<T>(key: string, value: T, expireSeconds?: number): Promise<void> {
    await this.ensureDir()
    const fp = this.filePath(key)
    const expireAt =
      expireSeconds !== undefined && expireSeconds > 0
        ? Date.now() + expireSeconds * 1000
        : 0
    // flag: 'wx' 原子创建+写入，避免 open 与 writeFile 之间被并发读取到空句柄
    try {
      const payload = safeStringify({
        time: Date.now(),
        expireAt,
        data: value,
      })
      await writeFile(fp, payload, { encoding: 'utf-8', flag: 'wx' })
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        throw new Error(
          `setnx cache failed, key: ${key}, value: ${safeStringify(value)}, expireSeconds: ${expireSeconds}`,
        )
      }
      throw e
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    let content: string
    try {
      content = await readFile(this.filePath(key), 'utf-8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
    let parsed: { expireAt?: number; data?: T }
    try {
      parsed = JSON.parse(content)
    } catch {
      return undefined
    }
    if (
      parsed.expireAt &&
      parsed.expireAt > 0 &&
      Date.now() > parsed.expireAt
    ) {
      await this.del(key)
      return undefined
    }
    return parsed.data
  }

  async del(key: string): Promise<void> {
    try {
      await unlink(this.filePath(key))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }

  async expire(key: string, expireSeconds: number): Promise<void> {
    if (!Number.isFinite(expireSeconds) || expireSeconds < 0) {
      throw new Error(
        `expire cache failed, key: ${key}, expireSeconds: must be a finite non-negative number, got ${expireSeconds}`,
      )
    }
    const fp = this.filePath(key)
    let content: string
    try {
      content = await readFile(fp, 'utf-8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    let parsed: { expireAt?: number; data?: unknown }
    try {
      parsed = JSON.parse(content)
    } catch {
      return
    }
    parsed.expireAt = Date.now() + expireSeconds * 1000
    // 写入临时文件后原子重命名，避免 read-modify-write 之间被其他写入覆盖
    const tmp = `${fp}.tmp.${process.pid}.${Date.now()}`
    await writeFile(tmp, JSON.stringify(parsed), 'utf-8')
    await rename(tmp, fp)
  }

  async clear(namespace: string): Promise<void> {
    const trimmed = namespace.trim()
    const prefix = trimmed.length > 0 ? `${trimmed}:` : ''
    let files: string[]
    try {
      files = await readdir(this.dir)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    await Promise.all(
      files.map(async (f) => {
        const target = join(this.dir, f)
        if (prefix === '') {
          // 传入空命名空间时清空整个目录，请确保 dir 仅用于本适配器
          await unlink(target).catch(() => {})
          return
        }
        try {
          if (decodeKey(f).startsWith(prefix)) {
            await unlink(target).catch(() => {})
          }
        } catch {
          // 跳过无法解码的文件名（如 .DS_Store 等非缓存文件）
        }
      }),
    )
  }

  async close(): Promise<void> {
    // no-op
  }
}
