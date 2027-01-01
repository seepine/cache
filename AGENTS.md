# AGENTS.md

## 项目概述

`@seepine/cache` 是一个轻量级 TypeScript 缓存库，发布到 npm。支持：

- 纯内存缓存（基于 LRU Cache）
- 通过 Adapter 接入外部缓存（如 Redis）
- 内存 + 外部多级缓存
- 分布式锁（无 Adapter 时自动退化为进程内锁）

## 目录结构

```
src/
  index.ts              # 主入口，Cache 类实现
  near-cache.ts         # 一级 LRU 与并发回填控制
  types.ts              # 类型定义（CacheAdapter 抽象类、配置类型、TtlValue 等）
  utils.ts              # 工具函数（sleep、genRandomInteger、parseTtlSecond、TTL 校验等）
  lock.ts               # 本地锁与分布式锁通用流程
  lock.test.ts          # 锁逻辑单元测试
  index.test.ts         # Cache 类单元测试
  index.adapter.test.ts # Adapter 模式集成测试
  utils.test.ts         # 工具函数单元测试
  adapt/
    bun.ts              # Bun Redis 适配器（BunRedisAdapter）
    bun.test.ts         # Bun 适配器测试（需 Bun 运行时，vitest 默认排除）
    memory.ts           # 进程内缓存适配器（MemoryAdapter）
    memory.test.ts      # MemoryAdapter 测试
    file.ts             # 文件适配器（FileAdapter）
    file.test.ts        # FileAdapter 测试
```

## 技术栈

- **语言**：TypeScript（strict 模式）
- **运行时**：Node.js >= 22，部分适配器依赖 Bun
- **构建**：tsdown（输出 ESM + CJS）
- **测试**：vitest（globals 模式，覆盖率用 v8）
- **格式化**：prettier（无分号、单引号）
- **版本发布**：commit-and-tag-version

## 常用命令

> 使用npm，而不是pnpm、yarn

| 命令                 | 说明                             |
| -------------------- | -------------------------------- |
| `npm run build`      | 构建产物到 dist/                 |
| `npm run tsc`        | TypeScript 类型检查（不输出）    |
| `npm run test`       | 运行所有测试（排除 bun.test.ts） |
| `npm run test:watch` | 测试监听模式                     |
| `npm run coverage`   | 运行测试并生成覆盖率报告         |
| `npm run format`     | 用 prettier 格式化 src/          |

## 编码规范

- **无分号**，使用**单引号**，缩进 **2 空格**
- 箭头函数参数始终加括号 `(x) => ...`
- 使用 `type` 关键字导入类型：`import type { ... } from '...'`
- 注释和文档使用**中文**
- 函数、类方法使用 JSDoc 风格注释
- 异步操作统一使用 `async/await`
- 导出使用 `export class` / `export function` / `export type`，入口文件通过 `export * from './types'` 重导出

## 架构要点

### Cache 类（src/index.ts）

- 未传 Adapter 时使用 `MemoryAdapter`；提供 Adapter 时由它负责缓存存储。
- `multiLevelEnabled` 开启时，增加默认 999 条、TTL 5 秒的短期 LRU 热点缓存。
- `getOrSet` 内部使用加载锁防止缓存击穿。
- 物理键：`{ns}:cache:{key}`（缓存）、`{ns}:lock:{key}`（业务锁）、`{ns}:load:{key}`（加载锁）。
- `ns` 是经 `encodeNamespace` 转义的命名空间。`clear(namespace)` 接收原始命名空间，只清理转义后的 `{ns}:cache:` 前缀，详见 [README §3.4](README.md#34-命名空间锁与升级)。

### CacheAdapter 抽象类（src/types.ts）

- `CacheAdapter` 需实现：`set`、`lock`、`get`、`del`、`expire`、`clear`、`close`；锁获取、续约、释放和后端原子操作由 Adapter 负责。
- 值的序列化/反序列化由 Adapter 自行处理：MemoryAdapter 直接保存值，FileAdapter 保存 JSON 或 ArrayBuffer，BunRedisAdapter 使用 `JSON.stringify` / `JSON.parse`。
- 二进制值只支持 `ArrayBuffer`。`Cache.set`、`getOrSet` 的加载结果和内置 Adapter 的 `set` 使用同一约定，不自动转换 `Buffer`、视图或 `Blob`。

### 锁实现（src/lock.ts）

- `LocalLock` 负责进程内同键排队、超时和任务交接。
- `runDistributedLock` 负责分布式锁的获取、看门狗续约、释放和异常聚合；具体后端原子操作由 Adapter 提供。

### 锁队列

- `MemoryAdapter` 和 FileAdapter 的队列上限默认为 1000；可通过各自构造选项 `maxPending` 配置。

### TTL 格式

- 业务 TTL 统一用非负整数秒，不接受小数。`set` 省略 TTL 或传 `0` 表示不过期，Adapter 的 `expire(key, 0)` 表示立即删除。
- `Cache.set` 和 `Cache.getOrSet` 也接受非负整数加 `y`、`d`、`h`、`m`、`s` 的简写（如 `1h`），换算为数字秒再传给 Adapter。一级缓存的 `multiLevelTtl` 仍以毫秒计。

## 测试说明

- Vitest 默认排除 `src/adapt/bun.test.ts`。运行 `bun test src/adapt/bun.test.ts` 前，需将 `CACHE_TEST_REDIS_URL` 设为测试用 Redis 地址，否则整组测试都会跳过。
- 仅在可销毁的独立测试库上设置 `CACHE_TEST_REDIS_ALLOW_CLEAR_ALL=1`，以运行空串和空格命名空间的清理用例。
- 覆盖率同样排除 `src/adapt/bun.ts`
- 测试用例编写参考已有文件，尽量通俗简单，不要过度封装

## 新增 Adapter 指南

1. 在 `src/adapt/` 下创建新文件（如 `ioredis.ts`）
2. 实现 `CacheAdapter` 抽象类的所有方法
3. 在 `tsdown.config.ts` 的 `entry` 中添加入口
4. 编写对应测试文件

## 注意

每次新增或修改代码，应按照以下步骤进行：

- 使用 `.agents/skills/code-simplifier/SKILL.md` 这个 code-simplifier skill 对代码进行简化。
- 使用 `npm run tsc` 对代码进行类型检查，确保符合项目的类型规范。
- 使用 `npm run format` 对代码进行格式化，确保符合项目的代码规范。
- 使用 `npm run test` 对代码进行测试，确保通过测试用例。
