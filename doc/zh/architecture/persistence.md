# 持久化、完整性与恢复

> 英文原文见 [`../../architecture/persistence.md`](../../architecture/persistence.md)。

## 快照模型

内核维护唯一一份可变快照（`KernelSnapshot`，结构版本 3）：

```ts
interface KernelSnapshot {
  readonly schemaVersion: 3;
  revision: number;                 // 每次成功提交恰好加 1
  seq: number;                      // 运行记录序号
  epochs: Record<string, number>;   // "<principalId>::<scope>" -> 轮次
  entities: Record<string, EntitySnapshot>; // "<adapterId>::<entityType>::<entityId>"
  proposals: Proposal[];
  permits: ActionPermit[];
  delegations: Delegation[];        // 所有者授出的限时委托
  runs: RunRecord[];                // 受 policy.maxRetainedRuns 限制（硬上限 MAX_SNAPSHOT_RUNS = 100_000）
  idempotencyRecords: IdempotencyRecord[];
  ledger: LedgerCounters;
}
```

`validateSnapshot` 在加载时对每个集合做深度校验：安全标识、时间戳、作用域、枚举值、摘要格式、委托行不变量（授予者与被授予者相异、作用域授权与动作标识规范、`expiresAt > issuedAt`、`delegationId` 唯一）、提案脱敏不变量、运行记录哈希格式（`prevHash` 为 `null` 或 64 位十六进制、`recordHash` 为 64 位十六进制）、幂等键对唯一、实体键对齐以及账本结构。任何一项不符都会抛出 `StorageCorruptionError`。

## 存储实现

| 实现 | 行为 |
|---|---|
| `MemorySnapshotStore` | 在内存中保存一份已校验快照，每次加载都返回全新拷贝。 |
| `SingleFileJsonStore` | 崩溃安全的单文件 JSON 存储，用于内核快照。 |
| `JsonRecordFile`（`adapters/file_store.ts`） | 带版本校验的 JSON 记录文件，供落盘的示例适配器使用，共用同一租约锁与原子替换。 |

`SingleFileJsonStore` 提供：

1. **进程内排队**：写入逐条执行。
2. **租约锁目录**（`<file>.lock.d/<n>.<token>/`，以独占 `mkdir` 创建）——`SingleFileJsonStore` 与 `JsonRecordFile` 共用同一份锁实现（`src/file-io.ts`）：每个写入者拥有以令牌命名的槽位目录，写入期间续期，并在提交重命名前复核持有权；下一代编号排在所有过期槽位之后，因此同时接管过期锁的写入者会落在同一代编号上，由校验决定认领归属：只有自己的槽位未过期且不存在其他未过期槽位时认领才成立，过期槽位仅由通过校验的持有者清理，清理失败时接管以 `StorageConflictError` 中止，释放时只移除写入者自己的槽位。续期先记录时间戳，再做持有权校验，遇到竞争者的短暂槽位会等待其消失；一旦失去认领，续期永久停止。旧协议的 `<file>.lock` 在进入锁时和提交前复核时各检查一次；旧协议写入者若在这两次检查之间完成整个读取与提交，就不在租约的保护范围内，因此不建议让旧协议与租约写入者共用同一个快照文件。锁在 30 秒后视为过期，最多等待 3 秒，代次达到上限时拒绝新的认领。仍依赖有界调度：宿主在提交重命名前停顿超过 30 秒仍可能被接管，因此租约对这类停顿不构成绝对栅栏保证；写入者若在创建槽位之后、释放之前中止，会留下一个未过期的槽位，其他写入者需要等到它过期。
3. **版本递增校验**：写入的 `revision` 必须恰好比磁盘大 1；滞后的写入者收到 `StorageConflictError`。
4. **原子替换**：写入临时文件、`fsync`、重命名覆盖目标（Windows 下对瞬时共享锁重试，仍失败则报告 `StorageConflictError` 且保留上一份快照）、出错时清理临时文件，并尽力对目录执行 `fsync`。

损坏的快照文件在磁盘上原样保留：加载时抛出 `StorageCorruptionError`，文件完整交给人工处理，恢复过程清晰可见、可以自主决定。

## 两阶段持久化与恢复

变更动作遵循「先写意图，再做动作」的顺序：

1. 处理器准备草稿：预扣预算、签发许可；已批准的提案状态改为 `executing`。
2. `persistIntent(draft)` 校验草稿、递增 `revision` 并保存。成功后内核将已落盘的快照作为当前视图，并把该版本号之前已提交的归档批次冲刷到归档接收端。
3. 适配器执行动作。
4. 最终保存：追加哈希链运行记录，并写入提案的最终状态，随后冲刷该版本号之前已提交的归档批次。

存储故障或中断时的表现：

| 失败位置 | 内核行为 |
|---|---|
| 意图保存失败（`INTENT_PERSISTENCE_FAILED`） | 丢弃草稿，外部软件保持原样，返回 `HANDOVER / INTENT_PERSISTENCE_FAILED`；稍后重试从上一份已提交快照开始。 |
| 最终保存失败 | `ingest` 以 `StorageWriteError` 拒绝，并丢弃该版本尚未提交的归档批次。重启加载时，`recoverExecutingProposals` 将磁盘中处于 `executing` 的提案转为脱敏 `uncertain` 记录；后续对该提案的确认返回 `HANDOVER / PROPOSAL_ALREADY_RESOLVED`（状态为 `uncertain`），已消费的许可保证单次执行。 |
| 执行期意外异常 | 错误收敛逻辑将处于 `executing` 的提案转为脱敏 `uncertain`，并返回带提案与实体引用的 `HANDOVER / INTERNAL_ERROR`。 |

## 提案载荷脱敏

提案仅在活跃期间保留确认所需的上下文（`args` 与 `beforeSnapshot`）：

- 在 `pending` 或 `executing` 状态下，`redacted` 为 `false`，便于确认展示与乐观锁核验。
- 一旦进入终态（`executed`、`rejected`、`expired`、`superseded`、`failed`、`uncertain`），`replaceProposal` 自动设置 `redacted: true`、`args: {}`、`beforeSnapshot: null`。
- 审计字段（`id`、`principalId`、`adapterId`、`actionName`、`targetRef`、`proposalDigest`、`resolvedAt`、`resolvedBy`、`resolutionNote`）完整保留，`validateSnapshot` 在加载时校验这一不变量。

## 留存窗口、归档接口与哈希链

活跃快照保持有界大小，同时维持端到端的审计可核验性：

- `LedgerPolicy.maxRetainedRuns`（`1..100_000` 的整数，默认 `10_000`）约束快照内保留的 `runs` 条数；`LedgerPolicy.maxRetainedIdempotencyKeys`（相同取值范围与默认值）独立约束 `idempotencyRecords` 条数。
- 每条 `RunRecord` 携带 `prevHash` 与 `recordHash`（对运行记录主体加 `prevHash` 的规范 JSON 计算 `sha256Canonical`）。`verifyRunChain(runs, expectedPrevHash?)` 逐条重算链节，并按需将首条记录锚定到 `null`（完整日志）或上一归档批次的 `headHash`。
- 超出留存窗口的运行记录由 `trimRetention` 打包成冻结的 `ArchivedRunBatch`（`{ trimmedAt, runs, headHash }`），与草稿的下一个 `revision` 绑定入队，仅在快照保存成功后才冲刷给 `SluiceOptions.archive.append(batch)`。
- 若归档写入抛出异常，该批次保留在队列头部，在下次快照成功提交时按顺序重试。内置的 `MemoryRunArchive` 提供冻结的内存归档，支持 `listBatches()` 与 `listRuns()`。

## 外部锚定

默认的本地宿主装配位于 `sluice-examples`：`FileRunArchive` 把归档批次存放在快照旁边，未设置 `SLUICE_INTEGRITY_KEY` 时宿主会生成 `<dataDir>/integrity.key`。快照、归档与密钥因此处于同一个数据目录信任域内。这一装配能防止意外损坏和随意改动；如果要在宿主被攻陷时仍保留篡改证据，就需要把哈希链锚定到该信任域之外。

这里涉及两种不同的保护：

- `integrityKey` 为 HMAC-SHA256 提案摘要（`computeProposalDigest`）提供密钥，把确认内容与秘密绑定。请把它放在数据目录之外（例如受保护的环境变量），这样改写快照的一方无法伪造摘要。
- 运行记录哈希链（`prevHash` / `recordHash`）是未加钥的 SHA-256：只有当读者掌握写入方无法改写的锚点时，它才能揭示改动。`ArchivedRunBatch.headHash` 正是留存窗口的锚点，`verifyRunChain(runs, expectedPrevHash)` 负责校验这一链接。

需要异地锚定时，实现 `RunArchive` 并以 `SluiceOptions.archive` 传入：

```ts
interface RunArchive {
  append(batch: ArchivedRunBatch): Promise<void> | void;
}

interface ArchivedRunBatch {
  readonly trimmedAt: string;
  readonly runs: readonly RunRecord[]; // 由旧到新，每条带 prevHash 与 recordHash
  readonly headHash: string | null;    // 最新一条归档运行记录的 recordHash
}
```

`append` 只在裁剪该批次的快照保存成功之后收到批次。若 `append` 抛出异常，该批次留在队列头部，并在下次快照成功提交时按顺序重试。外部接收端可以把批次送入只追加存储、把 `headHash` 发布到透明日志，或用保存在宿主之外的密钥对批次头签名；内核把接收端视为可信锚点，存储格式由接收端自行决定。

校验时从锚点向内回溯历史：用 `verifyRunChain(batch.runs, previousBatch.headHash ?? null)` 逐批校验归档批次，再用 `verifyRunChain(snapshot.runs, lastArchivedBatch.headHash ?? null)` 校验快照中保留的窗口。

## 提案完整性摘要

`computeProposalDigest` 对以下所有与安全相关的提案字段的规范 JSON 计算摘要：

`proposalId, adapterId, actionName, manifestVersion, principalId, requesterRole, requesterScopes, scope, epoch, targetRef, expectedEntityVersion, args, reason, createdAt, expiresAt`

- 默认：SHA-256（`sha256.ts` 为纯 TypeScript 实现，零运行时依赖）。
- 配置 `integrityKey`（至少 16 个字符）：HMAC-SHA256，把摘要与内核密钥绑定。

摘要保存在 `Proposal.proposalDigest`。人工确认时，`expectedDigest` 同时核对三件事：与人看到的摘要一致、与存储字段重算的摘要一致、与磁盘内容未被篡改一致。

## 幂等

- 幂等记录以 `(principalId, idempotencyKey)` 为键，按 `policy.maxRetainedIdempotencyKeys` 独立裁剪，与运行记录窗口无关。
- 每条记录保存事件载荷的指纹。
- 载荷相同 → `SILENT / DUPLICATE_IDEMPOTENCY_KEY`。
- 同键不同载荷 → `BLOCKED / IDEMPOTENCY_KEY_CONFLICT`。
- 事件通过每个内核的写队列串行处理，并发的 `ingest` 调用按顺序逐个提交。
