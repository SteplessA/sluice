# 架构总览

> 英文原文见 [`../../architecture/overview.md`](../../architecture/overview.md)。

## 目标

`sluice` 是面向真实世界软件的通用动作管家。智能体、定时器、命令行或聊天入口描述「希望发生什么」；内核决定可以自动走到哪一步、何时需要人来确认、以及如何记录结果。

内核刻意保持小巧而通用：

- 它谈论的是**主体、委托、实体、动作、提案、许可、预算、归档与运行记录**。
- 聊天平台是耳朵和嘴巴；外部软件是手脚；大语言模型是翻译官与参谋。
- 课表、日历、待办与设备都通过内核之外声明的适配器接入。

## 依赖方向

```text
入口（命令行 / 网页 / 定时器 / 传感器 / IM 桥接）
        │  携带主体身份的事件
        ▼
Sluice  ──► SnapshotStore（内存或单文件 JSON）
   │   ▲        ──► RunArchive（可选的哈希链归档接收端）
   │   └── readEntity()：读取外部实时事实 / execute()：返回查询输出
   ▼
CapabilityProvider 适配器（local-todo 示例、sluice-examples 中的桥接参考适配器，以及未来的日历 / 课表 / 设备适配器）
```

- 核心模块只引用其他核心模块和一小份白名单内的 Node 内置模块。
- 适配器依赖核心类型；核心始终只引用核心模块。
- 领域词汇集中在示例适配器以及 sluice-examples 中的演示与参考适配器等插件文件中，内核核心保持通用。

## 源码模块地图

| 文件 | 职责 |
|---|---|
| `src/ir.ts` | 公开值类型、五种封闭终态、共享再导出 |
| `src/values.ts` | 规范 JSON、实体与作用域校验、深冻结与解耦拷贝工具 |
| `src/sha256.ts` | 纯 TypeScript 实现的 SHA-256 与 HMAC-SHA256 |
| `src/fingerprint.ts` | 完整提案摘要与事件指纹 |
| `src/param-spec.ts` | 标量、有界标量数组与浅层对象参数模式校验 |
| `src/manifest.ts` | 动作清单契约（含 `create` 模式）、严格参数校验、适配器注册表 |
| `src/ledger.ts` | 每日动作预算、免打扰时段、主动通知账本与留存窗口策略 |
| `src/policy.ts` | 默认最小权限策略评估器与安全调用封装 |
| `src/runtime.ts` | 共享运行时视图、作用域访问检查、`IngestResult` 与结果构造 |
| `src/events.ts` | 入口处的事件解耦与信封校验 |
| `src/delegation.ts` | 限时委托（`delegation.grant`、`delegation.revoke`）与查找辅助 |
| `src/chain.ts` | 审计哈希链（`hashRunChain`、`verifyRunChain`）与 `RunArchive` / `MemoryRunArchive` |
| `src/run-log.ts` | 哈希链运行记录构造、留存窗口裁剪与委托可见性判断 |
| `src/execution.ts` | 一次性许可、提案终态脱敏、错误收敛、执行后验证、失败对账 |
| `src/live-read.ts` | 实时实体读取、执行上下文（携带 `delegationId`）、失败对账辅助 |
| `src/authority.ts` | 确认权限规则（实体绑定与创建提案）、提案完整性校验、请求方再授权 |
| `src/action-handler.ts` | 处理 `action.request`：直接执行（含创建与只读查询输出）或生成持久化提案 |
| `src/decision-handler.ts` | 处理 `proposal.decision`：跨重启的确认与拒绝（含委托与创建核验） |
| `src/execution-approval.ts` | 已批准动作的执行与先写意图持久化 |
| `src/observation-handler.ts` | 处理 `observation`：外部事实、委托传感器（`onBehalfOf`）、版本规则、主动打扰控制 |
| `src/snapshot-checks.ts` | 实体、提案、许可、运行记录与账本的逐集合校验辅助 |
| `src/snapshot.ts` | v3 快照模型、深度校验、启动恢复（`recoverExecutingProposals`）、存储错误类型 |
| `src/store.ts` | 内存存储与崩溃安全的单文件 JSON 存储 |
| `src/file-io.ts` | 文件存储共用的文件原语：跨进程租约锁目录、旧协议 `.lock` 兼容、重命名重试与目录 `fsync` |
| `src/kernel.ts` | `Sluice`：串行 `ingest` / `ingestWithOutput`、两阶段持久化、归档冲刷、读视图、账本滚动 |
| `src/index.ts` | 公共出口 |
| `src/adapters/file_store.ts` | 带严格比较并交换的版本化 JSON 记录文件 |
| `src/adapters/reminder_window.ts` | 时间窗口适配器的提醒窗口键辅助 |
| `src/adapters/todo_adapter.ts` | 外部软件示例插件（本地待办，含 `todo.create` 与 `todo.list`） |

示例适配器 `file_store.ts` 与 `reminder_window.ts` 同样列于 `tests/architecture_guards.test.ts` 的 `PLUGIN_FILES`；通用宿主、命令行、Web 控制台、进程外桥接与参考适配器位于 `sluice-examples`。

## 事件流水线

每次 `Sluice.ingest(event)` 或 `Sluice.ingestWithOutput(event)` 都经过同一条流水线，并通过内部写队列串行执行：

1. **解耦与信封校验**（`events.ts`）：调用方持有的对象被拷贝为全新的深冻结纯 JSON；`eventId`、`idempotencyKey`、`occurredAt`、`principal` 等信封字段立即校验。
2. **指纹与幂等**（`fingerprint.ts`、`kernel.ts`）：对事件载荷计算指纹。同一 `(principalId, idempotencyKey)` 且载荷相同，返回 `SILENT / DUPLICATE_IDEMPOTENCY_KEY`；同键不同载荷返回 `BLOCKED / IDEMPOTENCY_KEY_CONFLICT`。
3. **可信时间**（`kernel.ts`）：每个事件只读取一次内核自己的时钟；每日账本单调向前滚动；并按内核时间核对事件时间戳偏差。
4. **处理器分发**（`action-handler.ts`、`decision-handler.ts`、`observation-handler.ts`、`delegation.ts`）：处理器在快照的可变草稿上工作。
5. **提交、裁剪与归档**（`run-log.ts`、`chain.ts`、`kernel.ts`）：正常结果递增 `seq`、追加一条哈希链 `RunRecord`、按 `policy.maxRetainedRuns` 裁剪 `runs`、按 `policy.maxRetainedIdempotencyKeys` 裁剪 `idempotencyRecords`、保存快照，并在快照提交后将已提交的 `ArchivedRunBatch` 冲刷到 `RunArchive`。意图持久化失败则丢弃草稿并返回 `HANDOVER / INTENT_PERSISTENCE_FAILED`；执行期意外异常会将处于 `executing` 的提案转为脱敏 `uncertain` 并返回 `HANDOVER / INTERNAL_ERROR`。
6. **返回**深冻结的 `RunRecord`（`ingest`）或 `{ record, output }`（`ingestWithOutput`）。只读查询的输出以冻结对象直接交给调用方，同时保持运行记录精简。

## 请求生命周期

### 直行路径

只读动作，或低影响、可逆且目标未锁定的动作：

1. 校验动作清单、作用域授权、角色、严格参数（含可选字段、有界数组与浅层对象）与目标实体（`existing` 或 `create` 模式）。
2. 读取实时实体：`create` 模式期望目标尚不存在（已存在返回 `ENTITY_ALREADY_EXISTS`）；`existing` 变更期望目标存在（缺失返回 `ENTITY_NOT_FOUND`）。核对作用域以及实体所有权或有效的限时委托（`Delegation`）。
3. 评估策略（`policy.ts`），同时遵守动作清单自带的确认底线。
4. 若是变更动作：预扣每日动作预算的一个额度，签发并消费一次性许可，先持久化意图（先写后做），再调用适配器。
5. 通过适配器执行，重新读取外部事实完成存在/删除、所有权与版本验证，然后提交哈希链运行记录。只读动作通过 `ingestWithOutput` 返回冻结的查询数据。

### 确认路径

动作清单要求确认、动作不可逆或高影响、或目标实体已锁定：

1. 记录一个 `Proposal`（`redacted: false`），包含执行前快照、期望实体版本、轮次、有效期与完整提案摘要。
2. 返回 `DEFERRED`。重复请求会归并到待确认提案，返回 `PROPOSAL_ALREADY_PENDING`。
3. 稍后（同一进程内或重启之后），获得授权的所有者提交 `proposal.decision` 并带上 `expectedDigest`（实体绑定提案由实体所有者确认；所有者发起的创建提案由该所有者确认；协作者或系统发起的创建提案由作用域覆盖该范围的任意所有者确认）。
4. 内核依次校验作用域访问、确认权限、决定值、摘要格式与匹配、轮次、有效期、存储摘要完整性、清单版本与作用域、参数合法性、请求方授权。
5. 内核重新读取实时实体，核对创建目标尚未存在或已有实体的作用域/所有权/版本，在代为操作他人实体时重新验证活跃委托，再重新运行策略。
6. 若是变更动作：预扣预算、签发并消费许可、先持久化 `executing` 状态、执行、验证，进入终态时自动脱敏（`redacted: true`、`args: {}`、`beforeSnapshot: null`），记录 `executed`、`failed` 或 `uncertain`。只读提案直接执行、脱敏并通过 `ingestWithOutput` 返回查询输出。

## 设计原则

| 原则 | 代码中的体现 |
|---|---|
| 外部软件掌握事实 | 内核只保存投影；每次变更前重读实时状态，变更后再验证 |
| 重要动作由人确认 | 提案跨重启保存；确认时带上人看到的摘要；进入终态后自动脱敏 |
| 显式且限时的委托 | 智能体与传感器通过带有效期、限定作用域、可随时撤销的委托代为行动，并在运行记录中标注 `delegationId` |
| 一次动作，一份许可 | 许可绑定提案、主体、作用域、动作、清单版本、摘要、轮次与有效期 |
| 先落盘意图，再产生效果 | 先保存许可与 `executing` 状态，再调用适配器；中断的运行在重启时恢复为脱敏 `uncertain` 移交人工 |
| 有界且可核验的审计 | 每个事件留下一条哈希链运行记录，终态封闭为五种；超出窗口的批次交给可插拔 `RunArchive` 并支持端到端核验 |
| 欢迎扩展 | 新软件通过 `CapabilityProvider` 接入，新入口发送事件，外部归档实现 `RunArchive` |
