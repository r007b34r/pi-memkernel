# pi-memkernel

[English](README.md)

Pi 的项目记忆扩展。0.6.0 开发版默认直接写入本机 MemKernel 存储，用 Qwen3 嵌入和重排，不用远端抽取模型。召回内容仍会随请求发送给所选 Pi 模型。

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
git clone --branch feat/local-memory-v0.6 https://github.com/r007b34r/pi-memkernel.git
pi install ./pi-memkernel
```

## 设置

在用户级 `~/.pi/agent/settings.json`（或 `PI_CODING_AGENT_DIR` 下的 `settings.json`）合并以下字段，然后 `/reload`。不从项目配置读取隐私选项。

```json
{
  "memkernel": {
    "backend": "local",
    "policy": "curated",
    "recall": {
      "maxItems": 3,
      "minScore": 0.7
    },
    "retention": {
      "userDays": 180,
      "toolDays": 7
    },
    "privacy": {
      "filterSecrets": true,
      "captureAssistant": false,
      "captureToolOutput": false
    },
    "isolation": {
      "homeDirectory": "manual"
    },
    "maxFactLength": 400
  }
}
```

- manual：仅明确记忆请求和主动查询；curated：另外识别偏好并按相关性召回；automatic：仅允许显式指定 service，向抽取服务提交符合过滤规则的用户消息。助手回复和工具结果各自需要单独开启，且只能在 automatic 下启用。
- 默认不记录工具日志和助手回复。多行、标记、疑似凭据和超长内容会被跳过。凭据过滤不可关闭，也不能保证识别全部敏感数据。写入上限 16–2000 个 UTF-16 单元；可用 rememberPrefixes 和 preferencePrefixes 字符串数组替换内置中英文前缀。
- 主目录默认 manual，homeDirectory 设为 inherit 则遵循全局策略。/memkernel scope 名称 在当前工作目录下切换分区，/memkernel scope - 复原；重载或新会话后需重新选定。
- /memkernel 查看后端、项目、策略和状态。记住 服务端口：7443 可写入单条事实；本地模式相同来源、相同键覆盖旧值。memkernel_recall 主动查询，memkernel_status 查状态，memkernel_remember 与 memkernel_report 分别写用户事实与低信任报告。这些工具的可见性由 Pi 配置控制。
- 自动召回只注入本轮，最多 1–20 条用户事实，分数阈值 0–1。工具证据只参与主动查询。本地保留期为 1–3650 天，按 UTC 日历日过滤，不物理擦除。上游服务无分数时退回关键词匹配；服务自身负责过期和去重。

## 后端与升级

- local：首次读写拉起私有 Python 子进程，60 秒空闲后退出。默认解释器为 ~/.local/share/pi-memkernel/venv/bin/python，Windows 为 venv/Scripts/python.exe。可用 MEMKERNEL_PYTHON 指定绝对路径。需要对应平台的上游 wheel 和本地模型。
- service：使用上游 memkernel serve，抽取服务可能把内容发送到配置的模型供应商。未显式选择后端时，只要设置 MEMKERNEL_URL、MEMKERNEL_PORT 或 MEMKERNEL_BIN 之一即沿用服务模式。仅连接回环地址，默认端口 8850。设置 URL 时默认连接现有服务；MEMKERNEL_AUTOSTART=1 可显式启动，设为 0 禁止启动。不要公开服务 token。
- MEMKERNEL_DATA_DIR 默认为 ~/.local/share/pi-memkernel/data，MEMKERNEL_CAPACITY_KB 默认 128。新库使用独立的 curated/ 目录，不读取旧队列，切换后端不会自动迁移。想保留 0.5 的抽取流程，请显式设置 backend 为 service、policy 为 automatic，再按需开启捕获选项。
- 可选迁移：先停止旧写入，确认队列已落盘。在原工作目录、默认分区用 local 运行 /memkernel migrate check，仅检查已保存的活动用户记录。/memkernel migrate apply 经交互确认后备份完整旧快照，在空的新库中导入筛选通过的用户事实（按导入日计时）。备份可能含敏感历史，须妥善保护。目标已存在或键冲突时拒绝覆盖。
- /memkernel migrate rollback 经确认后把未修改的导入库移至 .rolled-back.npz；如有后续写入则拒绝。原库保持不变，改回 service 并重载即可重新使用。回滚不合并新旧数据。

## 开发

```bash
bun install
bun test
~/.local/share/pi-memkernel/venv/bin/python -B -m unittest test.local_test
bun test/worker.integration.ts
bun run typecheck
```

## 致谢

MemKernel 的作者是 [flufy3d](https://github.com/flufy3d) 和贡献者：https://github.com/flufy3d/MemKernel，MIT 许可。原许可文本在 `LICENSES/MemKernel-MIT.txt`。

## 许可证

MIT
