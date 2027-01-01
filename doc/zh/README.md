# sluice 中文开发文档

> 开发文档优先使用 English 以保证表意精准；中文文档统一收录在本目录下，并按主题分类，方便中文开发者阅读。

## 文档导航

| 分类 | 文档 | 内容 |
|---|---|---|
| 概览 | [overview/constitution.md](overview/constitution.md) | 产品宪章：愿景、依赖方向、核心概念、设计原则、路线图 |
| 概览 | [overview/philosophy.md](overview/philosophy.md) | 设计理念：外部软件掌握事实、内核只做管家、开放扩展 |
| 概览 | [overview/vision.md](overview/vision.md) | 愿景与边界：价值起点、四条价值约束、边界定理、治理与委托、设计审查清单 |
| 架构 | [architecture/overview.md](architecture/overview.md) | 架构总览：模块地图、事件流水线、直行路径与确认路径 |
| 架构 | [architecture/concepts.md](architecture/concepts.md) | 核心概念：主体、委托、实体快照、动作清单、提案、许可、账本、观察、哈希链运行记录、五终态 |
| 架构 | [architecture/persistence.md](architecture/persistence.md) | 持久化：v3 快照、存储、先写意图、恢复、提案脱敏、留存窗口与归档哈希链 |
| 架构 | [architecture/invariants.md](architecture/invariants.md) | 架构不变量：词汇边界、依赖方向、Node 白名单、五终态、篇幅预算、零运行时依赖 |
| 架构 | [../architecture/external-adapter-protocol.md](../architecture/external-adapter-protocol.md) | 跨进程适配器英文协议规范：stdio NDJSON 报文、握手、生命周期与失败语义 |
| 指南 | [guides/quick-start.md](guides/quick-start.md) | 快速开始：安装、校验、构建、运行演示、嵌入内核与只读查询输出 |
| 指南 | [guides/adapter-guide.md](guides/adapter-guide.md) | 接入指南：编写外部软件适配器与动作清单（含创建模式与委托） |
| 指南 | [演示解读](https://github.com/SteplessA/sluice-examples/blob/main/doc/zh/guides/demo-walkthrough.md) | 逐行理解 `pnpm demo` 的输出（位于 `sluice-examples`） |
| 参考 | [reference/events.md](reference/events.md) | 事件参考：五种事件的结构、`ingestWithOutput`、字段校验、幂等与哈希链 `RunRecord` |
| 参考 | [reference/result-codes.md](reference/result-codes.md) | 结果码参考：按终态分组的全部 code 与触发场景 |
| 参考 | [reference/testing.md](reference/testing.md) | 测试体系：架构守卫、契约与端到端测试的组织方式 |

## 快速体验

```bash
pnpm install
pnpm verify       # 类型检查 -> 测试类型检查 -> 构建 -> 全部测试套件
```

演示、宿主入口（CLI、本地 Web 控制台、定时器）、适配器桥接与参考适配器位于 [`sluice-examples`](https://github.com/SteplessA/sluice-examples)，以本包为依赖运行。

## 延伸阅读

- [英文文档索引](../README.md)
- [英文产品宪章](../../CONSTITUTION.md)
- [项目总览](../../README.md)
