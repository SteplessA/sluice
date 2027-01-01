# 核心概念

> 英文原文见 [`../../architecture/concepts.md`](../../architecture/concepts.md)。

## 主体（Principal）

每个事件背后都有一个明确的主体：

```ts
interface Principal {
  readonly id: string;                // 安全标识，例如 "alice"
  readonly role: 'owner' | 'collaborator' | 'observer' | 'system';
  readonly scopes: readonly string[]; // 例如 ["local:todo"]、["local:*"]、["*"]
}
```

- **owner（所有者）**：拥有实体，确认自己实体的提案，可执行所有已放行的动作。
- **collaborator（协作者）**：在授权范围内协作；发起的动作由实体所有者确认。
- **observer（观察者）**：只读视图与只读动作。
- **system（系统）**：定时器、同步任务等自动化；针对所有者的实体提交提案，并由该所有者确认。

作用域授权匹配精确作用域、`*`，或按整段通配的形式（如 `local:*`）。授权本身必须是结构化的作用域标识，因此「todo 前缀」这类意图通过 `local:todo` 与 `local:*` 的组合来表达。

## 标识符

内核通过 `crypto.randomUUID()` 自己铸造标识符：提案为 `prop_<uuid>`、许可为 `perm_<uuid>`、委托为 `dlg_<uuid>`、运行记录为 `run_<uuid>`。事件标识（`eventId`）与 `idempotencyKey` 由调用方以安全标识提供；`delegation.grant` 事件上的 `delegationId` 不会被读取。

## 实体快照（EntitySnapshot）

外部软件所拥有真实对象的只读投影：

```ts
interface EntitySnapshot {
  readonly ref: EntityRef;      // adapterId + entityType + entityId
  readonly version: number;     // 由外部软件维护的单调版本号
  readonly ownerId: string;
  readonly scope: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly observedAt: string;  // 规范 UTC 时间戳
}
```

快照有两个来源：通过适配器实时读取，以及外部 `observation` 事件上报。它们始终是深冻结副本。

## 动作清单（ActionManifest）

适配器通过清单声明自己的动作：

```ts
interface ActionManifest {
  readonly adapterId: string;
  readonly actionName: string;
  readonly version: string;         // 升级后，旧版本的待确认提案会自动作废
  readonly description: string;
  readonly readOnly: boolean;
  readonly reversibility: 'reversible' | 'compensatable' | 'irreversible';
  readonly impact: 'low' | 'medium' | 'high';
  readonly idempotent: boolean;
  readonly defaultScope: string;
  readonly targetEntity?: {
    readonly entityType: string;
    readonly idParam: string;
    readonly mode?: 'existing' | 'create'; // 默认 'existing'
  };
  readonly params: Readonly<Record<string, ParamFieldSpec>>;
  readonly allowedRoles: readonly PrincipalRole[];
  readonly requiresApproval: boolean;
  readonly verifyMode?: 'present' | 'absent'; // 变更动作需要声明
}
```

- 只读动作直接执行，通过 `ingestWithOutput(event)` 返回冻结的查询数据，跳过确认门槛、许可与动作预算。为定向只读清单声明 `targetEntity` 后，内核会同时校验目标所有权与委托。
- 变更动作声明 `targetEntity` 与 `verifyMode`。默认 `'existing'` 模式要求执行前目标存在；`'create'` 模式要求执行前目标不存在，并配合 `verifyMode: 'present'` 在执行后核验实体已创建。
- 参数校验严格且有界：字段默认必填或显式标记 `optional: true`，支持标量（`string`、`integer`、`number`、`boolean`）、有界标量数组（`maxItems` 为 `0..64`）以及浅层纯对象（`maxProperties` 为 `0..32`，字段值为标量）。未声明的键返回 `UNEXPECTED_ARG`，`__proto__` 等保留键返回 `RESERVED_ARG_KEY`。

## 提案（Proposal）

提案是需要确认动作的持久化记录：

| 字段 | 含义 |
|---|---|
| `requesterRole`、`requesterScopes` | 请求方的角色与作用域授权，在确认时重新核验，并用于创建提案的确认路由。 |
| `proposalDigest` | 覆盖完整提案的摘要：编号、动作契约、主体、角色、授权、作用域、轮次、目标、期望版本、参数、原因、创建时间与过期时间。默认 SHA-256；配置 `integrityKey` 后为 HMAC-SHA256。 |
| `beforeSnapshot` | 请求时的实时实体状态（创建提案为 `null`），在提案未决期间用于所有权、版本与差异核对。 |
| `expectedEntityVersion` | 变更动作的乐观锁。外部软件改动实体后，确认时返回 `STALE_ENTITY_VERSION` 并作废提案；只读提案按当前实时状态回答。 |
| `epoch` | 按 `(主体, 作用域)` 计数的轮次。带 `supersedePending: true` 的新请求通过校验后递增轮次，并作废旧提案。 |
| `expiresAt` | 确认窗口，默认取账本策略或 `policyEvaluator` 的 `ttlMs`，以内核时钟判断。过期在确认到达时判定：在此之前已过期的提案仍保持 `pending`，确认到达后以 `expired` 结案（`BLOCKED / PROPOSAL_EXPIRED`）。 |
| `status` | `pending → executing → executed | failed | uncertain`，或 `rejected | superseded | expired`。 |
| `resolvedAt`、`resolvedBy`、`resolutionNote` | 提案离开 `pending` 时写入：内核时间、作出决定的主体以及一段备注。驳回时存入决定中的 `note`（默认 `'Rejected by human'`）；通过验证的变更存入确认时的 `note`（默认 `'Approved and executed'`）；只读回答存入 `'Read-only action answered'`；作废、过期、完整性与失败路径存入各自的诊断信息。 |
| `redacted` | 在 `pending` 与 `executing` 阶段为 `false`；进入任意终态时自动置为 `true`，清空 `args` 为 `{}` 并将 `beforeSnapshot` 置为 `null`，同时保留 `proposalDigest` 与审计元数据。 |

确认需要获得授权的所有者提供与存储值一致的 `expectedDigest`。执行前内核会根据存储字段重新计算摘要，结果不符时报告 `TAMPERED_PROPOSAL`。

### 确认权限

所有确认者都以 `owner` 角色行事，且作用域授权覆盖提案作用域：

| 提案来源 | 确认者 |
|---|---|
| 实体绑定提案（存在 `beforeSnapshot`） | 该实体的所有者（涵盖所有者自身请求及持有活跃委托的协作者/系统请求） |
| 所有者发起的创建提案（`beforeSnapshot` 为 `null`） | 该请求所有者本人 |
| 协作者或 `system` 发起的创建提案（`beforeSnapshot` 为 `null`） | 作用域授权覆盖提案作用域的任意所有者 |
| 其他组合 | 返回 `APPROVAL_UNAUTHORIZED` |

确认时内核还会检查：请求方角色仍在允许范围内，请求方作用域授权仍覆盖提案作用域；针对他人实体的提案还会重新确认活跃委托依然有效。

## 委托（Delegation）

`Delegation` 表示实体所有者授给另一主体（例如智能体或传感器）的限时、限定作用域、可随时撤销的授权：

```ts
interface Delegation {
  readonly delegationId: string;
  readonly fromOwnerId: string;
  readonly toPrincipalId: string;
  readonly scopes: readonly string[];
  readonly actions: readonly string[]; // 如 ["local-todo.todo.rename"]、["observation"]、["observation.notify"]
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly reason: string;
}
```

- 所有者通过 `delegation.grant` 授出委托（`COMMIT / DELEGATION_GRANTED`），授出的作用域须落在自身授权范围之内，且 `expiresAt` 晚于内核当前时间。授权所有者可随时通过 `delegation.revoke` 撤销（`COMMIT / DELEGATION_REVOKED`）。
- 委托在时间 `at` 生效的条件为 `issuedAt <= at < expiresAt`，且 `revokedAt === null || at < revokedAt`。
- 动作令牌采用 `${adapterId}.${actionName}` 表示清单动作，采用 `observation` 表示代报观察（携带 `onBehalfOf`），采用 `observation.notify` 表示代发主动通知。
- 通过委托执行的运行会在 `RunRecord.delegationId` 中记录溯源，适配器会在 `ActionExecutionContext.delegationId` 中收到该编号，所有者在 `getRunRecords` 与 `getPermits` 中可以看到活跃委托下代为执行的记录与许可。

## 动作许可（ActionPermit）

每次获批准或自动放行的变更只签发一个许可：

```ts
interface ActionPermit {
  readonly permitId: string;
  readonly proposalId: string | null; // 直行动作为 null
  readonly principalId: string;
  readonly scope: string;
  readonly adapterId: string;
  readonly actionName: string;
  readonly manifestVersion: string;
  readonly proposalDigest: string;
  readonly epoch: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}
```

适配器可以调用 `ctx.verifyPermit()` 确认许可归属于本次动作。进程内适配器会收到该回调；进程外（桥接）适配器运行在独立进程中，只收到不透明的 `permitId`，由宿主代理在派发前校验许可并保证只派发一次。已有许可的提案再次确认时返回 `PERMIT_ALREADY_ISSUED`，保持「一份提案、一份许可」。

## 账本（Ledger）

账本按主体记录每日额度与留存策略：

- `maxActionsPerDay`：每个主体每个 UTC 日的变更次数（`ACTION_BUDGET_EXHAUSTED`）。
- `maxProactiveNotificationsPerDay`：每个主体每个 UTC 日的主动通知次数（`INTERRUPTION_BUDGET_EXHAUSTED`）。
- `quietHours`：`{ startHour, endHour, utcOffsetMinutes }` 或 `null`（`QUIET_HOURS`）。
- `defaultProposalTtlMs`：默认确认窗口。
- `maxRetainedRuns`：单份快照内保留的运行记录上限（`1..100_000` 的整数，默认 `10_000`）。
- `maxRetainedIdempotencyKeys`：单份快照内保留的幂等记录上限（`1..100_000` 的整数，默认 `10_000`），与运行记录窗口独立设置。
- 每个主体每日已送达的报告键（`DUPLICATE_REPORT`）。

计数器单调向前滚动：进入新的 UTC 日会清空当日计数；较早的时间戳保持当前计数不变。

## 观察（Observation）

`observation` 事件记录关于实体的外部事实（例如来自同步任务或传感器）：

- `owner`、`collaborator` 与 `system` 角色可以上报观察；`observer` 保持只读。
- 传感器代其他所有者上报时设置 `onBehalfOf: ownerId`，并持有覆盖该作用域与 `'observation'` 动作的活跃委托（带 `proactiveNotify: true` 时还需要 `'observation.notify'`）。主动打扰额度与报告键去重计入被代理的所有者。
- 版本单调：较旧版本返回 `SILENT / STALE_OBSERVATION`；同版本同数据的安静观察返回 `SILENT / NO_STATE_CHANGE`；同版本不同数据返回 `BLOCKED / VERSION_DATA_CONFLICT`。
- `proactiveNotify: true` 时经过打扰账本：放行则 `OBSERVATION_NOTIFIED`，否则以 `QUIET_HOURS` 等 `SILENT` 结果安静延后。重复当前快照的主动重试仍会进入账本且不改写实体，因此被延后的报告键保持未使用，可在下一个开放窗口送达。

## 哈希链运行日志与归档

每条 `RunRecord` 都携带 `prevHash` 与 `recordHash`（对运行记录主体加 `prevHash` 的规范 JSON 计算 SHA-256），将审计轨迹首尾相连：

- `verifyRunChain(runs, expectedPrevHash?)` 逐条重算链节，并按需核对起点锚点（完整日志为 `null`，留存窗口则锚定到已归档批次的 `headHash`）。
- 追加运行记录超出 `policy.maxRetainedRuns` 时，较早的记录打包为冻结的 `ArchivedRunBatch`（`{ trimmedAt, runs, headHash }`）交给配置的 `RunArchive`（内置 `MemoryRunArchive` 供测试与嵌入使用）。

## 五种终态

| 终态 | 含义 |
|---|---|
| `SILENT` | 安静记录：重复事件、免打扰时段、过期观察、额度延后、重复撤销委托 |
| `COMMIT` | 外部状态已改变或读取成功、观察已记录，或委托已授予/撤销 |
| `DEFERRED` | 提案等待人工确认 |
| `HANDOVER` | 移交人工：适配器失败、验证不符、结果不确定、预算耗尽、存储故障 |
| `BLOCKED` | 内核在触碰外部软件之前作出的拒绝：校验、权限、委托、策略或完整性 |
