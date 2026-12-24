# doubao-chat-export@1

对话仓的导入格式。一行一个 JSON 对象（JSONL / `.ndjson`），也接受整份
`{ "schema": "doubao-chat-export@1", "conversations": [...] }` 的 `.json`。
两种形态都能被 `magpie-chat-vault_import` 读入；同一个文件里的会话按 `id` 归并。

## 为什么是这个形状

- **JSONL 而不是一个巨型数组**：单轮对话可能几十万字符，边读边落盘才不会把内存打爆；
  中断后已写入的行仍然可用。
- **`turn` / `item` 只带 `conversationId`**：这样导出器可以按轮流式追加，
  不必先在内存里拼出一棵完整的会话树。
- **`truncated` 显式保留**：豆包侧对超长条目有服务端上限（返回 `truncated: true`），
  截断必须如实记录，不能悄悄当成全文——否则以后引用会把残缺当原文。

## 记录类型

### 1. manifest（可选，一行，放在最前）

```json
{"type":"manifest","schema":"doubao-chat-export@1","exportedAt":"2026-12-23T02:00:00Z","source":"doubao-work","conversations":26}
```

### 2. conversation（每个会话一行）

```json
{"type":"conversation","id":"38461536988029186","title":"C盘清理技能","projectName":"MagpiePlugin","createdAt":"2026-12-23T01:43:15Z","updatedAt":"2026-12-23T02:10:00Z","source":"doubao-work"}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 会话 ID。用它做文件主键，别用标题 |
| `title` | 是 | 会话标题 |
| `projectName` | 否 | 所属项目/工作区；`null` 表示无项目 |
| `createdAt` / `updatedAt` | 否 | ISO 8601。排序与时间筛选都用它 |
| `source` | 否 | 来源，默认 `doubao-work` |

### 3. turn（每个轮次一行）

```json
{"type":"turn","conversationId":"38461536988029186","index":0,"status":"done","time":"2026-12-23T01:43:20Z"}
```

`index` 从 0 起、单会话内唯一；`status` 原样保留（`done` / `interrupted` / `error` 等）。

### 4. item（每条消息或工具调用一行）

```json
{"type":"item","conversationId":"38461536988029186","turnIndex":0,"role":"user","kind":"message","time":"2026-12-23T01:43:20Z","text":"检查清理 c 盘","truncated":false}
```

| 字段 | 取值 |
| --- | --- |
| `role` | `user` / `assistant` / `tool` / `system` |
| `kind` | `message` / `tool_call` / `tool_result` / `notice` |
| `text` | 纯文本正文。多模态附件**只写占位说明**（如 `[图片：3 张，未导出]`），不塞 base64 |
| `truncated` | 源端截断过就写 `true` |
| `time` | ISO 8601，可空 |

## 导出器要做到的四件事

1. **分页**：会话列表按 `cursor` 翻到底（`has_more` 为 true 就继续），不要只取第一页。
2. **逐轮拉取**：单会话按 `turn_limit` + `cursor` **从最新往旧翻**，每翻到一页就
   把该页的 `turn`/`item` 行 append 到文件，再取下一页——不要在内存里攒整会话。
3. **如实记录截断**：条目带 `truncated` 就写 `truncated: true`，并在 manifest 的
   `notes` 里说明"部分条目被服务端截断"。
4. **只导有权限的会话**：导出范围就是这个账号能读到的会话，不猜测、不补造。

## 豆包侧导出指令（可直接粘给豆包 agent）

> 用 `im_list_conversations` 翻页列出我的全部会话（cursor 翻到 `has_more=false`），
> 按 `docs/doubao-chat-export.md` 的 `doubao-chat-export@1` 格式，把每个会话连同全部轮次
> 写成一个 JSONL 文件（建议 `E:\exports\doubao-<日期>.jsonl`）。单会话用
> `im_get_conversation_messages` 按 `turn_limit`+`cursor` 从最新往旧翻，每页立刻 append 落盘，
> 不要一次拉全量到内存。条目 `truncated: true` 的照实写。只导出我有权限的会话；
> 导出完成后报告：会话数、轮数、条数、文件大小、被截断条目数。

指定单个会话：把上面第一句换成"用 `im_get_conversation_messages` 导出会话 `<id>`"，其余不变。
