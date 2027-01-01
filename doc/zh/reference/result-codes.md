# 结果码参考

> 英文原文见 [`../../reference/result-codes.md`](../../reference/result-codes.md)。

每条 `RunRecord` 携带一个终态和一个 `code`。本页按终态分组列出全部结果码。

## SILENT

| 结果码 | 触发场景 |
|---|---|
| `DUPLICATE_IDEMPOTENCY_KEY` | 同一 `(principalId, idempotencyKey)` 与相同载荷此前已经处理过 |
| `NO_STATE_CHANGE` | 安静观察重复了当前版本且数据完全相同 |
| `STALE_OBSERVATION` | 观察携带的版本比已存快照更旧 |
| `QUIET_HOURS` | 主动通知落在免打扰时段内；事实照常记录 |
| `DUPLICATE_REPORT` | `reportKey` 当天已经送达过 |
| `INTERRUPTION_BUDGET_EXHAUSTED` | 达到每日主动通知上限 |
| `DELEGATION_ALREADY_REVOKED` | 对已撤销的委托再次发起 `delegation.revoke` |

## COMMIT

| 结果码 | 触发场景 |
|---|---|
| `EXECUTED` | 直行动作已执行（只读查询或自动放行的变更，含 `mode: 'create'` 创建） |
| `PROPOSAL_EXECUTED` | 已确认的提案执行并通过验证（或只读提案已作答） |
| `OBSERVATION_RECORDED` | 观察已安静记录 |
| `OBSERVATION_NOTIFIED` | 观察已记录，且通知窗口处于开放状态 |
| `DELEGATION_GRANTED` | 所有者授出的限时委托已通过校验并写入快照 |
| `DELEGATION_REVOKED` | 委托已被授予者撤销 |

## DEFERRED

| 结果码 | 触发场景 |
|---|---|
| `MANIFEST_REQUIRES_APPROVAL` | 清单声明 `requiresApproval: true` |
| `IRREVERSIBLE_ACTION` | 清单的可逆性为 `irreversible` |
| `HIGH_IMPACT_ACTION` | 清单的影响级别为 `high` |
| `LOCKED_ENTITY` | 目标实体报告 `locked: true` |
| `PROPOSAL_ALREADY_PENDING` | 已有完全相同的待确认提案；返回既有 `proposalId`（含已过 `expiresAt` 但仍处于待确认状态的提案） |
| 自定义 | 已配置的 `policyEvaluator` 返回的任何 `require_approval` 结果，附带其代码与原因 |

## HANDOVER

| 结果码 | 触发场景 |
|---|---|
| `UPSTREAM_READ_FAILED` | 适配器读取在请求或确认阶段抛出异常 |
| `UPSTREAM_READ_INVALID` | 适配器读取返回的快照格式有误，或 `ref` 不匹配 |
| `ADAPTER_THREW` | 适配器 `execute` 抛出异常 |
| `ADAPTER_INVALID_RESULT` | 适配器 `execute` 返回的结果格式有误 |
| `EXECUTION_FAILED` | 适配器婉拒且未给出具体代码 |
| `EXECUTION_UNCERTAIN` | 直行动作失败，且核对发现外部状态已变化 |
| `VERIFICATION_FAILED` | 执行后的状态与清单契约不符 |
| `INTENT_PERSISTENCE_FAILED` | 意图落盘失败；草稿已丢弃，外部软件保持原样 |
| `ACTION_BUDGET_EXHAUSTED` | 该主体已达到每日动作额度 |
| `INTERNAL_ERROR` | 内核出现意外错误；处于 `executing` 的提案转为脱敏 `uncertain`，返回带提案与实体引用 |
| 适配器代码 | 适配器返回的任何 `errorCode`，例如 `TODO_LOCKED`、`TODO_NOT_FOUND`、`TODO_ALREADY_EXISTS`、`TODO_OWNER_MISMATCH`、`TODO_VERSION_CONFLICT`、`COURSE_VERSION_CONFLICT`、`COURSE_STORAGE_CONFLICT`、`TODO_STORAGE_CONFLICT`、`MISSING_PERMIT` |

## BLOCKED

### 信封与路由

| 结果码 | 触发场景 |
|---|---|
| `UNKNOWN_EVENT_KIND` | 事件 `kind` 不在五种受支持的类型之内 |
| `INVALID_EVENT` | 事件载荷无法计算指纹（例如非纯 JSON） |
| `INVALID_EVENT_TIME` | 事件时间戳比内核时间超前 5 分钟以上 |
| `IDEMPOTENCY_KEY_CONFLICT` | 同一幂等键被用于不同载荷 |
| `UNKNOWN_ACTION` | 适配器或动作尚未注册 |

### 权限、委托与目标

| 结果码 | 触发场景 |
|---|---|
| `SCOPE_DENIED` | 主体的授权覆盖的是其他作用域，实体作用域与清单作用域不同，或委托作用域超出授予者的授权 |
| `ROLE_DENIED` | 主体角色不在 `allowedRoles` 内，或请求方角色在确认前发生变化 |
| `ENTITY_NOT_FOUND` | `mode: 'existing'` 的目标实体不存在 |
| `ENTITY_ALREADY_EXISTS` | `mode: 'create'` 的目标实体在请求或确认前已存在 |
| `ENTITY_OWNER_MISMATCH` | 主体或观察的所有者与实体所有者不一致，且没有生效的委托 |
| `ENTITY_OWNERSHIP_CONFLICT` | 观察试图更改已有实体的所有者或作用域 |
| `APPROVAL_UNAUTHORIZED` | 确认者不是该提案授权的所有者，或撤销者不是委托的授予者 |
| `APPROVAL_INSUFFICIENT` | 策略要求确认，但清单确认下限未被触发 |
| `INVALID_DELEGATION` | 委托参数格式有误、自授、过期时间不在未来或超出授予者授权范围 |
| `DELEGATION_NOT_FOUND` | `delegation.revoke` 引用了未知的委托编号 |

### 参数校验

| 结果码 | 触发场景 |
|---|---|
| `INVALID_ARGS` | `args` 不是纯 JSON 对象 |
| `RESERVED_ARG_KEY` | 参数使用了保留的对象键 |
| `UNEXPECTED_ARG` | 参数键未在清单中声明 |
| `MISSING_ARG` | 缺少声明过的参数 |
| `INVALID_ARG_TYPE` | 值的类型与清单不符 |
| `ARG_OUT_OF_RANGE` | 值超出声明的范围 |
| `ARG_NOT_IN_ENUM` | 值不在声明的枚举内 |
| `INVALID_TARGET_ID` | 目标标识参数缺失或不符合安全格式 |

### 策略

| 结果码 | 触发场景 |
|---|---|
| `POLICY_EVALUATOR_ERROR` | 策略评估器抛出异常 |
| `POLICY_INVALID_DECISION` | 评估器返回了不支持的结构或 Promise |
| `POLICY_INVALID_TTL` | `ttlMs` 不是正有限数 |
| 自定义 | 评估器返回的任何 `deny` 结果，附带其代码与原因 |

### 提案完整性

| 结果码 | 触发场景 |
|---|---|
| `PROPOSAL_NOT_FOUND` | `proposalId` 未知 |
| `PROPOSAL_ALREADY_RESOLVED` | 提案已不在待确认状态（状态为 `executing` 或 `uncertain` 时同样以 `HANDOVER` 返回） |
| `PROPOSAL_REJECTED` | 人工拒绝了提案 |
| `PROPOSAL_EXPIRED` | 确认到达时按内核时间已超过 `expiresAt`；提案转为 `expired`（在此之前仍保持 `pending`） |
| `STALE_EPOCH` | 提案已被更新的轮次作废 |
| `STALE_ENTITY_VERSION` | 变更提案的实时实体版本与期望版本不同；提案作废 |
| `TARGET_DELETED` | 目标实体在确认前被删除；提案作废 |
| `MANIFEST_VERSION_CHANGED` | 动作清单版本变化；提案作废 |
| `MANIFEST_SCOPE_CHANGED` | 动作清单作用域变化；提案作废 |
| `MISSING_CONFIRMATION_DIGEST` | 确认时未提供提案摘要 |
| `INVALID_CONFIRMATION_DIGEST` | 摘要不是 64 位小写十六进制字符 |
| `DIGEST_MISMATCH` | 提供的摘要与提案摘要不同；提案保持待确认 |
| `TAMPERED_PROPOSAL` | 存储的提案字段与存储的摘要不一致；提案转为 `failed` |
| `INVALID_DECISION` | 决定值不是 `approve` 或 `reject` |
| `PERMIT_ALREADY_ISSUED` | 该提案已经持有许可 |

### 观察校验

| 结果码 | 触发场景 |
|---|---|
| `INVALID_OBSERVATION` | 引用、作用域或数据格式有误 |
| `INVALID_OBSERVATION_DATA` | `data` 不是纯对象 |
| `INVALID_VERSION` | `observedVersion` 不是非负整数 |
| `MISSING_EVIDENCE` | `evidenceId` 为空 |
| `VERSION_DATA_CONFLICT` | 同一版本被上报了不同数据 |
