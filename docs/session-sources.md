# 会话来源：四类本机会话库怎么读

插件不复制别人的数据库，也不要求任何导出流程：页面上点一个来源，或让 agent 调
`magpie-chat-vault_scan`，扫描器就直接读本机已有的会话存储，按统一结构整理成
「会话」。**扫描是只读的**，只有你勾选并导入的会话才会写进对话仓。

所有根路径都可以用环境变量覆盖（便于测试和迁移）：

| 来源 | 默认根 | 覆盖变量 |
| --- | --- | --- |
| `magpie`（默认 agent 的 opencode 会话库） | `~/.local/share/opencode/opencode.db` | `MAGPIE_CHAT_VAULT_OPENCODE_DB` |
| `doubao`（豆包工作） | `%LOCALAPPDATA%/Doubao/User Data/Profile */…/workspace/.sessions` | `MAGPIE_CHAT_VAULT_DOUBAO_ROOT` |
| `claude`（Claude Code） | `~/.claude/projects` | `MAGPIE_CHAT_VAULT_CLAUDE_ROOT` |
| `codex`（Codex） | `~/.codex/sessions` | `MAGPIE_CHAT_VAULT_CODEX_ROOT` |

## magpie 会话（opencode）

magpie 本身跑在 opencode 上，它自己的 agent 会话就在 `opencode.db`（SQLite）。
这是「magpie 已有会话功能」背后的同一份数据，所以直接复用。

- 列表：`session` 表取 `parent_id is null` 的顶层会话，`title` / `directory` /
  `time_created` / `time_updated`，并数一下子消息数。
- 正文：`message` 表（`data` 是 **JSON 字符串**，`role` 在 JSON 里，**没有 role 列**）
  + `part` 表（`data` 里 `type` 为 `text` / `tool` / `reasoning` / `patch` …，
  文本在 `text` 字段）。
- 读取方式：`bun:sqlite` 以 `readonly` 打开，读完即关；Node 下没有这个模块就标为
  「不可用」而不是报错。
- `part.type = tool` 会落成 `tool_call` 条目（工具名 + 入参 JSON，截断 4000 字）；
  `reasoning` / `step-start` / `snapshot` 这类内部状态不导入。

## 豆包工作

一个会话是 `.sessions/<conversation_id>/` 目录：

- `agents/<agent_id>/system/trajectory.jsonl`：真正的对话记录，行格式为
  `{"role": "user|assistant|tool", "content": …, "tool_calls": [...]}`。`content`
  可能是字符串，也可能是 `[{type:"text",text}]` 数组；`tool_calls[].function.name`
  与 `.arguments` 落成 `tool_call`，`role: "tool"` 落成 `tool_result`。
- `agents/<agent_id>/system/assignment.md`：需求流水账。开头是
  `# Assignment` 元信息，之后每个 turn 一段 `## [ISO 时间] 需求`，正文在下一行。
  标题就取第一段需求正文（`ok`、`1\` 这类太短的行会跳过）；没有 assignment 时退回
  第一条 user 消息。
- `board.md`：任务公告板，不含对话正文，不导入。
- 时间：trajectory 行里没有时间戳，所以 `updatedAt` 用轨迹文件的最后写入时间，
  这是唯一诚实的时钟；`createdAt` 留空而不是编一个。
- 同一会话的多个 agent 轨迹按修改时间合并成一条时间线。

## Claude Code

`~/.claude/projects/<slug>/<uuid>.jsonl`，每行一个事件：`type` 为 `user` /
`assistant` / `mode` / `permission-mode` …

- 正文在 `message.content`，可以是字符串，也可以是 `[{type:"text"|"tool_use"|"tool_result"}]`。
- `tool_use` 落成 `tool_call`。
- 环境包装和注入的技能文本（`[Conversation context carried over …]`、
  `<command-name>`、`Base directory for this skill: …`、`Caveat:`）不是用户发言，
  一律过滤，否则会把注入内容当成人说的话。
- 项目名：优先 `cwd` 的目录名，否则从 `<slug>`（`C--Users-Administrator-Desktop-projects-Torra`）
  的尾段取。
- 全是自动化上下文的会话没有「第一句人话」，标题用 `项目 · 日期`，不用 uuid 糊弄。

## Codex

`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.zst`，zstd 压缩的 JSONL。行形如
`{timestamp, type, payload}`：

- `payload.type = message` → 取 `role` 与 `content`（`input_text` / `output_text`）。
- `payload.type = function_call` / `function_call_output` → `tool_call` / `tool_result`。
- 解压优先 `Bun.zstdDecompressSync`，回退 `node:zlib.zstdDecompressSync`；两者都没有
  就跳过该会话。
- 扫描列表只 `stat` 文件、不解压（本机 362 个文件约 1.6 GB），标题用文件名里的时间；
  导入时才解压。

## 扫描返回的 key

`scan` 给每个候选一个 `key`，`import` 就吃这些 key：

| 来源 | key 形态 |
| --- | --- |
| opencode / magpie | `opencode:<session_id>` |
| 豆包工作 | `doubao:<conversation_id>` |
| Claude Code | `claude:<jsonl 绝对路径>` |
| Codex | `codex:<rollout 绝对路径>` |

导入后会话 id 与 key 一致（Codex / Claude 用文件名，避免把整条路径写进 id），
因此对同一会话重复扫描再导入是幂等的：`mode: skip` 跳过、`merge` 合并轮次、
`replace`（默认）覆盖。
