// Session scanners: turn the agent + 豆包 session stores that already exist on
// this machine into the vault's normalized conversation shape.
//
// Everything here is read-only against other tools' data. Nothing is copied
// until the user asks for an import, and nothing outside these roots is touched.
//
// Sources (all discovered from disk, no magpie internals):
//   magpie   ~/.local/share/opencode/opencode.db        → magpie 自己跑的 agent 会话（opencode）
//   claude   ~/.claude/projects/<slug>/<uuid>.jsonl     → Claude Code 会话
//   codex    ~/.codex/sessions/YYYY/MM/DD/rollout-*.zst → Codex 会话（zstd JSONL）
//   doubao   %LOCALAPPDATA%/Doubao/.../.sessions/<id>   → 豆包工作会话（trajectory.jsonl）
import { readFileSync, existsSync, readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { createRequire } from "node:module";

const req = (() => {
  try { return typeof require === "function" ? require : createRequire(import.meta.url); } catch { return null; }
})();

/* ---------------- helpers ---------------- */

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

function textOf(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const c of content) {
      if (!c) continue;
      if (typeof c === "string") parts.push(c);
      else if (typeof c.text === "string") parts.push(c.text);
      else if (c.type === "image" || c.type === "image_url") parts.push("[图片]");
    }
    return parts.join("\n");
  }
  if (typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

function clip(s, n) {
  const t = String(s == null ? "" : s);
  return t.length > n ? t.slice(0, n) + "…" : t;
}

// One conversation shape for every source; lib.mjs owns the index around it.
function buildConversation({ id, title, projectName, createdAt, updatedAt, source, messages }) {
  const turns = [];
  let current = null;
  for (const m of messages) {
    if (!m || (!m.text && !m.kind)) continue;
    if (m.role === "user" || !current) {
      current = { index: turns.length, status: null, time: m.time || null, items: [] };
      turns.push(current);
    }
    current.items.push({
      role: m.role || "assistant",
      kind: m.kind || "message",
      time: m.time || null,
      text: m.text || "",
      truncated: m.truncated === true,
    });
    if (!current.time && m.time) current.time = m.time;
  }
  return {
    meta: {
      id,
      title: title || "(未命名会话)",
      projectName: projectName || null,
      createdAt: createdAt || (turns[0] && turns[0].time) || null,
      updatedAt: updatedAt || (turns.length ? turns[turns.length - 1].time : null) || createdAt || null,
      source,
    },
    turns,
  };
}

// Walk JSONL by newline offsets instead of split + trim: a 14 MB trajectory is
// 11,000 lines, and one slice plus one JSON.parse per line is all it takes. A torn
// last line is normal (the writer is still appending) and is skipped.
function eachJsonl(text, fn) {
  let at = 0;
  const len = text.length;
  let seen = 0;
  while (at < len) {
    let nl = text.indexOf("\n", at);
    if (nl < 0) nl = len;
    let line = text.slice(at, nl);
    at = nl + 1;
    if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
    if (line.length < 2) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    seen += 1;
    if (fn(rec, seen) === false) break;
  }
  return seen;
}

function jsonl(text) {
  const out = [];
  eachJsonl(text, (rec) => { out.push(rec); });
  return out;
}

function readHead(path, bytes = 65536) {
  try {
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    closeSync(fd);
    return buf.subarray(0, n).toString("utf8");
  } catch { return ""; }
}

function walk(dir, match, acc = [], limit = 20000) {
  if (!existsSync(dir) || acc.length >= limit) return acc;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (acc.length >= limit) break;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, match, acc, limit);
    else if (match(e.name)) acc.push(p);
  }
  return acc;
}

/* ---------------- source registry ---------------- */

export const SOURCE_DEFS = [
  { id: "magpie", label: "magpie 会话", note: "默认 agent（opencode）的会话库" },
  { id: "doubao", label: "豆包工作", note: "本机 agent 轨迹 trajectory.jsonl" },
  { id: "claude", label: "Claude Code", note: "~/.claude/projects 下的会话" },
  { id: "codex", label: "Codex", note: "~/.codex/sessions 下的 rollout（zstd）" },
];

export function roots(env = process.env) {
  const home = env.USERPROFILE || env.HOME || homedir();
  const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
  let doubao = env.MAGPIE_CHAT_VAULT_DOUBAO_ROOT || "";
  if (!doubao) {
    const base = join(local, "Doubao", "User Data");
    const profiles = existsSync(base)
      ? readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory() && /^Profile \d+$/.test(e.name)).map((e) => e.name)
      : [];
    for (const p of profiles) {
      const candidate = join(base, p, ".doubao", "agent_mode", "workspace", ".sessions");
      if (existsSync(candidate)) { doubao = candidate; break; }
    }
  }
  return {
    opencodeDb: env.MAGPIE_CHAT_VAULT_OPENCODE_DB || join(home, ".local", "share", "opencode", "opencode.db"),
    claude: env.MAGPIE_CHAT_VAULT_CLAUDE_ROOT || join(home, ".claude", "projects"),
    codex: env.MAGPIE_CHAT_VAULT_CODEX_ROOT || join(home, ".codex", "sessions"),
    doubao,
  };
}

export function listSources(env = process.env) {
  const r = roots(env);
  return SOURCE_DEFS.map((d) => ({
    ...d,
    path: r[d.id === "magpie" ? "opencodeDb" : d.id] || null,
    available: !!(r[d.id === "magpie" ? "opencodeDb" : d.id] && existsSync(r[d.id === "magpie" ? "opencodeDb" : d.id])),
  }));
}

/* ---------------- opencode (magpie 自己的会话) ---------------- */

function openDb(path) {
  if (!req || !path || !existsSync(path)) return null;
  try {
    const { Database } = req("bun:sqlite");
    return new Database(path, { readonly: true });
  } catch {
    return null;
  }
}

function opencodeCandidates(db, limit) {
  const rows = db.query(
    `select s.id, s.title, s.directory, s.time_created, s.time_updated,
            (select count(*) from message m where m.session_id = s.id) as msgs
       from session s
      where s.parent_id is null
      order by s.time_updated desc
      limit ?`
  ).all(limit);
  return rows;
}

function opencodeConversation(db, sessionId) {
  const s = db.query("select id, title, directory, time_created, time_updated from session where id = ?").get(sessionId);
  if (!s) return null;
  const msgs = db.query("select id, time_created, data from message where session_id = ? order by time_created").all(sessionId);
  const parts = db.query("select message_id, time_created, data from part where session_id = ? order by time_created").all(sessionId);
  const byMsg = new Map();
  for (const p of parts) {
    const list = byMsg.get(p.message_id) || [];
    list.push(p);
    byMsg.set(p.message_id, list);
  }
  const messages = [];
  for (const m of msgs) {
    let role = "assistant";
    try { role = (JSON.parse(m.data) || {}).role || "assistant"; } catch { /* keep default */ }
    const time = iso(m.time_created);
    for (const p of byMsg.get(m.id) || []) {
      let d = {};
      try { d = JSON.parse(p.data) || {}; } catch { continue; }
      const t = iso(p.time_created) || time;
      if (d.type === "text" && d.text) messages.push({ role, kind: "message", time: t, text: d.text });
      else if (d.type === "tool") {
        const name = d.tool || d.name || "tool";
        const input = d.state && d.state.input ? JSON.stringify(d.state.input) : (d.input ? JSON.stringify(d.input) : "");
        messages.push({ role: "tool", kind: "tool_call", time: t, text: clip(`${name} ${input}`, 4000) });
      }
    }
  }
  const dir = String(s.directory || "");
  return buildConversation({
    id: `opencode:${s.id}`,
    title: s.title && !/^New session/.test(s.title) ? s.title : `${folderName(dir) || "会话"} · ${String(iso(s.time_created) || "").slice(0, 10)}`,
    projectName: folderName(dir) || "opencode",
    createdAt: iso(s.time_created),
    updatedAt: iso(s.time_updated),
    source: "magpie",
    messages,
  });
}

/* ---------------- doubao work ---------------- */

function doubaoDir(root, id) { return join(root, id); }

// A 豆包 session keeps its request log at agents/<agent>/system/assignment.md
// ("## [ISO] 需求" then the request on following lines), older layouts at the
// session root. Return the first one found, main agent first.
function assignmentPath(dir) {
  const rootFile = join(dir, "assignment.md");
  if (existsSync(rootFile)) return rootFile;
  const agents = join(dir, "agents");
  if (!existsSync(agents)) return null;
  for (const e of readdirSync(agents, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = join(agents, e.name, "system", "assignment.md");
    if (existsSync(p)) return p;
  }
  return null;
}

const GENERIC_HEADINGS = new Set(["需求", "assignment", "任务", "task", "request"]);

// Read the end of a file: assignment.md is append-only, so the newest request is
// at the bottom and the head says nothing about what the conversation became.
function readTail(path, bytes = 65536) {
  try {
    const size = statSync(path).size;
    const len = Math.min(bytes, size);
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    closeSync(fd);
    return buf.toString("utf8");
  } catch { return ""; }
}

const isMetaLine = (s) =>
  !s || /^[-*>|]/.test(s) || /^(agent id|role|assigned by|created)\b/i.test(s);

// One block per turn: "## [2026-12-23T01:43:15Z] 需求" and everything under it up
// to the next timestamped heading. Splitting on timestamps only (not on every
// heading) keeps a pasted markdown heading inside the request it came from.
function requestBlocks(text) {
  const blocks = [];
  let cur = null;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    const stamped = line.match(/^#{1,6}\s*\[[^\]]*\]\s*(.*)$/);
    if (stamped) {
      cur = { heading: (stamped[1] || "").trim(), body: [] };
      blocks.push(cur);
      continue;
    }
    if (!cur) continue;
    if (isMetaLine(line)) continue;
    cur.body.push(line);
  }
  return blocks;
}

const plain = (s) => String(s || "").replace(/[`*_>]/g, "").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();

function blockTitle(block) {
  const heading = block.heading && !GENERIC_HEADINGS.has(block.heading.toLowerCase()) ? block.heading : "";
  const body = (block.body || []).find((s) => plain(s).length >= 2) || "";
  return plain(heading || body);
}

// 豆包工作 names a conversation after its **newest** request, not its first: a
// session that started from one question and has been going for hours is
// remembered by where it went. So walk the blocks backwards and take the most
// recent one that is descriptive enough to tell sessions apart ("继续" is not).
// A leading "ok / 好 / 继续" is stripped first: it is how the turn started, not
// what the turn was about.
const LEAD_FILLER = /^(?:ok|okay|好|好的|嗯+|行|可以|继续|对)[\s,，。:：、!！~]*/i;

function titleFromAssignment(text) {
  const cands = requestBlocks(text)
    .map(blockTitle)
    .filter(Boolean)
    .map((t) => ({ raw: t, bare: plain(t.replace(LEAD_FILLER, "")) }));
  // Newest first, but a turn that came down to "但是 都做" once the filler is off
  // names nothing — keep walking back to the last turn that does.
  for (let i = cands.length - 1; i >= 0; i -= 1) {
    if (cands[i].bare.length >= 6) return clip(cands[i].bare, 60);
  }
  const last = cands[cands.length - 1];
  return last ? clip(last.bare || last.raw, 60) : "";
}

// "约 11,000 条" does not need a full read: count newlines in a fixed prefix and
// scale by the file size. Reading every trajectory end to end just to print an
// estimate used to be the whole cost of a 豆包 scan (26 sessions, up to 14 MB each).
function estimateLines(path, size, sample = 262144, cap = 500000) {
  try {
    if (!size) return 0;
    if (size <= sample) {
      const text = readFileSync(path, "utf8");
      let n = 0;
      for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) n += 1;
      return Math.min(n, cap);
    }
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(sample);
    const got = readSync(fd, buf, 0, sample, 0);
    closeSync(fd);
    if (!got) return 0;
    let n = 0;
    for (let i = 0; i < got; i += 1) if (buf[i] === 10) n += 1;
    return Math.min(cap, Math.round((n / got) * size));
  } catch { return 0; }
}

// No assignment log? The opening user message is the next best title.
function firstUserText(path) {
  if (!path) return "";
  for (const rec of jsonl(readHead(path, 262144))) {
    if (String(rec.role || "").toLowerCase() !== "user") continue;
    const t = textOf(rec.content).replace(/\s+/g, " ").trim();
    if (t) return clip(t, 60);
  }
  return "";
}

function doubaoCandidates(root, limit) {
  if (!root || !existsSync(root)) return [];
  const out = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = join(root, e.name);
    const traj = walk(join(dir, "agents"), (n) => n === "trajectory.jsonl")
      .map((f) => { try { return { f, st: statSync(f) }; } catch { return null; } })
      .filter(Boolean);
    const assignment = assignmentPath(dir);
    const size = traj.reduce((n, x) => n + x.st.size, 0);
    const updated = traj.reduce((t, x) => (x.st.mtime > t ? x.st.mtime : t), new Date(0));
    const lines = traj.slice(0, 4).reduce((n, x) => n + estimateLines(x.f, x.st.size), 0);
    let title = "";
    if (assignment) title = titleFromAssignment(readTail(assignment));
    if (!title) title = firstUserText(traj[0] && traj[0].f);
    out.push({
      key: `doubao:${e.name}`,
      title: title || `豆包会话 ${e.name}`,
      projectName: "豆包工作",
      updatedAt: iso(updated.getTime() === 0 ? null : updated),
      sizeBytes: size,
      approxItems: lines,
      note: `${traj.length} 个 agent 轨迹`,
      raw: e.name,
    });
  }
  out.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return out.slice(0, limit);
}

function doubaoConversation(root, id) {
  const dir = doubaoDir(root, id);
  if (!existsSync(dir)) return null;
  const trajs = walk(join(dir, "agents"), (n) => n === "trajectory.jsonl")
    .map((f) => ({ f, mtime: statSync(f).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime);
  const messages = [];
  for (const { f } of trajs) {
    eachJsonl(readFileSync(f, "utf8"), (rec) => {
      const role = String(rec.role || "").toLowerCase();
      const time = iso(rec.time || rec.timestamp || rec.created_at);
      const text = textOf(rec.content);
      if (text) {
        messages.push({
          role: role === "user" ? "user" : role === "tool" ? "tool" : "assistant",
          kind: role === "tool" ? "tool_result" : "message",
          time,
          text,
        });
      }
      for (const call of rec.tool_calls || []) {
        const fn = (call && call.function) || {};
        messages.push({
          role: "tool",
          kind: "tool_call",
          time,
          text: clip(`${fn.name || "tool"} ${fn.arguments ? JSON.stringify(fn.arguments) : ""}`, 4000),
        });
      }
    });
  }
  const assignment = assignmentPath(dir);
  let title = "";
  if (assignment) title = titleFromAssignment(readTail(assignment));
  if (!title) title = firstUserText(trajs[0] && trajs[0].f);
  // trajectory rows carry no timestamp of their own, so the file mtimes are the
  // only honest clock available: last write is genuinely "when this session moved".
  const lastWrite = trajs.reduce((t, x) => (x.mtime > t ? x.mtime : t), 0);
  return buildConversation({
    id: `doubao:${id}`,
    title: title || `豆包会话 ${id}`,
    projectName: "豆包工作",
    updatedAt: lastWrite ? new Date(lastWrite).toISOString() : null,
    source: "doubao",
    messages,
  });
}

/* ---------------- claude code ---------------- */

function claudeFiles(root) {
  return walk(root, (n) => n.endsWith(".jsonl"));
}

// Claude Code writes environment wrappers and injected skill text into the
// transcript ("[Conversation context carried over …]", "Base directory for this
// skill: …", "<command-name>"). None of that is a user turn.
const NOISE_PREFIXES = [
  "[", "<", "caveat:", "base directory for this skill", "this session is being continued",
  "base directory:", "current status:", "cwd:",
];
function isNoiseUser(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  const low = t.toLowerCase();
  return NOISE_PREFIXES.some((p) => low.startsWith(p));
}

// Last folder of a path, whichever separator it uses. `basename` only knows the
// host's separator, so a transcript recorded on Windows and read on Linux (or a
// cwd that came through WSL) would otherwise come back as the whole string.
function folderName(p) {
  const parts = String(p || "")
    .replace(/[\\/]+$/, "")
    .split(/[\\/]+/)
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

// <slug> is the cwd with separators flattened (C--Users-Administrator-foo); its
// tail is the project folder name, which is what a person would call it.
function claudeProject(slug, cwd) {
  if (cwd) {
    const b = folderName(cwd);
    if (b) return b;
  }
  const parts = String(slug || "").split("--").filter(Boolean);
  const last = parts.length ? parts[parts.length - 1] : String(slug || "");
  return last.replace(/-+$/, "") || "Claude";
}

function claudeCandidates(root, limit) {
  const rows = claudeFiles(root).map((f) => {
    let st = null;
    try { st = statSync(f); } catch { /* ignore */ }
    if (!st) return null;
    const recs = jsonl(readHead(f, 131072));
    let cwd = "";
    let first = "";
    for (const r of recs) {
      if (!cwd && typeof r.cwd === "string") cwd = r.cwd;
      if (!first && r.type === "user") {
        const t = textOf(r.message && r.message.content);
        if (!isNoiseUser(t)) first = t.replace(/\s+/g, " ").trim();
      }
      if (cwd && first) break;
    }
    const project = claudeProject(basename(join(f, "..")), cwd);
    const stamp = (iso(st.mtime.toISOString()) || "").slice(0, 10);
    return {
      key: `claude:${f}`,
      // Automated sessions open with injected context, not a question; naming them
      // by project + date is honest where a uuid would be useless.
      title: clip(first || `${project} · ${stamp}`, 60),
      projectName: project,
      updatedAt: iso(st.mtime.toISOString()),
      sizeBytes: st.size,
      approxItems: estimateLines(f, st.size, 131072, 300000),
      note: clip(first, 120),
      raw: f,
    };
  }).filter(Boolean);
  rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return rows.slice(0, limit);
}

function claudeConversation(file) {
  if (!existsSync(file)) return null;
  const messages = [];
  let cwd = "";
  let createdAt = null;
  for (const r of jsonl(readFileSync(file, "utf8"))) {
    if (!cwd && typeof r.cwd === "string") cwd = r.cwd;
    const time = iso(r.timestamp);
    if (!createdAt && time) createdAt = time;
    if (r.type === "user") {
      const t = textOf(r.message && r.message.content);
      if (!isNoiseUser(t)) messages.push({ role: "user", kind: "message", time, text: t });
    } else if (r.type === "assistant") {
      const c = (r.message && r.message.content) || [];
      if (typeof c === "string") messages.push({ role: "assistant", kind: "message", time, text: c });
      else for (const part of c) {
        if (!part) continue;
        if (part.type === "text" && part.text) messages.push({ role: "assistant", kind: "message", time, text: part.text });
        else if (part.type === "tool_use") messages.push({ role: "tool", kind: "tool_call", time, text: clip(`${part.name} ${JSON.stringify(part.input || {})}`, 4000) });
      }
    }
  }
  const project = claudeProject(basename(join(file, "..")), cwd);
  const firstAsk = messages.find((m) => m.role === "user");
  return buildConversation({
    id: `claude:${basename(file, ".jsonl")}`,
    title: firstAsk ? firstAsk.text : `${project} · ${String(createdAt || "").slice(0, 10)}`,
    projectName: project,
    createdAt,
    source: "claude",
    messages,
  });
}

/* ---------------- codex ---------------- */

function codexCandidates(root, limit) {
  const files = walk(root, (n) => n.endsWith(".jsonl.zst"));
  const rows = files.map((f) => {
    let st = null;
    try { st = statSync(f); } catch { /* ignore */ }
    if (!st) return null;
    const name = basename(f).replace(/^rollout-/, "").replace(/\.jsonl\.zst$/, "");
    return {
      key: `codex:${f}`,
      title: `Codex 会话 ${name.slice(0, 19).replace("T", " ")}`,
      projectName: "Codex",
      updatedAt: iso(st.mtime.toISOString()),
      sizeBytes: st.size,
      approxItems: Math.round(st.size / 500),
      note: name.slice(0, 19).replace("T", " "),
      raw: f,
    };
  }).filter(Boolean);
  rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return rows.slice(0, limit);
}

function codexConversation(file) {
  if (!existsSync(file)) return null;
  const buf = readFileSync(file);
  let text = "";
  try {
    if (typeof Bun !== "undefined" && typeof Bun.zstdDecompressSync === "function") {
      text = Bun.zstdDecompressSync(buf).toString("utf8");
    } else if (typeof req === "function") {
      const zlib = req("node:zlib");
      if (typeof zlib.zstdDecompressSync === "function") text = zlib.zstdDecompressSync(buf).toString("utf8");
    }
  } catch { return null; }
  if (!text) return null;
  const messages = [];
  let cwd = "";
  for (const r of jsonl(text)) {
    const p = r.payload || {};
    if (r.type === "session_meta" || p.type === "session_meta") {
      cwd = p.cwd || (p.meta && p.meta.cwd) || cwd;
      continue;
    }
    const time = iso(r.timestamp || p.timestamp);
    if (p.type === "message" || r.type === "response_item" && p.type === "message") {
      const role = p.role === "user" ? "user" : "assistant";
      const t = textOf(p.content);
      if (t) messages.push({ role, kind: "message", time, text: t });
    } else if (p.type === "function_call") {
      messages.push({ role: "tool", kind: "tool_call", time, text: clip(`${p.name || "tool"} ${p.arguments || ""}`, 4000) });
    } else if (p.type === "function_call_output") {
      messages.push({ role: "tool", kind: "tool_result", time, text: clip(textOf(p.output), 4000) });
    }
  }
  return buildConversation({
    id: `codex:${basename(file).replace(/\.jsonl\.zst$/, "")}`,
    title: (messages.find((m) => m.role === "user") || {}).text || basename(file),
    projectName: folderName(cwd) || "Codex",
    source: "codex",
    messages,
  });
}

/* ---------------- public API ---------------- */

// A scan key carries whatever path identifies the session (a full file path for
// Claude/Codex). The stored conversation id is the short, stable form of it, so
// "already imported?" must compare against this — not the raw key.
export function keyToId(key) {
  const raw = String(key || "");
  if (raw.startsWith("claude:")) return `claude:${basename(raw.slice(7), ".jsonl")}`;
  if (raw.startsWith("codex:")) return `codex:${basename(raw.slice(6)).replace(/\.jsonl\.zst$/, "")}`;
  return raw;
}

export function scanSource(sourceId, { limit = 200 } = {}, env = process.env) {
  const r = roots(env);
  if (sourceId === "doubao") {
    return { source: sourceId, candidates: doubaoCandidates(r.doubao, limit) };
  }
  if (sourceId === "claude") {
    return { source: sourceId, candidates: claudeCandidates(r.claude, limit) };
  }
  if (sourceId === "codex") {
    return { source: sourceId, candidates: codexCandidates(r.codex, limit) };
  }
  if (sourceId === "magpie") {
    const db = openDb(r.opencodeDb);
    if (!db) return { source: sourceId, candidates: [], note: "打不开 opencode.db（需要 Bun 的 bun:sqlite，且文件要存在）" };
    try {
      const rows = opencodeCandidates(db, limit);
      return {
        source: sourceId,
        candidates: rows.map((s) => ({
          key: `opencode:${s.id}`,
          title: s.title && !/^New session/.test(s.title) ? s.title : `${folderName(s.directory) || "会话"} · ${String(iso(s.time_created) || "").slice(0, 10)}`,
          projectName: folderName(s.directory) || "opencode",
          updatedAt: iso(s.time_updated),
          sizeBytes: 0,
          approxItems: s.msgs,
          note: `${s.msgs} 条消息 · ${s.directory || ""}`,
          raw: s.id,
        })),
      };
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  }
  throw new Error(`未知来源：${sourceId}`);
}

export function loadCandidate(key, env = process.env) {
  const r = roots(env);
  const [source, ...rest] = String(key).split(":");
  const id = rest.join(":");
  if (source === "opencode" || source === "magpie") {
    const db = openDb(r.opencodeDb);
    if (!db) return null;
    try { return opencodeConversation(db, id); } finally { try { db.close(); } catch { /* ignore */ } }
  }
  if (source === "doubao") return doubaoConversation(r.doubao, id);
  if (source === "claude") return claudeConversation(id);
  if (source === "codex") return codexConversation(id);
  return null;
}
