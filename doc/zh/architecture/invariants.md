# 架构不变量

> 英文原文见 [`../../reference/architecture-invariants.md`](../../reference/architecture-invariants.md)。

`tests/architecture_guards.test.ts` 自动检查设计边界。测试在运行时发现 `src/` 下的所有文件，因此新增模块会立即纳入检查。

## 源码分类

`src/**/*.ts` 的每个文件都归为内核核心或示例插件，二者必居其一。内核核心是由基线摘要钉住的 26 个模块，包含 `index.ts` 与 `kernel.ts`。其余模块是 `src/adapters/` 下的三个示例适配器——`file_store.ts`、`reminder_window.ts` 与 `todo_adapter.ts`——列在 `PLUGIN_FILES` 中。

## 词汇边界

内核核心保持领域无关与渠道无关。守卫会扫描每个核心文件的标识符（按驼峰、帕斯卡与蛇形命名拆词）和字符串字面量，检查是否出现业务领域与聊天平台词汇：

- 教育与时间领域：`course`、`semester`、`schedule`、`timetable`、`calendar`、`bell`、`todo` 及对应中文词汇。
- 聊天平台与机器人框架：`email`、`wechat`、`weixin`、`wecom`、`feishu`、`lark`、`telegram`、`discord`、`slack`、`qq`、`astrbot`、`maibot`、`onebot`、`napcat`、`dingtalk`、`whatsapp`、`imessage`、`matrix`、`signal`、`teams`、`line` 及对应中文品牌名。

注释不参与词汇扫描；守卫自带自检，确认复合标识符与引号内字符串都能被扫描到。

## 依赖方向

- 核心文件只引用 `src/` 内的其他核心文件；守卫会把相对 `.js` 引用解析到对应的 `.ts` 源码，并确认核心文件始终只引用核心模块。
- `src/` 内的引用要么是相对路径，要么是白名单内的 `node:` 内置模块，每个模块可用的内置模块都登记在守卫的 `NODE_ALLOWLIST` 表中。内核核心自身的运行时访问只限于三个文件：

| 文件 | 白名单 Node 内置模块 |
|---|---|
| `store.ts` | `node:fs/promises`、`node:crypto`、`node:path` |
| `file-io.ts` | `node:fs/promises`、`node:crypto`、`node:path` |
| `kernel.ts` | `node:crypto` |

  示例适配器只声明各自用到的内置模块：`file_store.ts` 使用 `node:fs/promises`、`node:crypto` 与 `node:path`，`reminder_window.ts` 使用 `node:crypto`，`todo_adapter.ts` 不需要任何 Node 内置模块。宿主、命令行、Web 控制台、适配器桥接与桥接参考适配器位于 [`sluice-examples`](https://github.com/SteplessA/sluice-examples)。

- `process` 只能从 `PROCESS_FILES` 列出的文件访问：持久化存储（`store.ts`），用于读取锁元数据。
- 动态 import 使用字面量说明符。`src/` 中没有任何文件使用 `import.meta`；测试用它定位项目根目录。

## 封闭终态

- `TERMINALS` 等于 `['SILENT', 'COMMIT', 'DEFERRED', 'HANDOVER', 'BLOCKED']`，五个值互不重复。
- 每个终态都至少被一个核心处理器发出。

## 模块篇幅预算

`src/` 下每个文件保持在 350 行以内，职责聚焦、便于阅读。

## 零运行时依赖

`package.json` 中的 `dependencies`、`optionalDependencies`、`peerDependencies` 均为空。Node 内置模块与纯 TypeScript 的 SHA-256 实现即可满足内核的全部需要。

## 包内自洽

`src/` 下的每个文件都留在包内。守卫先去除注释，再确认模块代码没有跳出 `src/` 的引用，没有点名机器相关根路径的字符串字面量（盘符、`/Users/`、`/home/` 或 `~/`），也没有 `'..'` 这类指向父目录的路径字面量，因此包一旦安装即可在任何位置以相同方式运行。

## 运行守卫

```bash
pnpm test                                                                      # 包含架构守卫测试
pnpm exec vitest run tests/architecture_guards.test.ts                        # 只跑守卫
```
