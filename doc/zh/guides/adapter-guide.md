# 适配器接入指南

> 英文原文见 [`../../guides/adapter-guide.md`](../../guides/adapter-guide.md)。

适配器是外部软件的插件。它实现 `src/manifest.ts` 中的 `CapabilityProvider`，并通过 `ActionManifest` 声明自己提供的动作。新适配器加入时，内核核心保持不变。

## 契约

```ts
interface CapabilityProvider {
  readonly adapterId: string;
  listManifests(): readonly ActionManifest[];
  readEntity(ref: EntityRef, principal: Principal): Promise<EntitySnapshot | null> | EntitySnapshot | null;
  execute(
    actionName: string,
    args: Readonly<Record<string, unknown>>,
    ctx: ActionExecutionContext,
  ): Promise<ActionExecutionResult> | ActionExecutionResult;
}

interface ActionExecutionContext {
  readonly principal: Principal;
  readonly permitId: string | null;        // 变更动作会携带
  readonly proposalId: string | null;      // 由提案确认执行时会携带
  readonly delegationId?: string;          // 通过委托代为执行时携带委托编号
  readonly manifestVersion: string;
  readonly targetSnapshot: EntitySnapshot | null; // 执行前读取到的实时状态
  readonly now: string;
  readonly verifyPermit?: () => boolean;   // 确认许可归属于本次动作
}

interface ActionExecutionResult {
  readonly ok: boolean;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly affectedRef?: EntityRef | null;
  readonly afterVersion?: number | null;
  readonly evidenceIds?: readonly string[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
}
```

以上契约描述的是进程内适配器。桥接适配器运行在独立进程中，由宿主用一个能力代理把它包装成内核所需的 `CapabilityProvider`。代理在宿主一侧完成许可校验，解开 `read_entity` 返回的 `{ snapshot }` 响应，并以不透明的 `permitId` 转发执行请求。线上传输格式见 [`../architecture/external-adapter-protocol.md`](../../architecture/external-adapter-protocol.md) 第 4 节。

## 声明动作清单

每个清单说明：

| 字段 | 填写建议 |
|---|---|
| `adapterId`、`actionName`、`version` | 使用安全标识。契约变化时递增 `version`，旧版本的待确认提案会自动作废。 |
| `description` | 面向规划器与运营人员的简洁描述。 |
| `readOnly` | 只读动作直接作答，跳过确认门槛、许可与动作预算；通过 `ingestWithOutput` 返回冻结的查询输出。可声明 `targetEntity` 以获得目标所有权与委托检查。 |
| `reversibility`、`impact`、`requiresApproval` | 与目标实体的锁定状态一起决定该动作是否需要确认（确认下限）。 |
| `targetEntity: { entityType, idParam, mode? }` | 变更动作需要声明。`idParam` 指向识别实体的字符串参数；`mode` 默认 `'existing'`（执行前目标存在），`'create'` 表示执行前目标不存在并配合 `verifyMode: 'present'` 执行创建。 |
| `params` | 严格且有界的参数结构：标量（`string` 可带 `minLength`、`maxLength`、`enum`；`integer`、`number` 可带 `min`、`max`；`boolean`）、可选字段（`optional: true`）、有界标量数组（`type: 'array'`，`maxItems` 为 `0..64`，`items` 为标量）与浅层纯对象（`type: 'object'`，`maxProperties` 为 `0..32`，`fields` 为标量字段）。未声明的键返回 `UNEXPECTED_ARG`，保留对象键返回 `RESERVED_ARG_KEY`。 |
| `allowedRoles` | `owner | collaborator | observer | system` 的非空子集。 |
| `verifyMode: 'present' | 'absent'` | 变更动作需要声明：`present` 期望执行后实体存在（`create` 模式必须使用），`absent` 期望实体已删除。 |

## 读取实体

`readEntity(ref, principal)` 返回外部软件所拥有的实时快照：

```ts
{
  ref: { adapterId: 'local-todo', entityType: 'todo', entityId: 'todo-1' },
  version: 1,                 // 单调递增，由你的软件维护
  ownerId: 'alice',
  scope: 'local:todo',
  data: { id: 'todo-1', title: 'Write plan', done: false },
  observedAt: '2026-01-10T08:00:00.000Z',
}
```

实体不存在时返回 `null`。内核会核对返回的 `ref` 与请求的实体一致；其他不一致会报告 `UPSTREAM_READ_INVALID`。

进程内适配器直接返回 `EntitySnapshot | null`。桥接适配器对 `read_entity` 的应答为 `{ snapshot: EntitySnapshot | null }`；宿主代理会解开该应答，使内核在两种形态下看到一致的结果。

## 执行动作

1. 变更动作需要一份经过验证的内核许可。进程内适配器会收到 `ctx.permitId` 以及 `ctx.verifyPermit?.() === true` 回调；桥接适配器只收到不透明的 `ctx.permitId`，宿主代理在执行请求到达子进程之前完成许可校验并保证只派发一次，因此子进程中不存在 `ctx.verifyPermit`。
2. 以 `ctx.targetSnapshot?.version` 做比较并交换（CAS），让过期提案以版本冲突的形式浮现，从而保留外部软件的新鲜修改。`create` 模式在目标尚不存在时创建，并返回新实体的 `affectedRef` 与 `afterVersion`。
3. 代为操作他人实体时，`ctx.delegationId` 给出委托编号；适配器可用它核对 `ctx.principal.id` 与实体所有者的关系（`LocalTodoAdapter` 在主体与所有者不一致且无委托时返回 `TODO_OWNER_MISMATCH`）。
4. 成功时返回 `ok: true`，附带 `affectedRef`、`afterVersion` 以及可选的 `data`（只读动作的 `data` 会成为 `ingestWithOutput` 的查询输出）/ `evidenceIds`。
5. 请求超出策略或业务规则婉拒时，返回 `ok: false`，附带 `errorCode` 与 `errorMessage`。

内核会在执行后重新读取实体，核对它是否符合声明的存在或删除状态、所有权是否一致，以及 `afterVersion` 是否与会话报告的值一致。`affectedRef` 偏离已批准的目标时报告 `VERIFICATION_FAILED`。

内置的 `LocalTodoAdapter` 提供五个动作作为参考：`todo.list`（只读查询），以及 `todo.create`（`mode: 'create'`，带可选的 `dueAt` 字符串、`tags` 字符串数组与 `meta` 浅层对象）、`todo.rename`、`todo.complete` 与 `todo.delete`。

## 示例：一个最小的读写适配器

```ts
import type { ActionManifest, CapabilityProvider, EntitySnapshot } from '@steplessa/sluice';

const manifests: ActionManifest[] = [
  {
    adapterId: 'notes',
    actionName: 'note.append',
    version: '1.0.0',
    description: 'Append a line to a note',
    readOnly: false,
    reversibility: 'compensatable',
    impact: 'low',
    idempotent: false,
    defaultScope: 'local:notes',
    targetEntity: { entityType: 'note', idParam: 'noteId' },
    params: {
      noteId: { type: 'string', minLength: 1, maxLength: 64 },
      line: { type: 'string', minLength: 1, maxLength: 500 },
    },
    allowedRoles: ['owner', 'collaborator', 'system'],
    requiresApproval: false,
    verifyMode: 'present',
  },
];

export function notesAdapter(store: Map<string, { ownerId: string; lines: string[]; version: number }>): CapabilityProvider {
  return {
    adapterId: 'notes',
    listManifests: () => manifests,
    readEntity(ref, principal): EntitySnapshot | null {
      const note = store.get(ref.entityId);
      if (!note) return null;
      return {
        ref,
        version: note.version,
        ownerId: note.ownerId,
        scope: 'local:notes',
        data: { lines: [...note.lines] },
        observedAt: new Date().toISOString(),
      };
    },
    execute(actionName, args, ctx) {
      if (actionName !== 'note.append') return { ok: false, errorCode: 'UNKNOWN_ACTION', errorMessage: actionName };
      if (!ctx.permitId || (ctx.verifyPermit && !ctx.verifyPermit())) {
        return { ok: false, errorCode: 'MISSING_PERMIT', errorMessage: 'A verified kernel permit is required' };
      }
      const id = String(args.noteId);
      const note = store.get(id);
      if (!note) return { ok: false, errorCode: 'NOTE_NOT_FOUND', errorMessage: id };
      if (ctx.targetSnapshot && ctx.targetSnapshot.version !== note.version) {
        return { ok: false, errorCode: 'NOTE_VERSION_CONFLICT', errorMessage: 'Note changed elsewhere' };
      }
      note.lines.push(String(args.line));
      note.version += 1;
      return { ok: true, affectedRef: ctx.targetSnapshot?.ref, afterVersion: note.version };
    },
  };
}
```

## 新适配器自检清单

- [ ] `adapterId` 稳定，并与每个清单一致。
- [ ] 变更类清单声明了 `targetEntity` 与 `verifyMode`；创建类清单使用 `mode: 'create'` 并配合 `verifyMode: 'present'`。
- [ ] 可选参数显式标记 `optional: true`，数组与对象参数声明了 `maxItems` / `maxProperties` 上界。
- [ ] `readEntity` 对不存在的实体返回 `null`，对存在的实体返回经过校验的快照。
- [ ] `execute` 要求经过验证的许可：进程内适配器检查 `permitId` 与 `verifyPermit?.() === true`，桥接适配器使用由宿主校验过的、不透明的 `permitId`；代为操作他人实体时检查 `ctx.delegationId`，并执行版本比较并交换（CAS）。
- [ ] 代为操作他人实体时，检查 `ctx.delegationId` 以确认委托生效。
- [ ] 领域词汇集中在适配器文件里；`tests/architecture_guards.test.ts` 会确认内核核心保持通用。
