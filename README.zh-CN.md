# pi-memkernel

[English](README.md)

MemKernel 移植成的 Pi 扩展。Pi 每轮都会把整段对话重读一遍，这个扩展另外存一份固定字节大小的项目记忆，旧事实不会因为压缩丢掉，也不用一直留在上下文窗口里。

存储默认 128 KB，可在 32 KB 到 4 MB 之间设置。纯 TypeScript，运行时没有 npm 依赖。嵌入和重排可以走本地 llama.cpp、Ollama 或 OpenAI-compatible 的 HTTP 端点；不配置端点时回落到内置的字符三元组哈希向量。

## 安装

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

不改设置，只试用一次：

```bash
pi -e git:github.com/r007b34r/pi-memkernel
```

装完重启 Pi 或执行 `/reload`。

## 配置

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `PI_MEMKERNEL_BUDGET_KB` | `128` | 存储大小的 KB 数，限制在 32–4096，非数值回落到 128 |
| `PI_MEMKERNEL_READ_TOKENS` | `1200` | 每轮召回记忆的 token 预算 |
| `PI_MEMKERNEL_DIR` | `~/.pi/agent/memkernel` | 快照目录 |
| `PI_MEMKERNEL_EMBED_URL` | 未设置 | OpenAI-compatible 基础地址，如 `http://127.0.0.1:11434/v1`（Ollama）或 llama.cpp 服务 |
| `PI_MEMKERNEL_EMBED_MODEL` | 未设置 | 发给 `/embeddings` 的模型名 |
| `PI_MEMKERNEL_EMBED_DIM` | 哈希 64，HTTP 256 | Matryoshka 截断维度，32–1024 |
| `PI_MEMKERNEL_EMBED_KEY` | 未设置 | 嵌入端点的 Bearer token |
| `PI_MEMKERNEL_RERANK_URL` | 未设置 | 重排基础地址，调用 `/rerank` |
| `PI_MEMKERNEL_RERANK_MODEL` | 未设置 | 发给 `/rerank` 的模型名 |
| `PI_MEMKERNEL_RERANK_KEY` | 未设置 | 重排端点的 Bearer token |
| `PI_MEMKERNEL_EXTRACT_URL` | 未设置 | 每轮后抽取事实用的 OpenAI-compatible chat 基础地址 |
| `PI_MEMKERNEL_EXTRACT_MODEL` | 未设置 | 抽取模型名 |
| `PI_MEMKERNEL_EXTRACT_KEY` | 未设置 | 抽取模型的 Bearer token |
| `PI_MEMKERNEL_LOCAL_LLAMA` | 开启 | 设为 `0` 关闭自动启动的 llama-server 子进程 |
| `PI_MEMKERNEL_MODEL_DIR` | `~/.cache/memkernel/models`、`~/models/memkernel`、`data/models` | 两个 GGUF 文件的查找目录 |

同时设置 `PI_MEMKERNEL_EMBED_URL` 和 `PI_MEMKERNEL_EMBED_MODEL` 就会切到真实嵌入。Qwen3-Embedding-0.6B 输出 1024 维，`PI_MEMKERNEL_EMBED_DIM=256` 会截断再归一化，Qwen3 原生支持这种截断。请求失败或超时时，该条文本回落到哈希向量，端点挂掉不会打断对话。

重排拿到融合后的候选列表，调用 `/rerank`（TEI 风格 `{results:[{index,score}]}`），分数按 `0.5 × 归一化分 + 0.5 × sigmoid(rerank)` 融合；失败时保持原顺序。

## 工具

- `memkernel_remember` 存用户的事实、规则或偏好，标记为 `U`，在淘汰中留得最久。
- `memkernel_report` 把工具或子代理的输出存为 `T`，覆盖不了 `U` 条目。
- `memkernel_recall` 用 BM25 加嵌入检索，再做 Log-Det 选择和可选重排，受 token 预算限制。
- `memkernel_status` 显示条目数、压力、字节布局、当前嵌入/重排后端和快照路径。

`/memkernel` 在 TUI 里打印同样的状态。

钩子：

| 事件 | 行为 |
|---|---|
| `session_start` | 加载当前项目的快照 |
| `before_agent_start` | 用用户提问召回，注入一条隐藏的 `<memkernel>` 消息，再把提问记为 `U` 事件 |
| `tool_result` | 把成功的工具输出记为 `T` 缓冲条目 |
| `agent_end` | 把助手回复记为 `A` 缓冲条目；距上次整理满 20 轮且压力到低水位时执行一次合并 |
| `session_shutdown` | 等待未完成的写入 |

召回发生在当前提问写入存储之前；空查询不返回结果；无关条目的命中计数不会被顺带加上去。

## 实现

### 布局

存储分六个固定区，尺寸计算和 MemKernel 的 `compute_layout` 一致：

| 区 | 单条大小 | 128 KB、dim 64 时 |
|---|---|---:|
| 页池 | 4 + 16 × 3 = 52 B | 1,374 页，71,448 B |
| 索引 | dim + 8 = 72 B | 305 条，21,960 B |
| 条目 | 28 B | 474 槽，13,272 B |
| 实体 | 14 B，另加 15 B 名字区 | 474 槽，6,636 B + 7,110 B |
| 边 | 4 B | 1,627 槽，6,508 B |
| 事务预留 | 随容量缩放，上限 32 KB | 4,096 B |

128 KB 时布局占 131,030 / 131,072 字节，余 42 B。索引区的字节份额固定：`dim=256` 时是 83 个 264 B 的槽，而不是 305 个 72 B 的槽，所以 0.6B 模型的向量也装得进同一份预算。同一套公式覆盖 32 KB（324 页、112 条目槽）到 4 MB。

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

1. **打分**：BM25 对拉丁词和 CJK 单字、二元组分词，加上查询向量与条目 int8 向量的余弦，按 `0.6 × BM25 + 0.4 × 余弦 × 4` 融合，再乘来源信任权重。
2. **实体扩散**：查询里出现的实体名给共享该实体的一跳条目加分（每个共享实体 +0.15）。
3. **Ring-0 Log-Det 选择**：取前 48 个候选，分数按 `exp((s - s_max) / 0.5)` 峰值归一化，贪心挑选使 `log(1 + a_j × ‖r_j‖²)` 最大的向量，`r_j` 是候选向量对已选张成空间的正交残差。近似重复的记忆挤不掉不同的记忆。最多选 24 条。
4. **重排**：配置了重排端点时，重排分数与融合分混合。
5. **预算**：按挑选顺序装入，直到 token 预算用完。

### 合并整理

距上次整理满 20 轮且压力到低水位时，`consolidate()` 合并余弦 ≥ 0.92 且信任级相同的条目，保留 token 更多的那条。不同信任级之间不合并。

## 事实抽取

设置了 `PI_MEMKERNEL_EXTRACT_URL` 和 `PI_MEMKERNEL_EXTRACT_MODEL` 时，每轮对话会带着只许回 JSON 的提示发给 chat 模型，原始轮次不入库。回复被解析成 `add` / `supersede` 事实，模型常用全角引号会先归一化。入库前还要检查：

- 事实里的端口、路径、错误码必须在源轮次里出现，否则丢弃；
- 四位数字年份必须在当前年份 ±5 年内；
- 用户轮次产出的事实写为 `U`，工具产出写为 `T`，低信任 supersede 由存储拒绝；
- 随事实返回的实体写入实体表和条目边，后续查询能吃到一跳实体扩散。

JSON 回复不合法会累加写错误计数，在 `memkernel_status` 里显示。满 20 轮且压力到低水位时，合并整理让模型把近似重复簇（余弦 ≥ 0.88、同信任级）归并成一条；没有抽取模型时回落到确定性的余弦合并。

## 后端

移植自 MemKernel：`compute_layout`、`default_tx_bytes`、各记录大小（条目 28 字节、实体 14 字节、边 4 字节、token 3 字节）、`U > T > A` 规则、保留权重公式、八条不变量、事务回滚、固定字节预算、每项目一份存储、Log-Det 选择、实体扩散、合并整理、带日历锚点和字面量溯源校验的 LLM 事实抽取，以及嵌入/重排拆分。

模型运行：两个 Qwen3 GGUF 文件在模型目录里时，扩展会在会话开始时自己在空闲回环端口起 llama-server 子进程，结束时关掉，不用设 HTTP 变量。显式设置 `PI_MEMKERNEL_EMBED_*` / `PI_MEMKERNEL_RERANK_*` 会覆盖本地服务；`PI_MEMKERNEL_LOCAL_LLAMA=0` 关闭自动启动。

## 本地 llama.cpp 加载 Qwen3 模型

上游 MemKernel 在进程内跑 Qwen3-Embedding-0.6B 和 Qwen3-Reranker-0.6B。这里用同一份两个 GGUF 文件，跑在 llama.cpp 的 HTTP 服务后面。

```bash
mkdir -p ~/models/memkernel && cd ~/models/memkernel
curl -L -o Qwen3-Embedding-0.6B-Q8_0.gguf \
  https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf
curl -L -o qwen3-reranker-0.6b-q8_0.gguf \
  https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/resolve/main/qwen3-reranker-0.6b-q8_0.gguf

llama-server -m Qwen3-Embedding-0.6B-Q8_0.gguf --embeddings --host 127.0.0.1 --port 8081 -c 4096 -a qwen3-embedding-0.6b -ngl 99 &
llama-server -m qwen3-reranker-0.6b-q8_0.gguf --reranking --host 127.0.0.1 --port 8082 -c 4096 -a qwen3-reranker-0.6b -ngl 99 &
```

或者用 `scripts/start-models.sh` 加模型目录。然后在启动 Pi 前设置：

```bash
export PI_MEMKERNEL_EMBED_URL=http://127.0.0.1:8081/v1
export PI_MEMKERNEL_EMBED_MODEL=qwen3-embedding-0.6b
export PI_MEMKERNEL_EMBED_DIM=256
export PI_MEMKERNEL_RERANK_URL=http://127.0.0.1:8082/v1
export PI_MEMKERNEL_RERANK_MODEL=qwen3-reranker-0.6b
```

重排同时读 `score` 和 llama.cpp 的 `relevance_score` 字段。`PI_MEMKERNEL_EMBED_DIM=1024` 保留 Qwen3 的完整向量，但固定预算里的索引槽会变少（128 KB 下 256 维是 83 个，1024 维是 21 个）。

## 开发

测试要 Bun，类型检查要 Node 22+。

```bash
bun install
bun test          # 64 项测试
bun run typecheck
```

测试覆盖：压力下的字节预算、超大写入回滚、信任锁、重复条目升级、淘汰优先级、Log-Det 选择、实体扩散、合并整理、空查询和无关查询、中文召回、快照往返、损坏快照隔离、维度自适应布局、经本地 HTTP 服务的嵌入与重排，抽取事实的实体建边，以及用桩 `ExtensionAPI` 测的扩展钩子。

## 致谢

MemKernel 的作者是 [flufy3d](https://github.com/flufy3d) 和贡献者：https://github.com/flufy3d/MemKernel，MIT 许可。这个仓库复用了它的布局公式、记录尺寸、信任环、保留权重公式和不变量。原许可文本在 `LICENSES/MemKernel-MIT.txt`。

## 许可证

MIT
