/** 普通值保持原类型；二进制值只接受 ArrayBuffer。 */
export type CacheInput<T> = Exclude<
  T,
  ArrayBufferView | Blob | SharedArrayBuffer
>

/**
 * @author seepine
 * @description 缓存适配器；键包含已转义的命名空间和用途，clear 则接收原始命名空间。
 */
export abstract class CacheAdapter {
  /** 写入缓存，过期时间为非负整数秒，省略或为 0 时不过期。 */
  abstract set<T>(
    key: string,
    value: CacheInput<T>,
    expireSeconds?: number,
  ): Promise<void>

  /** 获取锁后执行回调，按配置等待、续约，并在回调结束后释放。 */
  abstract lock<T>(
    key: string,
    fn: () => Promise<T> | T,
    options: CacheLockOptions,
  ): Promise<T>

  /** 读取缓存，未命中时返回 undefined。 */
  abstract get<T>(key: string): Promise<T | undefined>

  /** 删除指定键。 */
  abstract del(key: string): Promise<void>

  /** 修改未过期条目的剩余时间，单位为整数秒，0 表示立即删除。 */
  abstract expire(key: string, expireSeconds: number): Promise<void>

  /** 仅清理指定命名空间的缓存，空串和空白按原值匹配，保留业务锁和加载锁。 */
  abstract clear(namespace: string): Promise<void>

  /** 关闭缓存连接，建议在应用退出时调用。 */
  abstract close(): Promise<void>
}

export type CacheLockOptions = {
  timeoutSeconds: number
  acquireIntervalMs: number
  watchDogSeconds: number
}

export type CacheLockOpts = {
  /**
   * 获取锁的等待时间（秒），0 表示无限等待。
   * @default 0
   */
  lockTimeoutSeconds: number
  /**
   * 分布式锁重试间隔（毫秒）。
   * @default 100
   */
  lockAcquireIntervalMs: number
  /**
   * 看门狗续约间隔（秒）。
   * @default 20
   */
  lockWatchDogSeconds: number
}

export type CacheMultiLevelOpts = {
  /**
   * 在 Adapter 前加一层短期 LRU，读未命中时回填，写入时更新两层。
   * @default false
   */
  multiLevelEnabled: boolean
  /**
   * 一级缓存最大条目数。
   * @default 999
   */
  multiLevelMaxEntries: number
  /**
   * 一级缓存 TTL（毫秒）。
   * @default 5000
   */
  multiLevelTtl: number
}

export type CacheBaseOpts = {
  /**
   * 物理键为「转义后的命名空间:用途:键」，用途为 cache（缓存）、lock（业务锁）或 load（加载锁）。
   * @default 'cache'
   */
  namespace: string
}

export type CacheOptions = CacheBaseOpts & CacheLockOpts & CacheMultiLevelOpts

export type CacheConstructorOpts = Partial<CacheOptions> & {
  adapter?: CacheAdapter
}

type Unit = 'y' | 'd' | 'h' | 'm' | 's'

/** 业务 TTL：非负整数秒，或带单位的整数简写，如 '1h'。 */
export type TtlValue = number | `${bigint}${Unit}`
