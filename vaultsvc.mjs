// The page's live channel: a localhost-only HTTP service started by the plugin
// host when the plugin loads.
//
// Why a service at all: a magpie page runs sandboxed with CSP connect-src 'none'
// and no filesystem, so scanning session stores or reading a full conversation is
// impossible from the page itself. The plugin host (this process) has both, so it
// serves the UI and a small JSON API. magpie warms the host when the page is
// requested, so the service is already up when the frame lands.
//
// Shape: three static routes (/ , /app.css , /app.js) plus two API routes. The
// HTML is sent as-is except for the token attribute, so app.html stays a normal
// document you can open and the CSS/JS stay cacheable and independently editable.
//
// Security, because any website can point an iframe at 127.0.0.1:
//   - Host header must be 127.0.0.1:<port> or localhost:<port> (blocks rebinding).
//   - Origin, when present, must be "null" (sandboxed frame) or this service's own
//     origin — a real site's origin is refused. Replies carry
//     Access-Control-Allow-Origin only in those two cases.
//   - Every /api call needs the per-boot token, delivered in the served HTML's
//     data-token attribute. A cross-origin site cannot read that HTML.
//   - Bodies are size-capped, JSON only; the page has no other route to write.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  readIndex, layout, ingestConversations, removeConversations,
  exportConversations, getConversation, searchVault,
} from "./lib.mjs";
import { listSources, scanSource, loadCandidate, keyToId } from "./sources.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PORT = 43871;
const MAX_BODY = 2 * 1024 * 1024;
// A single conversation can hold thousands of items; the drawer opens on the last
// DEFAULT_ITEMS of them and can page further back, up to MAX_ITEMS per request.
// Tool traffic is capped harder than prose: the page keeps it collapsed, so a few
// hundred characters are enough.
const MAX_ITEMS = 600;
const DEFAULT_ITEMS = 200;
const MAX_ITEM_CHARS = 4000;
const MAX_TOOL_CHARS = 800;

function clampInt(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

export function resolvePort(env = process.env) {
  const n = Number(env.MAGPIE_CHAT_VAULT_PORT);
  if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  try {
    const plugins = JSON.parse(readFileSync(layout(env).pluginsPath, "utf8"));
    const entry = (plugins.plugins || []).find((p) => typeof p?.spec === "string" && p.spec.includes("chat-vault"));
    const n2 = Number(entry && entry.options && entry.options.port);
    if (Number.isInteger(n2) && n2 > 0 && n2 < 65536) return n2;
  } catch { /* no config yet: default */ }
  return DEFAULT_PORT;
}

const pageFile = (name) => readFileSync(join(HERE, "page", name), "utf8");

// The token is what keeps /api to this page. It used to be drawn per start, which
// had a nasty edge: the page in magpie's frame is loaded once and keeps the token
// baked into its HTML, so any host restart mid-session turned every later request
// into `{error:"token"}` — the drawer showing a red "token" instead of the talk.
// Keeping it in the vault directory makes it survive restarts; rotation is then a
// deliberate act (delete `.token`), not a side effect of reloading the plugin.
export function resolveToken(env = process.env) {
  const file = join(layout(env).dir, ".token");
  try {
    const t = readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{32}$/i.test(t)) return t;
  } catch { /* first run */ }
  const t = randomBytes(16).toString("hex");
  try {
    mkdirSync(layout(env).dir, { recursive: true });
    writeFileSync(file, t, { mode: 0o600 });
  } catch { /* read-only vault: the fresh token still works for this host */ }
  return t;
}

function stateOf() {
  const index = readIndex();
  const projects = {};
  let turns = 0;
  let items = 0;
  let chars = 0;
  for (const c of index.conversations) {
    turns += c.turnCount || 0;
    items += c.itemCount || 0;
    chars += c.charCount || 0;
    const k = c.projectName || "（无项目）";
    projects[k] = (projects[k] || 0) + 1;
  }
  return {
    vault: {
      updatedAt: index.updatedAt,
      stats: { conversations: index.conversations.length, turns, items, chars, projects },
      conversations: index.conversations.map((c) => ({
        id: c.id, title: c.title, projectName: c.projectName, source: c.source,
        createdAt: c.createdAt, updatedAt: c.updatedAt, turnCount: c.turnCount,
        itemCount: c.itemCount, charCount: c.charCount, preview: c.preview,
      })),
    },
    sources: listSources(),
    paths: { vaultDir: layout().dir },
  };
}

async function action(name, payload) {
  if (name === "scan") {
    const source = String(payload.source || "");
    const r = scanSource(source, { limit: Math.min(Number(payload.limit) || 200, 500) });
    const imported = new Set(readIndex().conversations.map((c) => String(c.id)));
    r.candidates = r.candidates.map((c) => ({ ...c, imported: imported.has(keyToId(c.key)) }));
    return { ok: true, scan: r, state: stateOf() };
  }

  if (name === "import") {
    const keys = Array.isArray(payload.keys) ? payload.keys.map(String) : [];
    if (!keys.length) return { ok: false, error: "没有选择要导入的会话" };
    const convs = [];
    const failed = [];
    for (const key of keys) {
      try {
        const conv = loadCandidate(key);
        if (conv && conv.turns.length) convs.push(conv);
        else failed.push({ key, reason: "读不到内容" });
      } catch (e) {
        failed.push({ key, reason: String(e && e.message ? e.message : e) });
      }
    }
    const stats = convs.length
      ? ingestConversations(convs, { mode: payload.mode || "replace" })
      : { imported: 0, updated: 0, skipped: 0, conversations: [] };
    return { ok: true, stats, failed, state: stateOf() };
  }

  if (name === "conversation") {
    const r = getConversation(String(payload.id || ""), { format: "json" });
    if (!r.found) return { ok: true, found: false, error: r.error };

    // A long conversation is read from its end: what a drawer is opened for is the
    // newest turn. So the window is measured in items and anchored at the tail;
    // `end` walks backwards as the reader asks for earlier turns.
    const all = [];
    for (const t of r.turns || []) {
      for (const it of t.items || []) all.push({ turn: t.index ?? 0, time: t.time || null, it });
    }
    const total = all.length;
    const limit = clampInt(payload.limit, 1, MAX_ITEMS, DEFAULT_ITEMS);
    const end = clampInt(payload.end, 0, total, total);
    const start = Math.max(0, end - limit);

    const turns = [];
    let cur = null;
    for (let i = start; i < end; i += 1) {
      const { turn, time, it } = all[i];
      if (!cur || cur.index !== turn) {
        cur = { index: turn, time: time || null, items: [] };
        turns.push(cur);
      }
      const text = String(it.text || "");
      const isTool = it.kind === "tool_call" || it.kind === "tool_result" || it.role === "tool";
      const cap = isTool ? MAX_TOOL_CHARS : MAX_ITEM_CHARS;
      cur.items.push({
        role: it.role || "assistant",
        kind: it.kind || "message",
        time: it.time || null,
        truncated: !!it.truncated,
        text: text.length > cap ? `${text.slice(0, cap)}\n…（本条过长，已截断）` : text,
      });
    }
    return {
      ok: true, found: true, meta: r.meta, turns,
      window: { start, end, total },
      hasEarlier: start > 0,
    };
  }

  if (name === "remove") {
    const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : [];
    const r = removeConversations(ids);
    return { ok: true, ...r, state: stateOf() };
  }

  if (name === "search") {
    const query = String(payload.query || "").trim();
    if (!query) return { ok: true, query, results: [], total: 0 };
    const r = searchVault({ query, limit: clampInt(payload.limit, 1, 50, 20) });
    return { ok: true, query, ...r };
  }

  if (name === "export") {
    // An id list that is present but empty is a bug in the caller, not a request
    // to export the whole vault — a stray click would otherwise write everything.
    const ids = Array.isArray(payload.ids) ? payload.ids.map(String).filter(Boolean) : null;
    if (ids && !ids.length) return { ok: false, error: "没有指定要导出的会话" };
    const r = exportConversations({ ids: ids || undefined, format: payload.format || "markdown", name: payload.name });
    // Opening the file manager is the last step a person would do by hand after
    // "export", so the page asks for it. Only the page asks (payload.reveal) —
    // agents calling export must not pop windows on someone's desktop.
    const revealed = payload.reveal ? revealInFileManager(r.path) : false;
    // lib writes one archive per call (md / json / jsonl) and reports it as `path`;
    // the page speaks in files so it can say how many landed and where.
    return {
      ok: true,
      files: r.path ? [r.path] : [],
      count: r.conversations || 0,
      format: r.format,
      path: r.path || null,
      revealed,
    };
  }

  return { ok: false, error: `未知动作：${name}` };
}

// "Show in folder", the way a person would finish an export. Explorer highlights
// the file, Finder reveals it, everywhere else the directory opens. Fire and
// forget: explorer.exe exits 1 even when it works, so the status says nothing —
// the return value only means "handed off to the OS".
function revealInFileManager(path) {
  if (!path) return false;
  const win = process.platform === "win32";
  const mac = process.platform === "darwin";
  const exe = win ? "explorer.exe" : mac ? "open" : "xdg-open";
  const args = win ? [`/select,${path}`] : mac ? ["-R", path] : [dirname(path)];
  try {
    spawn(exe, args, { detached: true, stdio: "ignore" }).unref();
    return true;
  } catch {
    return false;
  }
}

// Both guards come down to "is this loopback?": a DNS-rebinding attacker reaches
// 127.0.0.1 with its own domain in Host, and a third-party site sends its own
// origin. The token, not the port, is what gates the API — magpie may forward the
// service on its own loopback port (`magpie.service`), and that must still work.
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;

function hostOk(host) {
  return !!host && LOOPBACK.test(String(host).trim());
}

function originOk(origin) {
  if (!origin) return true;              // a navigation, or a same-origin GET without the header
  if (origin === "null") return true;    // sandboxed frame (opaque origin)
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK.test(u.host);
  } catch {
    return false;
  }
}

// app.html is a plain document; the only server-side change is the token (and an
// optional forced theme), both plain attribute values — no JSON, no escaping.
function renderPage(token, theme) {
  let html = pageFile("app.html");
  html = html.replace('data-token="__VAULT_TOKEN__"', `data-token="${token}"`);
  if (theme === "dark" || theme === "light") {
    html = html.replace("<html lang=\"zh-CN\"", `<html lang="zh-CN" data-theme="${theme}"`);
  }
  return html;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function startVaultService({ port = resolvePort(), token = resolveToken() } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const origin = req.headers.origin;
    // Echo the caller's origin back only when it is already trusted (sandboxed
    // frame or loopback); everything else gets no CORS headers at all.
    const cors = origin === "null"
      ? { "Access-Control-Allow-Origin": "null", Vary: "Origin" }
      : origin && originOk(origin)
        ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
        : {};

    if (!hostOk(req.headers.host)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", ...cors });
      res.end("forbidden host");
      return;
    }
    if (!originOk(origin)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("forbidden origin");
      return;
    }

    try {
      // A sandboxed frame has an opaque origin, so even its own POST is a CORS
      // request. Answer the preflight here rather than letting the browser turn
      // every action into "Failed to fetch".
      if (req.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
        res.writeHead(204, {
          ...cors,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "600",
          "cache-control": "no-store",
        });
        res.end();
        return;
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...cors,
        });
        res.end(renderPage(token, url.searchParams.get("theme")));
        return;
      }

      if (req.method === "GET" && (url.pathname === "/app.css" || url.pathname === "/app.js")) {
        // Read first, then answer: a missing file must be a clean 404, not a
        // half-written response.
        const body = pageFile(url.pathname.slice(1));
        res.writeHead(200, {
          "content-type": url.pathname.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
          ...cors,
        });
        res.end(body);
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        if (url.searchParams.get("t") !== token) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8", ...cors });
          res.end(JSON.stringify({ ok: false, error: "token" }));
          return;
        }
        if (req.method === "GET" && url.pathname === "/api/state") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors });
          res.end(JSON.stringify({ ok: true, state: stateOf() }));
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/action") {
          const raw = await readBody(req);
          let payload = {};
          try { payload = raw ? JSON.parse(raw) : {}; } catch { throw new Error("body 不是 JSON"); }
          const result = await action(String(payload.action || ""), payload);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors });
          res.end(JSON.stringify(result));
          return;
        }
      }

      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...cors });
      res.end("not found");
    } catch (e) {
      if (res.headersSent) { // never write a second status onto a live response
        try { res.end(); } catch { /* already closed */ }
        return;
      }
      res.writeHead(500, { "content-type": "application/json; charset=utf-8", ...cors });
      res.end(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
    }
  });

  return new Promise((resolve) => {
    server.once("error", () => resolve(null)); // port held by another host: no service, tools unaffected
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port,
        url: `http://127.0.0.1:${port}/`,
        token,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
