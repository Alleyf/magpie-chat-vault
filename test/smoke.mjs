// Smoke test for lib.mjs — runs on plain node, no magpie needed:
//   node test/smoke.mjs
// Builds a throwaway config dir, imports a synthetic doubao-chat-export@1 pack,
// then exercises index / list / search / get / export / stats / mirror.
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  importPath, listConversations, searchVault, getConversation, exportConversations,
  vaultStats, removeConversations, syncMirror, readIndex, layout, readMirror, parseExportText,
} from "../lib.mjs";

const root = mkdtempSync(join(tmpdir(), "chat-vault-test-"));
const env = { ...process.env, MAGPIE_CHAT_VAULT_CONFIG_DIR: root };
writeFileSync(join(root, "plugins.json"), JSON.stringify({
  plugins: [{ spec: "E:\\MagpiePlugin\\magpie-chat-vault", options: {} }],
}, null, 2));

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ok   ${name}`);
  else { failed += 1; console.error(`  FAIL ${name}`, extra === undefined ? "" : extra); }
}

const pack = [
  { type: "manifest", schema: "doubao-chat-export@1", exportedAt: "2026-12-23T02:00:00Z", source: "doubao-work" },
  { type: "conversation", id: "38461536988029186", title: "C盘清理技能", projectName: null, createdAt: "2026-12-23T01:43:15Z", updatedAt: "2026-12-23T02:10:00Z", source: "doubao-work" },
  { type: "turn", conversationId: "38461536988029186", index: 0, status: "done", time: "2026-12-23T01:43:20Z" },
  { type: "item", conversationId: "38461536988029186", turnIndex: 0, role: "user", kind: "message", time: "2026-12-23T01:43:20Z", text: "检查清理 c 盘，飞书缓存 6.76 GB 太大了" },
  { type: "item", conversationId: "38461536988029186", turnIndex: 0, role: "assistant", kind: "message", time: "2026-12-23T01:43:30Z", text: "先看飞书缓存目录占用，再决定删不删。" },
  { type: "item", conversationId: "38461536988029186", turnIndex: 0, role: "assistant", kind: "tool_call", time: "2026-12-23T01:43:31Z", text: "Get-ChildItem $env:APPDATA\\Feishu" },
  { type: "conversation", id: "38461714675394562", title: "复现 zrLLM 并创新 8", projectName: "Torra", createdAt: "2026-12-22T03:00:00Z", updatedAt: "2026-12-22T09:00:00Z" },
  { type: "turn", conversationId: "38461714675394562", index: 0 },
  { type: "item", conversationId: "38461714675394562", turnIndex: 0, role: "user", text: "消融正号的根因怎么确认" },
  { type: "item", conversationId: "38461714675394562", turnIndex: 0, role: "assistant", text: "先代码级确认挂载参数在计算图里，再用可达集合判断上界。", truncated: true },
].map((r) => JSON.stringify(r)).join("\n") + "\n";

const packPath = join(root, "doubao-2026-12-23.jsonl");
writeFileSync(packPath, pack);

console.log("parse + import");
const parsed = parseExportText(pack);
check("解析出 2 个会话", parsed.conversations.length === 2, parsed.conversations.length);
check("首会话 2 条消息", parsed.conversations[0].turns[0].items.length === 3);

const r1 = importPath(packPath, {}, env);
check("导入 2 个会话", r1.imported === 2, JSON.stringify(r1));
check("index.json 落盘", existsSync(layout(env).indexPath));
check("会话文件落盘", existsSync(join(layout(env).convDir, "38461536988029186.json")));

const r2 = importPath(packPath, { mode: "skip" }, env);
check("skip 模式不重复导入", r2.skipped === 2 && r2.imported === 0, JSON.stringify(r2));

console.log("list");
const all = listConversations({}, env);
check("list 总数 2", all.total === 2, all.total);
check("list 最近在前", all.conversations[0].id === "38461536988029186", all.conversations[0].id);
check("list 按项目过滤", listConversations({ project: "torra" }, env).total === 1);
check("list 关键词命中标题", listConversations({ query: "zrLLM" }, env).total === 1);

console.log("search");
const s = searchVault({ query: "缓存" }, env);
check("正文检索命中 1 个会话", s.total === 1 && s.results[0].id === "38461536988029186", JSON.stringify(s.results));
check("片段带上下文", s.results[0].snippet.includes("缓存"), s.results[0].snippet);
check("多个词 AND", searchVault({ query: "消融 根因" }, env).total === 1);
check("无命中返回 0", searchVault({ query: "不存在的词xyz" }, env).total === 0);

console.log("get");
const g = getConversation("38461536988029186", {}, env);
check("get 找到会话", g.found === true);
check("markdown 含角色标记", g.markdown.includes("**用户**") && g.markdown.includes("🛠 工具调用"), g.markdown.slice(0, 80));
const g2 = getConversation("复现 zrLLM 并创新 8", {}, env);
check("get 支持按标题", g2.found === true && g2.id === "38461714675394562");
check("截断标记保留", g2.markdown.includes("已被服务端截断"));
const g3 = getConversation("38461714675394562", { maxChars: 2000 }, env);
check("maxChars 生效", g3.markdown.length < 2000, g3.markdown.length);

console.log("export");
const md = exportConversations({ ids: ["38461536988029186"], format: "markdown" }, env);
check("导出 markdown 文件", existsSync(md.path) && readFileSync(md.path, "utf8").includes("# C盘清理技能"));
const jl = exportConversations({ format: "jsonl", name: "all" }, env);
check("导出 jsonl 可回灌", existsSync(jl.path) && jl.conversations === 2);
const roundTrip = parseExportText(readFileSync(jl.path, "utf8"));
check("回灌解析一致", roundTrip.conversations.length === 2 && roundTrip.conversations[0].turns[0].items.length === 3);

console.log("stats / mirror");
const st = vaultStats(env);
check("stats 会话数 2", st.conversations === 2, st.conversations);
check("stats 计数条数", st.items === 5, st.items);
check("stats 项目分布", st.projects["（无项目）"] === 1 && st.projects["Torra"] === 1, JSON.stringify(st.projects));
check("stats 磁盘占用 > 0", st.disk.totalBytes > 0);
const m = syncMirror(readIndex(env), env);
check("镜像写入 plugins.json", m.where === "plugins.json", m.where);
const mirror = readMirror(env);
check("镜像含 2 条", mirror.vault.conversations.length === 2);
check("镜像不含正文（只有摘要）", !JSON.stringify(mirror.vault).includes("先看飞书缓存目录占用，再决定删不删。\""), "预览应是截断摘要");

console.log("remove");
const rm = removeConversations(["38461714675394562"], env);
check("移除 1 个会话", rm.removed.length === 1);
check("索引剩 1 条", readIndex(env).conversations.length === 1);

rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
