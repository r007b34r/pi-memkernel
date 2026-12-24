# pi-memkernel

[English](README.md)

包住上游 [MemKernel](https://github.com/flufy3d/MemKernel) 服务的 Pi 扩展。存储、五区定长布局、`U > T > A` 信任环、淘汰、Qwen3 嵌入与重排、事实抽取都在上游 `memkernel serve` 里跑；这个包只做服务 API 的转发：召回、写入轮次和报告，再把结果塞进 Pi。

## 谁在跑什么

- `memkernel serve`（上游 Python wheel）按项目管理存储，文件是 `.npz`；抽取走配置的 chat 模型，嵌入和重排加载两个 Qwen3 GGUF。
- 这个扩展在服务没起时自动拉起它，把每轮对话发到 `/v1/ingest/turn`，工具输出发到 `/v1/ingest/report`，回答前用 `/v1/recall` 召回，并作为隐藏的 `<memkernel>` 自定义消息注入。

## 准备

1. 从 GitHub release wheel 安装上游（macOS arm64 / Linux x64 / Windows，py3.12）：

```bash
mkdir -p ~/.local/share/pi-memkernel && cd ~/.local/share/pi-memkernel
curl -L -O https://github.com/flufy3d/MemKernel/releases/download/v1.2.1/memkernel-1.2.1-cp312-cp312-macosx_14_0_arm64.whl
uv venv --python 3.12 venv
uv pip install --python venv/bin/python ./memkernel-1.2.1-cp312-cp312-macosx_14_0_arm64.whl
```

2. 把两个 GGUF 模型放到上游查找的目录（默认 `~/.cache/memkernel/models`），文件名 `qwen3-embedding-0.6b-q8_0.gguf` 和 `qwen3-reranker-0.6b-q8_0.gguf`：

```bash
mkdir -p ~/.cache/memkernel/models
curl -L -o ~/.cache/memkernel/models/qwen3-embedding-0.6b-q8_0.gguf \
  https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf
curl -L -o ~/.cache/memkernel/models/qwen3-reranker-0.6b-q8_0.gguf \
  https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/resolve/main/qwen3-reranker-0.6b-q8_0.gguf
```

3. 安装 Pi 包：

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

## 配置

| 变量 | 默认值 | 含义 |
|---|---:|---|
| `MEMKERNEL_URL` | `http://127.0.0.1:8850` | 已运行 `memkernel serve` 的地址 |
| `MEMKERNEL_PORT` | `8850` | 扩展自己起服务时用的端口 |
| `MEMKERNEL_DATA_DIR` | `~/.local/share/pi-memkernel/data` | 上游存储目录（token 和 `.npz` 都在这里） |
| `MEMKERNEL_BIN` | `~/.local/share/pi-memkernel/venv/bin/memkernel` | 自动启动用的上游 CLI |
| `MEMKERNEL_AUTOSTART` | 开启 | 设为 `0` 时服务未起就不启动 |
| `MEMKERNEL_CAPACITY_KB` | `128` | 传给 `memkernel serve --capacity-kb` 的存储大小 |
| `OPENAI_API_KEY` / `MEMKERNEL_BASE_URL` / `MEMKERNEL_MODEL` | 继承 | 服务的事实抽取模型配置 |

## 工具、钩子和命令

| 项 | 转发调用 |
|---|---|
| `memkernel_recall` | `POST /v1/recall {project, query, max_items}` |
| `memkernel_remember` | `POST /v1/ingest/turn {project, user, assistant}` |
| `memkernel_report` | `POST /v1/ingest/report {project, task, text}` |
| `memkernel_status` | `POST /v1/state {project}` |
| `session_start` | 连接服务，没起就自动启动 |
| `before_agent_start` | 用提问召回并注入隐藏 `<memkernel>` 消息 |
| `tool_result` | 把成功的工具输出作为 `T` 报告写入 |
| `agent_end` | 把本轮用户和助手文本写入 |
| `session_shutdown` | 停掉本扩展起的子进程 |
| `/memkernel` | 打印当前项目的服务状态 |

项目键取绝对工作目录的哈希，每个目录有各自的上游存储。

## 开发

```bash
bun install
bun test          # 7 项测试，对着实现上游 serve 协议的本地 HTTP 服务
bun run typecheck
```

## 致谢

MemKernel 的作者是 [flufy3d](https://github.com/flufy3d) 和贡献者：https://github.com/flufy3d/MemKernel，MIT 许可。原许可文本在 `LICENSES/MemKernel-MIT.txt`。这个仓库只包了一层服务 API。

## 许可证

MIT
