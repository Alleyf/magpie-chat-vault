// Chat Vault page script. Served by vaultsvc.mjs from the plugin's own origin, so
// it can call /api/* (a sandboxed magpie page cannot — that is why this UI runs
// from localhost instead of inside the frame).
//
// The server hands us structured data, never markdown: the page only lays out
// turns and items, which keeps lib.mjs the single renderer of a conversation.
(() => {
  "use strict";

  const token = document.body.dataset.token || "";
  // Exports open the folder in the file manager — useful in real use, but a headless
  // check run would pop Explorer windows on the user's desktop, so ?preview=1 opts out.
  const REVEAL = !new URLSearchParams(location.search).has("preview");
  const SOURCE_LABEL = { magpie: "magpie 会话", doubao: "豆包工作", claude: "Claude Code", codex: "Codex" };
  // Fixed order on purpose: the four origins keep the same place every render,
  // so "which list is the Doubao one" never has to be re-read.
  const SOURCE_ORDER = Object.keys(SOURCE_LABEL);
  const NO_PROJECT = "（无项目）";

  let state = { vault: { stats: {}, conversations: [] }, sources: [], paths: {} };
  const ui = {
    query: "", project: "", sort: "recent", group: "source", mode: "meta",
    scan: null, scanSource: null, drawerId: null,
    picked: new Set(),        // conversation ids ticked for a bulk export
    exportFormat: "markdown",
    shown: [],                // ids the current list is displaying
  };
  let hits = null;         // last full-text result set (mode === "text")
  let searchSeq = 0;       // guards out-of-order search replies

  const $ = (sel, root) => (root || document).querySelector(sel);
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const num = (n) => Number(n || 0).toLocaleString("zh-CN");
  const size = (n) => {
    const v = Number(n || 0);
    if (v < 1024) return v + " B";
    if (v < 1048576) return (v / 1024).toFixed(1) + " KB";
    if (v < 1073741824) return (v / 1048576).toFixed(1) + " MB";
    return (v / 1073741824).toFixed(2) + " GB";
  };
  const day = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 10);
    const pad = (x) => String(x).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  };
  const clock = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  };
  // Date at minute resolution: sessions of one day are told apart by when they
  // were last touched, not by the day.
  const stamp = (iso) => [day(iso), clock(iso)].filter(Boolean).join(" ");
  const join = (parts) => parts.filter(Boolean).map(esc).join(" · ");

  /* ---------------- api ---------------- */

  async function api(action, payload) {
    // text/plain keeps the body free of a CORS preflight: this frame's origin is
    // opaque, so an application/json POST would need one. The server parses the
    // JSON regardless of the label.
    const res = await fetch("/api/action?t=" + encodeURIComponent(token), {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: JSON.stringify(Object.assign({ action }, payload || {})),
    });
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (data && data.state) state = data.state;
    // The vault's token was rotated (`.token` deleted) after this page was served.
    // A reload picks up the fresh token from the HTML instead of leaving a red
    // "token" where the conversation should be.
    if (data && data.error === "token") {
      try {
        if (!sessionStorage.getItem("cv.token-reload")) {
          sessionStorage.setItem("cv.token-reload", "1");
          location.reload();
          return data;
        }
      } catch (_) { /* no storage: the caller shows the message */ }
    }
    return data;
  }

  function toast(msg, bad) {
    const el = $("#toast");
    el.textContent = msg;
    el.className = "toast" + (bad ? " bad" : "");
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 4200);
  }

  function busy(on) {
    document.body.classList.toggle("is-busy", on);
  }

  /* ---------------- list ---------------- */

  function filtered() {
    const q = ui.query.trim().toLowerCase();
    let rows = state.vault.conversations.slice();
    if (ui.project) rows = rows.filter((c) => (c.projectName || NO_PROJECT) === ui.project);
    if (q) rows = rows.filter((c) =>
      [c.title, c.projectName, c.preview, SOURCE_LABEL[c.source] || c.source].join("\n").toLowerCase().indexOf(q) >= 0);
    if (ui.sort === "size") rows.sort((a, b) => (b.charCount || 0) - (a.charCount || 0));
    else if (ui.sort === "title") rows.sort((a, b) => String(a.title).localeCompare(String(b.title), "zh-CN"));
    else rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    return rows;
  }

  // Grouping is what makes a mixed shelf readable: the same rows, cut by origin
  // (default) or by project, each cut headed by a count. Sorting happens inside a
  // group, so "most recent first" still means within each origin.
  function groupKey(c) {
    return ui.group === "project" ? (c.projectName || NO_PROJECT) : (c.source || "other");
  }
  function groupLabel(k) {
    return ui.group === "project" ? k : (SOURCE_LABEL[k] || k);
  }
  function groupRows(rows) {
    const by = new Map();
    for (const c of rows) {
      const k = groupKey(c);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(c);
    }
    const keys = [...by.keys()].sort((a, b) => {
      if (ui.group === "project") {
        if (a === NO_PROJECT) return 1;
        if (b === NO_PROJECT) return -1;
        return a.localeCompare(b, "zh-CN");
      }
      const ra = SOURCE_ORDER.indexOf(a);
      const rb = SOURCE_ORDER.indexOf(b);
      return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb) || a.localeCompare(b);
    });
    return keys.map((k) => ({ key: k, label: groupLabel(k), rows: by.get(k) }));
  }

  function render() {
    const s = state.vault.stats || {};
    const projects = Object.keys(s.projects || {}).sort();
    const paths = state.paths || {};
    $("#footer").innerHTML =
      '<span>库位置 <code>' + esc(paths.vaultDir || "—") + "</code></span>" +
      '<span class="dot">·</span>' +
      '<span>页面服务只监听 127.0.0.1，数据不出机器</span>';

    const stats = [
      [num(s.conversations), "会话"], [num(s.turns), "轮次"], [num(s.items), "消息"],
      [num(s.chars), "字"], [num(projects.length), "项目"],
    ].map(([v, k]) => '<div class="stat"><span class="stat-v">' + v + '</span><span class="stat-k">' + k + "</span></div>").join("");

    const sources = (state.sources || []).map((src) =>
      '<button class="source' + (src.available ? "" : " off") + '" data-scan="' + esc(src.id) + '"' +
      (src.available ? "" : " disabled") + ' title="' + esc(src.path || "未找到") + '">' +
      '<span class="source-name">' + esc(src.label) + "</span>" +
      '<span class="source-note">' + (src.available ? esc(src.note) : "未找到存储") + "</span></button>").join("");

    $("#root").innerHTML =
      '<section class="stats" aria-label="规模">' + stats + "</section>" +

      '<section class="panel">' +
        '<div class="panel-head">' +
          '<h2 class="h2">扫描导入</h2>' +
          '<p class="hint">读本机已有的会话库；agent 工具与页面共用同一份扫描器，只读、不改动来源。</p>' +
        "</div>" +
        '<div class="sources">' + sources + "</div>" +
        '<div id="scan-result">' + renderScan() + "</div>" +
      "</section>" +

      '<section class="toolbar">' +
        '<label class="field"><span class="field-label">检索</span>' +
          '<input id="q" type="search" placeholder="' + (ui.mode === "text" ? "正文关键词，空格分隔（AND）" : "标题 / 项目 / 摘要") + '" value="' + esc(ui.query) + '" autocomplete="off" /></label>' +
        '<label class="field"><span class="field-label">项目</span>' +
          '<select id="project"><option value="">全部</option>' +
          projects.map((p) => '<option value="' + esc(p) + '"' + (p === ui.project ? " selected" : "") + ">" + esc(p) + "</option>").join("") +
          "</select></label>" +
        '<div class="segbar">' +
          '<div class="segmented" role="group" aria-label="检索范围">' +
            [["meta", "标题"], ["text", "正文"]].map(([k, label]) =>
              '<button data-mode="' + k + '" class="' + (ui.mode === k ? "on" : "") + '">' + label + "</button>").join("") +
          "</div>" +
          '<div class="segmented" role="group" aria-label="分组">' +
            [["source", "按来源"], ["project", "按项目"], ["none", "不分"]].map(([k, label]) =>
              '<button data-group="' + k + '" class="' + (ui.group === k ? "on" : "") + '">' + label + "</button>").join("") +
          "</div>" +
          '<div class="segmented" role="group" aria-label="排序">' +
            [["recent", "最近"], ["size", "体量"], ["title", "标题"]].map(([k, label]) =>
              '<button data-sort="' + k + '" class="' + (ui.sort === k ? "on" : "") + '">' + label + "</button>").join("") +
          "</div>" +
        "</div>" +
      "</section>" +

      '<p id="export-note" class="hint export-note" hidden></p>' +
      '<div id="list"></div>';

    paintList();
  }

  // Search / sort / filter / regroup only repaint the list, so a half-made scan
  // selection in the panel above survives typing.
  function paintList() {
    const total = (state.vault.stats || {}).conversations || 0;
    const host = $("#list");
    if (!host) return;

    // Two different questions, two different machines: the metadata filter is a
    // local pass over the index and answers instantly, while "did anyone ever say
    // X" has to read files, so it goes to the server and gets its own rendering
    // (with the matched context, not a title match).
    if (ui.mode === "text") {
      if (!ui.query.trim()) {
        hits = null;
        ui.shown = [];
        host.innerHTML = '<div class="empty"><p class="empty-title">在正文里搜</p>' +
          '<p class="empty-body">输入关键词后会读会话全文；多个词用空格分开（AND）。</p></div>';
        return;
      }
      runSearch();
      return;
    }

    const rows = filtered();
    if (!rows.length) {
      ui.shown = [];
      host.innerHTML = '<div class="empty"><p class="empty-title">' + (total ? "没有匹配的会话" : "对话仓还是空的") + "</p>" +
        '<p class="empty-body">' + (total ? "换个关键词，或清掉项目筛选。" : "点上面任一来源扫描，勾选会话后导入。") + "</p></div>";
      return;
    }
    ui.shown = rows.map((c) => String(c.id));
    const bar = listBar();
    if (ui.group === "none") {
      host.innerHTML = bar + '<ol class="rows">' + rows.map(rowHtml).join("") + "</ol>";
      return;
    }
    host.innerHTML = bar + groupRows(rows).map((g) =>
      '<section class="group">' +
        '<div class="group-head">' +
          '<h3 class="group-name">' + esc(g.label) + "</h3>" +
          '<span class="group-meta">' + num(g.rows.length) + " 个 · " +
            num(g.rows.reduce((a, c) => a + (c.charCount || 0), 0)) + " 字</span>" +
        "</div>" +
        '<ol class="rows">' + g.rows.map(rowHtml).join("") + "</ol>" +
      "</section>").join("");
  }

  // Tick selection: rows carry their own box, and the bar above the list is what
  // turns a selection into one file ("合并导出") or one file per conversation
  // ("分别导出"). It live in the same repaint as the list, so searching first and
  // then exporting exactly the hits is a two-step thing.
  function livePick() {
    const known = new Set((state.vault.conversations || []).map((c) => String(c.id)));
    for (const id of [...ui.picked]) if (!known.has(id)) ui.picked.delete(id);
    return [...ui.picked];
  }

  function listBar() {
    const n = livePick().length;
    const fmts = [["markdown", "Markdown"], ["json", "JSON"], ["jsonl", "JSONL"]];
    return '<div class="list-bar">' +
      '<button class="ghost tiny" data-pick-all="1">全选这 ' + num(ui.shown.length) + " 个</button>" +
      (n ? '<button class="ghost tiny" data-pick-none="1">清空</button>' : "") +
      '<span class="pick-sum">' + (n ? "已选 " + num(n) + " 个" : "勾选左侧方框可批量导出") + "</span>" +
      '<span class="bar-gap"></span>' +
      '<select class="pick-format" aria-label="导出格式">' +
        fmts.map(([v, l]) => '<option value="' + v + '"' + (ui.exportFormat === v ? " selected" : "") + ">" + l + "</option>").join("") +
      "</select>" +
      '<button class="primary tiny" data-export-picked="merge"' + (n ? "" : " disabled") + ">合并导出</button>" +
      '<button class="ghost tiny" data-export-picked="split"' + (n ? "" : " disabled") + ">分别导出</button>" +
      "</div>";
  }

  function refreshBar() {
    const bar = $(".list-bar");
    if (bar) bar.outerHTML = listBar();
  }

  function showExportNote(html) {
    const el = $("#export-note");
    if (!el) return;
    el.innerHTML = html;
    el.hidden = false;
  }

  // Full-text results: the server reads the transcripts and returns the matched
  // passage, so the row shows the evidence instead of a title that merely rhymes.
  async function runSearch() {
    const host = $("#list");
    const q = ui.query.trim();
    const seq = ++searchSeq;
    host.setAttribute("aria-busy", "true");
    try {
      const r = await api("search", { query: q, project: ui.project || undefined, limit: 50 });
      if (seq !== searchSeq || ui.mode !== "text") return;   // a newer query superseded this one
      if (!r.ok) throw new Error(r.error || "检索失败");
      hits = r.results || [];
      ui.shown = hits.map((h) => String(h.id));
      host.innerHTML = hits.length
        ? listBar() + '<p class="search-sum">' + num(hits.length) + " 个会话命中「" + esc(q) + "」（按命中次数排）</p>" +
          '<ol class="rows">' + hits.map(hitHtml).join("") + "</ol>"
        : '<div class="empty"><p class="empty-title">正文里没有「' + esc(q) + "」</p>" +
          '<p class="empty-body">换个词，或把检索切回「标题」只筛索引。</p></div>';
    } catch (e) {
      if (seq === searchSeq) host.innerHTML = '<p class="hint bad">' + esc(String(e.message || e)) + "</p>";
    } finally {
      if (seq === searchSeq) host.removeAttribute("aria-busy");
    }
  }

  function pickHtml(id) {
    const on = ui.picked.has(String(id));
    return '<label class="pick" data-pick="' + esc(id) + '">' +
      '<input type="checkbox"' + (on ? " checked" : "") + ' aria-label="选择这个会话" /></label>';
  }

  function hitHtml(h, i) {
    return '<li class="row hit' + (ui.picked.has(String(h.id)) ? " picked" : "") + '" data-open="' + esc(h.id) + '" tabindex="0">' +
      pickHtml(h.id) +
      '<span class="row-no">' + String(i + 1).padStart(2, "0") + "</span>" +
      '<div class="row-main">' +
        '<h3 class="row-title">' + esc(h.title || "(未命名会话)") + "</h3>" +
        '<p class="row-meta">' + join([
          SOURCE_LABEL[h.source] || h.source, h.projectName || NO_PROJECT,
          stamp(h.updatedAt), num(h.hits) + " 处命中",
        ]) + "</p>" +
        (h.snippet ? '<p class="row-preview hit-snippet">' + mark(h.snippet, ui.query) + "</p>" : "") +
      "</div>" +
      '<span class="row-go" aria-hidden="true">↗</span></li>';
  }

  // Escape first, then wrap the terms in <mark>: the snippet is transcript text
  // and must never act as markup.
  function mark(text, query) {
    const words = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    let out = esc(text);
    if (!words.length) return out;
    const escapedWords = words
      .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .map((w) => w.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    try {
      out = out.replace(new RegExp("(" + escapedWords.join("|") + ")", "gi"), "<mark>$1</mark>");
    } catch (_) { /* a query the regex cannot express: show it plain */ }
    return out;
  }

  function rowHtml(c, i) {
    const meta = join([
      ui.group === "source" ? "" : (SOURCE_LABEL[c.source] || c.source),
      c.projectName || NO_PROJECT, stamp(c.updatedAt),
      c.turnCount ? num(c.turnCount) + " 轮" : "", c.itemCount ? num(c.itemCount) + " 条" : "",
      c.charCount ? num(c.charCount) + " 字" : "",
    ]);    return '<li class="row' + (ui.picked.has(String(c.id)) ? " picked" : "") + '" data-open="' + esc(c.id) + '" tabindex="0">' +
      pickHtml(c.id) +
      '<span class="row-no">' + String(i + 1).padStart(2, "0") + "</span>" +
      '<div class="row-main">' +
        '<h3 class="row-title">' + esc(c.title || "(未命名会话)") + "</h3>" +
        '<p class="row-meta">' + meta + "</p>" +
        (c.preview ? '<p class="row-preview">' + esc(c.preview) + "</p>" : "") +
      "</div>" +
      '<span class="row-go" aria-hidden="true">↗</span></li>';
  }

  // Candidates are grouped before anything is ticked: a source's sessions arrive
  // as one flat flood, and "which of these do I actually want" is a question about
  // projects, not about row order. Each group carries its own count and its own
  // select button, so a project can be taken whole without hunting rows.
  function candGroups(cands) {
    const by = new Map();
    for (const c of cands) {
      const k = c.projectName || NO_PROJECT;
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(c);
    }
    // Biggest projects first: when a source has twenty one-session projects, the
    // clusters worth taking are the ones that should meet the eye first.
    return [...by.keys()].sort((a, b) => {
      if (a === NO_PROJECT) return 1;
      if (b === NO_PROJECT) return -1;
      return by.get(b).length - by.get(a).length || a.localeCompare(b, "zh-CN");
    }).map((k) => ({ key: k, rows: by.get(k) }));
  }

  function renderScan() {
    const scan = ui.scan;
    if (!scan) return '<p class="hint scan-idle">选一个来源开始扫描。</p>';
    if (!scan.candidates || !scan.candidates.length) {
      return '<p class="hint scan-idle">' + esc(scan.note || ((SOURCE_LABEL[scan.source] || scan.source) + " 里没扫到会话。")) + "</p>";
    }
    const pending = scan.candidates.filter((c) => !c.imported).length;
    const groups = candGroups(scan.candidates);
    return '<div class="scan-bar">' +
        '<span class="scan-sum">' + esc(SOURCE_LABEL[scan.source] || scan.source) + " · " +
          scan.candidates.length + " 个会话，其中 " + pending + " 个未导入 · " +
          groups.length + " 个项目</span>" +
        '<div class="scan-actions">' +
          '<button class="ghost" data-check="all">全选未导入</button>' +
          '<button class="ghost" data-check="none">清空</button>' +
          '<button class="primary" id="do-import">导入选中</button>' +
        "</div></div>" +
      '<div class="cand-groups">' + groups.map((g) => {
        const todo = g.rows.filter((c) => !c.imported).length;
        return '<section class="cand-group">' +
          '<div class="group-head flat">' +
            '<h3 class="group-name">' + esc(g.key) + "</h3>" +
            '<span class="group-meta">' + g.rows.length + " 个" + (todo ? " · " + todo + " 未导入" : " · 已全在库") + "</span>" +
            '<button class="ghost tiny" data-check-group="' + esc(g.key) + '"' + (todo ? "" : " disabled") + ">选这组</button>" +
          "</div>" +
          '<ul class="cands">' + g.rows.map((c) =>
            '<li class="cand' + (c.imported ? " done" : "") + '"><label class="cand-label">' +
              '<input type="checkbox" data-key="' + esc(c.key) + '" />' +
              '<span class="cand-body">' +
                '<span class="cand-title">' + esc(c.title || c.key) + (c.imported ? '<span class="badge">已在库</span>' : "") + "</span>" +
                '<span class="cand-meta">' + join([stamp(c.updatedAt), c.approxItems ? "约 " + num(c.approxItems) + " 条" : "", c.sizeBytes ? size(c.sizeBytes) : ""]) + "</span>" +
              "</span></label></li>").join("") +
          "</ul></section>";
      }).join("") + "</div>";
  }

  /* ---------------- events ---------------- */

  document.addEventListener("click", async (ev) => {
    const scanBtn = ev.target.closest("[data-scan]");
    if (scanBtn) {
      const source = scanBtn.dataset.scan;
      ui.scanSource = source;
      ui.scan = null;
      $("#scan-result").innerHTML = '<p class="hint scan-idle">正在扫描 ' + esc(SOURCE_LABEL[source] || source) + "…</p>";
      busy(true);
      try {
        const r = await api("scan", { source });
        if (!r.ok) throw new Error(r.error || "扫描失败");
        ui.scan = r.scan;
      } catch (e) {
        ui.scan = null;
        $("#scan-result").innerHTML = '<p class="hint scan-idle bad">' + esc(String(e.message || e)) + "</p>";
      } finally {
        busy(false);
        if (ui.scan) $("#scan-result").innerHTML = renderScan();
      }
      return;
    }

    const checkGroup = ev.target.closest("[data-check-group]");
    if (checkGroup) {
      const box = checkGroup.closest(".cand-group");
      if (box) {
        box.querySelectorAll("input[data-key]").forEach((el) => {
          el.checked = !el.closest(".cand").classList.contains("done");
        });
      }
      return;
    }

    const check = ev.target.closest("[data-check]");
    if (check) {
      const on = check.dataset.check === "all";
      document.querySelectorAll("input[data-key]").forEach((el) => {
        el.checked = on && !el.closest(".cand").classList.contains("done");
      });
      return;
    }

    const doImport = ev.target.closest("#do-import");
    if (doImport) {
      const keys = [...document.querySelectorAll("input[data-key]:checked")].map((el) => el.dataset.key);
      if (!keys.length) { toast("先勾选要导入的会话", true); return; }
      busy(true);
      doImport.disabled = true;
      doImport.textContent = "导入中…";
      try {
        const r = await api("import", { keys });
        if (!r.ok) throw new Error(r.error || "导入失败");
        const st = r.stats || {};
        const bad = (r.failed || []).length;
        toast("导入 " + (st.imported || 0) + " 个，更新 " + (st.updated || 0) + " 个" + (bad ? "，" + bad + " 个读不到" : ""), !st.imported && bad > 0);
        const again = await api("scan", { source: ui.scanSource });
        if (again.ok) ui.scan = again.scan;
      } catch (e) {
        toast(String(e.message || e), true);
      } finally {
        busy(false);
        render();
      }
      return;
    }

    const sortBtn = ev.target.closest("[data-sort]");
    if (sortBtn) {
      ui.sort = sortBtn.dataset.sort;
      document.querySelectorAll("[data-sort]").forEach((b) => b.classList.toggle("on", b === sortBtn));
      paintList();
      return;
    }

    const groupBtn = ev.target.closest("[data-group]");
    if (groupBtn) {
      ui.group = groupBtn.dataset.group;
      document.querySelectorAll("[data-group]").forEach((b) => b.classList.toggle("on", b === groupBtn));
      paintList();
      return;
    }

    const modeBtn = ev.target.closest("[data-mode]");
    if (modeBtn) {
      ui.mode = modeBtn.dataset.mode;
      document.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("on", b === modeBtn));
      const input = $("#q");
      if (input) {
        input.placeholder = ui.mode === "text" ? "正文关键词，空格分隔（AND）" : "标题 / 项目 / 摘要";
        input.focus();
      }
      paintList();
      return;
    }

    // The tick box lives inside the row, so it must be checked before "open this
    // row" or every click on a box would also open the drawer. The label's own
    // default action still toggles the input; the change event updates the state.
    if (ev.target.closest(".pick")) return;

    const pickAll = ev.target.closest("[data-pick-all]");
    if (pickAll) {
      for (const id of ui.shown) ui.picked.add(String(id));
      paintList();
      return;
    }
    if (ev.target.closest("[data-pick-none]")) {
      ui.picked.clear();
      paintList();
      return;
    }

    const bulk = ev.target.closest("[data-export-picked]");
    if (bulk) {
      const ids = livePick();
      if (!ids.length) { toast("先勾选要导出的会话", true); return; }
      const split = bulk.dataset.exportPicked === "split";
      const fmtSel = $(".pick-format");
      if (fmtSel && fmtSel.value) ui.exportFormat = fmtSel.value;
      const label = bulk.textContent;
      busy(true);
      bulk.disabled = true;
      bulk.textContent = "导出中…";
      try {
        const r = await api("export", {
          ids, format: ui.exportFormat, split,
          name: ids.length > 1 ? "chat-vault" : undefined, reveal: REVEAL,
        });
        if (!r.ok) throw new Error(r.error || "导出失败");
        const files = r.files || [];
        const first = files[0] || "";
        const nm = first.split(/[\\/]/).pop();
        toast(split
          ? "已导出 " + num(files.length) + " 个文件到 exports/"
          : "已合并导出 " + num(r.count || ids.length) + " 个会话" + (nm ? "到 " + nm : ""));
        showExportNote("已写入 <code>" + esc(first) + "</code>" +
          (files.length > 1 ? " 等 " + num(files.length) + " 个文件" : "") +
          (r.revealed ? "（已打开所在文件夹）" : ""));
        ui.picked.clear();
        paintList();
      } catch (e) {
        toast(String(e.message || e), true);
      } finally {
        busy(false);
        bulk.disabled = false;
        bulk.textContent = label;
      }
      return;
    }

    const row = ev.target.closest("[data-open]");
    if (row) { openDrawer(row.dataset.open); return; }

    if (ev.target.closest("[data-close]")) { closeDrawer(); return; }
    if (ev.target.closest("[data-reload]")) { location.reload(); return; }
    if (ev.target.closest("[data-earlier]")) { loadEarlier(); return; }

    const exp = ev.target.closest("[data-export]");
    if (exp) {
      busy(true);
      try {
        const r = await api("export", { ids: [exp.dataset.export], format: exp.dataset.format || "markdown", reveal: REVEAL });
        if (!r.ok) throw new Error(r.error || "导出失败");
        // The archive lands in the vault's exports/ folder; show its name and the
        // folder in place so the path can be copied straight into Explorer.
        const file = (r.files || [])[0] || "";
        const name = file.split(/[\\/]/).pop();
        toast(name ? "已导出 " + name + "（在库目录 exports/）" : "已导出 " + num(r.count || 0) + " 个会话");
        const note = $(".drawer-note");
        if (note) note.remove();
        const box = $(".drawer-actions");
        if (box && file) {
          const p = document.createElement("p");
          p.className = "hint drawer-note";
          p.innerHTML = "已写入 <code>" + esc(file) + "</code>" + (r.revealed ? "（已打开所在文件夹）" : "");
          box.insertAdjacentElement("afterend", p);
        }
      } catch (e) { toast(String(e.message || e), true); } finally { busy(false); }
      return;
    }

    const del = ev.target.closest("[data-remove]");
    if (del) {
      busy(true);
      try {
        const r = await api("remove", { ids: [del.dataset.remove] });
        if (!r.ok) throw new Error(r.error || "移除失败");
        ui.picked.delete(String(del.dataset.remove));
        closeDrawer();
        render();
        toast("已从仓里移除（原始来源未动）");
      } catch (e) { toast(String(e.message || e), true); } finally { busy(false); }
    }
  });

  document.addEventListener("input", (ev) => {
    if (ev.target.id !== "q") return;
    ui.query = ev.target.value;
    // Metadata filtering is instant; reading transcripts is not, so the text mode
    // waits for typing to pause instead of firing on every keystroke.
    clearTimeout(paintList._t);
    if (ui.mode === "text") paintList._t = setTimeout(paintList, 220);
    else paintList();
  });

  document.addEventListener("change", (ev) => {
    const box = ev.target.closest && ev.target.closest(".pick");
    if (box && ev.target.matches("input[type=checkbox]")) {
      const id = String(box.dataset.pick);
      if (ev.target.checked) ui.picked.add(id); else ui.picked.delete(id);
      const li = box.closest(".row");
      if (li) li.classList.toggle("picked", ev.target.checked);
      refreshBar();
      return;
    }
    if (ev.target.classList && ev.target.classList.contains("pick-format")) {
      ui.exportFormat = ev.target.value;
      return;
    }
    if (ev.target.id === "project") { ui.project = ev.target.value; paintList(); }
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") closeDrawer();
    if (ev.key === "Enter" && ev.target.classList && ev.target.classList.contains("row")) openDrawer(ev.target.dataset.open);
  });

  /* ---------------- drawer ---------------- */

  // One page of the transcript is 200 items. A drawer opens on the *last* page and
  // scrolls to the bottom: you open a conversation to read what was just said, not
  // the greeting. Older pages are pulled in on demand by `loadEarlier()`.
  const DRAWER_PAGE = 200;
  let drawn = null;   // { id, turns, window:{start,end,total}, hasEarlier }

  async function openDrawer(id) {
    ui.drawerId = id;
    drawn = null;
    const row = state.vault.conversations.find((c) => String(c.id) === String(id)) || {};
    const drawer = $("#drawer");
    $("#scrim").hidden = false;
    drawer.hidden = false;
    document.body.classList.add("drawer-open");
    drawer.innerHTML =
      '<div class="drawer-head"><div>' +
        '<p class="kicker">' + esc(join([SOURCE_LABEL[row.source] || "会话", row.projectName || ""])) + "</p>" +
        '<h2 class="drawer-title">' + esc(row.title || id) + "</h2>" +
        '<p class="row-meta">' + join([
          row.createdAt ? "创建 " + stamp(row.createdAt) : "",
          row.updatedAt ? "更新 " + stamp(row.updatedAt) : "",
          row.turnCount ? num(row.turnCount) + " 轮" : "", row.itemCount ? num(row.itemCount) + " 条" : "",
          row.charCount ? num(row.charCount) + " 字" : "",
        ]) + "</p>" +
      "</div>" +
      '<button class="icon" data-close aria-label="关闭">✕</button></div>' +
      '<div class="drawer-actions">' +
        '<button class="ghost" data-export="' + esc(id) + '" data-format="markdown">导出 Markdown</button>' +
        '<button class="ghost" data-export="' + esc(id) + '" data-format="json">导出 JSON</button>' +
        '<button class="ghost danger" data-remove="' + esc(id) + '">移除</button>' +
      "</div>" +
      '<div class="drawer-body" id="drawer-body"><p class="hint">读取中…</p></div>';

    await loadTail(id);
  }

  async function loadTail(id) {
    const el = $("#drawer-body");
    // Clicking row A then row B quickly means two requests are in flight; only the
    // one that still matches the open drawer may paint.
    const stale = () => ui.drawerId !== id || !$("#drawer-body");
    try {
      const r = await api("conversation", { id, limit: DRAWER_PAGE });
      if (stale()) return;
      if (!r.ok || !r.found) {
        el.innerHTML = '<p class="hint bad">' + esc(r.error === "token"
          ? "页面的访问令牌已过期：刷新一下页面（Ctrl+R）再打开。"
          : (r.error || "读不到这个会话")) + "</p>";
        return;
      }
      drawn = { id, turns: r.turns || [], window: r.window, hasEarlier: !!r.hasEarlier };
      paintDrawer(el);
      el.scrollTop = el.scrollHeight;   // land on the newest message
    } catch (e) {
      if (!stale()) el.innerHTML = '<p class="hint bad">' + esc(String(e.message || e)) + "</p>";
    }
  }

  async function loadEarlier() {
    if (!drawn || !drawn.hasEarlier) return;
    const id = drawn.id;
    const el = $("#drawer-body");
    const btn = el && el.querySelector("[data-earlier]");
    if (btn) btn.disabled = true;
    try {
      const r = await api("conversation", { id, limit: DRAWER_PAGE, end: drawn.window.start });
      if (!el || ui.drawerId !== id || !drawn) return;
      if (!r.ok || !r.found) {
        if (btn) btn.disabled = false;
        toast(r.error === "token" ? "页面的访问令牌已过期：刷新一下页面（Ctrl+R）" : (r.error || "读不到更早的内容"), true);
        return;
      }
      // Read position is measured from the bottom, so prepending older turns does
      // not move the text the reader is looking at.
      const fromBottom = el.scrollHeight - el.scrollTop;
      drawn.turns = (r.turns || []).concat(drawn.turns);
      drawn.window = { start: r.window.start, end: drawn.window.end, total: r.window.total };
      drawn.hasEarlier = !!r.hasEarlier;
      paintDrawer(el);
      el.scrollTop = el.scrollHeight - fromBottom;
    } catch (e) {
      if (btn) btn.disabled = false;
      toast(String(e.message || e), true);
    }
  }

  function paintDrawer(el) {
    const { start, end, total } = drawn.window;
    const earlier = drawn.hasEarlier
      ? '<button class="ghost tiny earlier" data-earlier="1">载入更早（上面还有 ' + num(start) + " 条）</button>"
      : "";
    const foot = drawn.hasEarlier
      ? "显示最近 " + num(end - start) + " 条（第 " + num(start + 1) + "–" + num(end) + " 条） / 共 " + num(total) + " 条；完整内容请导出。"
      : "共 " + num(total) + " 条，已全部显示。";
    el.innerHTML = earlier + renderTurns(drawn.turns) + '<p class="hint drawer-foot">' + foot + "</p>";
  }

  function roleLabel(it) {
    if (it.kind === "tool_call") return "工具调用";
    if (it.kind === "tool_result") return "工具结果";
    if (it.role === "user") return "用户";
    if (it.role === "tool") return "工具";
    return "助手";
  }

  const isTool = (it) => it.kind === "tool_call" || it.kind === "tool_result" || it.role === "tool";

  function msgHtml(it) {
    const body = isTool(it)
      ? '<div class="msg-text tool">' + esc(it.text) + "</div>"
      : '<div class="msg-text md">' + md(it.text) + "</div>";
    return '<div class="msg msg-' + esc(it.role) + " kind-" + esc(it.kind) + '">' +
      '<span class="msg-role">' + esc(roleLabel(it)) + "</span>" + body +
      (it.truncated ? '<span class="badge">源端截断</span>' : "") +
      "</div>";
  }

  // A deliberately small Markdown renderer. The page ships as three static files
  // and cannot load a parser from a CDN (offline, and the plugin frame forbids it),
  // so this covers what transcripts actually contain: fences, headings, lists,
  // quotes, rules, tables, and inline code / bold / italic / strike / links.
  // Text is HTML-escaped first; the only tags that reach the DOM are the ones
  // added here, so no transcript content can inject markup.
  function md(src) {
    const lines = String(src == null ? "" : src).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0;

    const inline = (s) => esc(s)
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s（(【>])\*([^*\n]+)\*/g, "$1<em>$2</em>")
      .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/g,
        '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>');

    const isListLine = (l) => /^\s{0,6}(?:[-*+]|\d+[.)])\s+\S/.test(l);
    const isBlockStart = (l) => /^\s{0,3}(?:#{1,6}\s|>|```|~~~)/.test(l) || isListLine(l) || /^\s*\|/.test(l);

    const listHtml = (entries) => {
      let html = "";
      const open = [];   // [{tag, depth}]
      let depth = 0;
      for (const e of entries) {
        const d = e.indent >= 2 ? 1 : 0;
        while (depth > d) { html += "</" + open.pop().tag + ">"; depth -= 1; }
        if (depth < d) { html += "<" + e.tag + ">"; open.push({ tag: e.tag, depth: d }); depth = d; }
        html += "<li>" + inline(e.text) + "</li>";
      }
      while (open.length) html += "</" + open.pop().tag + ">";
      return html;
    };

    while (i < lines.length) {
      const line = lines[i];

      const fence = line.match(/^\s*(```+|~~~+)/);
      if (fence) {
        const mark = fence[1];
        const buf = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith(mark)) { buf.push(lines[i]); i += 1; }
        i += 1;
        out.push('<pre class="code"><code>' + esc(buf.join("\n")) + "</code></pre>");
        continue;
      }
      if (!line.trim()) { i += 1; continue; }

      const head = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
      if (head) {
        const n = Math.min(4, head[1].length);
        out.push("<h" + n + ">" + inline(head[2].trim().replace(/\s+#+\s*$/, "")) + "</h" + n + ">");
        i += 1;
        continue;
      }
      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { out.push("<hr />"); i += 1; continue; }

      if (/^\s*\|/.test(line) && /^\s*\|?[\s:|-]*-[\s:|-]*$/.test(lines[i + 1] || "")) {
        const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const cols = cells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(cells(lines[i])); i += 1; }
        out.push("<table><thead><tr>" + cols.map((c) => "<th>" + inline(c) + "</th>").join("") +
          "</tr></thead><tbody>" + rows.map((r) => "<tr>" + r.map((c) => "<td>" + inline(c) + "</td>").join("") + "</tr>").join("") +
          "</tbody></table>");
        continue;
      }

      if (/^\s{0,3}>/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s{0,3}>/.test(lines[i])) { buf.push(lines[i].replace(/^\s{0,3}>\s?/, "")); i += 1; }
        out.push("<blockquote>" + buf.map(inline).join("<br />") + "</blockquote>");
        continue;
      }

      if (isListLine(line)) {
        const entries = [];
        while (i < lines.length && isListLine(lines[i])) {
          const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
          entries.push({ indent: m[1].replace(/\t/g, "  ").length, tag: /\d/.test(m[2]) ? "ol" : "ul", text: m[3] });
          i += 1;
        }
        out.push(listHtml(entries));
        continue;
      }

      const para = [];
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) { para.push(inline(lines[i])); i += 1; }
      out.push("<p>" + para.join("<br />") + "</p>");
    }
    return out.join("");
  }

  // Tool traffic is usually the bulk of a transcript and rarely what you came to
  // read, so consecutive tool items collapse into one native <details>.
  function itemsHtml(items) {
    let out = "";
    let run = [];
    const flush = () => {
      if (!run.length) return;
      out += '<details class="tools"><summary>' + run.length + ' 条工具记录</summary>' + run.map(msgHtml).join("") + "</details>";
      run = [];
    };
    for (const it of items || []) {
      if (isTool(it)) { run.push(it); continue; }
      flush();
      out += msgHtml(it);
    }
    flush();
    return out;
  }

  // Items arrive normalized; the page only styles roles and keeps whitespace.
  function renderTurns(turns) {
    return (turns || []).map((t) =>
      '<section class="turn">' +
        '<p class="turn-head">第 ' + (t.index + 1) + " 轮" + (t.time ? " · " + esc(clock(t.time)) : "") + "</p>" +
        itemsHtml(t.items) +
      "</section>").join("");
  }

  function closeDrawer() {
    ui.drawerId = null;
    drawn = null;
    $("#drawer").hidden = true;
    $("#scrim").hidden = true;
    document.body.classList.remove("drawer-open");
  }

  /* ---------------- boot ---------------- */

  async function boot() {
    if (!token || token.indexOf("__VAULT_TOKEN__") >= 0) {
      $("#root").innerHTML = '<div class="empty"><p class="empty-title">这是静态文件</p>' +
        '<p class="empty-body">页面由插件的本地服务提供；直接打开本文件读不到数据。</p></div>';
      return;
    }
    try {
      const res = await fetch("/api/state?t=" + encodeURIComponent(token));
      const data = await res.json();
      if (data && data.ok && data.state) {
        state = data.state;
        try { sessionStorage.removeItem("cv.token-reload"); } catch (_) { /* fine */ }
      } else {
        throw new Error(data && data.error ? data.error : "HTTP " + res.status);
      }
    } catch (e) {
      // An unexplained blank page is the worst outcome: say what failed and leave
      // a way to retry, instead of the empty shell with a working toolbar.
      $("#root").innerHTML = '<div class="empty"><p class="empty-title">读不到对话仓</p>' +
        '<p class="empty-body">' + esc(String(e.message || e)) +
        "。若是刚打开页面，服务可能还在启动——重新载入一次即可。</p>" +
        '<p><button class="ghost" data-reload="1">重新载入</button></p></div>';
      return;
    }
    render();
  }

  boot();
})();
