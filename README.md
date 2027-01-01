# @seepine/cache

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![License][license-src]][license-href]

轻量缓存工具，支持：

- 纯内存缓存（基于 LRU Cache）
- 通过 Adapter 接入外部缓存（如 Redis）
- 内存 + 外部多级缓存
- 分布式锁（无 Adapter 时自动退化为进程内锁）

## 一、安装

使用 Node.js 时，最低支持版本为 22。

```bash
npm install @seepine/cache
```

## 二、快速开始

### 2.1 内存缓存

无需任何配置，开箱即用：

```ts
import { Cache } from '@seepine/cache'

const cache = new Cache()

await cache.set('k1', 'v1', '30s')
const value = await cache.get('k1') // 'v1'
```

### 2.2 使用 Adapter（以 Bun Redis 为例）

通过 `adapter` 参数传入实现了 `CacheAdapter` 的实例：

```ts
import { Cache } from '@seepine/cache'
import { BunRedisAdapter } from '@seepine/cache/adapt/bun'

const cache = new Cache({
  adapter: new BunRedisAdapter('redis://localhost:6379'),
  namespace: 'my-app',
})
```

### 2.3 自定义 Adapter

实现 `CacheAdapter` 抽象类即可接入任意缓存后端：

```ts
import { Cache, CacheAdapter } from '@seepine/cache'
import type { CacheInput, CacheLockOptions } from '@seepine/cache'

class MyRedisClient extends CacheAdapter {
  async set<T>(key: string, value: CacheInput<T>, expireSeconds?: number) {
    /* ... */
  }
  async get<T>(key: string): Promise<T | undefined> {
    /* ... */
  }
  async del(key: string) {
    /* ... */
  }
  async expire(key: string, expireSeconds: number) {
    /* ... */
  }
  async clear(namespace: string) {
    /* ... */
  }
  async close() {
    /* ... */
  }
  async lock<T>(
    key: string,
    fn: () => Promise<T> | T,
    options: CacheLockOptions,
  ): Promise<T> {
    /* 在这里使用后端原子获取、续约和释放锁 */
    throw new Error('请实现 Adapter 锁')
  }
}

const cache = new Cache({
  adapter: new MyRedisClient(),
})
```

### 2.4 开启短期一级缓存

可传入外部 Adapter；未传时默认使用 `MemoryAdapter`：

```ts
import { Cache } from '@seepine/cache'
import { BunRedisAdapter } from '@seepine/cache/adapt/bun'

const cache = new Cache({
  adapter: new BunRedisAdapter(),
  multiLevelEnabled: true,
  multiLevelTtl: 5000, // 一级缓存 TTL，单位毫秒
})
```

## 三、API

### 3.1 Constructor Options

| 参数                    | 类型           | 默认值          | 说明                                                        |
| ----------------------- | -------------- | --------------- | ----------------------------------------------------------- |
| `adapter`               | `CacheAdapter` | `MemoryAdapter` | 缓存存储适配器；未传入时用有限容量的进程内缓存              |
| `namespace`             | `string`       | `'cache'`       | 命名空间，键前缀，避免不同应用键冲突                        |
| `multiLevelEnabled`     | `boolean`      | `false`         | 是否启用短期一级缓存；未传 Adapter 时使用默认 MemoryAdapter |
| `multiLevelMaxEntries`  | `number`       | `999`           | 启用多级缓存时一级缓存最大条目数                            |
| `multiLevelTtl`         | `number`       | `5000`          | 多级缓存中一级缓存 TTL（毫秒）                              |
| `lockTimeoutSeconds`    | `number`       | `0`             | 锁等待超时（秒），`0` 为无限等待                            |
| `lockAcquireIntervalMs` | `number`       | `100`           | 尝试获取锁的时间间隔（毫秒）                                |
| `lockWatchDogSeconds`   | `number`       | `20`            | 分布式锁看门狗续期间隔（秒）；MemoryAdapter 和 FileAdapter 不使用，实际锁过期时间为此值 × 2 + 5s |

启用多级缓存时，一级 LRU 默认最多保留 999 条，默认 TTL 为 5 秒。可用 `multiLevelMaxEntries` 和 `multiLevelTtl` 配置。一级缓存至少比已知的业务过期时间提前 1 秒失效；业务 TTL 为 1 秒时跳过一级缓存。Adapter 中保存版本化过期元数据，旧格式值不会回填。未传 Adapter 时默认使用 `MemoryAdapter`，默认容量为 99999 条。

### 3.2 方法

| 方法                                | 说明                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------ |
| `set<T>(key, value, ttl?)`          | 写入缓存。`ttl` 支持整数秒（如 `60`）或带单位的整数（如 `"5m"`、`"1h"`）                   |
| `get<T>(key)`                       | 读取缓存，不存在返回 `undefined`                                                           |
| `getOrSet<T>(key, getFn, ttl?)`     | 若 key 有值直接返回；否则加锁后执行 `getFn` 获取并写入缓存后返回                           |
| `del(key)`                          | 删除缓存                                                                                   |
| `clear()`                           | 只清空当前命名空间的缓存，不改变业务锁、加载锁及其等待队列                                 |
| `lock<T>(key, fn, timeoutSeconds?)` | 获取锁后执行 `fn`，结束后自动释放。锁的实现由 Adapter 提供。`timeoutSeconds` 必须为非负有限数，且不能超出运行时定时器范围 |
| `close()`                           | 关闭连接，建议在应用退出前调用                                                             |

### 3.3 TTL 格式

| 格式 | 含义 | 示例         |
| ---- | ---- | ------------ |
| 数字 | 秒   | `60` → 60 秒 |
| `Ns` | 秒   | `"30s"`      |
| `Nm` | 分钟 | `"5m"`       |
| `Nh` | 小时 | `"2h"`       |
| `Nd` | 天   | `"7d"`       |
| `Ny` | 年   | `"1y"`       |

业务 TTL 为非负整数秒。`Cache.set` 和 `Cache.getOrSet` 也接受非负整数加单位的简写，例如 `'1h'` 会换算成 `3600` 秒传给 Adapter。数字和字符串都不接受小数，换算成毫秒后不能超过安全整数范围。

省略 TTL 或写入时指定 `0` 表示不过期；直接调用 Adapter 的 `expire(key, 0)` 则立即删除。

### 3.4 命名空间、锁与升级

锁等待、重试和续约使用运行时定时器，单次延时不能超过 `2,147,483,647` 毫秒。`lock(key, fn)` 使用业务锁，`getOrSet(key, getFn)` 未命中时使用独立的加载锁。可以在业务锁内对同一键调用 `getOrSet`。同键业务锁仍然串行且不可重入；同键并发加载会在拿到加载锁后再次检查缓存。`clear()` 不取消正在执行的加载，加载结束后仍可能写入缓存。

自定义 Adapter 收到的物理键分别为 `{ns}:cache:{key}`、`{ns}:lock:{key}` 和 `{ns}:load:{key}`。`ns` 由原始命名空间依次将 `%` 替换为 `%25`、`:` 替换为 `%3A` 得到，空串和空白按原值保留。`clear(namespace)` 接收**原始命名空间**，只能按转义后的 `{ns}:cache:` 字面前缀清理，不得删除锁或其他键。

从 0.1.6 升级时：

- Redis 中不含 `%`、`:` 的命名空间沿用原缓存键。含这些字符的旧键可能与新键重叠，请先核对并迁移或清理旧数据，或改用全新的命名空间。
- FileAdapter 将缓存文件存入 `<目录>/<命名空间摘要>/cache/`。`lock` 和加载锁只在实例内排队，不写锁文件。旧版扁平缓存不再由 `Cache` 读取或清理，确认归属后再手动移除，不要直接删除共享目录。
- **避免新旧实例同时运行**：加载锁、文件锁及部分命名空间的锁路径已改变，混用时可能无法互斥。先停止旧实例并等待持锁任务结束，再启动新版本。若业务依赖 `lock` 阻止加载，请显式协调这两类操作。

### 3.5 二进制值

`Cache.set`、`getOrSet` 的加载函数和内置 Adapter 的 `set` 只接受 `ArrayBuffer` 作为二进制值。首次加载和缓存命中都返回 `ArrayBuffer`。字符串、数字和普通对象照常使用。

`Buffer` 和 `Uint8Array` 可能只是底层缓冲区的一部分。用 `Uint8Array.from(view).buffer` 复制有效字节，避免直接传 `view.buffer`。`Blob` 可用 `await blob.arrayBuffer()` 转换。

```ts
import { Cache } from '@seepine/cache'
import { FileAdapter } from '@seepine/cache/adapt/file'

const cache = new Cache({ adapter: new FileAdapter('./.cache/files') })
const view = Buffer.from([0, 1, 2, 3]).subarray(1, 3)
await cache.set('bytes', Uint8Array.from(view).buffer)
const bytes = await cache.get<ArrayBuffer>('bytes')
if (bytes) console.log(new Uint8Array(bytes)) // Uint8Array [1, 2]

const load = () => Uint8Array.of(1, 2).buffer
const first = await cache.getOrSet('image', load)
const hit = await cache.getOrSet('image', load)
```

## 四、示例：防止缓存击穿

```ts
import { Cache } from '@seepine/cache'
import { BunRedisAdapter } from '@seepine/cache/adapt/bun'

const cache = new Cache({
  adapter: new BunRedisAdapter(),
  multiLevelEnabled: true,
  multiLevelTtl: 5000, // 一级缓存 TTL，单位毫秒
})

async function getUser(userId: string) {
  // 首次走 DB，之后命中内存缓存，内存过期后走 Adapter 缓存
  return cache.getOrSet(
    `user:${userId}`,
    async () => {
      return await db.user.findById(userId)
    },
    '30s',
  )
}
```

## 五、内置 Adapter

### MemoryAdapter

未传入 Adapter 时默认使用 LRU 内存缓存，最大条目数默认 `99999`。也可以单独构造后传给 `Cache`：

```ts
import { Cache, MemoryAdapter } from '@seepine/cache'

const cache = new Cache({
  adapter: new MemoryAdapter({ maxEntries: 10000, maxPending: 100 }),
})
```

### FileAdapter

FileAdapter 的锁只在同一个 Adapter 实例内互斥，不提供多个进程或多个 FileAdapter 实例之间的分布式锁保证。文件操作队列上限可通过 `new FileAdapter(dir, { maxPending: 100 })` 配置，默认 1000；MemoryAdapter 可用同名选项配置每个锁键的等待上限。

### Bun Redis

基于 Bun 内置的 `Bun.RedisClient`，无需额外依赖。无限等待时，同一适配器上的同键请求先在本地排队，每个回调仍需取得 Redis 锁。若释放时锁已换主，会保留新锁并报告 `lock ownership lost`。`clear` 使用 `SCAN` 分批清理，非原子操作，并发写入的键可能保留。

```ts
import { BunRedisAdapter } from '@seepine/cache/adapt/bun'

// 默认连接 localhost:6379，也支持 REDIS_URL / VALKEY_URL 环境变量
const client = new BunRedisAdapter()

// 或指定地址
const anotherClient = new BunRedisAdapter('redis://localhost:6379')
```

<!-- Refs -->

[npm-version-src]: https://img.shields.io/npm/v/@seepine/cache
[npm-version-href]: https://www.npmjs.com/package/@seepine/cache
[npm-downloads-src]: https://img.shields.io/npm/dm/@seepine/cache
[npm-downloads-href]: https://npmjs.com/package/@seepine/cache
[bundle-src]: https://img.shields.io/bundlephobia/minzip/@seepine/cache
[bundle-href]: https://bundlephobia.com/result?p=@seepine/cache
[license-src]: https://img.shields.io/github/license/seepine/cache.svg
[license-href]: https://github.com/seepine/cache/blob/main/LICENSE
