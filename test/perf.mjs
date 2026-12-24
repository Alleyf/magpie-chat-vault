// Where the time goes. Reads a copy of the real vault (never the live one) and
// prints one line per operation, so a change can be judged by numbers instead of
// by feel. Usage:
//
//   bun test/perf.mjs                 # this checkout
//   bun test/perf.mjs ../old-version  # another checkout, same measurements
//
// Order matters: the read-only pass runs first, exports last. Both the copy and
// the very first read of a freshly written 15 MB file can stall behind a virus
// scanner for half a minute, which would otherwise land on whatever is measured
// first — so the bodies are warmed (untimed) before the clock starts.
import { cpSync, mkdirSync, rmSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";

const here = new URL("../", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const src = process.argv[2] || here;
const lib = await import(new URL(`file://${join(src, "lib.mjs")}`).href);
const sources = await import(new URL(`file://${join(src, "sources.mjs")}`).href);

const realVault = process.env.MAGPIE_CHAT_VAULT_SRC ||
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "chat-vault");
const work = join(tmpdir(), `chat-vault-perf-${Date.now()}`);
const cfg = join(work, "cfg");
const vault = join(cfg, "chat-vault");
mkdirSync(join(vault, "conversations"), { recursive: true });
if (existsSync(join(realVault, "index.json"))) {
  cpSync(join(realVault, "index.json"), join(vault, "index.json"));
  cpSync(join(realVault, "conversations"), join(vault, "conversations"), { recursive: true });
} else {
  console.error(`no vault at ${realVault} — set MAGPIE_CHAT_VAULT_SRC`);
  process.exit(2);
}
process.env.MAGPIE_CHAT_VAULT_CONFIG_DIR = cfg;

// Warm the page cache / virus scanner before anything is timed.
for (const f of readdirSync(join(vault, "conversations"))) readFileSync(join(vault, "conversations", f));

const rows = [];
const now = () => performance.now();
function time(label, fn, runs = 1) {
  const t0 = now();
  let r;
  for (let i = 0; i < runs; i += 1) r = fn();
  rows.push([label, (now() - t0) / runs, runs]);
  return r;
}

const idx = lib.readIndex();
const first = idx.conversations[0];
const second = idx.conversations[1];
const bytes = idx.conversations.reduce((n, c) => {
  try { return n + statSync(join(vault, "conversations", c.file)).size; } catch { return n; }
}, 0);
const biggest = idx.conversations.reduce((a, b) => ((b.charCount || 0) > (a.charCount || 0) ? b : a), idx.conversations[0]);

console.log(`checkout: ${src}`);
console.log(`vault:    ${idx.conversations.length} conversations, ${(bytes / 1048576).toFixed(1)} MB\n`);

/* scanning + importing from a real source root (read-only against it) */
const t0 = now();
const scanned = sources.scanSource("doubao", { limit: 200 });
rows.push([`scan doubao (${scanned.candidates.length} candidates)`, now() - t0, 1]);
const heavy = scanned.candidates.slice().sort((a, b) => b.sizeBytes - a.sizeBytes)[0];
if (heavy) {
  const conv = time(`load candidate ${(heavy.sizeBytes / 1048576).toFixed(1)} MB`, () => sources.loadCandidate(heavy.key), 1);
  if (conv) time("ingest that conversation", () => lib.ingestConversations([conv], { mode: "replace" }), 1);
}

/* index — the page touches this on every action */
time("index read (×500)", () => lib.readIndex(), 500);

/* full-text search: cold = parse the bodies, warm = read the cached text */
time(`search cold (${biggest.id.slice(0, 22)})`, () => lib.searchVault({ query: "飞书", limit: 20 }), 1);
time("search warm (×10)", () => lib.searchVault({ query: "飞书", limit: 20 }), 10);
time("search warm, other term (×10)", () => lib.searchVault({ query: "文件", limit: 20 }), 10);

/* the drawer's window: what happens when a row is clicked */
if (typeof lib.conversationWindow === "function") {
  time(`drawer window, cold (200 of ${biggest.itemCount})`, () => lib.conversationWindow(biggest.id, { limit: 200, itemChars: 4000, toolChars: 800 }), 1);
  time("drawer window, warm (×20)", () => lib.conversationWindow(biggest.id, { limit: 200, itemChars: 4000, toolChars: 800 }), 20);
} else {
  // What the old service did: read the whole body, flatten every item, slice.
  const legacy = () => {
    const r = lib.getConversation(biggest.id, { format: "json" });
    const all = [];
    for (const t of r.turns || []) for (const it of t.items || []) all.push({ turn: t.index, time: t.time, it });
    const end = all.length;
    return all.slice(Math.max(0, end - 200), end);
  };
  time(`drawer window, cold (200 of ${biggest.itemCount})`, legacy, 1);
  time("drawer window, warm (×20)", legacy, 20);
}

/* exports — writes, so they come last */
time("export 1 md (biggest)", () => lib.exportConversations({ ids: [biggest.id], format: "markdown" }), 1);
time("export 1 json (biggest)", () => lib.exportConversations({ ids: [biggest.id], format: "json" }), 1);
if (second) {
  const both = [biggest.id, second.id];
  time("export 2 merged md", () => lib.exportConversations({ ids: both, format: "markdown" }), 1);
  time("export 2 merged json", () => lib.exportConversations({ ids: both, format: "json" }), 1);
  time("export 2 split md", () => lib.exportConversations({ ids: both, format: "markdown", split: true }), 1);
}
if (first && first !== biggest) {
  time("export 1 md (smallest)", () => lib.exportConversations({ ids: [first.id], format: "markdown" }), 1);
}

console.log("\n  op                                        ms      runs");
for (const [label, ms, runs] of rows) {
  console.log(`  ${label.padEnd(40)} ${ms.toFixed(1).padStart(7)}  ${String(runs).padStart(5)}`);
}

rmSync(work, { recursive: true, force: true });
