# 事件参考

> 英文原文见 [`../../reference/events.md`](../../reference/events.md)。

交给 `Sluice.ingest(event)` 或 `Sluice.ingestWithOutput(event)` 的每个输入都是 `KernelEvent`，由共享信封与特定于 `kind` 的主体组成。

`ingest(event)` 返回冻结的 `RunRecord`；`ingestWithOutput(event)` 返回 `{ record, output }`，其中 `output` 携带只读动作或只读提案返回的冻结查询数据（不写入 `RunRecord`，也不持久化），其他事件为 `null`。

## 共享信封

| 字段 | 类型 | 校验规则 |
|---|---|---|
| `kind` | `'action.request' \| 'proposal.decision' \| 'observation' \| 'delegation.grant' \| 'delegation.revoke'` | 其他取值记录为 `BLOCKED / UNKNOWN_EVENT_KIND` |
| `eventId` | 安全标识 | 必填，用于审计轨迹中标识该事件 |
| `idempotencyKey` | 安全标识 | 必填，与 `principal.id` 组成幂等键 |
| `occurredAt` | 规范 UTC 时间戳（`YYYY-MM-DDTHH:mm:ss.sssZ`） | 必填；晚于内核时间 5 分钟以上时返回 `BLOCKED / INVALID_EVENT_TIME` |
| `source` | 非空字符串 | 必填，标明入口（如 `cli`、`timer`、`im-bridge`） |
| `principal` | `{ id, role, scopes }` | 必填，立即校验 |

处理前，内核会把调用方的对象转成全新的深冻结纯 JSON 副本。信封层面的问题会让 `ingest` 返回被拒绝的 Promise（`TypeError` 或 `Error`）；载荷层面的问题则成为明确的运行记录。

## `action.request`

```ts
{
  kind: 'action.request';
  ...
  adapterId: string;          // 已注册的适配器
  actionName: string;         // 清单中的动作名
  args: Record<string, unknown>; // 严格匹配清单参数（含可选、数组与浅层对象字段）
  reason?: string;            // 展示给确认人的原因
  supersedePending?: boolean; // 为 true 表示这条指令替代更早的待确认指令
}
```

- 未知的 `adapterId` / `actionName` → `BLOCKED / UNKNOWN_ACTION`。
- 作用域授权检查 → `BLOCKED / SCOPE_DENIED`；角色检查 → `BLOCKED / ROLE_DENIED`。
- `args` 通过清单严格校验，不通过时返回 `BLOCKED`，代码为 `INVALID_ARGS`、`RESERVED_ARG_KEY`、`UNEXPECTED_ARG`、`MISSING_ARG`、`INVALID_ARG_TYPE`、`ARG_OUT_OF_RANGE`、`ARG_NOT_IN_ENUM`、`INVALID_TARGET_ID` 之一。
- 实时读取目标实体。`mode: 'create'` 的动作期望目标尚不存在（已存在 → `BLOCKED / ENTITY_ALREADY_EXISTS`）；`mode: 'existing'` 的变更动作目标不存在 → `BLOCKED / ENTITY_NOT_FOUND`；实体作用域与清单作用域不同或不在主体的授权范围内 → `BLOCKED / SCOPE_DENIED`；所有者不符时，若主体持有覆盖该实体与动作的活跃 `Delegation` 则可代为执行，否则 → `BLOCKED / ENTITY_OWNER_MISMATCH`；读取错误 → `HANDOVER / UPSTREAM_READ_FAILED` 或 `UPSTREAM_READ_INVALID`。
- `supersedePending: true` 在请求本身通过校验与策略之后，递增 `(主体, 作用域)` 轮次，并作废同一主体在该作用域内较早的待确认提案。
- 策略结果为 `deny` → `BLOCKED`，使用评估器给出的代码。`require_approval` → `DEFERRED` 并创建提案；若已有完全相同的待确认提案，则返回 `DEFERRED / PROPOSAL_ALREADY_PENDING`（已过 `expiresAt` 的提案在确认结案之前仍属待确认，因此仍会归并相同的重复请求）。
- 直行变更依次预留预算、签发并消费许可、落盘意图、执行并验证。
- 只读动作直接执行（`COMMIT / EXECUTED`），跳过确认门槛、许可与预算；其 `data` 通过 `ingestWithOutput` 的 `output` 返回。

## `proposal.decision`

```ts
{
  kind: 'proposal.decision';
  ...
  proposalId: string;
  decision: 'approve' | 'reject';
  expectedDigest?: string; // approve 时需要：随提案展示的 64 位十六进制摘要
  note?: string;
}
```

`note` 是此事件主体中的字段，不属于共享信封。`reject` 时它成为 `PROPOSAL_REJECTED` 的摘要以及提案的 `resolutionNote`。`approve` 时，它在变更动作执行并通过验证后成为提案的 `resolutionNote`（省略时为 `'Approved and executed'`）。只读提案的确认记录 `'Read-only action answered'`，其余结果记录各自的诊断 `resolutionNote`。

确认事件的处理顺序：

1. 提案存在（`BLOCKED / PROPOSAL_NOT_FOUND`），确认者是 `owner` 且作用域覆盖提案作用域（`SCOPE_DENIED`），确认权限成立（`APPROVAL_UNAUTHORIZED`：实体绑定提案由 `beforeSnapshot.ownerId` 确认；所有者发起的创建提案由该所有者确认；协作者或 `system` 发起的创建提案由作用域覆盖者确认）。
2. 提案处于待确认状态；否则返回 `PROPOSAL_ALREADY_RESOLVED` 或 `STALE_EPOCH`（已作废）。
3. 决定值为 `approve` 或 `reject`（`INVALID_DECISION`）；时间戳在内核时间允许偏差内（`INVALID_EVENT_TIME`）。
4. `reject` → `BLOCKED / PROPOSAL_REJECTED`，摘要使用 `note`（省略时为 `'Proposal rejected by human'`）；提案随即脱敏为 `rejected`，`resolutionNote` 取决定中的 `note`（省略时为 `'Rejected by human'`），外部软件保持原样。
5. `approve` 需要提供 `expectedDigest`（`MISSING_CONFIRMATION_DIGEST`），且为 64 位小写十六进制字符（`INVALID_CONFIRMATION_DIGEST`）。
6. 轮次与当前一致（`STALE_EPOCH`）；按内核时间尚未过期（`PROPOSAL_EXPIRED`）。过期判定在接受确认时进行：在确认到达之前，已过期的待确认提案仍保持 `pending`（详见 [`concepts.md`](../architecture/concepts.md) 的 `expiresAt` 说明）。
7. 根据提案字段重算的存储摘要一致（不符时 `TAMPERED_PROPOSAL`，状态变为 `failed`），并等于 `expectedDigest`（不符时 `DIGEST_MISMATCH`，提案保持待确认）。
8. 清单仍处于注册状态（`UNKNOWN_ACTION`）；清单版本与默认作用域未变（`MANIFEST_VERSION_CHANGED` / `MANIFEST_SCOPE_CHANGED`，提案作废）。
9. 参数重新校验；重新推导出的目标引用与原提案一致（否则 `TAMPERED_PROPOSAL`）；请求方角色与作用域仍然获得授权（`ROLE_DENIED`）。
10. 以请求方身份实时读取实体：读取错误 → `HANDOVER`；`mode: 'create'` 的目标已存在 → `BLOCKED / ENTITY_ALREADY_EXISTS`；`existing` 目标的作用域或所有者不符 → `BLOCKED`（`SCOPE_DENIED`、`ENTITY_OWNER_MISMATCH`）；变更提案的版本不符 → `BLOCKED / STALE_ENTITY_VERSION`（作废），只读提案则按当前实时状态回答；目标已消失 → `TARGET_DELETED`（作废）或 `ENTITY_NOT_FOUND`。针对他人实体的提案会重新核对活跃委托依然有效。
11. 该提案尚未拥有许可（已有则 `PERMIT_ALREADY_ISSUED`）。
12. 针对请求方重新评估策略：`deny` → `BLOCKED`，使用评估器代码；`require_approval` 但未触发清单确认下限 → `APPROVAL_INSUFFICIENT`。
13. 只读提案直接执行（`COMMIT / PROPOSAL_EXECUTED`，跳过许可与预算），进入终态后脱敏，`resolutionNote` 为 `'Read-only action answered'`，查询数据通过 `ingestWithOutput` 的 `output` 返回。
14. 变更动作：预算、许可、`executing` 状态、先写意图、执行、验证。提案进入终态时脱敏（`redacted: true`、`args: {}`、`beforeSnapshot: null`）。结果包括 `COMMIT / PROPOSAL_EXECUTED`、`HANDOVER / VERIFICATION_FAILED`、适配器错误码、`HANDOVER / INTENT_PERSISTENCE_FAILED`、`HANDOVER / INTERNAL_ERROR`。执行并通过验证的变更会把确认时的 `note` 存为 `resolutionNote`（省略时为 `'Approved and executed'`）；执行中、失败、结果不确定与验证存疑的提案则记录各自的诊断 `resolutionNote`。

## `delegation.grant`

```ts
{
  kind: 'delegation.grant';
  ...
  toPrincipalId: string;     // 被授予者（与 principal.id 相异）
  scopes: readonly string[]; // 1..64 项作用域授权，不超过授予者自身的授权范围
  actions: readonly string[]; // 1..64 项动作标识，如 "local-todo.todo.rename"、"observation"、"observation.notify"
  expiresAt: string;         // 规范 UTC 时间戳，必须晚于内核当前时间
  reason?: string;           // 提供时必须为非空字符串
}
```

- 授予者需要是 `owner`（否则 `BLOCKED / ROLE_DENIED`）。
- 委托作用域必须落在授予者自身的作用域授权之内（否则 `BLOCKED / SCOPE_DENIED`）。
- 被授予者格式有误、自我委托、作用域或动作标识不合法、`expiresAt` 不在未来或 `reason` 为空白 → `BLOCKED / INVALID_DELEGATION`。
- 通过校验 → `COMMIT / DELEGATION_GRANTED`，携带内核铸造的 `delegationId`（`dlg_` 加 UUID），并以 `issuedAt = 内核当前时间` 写入快照；授予事件本身不提供标识符。

## `delegation.revoke`

```ts
{
  kind: 'delegation.revoke';
  ...
  delegationId: string;      // 由 principal.id 授予的委托
  note?: string;
}
```

- 委托不存在 → `BLOCKED / DELEGATION_NOT_FOUND`。
- 只有授予该委托的所有者（`role === 'owner' && id === fromOwnerId`）可以撤销 → 否则 `BLOCKED / APPROVAL_UNAUTHORIZED`。
- 重复撤销 → `SILENT / DELEGATION_ALREADY_REVOKED`。
- 首次撤销 → `COMMIT / DELEGATION_REVOKED`，记录 `revokedAt = 内核当前时间`。
- `note` 会经过字符串校验并计入事件的幂等指纹；撤销操作把 `revokedAt` 记录在委托上。

## `observation`

```ts
{
  kind: 'observation';
  ...
  ref: EntityRef;
  observedVersion: number;   // 非负整数
  ownerId: string;           // 与 principal.id 一致，或主体持有覆盖该所有者的有效委托
  scope: string;
  data: Record<string, unknown>;
  evidenceId: string;        // 非空，标明事实来源
  proactiveNotify?: boolean;
  reportKey?: string;        // 在一天内对已送达的报告去重
  onBehalfOf?: string;       // 传感器代其他所有者上报时设置
}
```

- `owner`、`collaborator`、`system` 角色可以上报观察；`observer` 返回 `BLOCKED / ROLE_DENIED`。
- 字段格式有误 → `BLOCKED / INVALID_OBSERVATION`、`INVALID_OBSERVATION_DATA`、`INVALID_VERSION`、`MISSING_EVIDENCE`。
- 所有权：`ownerId !== principal.id` 时，主体需要设置 `onBehalfOf: ownerId` 并持有覆盖该所有者、该作用域与动作 `'observation'` 的活跃委托（带 `proactiveNotify: true` 时还需要 `'observation.notify'`）；否则返回 `ENTITY_OWNER_MISMATCH` 或委托校验对应的 `BLOCKED` 代码。更改已有实体的所有者或作用域 → `ENTITY_OWNERSHIP_CONFLICT`。
- 版本规则：较旧 → `SILENT / STALE_OBSERVATION`；版本相同且数据相同的安静观察 → `SILENT / NO_STATE_CHANGE`；版本相同但数据不同 → `BLOCKED / VERSION_DATA_CONFLICT`；较新 → 记录。
- 带 `proactiveNotify` 时：打扰账本放行则 `COMMIT / OBSERVATION_NOTIFIED`；否则以 `SILENT` 返回 `QUIET_HOURS`、`DUPLICATE_REPORT` 或 `INTERRUPTION_BUDGET_EXHAUSTED`。无论通知是否送达，观察都会记录；重复当前快照的主动重试由同一账本判定，不改写实体。代为上报时，主动打扰额度与报告键去重计入被代理的所有者。

## 幂等

| 情况 | 结果 |
|---|---|
| 同一 `(principalId, idempotencyKey)`，载荷相同 | `SILENT / DUPLICATE_IDEMPOTENCY_KEY` |
| 同一 `(principalId, idempotencyKey)`，载荷不同 | `BLOCKED / IDEMPOTENCY_KEY_CONFLICT` |
| 并发的 `ingest` 调用 | 通过内核写队列串行处理；运行记录的 `seq` 连续递增 |

## RunRecord

```ts
interface RunRecord {
  readonly seq: number;
  readonly runId: string;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly principalId: string;
  readonly scope: string;
  readonly terminal: 'SILENT' | 'COMMIT' | 'DEFERRED' | 'HANDOVER' | 'BLOCKED';
  readonly code: string;
  readonly summary: string;
  readonly proposalId: string | null;
  readonly permitId: string | null;
  readonly delegationId: string | null; // 通过限时委托代为执行时记录其编号
  readonly entityRef: EntityRef | null;
  readonly beforeVersion: number | null;
  readonly afterVersion: number | null;
  readonly verification: VerificationResult | null;
  readonly evidenceIds: readonly string[];
  readonly prevHash: string | null;     // 前一条运行记录的 recordHash；首条为 null
  readonly recordHash: string;          // 对运行记录主体加 prevHash 的规范 JSON 计算 SHA-256
}
```
