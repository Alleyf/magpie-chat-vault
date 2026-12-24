// magpie tool plugin entry for the chat vault.
//
// Two halves, one process:
//   1) the tools below, exposed to every agent through magpie's MCP server
//      (they appear as magpie-chat-vault_<tool>);
//   2) the page's localhost service (vaultsvc.mjs), started here at plugin load
//      so the page has a live channel the moment magpie opens it.
//
// IMPORTANT: export only this one plugin function — magpie calls every exported
// function as a plugin. All real logic lives in lib.mjs / sources.mjs.
import { tool } from "@opencode-ai/plugin";
import {
  importPath, parseExportFile, ingestConversations, listConversations, searchVault,
  getConversation, exportConversations, vaultStats, removeConversations, syncMirror,
  readIndex, vaultDir,
} from "./lib.mjs";
import { listSources, scanSource, loadCandidate, keyToId } from "./sources.mjs";
import { startVaultService, resolvePort, DEFAULT_PORT } from "./vaultsvc.mjs";

// Start the page service once per host.
//
// Binding has to outlast a restart: magpie kills and respawns the host whenever
// the plugin's files change, and the old host can keep 43871 for a while after
// the new one boots. A short retry (it used to be 6 × 700 ms) loses that race and
// the loss is permanent — the promise resolves null, nothing tries again, and the
// frame sits on "127.0.0.1 拒绝连接" until someone toggles the plugin. So: retry
// with backoff for a long window, and if it still loses, keep a slow background
// loop that binds the moment the port frees.
let servicePromise = null;
let retrying = false;

const BIND_WINDOW_MS = 90_000;

async function bindWithRetry() {
  const deadline = Date.now() + BIND_WINDOW_MS;
  let wait = 250;
  for (;;) {
    const svc = await startVaultService({ port: resolvePort() }).catch(() => null);
    if (svc) {
      console.error(`[chat-vault] service on ${svc.url}`);
      return svc;
    }
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(2000, Math.round(wait * 1.6));
  }
}

// Settle for "not now" without settling for "never": one slow probe every 5 s.
function keepTrying() {
  if (retrying) return;
  retrying = true;
  const tick = async () => {
    const svc = await startVaultService({ port: resolvePort() }).catch(() => null);
    if (svc) {
      retrying = false;
      servicePromise = Promise.resolve(svc);
      console.error(`[chat-vault] service on ${svc.url} (retried)`);
      return;
    }
    setTimeout(tick, 5000);
  };
  setTimeout(tick, 5000);
}

function ensureService() {
  if (!servicePromise) {
    servicePromise = bindWithRetry().then((svc) => {
      if (svc) return svc;
      console.error(`[chat-vault] port ${resolvePort()} still held; will keep retrying in the background`);
      keepTrying();
      return null;
    });
  }
  return servicePromise;
}
ensureService();

function mirrorNote(res) {
  return res.where === "plugins.json"
    ? "页面「对话仓」已同步，重新打开即可看到。"
    : `注意：plugins.json 里没有本插件条目，镜像写到了 ${res.where}，页面可能读不到；请确认插件已通过 magpie plugin add 安装。`;
}

// Tools must answer now: the bind window above can be 90 s long, and no tool call
// should sit behind it. A tool only needs to report whether the page is up, so it
// waits at most a moment and otherwise says "still starting".
async function serviceNote() {
  const current = servicePromise;
  if (!current) return notYet();
  const svc = await Promise.race([
    current,
    new Promise((r) => setTimeout(() => r("pending"), 1200)),
  ]);
  if (svc === "pending") return notYet();
  return svc
    ? `页面服务在线：${svc.url}`
    : notYet();
}

function notYet() {
  return `页面服务还没起来（端口 ${resolvePort()} 可能被别的实例占用），宿主正在后台重试；工具不依赖它，正常可用。`;
}

export const ChatVaultTools = async () => ({
  tool: {
    scan: tool({
      description:
        "扫描本机已有的会话库，列出可导入的会话（Chat vault scan）。source 省略时先返回有哪些来源、路径和是否可用。来源：magpie（默认 agent 的 opencode 会话库）/ doubao（豆包工作 trajectory）/ claude（Claude Code）/ codex（Codex rollout，zstd）。只读扫描，不写任何东西；拿到 key 后用 import 的 keys 导入。",
      args: {
        source: tool.schema.enum(["magpie", "doubao", "claude", "codex"]).optional()
          .describe("来源；省略则只列来源与可用性"),
        limit: tool.schema.number().int().min(1).max(500).optional().describe("最多列多少个会话，默认 200"),
      },
      async execute(args) {
        if (!args.source) {
          return JSON.stringify({
            sources: listSources(),
            hint: "选一个 source 再调一次；页面「扫描导入」也能直接做。",
            service: await serviceNote(),
          }, null, 2);
        }
        const r = scanSource(args.source, { limit: args.limit || 200 });
        const imported = new Set(readIndex().conversations.map((c) => String(c.id)));
        return JSON.stringify({
          source: r.source,
          note: r.note || null,
          count: r.candidates.length,
          candidates: r.candidates.map((c) => ({
            key: c.key, title: c.title, projectName: c.projectName,
            updatedAt: c.updatedAt, approxItems: c.approxItems, imported: imported.has(keyToId(c.key)),
          })),
        }, null, 2);
      },
    }),

    import: tool({
      description:
        "导入会话进本地对话仓（Chat vault import）。三种入口：path 导入导出包（doubao-chat-export@1 JSONL/JSON，或整份 {conversations:[]}）；keys 导入 scan 扫到的会话（doubao:<id>、opencode:<sessionId>、claude:<文件路径>、codex:<文件路径>）；source+all=true 导入该来源最近的会话。",
      args: {
        path: tool.schema.string().optional().describe("导出包文件或目录的绝对路径"),
        keys: tool.schema.array(tool.schema.string()).optional().describe("scan 返回的 key 列表"),
        source: tool.schema.enum(["magpie", "doubao", "claude", "codex"]).optional()
          .describe("配合 all=true：导入该来源最近的会话"),
        all: tool.schema.boolean().optional().describe("导入该来源扫描到的全部会话（与 source 连用）"),
        mode: tool.schema.enum(["replace", "merge", "skip"]).optional()
          .describe("重复会话：replace 覆盖（默认）/ merge 按轮次合并 / skip 跳过"),
        dryRun: tool.schema.boolean().optional().describe("只解析并报告会导入多少，不落盘"),
      },
      async execute(args) {
        const mode = args.mode || "replace";

        if (args.path) {
          if (args.dryRun) {
            const { manifest, conversations } = parseExportFile(args.path);
            return JSON.stringify({
              dryRun: true, path: args.path, schema: manifest?.schema || null,
              wouldImport: conversations.length,
              items: conversations.map((c) => ({ id: c.meta.id, title: c.meta.title, turns: c.turns.length })),
            }, null, 2);
          }
          const r = importPath(args.path, { mode });
          return JSON.stringify({ ...r, vaultDir: vaultDir(), page: mirrorNote(syncMirror(readIndex())) }, null, 2);
        }

        let keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
        if (args.source && args.all) {
          keys = scanSource(args.source, { limit: 200 }).candidates.map((c) => c.key);
        }
        if (!keys.length) {
          return JSON.stringify({ imported: 0, error: "给 path、或 keys、或 source+all=true。" }, null, 2);
        }

        const convs = [];
        const failed = [];
        for (const key of keys) {
          try {
            const conv = loadCandidate(key);
            if (conv && conv.turns.length) convs.push(conv);
            else failed.push({ key, reason: "读不到内容（文件已删，或该来源需要 Bun 运行时）" });
          } catch (e) {
            failed.push({ key, reason: String(e && e.message ? e.message : e) });
          }
        }
        const stats = convs.length
          ? ingestConversations(convs, { mode })
          : { imported: 0, updated: 0, skipped: 0, conversations: [] };
        return JSON.stringify({
          ...stats, failed, vaultDir: vaultDir(), page: mirrorNote(syncMirror(readIndex())),
        }, null, 2);
      },
    }),

    list: tool({
      description:
        "列出对话仓里的会话（Chat vault list）。用户问「我有哪些历史对话」「某段时间/某个项目聊过什么」时先用它；返回标题、项目、创建/更新时间、轮数、条数、字符数和开头摘要。关键词只匹配索引，搜正文用 search。",
      args: {
        query: tool.schema.string().optional().describe("关键词，空格分隔（AND），匹配标题/项目/摘要"),
        project: tool.schema.string().optional().describe("按项目名过滤"),
        from: tool.schema.string().optional().describe("更新时间下界，ISO 日期，如 2026-12-01"),
        to: tool.schema.string().optional().describe("更新时间上界，如 2026-12-31"),
        sort: tool.schema.enum(["recent", "size", "title"]).optional().describe("recent 最近（默认）/ size 体量 / title 标题"),
        limit: tool.schema.number().int().min(1).max(500).optional().describe("最多返回几条，默认 50"),
      },
      async execute(args) {
        return JSON.stringify({ vaultDir: vaultDir(), ...listConversations(args) }, null, 2);
      },
    }),

    search: tool({
      description:
        "在对话仓正文里做全文检索（Chat vault full-text search）。用户问「之前那次讨论里说过什么」「哪个会话提过 X」时用；每条命中返回会话 id、命中次数和上下文片段，再按 id 用 get 读全文。",
      args: {
        query: tool.schema.string().describe("关键词，空格分隔（AND），大小写不敏感"),
        project: tool.schema.string().optional().describe("限定项目名"),
        contextChars: tool.schema.number().int().min(40).max(600).optional().describe("片段上下文长度，默认 120"),
        limit: tool.schema.number().int().min(1).max(50).optional().describe("最多返回几个会话，默认 10"),
      },
      async execute(args) {
        return JSON.stringify(searchVault(args), null, 2);
      },
    }),

    get: tool({
      description:
        "按会话 id 或标题读全文（Chat vault get）。默认返回整理好的 Markdown（轮次 + 角色 + 工具调用标记），长会话可用 maxChars 截断。",
      args: {
        id: tool.schema.string().describe("会话 id（如 doubao:38461536988029186）或完整标题"),
        format: tool.schema.enum(["markdown", "json"]).optional().describe("markdown（默认）或 json（原始结构）"),
        maxChars: tool.schema.number().int().min(2000).optional().describe("markdown 最大字符数；省略不截断"),
      },
      async execute(args) {
        const r = getConversation(args.id, { format: args.format || "markdown", maxChars: args.maxChars });
        if (!r.found) return JSON.stringify(r, null, 2);
        if (r.markdown && r.markdown.length > 120000) {
          r.markdown = r.markdown.slice(0, 120000) + "\n\n> …（超出单次返回上限，改用 maxChars 分段或 export 落盘）";
          r.clipped = true;
        }
        return JSON.stringify(r, null, 2);
      },
    }),

    export: tool({
      description:
        "把对话仓里的会话导出成文件（Chat vault export），写到 <vault>/exports/ 下并返回绝对路径。可按 ids 指定，或按 query（全文检索命中）指定，都不给则导出全部。默认合并成一个文件（markdown 带目录）；split=true 则每个会话一个文件。",
      args: {
        ids: tool.schema.array(tool.schema.string()).optional().describe("要导出的会话 id 列表"),
        query: tool.schema.string().optional().describe("按全文检索命中导出"),
        format: tool.schema.enum(["markdown", "json", "jsonl"]).optional().describe("默认 markdown"),
        name: tool.schema.string().optional().describe("文件名前缀，默认 chat-vault"),
        split: tool.schema.boolean().optional().describe("true 则每个会话单独一个文件，默认合并成一个"),
      },
      async execute(args) {
        return JSON.stringify(exportConversations(args), null, 2);
      },
    }),

    stats: tool({
      description: "对话仓规模统计（Chat vault stats）：会话数、轮数、条数、字符数、按项目分布、磁盘占用。",
      args: {},
      async execute() {
        return JSON.stringify({ ...vaultStats(), pageService: await serviceNote() }, null, 2);
      },
    }),

    remove: tool({
      description: "从对话仓移除会话（Chat vault remove）。只清空本地副本并更新索引，不动任何原始来源。",
      args: {
        ids: tool.schema.array(tool.schema.string()).describe("要移除的会话 id 列表"),
      },
      async execute(args) {
        const r = removeConversations(args.ids);
        return JSON.stringify({
          ...r,
          note: r.removed.length ? "已移除并同步页面。" : "没有匹配的会话 id，未做改动。",
        }, null, 2);
      },
    }),

    sync: tool({
      description: "把对话仓索引重新推到 magpie 的 options.vault 供页面读取，并报告页面服务端口（Chat vault sync）。",
      args: {},
      async execute() {
        const r = syncMirror(readIndex());
        return JSON.stringify({
          ...r, note: mirrorNote(r), service: await serviceNote(),
          pagePort: resolvePort(), defaultPort: DEFAULT_PORT,
        }, null, 2);
      },
    }),
  },
});
