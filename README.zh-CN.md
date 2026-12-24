# pi-memkernel

[English](README.md) · **中文**

MemKernel 的定长字节记忆内核，移植成 [Pi](https://pi.dev) 编程智能体扩展。

Pi 把每段对话都留在上下文窗口里，每一轮重新读一遍。`pi-memkernel` 给智能体一份独立的、固定大小的项目记忆：128 KB 存储、五区字节布局、`U > T > A` 信任环、压力下淘汰、事务写入和八条物理不变量。全部是纯 TypeScript，没有运行时依赖，不需要 Python、C++，也不下载模型。

```
默认 128 KB 预算 · 32 KB–4 MB 可调 · 每项目一份快照 · 零运行时依赖
```

## 安装

从 git 安装：

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

只试用一次、不改设置：

```bash
pi -e git:github.com/r007b34r/pi-memkernel
```

之后重启 Pi 或执行 `/reload`。扩展由 `package.json` 的 `pi.extensions` 加载，注册四个工具、一个命令和四个生命周期钩子。

## 它解决了什么

| 没有它 | 有 `pi-memkernel` |
|---|---|
| 压缩一次，旧事实就丢了 | 持久事实存在有字节上限的存储里，按相关度召回 |
| 工具输出和用户规则混在同一份对话里 | `U > T > A` 信任环：工具输出永远不能覆盖用户规则 |
| 记忆无限增长 | 固定字节预算，压力下淘汰低保留项 |
| 新会话要重新解释一遍 | 每项目快照在 `session_start` 自动恢复 |

## 配置

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `PI_MEMKERNEL_BUDGET_KB` | `128` | 存储的固定字节预算，限制在 32–4096 KB（非数值回落到 128） |
| `PI_MEMKERNEL_READ_TOKENS` | `1200` | 每轮召回记忆的 token 预算 |
| `PI_MEMKERNEL_DIR` | `~/.pi/agent/memkernel` | 每项目快照的存放目录 |

快照是 JSON 文件，文件名取项目路径加 SHA-256 前缀，所以只差分隔符或下划线的两个路径不会共用同一个文件。解析失败的快照会被重命名为 `.corrupt-<时间戳>`，不会被直接覆盖。

## 工具

| 工具 | 信任级 | 说明 |
|---|---|---|
| `memkernel_recall` | 只读 | BM25 与字符三元组余弦的混合召回，受 token 预算约束 |
| `memkernel_remember` | `U` | 存入用户事实、规则或偏好（`core`、`durable`、`event`、`buffer`） |
| `memkernel_report` | `T` | 存入工具或子代理的证据，永不覆盖用户规则 |
| `memkernel_status` | 只读 | 条目数、压力、字节布局和快照路径 |

`/memkernel` 在 TUI 里打印同样的状态。

## 钩子

| 事件 | 行为 |
|---|---|
| `session_start` | 从磁盘加载当前项目的存储 |
| `before_agent_start` | 用用户提问召回，注入隐藏的 `<memkernel>` 自定义消息，再把提问记为 `U` 事件 |
| `tool_result` | 把成功的工具输出记为 `T` 缓冲条目 |
| `agent_end` | 把助手回复记为 `A` 缓冲条目 |
| `session_shutdown` | 等待未完成的快照写入 |

召回的记忆以 `display: false` 的自定义消息注入，会送给模型但不占对话显示。召回发生在当前提问写入存储之前；空查询不返回任何结果。

## 架构

```
before_agent_start ──► recall(query) ──► <memkernel> message
        │
        └──► 记录提问 [U] ──┐
tool_result ──► 记录输出 [T] ─┼─► MemStore（定长五区布局）
agent_end   ──► 记录回复 [A] ─┘        │
                                      ├─ 信任环 U > T > A
                                      ├─ 8 条不变量、事务回滚
                                      └─ 快照 ~/.pi/agent/memkernel/<项目>.json
```

### 五区布局

`capacityBytes` 被切成六个固定区，尺寸公式与 MemKernel 的 `compute_layout` 一致：

| 区 | 单条大小 | 128 KB 实例 |
|---|---|---:|
| 页池 | `4 + pageTokens × 3` 字节（16 token = 52 B） | 1,374 页 / 71,448 B |
| 索引 | `dim + 8` 字节（64 维 int8 向量） | 305 条 / 21,960 B |
| 条目 | 28 字节记录 | 474 槽 / 13,272 B |
| 实体 | 14 字节记录 + 每实体 15 字节名字区 | 474 槽 / 6,636 B + 7,110 B |
| 边 | 4 字节记录 | 1,627 槽 / 6,508 B |
| 事务预留 | 随容量缩放，上限 32 KB | 4,096 B |

128 KB 时布局占 131,030 / 131,072 字节，留 42 字节余量。同一套公式覆盖 32 KB（324 页、112 条目）到 4 MB。

### 信任环 `U > T > A`

每个条目带一个 `src` 标签：`U`（用户断言）、`T`（工具/子代理输出）、`A`（助手闲聊）。

- 低信任写入与高信任条目文本相同时，抛 `SourceLockError` 拒绝。
- 高信任写入相同的文本时，把旧条目升级，而不是复制一份。
- `supersede(id, input)` 拒绝低信任替换。
- 驱逐先按信任、再按层级（`buffer` < `event` < `durable` < `core`）、最后按保留分挑选，所以 `U/core` 规则总能熬过老化或高频命中的缓冲条目。

### 不变量与事务

每次写入都在一个事务里。修改完成后 `verifyInvariants()` 检查八条，失败就回滚到事务开始时的快照。

1. 字节预算和分区数组长度与布局一致，已用字节不超过可用预算。
2. 页链无环、不共享，每个条目的 token 数与页数精确匹配。
3. 索引槽指向活跃条目，条目的索引计数一致。
4. 实体名不超过名字区容量。
5. 实体的 canonical id 指向活跃实体。
6. 边的两端活跃、无重复，实体 degree 与出边数一致。
7. 活跃条目有页和索引槽；孤儿页、孤儿索引槽被拒绝。
8. 至多存在一个 `style_focus` 条目。

### 淘汰与保留

`retentionWeight(src, tier, hits, age)` 沿用 MemKernel 的公式：来源权重（`U` 1.0、`T` 0.72、`A` 0.65）× 层级权重（`core` 1.6、`durable` 1.25、`event` 0.9、`buffer` 0.45）× 命中加成 × 时间衰减。压力达到 85% 低水位或固定槽位不够放新条目时触发淘汰；如果腾不出空间，写入抛 `BudgetError` 并回滚。

### 检索

- **词法**：BM25，覆盖拉丁词和 CJK 单字/二元组。停用词丢弃；中文不需要分词器。
- **向量**：字符三元组哈希嵌入，L2 归一化后量化成 int8 存进索引区（默认每项 64 字节）。
- **融合**：`0.6 × BM25 + 0.4 × 余弦 × 4`，乘上来源信任权重，用指数做峰值归一化；低于阈值或超出 token 预算的命中被丢弃。空查询和无关查询返回空，也不增加命中计数。

## 移植与未移植

从 [MemKernel](https://github.com/flufy3d/MemKernel) 移植：

- `compute_layout`、`default_tx_bytes`、页/条目/实体/边的尺寸计算。
- 28 字节条目、14 字节实体、4 字节边记录，以及 3 字节 token 槽位。
- `U > T > A` 信任环和保留权重公式。
- 八条不变量与事务回滚。
- 固定字节预算和每项目一份存储的约束。

未移植：

- llama.cpp 跑的 Qwen3-Embedding-0.6B 与 Qwen3-Reranker-0.6B。这里用 BM25 加字符三元组向量代替 0.6B 嵌入模型，长句改写类记忆的排序会更弱。
- Ring-0 的 Log-Det 选择数学、实体扩散和夜间整理器。
- C++ 原生库、CUDA 后端和预编译 wheel。

## 开发

测试需要 Bun，类型检查需要 Node 22+。

```bash
bun install
bun test          # 32 项测试：布局、存储、信任、淘汰、召回、持久化、扩展
bun run typecheck
```

测试覆盖：压力下的字节预算、超大写入回滚、信任锁、低信任重复项升级、淘汰优先级、空查询与无关查询、中文召回、快照往返、损坏快照隔离，以及用桩 `ExtensionAPI` 验证的扩展钩子。

## 许可证

MIT
