// Core logic for the chat-vault magpie plugin.
// No @opencode-ai/plugin import here, so this file stays unit-testable with plain node/bun.
//
// Storage model (two layers, on purpose):
//   1) Disk is the single source of truth for conversation bodies:
//        <configDir>/chat-vault/index.json            small index (no body text)
//        <configDir>/chat-vault/conversations/<id>.json  full conversation
//        <configDir>/chat-vault/exports/                exported md/json/jsonl
//        <configDir>/chat-vault/imports.jsonl           import provenance log
//   2) A read-only *mirror* of the index is pushed into
//        ~/.config/magpie/plugins.json -> entry.options.vault
//      so the page plugin (which has no filesystem and no network: CSP
//      connect-src 'none') can render the vault. The mirror is capped and
//      never carries full bodies, so plugins.json stays small.
import {
  readFileSync, writeFileSync, existsSync, mkdirSync, renameSync,
  readdirSync, statSync, appendFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename, extname } from "node:path";

export const EXPORT_SCHEMA = "doubao-chat-export@1";
export const VAULT_SCHEMA = 1;
// Mirror budget: keeps options.vault in the low hundreds of KB at most.
const MIRROR_MAX_CONVERSATIONS = 300;
const MIRROR_PREVIEW_CHARS = 180;
const PREVIEW_CHARS = 240;

/* ---------------- paths ---------------- */

export function configDir(env = process.env) {
  if (env.MAGPIE_CHAT_VAULT_CONFIG_DIR) return env.MAGPIE_CHAT_VAULT_CONFIG_DIR;
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "magpie");
}

export function vaultDir(env = process.env) {
  if (env.MAGPIE_CHAT_VAULT_DIR) return env.MAGPIE_CHAT_VAULT_DIR;
  return join(configDir(env), "chat-vault");
}

export function layout(env = process.env) {
  const dir = vaultDir(env);
  return {
    dir,
    indexPath: join(dir, "index.json"),
    convDir: join(dir, "conversations"),
    exportDir: join(dir, "exports"),
    importLog: join(dir, "imports.jsonl"),
    pluginsPath: join(configDir(env), "plugins.json"),
    fallbackPath: join(configDir(env), "chat-vault-mirror.json"),
  };
}

function ensureDir(p) { mkdirSync(p, { recursive: true }); }

function readJson(p) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

function atomicWrite(p, data) {
  ensureDir(dirname(p));
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, p);
}

/* ---------------- read caches ----------------
 * One process serves the page and the agent tools, and both re-read the same
 * files constantly: every keystroke in "正文" mode reads every conversation, and
 * every drawer open re-reads one that can be 13 MB. Parsing that JSON again is
 * the entire cost, so parsed values are kept keyed by (path, size, mtime) — a
 * `stat` is ~10 µs against ~100 ms of parse, and a file rewritten by ingest
 * changes its mtime, so nothing stale is ever served.
 *
 * Bodies are held in a small LRU (a handful of conversations, byte-bounded)
 * because a vault can grow past what is polite to keep in memory.
 */
const jsonCache = new Map();       // path -> { stamp, value }
const bodyCache = new Map();       // path -> { stamp, value }, Map order == LRU
const textCache = new WeakMap();   // conversation -> { text, lower }
const BODY_CACHE_MAX = 8;
const BODY_CACHE_BYTES = 160 * 1024 * 1024;
let bodyCacheBytes = 0;

function stampOf(p) {
  try { const st = statSync(p); return `${st.size}:${st.mtimeMs}`; } catch { return null; }
}

function readJsonCached(p) {
  const stamp = stampOf(p);
  if (stamp == null) return null;
  const hit = jsonCache.get(p);
  if (hit && hit.stamp === stamp) return hit.value;
  let value = null;
  try { value = JSON.parse(readFileSync(p, "utf8")); } catch { value = null; }
  jsonCache.set(p, { stamp, value });
  return value;
}

function readBodyCached(p) {
  const stamp = stampOf(p);
  if (stamp == null) return null;
  const hit = bodyCache.get(p);
  if (hit && hit.stamp === stamp) {
    bodyCache.delete(p);          // re-insert: Map order is the LRU order
    bodyCache.set(p, hit);
    return hit.value;
  }
  let value = null;
  let size = 0;
  try {
    const raw = readFileSync(p, "utf8");
    size = raw.length;
    value = JSON.parse(raw);
  } catch { value = null; }
  if (!value) return null;
  if (hit) bodyCacheBytes -= hit.size;
  bodyCache.set(p, { stamp, value, size });
  bodyCacheBytes += size;
  while (bodyCache.size > BODY_CACHE_MAX || (bodyCacheBytes > BODY_CACHE_BYTES && bodyCache.size > 1)) {
    const [oldPath, old] = bodyCache.entries().next().value;
    bodyCache.delete(oldPath);
    bodyCacheBytes -= old.size;
  }
  return value;
}

function invalidateBody(p, value, size = 0) {
  const prev = bodyCache.get(p);
  if (prev) bodyCacheBytes -= prev.size;
  if (value) {
    bodyCache.set(p, { stamp: stampOf(p), value, size });
    bodyCacheBytes += size;
  } else {
    bodyCache.delete(p);
  }
}

export function safeId(id) {
  const s = String(id == null ? "" : id).trim();
  const cleaned = s.replace(/[^0-9A-Za-z._-]/g, "_");
  return cleaned || `conv_${Date.now()}`;
}

/* ---------------- index ---------------- */

function emptyIndex() {
  return { schemaVersion: VAULT_SCHEMA, updatedAt: null, conversations: [] };
}

export function readIndex(env = process.env) {
  const l = layout(env);
  const idx = readJsonCached(l.indexPath);
  if (!idx || !Array.isArray(idx.conversations)) return emptyIndex();
  idx.schemaVersion = idx.schemaVersion || VAULT_SCHEMA;
  // Hand out a copy: callers sort and splice the list, and the cached object is
  // shared with every other reader in this process.
  return { ...idx, conversations: idx.conversations.slice() };
}

export function writeIndex(index, env = process.env) {
  const l = layout(env);
  index.schemaVersion = VAULT_SCHEMA;
  index.updatedAt = new Date().toISOString();
  index.conversations.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  atomicWrite(l.indexPath, JSON.stringify(index, null, 2) + "\n");
  // The index was just written from this exact object — seed the cache with it so
  // the read that always follows (stateOf, list) does not parse it back.
  jsonCache.set(l.indexPath, { stamp: stampOf(l.indexPath), value: index });
  return index;
}

/* ---------------- normalization ---------------- */

function iso(v) {
  if (!v) return null;
  if (typeof v === "number") {
    const ms = v > 1e12 ? v : v * 1000;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(v);
  return isNaN(d.getTime()) ? String(v) : d.toISOString();
}

function normalizeItem(raw) {
  return {
    role: String(raw.role || raw.from || "unknown").toLowerCase(),
    kind: String(raw.kind || raw.type || "message"),
    time: iso(raw.time || raw.at || raw.ts),
    text: String(raw.text == null ? (raw.content == null ? "" : raw.content) : raw.text),
    truncated: raw.truncated === true,
  };
}

function normalizeTurn(raw, i) {
  const items = Array.isArray(raw.items) ? raw.items.map(normalizeItem) : [];
  return {
    index: Number.isFinite(raw.index) ? raw.index : i,
    status: raw.status || null,
    time: iso(raw.time || raw.at),
    items: items.filter((it) => it.text !== "" || it.kind === "tool_call"),
  };
}

export function normalizeConversation(raw) {
  const meta = raw.meta || raw;
  const turns = Array.isArray(raw.turns) ? raw.turns.map(normalizeTurn) : [];
  return {
    meta: {
      id: String(meta.id || meta.conversationId || meta.conversation_id || ""),
      title: String(meta.title || meta.name || "(未命名会话)"),
      projectName: meta.projectName || meta.project || null,
      createdAt: iso(meta.createdAt || meta.created_at || meta.createTime),
      updatedAt: iso(meta.updatedAt || meta.updated_at || meta.updateTime),
      source: meta.source || "doubao-work",
    },
    turns,
  };
}

// Body text of a conversation, cached per object: full-text search asks for it on
// every query, and rebuilding a 13 MB join each time was most of a search.
function convText(conv) {
  const hit = textCache.get(conv);
  if (hit) return hit.text;
  const parts = [];
  for (const t of conv.turns) for (const it of t.items) if (it.text) parts.push(it.text);
  const text = parts.join("\n");
  textCache.set(conv, { text, lower: text.toLowerCase() });
  return text;
}

function convLower(conv) {
  convText(conv);
  return textCache.get(conv).lower;
}

// Stats, size and the two-line preview in a single pass: an import walks a body
// once, not three times.
function inspectConversation(conv) {
  let itemCount = 0;
  let charCount = 0;
  let turnCount = 0;
  let user = "";
  let assistant = "";
  for (const t of conv.turns || []) {
    turnCount += 1;
    for (const it of t.items || []) {
      itemCount += 1;
      const text = it.text;
      if (!text) continue;
      charCount += text.length;
      if (!user && it.role === "user") user = text;
      else if (!assistant && it.role === "assistant") assistant = text;
    }
  }
  const preview = (user || assistant || "").replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
  return { turnCount, itemCount, charCount, preview };
}

function convStats(conv) {
  const s = inspectConversation(conv);
  return { turnCount: s.turnCount, itemCount: s.itemCount, charCount: s.charCount };
}

function indexEntry(conv, file) {
  const s = inspectConversation(conv);
  return {
    id: conv.meta.id || basename(file, ".json"),
    title: conv.meta.title,
    projectName: conv.meta.projectName,
    createdAt: conv.meta.createdAt,
    updatedAt: conv.meta.updatedAt || conv.meta.createdAt,
    source: conv.meta.source,
    turnCount: s.turnCount,
    itemCount: s.itemCount,
    charCount: s.charCount,
    preview: s.preview,
    file: basename(file),
    importedAt: new Date().toISOString(),
  };
}

/* ---------------- export package parsing ---------------- */

// Accepts three shapes, because export packs get hand-edited:
//   a) JSONL, one object per line: manifest / conversation / turn / item records
//   b) JSON: { schema, conversations: [ {meta, turns} | {id,title,...,turns} ] }
//   c) JSONL of whole conversations: {"conversation": {...}} per line
export function parseExportText(text) {
  const trimmed = text.trim();
  if (!trimmed) return { manifest: null, conversations: [] };

  if (trimmed.startsWith("[") || (trimmed.startsWith("{") && !trimmed.includes("\n{"))) {
    const doc = JSON.parse(trimmed);
    const list = Array.isArray(doc) ? doc : (doc.conversations || []);
    return {
      manifest: doc.schema ? { schema: doc.schema, exportedAt: doc.exportedAt, source: doc.source } : null,
      conversations: list.map((c) => normalizeConversation(c.conversation || c)),
    };
  }

  const byId = new Map();
  let manifest = null;
  const touch = (conv) => {
    const id = conv.meta.id || `conv_${byId.size + 1}`;
    conv.meta.id = id;
    // Records that only carry a conversationId (turn / item lines) must not
    // overwrite the real title with their placeholder — merge only what is given.
    if (!byId.has(id)) byId.set(id, { meta: { id, title: conv.meta.title || `会话 ${id}` }, turns: [] });
    const target = byId.get(id);
    const given = Object.fromEntries(Object.entries(conv.meta).filter(([k, v]) => k !== "id" && v != null && v !== ""));
    target.meta = { ...target.meta, ...given };
    return target;
  };

  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let rec;
    try { rec = JSON.parse(s); } catch { continue; }
    const type = rec.type || (rec.conversation ? "conversation_pack" : null);

    if (type === "manifest") { manifest = rec; continue; }

    // A whole conversation in one line: {"conversation": {...}} or a bare
    // {id, title, turns} object someone pasted in.
    const packSource = rec.conversation && typeof rec.conversation === "object"
      ? rec.conversation
      : (rec.turns || rec.meta || (rec.id && rec.title) ? rec : null);
    if (packSource) {
      const norm = normalizeConversation(packSource);
      const turns = (rec.turns || norm.turns || []).map(normalizeTurn);
      const target = touch({ meta: norm.meta, turns: [] });
      const seen = new Map(target.turns.map((t) => [t.index, t]));
      for (const t of turns) seen.set(t.index, t);
      target.turns = [...seen.values()];
      continue;
    }

    if (type === "conversation") {
      touch(normalizeConversation(rec));
      continue;
    }

    if (type === "turn" || type === "item") {
      const convId = String(rec.conversationId || rec.conversation_id || "");
      if (!convId) continue;
      const target = touch({ meta: { id: convId, title: rec.title } });
      if (type === "turn") {
        if (!target.turns.some((t) => t.index === rec.index)) {
          target.turns.push({ index: rec.index || target.turns.length, status: rec.status || null, time: iso(rec.time), items: [] });
        }
        continue;
      }
      let turn = target.turns.find((t) => t.index === Number(rec.turnIndex ?? rec.turn_index));
      if (!turn) {
        turn = { index: Number(rec.turnIndex ?? rec.turn_index ?? target.turns.length), status: rec.status || null, time: null, items: [] };
        target.turns.push(turn);
      }
      turn.items.push(normalizeItem(rec));
      continue;
    }
  }

  const conversations = [...byId.values()].map((c) => {
    c.turns.sort((a, b) => a.index - b.index);
    return { meta: c.meta, turns: c.turns };
  });
  return { manifest, conversations };
}

export function parseExportFile(path) {
  const text = readFileSync(path, "utf8");
  if (extname(path).toLowerCase() === ".json") {
    try { return parseExportText(text); } catch { /* fall through to JSONL */ }
  }
  return parseExportText(text);
}

/* ---------------- import ---------------- */

// Write already-normalized conversations into the vault. Shared by export-pack
// imports (importFile) and session scans (sources.mjs), so both land identically:
// same file naming, same index entries, same mirror push.
export function ingestConversations(conversations, opts = {}, env = process.env) {
  const l = layout(env);
  const stats = { imported: 0, updated: 0, skipped: 0, conversations: [] };
  ensureDir(l.convDir);

  const index = readIndex(env);
  const byId = new Map(index.conversations.map((c) => [String(c.id), c]));

  for (const conv of conversations) {
    if (!conv || !conv.meta) continue;
    if (!conv.meta.id) conv.meta.id = `conv_${Date.now()}_${stats.imported}`;
    const file = join(l.convDir, `${safeId(conv.meta.id)}.json`);
    const exists = existsSync(file);
    if (exists && opts.mode === "skip") { stats.skipped += 1; continue; }
    if (exists && opts.mode === "merge") {
      const old = readBodyCached(file);
      if (old) {
        const merged = new Map();
        for (const t of (old.turns || []).map(normalizeTurn)) merged.set(t.index, t);
        for (const t of conv.turns) merged.set(t.index, t);
        conv.turns = [...merged.values()].sort((a, b) => a.index - b.index);
      }
    }
    // Bodies are written compact: this is the one file that gets big (a single
    // conversation can be 13 MB), and indentation only doubled the bytes to read
    // and to parse, both of which happen on every drawer open and every search.
    // The index stays pretty — it is small and worth reading by eye.
    const payload = JSON.stringify(conv) + "\n";
    atomicWrite(file, payload);
    invalidateBody(file, conv, payload.length);
    const entry = indexEntry(conv, file);
    byId.set(String(entry.id), entry);
    stats.conversations.push({ id: entry.id, title: entry.title, itemCount: entry.itemCount });
    if (exists) stats.updated += 1; else stats.imported += 1;
  }

  index.conversations = [...byId.values()];
  writeIndex(index, env);
  syncMirror(index, env);
  return stats;
}

export function importFile(path, opts = {}, env = process.env) {
  const l = layout(env);
  const { manifest, conversations } = parseExportFile(path);
  const stats = { file: path, schema: manifest?.schema || null, ...ingestConversations(conversations, opts, env) };
  ensureDir(l.dir);
  appendFileSync(l.importLog, JSON.stringify({
    at: new Date().toISOString(),
    file: basename(path),
    schema: stats.schema,
    imported: stats.imported,
    updated: stats.updated,
    skipped: stats.skipped,
  }) + "\n");
  return stats;
}

export function importPath(path, opts = {}, env = process.env) {
  if (statSync(path).isDirectory()) {
    const files = readdirSync(path)
      .filter((f) => /\.(jsonl|json|ndjson)$/i.test(f))
      .map((f) => join(path, f));
    const all = { files: 0, imported: 0, updated: 0, skipped: 0, conversations: [] };
    for (const f of files) {
      const r = importFile(f, opts, env);
      all.files += 1;
      all.imported += r.imported;
      all.updated += r.updated;
      all.skipped += r.skipped;
      all.conversations.push(...r.conversations);
    }
    return all;
  }
  const r = importFile(path, opts, env);
  return { files: 1, ...r };
}

/* ---------------- read / search ---------------- */

export function loadConversation(id, env = process.env) {
  const l = layout(env);
  const direct = join(l.convDir, `${safeId(id)}.json`);
  if (existsSync(direct)) return readBodyCached(direct);
  const idx = readIndex(env);
  const entry = idx.conversations.find((c) => String(c.id) === String(id) ||
    (c.title && c.title === String(id)));
  if (entry) return readBodyCached(join(l.convDir, entry.file));
  return null;
}

function splitTerms(q) {
  return String(q || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
}

// Counting hits by hand instead of `split(term).length - 1`: split builds an array
// of every piece just to be discarded, and on a 13 MB body that array is the cost.
// Capped so a very common term cannot walk the text once more per occurrence.
function countOccurrences(lower, term, cap = 999) {
  if (!term) return 0;
  let n = 0;
  let at = 0;
  while (n < cap) {
    const i = lower.indexOf(term, at);
    if (i < 0) break;
    n += 1;
    at = i + term.length;
  }
  return n;
}

export function listConversations(args = {}, env = process.env) {
  const idx = readIndex(env);
  const terms = splitTerms(args.query);
  let rows = idx.conversations.slice();

  if (args.project) {
    const p = String(args.project).toLowerCase();
    rows = rows.filter((c) => String(c.projectName || "").toLowerCase().includes(p));
  }
  if (args.from) rows = rows.filter((c) => String(c.updatedAt || c.createdAt || "") >= String(args.from));
  if (args.to) rows = rows.filter((c) => String(c.updatedAt || c.createdAt || "") <= String(args.to));
  if (terms.length) {
    rows = rows.filter((c) => {
      const hay = `${c.title} ${c.projectName || ""} ${c.preview || ""}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  const sort = args.sort || "recent";
  if (sort === "size") rows.sort((a, b) => (b.charCount || 0) - (a.charCount || 0));
  else if (sort === "title") rows.sort((a, b) => String(a.title).localeCompare(String(b.title)));
  else rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

  const limit = Math.min(Number(args.limit) || 50, 500);
  return { total: rows.length, returned: Math.min(rows.length, limit), conversations: rows.slice(0, limit) };
}

// Full-text search across conversation bodies on disk. Returns one hit per
// conversation (with the best snippet) plus per-term match counts, which is what
// an agent actually needs to decide whether to pull the whole conversation.
export function searchVault(args = {}, env = process.env) {
  const terms = splitTerms(args.query);
  if (!terms.length) return { query: "", total: 0, results: [], note: "query 为空：请给出关键词。" };
  const idx = readIndex(env);
  const l = layout(env);
  const limit = Math.min(Number(args.limit) || 10, 50);
  const ctx = Math.max(40, Math.min(Number(args.contextChars) || 120, 600));

  const candidates = args.project
    ? idx.conversations.filter((c) => String(c.projectName || "").toLowerCase().includes(String(args.project).toLowerCase()))
    : idx.conversations;

  const results = [];
  let scanned = 0;
  for (const entry of candidates) {
    const conv = readBodyCached(join(l.convDir, entry.file));
    if (!conv) continue;
    scanned += 1;
    // The lowercase blob is cached on the parsed object, so a second search over
    // the same conversations costs string scans only, not JSON parses.
    const lower = convLower(conv);
    let ok = true;
    for (const t of terms) if (lower.indexOf(t) < 0) { ok = false; break; }
    if (!ok) continue;
    const text = textCache.get(conv).text;

    const first = terms.reduce((best, t) => {
      const at = lower.indexOf(t);
      return at >= 0 && (best < 0 || at < best) ? at : best;
    }, -1);
    const from = Math.max(0, first - ctx);
    const snippet = (from > 0 ? "…" : "") + text.slice(from, first + ctx * 2).replace(/\s+/g, " ") +
      (first + ctx * 2 < text.length ? "…" : "");

    results.push({
      id: entry.id,
      title: entry.title,
      projectName: entry.projectName,
      source: entry.source,
      updatedAt: entry.updatedAt,
      hits: terms.reduce((n, t) => n + countOccurrences(lower, t), 0),
      snippet,
    });
  }

  results.sort((a, b) => b.hits - a.hits);
  return { query: args.query, scanned, total: results.length, returned: Math.min(results.length, limit), results: results.slice(0, limit) };
}

/* ---------------- render / export ---------------- */

export function renderMarkdown(conv, opts = {}) {
  const max = Number(opts.maxChars) || Infinity;
  // In a merged document each conversation is a section under the archive's
  // title, so its own heading (and its turns) drop a level instead of competing
  // with it.
  const level = Math.min(4, Math.max(1, Number(opts.level) || 1));
  const h = "#".repeat(level);
  const out = [];
  out.push(`${h} ${opts.titlePrefix || ""}${conv.meta.title}`);
  const meta = [
    conv.meta.projectName ? `项目：${conv.meta.projectName}` : null,
    conv.meta.createdAt ? `创建：${conv.meta.createdAt}` : null,
    conv.meta.updatedAt ? `更新：${conv.meta.updatedAt}` : null,
    `会话 ID：${conv.meta.id}`,
    conv.meta.source ? `来源：${conv.meta.source}` : null,
  ].filter(Boolean);
  out.push(`\n${meta.join(" · ")}\n`);

  let total = out[0].length + out[1].length;
  let cut = false;
  for (const turn of conv.turns) {
    if (cut) break;
    out.push(`\n---\n\n${"#".repeat(level + 2)} 第 ${turn.index + 1} 轮${turn.time ? ` · ${turn.time}` : ""}`);
    for (const it of turn.items) {
      const label = it.role === "user" ? "**用户**" : it.role === "assistant" ? "**助手**" : `**${it.role}**`;
      const badge = it.kind === "tool_call" ? " 🛠 工具调用" : "";
      const note = it.truncated ? "\n\n> ⚠️ 此条在导出时已被服务端截断，原文更长。" : "";
      const body = `\n\n${label}${badge}${it.time ? ` · ${it.time}` : ""}\n\n${it.text || "(空)"}${note}`;
      if (total + body.length > max) { cut = true; break; }
      out.push(body);
      total += body.length;
    }
  }
  if (cut) out.push("\n\n> …（超出 maxChars 上限，后续内容已省略）");
  return out.join("\n");
}

// One file for many conversations: a title, what is inside, then each body as a
// numbered section. This is what "合并导出" writes — a single document you can
// hand to someone, instead of a folder of files they have to open one by one.
export function renderVaultMarkdown(convs, opts = {}) {
  const at = opts.exportedAt || new Date().toISOString();
  const out = [];
  out.push(`# 对话仓导出 · ${convs.length} 个会话`);
  out.push(`\n导出时间：${at} · 来源：magpie-chat-vault（本地对话仓）\n`);

  const rows = convs.map((conv, i) => {
    const s = inspectConversation(conv);
    const bits = [
      conv.meta.projectName || null,
      conv.meta.updatedAt ? String(conv.meta.updatedAt).slice(0, 16).replace("T", " ") : null,
      `${s.turnCount} 轮`,
      `${s.itemCount} 条`,
      `${s.charCount} 字`,
    ].filter(Boolean);
    return `${i + 1}. **${conv.meta.title}** — ${bits.join(" · ")}`;
  });
  if (convs.length > 1) out.push(`\n## 目录\n\n${rows.join("\n")}\n`);

  convs.forEach((conv, i) => {
    const no = String(i + 1).padStart(2, "0");
    out.push("\n\n---\n\n");
    out.push(renderMarkdown(conv, { level: 2, titlePrefix: convs.length > 1 ? `${no}. ` : "", maxChars: opts.maxChars }));
  });
  return out.join("");
}

export function getConversation(id, opts = {}, env = process.env) {
  const conv = loadConversation(id, env);
  if (!conv) return { found: false, error: `没找到会话 ${id}。先用 list 看有哪些会话。` };
  const s = convStats(conv);
  if (opts.format === "markdown" || !opts.format) {
    return { found: true, id: conv.meta.id, title: conv.meta.title, ...s, markdown: renderMarkdown(conv, opts) };
  }
  return { found: true, ...conv, stats: s };
}

// The drawer's window: items [end-limit, end) of a conversation, grouped back into
// turns. This walks the turn list once and only materialises the slice — a
// 11,000-item conversation is not flattened into an array just to read its tail.
export function conversationWindow(id, opts = {}, env = process.env) {
  const conv = loadConversation(id, env);
  if (!conv) return { found: false, error: `没找到会话 ${id}。先用 list 看有哪些会话。` };
  const turnsIn = conv.turns || [];
  let total = 0;
  const counts = new Array(turnsIn.length);
  for (let i = 0; i < turnsIn.length; i += 1) {
    const n = (turnsIn[i].items || []).length;
    counts[i] = n;
    total += n;
  }
  const limit = opts.limit;
  // No `end` means "the tail"; anything past the last item is the same answer.
  const asked = Number(opts.end);
  const end = Math.min(Number.isFinite(asked) ? asked : total, total);
  const start = Math.max(0, end - limit);

  const turns = [];
  let pos = 0;
  for (let i = 0; i < turnsIn.length; i += 1) {
    const t = turnsIn[i];
    const n = counts[i];
    const lo = pos;
    const hi = pos + n;
    pos = hi;
    if (hi <= start || lo >= end) continue;
    const from = Math.max(start, lo) - lo;
    const to = Math.min(end, hi) - lo;
    const items = [];
    for (let k = from; k < to; k += 1) {
      const it = t.items[k];
      const text = String(it.text || "");
      const tool = it.kind === "tool_call" || it.kind === "tool_result" || it.role === "tool";
      const cap = tool ? opts.toolChars : opts.itemChars;
      items.push({
        role: it.role || "assistant",
        kind: it.kind || "message",
        time: it.time || null,
        truncated: !!it.truncated,
        text: text.length > cap ? `${text.slice(0, cap)}\n…（本条过长，已截断）` : text,
      });
    }
    turns.push({ index: t.index, time: t.time || null, items });
  }
  return { found: true, meta: conv.meta, turns, window: { start, end, total }, hasEarlier: start > 0 };
}

function freeName(dir, stem, format) {
  const ext = format === "json" ? "json" : format === "jsonl" ? "jsonl" : "md";
  let name = stem;
  for (let n = 2; existsSync(join(dir, `${name}.${ext}`)); n += 1) name = `${stem}-${n}`;
  return name;
}

export function exportConversations(args = {}, env = process.env) {
  const l = layout(env);
  const format = (args.format || "markdown").toLowerCase();
  const split = args.split === true;
  let ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
  const idx = readIndex(env);

  if (!ids.length && args.query) {
    ids = searchVault({ query: args.query, limit: 500 }, env).results.map((r) => r.id);
  }
  const picked = ids.length
    ? ids.map((id) => loadConversation(id, env)).filter(Boolean)
    : idx.conversations.map((c) => loadConversation(c.id, env)).filter(Boolean);

  ensureDir(l.exportDir);
  const at = new Date().toISOString();
  const stamp = at.replace(/[:.]/g, "-").slice(0, 19);
  const base = args.name ? safeId(args.name) : "chat-vault";

  const writeOne = (conv, n) => {
    // Split files must be tellable apart in the folder, so carry the ordinal and
    // the tail of the id: 01-doubao-490214, 02-doubao-94562.
    const tail = String(conv.meta.id).split(":").pop().replace(/[^0-9A-Za-z_-]/g, "").slice(-8) || "conv";
    const stem = `${base}-${stamp}-${String(n + 1).padStart(2, "0")}-${tail}`;
    const name = freeName(l.exportDir, stem, format);
    if (format === "json") {
      const path = join(l.exportDir, `${name}.json`);
      atomicWrite(path, JSON.stringify({
        schema: EXPORT_SCHEMA, exportedAt: at,
        conversations: [conv],
      }, null, 2) + "\n");
      return path;
    }
    if (format === "jsonl") {
      const path = join(l.exportDir, `${name}.jsonl`);
      atomicWrite(path, renderJsonl([conv], at));
      return path;
    }
    const path = join(l.exportDir, `${name}.md`);
    atomicWrite(path, renderMarkdown(conv) + "\n");
    return path;
  };

  // One file per conversation: what "分别导出" means, and what a caller who asked
  // for several ids used to expect for every format.
  if (split && picked.length) {
    const files = picked.map(writeOne);
    return { format, path: files[0], files, conversations: picked.length, split: true };
  }

  const name = freeName(l.exportDir, `${base}-${stamp}`, format);
  if (format === "json") {
    const path = join(l.exportDir, `${name}.json`);
    atomicWrite(path, JSON.stringify({ schema: EXPORT_SCHEMA, exportedAt: at, conversations: picked }, null, 2) + "\n");
    return { format, path, files: [path], conversations: picked.length };
  }
  if (format === "jsonl") {
    const path = join(l.exportDir, `${name}.jsonl`);
    atomicWrite(path, renderJsonl(picked, at));
    return { format, path, files: [path], conversations: picked.length };
  }

  const path = join(l.exportDir, `${name}.md`);
  atomicWrite(path, renderVaultMarkdown(picked, { exportedAt: at }) + "\n");
  return { format: "markdown", path, files: [path], conversations: picked.length };
}

function renderJsonl(picked, at) {
  const lines = [JSON.stringify({
    type: "manifest", schema: EXPORT_SCHEMA, exportedAt: at, source: "magpie-chat-vault", conversations: picked.length,
  })];
  for (const conv of picked) {
    lines.push(JSON.stringify({ type: "conversation", ...conv.meta }));
    for (const t of conv.turns) {
      lines.push(JSON.stringify({ type: "turn", conversationId: conv.meta.id, index: t.index, status: t.status, time: t.time }));
      for (const it of t.items) {
        lines.push(JSON.stringify({
          type: "item", conversationId: conv.meta.id, turnIndex: t.index,
          role: it.role, kind: it.kind, time: it.time, text: it.text, truncated: it.truncated,
        }));
      }
    }
  }
  return lines.join("\n") + "\n";
}

/* ---------------- stats / maintenance ---------------- */

function dirSize(dir) {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const f of readdirSync(dir)) {
    try { total += statSync(join(dir, f)).size; } catch { /* ignore */ }
  }
  return total;
}

export function vaultStats(env = process.env) {
  const idx = readIndex(env);
  const l = layout(env);
  const turns = idx.conversations.reduce((n, c) => n + (c.turnCount || 0), 0);
  const items = idx.conversations.reduce((n, c) => n + (c.itemCount || 0), 0);
  const chars = idx.conversations.reduce((n, c) => n + (c.charCount || 0), 0);
  const projects = {};
  for (const c of idx.conversations) {
    const k = c.projectName || "（无项目）";
    projects[k] = (projects[k] || 0) + 1;
  }
  return {
    vaultDir: l.dir,
    indexUpdatedAt: idx.updatedAt,
    conversations: idx.conversations.length,
    turns,
    items,
    chars,
    approxTokens: Math.round(chars / 2), // 中文按 ~2 字符/token 粗估，仅供规模判断
    projects,
    disk: {
      conversationsBytes: dirSize(l.convDir),
      exportsBytes: dirSize(l.exportDir),
      totalBytes: dirSize(l.dir),
    },
    latest: idx.conversations.slice(0, 5).map((c) => ({
      id: c.id, title: c.title, projectName: c.projectName, updatedAt: c.updatedAt, itemCount: c.itemCount,
    })),
  };
}

export function removeConversations(ids, env = process.env) {
  const l = layout(env);
  const index = readIndex(env);
  const keep = [];
  const removed = [];
  for (const c of index.conversations) {
    if (ids.map(String).includes(String(c.id))) {
      const p = join(l.convDir, c.file);
      try { if (existsSync(p)) writeFileSync(p, ""); } catch { /* ignore */ }
      removed.push(c.id);
    } else keep.push(c);
  }
  index.conversations = keep;
  writeIndex(index, env);
  syncMirror(index, env);
  return { removed };
}

/* ---------------- page mirror (options.vault) ---------------- */

function mirrorOf(index) {
  const rows = index.conversations.slice(0, MIRROR_MAX_CONVERSATIONS).map((c) => ({
    id: c.id,
    title: c.title,
    projectName: c.projectName,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    turnCount: c.turnCount,
    itemCount: c.itemCount,
    charCount: c.charCount,
    preview: (c.preview || "").slice(0, MIRROR_PREVIEW_CHARS),
  }));
  const projects = {};
  for (const c of index.conversations) {
    const k = c.projectName || "（无项目）";
    projects[k] = (projects[k] || 0) + 1;
  }
  return {
    schemaVersion: VAULT_SCHEMA,
    updatedAt: index.updatedAt || new Date().toISOString(),
    truncated: index.conversations.length > MIRROR_MAX_CONVERSATIONS,
    stats: {
      conversations: index.conversations.length,
      turns: index.conversations.reduce((n, c) => n + (c.turnCount || 0), 0),
      items: index.conversations.reduce((n, c) => n + (c.itemCount || 0), 0),
      chars: index.conversations.reduce((n, c) => n + (c.charCount || 0), 0),
      projects,
    },
    conversations: rows,
  };
}

function findEntry(plugins) {
  if (!Array.isArray(plugins)) return null;
  return (
    plugins.find((p) => typeof p?.spec === "string" && p.spec.includes("chat-vault")) ||
    plugins.find((p) => p?.options?.vault) ||
    null
  );
}

export function syncMirror(index = readIndex(), env = process.env) {
  const l = layout(env);
  const mirror = mirrorOf(index);
  const plugins = readJson(l.pluginsPath);
  const entry = plugins ? findEntry(plugins.plugins) : null;
  if (entry) {
    const prevUi = entry.options?.vault?.ui || { view: "list", sort: "recent" };
    entry.options = { ...(entry.options || {}), vault: { ...mirror, ui: prevUi } };
    atomicWrite(l.pluginsPath, JSON.stringify(plugins, null, 2) + "\n");
    return { where: "plugins.json" };
  }
  const prev = readJson(l.fallbackPath);
  atomicWrite(l.fallbackPath, JSON.stringify({ ...mirror, ui: prev?.ui || null }, null, 2) + "\n");
  return { where: l.fallbackPath };
}

export function readMirror(env = process.env) {
  const l = layout(env);
  const plugins = readJson(l.pluginsPath);
  const entry = plugins ? findEntry(plugins.plugins) : null;
  if (entry?.options?.vault) return { vault: entry.options.vault, where: "plugins.json" };
  const fb = readJson(l.fallbackPath);
  if (fb) return { vault: fb, where: l.fallbackPath };
  return { vault: mirrorOf(readIndex(env)), where: "computed" };
}
