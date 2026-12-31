# 快速开始

> 英文原文见 [`../../guides/quick-start.md`](../../guides/quick-start.md)。

## 环境要求

- Node.js 22 或更高版本
- pnpm（仓库通过 `packageManager` 固定为 `pnpm@11.21.0`）

## 常用命令

```bash
pnpm install
pnpm verify   # 类型检查 -> 测试类型检查 -> 构建 -> 全部测试套件
```

| 脚本 | 作用 |
|---|---|
| `pnpm typecheck` | 检查 `src/` 的 TypeScript 类型 |
| `pnpm typecheck:tests` | 检查 `tests/` 与 `vitest.config.ts` 的类型 |
| `pnpm build` | 输出 `dist/`，包含声明文件与 source map |
| `pnpm test` | 运行 Vitest：架构不变量，以及内核与示例适配器测试套件 |

演示与宿主入口——命令行、本地回环 Web 控制台、定时器、适配器桥接与桥接参考适配器——位于 [`sluice-examples`](https://github.com/SteplessA/sluice-examples)，以本包为依赖运行。

## 嵌入内核

```ts
import {
  MemoryRunArchive,
  SingleFileJsonStore,
  Sluice,
  type Principal,
} from '@steplessa/sluice';
import { LocalTodoAdapter } from '@steplessa/sluice/adapters/todo_adapter';

const alice: Principal = { id: 'alice', role: 'owner', scopes: ['local:todo'] };
const todo = new LocalTodoAdapter([
  { id: 'todo-1', ownerId: 'alice', title: 'Write plan', done: false, locked: false, completedAt: null },
]);

const kernel = await Sluice.create({
  store: new SingleFileJsonStore('./data/kernel.snapshot.json'), // 可选；默认为内存存储
  providers: [todo],
  archive: new MemoryRunArchive(),                              // 可选；接收超出留存窗口的哈希链运行记录
  // clock: () => new Date().toISOString(),                       // 可选；默认为系统时钟
  // policy: { maxActionsPerDay: 200, maxRetainedRuns: 10_000, maxRetainedIdempotencyKeys: 10_000, quietHours: { startHour: 22, endHour: 8 } },
  // integrityKey: process.env.KERNEL_INTEGRITY_KEY,              // 可选 HMAC 密钥（16 个字符以上）
});

// 1. 需要确认的请求返回 DEFERRED 与 proposalId。
const deferred = await kernel.ingest({
  kind: 'action.request',
  eventId: 'evt-1',
  idempotencyKey: 'idem-1',
  occurredAt: '2026-01-10T09:00:00.000Z',
  source: 'cli',
  principal: alice,
  adapterId: 'local-todo',
  actionName: 'todo.delete',
  args: { id: 'todo-1' },
  reason: 'User asked to remove the item',
});

// 2. 所有者查看待确认提案及其摘要。
const pending = kernel.getPendingProposals(alice);
const digest = pending[0]!.proposalDigest;

// 3. 确认事件带上这串摘要。
const committed = await kernel.ingest({
  kind: 'proposal.decision',
  eventId: 'evt-2',
  idempotencyKey: 'idem-2',
  occurredAt: '2026-01-10T09:05:00.000Z',
  source: 'cli',
  principal: alice,
  proposalId: deferred.proposalId!,
  decision: 'approve',
  expectedDigest: digest,
});
// committed.terminal === 'COMMIT' 且 committed.code === 'PROPOSAL_EXECUTED'

// 4. 只读查询通过 ingestWithOutput 直接取回冻结的查询结果。
const query = await kernel.ingestWithOutput({
  kind: 'action.request',
  eventId: 'evt-3',
  idempotencyKey: 'idem-3',
  occurredAt: '2026-01-10T09:06:00.000Z',
  source: 'cli',
  principal: alice,
  adapterId: 'local-todo',
  actionName: 'todo.list',
  args: {},
});
// query.record.terminal === 'COMMIT'，query.output 为冻结的查询数据
```

示例时间戳位于过去。内核只在 `occurredAt` 晚于内核时间 5 分钟以上时返回 `INVALID_EVENT_TIME`；提案是否过期按确认到达时的内核时间判断。详见 [`../reference/events.md`](../reference/events.md)。

## 配置项

`Sluice.create(options)` 接受：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `store` | `new MemorySnapshotStore()` | 任何实现 `{ load(), save(snapshot) }` 的存储 |
| `providers` | `[]` | 创建时注册的能力适配器 |
| `archive` | 无 | 实现 `RunArchive` 的归档接收端，接收超出 `maxRetainedRuns` 的哈希链运行记录批次 |
| `clock` | `() => new Date().toISOString()` | 返回规范 UTC 时间；每个事件读取一次 |
| `policy` | `DEFAULT_LEDGER_POLICY` | 与默认值合并的局部覆盖，并经过校验（含 `maxRetainedRuns` 与 `maxRetainedIdempotencyKeys`） |
| `policyEvaluator` | `defaultPolicyEvaluator` | 同步函数 `(ctx) => PolicyDecision` |
| `integrityKey` | 无 | 16 个字符以上的密钥，启用 HMAC 提案摘要 |

## 读视图

| 方法 | 返回 |
|---|---|
| `listManifests()` | 已注册动作清单的冻结列表 |
| `getSnapshot(principal)` | 该主体可见的实体投影（冻结副本） |
| `getPendingProposals(principal)` | 该主体发起、目标实体归其所有，或（对创建提案）作用域覆盖提案范围的待确认提案（冻结副本）；已过 `expiresAt` 的提案在确认到达并以 `expired` 结案之前仍会列出 |
| `getRunRecords(principal)` | 作用域与所有者匹配该主体的运行记录，以及该主体活跃委托下代为执行的记录（冻结副本） |
| `getPermits(principal)` | 该主体在其作用域内的许可，以及其活跃委托下代为执行的许可（冻结副本） |

所有读视图都是深冻结副本：对它们的修改在内核状态中不生效，在严格模式下会直接抛出异常。
