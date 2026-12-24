// The way in: this page's only job is to hand its frame to the plugin host's
// own localhost service (vaultsvc.mjs), the way page-chat's and layerfs's
// boot.js do it.
//
// It must jump directly, never probe first and never nest a frame: the page's
// CSP is connect-src 'none' (and frames are not allowed either), so no network
// probe of any kind is possible — the only network action a page like this has
// is navigating itself. A child <iframe> was tried and is the wrong shape for
// exactly this reason.
//
// The port comes from the plugin's options (port), falling back to the
// service default; a static file cannot import vaultsvc.mjs, so the number is
// repeated here and the two must match. `?port=` is for local debugging only.
//
// In a browser on another computer (`magpie web`, Docker) 127.0.0.1 is that
// computer, not this one: package.json's magpie.page.service lets magpie
// forward the service on its own address, and the bridge names it
// magpie.service. That form already carries the service's token.
(async () => {
  const DEFAULT_PORT = 43871;
  let port = DEFAULT_PORT;
  let theme = "";
  let service = "";

  try {
    const t = await window.magpie?.ready;
    if (t && typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
  } catch { /* no bridge: the served page follows the system media query */ }

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch { /* an older magpie names no service */ }

  try {
    const o = await window.magpie?.options?.get?.();
    const n = Number(o?.port);
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n;
  } catch { /* no options: the default port */ }

  try {
    const dbg = Number(new URLSearchParams(location.search).get("port"));
    if (Number.isInteger(dbg) && dbg > 0 && dbg < 65536) port = dbg;
  } catch { /* no query */ }

  const base = service || `http://127.0.0.1:${port}/`;
  location.replace(`${base}${theme ? `?theme=${theme}` : ""}`);
})();
