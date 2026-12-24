// Scan + service tests. Fixtures are synthesized under a temp dir so the real
// session stores are never touched, and the roots are pointed there through the
// same env overrides the plugin honours at runtime.
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = join(tmpdir(), `chat-vault-scan-${Date.now()}`);
const cfg = join(root, "cfg");
const doubaoRoot = join(root, "doubao-sessions");
const claudeRoot = join(root, "claude-projects");
const codexRoot = join(root, "codex-sessions");

process.env.MAGPIE_CHAT_VAULT_CONFIG_DIR = cfg;
process.env.MAGPIE_CHAT_VAULT_DOUBAO_ROOT = doubaoRoot;
process.env.MAGPIE_CHAT_VAULT_CLAUDE_ROOT = claudeRoot;
process.env.MAGPIE_CHAT_VAULT_CODEX_ROOT = codexRoot;
process.env.MAGPIE_CHAT_VAULT_OPENCODE_DB = join(root, "no-such.db");

const { listSources, scanSource, loadCandidate, roots, keyToId } = await import("../sources.mjs");
const { readIndex, ingestConversations, getConversation, searchVault } = await import("../lib.mjs");
const { startVaultService } = await import("../vaultsvc.mjs");

let pass = 0;
let fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

/* ---------- fixtures ---------- */

function doubaoFixture(id, assignment, records) {
  const dir = join(doubaoRoot, id);
  mkdirSync(join(dir, "agents", "m_test", "system"), { recursive: true });
  writeFileSync(join(dir, "assignment.md"), assignment, "utf8");
  writeFileSync(
    join(dir, "agents", "m_test", "system", "trajectory.jsonl"),
    records.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8"
  );
}

function claudeFixture(slug, uuid, lines) {
  mkdirSync(join(claudeRoot, slug), { recursive: true });
  writeFileSync(join(claudeRoot, slug, `${uuid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

mkdirSync(doubaoRoot, { recursive: true });
doubaoFixture(
  "38460000000000001",
  // Append-only log: the newest request names the conversation. The last turn here
  // ("ok 继续") says nothing, so the one before it is what a reader would call it.
  "## [2026-12-22T10:00:00Z] 需求\n\n把 C 盘清一下，先看占用。\n" +
  "## [2026-12-22T10:30:00Z] 需求\n接着把飞书 6.76 GB 缓存也清掉\n" +
  "## [2026-12-22T10:40:00Z] 需求\nok 继续\n",
  [
    { role: "user", content: "把 C 盘清一下，先看占用。" },
    { role: "assistant", content: "先看各目录的体积。", tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: { cmd: "du -sh" } } }] },
    { role: "tool", content: "12G\tC:/Windows" },
    { role: "user", content: "飞书缓存也清掉。" },
    { role: "assistant", content: [{ type: "text", text: "已清理飞书 6.76 GB 缓存。" }] },
  ]
);

doubaoFixture("38460000000000002", "", [
  { role: "user", content: "没有 assignment 的会话也要能扫到。" },
  { role: "assistant", content: "收到。" },
]);

claudeFixture("E--MagpiePlugin", "aaaa-1111", [
  { type: "mode", mode: "normal", sessionId: "aaaa-1111" },
  { type: "user", cwd: "E:\\MagpiePlugin", sessionId: "aaaa-1111", message: { role: "user", content: "给插件加个扫描按钮" } },
  { type: "assistant", sessionId: "aaaa-1111", message: { role: "assistant", content: [{ type: "text", text: "好，先看现有页面。" }, { type: "tool_use", name: "Read", input: { file_path: "page/app.js" } }] } },
  { type: "user", sessionId: "aaaa-1111", message: { role: "user", content: [{ type: "tool_result", content: "…" }] } },
]);

/* ---------- tests ---------- */

console.log("sources");
const sources = listSources();
ok(sources.length === 4, "四类来源都在列表里", JSON.stringify(sources.map((s) => s.id)));
ok(sources.find((s) => s.id === "doubao")?.available === true, "doubao 根目录被识别");
ok(sources.find((s) => s.id === "claude")?.available === true, "claude 根目录被识别");
ok(sources.find((s) => s.id === "magpie")?.available === false, "opencode.db 缺失时标为不可用");
ok(roots().doubao === doubaoRoot, "环境变量覆盖 doubao 根");

console.log("scan doubao");
const dscan = scanSource("doubao");
ok(dscan.candidates.length === 2, "扫到 2 个豆包会话", String(dscan.candidates.length));
const withTitle = dscan.candidates.find((c) => c.raw === "38460000000000001");
ok(withTitle && withTitle.title.includes("飞书") && !withTitle.title.includes("C 盘"),
  "标题取最新一轮的实质需求，而不是第一轮或最后的「ok 继续」", withTitle && withTitle.title);
ok(dscan.candidates.every((c) => c.key.startsWith("doubao:")), "key 带来源前缀");
ok(dscan.candidates.every((c) => c.approxItems > 0), "给出体量估算");

console.log("load doubao");
const dconv = loadCandidate("doubao:38460000000000001");
ok(dconv && dconv.meta.id === "doubao:38460000000000001", "id 与 key 一致");
ok(dconv.meta.title.includes("飞书"), "抽屉标题与候选标题同一口径", dconv.meta.title);
ok(dconv.turns.length === 2, "按 user 消息切出 2 轮", String(dconv.turns.length));
const flat = dconv.turns.flatMap((t) => t.items);
ok(flat[0].role === "user", "首条是 user");
ok(flat.some((i) => i.kind === "tool_call" && i.text.startsWith("Bash")), "tool_calls 落成 tool_call 条目");
ok(flat.some((i) => i.kind === "tool_result" && i.text.includes("C:/Windows")), "tool 角色落成 tool_result");
ok(flat.some((i) => i.text.includes("6.76 GB")), "数组形式 content 被拼成文本");
ok(dconv.meta.updatedAt != null, "有更新时间");

console.log("load claude");
const cscan = scanSource("claude");
ok(cscan.candidates.length === 1, "扫到 1 个 claude 会话", String(cscan.candidates.length));
const ckey = cscan.candidates[0].key;
const cconv = loadCandidate(ckey);
ok(cconv && cconv.turns.length === 1, "tool_result 不回灌成新一轮", cconv && String(cconv.turns.length));
const citems = cconv.turns[0].items;
ok(citems.some((i) => i.kind === "tool_call" && i.text.startsWith("Read")), "tool_use 变成 tool_call");
ok(cconv.meta.projectName === "MagpiePlugin", "项目名取 cwd 目录名", cconv.meta.projectName);
ok(!cconv.turns.flatMap((t) => t.items).some((i) => i.text === ""), "没有空条目");
ok(keyToId(ckey) === cconv.meta.id, "claude 的 key 归一成落库 id", `${keyToId(ckey)} vs ${cconv.meta.id}`);

console.log("ingest");
const stats = ingestConversations([dconv, cconv]);
ok(stats.imported === 2, "首次导入 2 个", JSON.stringify(stats));
const index = readIndex();
ok(index.conversations.length === 2, "索引里有 2 条");
const again = ingestConversations([dconv], { mode: "skip" });
ok(again.skipped === 1, "skip 模式跳过重复");
const merged = ingestConversations([dconv], { mode: "merge" });
ok(merged.updated === 1, "merge 模式记为更新");
const read = getConversation("doubao:38460000000000001", { format: "markdown" });
ok(read.found && read.markdown.includes("飞书"), "get 能读回正文");
ok(read.markdown.includes("tool_call") || read.markdown.includes("Bash"), "markdown 保留工具调用");
const hits = searchVault({ query: "飞书" });
ok(hits.results.length === 1, "全文检索命中 1 个会话", JSON.stringify(hits.results.map((h) => h.id)));

console.log("service");
const { resolveToken } = await import("../vaultsvc.mjs");
// magpie restarts the plugin host whenever its files change; a token drawn per
// start would 403 the page that is already open ("token" in the drawer instead of
// the conversation), so it has to survive restarts.
const t1 = resolveToken();
const t2 = resolveToken();
ok(/^[0-9a-f]{32}$/.test(t1), "令牌是 32 位十六进制", t1);
ok(t1 === t2, "令牌跨重启稳定（存在库目录的 .token）");
ok(readFileSync(join(cfg, "chat-vault", ".token"), "utf8").trim() === t1, ".token 落在库目录");

const svc = await startVaultService({ port: 43917 });
ok(!!svc, "服务起来了");
if (svc) {
  const page = await fetch(svc.url);
  const html = await page.text();
  ok(page.status === 200, "GET / 200");
  ok(html.includes(`data-token="${svc.token}"`), "token 落在 body 属性上");
  ok(html.includes('src="/app.js"') && html.includes('href="/app.css"'), "页面引用独立 css/js 路由");
  ok(!html.includes("__VAULT_TOKEN__"), "占位已擦除");
  ok(!html.includes("window.__VAULT_BOOT__"), "不再往 HTML 里塞 JSON");

  const css = await fetch(`${svc.url}app.css`);
  const js = await fetch(`${svc.url}app.js`);
  ok(css.status === 200 && (css.headers.get("content-type") || "").startsWith("text/css"), "GET /app.css");
  ok(js.status === 200 && (js.headers.get("content-type") || "").includes("javascript"), "GET /app.js");
  ok(/function md\(/.test(await js.text()), "页面自带极简 markdown 渲染器（离线，不引外部库）");

  const dark = await (await fetch(`${svc.url}?theme=dark`)).text();
  ok(dark.includes('data-theme="dark"'), "?theme=dark 生效");

  const stateRes = await fetch(`${svc.url}api/state?t=${svc.token}`);
  const state = await stateRes.json();
  ok(state.ok && state.state.vault.stats.conversations === 2, "/api/state 返回库规模");
  // The page groups by origin; a summary without `source` silently collapses into
  // one "other" bucket, so the field has to survive the trip to the browser.
  ok(state.state.vault.conversations.every((c) => typeof c.source === "string" && c.source),
    "/api/state 的每条会话都带 source（页面按来源分组靠它）");

  const bad = await fetch(`${svc.url}api/state`);
  ok(bad.status === 403, "缺 token 403");

  const evil = await fetch(`${svc.url}api/state?t=${svc.token}`, { headers: { origin: "https://evil.example" } });
  ok(evil.status === 403, "外来 Origin 403");

  const same = await fetch(`${svc.url}api/state?t=${svc.token}`, { headers: { origin: "http://127.0.0.1:43917" } });
  ok(same.status === 200, "同源 POST 带 Origin 时放行");

  const nullOrigin = await fetch(`${svc.url}api/state?t=${svc.token}`, { headers: { origin: "null" } });
  ok(nullOrigin.status === 200 && nullOrigin.headers.get("access-control-allow-origin") === "null", "沙箱 null origin 放行并回 ACAO");

  // The page frame itself must carry no inline script (the frame's CSP refuses
  // it), must load magpie's bridge, and must hand off to boot.js.
  const shell = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  ok(/<script src="_magpie\/bridge\.js"><\/script>/.test(shell), "跳转页加载 magpie bridge");
  ok(/<script src="boot\.js"><\/script>/.test(shell), "跳转页引用 boot.js");
  ok(!/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/.test(shell), "跳转页没有内联脚本");
  ok(!/<iframe/i.test(shell), "跳转页不嵌子框架（页面 CSP 不放行）");
  const boot = readFileSync(new URL("../page/boot.js", import.meta.url), "utf8");
  ok(boot.includes("magpie.service") && boot.includes("location.replace"), "boot.js 用 bridge 的 service 地址直接跳转");
  ok(!/fetch\(|XMLHttpRequest|new WebSocket/.test(boot), "boot.js 不做网络探测（CSP connect-src 为 none）");

  // A sandboxed frame's POST is cross-origin, so the browser sends a preflight
  // first: without an answer every action dies as "Failed to fetch".
  const pre = await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "OPTIONS",
    headers: {
      origin: "null",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  ok(pre.status === 204, "预检 OPTIONS 204", String(pre.status));
  ok((pre.headers.get("access-control-allow-methods") || "").includes("POST"), "预检允许 POST");
  ok((pre.headers.get("access-control-allow-origin") || "") === "null", "预检回 ACAO null");

  const plainPost = await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "text/plain;charset=UTF-8", origin: "null" },
    body: JSON.stringify({ action: "stats" }),
  });
  ok(plainPost.status === 200, "text/plain 的 action 仍被接收（免预检）", String(plainPost.status));

  const scanRes = await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "scan", source: "doubao" }),
  });
  const scanJson = await scanRes.json();
  ok(scanJson.ok && scanJson.scan.candidates.length === 2, "页面侧扫描可用");
  ok(scanJson.scan.candidates.every((c) => typeof c.imported === "boolean"), "扫描结果带已导入标记");

  const convRes = await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "conversation", id: "doubao:38460000000000001" }),
  });
  const convJson = await convRes.json();
  ok(convJson.ok && convJson.found, "页面侧能读会话");
  ok(Array.isArray(convJson.turns) && convJson.turns.length > 0, "会话以结构化 turns 返回");
  ok(convJson.turns.every((t) => Array.isArray(t.items) && t.items.every((it) => typeof it.text === "string")), "items 带纯文本");
  // The drawer renders markdown itself; the server keeps sending structured turns,
  // so the page is not forced to consume the export-oriented markdown dialect.
  ok(!("markdown" in convJson), "服务端仍返回结构化 turns，不把导出的 markdown 当数据源");

  // A drawer opens on the newest page, so the window must be anchored at the end.
  ok(convJson.window && convJson.window.end === convJson.window.total, "默认返回最后一段（window 锚在末尾）");
  ok(convJson.window.end - convJson.window.start ===
    convJson.turns.reduce((n, t) => n + t.items.length, 0), "window 宽度与实际条数一致");

  const postConv = (body) => fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "conversation", id: "doubao:38460000000000001", ...body }),
  }).then((r) => r.json());

  const tail = await postConv({ limit: 1 });
  ok(tail.window.end === tail.window.total && tail.window.start === tail.window.total - 1,
    "limit=1 拿到的是最新一条", JSON.stringify(tail.window));
  ok(tail.hasEarlier === (tail.window.start > 0), "hasEarlier 与窗口起点一致");

  const older = await postConv({ limit: 1, end: tail.window.start });
  ok(older.window.end === tail.window.start, "end 参数向上翻一页");
  ok(older.turns[0].items[0].text !== tail.turns[0].items[0].text, "翻页取到的是更早的另一条");
  ok(older.window.total === tail.window.total, "翻页时总数不变");

  const appJs = readFileSync(new URL("../page/app.js", import.meta.url), "utf8");
  ok(/data-group=/.test(appJs) && /按来源/.test(appJs) && /按项目/.test(appJs), "页面有分组开关（按来源 / 按项目）");
  ok(/candGroups\s*\(/.test(appJs) && /data-check-group=/.test(appJs), "扫描候选先分组，且每组可整组选");
  ok(/groupRows\s*\(/.test(appJs) && /group-key|groupKey\s*\(/.test(appJs), "页面把列表切成组再画");
  const appCss = readFileSync(new URL("../page/app.css", import.meta.url), "utf8");
  ok(/\.group-head\s*\{/.test(appCss) && /position:\s*sticky/.test(appCss), "组头有样式且粘顶");

  // The host is respawned on every file change while the old one still holds the
  // port; giving up after a few seconds leaves the page on "connection refused"
  // for the rest of the session, so the bind must keep trying.
  const indexSrc = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  ok(/keepTrying\s*\(/.test(indexSrc), "端口被占时保留后台重试，不永久放弃");
  ok(!/tries\s*=\s*6/.test(indexSrc), "不再用 6 次短重试就收手");

  const importRes = await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "import", keys: ["doubao:38460000000000002"], mode: "skip" }),
  });
  const importJson = await importRes.json();
  ok(importJson.ok && importJson.stats.imported === 1, "页面侧导入成功", JSON.stringify(importJson.stats));
  ok(importJson.state.vault.conversations.length === 3, "导入后 state 立刻更新");

  // The page speaks in files/count; the library speaks in path/conversations.
  // A mismatch here is invisible in the UI except as "导出了 0 个文件".
  const exportJson = await (await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "export", ids: ["doubao:38460000000000001"], format: "markdown" }),
  })).json();
  ok(exportJson.ok, "页面侧导出成功");
  ok(exportJson.count === 1, "导出回报真正写出的会话数", String(exportJson.count));
  ok(Array.isArray(exportJson.files) && exportJson.files.length === 1, "导出回报文件列表");
  ok(/\.md$/.test(exportJson.files[0]) && existsSync(exportJson.files[0]), "导出的文件真的在磁盘上");
  ok(exportJson.files[0] === exportJson.path, "files 与 path 指向同一个文件");
  // Only the page asks for the file manager; an agent export must stay silent.
  ok(exportJson.revealed === false, "没要求时不弹文件管理器");
  // The page asks for the file manager unless the URL says ?preview=1 (headless runs).
  ok(/reveal:\s*REVEAL/.test(appJs), "页面导出时请求打开所在文件夹");
  ok(/const REVEAL = !new URLSearchParams\(location\.search\)\.has\("preview"\)/.test(appJs),
    "只有 ?preview=1 时才不弹文件管理器");

  // An empty id list must not be read as "export everything".
  const emptyExport = await (await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "export", ids: [], format: "markdown" }),
  })).json();
  ok(emptyExport.ok === false && /没有指定/.test(emptyExport.error || ""), "空 id 列表不会导出全库");

  // Full-text search from the page (the toolbar's 正文 mode).
  const searchJson = await (await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "search", query: "飞书" }),
  })).json();
  ok(searchJson.ok && Array.isArray(searchJson.results), "页面能请求全文检索");
  ok(searchJson.results.every((r) => r.id && typeof r.snippet === "string" && typeof r.hits === "number"),
    "检索结果带 id / 片段 / 命中次数");
  ok(searchJson.results.every((r) => typeof r.source === "string" && r.source), "检索结果带来源（页面要标出处）");

  const emptySearch = await (await fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "search", query: "  " }),
  })).json();
  ok(emptySearch.ok && emptySearch.results.length === 0, "空查询返回空结果而不是全库");

  const doExport = (body) => fetch(`${svc.url}api/action?t=${svc.token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "export", ...body }),
  }).then((r) => r.json());

  const two = ["doubao:38460000000000001", "claude:aaaa-1111"];

  // 合并导出: several conversations into one document, with a table of contents.
  // This is the difference between "a folder of files" and "one thing you can
  // hand to someone".
  const mergedExp = await doExport({ ids: two, format: "markdown" });
  ok(mergedExp.ok && mergedExp.files.length === 1, "合并导出只写一个文件", JSON.stringify(mergedExp.files));
  const mergedMd = readFileSync(mergedExp.files[0], "utf8");
  ok(mergedMd.startsWith("# 对话仓导出 · 2 个会话"), "合并文件带总标题和会话数", mergedMd.slice(0, 30));
  ok(mergedMd.includes("## 目录"), "合并文件带目录");
  ok(/## 01\. /.test(mergedMd) && /## 02\. /.test(mergedMd), "每个会话是一个编号小节");
  ok(mergedMd.includes("飞书"), "合并文件里是正文，不是标题清单");

  // 分别导出: one file per conversation, and two exports in one second must not
  // land on the same name.
  const splitExp = await doExport({ ids: two, format: "markdown", split: true });
  ok(splitExp.ok && splitExp.files.length === 2 && splitExp.split === true, "分别导出写 N 个文件", JSON.stringify(splitExp.files));
  ok(splitExp.files.every((p) => existsSync(p)), "分别导出的文件都在磁盘上");
  ok(new Set(splitExp.files).size === 2, "同一秒内的两次导出不互相覆盖");

  const jsonExp = await doExport({ ids: two, format: "json" });
  const jsonDoc = JSON.parse(readFileSync(jsonExp.files[0], "utf8"));
  ok(jsonDoc.conversations.length === 2, "JSON 合并导出含两个会话");

  const jsonlExp = await doExport({ ids: two, format: "jsonl" });
  const jsonlLines = readFileSync(jsonlExp.files[0], "utf8").trim().split("\n").map((l) => JSON.parse(l));
  ok(jsonlLines[0].type === "manifest" && jsonlLines[0].conversations === 2, "JSONL 清单写明会话数");

  await svc.close();
}

console.log("window + caches");
const { conversationWindow, loadConversation } = await import("../lib.mjs");
const one = readIndex().conversations.find((c) => c.id === "doubao:38460000000000001");
const win = conversationWindow("doubao:38460000000000001", { limit: 2, itemChars: 4000, toolChars: 800 });
ok(win.found && win.window.total === one.itemCount, "窗口报告的总条数与索引一致", `${win.window && win.window.total} vs ${one.itemCount}`);
ok(win.window.end === one.itemCount && win.window.start === one.itemCount - 2, "默认窗口贴在末尾", JSON.stringify(win.window));
ok(win.turns.reduce((n, t) => n + t.items.length, 0) === 2, "只物化窗口内的条目");
const winHead = conversationWindow("doubao:38460000000000001", { limit: 1, end: 0, itemChars: 4000, toolChars: 800 });
ok(winHead.window.start === 0 && winHead.window.end === 0 && winHead.hasEarlier === false, "end=0 得到空窗口而不是整段");

// Bodies are written compact (they are the only big files here) and the index stays
// pretty (it is small and worth reading by eye).
const bodyFile = join(cfg, "chat-vault", "conversations", "doubao_38460000000000001.json");
const bodyRaw = readFileSync(bodyFile, "utf8");
ok(!/\n\s{2,}"/.test(bodyRaw), "会话正文按紧凑 JSON 落盘（省一半字节）");
ok(/\n {2}"schemaVersion"/.test(readFileSync(join(cfg, "chat-vault", "index.json"), "utf8")), "索引仍是可读的缩进 JSON");

// The read cache is keyed by file stamp, so a rewrite must be visible immediately.
const beforeTurns = loadConversation("doubao:38460000000000001").turns.length;
const reloaded = loadCandidate("doubao:38460000000000001");
reloaded.turns.push({ index: reloaded.turns.length, status: null, time: null, items: [{ role: "user", kind: "message", time: null, text: "补记一轮", truncated: false }] });
ingestConversations([reloaded], { mode: "merge" });
const afterTurns = loadConversation("doubao:38460000000000001").turns.length;
ok(afterTurns === beforeTurns + 1, "写回后缓存立刻失效（读到新内容）", `${beforeTurns} → ${afterTurns}`);

rmSync(root, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
