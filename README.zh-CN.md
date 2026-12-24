# pi-memkernel

[English](README.md)

MemKernel 移植成的 Pi 扩展。Pi 每轮都会把整段对话重读一遍，这个扩展另外存一份固定字节大小的项目记忆，旧事实不会因为压缩丢掉，也不用一直留在上下文窗口里。

存储默认 128 KB，可在 32 KB 到 4 MB 之间设置。纯 TypeScript，没有运行时依赖，不需要 Python、C++，也不下载模型。

## 安装

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

不改设置，只试用一次：

```bash
pi -e git:github.com/r007b34r/pi-memkernel
```

装完重启 Pi 或执行 `/reload`。

## 工具

- `memkernel_remember` 存用户的事实、规则或偏好，标记为 `U`，在淘汰中留得最久。
- `memkernel_report` 把工具或子代理的输出存为 `T`，覆盖不了 `U` 条目。
- `memkernel_recall` 用 BM25 加字符三元组向量检索，受 token 预算限制。
- `memkernel_status` 显示条目数、压力、字节布局和快照路径。

`/memkernel` 在 TUI 里打印同样的状态。

钩子：

| 事件 | 行为 |
|---|---|
| `session_start` | 加载当前项目的快照 |
| `before_agent_start` | 用用户提问召回，注入一条隐藏的 `<memkernel>` 消息，再把提问记为 `U` 事件 |
| `tool_result` | 把成功的工具输出记为 `T` 缓冲条目 |
| `agent_end` | 把助手回复记为 `A` 缓冲条目 |
| `session_shutdown` | 等待未完成的写入 |

召回发生在当前提问写入存储之前；空查询不返回结果；无关条目的命中计数不会被顺带加上去。

## 配置

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `PI_MEMKERNEL_BUDGET_KB` | `128` | 存储大小的 KB 数，限制在 32–4096，非数值回落到 128 |
| `PI_MEMKERNEL_READ_TOKENS` | `1200` | 每轮召回记忆的 token 预算 |
| `PI_MEMKERNEL_DIR` | `~/.pi/agent/memkernel` | 快照目录 |

快照是 JSON 文件，文件名是项目路径加 SHA-256 前缀，所以 `/tmp/a_b` 和 `/tmp/a/b` 不会写到同一个文件。解析失败的快照会被重命名为 `.corrupt-<时间戳>` 留着，不会被覆盖。

## 实现

### 布局

存储分六个固定区，尺寸计算和 MemKernel 的 `compute_layout` 一致：

| 区 | 单条大小 | 128 KB 时 |
|---|---|---:|
| 页池 | 4 + 16 × 3 = 52 B | 1,374 页，71,448 B |
| 索引 | 64 + 8 = 72 B | 305 条，21,960 B |
| 条目 | 28 B | 474 槽，13,272 B |
| 实体 | 14 B，另加 15 B 名字区 | 474 槽，6,636 B + 7,110 B |
| 边 | 4 B | 1,627 槽，6,508 B |
| 事务预留 | 随容量缩放，上限 32 KB | 4,096 B |

128 KB 时布局占 131,030 / 131,072 字节，余 42 B。同一套公式覆盖 32 KB（324 页、112 条目槽）到 4 MB。

### 信任

每个条目的 `src` 是 `U`、`T`、`A` 之一。

写入的文本和已有条目相同时：

- 信任比已有条目低，抛 `SourceLockError`；
- 信任更高，把已有条目的来源和层级升级，不新增重复条目；
- 信任相同，命中计数加一。

`supersede(id, input)` 拒绝低信任替换。淘汰顺序先看信任，再看层级（buffer、event、durable、core），最后看保留分，所以 `U` 的 core 规则是最后一个被淘汰的。

### 不变量与回滚

每次写入都在事务里进行。修改完 `verifyInvariants()` 检查八条，失败就恢复到事务开始时的快照。

1. 分区数组长度与布局一致，已用字节不超过可用预算。
2. 页链无环、不共享，每个条目的 token 数和页数对得上。
3. 索引槽指向活跃条目，条目的索引计数与槽数一致。
4. 实体名不超出名字区。
5. 实体的 canonical id 指向活跃实体。
6. 边两端活跃、不重复，实体 degree 与出边数一致。
7. 活跃条目有自己的页和索引槽；孤儿页、孤儿索引槽被拒绝。
8. 最多只有一个 `style_focus` 条目。

### 淘汰

`retentionWeight(src, tier, hits, age)` 用 MemKernel 的公式：来源权重（U 1.0、T 0.72、A 0.65）乘层级权重（core 1.6、durable 1.25、event 0.9、buffer 0.45），再乘命中加成和时间衰减。压力到 85%，或新条目需要没有空闲的槽位时触发淘汰。实在腾不出空间，写入抛 `BudgetError` 并回滚。

### 检索

BM25 对拉丁词和 CJK 单字、二元组分词，停用词丢掉。向量是字符三元组哈希嵌入，L2 归一化后量化成 int8 存进索引区，默认每条 64 字节。两项分数按 `0.6 × BM25 + 0.4 × 余弦 × 4` 合成，乘上来源信任权重，再用指数做峰值归一化。低于阈值或超出 token 预算的命中丢掉。

## 致谢

MemKernel 的作者是 [flufy3d](https://github.com/flufy3d) 和贡献者：https://github.com/flufy3d/MemKernel，MIT 许可。这个仓库复用了它的布局公式、记录尺寸、信任环、保留权重公式和不变量。原许可文本在 `LICENSES/MemKernel-MIT.txt`。

## 和 MemKernel 的差别

移植了：`compute_layout`、`default_tx_bytes`、各记录大小（条目 28 字节、实体 14 字节、边 4 字节、token 3 字节）、`U > T > A` 规则、保留权重公式、八条不变量、事务回滚、固定字节预算和每项目一份存储。

没移植：llama.cpp 跑的 Qwen3-Embedding-0.6B 和 Qwen3-Reranker-0.6B（这里用 BM25 加字符三元组向量，长句改写类记忆的排序会差一些）、Ring-0 的 Log-Det 选择数学、实体扩散、夜间整理器，以及 C++ 库和 CUDA 构建。

## 开发

测试要 Bun，类型检查要 Node 22+。

```bash
bun install
bun test          # 32 项测试
bun run typecheck
```

测试覆盖：压力下的字节预算、超大写入回滚、信任锁、重复条目升级、淘汰优先级、空查询和无关查询、中文召回、快照往返、损坏快照隔离，以及用桩 `ExtensionAPI` 测的扩展钩子。

## 许可证

MIT
