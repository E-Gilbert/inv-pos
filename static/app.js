/* CFC INV-POS — front end.
 * Plain JavaScript, no build step and nothing loaded from the internet: it runs fully on the LAN.
 * Quantities are stored in g / ml / pcs. Staff see kg / L when counting stock and receiving,
 * and g / ml in recipes (per plate).
 *
 * The server enforces every permission; the UI only hides what a role can't use.
 * Every checkout carries a client_ref so a retry after a network drop can never double-charge.
 */
"use strict";

const S = {
  token: null, staff: null, state: null, perms: new Set(), menu: { categories: [], items: [] },
  cart: [], discount: null, cat: "all", view: "dash", setupTab: "menu", reportTab: "hub", reportDay: null, orderType: null, rptFrom: null, rptTo: null, rptKey: "sales",
  stockFilter: "all", stockSearch: "", pending: null, tab: null, tabs: [], sendBatch: null,
};
const $app = document.getElementById("app");

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cur = () => (S.state?.settings?.currency || "KES");
const money = (n) => { const v = Number(n || 0); return cur() + " " + v.toLocaleString("en-KE", { minimumFractionDigits: Number.isInteger(Math.round(v * 100) / 100) ? 0 : 2, maximumFractionDigits: 2 }); };
const big = { g: ["kg", 1000], ml: ["L", 1000], pcs: ["pcs", 1] };
const bigUnit = (u) => (big[u] || ["", 1])[0];
const toBig = (q, u) => (q == null ? null : q / (big[u] || ["", 1])[1]);
const fromBig = (q, u) => (q === "" || q == null ? null : Number(q) * (big[u] || ["", 1])[1]);
function fmtQty(q, u, signed = false) {
  if (q == null) return "–";
  const v = toBig(q, u);
  const s = Number(v.toFixed(u === "pcs" ? 2 : 3)).toLocaleString("en-KE", { maximumFractionDigits: 3 });
  return (signed && v > 0 ? "+" : "") + s + " " + bigUnit(u);
}
const can = (p) => S.perms.has(p);
const isManager = () => can("reports.view");
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 864e5 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const uuid = () => (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") :
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
function terminalId() {
  let t = store.get("cfc_terminal");
  if (!t) { t = "T-" + uuid().slice(0, 12); store.set("cfc_terminal", t); }
  return t;
}
const STATUS_LABEL = { out: "Out of stock", critical: "Critical", low: "Low stock", healthy: "Healthy", inactive: "Inactive" };
const STATUS_COLOUR = { out: "red", critical: "red", low: "amber", healthy: "green", inactive: "grey" };
const stBadge = (s) => `<span class="st ${STATUS_COLOUR[s] || "grey"}">${esc(STATUS_LABEL[s] || s)}</span>`;
const incomingBadge = (q, u) => (q > 0 ? `<span class="st blue">Incoming ${fmtQty(q, u)}</span>` : "");

class NetError extends Error {}
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}), "X-Terminal": terminalId() };
  if (S.token) headers["X-Token"] = S.token;
  if (opts.json !== undefined) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(opts.json); }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeout || 20000);
  let res;
  try { res = await fetch(path, { ...opts, headers, signal: ctl.signal }); }
  catch { throw new NetError("Can't reach the POS server. Check the network cable / Wi-Fi."); }
  finally { clearTimeout(timer); }
  if (res.status === 401 && path !== "/api/login") { logout(true); throw new Error("Session expired. Log in again."); }
  if (!res.ok) {
    let msg = res.statusText;
    try { const j = await res.json(); msg = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail); } catch {}
    if (res.status === 403 && /Change your PIN/.test(msg)) { renderChangePin(true); }
    const e = new Error(msg); e.status = res.status; throw e;
  }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res;
}

function toast(msg, bad = false) {
  let box = document.getElementById("toasts");
  if (!box) { box = document.createElement("div"); box.id = "toasts"; document.body.appendChild(box); }
  const t = document.createElement("div");
  t.className = "toast" + (bad ? " bad" : "");
  t.setAttribute("role", bad ? "alert" : "status");
  t.textContent = msg;
  box.appendChild(t);
  setTimeout(() => t.remove(), bad ? 7000 : 2500);
}
const fail = (e) => toast(e.message || String(e), true);

function openWhatsAppDraft(message) {
  let phone = String(S.state?.settings?.notification_phone || "").replace(/\D/g, "");
  if (phone.length === 10 && phone.startsWith("0")) phone = "254" + phone.slice(1);
  else if (phone.length === 9) phone = "254" + phone;
  if (phone.length < 8 || phone.length > 15) {
    toast("Set a valid WhatsApp number in Setup → Settings first.", true);
    return;
  }
  const link = document.createElement("a");
  link.href = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  document.body.appendChild(link);
  link.click();
  link.remove();
  toast("WhatsApp draft opened. Review it and press Send.");
}

function modal(html, cls = "") {
  closeModal();
  const bg = document.createElement("div");
  bg.className = "modal-bg";
  bg.id = "modal";
  bg.innerHTML = `<div class="modal ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  bg.addEventListener("click", (e) => { if (e.target === bg && !bg.dataset.locked) closeModal(); });
  document.body.appendChild(bg);
  const f = bg.querySelector("[autofocus]");
  if (f) setTimeout(() => { if (!bg.contains(document.activeElement)) f.focus(); }, 30);  // never steal focus from a field already in use
  return bg;
}
const closeModal = () => document.getElementById("modal")?.remove();

function printHTML(html, receiptMode = false) {
  const area = document.getElementById("print-area");
  area.className = receiptMode ? "receipt-mode" : "";
  area.innerHTML = html;
  window.print();
}

async function download(path, name) {
  try {
    const res = await api(path);
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (e) { fail(e); }
}

// Connectivity indicator (LAN server reachability, not internet).
let offlineShown = false;
async function ping() {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);  // a frozen server must count as "down"
  try { const r = await fetch("/api/health", { cache: "no-store", signal: ctl.signal }); clearTimeout(t); if (!r.ok) throw new Error(); if (offlineShown) { document.getElementById("offline")?.remove(); offlineShown = false; } }
  catch {
    if (!offlineShown) {
      const d = document.createElement("div"); d.id = "offline"; d.className = "offline";
      d.textContent = "No connection to the POS server — sales are paused until it's back. Nothing is lost. " +
        "If the server froze it restarts itself within about 3 minutes; this message disappears when it's back.";
      document.body.appendChild(d); offlineShown = true;
    }
  }
}
setInterval(ping, 15000);
window.addEventListener("online", ping);
window.addEventListener("offline", ping);

// ------------------------------------------------------------------ session
async function boot() {
  S.token = store.get("cfc_token");
  if (!S.token) return renderLogin();
  try { await refreshState(); if (S.staff.must_change_pin) return renderChangePin(true); await loadMenu(); render(); }
  catch { renderLogin(); }
}
async function refreshState() {
  S.state = await api("/api/state");
  S.staff = S.state.staff;
  S.perms = new Set(S.state.permissions);
}
async function loadMenu() { if (can("pos.sell") || can("stock.view")) S.menu = await api("/api/menu"); }
function logout(silent) {
  if (!silent && S.token) api("/api/logout", { method: "POST" }).catch(() => {});
  S.token = null; S.staff = null; S.cart = []; S.discount = null; S.perms = new Set(); S.tab = null; S.tabs = [];
  store.set("cfc_draft", null); S.draftChecked = false;
  store.set("cfc_token", null);
  closeModal();
  renderLogin();
}

function renderLogin() {
  let pin = "";
  $app.innerHTML = `
    <div class="login"><div class="card">
      <img class="logo" src="/static/logo.png" alt="">
      <h1>${esc(S.state?.business_name || "City Food Court")}</h1><div class="muted">Enter your PIN</div>
      <div class="pin-dots" id="dots" aria-live="polite"></div>
      <div class="pinpad">
        ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button data-k="${n}" aria-label="${n}">${n}</button>`).join("")}
        <button data-k="clr" aria-label="Clear">C</button><button data-k="0" aria-label="0">0</button><button data-k="ok" aria-label="OK" class="ok">OK</button>
      </div>
      <div class="err" id="err" role="alert"></div>
    </div></div>`;
  const dots = () => { document.getElementById("dots").innerHTML = Array.from({ length: Math.max(4, pin.length) }, (_, i) => `<span class="${i < pin.length ? "on" : ""}"></span>`).join(""); };
  let busy = false;
  const submit = async () => {
    if (pin.length < 4 || busy) return;
    busy = true;
    try {
      const r = await api("/api/login", { method: "POST", json: { pin } });
      S.token = r.token; store.set("cfc_token", r.token);
      await refreshState();
      if (S.staff.must_change_pin) return renderChangePin(true, pin);
      S.view = can("pos.sell") ? "pos" : "dash";
      await loadMenu(); render();
    } catch (e) { pin = ""; dots(); document.getElementById("err").textContent = e.message; }
    finally { busy = false; }
  };
  const press = (k) => {
    document.getElementById("err").textContent = "";
    if (k === "clr") pin = "";
    else if (k === "ok") return submit();
    else if (pin.length < 6) pin += k;
    dots();
  };
  $app.querySelectorAll(".pinpad button").forEach((b) => b.addEventListener("click", () => press(b.dataset.k)));
  document.onkeydown = (e) => {
    if (S.token) return;
    if (/^\d$/.test(e.key)) press(e.key);
    else if (e.key === "Backspace") { pin = pin.slice(0, -1); dots(); }
    else if (e.key === "Enter") submit();
  };
  dots();
}

function renderChangePin(forced, current = "") {
  const m = modal(`<h2>${forced ? "Choose your own PIN" : "Change PIN"}</h2>
    ${forced ? `<div class="note">For security you must replace this PIN before continuing.</div>` : ""}
    <label>Current PIN</label><input id="cp" type="password" inputmode="numeric" maxlength="6" value="${esc(current)}" ${current ? "" : "autofocus"}>
    <label>New PIN (4–6 digits${isManager() ? ", not repeated or sequential" : ""})</label><input id="np" type="password" inputmode="numeric" maxlength="6" ${current ? "autofocus" : ""}>
    <label>Repeat new PIN</label><input id="np2" type="password" inputmode="numeric" maxlength="6">
    <div class="err" id="perr"></div>
    <div class="actions">${forced ? `<button class="btn" id="lo">Log out</button>` : `<button class="btn" id="x">Cancel</button>`}<button class="btn primary" id="s">Save PIN</button></div>`);
  if (forced) m.dataset.locked = "1";
  m.querySelector("#lo")?.addEventListener("click", () => logout());
  m.querySelector("#x")?.addEventListener("click", closeModal);
  m.querySelector("#s").onclick = async () => {
    const np = m.querySelector("#np").value;
    if (np !== m.querySelector("#np2").value) return (m.querySelector("#perr").textContent = "The new PINs don't match.");
    try {
      await api("/api/me/pin", { method: "POST", json: { current_pin: m.querySelector("#cp").value, new_pin: np } });
      closeModal(); toast("PIN changed");
      await refreshState(); await loadMenu(); S.view = can("pos.sell") ? "pos" : "dash"; render();
    } catch (e) { m.querySelector("#perr").textContent = e.message; }
  };
}

// ------------------------------------------------------------------ shell
const VIEWS = [
  ["dash", "Dashboard", () => can("stock.view")],
  ["pos", "POS", () => can("pos.sell")],
  ["orders", "Orders", () => can("pos.sell")],
  ["stock", "Stock", () => can("stock.view")],
  ["purchasing", "Purchasing", () => can("purchasing")],
  ["day", "Open / Close day", () => can("day.manage")],
  ["reports", "Reports", () => can("reports.view")],
  ["setup", "Setup", () => can("catalog.edit") || can("staff.manage")],
];

function licenceBanner() {
  const l = S.state.licence || {};
  if (!l.enforced) return isManager() ? `<div class="banner dev">Licence: development mode (not enforced)${l.state && l.state !== "unlicensed" ? " · " + esc(l.message || "") : ""}</div>` : "";
  if (["unlicensed", "invalid", "revoked", "expired", "wrong_server"].includes(l.state)) return `<div class="banner bad">${esc(l.message)} New sales are paused; records and reports remain available.</div>`;
  if (l.state === "grace" || (l.days_left != null && l.days_left <= 14)) return `<div class="banner warn">Licence: ${esc(l.message)}</div>`;
  return "";
}

function render() {
  const day = S.state.day;
  document.title = `${S.state.business_name || "City Food Court"} · ${S.state.modules?.pos === false ? "Inventory" : "POS"}`;
  if (!VIEWS.find((v) => v[0] === S.view && v[2]())) S.view = (VIEWS.find((v) => v[2]()) || ["dash"])[0];
  const sh = S.state.shift;
  $app.innerHTML = `
    <header class="top">
      <div class="brand"><img src="/static/logo.png" alt="">${esc(S.state.business_name)}</div>
      <nav aria-label="Main">${VIEWS.filter((v) => v[2]()).map(([k, l]) => `<button data-v="${k}" class="${S.view === k ? "active" : ""}">${l}</button>`).join("")}</nav>
      <div class="who">
        ${can("shift.own") && day ? `<button id="shiftbtn" title="Cash shift">${sh ? "Shift open" : "Open shift"}</button>` : ""}
        <span>${esc(S.staff.name)} · ${esc(S.staff.role.replace("_", " "))}</span>
        <button id="pinbtn" title="Change PIN">PIN</button><button id="logout">Log out</button></div>
    </header>
    ${licenceBanner()}
    <div class="daybar ${day ? "open" : "closed"}">
      ${day ? `<b>Day open:</b> ${esc(day.business_date)} <span class="muted small">since ${esc(day.opened_at?.slice(11, 16) || "")}</span>`
            : S.state.settings?.auto_open_day === "1" && !S.state.first_day
              ? `<b>No day open.</b> Today opens automatically with the first stock entry, using last night's closing count.`
              : `<b>No day open.</b> ${S.state.modules?.pos === false ? "Stock entries are" : "Sales and stock entries are"} locked until a manager opens the day.
               ${can("day.manage") ? `<button class="btn" id="goopen">Open day</button>` : ""}`}
    </div>
    <main id="view"></main>`;
  $app.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => { S.view = b.dataset.v; S.reportDay = null; render(); }));
  document.getElementById("logout").onclick = () => logout();
  document.getElementById("pinbtn").onclick = () => renderChangePin(false);
  document.getElementById("shiftbtn")?.addEventListener("click", shiftModal);
  document.getElementById("goopen")?.addEventListener("click", () => { S.view = "day"; render(); });
  document.onkeydown = globalKeys;
  const v = document.getElementById("view");
  ({ dash: viewDashboard, pos: viewPOS, orders: viewOrders, stock: viewStock, purchasing: viewPurchasing,
     day: viewDay, reports: viewReports, setup: viewSetup }[S.view] || viewDashboard)(v);
}

// Windows keyboard workflow: F2 search/scan, F4 cash, F7 M-Pesa, F8 card, Esc close dialog.
function globalKeys(e) {
  if (!S.token) return;
  if (e.key === "Escape" && document.getElementById("modal") && !document.getElementById("modal").dataset.locked) { closeModal(); return; }
  if (S.view !== "pos" || document.getElementById("modal")) return;
  const map = { F4: "cash", F7: "mpesa", F8: "card" };
  if (e.key === "F2") { e.preventDefault(); document.getElementById("scan")?.focus(); }
  else if (map[e.key] && S.state.day && (S.cart.length || (S.tab && S.tab.lines.some((l) => !l.removed_at)))) { e.preventDefault(); payModal(map[e.key]); }
}

// ------------------------------------------------------------------ dashboard
// Everything here is derived from records already in the system (/api/analytics); nothing is typed in.
const kmoney = (n) => {
  const v = Number(n || 0), a = Math.abs(v);
  return cur() + " " + (a >= 1e6 ? (v / 1e6).toFixed(1) + "M" : a >= 1e4 ? Math.round(v / 1e3) + "k" : a >= 1e3 ? (v / 1e3).toFixed(1) + "k" : Math.round(v).toLocaleString("en-KE"));
};
const niceMax = (v) => { if (v <= 0) return 1; const p = 10 ** Math.floor(Math.log10(v)); return Math.ceil(v / p / (v / p > 5 ? 2 : 1)) * p * (v / p > 5 ? 2 : 1); };

/** Columns (received) with a line and soft area (used) and a dashed line (shortages), one point per day. */
function dailyChart(daily, withMoney) {
  if (!daily.length) return `<div class="empty">No days recorded in this period yet.</div>`;
  const W = 680, H = 230, L = 52, R = 8, T = 10, B = 26, n = daily.length;
  const val = (d, k) => (withMoney ? d[k] || 0 : 0);
  const a = withMoney ? daily.map((d) => val(d, "usage_value")) : daily.map((d) => d.items_short);
  const b = withMoney ? daily.map((d) => val(d, "delivered_value")) : [];
  const c = withMoney ? daily.map((d) => val(d, "shortage_value")) : [];
  const max = niceMax(Math.max(1, ...a, ...b, ...c));
  const x = (i) => L + (n === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (n - 1));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const bw = Math.max(2, Math.min(22, ((W - L - R) / n) * 0.55));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => max * f);
  const every = Math.ceil(n / 10);
  const path = (arr) => arr.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const imported = daily.map((d, i) => (d.source === "workbook" ? `<rect class="imp" x="${(x(i) - bw).toFixed(1)}" y="${T}" width="${(bw * 2).toFixed(1)}" height="${H - T - B}"/>` : "")).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${withMoney ? "Stock used and received per day" : "Items short per day"}">
    ${ticks.map((t) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${withMoney ? kmoney(t).replace(cur() + " ", "") : Math.round(t)}</text>`).join("")}
    ${imported}
    ${b.map((v, i) => `<rect class="s2" x="${(x(i) - bw / 2).toFixed(1)}" y="${y(v).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, H - B - y(v)).toFixed(1)}" rx="2"><title>${esc(daily[i].date)} received ${money(v)}</title></rect>`).join("")}
    ${withMoney ? `<path class="s1a" d="${path(a)}L${x(n - 1)},${H - B}L${x(0)},${H - B}Z"/><path class="s1l" d="${path(a)}"/><path class="s3l" d="${path(c)}"/>`
                : a.map((v, i) => `<rect class="s1" x="${(x(i) - bw / 2).toFixed(1)}" y="${y(v).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, H - B - y(v)).toFixed(1)}" rx="2"><title>${esc(daily[i].date)}: ${v} items short</title></rect>`).join("")}
    ${withMoney ? a.map((v, i) => `<circle class="s1" cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="${n > 40 ? 0 : 2.5}"><title>${esc(daily[i].date)} used ${money(v)}${c[i] ? ", short " + money(c[i]) : ""}</title></circle>`).join("") : ""}
    <line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>
    ${daily.map((d, i) => (i % every === 0 || i === n - 1 ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${esc(d.date.slice(8))}</text>` : "")).join("")}
  </svg>
  <div class="legend">${withMoney ? `<span class="k"><i style="background:var(--brand)"></i>Used</span><span class="k"><i style="background:#7d7564"></i>Received</span>
    <span class="k"><i style="background:var(--red)"></i>Shortages</span>` : `<span class="k"><i style="background:var(--brand)"></i>Items short</span>`}
    ${daily.some((d) => d.source === "workbook") ? `<span class="k"><i style="background:rgba(255,255,255,.12)"></i>Imported records</span>` : ""}</div>`;
}

function hbars(rows, label, value, cls = "") {
  if (!rows.length) return `<div class="muted small">Nothing recorded in this period.</div>`;
  const max = Math.max(...rows.map(value), 1e-9);
  return `<div class="hbars">${rows.map((r) => `<div class="hbar ${cls}"><span class="n" title="${esc(label(r))}">${esc(label(r))}</span>
    <span class="t"><span style="width:${Math.max(2, (value(r) / max) * 100).toFixed(1)}%"></span></span><span class="v">${r._v}</span></div>`).join("")}</div>`;
}

async function viewDashboard(el) {
  S.dashDays = S.dashDays || 30;
  const closedOnly = (rows) => rows.filter((x) => x.status === "closed");
  el.innerHTML = `<div class="empty">Loading…</div>`;
  let d, a;
  try { [d, a] = await Promise.all([api("/api/dashboard"), api(`/api/analytics?days=${S.dashDays}`)]); } catch (e) { el.innerHTML = ""; return fail(e); }
  const c = d.stock_counts, m = a.money, t = a.totals, posOn = S.state.modules?.pos !== false;
  const card = (cls, v, l, f) => `<button class="statcard ${cls}" data-f="${f}"><div class="v">${v}</div><div class="small">${l}</div></button>`;
  const kpi = (l, v, sub = "") => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div>${sub ? `<div class="d">${sub}</div>` : ""}</div>`;
  const qty = (r) => fmtQty(r.qty, r.unit);
  const total = Object.values(a.status_counts).reduce((x, y) => x + y, 0) || 1;
  const seg = [["red", c.out + c.critical], ["amber", c.low], ["green", c.healthy], ["grey", c.inactive]];
  const coverBar = (x) => { const p = Math.min(100, (x.days_left / 14) * 100); const col = x.days_left <= 2 ? "var(--red)" : x.days_left <= 5 ? "var(--amber)" : "var(--green)"; return `<div class="t"><span style="width:${Math.max(3, p)}%;background:${col}"></span></div>`; };
  const td = d.today;
  el.innerHTML = `
    <div class="dash-head"><h2>Overview</h2>
      <div class="seg" role="group" aria-label="Period">${[7, 30, 90].map((n) => `<button data-days="${n}" class="${S.dashDays === n ? "active" : ""}">${n} days</button>`).join("")}</div></div>
    <div id="setupck"></div>
    ${posOn && td ? `<div class="kpis">${kpi("Sales today (collected)", money(td.collected - td.refunds))}${kpi("Orders today", td.orders)}${kpi("Gross profit today (est.)", money(td.gross_profit))}</div>` : ""}
    <div class="kpis">
      ${m ? kpi("Stock value now", money(t.stock_value), `${a.coverage.costed} of ${a.coverage.items} items costed`) : kpi("Active items", a.coverage.items)}
      ${m ? kpi(`Used, last ${S.dashDays} days`, kmoney(t.usage_value), `${t.days_recorded} days recorded`) : kpi("Days recorded", t.days_recorded)}
      ${m ? kpi("Received", kmoney(t.delivered_value)) : ""}
      ${m ? kpi("Waste", kmoney(t.waste_value), t.waste_pct_of_usage != null ? `${t.waste_pct_of_usage}% of stock used` : "") : ""}
      ${m ? kpi("Shortages", kmoney(t.shortage_value), t.shortage_pct_of_usage != null ? `${t.shortage_pct_of_usage}% of stock used` : "") : ""}
    </div>
    <div class="grid3">
      <div class="panel"><h3>${m ? "Stock used and received per day" : "Items short per day"}</h3>${dailyChart(closedOnly(a.daily), m)}</div>
      <div class="panel"><h3>Findings</h3>${a.insights.length ? `<ul class="insights">${a.insights.map((i) => `<li class="${i.level}">${esc(i.text)}</li>`).join("")}</ul>` : `<div class="muted small">Nothing needs attention.</div>`}</div>
    </div>
    <div class="grid2 dashgrid" style="margin-top:14px">
      <div class="panel"><h3>Stock health</h3>
        <div class="stack" aria-hidden="true">${seg.map(([k, v]) => (v ? `<span style="width:${(v / total) * 100}%;background:var(--${k})"></span>` : "")).join("")}</div>
        <div class="statcards" style="margin-bottom:0">
          ${card("red", c.out + c.critical, "Critical / out", "red")}${card("amber", c.low, "Low", "amber")}
          ${card("green", c.healthy, "Healthy", "green")}${card("blue", d.incoming_items, "On order", "blue")}</div></div>
      <div class="panel"><h3>Runs out soonest</h3>
        ${a.cover.length ? `<div class="tablewrap"><table class="cover"><thead><tr><th>Item</th><th class="num">On hand</th><th class="num">Daily use</th><th class="num">Days left</th><th></th></tr></thead><tbody>
          ${a.cover.slice(0, 8).map((x) => `<tr><td>${esc(x.name)}${x.incoming ? ` <span class="st blue">on order</span>` : ""}</td><td class="num">${fmtQty(x.on_hand, x.unit)}</td>
            <td class="num">${fmtQty(x.avg_daily_usage, x.unit)}</td><td class="num">${x.days_left}</td><td>${coverBar(x)}</td></tr>`).join("")}</tbody></table></div>`
          : `<div class="muted small">Shows once items have three or more closed days of counts.</div>`}</div>
    </div>
    <div class="grid2 dashgrid" style="margin-top:14px">
      <div class="panel"><h3>Biggest shortages</h3>${hbars(a.shortages.slice(0, 8).map((r) => ({ ...r, _v: m && r.value ? kmoney(r.value) : qty(r) })), (r) => r.name, (r) => (m && r.value ? r.value : r.qty), "bad")}</div>
      <div class="panel"><h3>Waste by reason</h3>${hbars(a.waste_by_reason.map((r) => ({ ...r, _v: m && r.value ? kmoney(r.value) : `${r.entries} ${r.entries === 1 ? "entry" : "entries"}` })), (r) => r.reason, (r) => (m && r.value ? r.value : r.entries))}</div>
    </div>
    <div class="grid2 dashgrid" style="margin-top:14px">
      <div class="panel"><h3>Most used</h3>${hbars(a.top_usage.slice(0, 8).map((r) => ({ ...r, _v: m && r.value ? kmoney(r.value) : qty(r) })), (r) => r.name, (r) => (m && r.value ? r.value : r.qty))}</div>
      ${m ? `<div class="panel"><h3>Purchases by supplier</h3>${hbars(a.suppliers.map((r) => ({ ...r, _v: kmoney(r.value) })), (r) => r.name, (r) => r.value)}
        ${a.categories.length > 1 ? `<h3 style="margin-top:16px">Stock value by category</h3>${hbars(a.categories.map((r) => ({ ...r, _v: kmoney(r.value) })), (r) => r.name, (r) => r.value)}` : ""}</div>` : ""}
    </div>
    <div class="panel" style="margin-top:14px"><h3>Needs attention</h3>
      ${d.alerts.length ? `<div class="tablewrap"><table><thead><tr><th>Item</th><th>Status</th><th class="num">On hand</th><th class="num">Reorder at</th><th class="num">Suggested order</th></tr></thead><tbody>
        ${d.alerts.map((x) => `<tr class="st-row-${STATUS_COLOUR[x.status]}"><td>${esc(x.name)}</td><td>${stBadge(x.status)} ${incomingBadge(x.incoming, x.unit)}</td>
          <td class="num">${fmtQty(x.on_hand, x.unit)}</td><td class="num">${fmtQty(x.par_level, x.unit)}</td>
          <td class="num">${x.suggested_order != null ? fmtQty(x.suggested_order, x.unit) : `<span class="muted small">after 3 closed days</span>`}</td></tr>`).join("")}
      </tbody></table></div>` : `<div class="muted">Nothing is low or out of stock.</div>`}
      ${d.open_pos ? `<div class="small muted" style="margin-top:10px">${d.open_pos} purchase order(s) waiting for delivery.</div>` : ""}
      ${posOn && d.open_shifts?.length ? `<h3 style="margin-top:14px">Open cash shifts</h3><table><tbody>${d.open_shifts.map((x) =>
        `<tr><td>${esc(x.staff_name)}</td><td class="small muted">since ${esc(x.opened_at.slice(11, 16))}</td><td class="num">${money(x.expected_cash_now)} expected in drawer</td></tr>`).join("")}</tbody></table>` : ""}
    </div>`;
  el.querySelectorAll("[data-f]").forEach((b) => b.addEventListener("click", () => { S.stockFilter = b.dataset.f; S.view = "stock"; render(); }));
  el.querySelectorAll("[data-days]").forEach((b) => b.addEventListener("click", () => { S.dashDays = Number(b.dataset.days); viewDashboard(el); }));
  if (isManager()) setupChecklist(document.getElementById("setupck"));
}

async function setupChecklist(box) {
  let st;
  try { st = await api("/api/setup/status"); } catch { return; }
  const todo = st.items.filter((i) => !i.done);
  if (!todo.length || !box) return;
  box.innerHTML = `<div class="panel" style="margin-bottom:14px"><h3>Setup · ${st.items.length - todo.length} of ${st.items.length} done</h3>
    <ul class="checklist">${todo.map((i) => `<li><span class="ck"></span>${esc(i.label)}</li>`).join("")}</ul>
    ${st.flagged_items.length ? `<div class="small">Menu items to review: ${st.flagged_items.map((f) => esc(f.name)).join(", ")}.
      ${can("catalog.edit") ? `<button class="btn" id="gorev">Review now</button>` : ""}</div>` : ""}</div>`;
  box.querySelector("#gorev")?.addEventListener("click", () => { S.view = "setup"; S.setupTab = "menu"; S.menuFlag = true; render(); });
}

// ------------------------------------------------------------------ POS
// Two ways to sell:
//  * Counter sale: tap items, take payment straight away (takeaway, quick service).
//  * Open check (MICROS "guest check"): open a check for a table/name, send items to the kitchen
//    in rounds, take payment later. Nothing is sold and no stock moves until the check is paid.
const WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const todayWD = () => { const d = S.state.day?.business_date; return d ? WD[(new Date(d + "T12:00:00").getDay() + 6) % 7] : null; };
const daysOf = (i) => (i.available_days || "").split(",").map((x) => x.trim()).filter(Boolean);
const sellableToday = (i) => { const d = daysOf(i); return !d.length || !todayWD() || d.includes(todayWD()); };
const groupName = (i) => i.variant_group || i.name;
const variantName = (i) => i.variant || i.name;
const printTickets = () => store.get("cfc_print_ticket") !== "0";

async function loadTabs() { try { S.tabs = await api("/api/tabs"); } catch { S.tabs = S.tabs || []; } }

async function viewPOS(el) {
  await loadTabs();
  if (S.tab) S.tab = S.tabs.find((t) => t.id === S.tab.id) || null;
  restoreDraft();
  const cats = S.menu.categories.filter((c) => S.menu.items.some((i) => i.category_id === c.id));
  const needShift = S.state.settings.require_shift === "1" && !S.state.shift && S.state.day;
  el.innerHTML = `
    ${needShift ? `<div class="note"><b>Open your cash shift before taking payment.</b> Servers can still open checks and send orders.
      <button class="btn primary" id="os">Open shift</button></div>` : ""}
    <div class="tabsbar" aria-label="Open checks">
      <button class="${S.tab ? "" : "active"}" id="counter">Counter sale</button>
      ${S.tabs.map((t) => `<button data-tab="${t.id}" class="${S.tab?.id === t.id ? "active" : ""}" title="${esc(t.server)} · ${esc(t.order_type)}">
        <b>${esc(t.label)}</b> <span class="small">${money(t.total)}</span>${t.unsent ? ` <span class="dot" title="items not sent"></span>` : ""}</button>`).join("")}
      ${S.state.day ? `<button class="new" id="newtab">+ New check</button>` : ""}
    </div>
    <div class="pos">
      <div>
        <div class="scan"><input id="scan" placeholder="Scan barcode or type item name / SKU, then Enter  (F2)" autocomplete="off" aria-label="Scan or search"></div>
        <div class="cats">
          <button data-c="all" class="${S.cat === "all" ? "active" : ""}">All</button>
          ${cats.map((c) => `<button data-c="${c.id}" class="${S.cat === c.id ? "active" : ""}">${esc(c.name)}</button>`).join("")}
        </div>
        <div class="items" id="items"></div>
        <div class="small muted keys-hint" style="margin-top:8px">Keys: <span class="kbd">F2</span> scan/search · <span class="kbd">F4</span> cash · <span class="kbd">F7</span> M-Pesa · <span class="kbd">F8</span> card · <span class="kbd">Esc</span> close</div>
      </div>
      <div class="panel cart" id="cart"></div>
    </div>`;
  const inCat = S.menu.items.filter((i) => S.cat === "all" || i.category_id === S.cat);
  const drawTiles = (list, grouped) => {
    const groups = [];
    const byKey = {};
    list.forEach((i) => {
      const k = grouped && i.variant_group ? `${i.category_id}|${i.variant_group}` : `#${i.id}`;
      if (!byKey[k]) { byKey[k] = []; groups.push(byKey[k]); }
      byKey[k].push(i);
    });
    document.getElementById("items").innerHTML = groups.map((g, gi) => {
      const first = g[0];
      const prices = g.map((x) => x.price);
      const lo = Math.min(...prices), hi = Math.max(...prices);
      const ok = g.some(sellableToday);
      const days = daysOf(first);
      const worst = g.map((x) => x.stock_status).find((s) => s === "out") || g.map((x) => x.stock_status).find(Boolean);
      return `<button class="item ${ok ? "" : "off"} ${worst === "out" ? "out" : ""}" data-g="${gi}" ${ok ? "" : `title="Only sold on ${esc(days.join(", "))}"`}>
        <span class="n">${esc(g.length > 1 ? groupName(first) : (grouped ? first.name : first.name))}</span>
        <span><span class="p">${g.length > 1 && lo !== hi ? "from " : ""}${money(lo)}</span>
          ${g.length > 1 ? `<div class="small muted">${g.length} options</div>` : ""}
          ${days.length ? `<div class="small"><span class="tag ${ok ? "ok" : "grey"}">${esc(days.join(", "))} only</span></div>` : ""}
          ${worst ? `<div class="stk">${stBadge(worst)}</div>` : ""}</span>
      </button>`;
    }).join("") || `<div class="empty">No menu items. ${can("catalog.edit") ? "Load the menu in Setup → Import / export." : ""}</div>`;
    el.querySelectorAll(".item").forEach((b) => b.addEventListener("click", () => {
      const g = groups[Number(b.dataset.g)];
      if (g.length === 1) return tryAdd(g[0]);
      variantModal(g);
    }));
  };
  drawTiles(inCat, true);
  document.getElementById("os")?.addEventListener("click", shiftModal);
  document.getElementById("counter").onclick = () => { if (S.tab && S.cart.length && !confirm("Items not sent to the kitchen will be cleared. Continue?")) return; S.tab = null; S.cart = []; S.discount = null; viewPOS(el); };
  document.getElementById("newtab")?.addEventListener("click", () => newTabModal(el));
  el.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => {
    if (S.cart.length && !confirm("Items not sent yet will be cleared. Switch check?")) return;
    S.tab = S.tabs.find((t) => t.id === Number(b.dataset.tab)); S.cart = []; S.discount = null; viewPOS(el);
  }));
  el.querySelectorAll(".cats button").forEach((b) => b.addEventListener("click", () => { S.cat = b.dataset.c === "all" ? "all" : Number(b.dataset.c); viewPOS(el); }));
  const scan = document.getElementById("scan");
  scan.addEventListener("input", () => {
    const q = scan.value.trim().toLowerCase();
    if (!q) return drawTiles(inCat, true);
    drawTiles(S.menu.items.filter((i) => i.name.toLowerCase().includes(q) || (i.sku || "").toLowerCase() === q || i.barcode === q), false);
  });
  scan.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const q = scan.value.trim();
    if (!q) return;
    const lq = q.toLowerCase();
    const hit = S.menu.items.find((i) => i.barcode === q) || S.menu.items.find((i) => (i.sku || "").toLowerCase() === lq)
      || S.menu.items.find((i) => i.name.toLowerCase() === lq)
      || (() => { const m = S.menu.items.filter((i) => i.name.toLowerCase().includes(lq)); return m.length === 1 ? m[0] : null; })();
    if (hit) { tryAdd(hit); scan.value = ""; drawTiles(inCat, true); }
    else toast(`No single item matches "${q}" – tap it in the list`, true);
  });
  if (matchMedia("(pointer: fine)").matches) scan.focus();  // keyboard/scanner tills; don't pop the keyboard on tablets
  renderCart();
}

function variantModal(g) {
  const first = g[0];
  const m = modal(`<h2>${esc(groupName(first))}</h2>
    ${first.description ? `<div class="small muted" style="margin-bottom:10px">${esc(first.description)}</div>` : ""}
    <div class="vgrid">${g.map((i, k) => `<button class="btn big ${sellableToday(i) ? "" : "off"}" data-v="${k}" ${sellableToday(i) ? "" : "disabled"}>
      ${esc(variantName(i))}<br><span class="p">${money(i.price)}</span></button>`).join("")}</div>
    <div class="actions"><button class="btn" id="x">Close</button></div>`);
  m.querySelector("#x").onclick = closeModal;
  m.querySelectorAll("[data-v]").forEach((b) => b.addEventListener("click", () => { closeModal(); tryAdd(g[Number(b.dataset.v)]); }));
}

function tryAdd(item) {
  if (!sellableToday(item)) return toast(`${item.name} is only sold on ${daysOf(item).join(", ")}.`, true);
  addToCart(item.id);
}

const orderTypes = () => (S.state.settings.order_types || "Dine in").split(",").map((x) => x.trim()).filter(Boolean);
const curOrderType = () => (orderTypes().includes(S.orderType) ? S.orderType : orderTypes()[0]);
function cartChanged() { S.pending = null; renderCart(); }
function addToCart(id, note = null) {
  const line = S.cart.find((l) => l.id === id && (l.note || null) === note);
  if (line) line.qty++;
  else { const it = S.menu.items.find((i) => i.id === id); S.cart.push({ id, name: it.name, price: it.price, qty: 1, note }); }
  cartChanged();
}

// Display-only estimate; the server recalculates everything from its own prices.
function cartTotals() {
  const sub = S.cart.reduce((s, l) => s + l.price * l.qty, 0) + (S.tab ? S.tab.total : 0);
  let disc = 0;
  if (S.discount) disc = S.discount.type === "pct" ? Math.round(sub * S.discount.value) / 100 : Math.min(S.discount.value, sub);
  const net = sub - disc;
  const rate = Number(S.state.settings.tax_rate_pct || 0);
  const incl = S.state.settings.tax_inclusive === "1";
  const tax = rate > 0 ? (incl ? net * rate / (100 + rate) : net * rate / 100) : 0;
  return { sub, disc, tax: Math.round(tax * 100) / 100, total: Math.round((incl || !rate ? net : net + tax) * 100) / 100, rate, incl };
}

// Unsent cart lines survive a page reload (e.g. after a frozen till is refreshed). Per till, per staff member, 12 h max.
function saveDraft() {
  if (!S.staff) return;
  store.set("cfc_draft", S.cart.length ? JSON.stringify({ staff: S.staff.id, tab: S.tab?.id || null, at: Date.now(),
    cart: S.cart.map((l) => ({ id: l.id, qty: l.qty, note: l.note || null })) }) : null);
}
function restoreDraft() {
  if (S.draftChecked || !S.staff) return;
  S.draftChecked = true;
  let d; try { d = JSON.parse(store.get("cfc_draft") || "null"); } catch { d = null; }
  if (!d || d.staff !== S.staff.id || Date.now() - d.at > 12 * 3600 * 1000 || S.cart.length) return;
  if (d.tab) { const t = S.tabs.find((x) => x.id === d.tab); if (!t) return; S.tab = t; }
  S.cart = d.cart.map((l) => { const it = S.menu.items.find((i) => i.id === l.id); return it ? { id: l.id, name: it.name, price: it.price, qty: l.qty, note: l.note } : null; }).filter(Boolean);
  if (S.cart.length) toast("Unsent items from before the reload are back in the cart.");
}

function renderCart() {
  saveDraft();
  const el = document.getElementById("cart");
  if (!el) return;
  const t = cartTotals();
  const tab = S.tab;
  const live = tab ? tab.lines.filter((l) => !l.removed_at) : [];
  const count = S.cart.reduce((n, l) => n + l.qty, 0) + live.reduce((n, l) => n + l.qty, 0);
  let bar = document.getElementById("cartbar");
  if (!bar) { bar = document.createElement("button"); bar.id = "cartbar"; bar.className = "cartbar"; document.getElementById("view").appendChild(bar);
    bar.addEventListener("click", () => document.getElementById("cart")?.scrollIntoView({ behavior: "smooth" })); }
  bar.textContent = count ? `${tab ? tab.label + " · " : ""}View order · ${count} item${count === 1 ? "" : "s"} · ${money(t.total)}` : "";
  bar.hidden = !count;
  const label = S.state.settings.tax_label || "VAT";
  const canPay = (S.cart.length || live.length) && S.state.day;
  el.innerHTML = `
    ${tab ? `<div class="tabhead"><div><h3 style="margin:0">Check: ${esc(tab.label)}</h3>
        <div class="small muted">${esc(tab.order_type)}${tab.guests ? ` · ${Number(tab.guests)} guests` : ""} · server ${esc(tab.server)} · opened ${esc(tab.opened_at.slice(11, 16))}</div></div>
        <button class="btn" id="tabmenu">⋯</button></div>`
      : `<h3>Counter sale</h3>
         <div class="otypes" role="group" aria-label="Order type">${orderTypes().map((o) => `<button data-ot="${esc(o)}" class="${o === curOrderType() ? "active" : ""}">${esc(o)}</button>`).join("")}</div>`}
    <div class="lines">
      ${live.map((l) => `<div class="line sent">
          <div><div><b>${esc(l.name)}</b> ${l.sent_at ? `<span class="tag grey" title="Sent ${esc((l.sent_at || "").slice(11, 16))}">sent</span>` : `<span class="tag warn">not sent</span>`}</div>
            ${l.note ? `<div class="small">↳ ${esc(l.note)}</div>` : ""}<div class="muted small">${money(l.price)} each</div></div>
          <div class="qty"><b>${l.qty}</b><button data-rm="${l.id}" aria-label="Remove ${esc(l.name)}" title="Remove">✕</button></div>
          <div class="num"><b>${money(l.price * l.qty)}</b></div></div>`).join("")}
      ${S.cart.map((l, i) => `
        <div class="line">
          <div><div><b class="noteable" data-note="${i}" title="Add a note">${esc(l.name)}</b>${tab ? ` <span class="tag ok">new</span>` : ""}</div>
            <div class="small">${l.note ? `↳ ${esc(l.note)}` : `<a href="#" data-note="${i}" class="muted">+ note</a>`}</div>
            <div class="muted small">${money(l.price)} each</div></div>
          <div class="qty"><button data-m="${i}" aria-label="One less">−</button><b>${l.qty}</b><button data-p="${i}" aria-label="One more">+</button></div>
          <div class="num"><b>${money(l.price * l.qty)}</b></div>
        </div>`).join("")}
      ${!live.length && !S.cart.length ? `<div class="empty">Tap or scan items to add them</div>` : ""}
    </div>
    ${t.disc ? `<div class="row small" style="justify-content:space-between;display:flex"><span>Discount (${esc(S.discount.reason || "")})</span><span class="num">−${money(t.disc)}</span></div>` : ""}
    ${t.rate ? `<div class="row small muted" style="justify-content:space-between;display:flex"><span>${esc(label)} ${t.rate}% ${t.incl ? "(included in prices)" : ""}</span><span class="num">${money(t.tax)}</span></div>` : ""}
    <div class="total"><span>Total</span><span class="num">${money(t.total)}</span></div>
    ${S.pending ? `<div class="note"><b>Last payment didn't get a reply.</b> Retrying is safe — it can't charge twice.
        <button class="btn primary" id="retry">Retry payment</button></div>` : ""}
    ${tab && S.state.day ? `<div class="row" style="margin-bottom:8px"><button class="btn big primary" id="send" ${S.cart.length || tab.unsent ? "" : "disabled"}>Send to kitchen</button>
        <label class="shrink small" style="margin:0"><input type="checkbox" id="pt" style="width:auto;min-height:0" ${printTickets() ? "checked" : ""}> print ticket</label></div>` : ""}
    ${S.state.day ? `
      <div class="paybtns">
        <button class="btn big ok" data-pay="cash" ${canPay ? "" : "disabled"}>Cash</button>
        <button class="btn big ok" data-pay="mpesa" ${canPay ? "" : "disabled"}>M-Pesa</button>
        <button class="btn big ok" data-pay="card" ${canPay ? "" : "disabled"}>Card</button>
      </div>` : `<div class="note">Open the day to start selling.</div>`}
    ${S.cart.length || live.length ? `<div class="row" style="margin-top:8px"><button class="btn" id="disc">${S.discount ? "Change discount" : "Discount"}</button>
       ${S.cart.length ? `<button class="btn danger" id="clear">${tab ? "Clear new items" : "Clear order"}</button>` : ""}
       ${!tab && S.cart.length && S.state.day ? `<button class="btn" id="hold" title="Keep this order open and pay later">Hold as check</button>` : ""}</div>` : ""}`;
  el.querySelectorAll("[data-p]").forEach((b) => b.addEventListener("click", () => { S.cart[b.dataset.p].qty++; cartChanged(); }));
  el.querySelectorAll("[data-m]").forEach((b) => b.addEventListener("click", () => {
    const l = S.cart[b.dataset.m]; l.qty--; if (l.qty <= 0) S.cart.splice(b.dataset.m, 1); cartChanged();
  }));
  el.querySelectorAll("[data-note]").forEach((b) => b.addEventListener("click", (e) => { e.preventDefault(); noteModal(Number(b.dataset.note)); }));
  el.querySelectorAll("[data-rm]").forEach((b) => b.addEventListener("click", () => removeLineModal(tab.lines.find((l) => l.id === Number(b.dataset.rm)))));
  el.querySelectorAll("[data-pay]").forEach((b) => b.addEventListener("click", () => payModal(b.dataset.pay)));
  el.querySelectorAll("[data-ot]").forEach((b) => b.addEventListener("click", () => { S.orderType = b.dataset.ot; cartChanged(); }));
  document.getElementById("clear")?.addEventListener("click", () => { S.cart = []; S.discount = null; if (!tab) S.orderType = null; cartChanged(); });
  document.getElementById("disc")?.addEventListener("click", discountModal);
  document.getElementById("retry")?.addEventListener("click", () => submitOrder(S.pending.body, null, S.pending.path));
  document.getElementById("send")?.addEventListener("click", (e) => sendToKitchen(e.target));
  document.getElementById("pt")?.addEventListener("change", (e) => store.set("cfc_print_ticket", e.target.checked ? "1" : "0"));
  document.getElementById("tabmenu")?.addEventListener("click", tabMenu);
  document.getElementById("hold")?.addEventListener("click", () => newTabModal(document.getElementById("view"), true));
}

function noteModal(i) {
  const l = S.cart[i];
  const quick = ["No onions", "Extra spicy", "Not spicy", "Well done", "Pack to go", "Fries", "Pilau rice", "White rice", "Chapati", "Ugali"];
  const m = modal(`<h2>Note for ${esc(l.name)}</h2>
    <div class="quick">${quick.map((q) => `<button class="btn" data-q="${esc(q)}">${esc(q)}</button>`).join("")}</div>
    <label>Note (printed on the kitchen ticket and receipt)</label><input id="nt" maxlength="120" value="${esc(l.note || "")}" autofocus>
    <div class="actions"><button class="btn" id="x">Cancel</button><button class="btn primary" id="ok">Save note</button></div>`);
  const inp = m.querySelector("#nt");
  m.querySelectorAll("[data-q]").forEach((b) => b.addEventListener("click", () => { inp.value = inp.value ? `${inp.value}, ${b.dataset.q}` : b.dataset.q; }));
  m.querySelector("#x").onclick = closeModal;
  const save = () => {
    const note = inp.value.trim() || null;
    if (l.qty > 1 && note !== (l.note || null)) { l.qty--; S.cart.splice(i + 1, 0, { ...l, qty: 1, note }); }  // note applies to one plate
    else l.note = note;
    closeModal(); cartChanged();
  };
  m.querySelector("#ok").onclick = save;
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
}

function newTabModal(el, holdCurrent = false) {
  const m = modal(`<h2>${holdCurrent ? "Hold order as a check" : "New check"}</h2>
    <label>Table number or name</label><input id="tl" maxlength="30" autofocus placeholder="e.g. T5, Bar 2, Mr Otieno">
    <label>Order type</label><div class="otypes" id="tot">${orderTypes().map((o, k) => `<button data-o="${esc(o)}" class="${(holdCurrent ? o === curOrderType() : k === 0) ? "active" : ""}">${esc(o)}</button>`).join("")}</div>
    <label>Guests (optional)</label><input id="tg" type="number" min="0" max="500" inputmode="numeric" style="max-width:140px">
    <div class="err" id="terr"></div>
    <div class="actions"><button class="btn" id="x">Cancel</button><button class="btn primary" id="ok">${holdCurrent ? "Hold & send to kitchen" : "Open check"}</button></div>`);
  let type = holdCurrent ? curOrderType() : orderTypes()[0];
  m.querySelectorAll("[data-o]").forEach((b) => b.addEventListener("click", () => { type = b.dataset.o; m.querySelectorAll("[data-o]").forEach((x) => x.classList.toggle("active", x === b)); }));
  m.querySelector("#x").onclick = closeModal;
  const key = uuid();
  const go = async () => {
    try {
      const t = await api("/api/tabs", { method: "POST", json: { label: m.querySelector("#tl").value, order_type: type,
        guests: m.querySelector("#tg").value === "" ? null : Number(m.querySelector("#tg").value), client_ref: key } });
      closeModal(); S.tab = t;
      if (holdCurrent && S.cart.length) { await sendToKitchen(null); return; }
      S.cart = []; viewPOS(el);
    } catch (e) { m.querySelector("#terr").textContent = e.message; }
  };
  m.querySelector("#ok").onclick = go;
  m.querySelector("#tl").addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
}

let sending = false;
async function sendToKitchen(btn) {
  if (sending || !S.tab) return;
  sending = true;
  if (btn) btn.disabled = true;
  const batch = S.sendBatch || (S.sendBatch = uuid());  // retry-safe: same batch never adds items twice
  try {
    let res;
    if (S.cart.length) {
      res = await api(`/api/tabs/${S.tab.id}/items`, { method: "POST", json: { items: S.cart.map((l) => ({ menu_item_id: l.id, qty: l.qty, note: l.note })), send: true, batch_ref: batch } });
    } else {
      res = await api(`/api/tabs/${S.tab.id}/send`, { method: "POST" });
    }
    S.sendBatch = null; S.cart = [];
    const ids = new Set(res.added_line_ids || []);
    S.tab = res;
    if (printTickets() && ids.size) printHTML(ticketHTML(res, res.lines.filter((l) => ids.has(l.id))), true);
    toast(`Sent to kitchen: ${res.label}`);
    viewPOS(document.getElementById("view"));
  } catch (e) {
    fail(e);
    if (!(e instanceof NetError)) S.sendBatch = null;
    if (btn) btn.disabled = false;
  } finally { sending = false; }
}

function ticketHTML(tab, lines) {
  return `<div class="receipt"><div class="c"><b style="font-size:16px">KITCHEN · ${esc(tab.label)}</b><br>${esc(tab.order_type)}${tab.guests ? ` · ${Number(tab.guests)} guests` : ""}</div><hr>
    <div class="r"><span>${esc(new Date().toTimeString().slice(0, 5))}</span><span>Server: ${esc(tab.server)}</span></div><hr>
    ${lines.map((l) => `<div style="font-size:15px"><b>${l.qty} × ${esc(l.name)}</b></div>${l.note ? `<div>&nbsp;&nbsp;↳ ${esc(l.note)}</div>` : ""}`).join("")}
    <hr><div class="c small">${lines.length} line(s)</div></div>`;
}

function tabMenu() {
  const t = S.tab;
  const m = modal(`<h2>Check ${esc(t.label)}</h2>
    <div class="actions" style="justify-content:flex-start">
      <button class="btn" id="rp">Reprint kitchen ticket (all items)</button>
      <button class="btn" id="bill">Print bill (pro-forma)</button>
      <button class="btn danger" id="cx">Cancel check…</button>
      <button class="btn" id="x">Close</button></div>`);
  const live = t.lines.filter((l) => !l.removed_at);
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#rp").onclick = () => { closeModal(); printHTML(ticketHTML(t, live), true); };
  m.querySelector("#bill").onclick = () => { closeModal(); printHTML(billHTML(t, live), true); };
  m.querySelector("#cx").onclick = () => {
    const sent = live.some((l) => l.sent_at);
    const m2 = modal(`<h2>Cancel check ${esc(t.label)}</h2>
      ${sent ? `<div class="note">Items were already sent to the kitchen. A reason is required${isManager() ? "" : " and a manager must approve"}. It will show in the Voids report.</div>` : ""}
      <label>Reason</label><input id="cr" maxlength="200" autofocus>
      ${sent && !isManager() ? `<label>Manager PIN</label><input id="cp" type="password" inputmode="numeric" maxlength="6">` : ""}
      <div class="err" id="cerr"></div>
      <div class="actions"><button class="btn" id="x2">Back</button><button class="btn danger" id="ok2">Cancel check</button></div>`);
    m2.querySelector("#x2").onclick = closeModal;
    m2.querySelector("#ok2").onclick = async () => {
      try {
        await api(`/api/tabs/${t.id}/cancel`, { method: "POST", json: { reason: m2.querySelector("#cr").value, approver_pin: m2.querySelector("#cp")?.value || null } });
        closeModal(); S.tab = null; S.cart = []; toast("Check cancelled"); viewPOS(document.getElementById("view"));
      } catch (e) { m2.querySelector("#cerr").textContent = e.message; }
    };
  };
}

function billHTML(t, lines) {
  const total = lines.reduce((s, l) => s + l.price * l.qty, 0);
  const L = (a, b) => `<div class="r"><span>${a}</span><span>${b}</span></div>`;
  return `<div class="receipt"><div class="c"><b style="font-size:15px">${esc(S.state.business_name)}</b><br>BILL – NOT A RECEIPT</div><hr>
    ${L("Check " + esc(t.label), esc(t.order_type))}${L(esc(new Date().toTimeString().slice(0, 5)), "Server " + esc(t.server))}<hr>
    ${lines.map((l) => L(`${l.qty} × ${esc(l.name)}`, Number(l.price * l.qty).toLocaleString())).join("")}<hr>
    ${L("<b>TO PAY</b>", "<b>" + money(total) + "</b>")}
    ${Number(S.state.settings.tax_rate_pct) > 0 && S.state.settings.tax_inclusive === "1" ? `<div class="c small">Prices include ${esc(S.state.settings.tax_label)} ${esc(S.state.settings.tax_rate_pct)}%</div>` : ""}
    <hr><div class="c small">Pay by cash, M-Pesa or card</div></div>`;
}

function removeLineModal(l) {
  const sent = !!l.sent_at;
  const m = modal(`<h2>Remove ${l.qty} × ${esc(l.name)}</h2>
    ${sent ? `<div class="note">Already sent to the kitchen: a reason is required${isManager() ? "" : " and a manager must approve"}. This shows in the Voids report.</div>` : ""}
    <label>Reason ${sent ? "" : "(optional)"}</label><input id="rr" maxlength="200" autofocus placeholder="e.g. customer changed mind, wrong item">
    ${sent && !isManager() ? `<label>Manager PIN</label><input id="rp" type="password" inputmode="numeric" maxlength="6">` : ""}
    <div class="err" id="rerr"></div>
    <div class="actions"><button class="btn" id="x">Back</button><button class="btn danger" id="ok">Remove item</button></div>`);
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#ok").onclick = async () => {
    try {
      S.tab = await api(`/api/tab-lines/${l.id}/remove`, { method: "POST", json: { reason: m.querySelector("#rr").value || null, approver_pin: m.querySelector("#rp")?.value || null } });
      closeModal(); toast("Item removed"); viewPOS(document.getElementById("view"));
    } catch (e) { m.querySelector("#rerr").textContent = e.message; }
  };
}

function discountModal() {
  const d = S.discount || { type: "pct", value: "", reason: "" };
  const lim = Number(S.state.settings.cashier_max_discount_pct || 0);
  const m = modal(`<h2>Discount</h2>
    <div class="row"><div><label>Type</label><select id="dt"><option value="pct" ${d.type === "pct" ? "selected" : ""}>Percent %</option><option value="amount" ${d.type === "amount" ? "selected" : ""}>Amount (${esc(cur())})</option></select></div>
      <div><label>Value</label><input id="dv" type="number" min="0" step="any" inputmode="decimal" value="${esc(d.value)}" autofocus></div></div>
    <label>Reason (required)</label><input id="dr" value="${esc(d.reason)}" maxlength="200" placeholder="e.g. regular customer, complaint">
    ${isManager() ? "" : `<div class="small muted" style="margin-top:6px">Discounts over ${lim}% need a manager to enter their PIN at payment.</div>`}
    <div class="actions">${S.discount ? `<button class="btn danger" id="rm">Remove discount</button>` : ""}<button class="btn" id="x">Cancel</button><button class="btn primary" id="ok">Apply</button></div>`);
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#rm")?.addEventListener("click", () => { S.discount = null; closeModal(); cartChanged(); });
  m.querySelector("#ok").onclick = () => {
    const v = Number(m.querySelector("#dv").value), reason = m.querySelector("#dr").value.trim();
    if (!(v > 0)) return toast("Enter a discount value", true);
    if (!reason) return toast("Give a reason", true);
    S.discount = { type: m.querySelector("#dt").value, value: v, reason };
    closeModal(); cartChanged();
  };
}

function needsApproval() {
  if (!S.discount || isManager()) return false;
  const t = cartTotals();
  return t.sub > 0 && (t.disc / t.sub) * 100 > Number(S.state.settings.cashier_max_discount_pct || 0) + 1e-9;
}

async function payModal(method) {
  if (S.state.settings.require_shift === "1" && !S.state.shift) return shiftModal();
  if (S.tab && S.cart.length) {  // everything on a check is sent before it is paid
    await sendToKitchen(null);
    if (S.cart.length || !S.tab) return;
  }
  const total = cartTotals().total;
  const quick = [...new Set([total, Math.ceil(total / 100) * 100, Math.ceil(total / 500) * 500, Math.ceil(total / 1000) * 1000])];
  const body = {
    cash: `<label>Cash received</label><input id="tend" type="number" inputmode="decimal" min="0" step="any" autofocus>
           <div class="quick">${quick.map((q) => `<button class="btn" data-q="${q}">${q.toLocaleString()}</button>`).join("")}</div>
           <div style="margin-top:10px;font-size:18px">Change: <b id="chg">–</b></div>`,
    mpesa: `<div class="info">Ask the customer to pay <b>${money(total)}</b>. Check the M-Pesa message on the business phone, then type its confirmation code.
              <br><span class="small">The code is checked for format and re-use only; it is not verified with Safaricom.</span></div>
            <label>M-Pesa code (10 characters)</label><input id="ref" maxlength="10" autofocus autocomplete="off" style="text-transform:uppercase;font-size:20px;letter-spacing:2px">`,
    card: `<div class="info">Charge <b>${money(total)}</b> on the card machine and wait for "APPROVED", then confirm.</div>
           <label>Card slip / approval no. (optional)</label><input id="ref" maxlength="40" autofocus>`,
  }[method];
  const m = modal(`
    <h2>${{ cash: "Cash", mpesa: "M-Pesa", card: "Card" }[method]} payment · ${money(total)}${S.tab ? ` · ${esc(S.tab.label)}` : ""}</h2>
    ${body}
    ${S.state.settings.ask_guests === "1" && !(S.tab && S.tab.guests) ? `<label>Guests (covers)</label><input id="gst" type="number" min="0" max="500" step="1" inputmode="numeric" placeholder="optional" style="max-width:140px">` : ""}
    ${needsApproval() ? `<label>Manager PIN to approve the discount</label><input id="apin" type="password" inputmode="numeric" maxlength="6">` : ""}
    <div class="err" id="perr"></div>
    <div class="actions"><button class="btn" id="cancel">Cancel</button><button class="btn primary big" id="confirm">Confirm payment</button></div>`);
  const tend = m.querySelector("#tend");
  const upd = () => { const v = Number(tend.value); m.querySelector("#chg").textContent = v >= total ? money(v - total) : "–"; };
  tend?.addEventListener("input", upd);
  m.querySelectorAll("[data-q]").forEach((b) => b.addEventListener("click", () => { tend.value = b.dataset.q; upd(); }));
  m.querySelector("#cancel").onclick = closeModal;
  const confirm = () => {
    if (S.pending) return submitOrder(S.pending.body, m, S.pending.path);  // never create a second key for the same sale
    const common = {
      payment_method: method,
      amount_tendered: method === "cash" ? Number(tend.value || 0) : null,
      payment_ref: m.querySelector("#ref")?.value || null,
      discount: S.discount, approver_pin: m.querySelector("#apin")?.value || null,
      client_ref: uuid(),
      guests: m.querySelector("#gst")?.value ? Number(m.querySelector("#gst").value) : null,
    };
    if (S.tab) return submitOrder(common, m, `/api/tabs/${S.tab.id}/pay`);
    submitOrder({ ...common, items: S.cart.map((l) => ({ menu_item_id: l.id, qty: l.qty, note: l.note })), order_type: curOrderType() }, m, "/api/orders");
  };
  m.querySelector("#confirm").onclick = confirm;
  m.querySelectorAll("input").forEach((i) => i.addEventListener("keydown", (e) => { if (e.key === "Enter") confirm(); }));
}

let submitting = false;
async function submitOrder(body, m, path = "/api/orders") {
  if (submitting) return;
  submitting = true;
  const btn = m?.querySelector("#confirm");
  if (btn) btn.disabled = true;
  try {
    const order = await api(path, { method: "POST", json: body, timeout: 15000 });
    S.cart = []; S.discount = null; S.pending = null; S.orderType = null; S.tab = null;  // next sale starts fresh
    receiptModal(order);
    refreshState().then(() => { if (S.view === "pos") viewPOS(document.getElementById("view")); }).catch(() => {});
  } catch (e) {
    if (e instanceof NetError) {
      S.pending = { body, path };  // same client_ref on retry -> server returns the original sale if it went through
      closeModal(); renderCart();
      toast("No reply from the server. Press 'Retry payment' when the connection is back — it can't charge twice.", true);
    } else {
      if (e.status === 409) S.pending = null;
      if (m && document.body.contains(m)) { m.querySelector("#perr").textContent = e.message; if (btn) btn.disabled = false; }
      else fail(e);
      if (e.status !== 409 && body.client_ref) body.client_ref = uuid();  // rejected = nothing saved; a fresh key is safe
    }
  } finally { submitting = false; }
}

function receiptHTML(o) {
  const L = (a, b) => `<div class="r"><span>${a}</span><span>${b}</span></div>`;
  const s = S.state.settings;
  return `<div class="receipt">
    <div class="c"><b style="font-size:15px">${esc(S.state.business_name)}</b><br>${esc(o.business_address || s.business_address || "")}
      ${o.business_phone ? `<br>Tel ${esc(o.business_phone)}` : ""}${o.business_pin ? `<br>PIN: ${esc(o.business_pin)}` : ""}</div><hr>
    ${L("Receipt #" + o.number, esc(o.business_date))}
    ${o.tab_label ? L("Check " + esc(o.tab_label), o.server ? "Server " + esc(o.server) : "") : ""}
    ${o.order_type ? L(esc(o.order_type), o.guests ? `${Number(o.guests)} guest(s)` : "") : ""}
    ${L(esc((o.created_at || "").slice(11, 16)), "Cashier " + esc(o.cashier))}<hr>
    ${o.items.map((i) => L(`${i.qty} × ${esc(i.name)}`, Number(i.price * i.qty).toLocaleString()) + (i.note ? `<div class="small">&nbsp;&nbsp;↳ ${esc(i.note)}</div>` : "")).join("")}<hr>
    ${o.discount ? L("Subtotal", money(o.subtotal)) + L("Discount", "−" + money(o.discount)) : ""}
    ${L("<b>TOTAL</b>", "<b>" + money(o.total) + "</b>")}
    ${o.tax ? L(`incl. ${esc(o.tax_label || "VAT")} ${o.tax_rate}%`, money(o.tax)) : ""}
    ${L("Paid by", { cash: "Cash", mpesa: "M-Pesa", card: "Card" }[o.payment_method])}
    ${o.payment_method === "cash" ? L("Cash", money(o.amount_tendered)) + L("Change", money(o.change)) : ""}
    ${o.payment_ref ? L("Ref", esc(o.payment_ref)) : ""}
    ${o.refunded ? `<hr>${L("Refunded", "−" + money(o.refunded))}` : ""}
    ${o.status === "void" ? `<hr><div class="c"><b>*** VOID ***</b><br>${esc(o.void_reason)}</div>` : ""}
    <hr><div class="c">${esc(S.state.receipt_footer)}</div>
    ${o.tax ? `<div class="c small">Not a KRA eTIMS fiscal receipt</div>` : ""}
  </div>`;
}

function receiptModal(o) {
  const m = modal(`
    <h2>${o.status === "void" ? "Voided order" : o.duplicate ? "Already paid (no second charge)" : "Paid"} ${o.payment_method === "cash" && o.status !== "void" ? `· Change ${money(o.change)}` : ""}</h2>
    ${receiptHTML(o)}
    <div class="actions"><button class="btn" id="print">Print receipt</button><button class="btn primary big" id="done" autofocus>New order</button></div>`);
  m.querySelector("#print").onclick = () => printHTML(receiptHTML(o), true);
  m.querySelector("#done").onclick = () => { closeModal(); document.getElementById("scan")?.focus(); };
}

// ------------------------------------------------------------------ shifts
async function shiftModal() {
  await refreshState().catch(() => {});
  const sh = S.state.shift;
  if (!sh) {
    const m = modal(`<h2>Open cash shift</h2>
      <div class="info">Count the cash in your drawer before your first sale (the float). At the end you count again and the system shows any difference.</div>
      <label>Opening float (${esc(cur())})</label><input id="fl" type="number" min="0" step="any" inputmode="decimal" value="0" autofocus>
      <div class="err" id="serr"></div>
      <div class="actions"><button class="btn" id="x">Cancel</button><button class="btn primary" id="ok">Open shift</button></div>`);
    m.querySelector("#x").onclick = closeModal;
    m.querySelector("#ok").onclick = async () => {
      try { await api("/api/shifts/open", { method: "POST", json: { opening_float: Number(m.querySelector("#fl").value || 0) } }); closeModal(); await refreshState(); toast("Shift opened"); render(); }
      catch (e) { m.querySelector("#serr").textContent = e.message; }
    };
    return;
  }
  const m = modal(`<h2>Your shift</h2>
    <table><tbody>
      <tr><td>Opened</td><td class="num">${esc(sh.opened_at)}</td></tr>
      <tr><td>Float</td><td class="num">${money(sh.opening_float)}</td></tr>
      <tr><td>Cash sales</td><td class="num">${money(sh.sales_by_method.cash)}</td></tr>
      <tr><td>Cash refunds paid out</td><td class="num">−${money(sh.refunds_by_method.cash)}</td></tr>
      <tr><td><b>Cash expected in drawer</b></td><td class="num"><b>${money(sh.expected_cash_now)}</b></td></tr>
      <tr><td class="muted">M-Pesa / Card (not in drawer)</td><td class="num muted">${money(sh.sales_by_method.mpesa)} / ${money(sh.sales_by_method.card)}</td></tr>
      <tr><td class="muted">Orders</td><td class="num muted">${sh.orders}</td></tr>
    </tbody></table>
    <h3 style="margin-top:14px">Close shift</h3>
    <label>Cash counted in drawer</label><input id="cc" type="number" min="0" step="any" inputmode="decimal">
    <label>Note (required if it doesn't match)</label><input id="cn" maxlength="300">
    <div class="err" id="serr"></div>
    <div class="actions"><button class="btn" id="x">Keep shift open</button><button class="btn primary" id="ok">Close shift</button></div>`);
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#ok").onclick = async () => {
    const v = m.querySelector("#cc").value;
    if (v === "") return (m.querySelector("#serr").textContent = "Count the cash first.");
    try {
      const r = await api(`/api/shifts/${sh.id}/close`, { method: "POST", json: { counted_cash: Number(v), notes: m.querySelector("#cn").value || null } });
      closeModal(); await refreshState(); render();
      toast(r.cash_variance ? `Shift closed. Cash ${r.cash_variance > 0 ? "over" : "short"} by ${money(Math.abs(r.cash_variance))}` : "Shift closed. Cash matches", !!r.cash_variance);
    } catch (e) { m.querySelector("#serr").textContent = e.message; }
  };
}

// ------------------------------------------------------------------ orders, voids, refunds
async function viewOrders(el) {
  el.innerHTML = `<div class="panel"><h2>Today's orders</h2>
    ${can("pos.refund") ? `<div class="row" style="max-width:520px;margin-bottom:10px"><div><input id="oq" placeholder="Older order: M-Pesa code, or 2026-10-18#12"></div><div class="shrink"><button class="btn" id="og">Find</button></div></div>` : ""}
    <div id="ol" class="tablewrap">Loading…</div></div>`;
  document.getElementById("og")?.addEventListener("click", async () => {
    try {
      const rows = await api("/api/orders/search?q=" + encodeURIComponent(document.getElementById("oq").value.trim()));
      if (!rows.length) return toast("No order found", true);
      receiptActions(rows[0], el);
    } catch (e) { fail(e); }
  });
  try {
    const rows = await api("/api/orders");
    const paid = rows.filter((r) => r.status === "paid");
    document.getElementById("ol").innerHTML = rows.length ? `
      <div class="kpis">
        <div class="kpi"><div class="l">Orders</div><div class="v">${paid.length}</div></div>
        <div class="kpi"><div class="l">Sales (after refunds)</div><div class="v">${money(paid.reduce((s, r) => s + r.total - r.refunded, 0))}</div></div>
        <div class="kpi"><div class="l">Voids</div><div class="v">${rows.length - paid.length}</div></div>
      </div>
      <table><thead><tr><th>#</th><th>Time</th><th>Items</th><th>Paid by</th><th class="num">Total</th><th>Cashier</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr class="${r.status === "void" ? "void" : ""}">
        <td>${r.number}</td><td>${esc(r.created_at.slice(11, 16))}</td><td class="small">${esc(r.summary)}</td>
        <td>${esc(r.payment_method)}${r.payment_ref ? `<div class="small muted">${esc(r.payment_ref)}</div>` : ""}</td>
        <td class="num">${money(r.total)}${r.discount ? `<div class="small muted">disc ${money(r.discount)}</div>` : ""}${r.refunded ? `<div class="small" style="color:var(--bad)">refunded ${money(r.refunded)}</div>` : ""}</td>
        <td>${esc(r.cashier)}</td>
        <td style="white-space:nowrap"><button class="btn" data-r="${r.id}">Open</button>
          ${r.status === "void" ? `<span class="tag grey" title="${esc(r.void_reason)}">void</span>` : ""}</td>
      </tr>`).join("")}</tbody></table>` : `<div class="empty">No orders yet today.</div>`;
    el.querySelectorAll("[data-r]").forEach((b) => b.addEventListener("click", async () => {
      try { receiptActions(await api("/api/orders/" + b.dataset.r), el); } catch (e) { fail(e); }
    }));
  } catch (e) { fail(e); }
}

function receiptActions(o, el) {
  const canVoid = can("pos.void") && o.status === "paid" && !o.refunded && S.state.day && o.day_id === S.state.day.id;
  const canRefund = o.status === "paid" && o.items.some((i) => i.refundable_qty > 0) && S.state.day;
  const m = modal(`${receiptHTML(o)}
    ${o.refunds?.length ? `<h3 style="margin-top:12px">Refunds</h3>${o.refunds.map((r) => `<div class="small">${esc(r.created_at)} · ${money(r.amount)} ${esc(r.method)} · ${esc(r.reason)}${r.restocked ? " · restocked" : ""}</div>`).join("")}` : ""}
    <div class="actions"><button class="btn" id="pr">Print</button>
      ${canVoid ? `<button class="btn danger" id="vo">Void</button>` : ""}
      ${canRefund ? `<button class="btn danger" id="rf">Refund…</button>` : ""}
      <button class="btn primary" id="x">Close</button></div>`);
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#pr").onclick = () => printHTML(receiptHTML(o), true);
  m.querySelector("#vo")?.addEventListener("click", () => voidModal(o, el));
  m.querySelector("#rf")?.addEventListener("click", () => refundModal(o, el));
}

function voidModal(o, el) {
  const m = modal(`<h2>Void order #${o.number}</h2><div class="note">Voiding cancels the whole sale, returns its ingredients to stock and removes it from sales. Logged with your name.</div>
    <label>Reason</label><input id="vr" autofocus maxlength="200" placeholder="e.g. customer cancelled, wrong item rung up">
    <div class="err" id="verr"></div>
    <div class="actions"><button class="btn" id="c">Cancel</button><button class="btn primary" id="ok">Void order</button></div>`);
  m.querySelector("#c").onclick = closeModal;
  m.querySelector("#ok").onclick = async () => {
    try { await api(`/api/orders/${o.id}/void`, { method: "POST", json: { reason: m.querySelector("#vr").value } }); closeModal(); toast("Order voided"); viewOrders(el); }
    catch (e) { m.querySelector("#verr").textContent = e.message; }
  };
}

function refundModal(o, el) {
  const key = uuid();
  const m = modal(`<h2>Refund · receipt #${o.number} (${esc(o.business_date)})</h2>
    <table><thead><tr><th>Item</th><th class="num">Sold</th><th class="num">Can refund</th><th style="width:110px">Refund qty</th></tr></thead><tbody>
      ${o.items.map((i) => `<tr><td>${esc(i.name)}</td><td class="num">${i.qty}</td><td class="num">${i.refundable_qty}</td>
        <td><input type="number" min="0" max="${i.refundable_qty}" step="1" data-ri="${i.id}" value="0" ${i.refundable_qty ? "" : "disabled"}></td></tr>`).join("")}
    </tbody></table>
    <div class="row"><div><label>Reason</label><select id="rr">${S.state.refund_reasons.map((r) => `<option>${esc(r)}</option>`).join("")}</select></div>
      <div><label>Money returned by</label><select id="rm">${["cash", "mpesa", "card"].map((x) => `<option value="${x}" ${x === o.payment_method ? "selected" : ""}>${x}</option>`).join("")}</select></div></div>
    <label><input type="checkbox" id="rs" style="width:auto;min-height:0"> Put the items back in stock (only if unused, e.g. sealed drinks)</label>
    ${isManager() ? "" : `<label>Manager PIN to approve</label><input id="ap" type="password" inputmode="numeric" maxlength="6">`}
    <div class="small muted">Refund amount is the share of what the customer actually paid (after any discount).</div>
    <div class="err" id="rerr"></div>
    <div class="actions"><button class="btn" id="c">Cancel</button><button class="btn primary" id="ok">Refund</button></div>`, "wide");
  m.querySelector("#c").onclick = closeModal;
  m.querySelector("#ok").onclick = async () => {
    const lines = [...m.querySelectorAll("[data-ri]")].map((i) => ({ order_item_id: Number(i.dataset.ri), qty: Number(i.value || 0) })).filter((l) => l.qty > 0);
    if (!lines.length) return (m.querySelector("#rerr").textContent = "Enter a quantity to refund.");
    try {
      const r = await api(`/api/orders/${o.id}/refund`, { method: "POST", json: {
        lines, reason: m.querySelector("#rr").value, restock: m.querySelector("#rs").checked, method: m.querySelector("#rm").value,
        approver_pin: m.querySelector("#ap")?.value || null, client_ref: key } });
      closeModal(); toast(`Refunded. Total refunded on this order: ${money(r.refunded)}`); await refreshState(); viewOrders(el);
    } catch (e) { m.querySelector("#rerr").textContent = e.message; }
  };
}

// ------------------------------------------------------------------ stock
async function viewStock(el) {
  el.innerHTML = `<div id="st">Loading…</div>`;
  try {
    const [ov, stock, log] = await Promise.all([api("/api/stock/overview"), api("/api/stock"), api("/api/stock/log")]);
    const active = ov.filter((i) => i.active);
    const lines = Object.fromEntries((stock.lines || []).map((l) => [l.id, l]));
    const opts = active.map((i) => `<option value="${i.id}" data-u="${i.unit}">${esc(i.name)} (${bigUnit(i.unit)})</option>`).join("");
    const counts = { all: ov.length, red: 0, amber: 0, green: 0, blue: 0, grey: 0 };
    ov.forEach((o) => { counts[STATUS_COLOUR[o.status]]++; if (o.incoming > 0 && o.active) counts.blue++; });
    const chip = (k, label) => `<button data-sf="${k}" class="${S.stockFilter === k ? "active" : ""}">${k === "all" ? "" : `<span class="st ${k}">${label}</span>`}${k === "all" ? "All" : ""} ${counts[k]}</button>`;
    document.getElementById("st").innerHTML = `
      ${!stock.day ? `<div class="note">No day is open: showing last night's counted stock. Recording waste, deliveries and adjustments needs an open day.</div>` : ""}
      <div class="grid2">
        ${can("data.export") || can("data.import") ? `<div class="panel">
          <h3>Recipes & stock consumption</h3>
          <div class="small muted">Download a workbook generated from today's POS menu and inventory items, then upload it here after filling in each recipe. Only approved recipes are used for automatic stock deductions.</div>
          <div class="row" style="margin-top:10px">
            ${can("data.export") ? `<div class="shrink"><button class="btn primary" id="recipe-template">Download Recipe Template</button></div>` : ""}
            ${can("data.import") ? `<div class="shrink"><button class="btn" id="recipe-manage">Upload / review recipes</button></div>` : ""}
          </div>
        </div>` : ""}
        <div class="panel"><h3>Record waste / spoilage</h3>
          <div class="small muted">Record it when it happens (e.g. chapati that overstayed), so it doesn't show up as missing stock at closing.</div>
          <div class="row"><div><label>Item</label><select id="wi">${opts}</select></div>
            <div><label>Quantity (<span id="wu">${active[0] ? bigUnit(active[0].unit) : ""}</span>)</label><input id="wq" type="number" min="0" step="any" inputmode="decimal"></div></div>
          <div class="row"><div><label>Reason</label><select id="wr">${S.state.waste_reasons.map((r) => `<option>${esc(r)}</option>`).join("")}</select></div>
            <div><label>Note</label><input id="wn" placeholder="optional" maxlength="300"></div></div>
          <div style="margin-top:10px"><button class="btn primary" id="wsave" ${stock.day ? "" : "disabled"}>Save waste</button></div>
        </div>
        <div class="panel"><h3>Receive goods (no purchase order)</h3>
          ${can("stock.receive") ? `
          <div class="small muted">Enter what actually arrived (weigh / count it), not what's on the invoice. Deliveries against a purchase order are received under Purchasing.</div>
          <div class="row"><div><label>Item</label><select id="di">${opts}</select></div>
            <div><label>Quantity (<span id="du">${active[0] ? bigUnit(active[0].unit) : ""}</span>)</label><input id="dq" type="number" min="0" step="any" inputmode="decimal"></div></div>
          <div class="row"><div><label>Cost per <span id="dcu">${active[0] ? bigUnit(active[0].unit) : ""}</span> (optional)</label><input id="dc" type="number" min="0" step="any" inputmode="decimal"></div>
            <div><label>Supplier / invoice no.</label><input id="dn" placeholder="optional" maxlength="300"></div></div>
          <div style="margin-top:10px"><button class="btn primary" id="dsave" ${stock.day ? "" : "disabled"}>Save delivery</button></div>`
          : `<div class="muted">A manager or stock controller receives deliveries.</div>`}
          ${can("stock.adjust") ? `<h3 style="margin-top:16px">Adjust stock (manager)</h3>
          <div class="row"><div><label>Item</label><select id="ai">${opts}</select></div>
            <div><label>+ add / − remove (<span id="au">${active[0] ? bigUnit(active[0].unit) : ""}</span>)</label><input id="aq" type="number" step="any" inputmode="decimal"></div></div>
          <div class="row"><div><label>Reason</label><select id="ar">${S.state.adjust_reasons.map((r) => `<option>${esc(r)}</option>`).join("")}</select></div>
            <div><label>Note</label><input id="an" maxlength="300"></div></div>
          <div style="margin-top:10px"><button class="btn" id="asave" ${stock.day ? "" : "disabled"}>Save adjustment</button></div>` : ""}
        </div>
      </div>
      <div class="panel">
        <h3>Stock levels</h3>
        <div class="legend"><span class="st red">Critical / out</span><span class="st amber">Low (at or below reorder level)</span><span class="st green">Healthy</span><span class="st blue">Incoming – ordered, not yet here, never counted as stock</span><span class="st grey">Inactive</span></div>
        <div class="chips">${chip("all")}${chip("red", "Critical")}${chip("amber", "Low")}${chip("green", "Healthy")}${chip("blue", "Incoming")}${chip("grey", "Inactive")}</div>
        <input id="ss" placeholder="Search item…" value="${esc(S.stockSearch)}" style="max-width:320px;margin-bottom:8px">
        <div class="small muted" style="margin-bottom:8px">On hand = opening + received + adjustments − used by sales − waste (what <i>should</i> be there; the real count happens at closing).</div>
        <div class="tablewrap" id="stt"></div>
      </div>
      <div class="panel"><h3>Today's deliveries, waste & adjustments</h3>
        ${log.length ? `<div class="tablewrap"><table><thead><tr><th>Time</th><th>Type</th><th>Item</th><th class="num">Qty</th><th>Reason / note</th><th>By</th></tr></thead><tbody>
        ${log.map((m) => `<tr><td>${esc(m.created_at.slice(11, 16))}</td><td><span class="tag ${m.type === "waste" ? "warn" : m.type === "adjustment" ? "grey" : "ok"}">${m.type}</span></td>
          <td>${esc(m.name)}</td><td class="num">${fmtQty(m.qty, m.unit, true)}</td><td>${esc([m.reason, m.note].filter(Boolean).join(" – "))}</td><td>${esc(m.staff)}</td></tr>`).join("")}
        </tbody></table></div>` : `<div class="muted">Nothing recorded yet today.</div>`}
        ${can("stock.receive") ? `<button class="btn" id="hist" style="margin-top:10px">Full movement history…</button>` : ""}
      </div>`;
    const drawTable = () => {
      const q = S.stockSearch.toLowerCase();
      const rows = ov.filter((o) => (S.stockFilter === "all" || (S.stockFilter === "blue" ? o.incoming > 0 && o.active : STATUS_COLOUR[o.status] === S.stockFilter))
        && (!q || o.name.toLowerCase().includes(q) || (o.sku || "").toLowerCase().includes(q)));
      document.getElementById("stt").innerHTML = `<table><thead><tr><th>Item</th><th>Status</th><th class="num">On hand</th><th class="num">Used today</th>
        <th class="num">Reorder at</th><th class="num">Avg / day</th><th class="num">Suggested order</th>${isManager() ? `<th class="num">Value</th>` : ""}</tr></thead><tbody>
        ${rows.map((o) => { const l = lines[o.id]; return `<tr class="st-row-${STATUS_COLOUR[o.status]}">
          <td><b>${esc(o.name)}</b>${o.sku ? ` <span class="small muted">${esc(o.sku)}</span>` : ""} ${o.count_daily ? "" : `<span class="tag grey">weekly</span>`}</td>
          <td>${stBadge(o.status)} ${incomingBadge(o.incoming, o.unit)}</td>
          <td class="num"><b>${fmtQty(o.on_hand, o.unit)}</b>${o.on_hand < 0 ? `<div class="small" style="color:var(--bad)">negative – delivery missing?</div>` : ""}</td>
          <td class="num">${l ? fmtQty(l.sold + l.wasted, o.unit) : "–"}</td>
          <td class="num">${o.par_level ? fmtQty(o.par_level, o.unit) : "–"}</td>
          <td class="num">${o.avg_daily_usage != null ? fmtQty(o.avg_daily_usage, o.unit) : "–"}</td>
          <td class="num">${o.suggested_order != null ? fmtQty(o.suggested_order, o.unit) : "–"}</td>
          ${isManager() ? `<td class="num">${money(o.value)}</td>` : ""}</tr>`; }).join("") || `<tr><td colspan="8" class="muted">No items match.</td></tr>`}
      </tbody></table>`;
    };
    drawTable();
    document.getElementById("recipe-template")?.addEventListener("click", () => download("/api/excel", "inv-pos-recipes.xlsx"));
    document.getElementById("recipe-manage")?.addEventListener("click", () => {
      S.view = "setup";
      S.setupTab = "excel";
      render();
    });
    el.querySelectorAll("[data-sf]").forEach((b) => b.addEventListener("click", () => { S.stockFilter = b.dataset.sf; viewStock(el); }));
    document.getElementById("ss").addEventListener("input", (e) => { S.stockSearch = e.target.value; drawTable(); });
    const unitOf = (sel) => sel.selectedOptions[0]?.dataset.u;
    const bindUnit = (s, ...us) => { const sel = document.getElementById(s); sel?.addEventListener("change", () => us.forEach((u) => { document.getElementById(u).textContent = bigUnit(unitOf(sel)); })); };
    bindUnit("wi", "wu"); bindUnit("di", "du", "dcu"); bindUnit("ai", "au");
    const save = async (kind, p, btn) => {
      const sel = document.getElementById(p + "i");
      const u = unitOf(sel);
      const raw = document.getElementById(p + "q").value;
      if (raw === "") return toast("Enter a quantity", true);
      const costRaw = p === "d" ? document.getElementById("dc").value : "";
      btn.disabled = true;
      try {
        await api("/api/stock/movement", { method: "POST", json: {
          ingredient_id: Number(sel.value), kind, qty: fromBig(raw, u),
          reason: kind === "waste" ? document.getElementById("wr").value : kind === "adjustment" ? document.getElementById("ar").value : null,
          note: document.getElementById(p + "n").value || null,
          unit_cost: costRaw === "" ? null : Number(costRaw) / big[u][1],
          client_ref: uuid(),
        } });
        toast({ waste: "Waste recorded", delivery: "Delivery recorded", adjustment: "Adjustment saved" }[kind]);
        viewStock(el);
      } catch (e) { fail(e); btn.disabled = false; }
    };
    document.getElementById("wsave").onclick = (e) => save("waste", "w", e.target);
    document.getElementById("dsave")?.addEventListener("click", (e) => save("delivery", "d", e.target));
    document.getElementById("asave")?.addEventListener("click", (e) => save("adjustment", "a", e.target));
    document.getElementById("hist")?.addEventListener("click", () => historyModal(active));
  } catch (e) { fail(e); }
}

async function historyModal(items) {
  const m = modal(`<h2>Stock movement history</h2>
    <div class="row"><div><label>Item</label><select id="hi"><option value="">All items</option>${items.map((i) => `<option value="${i.id}">${esc(i.name)}</option>`).join("")}</select></div>
      <div><label>Type</label><select id="ht"><option value="">All</option>${["delivery", "sale", "void", "refund", "waste", "adjustment", "external_sale"].map((t) => `<option>${t}</option>`).join("")}</select></div>
      <div><label>From</label><input id="hf" type="date" value="${daysAgo(7)}"></div><div><label>To</label><input id="hto" type="date" value="${today()}"></div>
      <div class="shrink"><button class="btn primary" id="hg">Show</button></div></div>
    <div id="hr" class="tablewrap" style="margin-top:10px"></div>
    <div class="actions">${can("data.export") ? `<button class="btn" id="hx">Export CSV</button>` : ""}<button class="btn" id="x">Close</button></div>`, "wide");
  const q = () => new URLSearchParams(Object.entries({ ingredient_id: m.querySelector("#hi").value, type: m.querySelector("#ht").value,
    date_from: m.querySelector("#hf").value, date_to: m.querySelector("#hto").value }).filter(([, v]) => v)).toString();
  const go = async () => {
    try {
      const rows = await api("/api/stock/movements?" + q());
      m.querySelector("#hr").innerHTML = `<table><thead><tr><th>Date</th><th>Time</th><th>Type</th><th>Item</th><th class="num">Qty</th><th>Ref / reason</th><th>By</th></tr></thead><tbody>
        ${rows.map((r) => `<tr><td>${esc(r.business_date)}</td><td>${esc((r.created_at || "").slice(11, 16))}</td><td>${esc(r.type)}</td><td>${esc(r.name)}</td>
          <td class="num">${fmtQty(r.qty, r.unit, true)}</td><td class="small">${r.order_number ? "Receipt #" + r.order_number + " " : ""}${esc([r.reason, r.note].filter(Boolean).join(" – "))}</td><td>${esc(r.staff || "")}</td></tr>`).join("") || `<tr><td colspan="7" class="muted">None</td></tr>`}</tbody></table>`;
    } catch (e) { fail(e); }
  };
  m.querySelector("#hg").onclick = go;
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#hx")?.addEventListener("click", () => download("/api/export/movements.csv?" + q(), "stock-movements.csv"));
  go();
}

// ------------------------------------------------------------------ purchasing
async function viewPurchasing(el) {
  el.innerHTML = `<div id="pu">Loading…</div>`;
  try {
    const [pos, sups, ov] = await Promise.all([api("/api/purchase-orders"), api("/api/suppliers"), api("/api/stock/overview")]);
    const ST = { draft: "grey", ordered: "blue", partial: "amber", received: "green", cancelled: "grey" };
    document.getElementById("pu").innerHTML = `
      <div class="panel"><div class="row" style="margin-bottom:10px"><h2 style="margin:0">Purchase orders</h2>
        <div class="shrink"><button class="btn primary" id="np" ${sups.some((s) => s.active) ? "" : "disabled title='Add a supplier first'"}>+ New purchase order</button></div></div>
        <div class="small muted" style="margin-bottom:8px">Ordered stock shows as <span class="st blue">Incoming</span> and is <b>not</b> counted as stock until it is received. Use WhatsApp to prepare a purchase message for the configured number; staff must review and send it.</div>
        ${pos.length ? `<div class="tablewrap"><table><thead><tr><th>#</th><th>Supplier</th><th>Status</th><th>Items</th><th class="num">Value ordered</th><th class="num">Received</th><th>Expected</th><th></th></tr></thead><tbody>
          ${pos.map((p) => `<tr><td>${p.id}</td><td>${esc(p.supplier)}</td><td><span class="st ${ST[p.status]}">${p.status}</span></td>
            <td class="small">${p.lines.map((l) => `${esc(l.name)} ${fmtQty(l.qty_received, l.unit)}/${fmtQty(l.qty_ordered, l.unit)}`).join(", ")}</td>
            <td class="num">${money(p.value_ordered)}</td><td class="num">${money(p.value_received)}</td><td>${esc(p.expected_date || "")}</td>
            <td style="white-space:nowrap">${p.status === "draft" ? `<button class="btn" data-ed="${p.id}">Edit</button> <button class="btn primary" data-or="${p.id}">Mark ordered</button>` : ""}
              ${["ordered", "partial"].includes(p.status) && can("stock.receive") ? `<button class="btn primary" data-rc="${p.id}">Receive</button>` : ""}
              ${p.status !== "cancelled" ? ` <button class="btn" data-wa="${p.id}">WhatsApp</button>` : ""}
              ${!["received", "cancelled"].includes(p.status) ? `<button class="btn danger" data-cx="${p.id}">${p.status === "partial" ? "Close short" : "Cancel"}</button>` : ""}</td></tr>`).join("")}
        </tbody></table></div>` : `<div class="empty">No purchase orders yet.</div>`}
      </div>
      <div class="panel"><div class="row" style="margin-bottom:10px"><h2 style="margin:0">Suppliers</h2><div class="shrink"><button class="btn" id="ns">+ Add supplier</button></div></div>
        <table><thead><tr><th>Name</th><th>Phone</th><th>Email</th><th>Notes</th><th></th></tr></thead><tbody>
        ${sups.map((s) => `<tr class="${s.active ? "" : "void"}"><td>${esc(s.name)}</td><td>${esc(s.phone || "")}</td><td>${esc(s.email || "")}</td><td class="small">${esc(s.notes || "")}</td>
          <td><button class="btn" data-se="${s.id}">Edit</button></td></tr>`).join("") || `<tr><td colspan="5" class="muted">None yet.</td></tr>`}</tbody></table></div>`;
    const reload = () => viewPurchasing(el);
    const act = async (id, a) => { try { await api(`/api/purchase-orders/${id}/${a}`, { method: "POST" }); reload(); } catch (e) { fail(e); } };
    el.querySelectorAll("[data-or]").forEach((b) => b.addEventListener("click", () => act(b.dataset.or, "order")));
    el.querySelectorAll("[data-wa]").forEach((b) => b.addEventListener("click", () => {
      const p = pos.find((x) => x.id === Number(b.dataset.wa));
      if (!p) return;
      const lines = [`${S.state.business_name} · Stock purchase #${p.id}`, `Status: ${p.status}`, `Supplier: ${p.supplier}`];
      if (p.expected_date) lines.push(`Expected: ${p.expected_date}`);
      p.lines.forEach((l) => lines.push(`• ${l.name}: ${fmtQty(l.qty_ordered, l.unit)} ordered, ${fmtQty(l.qty_received, l.unit)} received`));
      lines.push(`Value ordered: ${money(p.value_ordered)}`, `Value received: ${money(p.value_received)}`);
      if (p.notes) lines.push(`Notes: ${p.notes}`);
      openWhatsAppDraft(lines.join("\n"));
    }));
    el.querySelectorAll("[data-cx]").forEach((b) => b.addEventListener("click", () => { if (confirm("Close this purchase order? Anything not yet received will no longer be expected.")) act(b.dataset.cx, "cancel"); }));
    el.querySelectorAll("[data-rc]").forEach((b) => b.addEventListener("click", () => receiveModal(pos.find((p) => p.id === Number(b.dataset.rc)), reload)));
    el.querySelectorAll("[data-ed]").forEach((b) => b.addEventListener("click", () => poModal(sups, ov, pos.find((p) => p.id === Number(b.dataset.ed)), reload)));
    document.getElementById("np").onclick = () => poModal(sups, ov, null, reload);
    document.getElementById("ns").onclick = () => supplierModal(null, reload);
    el.querySelectorAll("[data-se]").forEach((b) => b.addEventListener("click", () => supplierModal(sups.find((s) => s.id === Number(b.dataset.se)), reload)));
  } catch (e) { fail(e); }
}

function supplierModal(s, done) {
  const x = s || { name: "", phone: "", email: "", notes: "", active: 1 };
  const m = modal(`<h2>${s ? "Edit" : "New"} supplier</h2>
    <label>Name</label><input id="n" value="${esc(x.name)}" maxlength="100" autofocus>
    <div class="row"><div><label>Phone</label><input id="p" value="${esc(x.phone || "")}" maxlength="40"></div><div><label>Email</label><input id="e" value="${esc(x.email || "")}" maxlength="100"></div></div>
    <label>Notes</label><input id="no" value="${esc(x.notes || "")}" maxlength="300">
    <label>Status</label><select id="a"><option value="1">Active</option><option value="0" ${x.active ? "" : "selected"}>Inactive</option></select>
    <div class="err" id="err"></div><div class="actions"><button class="btn" id="x">Cancel</button><button class="btn primary" id="s">Save</button></div>`);
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#s").onclick = async () => {
    const body = { name: m.querySelector("#n").value, phone: m.querySelector("#p").value || null, email: m.querySelector("#e").value || null,
      notes: m.querySelector("#no").value || null, active: m.querySelector("#a").value === "1" };
    try { await api(s ? `/api/suppliers/${s.id}` : "/api/suppliers", { method: s ? "PUT" : "POST", json: body }); closeModal(); done(); }
    catch (e) { m.querySelector("#err").textContent = e.message; }
  };
}

function poModal(sups, ov, po, done) {
  const items = ov.filter((i) => i.active);
  let lines = po ? po.lines.map((l) => ({ ingredient_id: l.ingredient_id, qty: toBig(l.qty_ordered, l.unit), cost: l.unit_cost * big[l.unit][1] }))
    : items.filter((i) => ["out", "critical", "low"].includes(i.status)).map((i) => ({ ingredient_id: i.id, qty: i.suggested_order != null ? toBig(i.suggested_order, i.unit) : "", cost: (i.cost_per_unit || 0) * big[i.unit][1] }));
  const m = modal(`<h2>${po ? "Edit" : "New"} purchase order</h2>
    <div class="row"><div><label>Supplier</label><select id="su">${sups.filter((s) => s.active).map((s) => `<option value="${s.id}" ${po && po.supplier_id === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></div>
      <div><label>Expected delivery</label><input id="ed" type="date" value="${esc(po?.expected_date || "")}"></div></div>
    ${po ? "" : `<div class="small muted" style="margin-top:6px">Pre-filled with low / critical items and suggested quantities where there is enough history. Check every line.</div>`}
    <div id="pl"></div><button class="btn" id="al" style="margin-top:8px">+ Item</button>
    <label>Notes</label><input id="pn" value="${esc(po?.notes || "")}" maxlength="300">
    <div class="err" id="err"></div><div class="actions"><button class="btn" id="x">Cancel</button><button class="btn primary" id="s">Save draft</button></div>`, "wide");
  const draw = () => {
    m.querySelector("#pl").innerHTML = lines.map((l, i) => { const it = items.find((x) => x.id === l.ingredient_id) || items[0]; return `<div class="row" style="margin-top:6px">
      <div><select data-li="${i}">${items.map((a) => `<option value="${a.id}" ${a.id === l.ingredient_id ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select></div>
      <div style="max-width:150px"><input data-lq="${i}" type="number" min="0" step="any" value="${esc(l.qty)}" placeholder="qty (${bigUnit(it.unit)})" aria-label="Quantity in ${bigUnit(it.unit)}"></div>
      <div style="max-width:170px"><input data-lc="${i}" type="number" min="0" step="any" value="${esc(l.cost)}" placeholder="cost per ${bigUnit(it.unit)}" aria-label="Cost per ${bigUnit(it.unit)}"></div>
      <div class="shrink small muted">${bigUnit(it.unit)}</div><div class="shrink"><button class="btn danger" data-ld="${i}" aria-label="Remove">✕</button></div></div>`; }).join("") || `<div class="muted small" style="margin-top:6px">No items yet.</div>`;
    m.querySelectorAll("[data-li]").forEach((s) => s.addEventListener("change", () => { lines[s.dataset.li].ingredient_id = Number(s.value); draw(); }));
    m.querySelectorAll("[data-lq]").forEach((s) => s.addEventListener("input", () => { lines[s.dataset.lq].qty = s.value; }));
    m.querySelectorAll("[data-lc]").forEach((s) => s.addEventListener("input", () => { lines[s.dataset.lc].cost = s.value; }));
    m.querySelectorAll("[data-ld]").forEach((s) => s.addEventListener("click", () => { lines.splice(s.dataset.ld, 1); draw(); }));
  };
  draw();
  m.querySelector("#al").onclick = () => {
    const free = items.find((x) => !lines.some((l) => l.ingredient_id === x.id));
    if (free) { lines.push({ ingredient_id: free.id, qty: "", cost: ((free.cost_per_unit || 0) * big[free.unit][1]) || "" }); draw(); }
  };
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#s").onclick = async () => {
    const out = lines.map((l) => { const u = items.find((x) => x.id === l.ingredient_id).unit;
      return { ingredient_id: l.ingredient_id, qty_ordered: fromBig(l.qty, u), unit_cost: Number(l.cost || 0) / big[u][1] }; });
    if (out.some((l) => !(l.qty_ordered > 0))) return (m.querySelector("#err").textContent = "Every line needs a quantity.");
    const body = { supplier_id: Number(m.querySelector("#su").value), lines: out, expected_date: m.querySelector("#ed").value || null, notes: m.querySelector("#pn").value || null };
    try { await api(po ? `/api/purchase-orders/${po.id}` : "/api/purchase-orders", { method: po ? "PUT" : "POST", json: body }); closeModal(); toast("Saved as draft. Mark it ordered when sent."); done(); }
    catch (e) { m.querySelector("#err").textContent = e.message; }
  };
}

function receiveModal(po, done) {
  const key = uuid();
  const m = modal(`<h2>Receive PO #${po.id} · ${esc(po.supplier)}</h2>
    <div class="info">Enter what physically arrived now. Partial deliveries are fine; the rest stays incoming.</div>
    <table><thead><tr><th>Item</th><th class="num">Ordered</th><th class="num">Already received</th><th style="width:140px">Received now</th><th style="width:140px">Cost per unit</th></tr></thead><tbody>
    ${po.lines.map((l) => `<tr><td>${esc(l.name)}</td><td class="num">${fmtQty(l.qty_ordered, l.unit)}</td><td class="num">${fmtQty(l.qty_received, l.unit)}</td>
      <td><input data-rq="${l.id}" data-u="${l.unit}" type="number" min="0" step="any" value="${l.outstanding ? toBig(l.outstanding, l.unit) : 0}" ${l.outstanding ? "" : "disabled"}></td>
      <td><input data-rcost="${l.id}" data-u="${l.unit}" type="number" min="0" step="any" value="${+(l.unit_cost * big[l.unit][1]).toFixed(4)}"></td></tr>`).join("")}
    </tbody></table>
    <label>Delivery note / invoice no.</label><input id="rn" maxlength="300">
    <div class="err" id="err"></div><div class="actions"><button class="btn" id="x">Cancel</button><button class="btn primary" id="s">Receive into stock</button></div>`, "wide");
  m.querySelector("#x").onclick = closeModal;
  m.querySelector("#s").onclick = async (e) => {
    const lines = [...m.querySelectorAll("[data-rq]")].filter((i) => !i.disabled && Number(i.value) > 0).map((i) => ({
      line_id: Number(i.dataset.rq), qty: fromBig(i.value, i.dataset.u),
      unit_cost: Number(m.querySelector(`[data-rcost="${i.dataset.rq}"]`).value || 0) / big[i.dataset.u][1] }));
    if (!lines.length) return (m.querySelector("#err").textContent = "Enter at least one received quantity.");
    e.target.disabled = true;
    try { await api(`/api/purchase-orders/${po.id}/receive`, { method: "POST", json: { lines, note: m.querySelector("#rn").value || null, client_ref: key } }); closeModal(); toast("Received into stock"); done(); }
    catch (err) { m.querySelector("#err").textContent = err.message; e.target.disabled = false; }
  };
}

// ------------------------------------------------------------------ open / close day
async function viewDay(el) {
  if (!S.state.day) return viewOpenDay(el);
  return viewCloseDay(el);
}

async function viewOpenDay(el) {
  const prev = await api("/api/day/opening-preview").catch(fail);
  if (!prev) return;
  const rows = prev.rows;
  const first = S.state.first_day;
  el.innerHTML = `${first && can("data.import") ? `<div class="panel"><h2>Start from your existing records</h2>
      <p style="margin-top:0">If this month's stock was kept in Excel or a CSV, bring it in here. Each recorded day is added as a closed day,
        and today opens with the last closing count, so nothing has to be counted or typed again.</p>
      <div id="openimp"></div></div>` : ""}
    <div class="panel">
    <h2>${first ? "Or open the day with a fresh count" : "Open the day"}</h2>
    ${first ? `<div class="note"><b>First day:</b> count everything in the store and enter it below. From tomorrow, opening stock is carried over automatically from the previous night's closing count.</div>`
            : `<div class="info">Opening stock is carried over from the last closing count${prev.last_day ? ` (<b>${esc(prev.last_day.business_date)}</b>${prev.last_day.source === "workbook" ? ", imported from the workbook" : ""})` : ""}. Only change a number if the morning count is different; the change is recorded.</div>`}
    <div class="row" style="max-width:300px"><div><label>Business date</label><input id="bd" type="date" value="${today()}"></div></div>
    <div class="tablewrap" style="margin-top:12px"><table><thead><tr><th>Item</th><th class="num">Carried over</th><th style="width:180px">Opening count</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.name)} ${r.count_daily ? "" : `<span class="tag grey">weekly</span>`}</td>
      <td class="num">${r.carry_over == null ? "–" : fmtQty(r.carry_over, r.unit)}</td>
      <td><div class="row" style="flex-wrap:nowrap;gap:6px"><input data-o="${r.id}" data-u="${r.unit}" type="number" min="0" step="any" inputmode="decimal"
        value="${r.carry_over == null ? "" : toBig(r.carry_over, r.unit)}" aria-label="Opening count for ${esc(r.name)}"><span class="shrink small muted">${bigUnit(r.unit)}</span></div></td></tr>`).join("")}
    </tbody></table></div>
    <div class="err" id="oerr"></div>
    <div style="margin-top:12px"><button class="btn primary big" id="open">Open day</button></div>
  </div>`;
  if (document.getElementById("openimp")) recordsImporter(document.getElementById("openimp"), { openDay: true });
  document.getElementById("open").onclick = async (e) => {
    const counts = {};
    el.querySelectorAll("[data-o]").forEach((i) => { if (i.value !== "") counts[i.dataset.o] = fromBig(i.value, i.dataset.u); });
    e.target.disabled = true;
    try {
      await api("/api/day/open", { method: "POST", json: { business_date: document.getElementById("bd").value, opening_counts: counts } });
      await refreshState(); toast("Day opened"); S.view = can("pos.sell") ? "pos" : "dash"; render();
    } catch (err) { document.getElementById("oerr").textContent = err.message; e.target.disabled = false; }
  };
}

async function viewCloseDay(el) {
  const stock = await api("/api/stock").catch(fail);
  if (!stock) return;
  const pct = S.state.tolerance_pct;
  const tol = (l) => (l.unit === "pcs" ? 0 : Math.max(l.opening + l.delivered + l.adjusted, 0) * pct / 100);
  el.innerHTML = `<div class="panel">
    <h2>Close the day · ${esc(stock.day.business_date)}</h2>
    <div class="info">Count what is <b>physically left</b> and enter it. The system compares it with what should be left.
      Differences bigger than ${pct}% (any difference for items counted in pieces) need a reason before the day can close.
      All cash shifts must be closed first. Tonight's count becomes tomorrow's opening stock.</div>
    <div class="tablewrap"><table><thead><tr>
      <th>Item</th><th class="num">Opening</th><th class="num">+ Received</th><th class="num">± Adjusted</th><th class="num">− Sales</th><th class="num">− Waste</th>
      <th class="num">Should be left</th><th style="width:150px">Counted</th><th class="num">Difference</th><th style="width:190px">Reason</th><th style="width:170px">Note</th></tr></thead><tbody>
    ${stock.lines.map((l) => `<tr data-row="${l.id}">
      <td><b>${esc(l.name)}</b> ${l.count_daily ? "" : `<span class="tag grey" title="Leave blank if not counted today">weekly</span>`}</td>
      <td class="num">${fmtQty(l.opening, l.unit)}</td><td class="num">${fmtQty(l.delivered, l.unit)}</td><td class="num">${fmtQty(l.adjusted, l.unit, true)}</td>
      <td class="num">${fmtQty(l.sold, l.unit)}</td><td class="num">${fmtQty(l.wasted, l.unit)}</td>
      <td class="num"><b>${fmtQty(l.expected, l.unit)}</b></td>
      <td><div class="row" style="flex-wrap:nowrap;gap:6px"><input data-c="${l.id}" type="number" min="0" step="any" inputmode="decimal" placeholder="${l.count_daily ? "count" : "optional"}" aria-label="Counted ${esc(l.name)}"><span class="shrink small muted">${bigUnit(l.unit)}</span></div></td>
      <td class="num" data-var="${l.id}">–</td>
      <td><select data-r="${l.id}" aria-label="Reason"><option value="">—</option>${S.state.variance_reasons.map((r) => `<option>${esc(r)}</option>`).join("")}</select></td>
      <td><input data-n="${l.id}" placeholder="explain" maxlength="300"></td>
    </tr>`).join("")}</tbody></table></div>
    <label>Closing notes (optional)</label><textarea id="cn" rows="2" maxlength="1000"></textarea>
    <div class="err" id="cerr"></div>
    <div class="row" style="margin-top:10px"><div class="shrink"><button class="btn primary big" id="close">Close day & see report</button></div>
      <div class="small muted">After closing, sales are locked for this date.</div></div>
  </div>`;
  const byId = Object.fromEntries(stock.lines.map((l) => [l.id, l]));
  const update = (id) => {
    const l = byId[id];
    const inp = el.querySelector(`[data-c="${id}"]`);
    const cell = el.querySelector(`[data-var="${id}"]`);
    const row = el.querySelector(`[data-row="${id}"]`);
    const reason = el.querySelector(`[data-r="${id}"]`).value;
    if (inp.value === "") { cell.textContent = "–"; row.className = ""; return; }
    const v = fromBig(inp.value, l.unit) - l.expected;
    const out = Math.abs(v) > tol(l) + 1e-9;
    cell.innerHTML = Math.abs(v) < 1e-9 ? `<span class="tag ok">exact</span>` : `<b style="color:${out ? "var(--bad)" : "var(--muted)"}">${fmtQty(v, l.unit, true)}</b>`;
    row.className = out && !reason ? "flag" : Math.abs(v) < 1e-9 || !out ? "okrow" : "";
  };
  el.querySelectorAll("[data-c],[data-r]").forEach((i) => i.addEventListener("input", () => update(i.dataset.c || i.dataset.r)));
  document.getElementById("close").onclick = async (e) => {
    const counts = {};
    stock.lines.forEach((l) => {
      const v = el.querySelector(`[data-c="${l.id}"]`).value;
      counts[l.id] = { counted: v === "" ? null : fromBig(v, l.unit), reason: el.querySelector(`[data-r="${l.id}"]`).value, note: el.querySelector(`[data-n="${l.id}"]`).value };
    });
    if (!confirm("Close the day? Sales will be locked for this date.")) return;
    e.target.disabled = true;
    try {
      const rep = await api("/api/day/close", { method: "POST", json: { counts, notes: document.getElementById("cn").value || null } });
      await refreshState();
      S.view = "reports"; S.reportTab = "daily"; S.reportDay = rep.day.id; render();
      toast("Day closed");
    } catch (err) { document.getElementById("cerr").textContent = err.message; e.target.disabled = false; window.scrollTo(0, document.body.scrollHeight); }
  };
}

// ------------------------------------------------------------------ reports
async function viewReports(el) {
  const tabs = [["hub", "Reports"], ["daily", "Day close reports"], ["period", "Sales & profit"], ["valuation", "Stock valuation"]];
  el.innerHTML = `<div class="tabs">${tabs.map(([k, l]) => `<button data-t="${k}" class="${S.reportTab === k ? "active" : ""}">${l}</button>`).join("")}</div><div id="rv"></div>`;
  el.querySelectorAll("[data-t]").forEach((b) => b.addEventListener("click", () => { S.reportTab = b.dataset.t; S.reportDay = null; viewReports(el); }));
  const rv = document.getElementById("rv");
  if (S.reportTab === "hub") return reportHub(rv);
  if (S.reportTab === "period") return reportPeriod(rv);
  if (S.reportTab === "valuation") return reportValuation(rv);
  if (S.reportDay) return viewReport(rv, S.reportDay, el);
  const days = await api("/api/days").catch(fail);
  if (!days) return;
  rv.innerHTML = `<div class="panel"><h2>Daily reports</h2>
    ${days.length ? `<div class="tablewrap"><table><thead><tr><th>Date</th><th>Status</th><th class="num">Sales (net of refunds)</th><th class="num">Stock differences</th><th></th></tr></thead><tbody>
    ${days.map((d) => `<tr><td>${esc(d.business_date)}${d.covers_to ? ` → ${esc(d.covers_to)}` : ""}</td>
      <td><span class="tag ${d.status === "open" ? "ok" : "grey"}">${d.status}</span>${d.source === "workbook" ? ` <span class="tag warn" title="Imported from the stock-movement workbook; sales were on the other POS">imported</span>` : ""}</td>
      <td class="num">${money(d.sales)}</td><td class="num">${d.status === "closed" ? d.variances : "–"}</td>
      <td><button class="btn" data-d="${d.id}">View</button></td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No days yet.</div>`}
  </div>`;
  rv.querySelectorAll("[data-d]").forEach((b) => b.addEventListener("click", () => { S.reportDay = Number(b.dataset.d); viewReports(el); }));
}

function reportHTML(r) {
  const d = r.day;
  const s = r.summary;
  const flagged = r.stock.filter((l) => l.flag);
  return `
    <h2>${esc(S.state.business_name)} · Day report ${esc(d.business_date)}${d.covers_to ? " → " + esc(d.covers_to) : ""} ${d.status === "open" ? `<span class="tag ok">still open</span>` : ""}</h2>
    <div class="small muted" style="margin-bottom:12px">${d.source === "workbook" ? esc(d.notes || "Imported") + ". Sales figures come from the other POS (\"system sales\")." :
      `Opened ${esc(d.opened_at || "")} by ${esc(d.opened_by_name || "")}${d.closed_at ? ` · Closed ${esc(d.closed_at)} by ${esc(d.closed_by_name || "")}` : ""}`}</div>
    <div class="kpis">
      <div class="kpi"><div class="l">Collected</div><div class="v">${money(s.collected)}</div></div>
      <div class="kpi"><div class="l">Refunds</div><div class="v">${money(s.refunds)}</div></div>
      <div class="kpi"><div class="l">Net sales ex ${esc(S.state.settings.tax_label || "tax")}</div><div class="v">${money(s.net_sales_ex_tax)}</div></div>
      <div class="kpi"><div class="l">Cost of goods sold</div><div class="v">${money(s.cogs)}</div></div>
      <div class="kpi"><div class="l">Gross profit</div><div class="v">${money(s.gross_profit)}</div></div>
      <div class="kpi"><div class="l">Orders / voids</div><div class="v">${s.orders} / ${s.voids}</div></div>
      ${s.discounts ? `<div class="kpi"><div class="l">Discounts given</div><div class="v">${money(s.discounts)}</div></div>` : ""}
      ${r.sales.by_method.map((m) => `<div class="kpi"><div class="l">${esc(m.payment_method)}</div><div class="v">${money(m.amt)}</div></div>`).join("")}
      <div class="kpi"><div class="l">Recorded waste</div><div class="v">${money(r.waste_value)}</div></div>
      ${d.status === "closed" ? `<div class="kpi ${r.shortage_value > 0 ? "bad" : ""}"><div class="l">Stock shortages (value)</div><div class="v">${money(r.shortage_value)}</div></div>` : ""}
    </div>
    <div class="small muted">Gross profit = net sales − ingredient cost of what was sold. It is not net profit (wages, rent, utilities are not in this system).</div>
    ${r.items_without_recipe.length ? `<div class="note">Sold without a recipe (stock and cost not tracked): ${r.items_without_recipe.map(esc).join(", ")}</div>` : ""}
    ${s.uncosted_ingredients.length ? `<div class="note">No cost set for: ${s.uncosted_ingredients.map(esc).join(", ")} — cost of goods is understated.</div>` : ""}
    ${d.notes && d.source !== "workbook" ? `<div class="info"><b>Closing notes:</b> ${esc(d.notes)}</div>` : ""}
    <h3>Stock reconciliation ${flagged.length ? `<span class="tag bad">${flagged.length} outside tolerance</span>` : d.status === "closed" ? `<span class="tag ok">all within tolerance</span>` : ""}</h3>
    <div class="tablewrap"><table><thead><tr><th>Item</th><th class="num">Opening</th><th class="num">+ Received</th><th class="num">± Adj.</th><th class="num">− Sales</th><th class="num">− Waste</th>
      <th class="num">Should be left</th><th class="num">Counted</th><th class="num">Difference</th><th class="num">Value</th><th>Reason</th></tr></thead><tbody>
    ${r.stock.map((l) => `<tr class="${l.flag ? "flag" : ""}"><td>${esc(l.name)}${l.below_par ? ` <span class="st amber">reorder</span>` : ""}</td>
      <td class="num">${fmtQty(l.opening, l.unit)}</td><td class="num">${fmtQty(l.delivered, l.unit)}</td><td class="num">${fmtQty(l.adjusted || 0, l.unit, true)}</td><td class="num">${fmtQty(l.sold, l.unit)}</td>
      <td class="num">${fmtQty(l.wasted, l.unit)}</td><td class="num">${fmtQty(l.expected, l.unit)}</td><td class="num">${fmtQty(l.counted, l.unit)}</td>
      <td class="num">${l.variance == null ? "–" : fmtQty(l.variance, l.unit, true)}</td>
      <td class="num">${l.variance_value == null ? "–" : money(l.variance_value)}</td>
      <td class="small">${esc([l.reason, l.note].filter(Boolean).join(" – "))}</td></tr>`).join("")}</tbody></table></div>
    <div class="grid2 dashgrid" style="margin-top:14px">
      <div><h3>Items sold</h3><table><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">At list price</th></tr></thead><tbody>
        ${r.items.map((i) => `<tr><td>${esc(i.name)}</td><td class="num">${i.qty}</td><td class="num">${money(i.amt)}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">None</td></tr>`}</tbody></table>
        <h3 style="margin-top:14px">Cash shifts</h3><table><thead><tr><th>Cashier</th><th class="num">Expected</th><th class="num">Counted</th><th class="num">Over / short</th></tr></thead><tbody>
        ${r.shifts.map((x) => `<tr><td>${esc(x.staff_name)}${x.status === "open" ? ` <span class="tag ok">open</span>` : ""}</td><td class="num">${money(x.expected_cash ?? x.expected_cash_now)}</td>
          <td class="num">${x.counted_cash == null ? "–" : money(x.counted_cash)}</td><td class="num" style="${x.cash_variance ? "color:var(--bad)" : ""}">${x.cash_variance == null ? "–" : money(x.cash_variance)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">None</td></tr>`}</tbody></table></div>
      <div><h3>Waste recorded</h3><table><thead><tr><th>Item</th><th class="num">Qty</th><th>Reason</th><th>By</th></tr></thead><tbody>
        ${r.waste.map((w) => `<tr><td>${esc(w.name)}</td><td class="num">${fmtQty(w.qty, w.unit)}</td><td class="small">${esc([w.reason, w.note].filter(Boolean).join(" – "))}</td><td>${esc(w.staff)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">None</td></tr>`}</tbody></table>
        <h3 style="margin-top:14px">Adjustments</h3><table><tbody>
        ${r.adjustments.map((w) => `<tr><td>${esc(w.name)}</td><td class="num">${fmtQty(w.qty, w.unit, true)}</td><td class="small">${esc([w.reason, w.note].filter(Boolean).join(" – "))}</td><td>${esc(w.staff)}</td></tr>`).join("") || `<tr><td class="muted">None</td></tr>`}</tbody></table>
        <h3 style="margin-top:14px">Voids & refunds</h3><table><tbody>
        ${r.sales.voids.map((v) => `<tr><td>Void #${v.number}</td><td class="num">${money(v.total)}</td><td class="small">${esc(v.void_reason)}</td><td>${esc(v.voided_by)}</td></tr>`).join("")}
        ${r.refunds.map((v) => `<tr><td>Refund #${v.number}</td><td class="num">${money(v.amount)} ${esc(v.method)}</td><td class="small">${esc(v.reason)}${v.restocked ? " (restocked)" : ""}</td><td>${esc(v.approved_by || v.staff)}</td></tr>`).join("")}
        ${!r.sales.voids.length && !r.refunds.length ? `<tr><td class="muted">None</td></tr>` : ""}</tbody></table>
      </div>
    </div>`;
}

async function viewReport(rv, id, el) {
  const r = await api("/api/reports/day/" + id).catch(fail);
  if (!r) return;
  rv.innerHTML = `<div class="row" style="margin-bottom:12px"><div class="shrink"><button class="btn" id="back">← All days</button></div>
    <div class="shrink"><button class="btn" id="pr">Print report</button></div>
    <div class="shrink"><button class="btn" id="dw">WhatsApp summary</button></div></div>
    <div class="panel">${reportHTML(r)}</div>`;
  document.getElementById("back").onclick = () => { S.reportDay = null; viewReports(el); };
  document.getElementById("pr").onclick = () => printHTML(reportHTML(r));
  document.getElementById("dw").onclick = () => {
    const s = r.summary;
    const issues = r.stock.filter((x) => x.variance != null && Math.abs(x.variance) > 1e-9).slice(0, 8);
    const lines = [`${S.state.business_name} · Day report ${r.day.business_date}${r.day.covers_to ? ` to ${r.day.covers_to}` : ""}`,
      `Collected: ${money(s.collected)} · Refunds: ${money(s.refunds)}`,
      `Net sales ex tax: ${money(s.net_sales_ex_tax)} · COGS: ${money(s.cogs)} · Gross profit: ${money(s.gross_profit)}`,
      `Orders: ${s.orders} · Voids: ${s.voids}`, `Recorded waste: ${money(r.waste_value)}`];
    if (issues.length) lines.push("Stock differences:", ...issues.map((x) => `${x.name}: ${fmtQty(x.variance, x.unit, true)}`));
    if (r.stock.filter((x) => x.variance != null && Math.abs(x.variance) > 1e-9).length > issues.length) lines.push("Additional stock differences are in the full report.");
    openWhatsAppDraft(lines.join("\n"));
  };
}

async function reportPeriod(rv) {
  rv.innerHTML = `<div class="panel"><div class="row" style="max-width:640px"><div><label>From</label><input id="pf" type="date" value="${daysAgo(6)}"></div>
    <div><label>To</label><input id="pt" type="date" value="${today()}"></div><div class="shrink"><button class="btn primary" id="pg">Show</button></div>
    <div class="shrink"><button class="btn" id="ps">WhatsApp summary</button></div>
    <div class="shrink"><button class="btn" id="px">Items CSV</button></div></div><div id="po" style="margin-top:14px"></div></div>`;
  const go = async () => {
    const f = document.getElementById("pf").value, t = document.getElementById("pt").value;
    try {
      const r = await api(`/api/reports/period?date_from=${f}&date_to=${t}`);
      document.getElementById("ps").onclick = () => openWhatsAppDraft([
        `${S.state.business_name} · Period report`,
        `Period: ${f} to ${t} · ${r.days} business day(s)`,
        `Gross sales: ${money(r.gross_sales)} · Discounts: ${money(r.discounts)} · Refunds: ${money(r.refunds)}`,
        `Net sales ex tax: ${money(r.net_sales_ex_tax)} · COGS: ${money(r.cogs)}`,
        `Gross profit: ${money(r.gross_profit)}${r.gross_margin_pct != null ? ` (${r.gross_margin_pct}% margin)` : ""}`,
        `Purchases received: ${money(r.purchases_total)} · Waste: ${money(r.waste_value)} · Stock shortages: ${money(r.shortage_value)}`,
      ].join("\n"));
      document.getElementById("po").innerHTML = `
        <div class="kpis">
          <div class="kpi"><div class="l">Days</div><div class="v">${r.days}</div></div>
          <div class="kpi"><div class="l">Gross sales (list)</div><div class="v">${money(r.gross_sales)}</div></div>
          <div class="kpi"><div class="l">Discounts</div><div class="v">${money(r.discounts)}</div></div>
          <div class="kpi"><div class="l">Refunds</div><div class="v">${money(r.refunds)}</div></div>
          <div class="kpi"><div class="l">${esc(S.state.settings.tax_label || "Tax")} collected</div><div class="v">${money(r.tax)}</div></div>
          <div class="kpi"><div class="l">Net sales ex tax</div><div class="v">${money(r.net_sales_ex_tax)}</div></div>
          <div class="kpi"><div class="l">COGS</div><div class="v">${money(r.cogs)}</div></div>
          <div class="kpi"><div class="l">Gross profit</div><div class="v">${money(r.gross_profit)}${r.gross_margin_pct != null ? ` <span class="small">${r.gross_margin_pct}%</span>` : ""}</div></div>
          <div class="kpi"><div class="l">Purchases received</div><div class="v">${money(r.purchases_total)}</div></div>
          <div class="kpi"><div class="l">Waste (cost)</div><div class="v">${money(r.waste_value)}</div></div>
          <div class="kpi bad"><div class="l">Stock shortages (cost)</div><div class="v">${money(r.shortage_value)}</div></div>
        </div>
        <div class="small muted">Gross profit excludes overheads (wages, rent, utilities): it is not net profit. Imported workbook days add stock movement but no sales money.</div>
        ${r.uncosted_ingredients.length ? `<div class="note">No cost set for ${r.uncosted_ingredients.map(esc).join(", ")}: COGS is understated.</div>` : ""}
        <div class="grid2" style="margin-top:12px">
          <div><h3>Items sold</h3><table><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">At list price</th></tr></thead><tbody>
            ${r.items.map((i) => `<tr><td>${esc(i.name)}</td><td class="num">${i.qty}</td><td class="num">${money(i.amt)}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">None</td></tr>`}</tbody></table>
            <h3 style="margin-top:14px">Purchases received</h3><table><thead><tr><th>Supplier</th><th>Item</th><th class="num">Qty</th><th class="num">Value</th></tr></thead><tbody>
            ${r.purchases.map((p) => `<tr><td class="small">${esc(p.supplier)}</td><td>${esc(p.name)}</td><td class="num">${fmtQty(p.qty, p.unit)}</td><td class="num">${p.uncosted ? `<span class="muted small">no cost</span>` : money(p.value)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">None</td></tr>`}</tbody></table></div>
          <div><h3>Stock differences (counted − expected)</h3><table><thead><tr><th>Item</th><th class="num">Total</th><th class="num">Days off</th><th class="num">Value</th></tr></thead><tbody>
            ${r.variance.map((v) => `<tr class="${v.qty < -1e-9 ? "flag" : ""}"><td>${esc(v.name)}</td><td class="num">${fmtQty(v.qty, v.unit, true)}</td><td class="num">${v.days_off}</td><td class="num">${money(v.value)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">None</td></tr>`}</tbody></table>
            <h3 style="margin-top:14px">Waste</h3><table><tbody>
            ${r.waste.map((w) => `<tr><td>${esc(w.name)}</td><td class="num">${fmtQty(w.qty, w.unit)}</td><td class="num">${money(w.value)}</td></tr>`).join("") || `<tr><td class="muted">None</td></tr>`}</tbody></table></div>
        </div>`;
    } catch (e) { fail(e); }
  };
  document.getElementById("pg").onclick = go;
  document.getElementById("px").onclick = () => download(`/api/export/sales.csv?date_from=${document.getElementById("pf").value}&date_to=${document.getElementById("pt").value}`, "sales-items.csv");
  go();
}

async function reportValuation(rv) {
  const r = await api("/api/reports/valuation").catch(fail);
  if (!r) return;
  rv.innerHTML = `<div class="panel"><div class="row" style="margin-bottom:10px"><h2 style="margin:0">Stock valuation · ${money(r.total)}</h2>
      <div class="shrink"><button class="btn" id="vw">WhatsApp summary</button></div>
      <div class="shrink"><button class="btn" id="vx">Export CSV</button></div></div>
    <div class="small muted">On-hand quantity × current cost per unit. Incoming (ordered) stock is not included. Negative stock is valued at 0.</div>
    ${r.uncosted.length ? `<div class="note">No cost set: ${r.uncosted.map(esc).join(", ")}</div>` : ""}
    ${r.negative.length ? `<div class="note">Negative on-hand (a delivery or count is missing): ${r.negative.map(esc).join(", ")}</div>` : ""}
    <div class="tablewrap"><table><thead><tr><th>Item</th><th>Status</th><th class="num">On hand</th><th class="num">Cost / unit</th><th class="num">Value</th></tr></thead><tbody>
    ${r.lines.map((o) => `<tr class="st-row-${STATUS_COLOUR[o.status]}"><td>${esc(o.name)}</td><td>${stBadge(o.status)} ${incomingBadge(o.incoming, o.unit)}</td><td class="num">${fmtQty(o.on_hand, o.unit)}</td>
      <td class="num">${money((o.cost_per_unit || 0) * big[o.unit][1])} / ${bigUnit(o.unit)}</td><td class="num">${money(o.value)}</td></tr>`).join("")}</tbody></table></div></div>`;
  document.getElementById("vx").onclick = () => download("/api/export/stock.csv", "stock.csv");
  document.getElementById("vw").onclick = () => openWhatsAppDraft([
    `${S.state.business_name} · Stock valuation`,
    `Current stock value: ${money(r.total)}`,
    r.uncosted.length ? `Items without costs: ${r.uncosted.slice(0, 8).join(", ")}` : "All active stock items have costs.",
    r.negative.length ? `Negative stock: ${r.negative.slice(0, 8).join(", ")}` : "No negative stock balances.",
  ].join("\n"));
}


// ------------------------------------------------------------------ reports hub (MICROS-style)
const fmtCell = (v, t, row) => {
  if (t === "auto") t = row?._type || "text";
  if (v == null || v === "") return t === "text" ? "" : "–";
  if (t === "money") return Number(v).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (t === "pct") return `${v}%`;
  if (t === "int") return Number(v).toLocaleString("en-KE");
  return esc(v);
};

function reportBodyHTML(rep) {
  return `<h2>${esc(rep.business_name)} · ${esc(rep.title)}</h2>
    <div class="small muted" style="margin-bottom:8px">${esc(rep.from)}${rep.from === rep.to ? "" : " to " + esc(rep.to)} · ${rep.days} business day(s)</div>
    ${rep.notes.map((n) => `<div class="note">${esc(n)}</div>`).join("")}
    ${rep.sections.map((s) => `<h3 style="margin-top:14px">${esc(s.title)}</h3>
      <div class="tablewrap"><table><thead><tr>${s.columns.map((c) => `<th class="${c.type === "text" ? "" : "num"}">${esc(c.label)}</th>`).join("")}</tr></thead><tbody>
      ${s.rows.map((r) => `<tr>${s.columns.map((c) => `<td class="${c.type === "text" ? "" : "num"}">${fmtCell(r[c.key], c.type, r)}</td>`).join("")}</tr>`).join("")
        || `<tr><td colspan="${s.columns.length}" class="muted">Nothing in this period.</td></tr>`}
      ${s.totals ? `<tr class="totrow">${s.columns.map((c) => `<td class="${c.type === "text" ? "" : "num"}"><b>${fmtCell(s.totals[c.key], c.type, s.totals)}</b></td>`).join("")}</tr>` : ""}
      </tbody></table></div>${s.note ? `<div class="small muted">${esc(s.note)}</div>` : ""}`).join("")}`;
}

async function reportHub(rv) {
  let cat;
  try { cat = await api("/api/reports/catalog"); } catch (e) { return fail(e); }
  S.rptFrom = S.rptFrom || (S.state.day ? S.state.day.business_date : today());
  S.rptTo = S.rptTo || S.rptFrom;
  const groups = {};
  cat.reports.forEach((r) => (groups[r.group] = groups[r.group] || []).push(r));
  rv.innerHTML = `<div class="panel">
    <div class="row" style="align-items:end">
      <div class="shrink"><label>From</label><input id="hf" type="date" value="${esc(S.rptFrom)}"></div>
      <div class="shrink"><label>To</label><input id="ht" type="date" value="${esc(S.rptTo)}"></div>
      <div class="shrink quick" style="margin:0">${[["today", "Today"], ["yday", "Yesterday"], ["week", "Last 7 days"], ["month", "This month"]].map(([k, l]) => `<button class="btn" data-qr="${k}">${l}</button>`).join("")}</div>
    </div>
    <div class="rgroups">${Object.entries(groups).map(([g, list]) => `<fieldset class="rgroup"><legend>${esc(g)}</legend>
      ${list.map((r) => `<button class="btn ${S.rptKey === r.key ? "primary" : ""}" data-rk="${r.key}">${esc(r.title)}</button>`).join("")}</fieldset>`).join("")}</div>
    <div class="row" style="margin-top:6px"><div class="shrink"><button class="btn" id="hp">Print</button></div>
      <div class="shrink"><button class="btn" id="hw">WhatsApp summary</button></div>
      ${can("data.export") ? `<div class="shrink"><button class="btn" id="hx">Export CSV</button></div>` : ""}
      <div class="shrink"><button class="btn" id="heod" title="Sales, tax, cashier, employee, category, menu item, discounts, voids, refunds">Print end-of-day pack</button></div></div>
  </div><div class="panel" id="hout"><div class="empty">Loading…</div></div>`;
  const qs = () => `date_from=${encodeURIComponent(S.rptFrom)}&date_to=${encodeURIComponent(S.rptTo)}`;
  let current = null;
  const show = async () => {
    const out = document.getElementById("hout");
    try { current = await api(`/api/reports/run/${S.rptKey}?${qs()}`); out.innerHTML = reportBodyHTML(current); }
    catch (e) { current = null; out.innerHTML = `<div class="err">${esc(e.message)}</div>`; }
  };
  const setDates = (f, t) => { S.rptFrom = f; S.rptTo = t; document.getElementById("hf").value = f; document.getElementById("ht").value = t; show(); };
  document.getElementById("hf").onchange = (e) => { S.rptFrom = e.target.value; if (S.rptTo < S.rptFrom) document.getElementById("ht").value = S.rptTo = S.rptFrom; show(); };
  document.getElementById("ht").onchange = (e) => { S.rptTo = e.target.value; show(); };
  rv.querySelectorAll("[data-qr]").forEach((b) => b.addEventListener("click", () => {
    const t = today();
    ({ today: () => setDates(t, t), yday: () => setDates(daysAgo(1), daysAgo(1)), week: () => setDates(daysAgo(6), t),
       month: () => setDates(t.slice(0, 8) + "01", t) })[b.dataset.qr]();
  }));
  rv.querySelectorAll("[data-rk]").forEach((b) => b.addEventListener("click", () => {
    S.rptKey = b.dataset.rk; rv.querySelectorAll("[data-rk]").forEach((x) => x.classList.toggle("primary", x === b)); show();
  }));
  document.getElementById("hp").onclick = () => current && printHTML(`<div class="printrep">${reportBodyHTML(current)}</div>`);
  document.getElementById("hw").onclick = () => {
    if (!current) return;
    const lines = [`${current.business_name} · ${current.title}`, `Period: ${current.from}${current.from === current.to ? "" : ` to ${current.to}`} · ${current.days} business day(s)`];
    for (const section of current.sections) {
      if (section.totals) {
        const values = section.columns.filter((c) => c.type !== "text" && section.totals[c.key] != null)
          .slice(0, 4).map((c) => `${c.label}: ${section.totals[c.key]}`);
        if (values.length) lines.push(`${section.title}: ${values.join(", ")}`);
      } else if (section.rows.length) {
        lines.push(`${section.title}: ${section.rows.length} record(s)`);
      }
    }
    openWhatsAppDraft(lines.join("\n"));
  };
  document.getElementById("hx")?.addEventListener("click", () => download(`/api/reports/run/${S.rptKey}?${qs()}&format=csv`, `${S.rptKey}-${S.rptFrom}_${S.rptTo}.csv`));
  document.getElementById("heod").onclick = async () => {
    try {
      const reps = await Promise.all(cat.eod_pack.map((k) => api(`/api/reports/run/${k}?${qs()}`)));
      printHTML(reps.map((r, i) => `<div class="printrep" style="${i ? "page-break-before:always" : ""}">${reportBodyHTML(r)}</div>`).join(""));
    } catch (e) { fail(e); }
  };
  show();
}

async function setupCategories(sv) {
  const { categories } = await api("/api/menu");
  sv.innerHTML = `<div class="panel" style="max-width:720px"><h2>Categories</h2>
    <div class="info">Categories are the menu's <b>family groups</b> (Mandi, Rice, Drinks…). Give each a <b>major group</b> (e.g. Food, Beverage) for the major-group sales report. Sort order sets the POS tab order.</div>
    <table><thead><tr><th>Category</th><th>Major group</th><th style="width:110px">Sort</th><th></th></tr></thead><tbody>
    ${categories.map((c) => `<tr><td><b>${esc(c.name)}</b></td><td><input data-mg="${c.id}" value="${esc(c.major_group || "")}" list="mglist" maxlength="40" placeholder="e.g. Food"></td>
      <td><input data-so="${c.id}" type="number" min="0" max="9999" value="${Number(c.sort) || 0}"></td><td><button class="btn" data-cs="${c.id}">Save</button></td></tr>`).join("")
      || `<tr><td colspan="4" class="muted">No categories yet: they are created with menu items.</td></tr>`}
    </tbody></table>
    <datalist id="mglist">${[...new Set(["Food", "Beverage", ...categories.map((c) => c.major_group).filter(Boolean)])].map((g) => `<option>${esc(g)}</option>`).join("")}</datalist></div>`;
  sv.querySelectorAll("[data-cs]").forEach((b) => b.addEventListener("click", async () => {
    const id = b.dataset.cs;
    try {
      await api(`/api/categories/${id}`, { method: "PUT", json: { major_group: sv.querySelector(`[data-mg="${id}"]`).value || null,
        sort: Number(sv.querySelector(`[data-so="${id}"]`).value || 0) } });
      toast("Saved"); await loadMenu();
    } catch (e) { fail(e); }
  }));
}

// ------------------------------------------------------------------ setup
async function viewSetup(el) {
  const tabs = [];
  if (can("catalog.edit")) tabs.push(["menu", "Menu & recipes"], ["categories", "Categories"], ["ingredients", "Items & thresholds"]);
  if (can("data.import")) tabs.push(["excel", "Import / export"]);
  if (can("staff.manage")) tabs.push(["staff", "Staff"]);
  if (can("settings.edit")) tabs.push(["settings", "Settings"]);
  if (can("audit.view")) tabs.push(["audit", "Audit log"]);
  if (can("licence.manage")) tabs.push(["licence", "Licence & devices"]);
  if (!tabs.find((t) => t[0] === S.setupTab)) S.setupTab = tabs[0][0];
  el.innerHTML = `<div class="tabs">${tabs.map(([k, l]) => `<button data-t="${k}" class="${S.setupTab === k ? "active" : ""}">${l}</button>`).join("")}</div><div id="sv"></div>`;
  el.querySelectorAll("[data-t]").forEach((b) => b.addEventListener("click", () => { S.setupTab = b.dataset.t; viewSetup(el); }));
  const sv = document.getElementById("sv");
  try {
    await ({ menu: setupMenu, categories: setupCategories, ingredients: setupIngredients, excel: setupExcel, staff: setupStaff, settings: setupSettings,
             audit: setupAudit, licence: setupLicence }[S.setupTab])(sv);
  } catch (e) { fail(e); }
}

async function setupMenu(sv) {
  const [items, ings] = await Promise.all([api("/api/menu-items"), api("/api/ingredients")]);
  sv.innerHTML = `<div class="panel">
    <div class="row" style="margin-bottom:10px"><h2 style="margin:0">Menu & recipes</h2><div class="shrink"><button class="btn primary" id="add">+ Add menu item</button></div></div>
    <div class="small muted" style="margin-bottom:10px">Prices are what the customer pays${Number(S.state.settings.tax_rate_pct) > 0 && S.state.settings.tax_inclusive === "1" ? `, VAT ${esc(S.state.settings.tax_rate_pct)}% included` : ""}. Food cost uses ingredient purchase costs. Food cost % = cost of one plate ÷ selling price.</div>
    ${items.some((i) => i.flag) ? `<div class="note"><b>${items.filter((i) => i.flag).length} item(s) need a decision</b> (marked “review”). Open each one, check the price, and Save to clear the mark.</div>` : ""}
    <div class="row" style="max-width:720px;margin-bottom:8px"><div><input id="mq" placeholder="Search menu…" value="${esc(S.menuQ || "")}"></div>
      <div><select id="mcf"><option value="">All categories</option>${[...new Set(items.map((i) => i.category || ""))].map((c) => `<option ${S.menuCat === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></div>
      <div class="shrink"><label style="margin:0"><input type="checkbox" id="mfl" style="width:auto;min-height:0" ${S.menuFlag ? "checked" : ""}> review only</label></div></div>
    <div class="tablewrap"><table><thead><tr><th>Item</th><th>Category</th><th>SKU / barcode</th><th class="num">Price</th><th>Recipe (per plate)</th><th class="num">Food cost</th><th class="num">%</th><th></th></tr></thead><tbody>
    ${items.filter((i) => (!S.menuQ || i.name.toLowerCase().includes(S.menuQ.toLowerCase())) && (!S.menuCat || (i.category || "") === S.menuCat) && (!S.menuFlag || i.flag)).map((i) => {
      const pc = i.price ? (i.food_cost / i.price) * 100 : 0;
      return `<tr class="${i.active ? "" : "void"}"><td><b>${esc(i.name)}</b>${i.flag ? ` <span class="tag bad" title="${esc(i.flag)}">review</span><div class="small" style="color:var(--bad)">${esc(i.flag)}</div>` : ""}${i.available_days ? ` <span class="tag grey">${esc(i.available_days)} only</span>` : ""}</td><td>${esc(i.category || "")}</td><td class="small">${esc([i.sku, i.barcode].filter(Boolean).join(" · "))}</td><td class="num">${money(i.price)}</td>
        <td class="small">${i.recipe.length ? i.recipe.map((r) => `${esc(r.name)} ${r.qty}${r.unit}${r.note ? ` (${esc(r.note)})` : ""}`).join(", ") : `<span class="tag warn">no recipe</span>`}</td>
        <td class="num">${money(i.food_cost)}</td><td class="num"><span class="tag ${pc > 40 ? "bad" : pc > 32 ? "warn" : "ok"}">${pc.toFixed(0)}%</span></td>
        <td><button class="btn" data-e="${i.id}">Edit</button></td></tr>`;
    }).join("")}</tbody></table></div></div>`;
  const rerender = () => setupMenu(sv);
  sv.querySelector("#mq").addEventListener("change", (e) => { S.menuQ = e.target.value; rerender(); });
  sv.querySelector("#mcf").addEventListener("change", (e) => { S.menuCat = e.target.value; rerender(); });
  sv.querySelector("#mfl").addEventListener("change", (e) => { S.menuFlag = e.target.checked; rerender(); });
  const edit = (item) => {
    const it = item || { name: "", category: "", price: "", active: 1, recipe: [], sku: "", barcode: "" };
    let lines = it.recipe.map((r) => ({ ingredient_id: r.ingredient_id, qty: r.qty, note: r.note || "" }));
    const act = ings.filter((i) => i.active);
    const m = modal(`<h2>${item ? "Edit" : "New"} menu item</h2>
      <div class="row"><div><label>Name</label><input id="mn" value="${esc(it.name)}" maxlength="80"></div><div><label>Category</label><input id="mc" value="${esc(it.category || "")}" list="catlist" maxlength="40"></div></div>
      <datalist id="catlist">${S.menu.categories.map((c) => `<option>${esc(c.name)}</option>`).join("")}</datalist>
      <div class="row"><div><label>Selling price (${esc(cur())})</label><input id="mp" type="number" min="0" step="any" value="${esc(it.price)}"></div>
        <div><label>Status</label><select id="ma"><option value="1">On menu</option><option value="0" ${it.active ? "" : "selected"}>Hidden</option></select></div></div>
      <div class="row"><div><label>SKU (optional, unique)</label><input id="ms" value="${esc(it.sku || "")}" maxlength="40"></div>
        <div><label>Barcode (optional – scan it here)</label><input id="mb" value="${esc(it.barcode || "")}" maxlength="40"></div></div>
      <div class="row"><div><label>Option group (one POS tile, e.g. "Shawarma")</label><input id="mvg" value="${esc(it.variant_group || "")}" maxlength="60"></div>
        <div><label>Option (e.g. "Beef", "Large")</label><input id="mvv" value="${esc(it.variant || "")}" maxlength="40"></div>
        <div><label>Sold only on (e.g. Thu)</label><input id="mdays" value="${esc(it.available_days || "")}" maxlength="40" placeholder="every day"></div></div>
      <label>Description (shown to servers)</label><input id="mdesc" value="${esc(it.description || "")}" maxlength="300">
      ${it.flag ? `<div class="note">Review: ${esc(it.flag)}<br>Saving this item marks it as reviewed.</div>` : ""}
      <h3 style="margin-top:16px">Recipe – raw quantity for ONE plate</h3>
      <div class="small muted">Use raw weights (before cooking), so cooking loss is included. Resale items (a soda) use 1 pcs of the stock item.</div>
      <div id="rl"></div><button class="btn" id="addl" style="margin-top:8px">+ Ingredient</button>
      <div class="err" id="merr"></div>
      <div class="actions"><button class="btn" id="c">Cancel</button><button class="btn primary" id="s">Save</button></div>`, "wide");
    m.querySelector("#mb").addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });  // scanners send Enter
    const drawLines = () => {
      m.querySelector("#rl").innerHTML = lines.map((l, i) => `<div class="row" style="margin-top:6px">
        <div><select data-li="${i}">${act.map((a) => `<option value="${a.id}" ${a.id === l.ingredient_id ? "selected" : ""}>${esc(a.name)} (${a.unit})</option>`).join("")}</select></div>
        <div style="max-width:140px"><input data-lq="${i}" type="number" min="0" step="any" value="${esc(l.qty)}" placeholder="qty"></div>
        <div><input data-ln="${i}" value="${esc(l.note || "")}" maxlength="300" placeholder="optional preparation note"></div>
        <div class="shrink"><button class="btn danger" data-ld="${i}" aria-label="Remove">✕</button></div></div>`).join("") || `<div class="muted small" style="margin-top:6px">No ingredients: this item won't affect stock.</div>`;
      m.querySelectorAll("[data-li]").forEach((s) => s.addEventListener("change", () => { lines[s.dataset.li].ingredient_id = Number(s.value); }));
      m.querySelectorAll("[data-lq]").forEach((s) => s.addEventListener("input", () => { lines[s.dataset.lq].qty = s.value; }));
      m.querySelectorAll("[data-ln]").forEach((s) => s.addEventListener("input", () => { lines[s.dataset.ln].note = s.value; }));
      m.querySelectorAll("[data-ld]").forEach((s) => s.addEventListener("click", () => { lines.splice(s.dataset.ld, 1); drawLines(); }));
    };
    drawLines();
    m.querySelector("#addl").onclick = () => {
      const free = act.find((x) => !lines.some((l) => l.ingredient_id === x.id));
      if (free) { lines.push({ ingredient_id: free.id, qty: "" }); drawLines(); }
    };
    m.querySelector("#c").onclick = closeModal;
    m.querySelector("#s").onclick = async () => {
      const body = { name: m.querySelector("#mn").value, category: m.querySelector("#mc").value, price: Number(m.querySelector("#mp").value),
        active: m.querySelector("#ma").value === "1", sku: m.querySelector("#ms").value || null, barcode: m.querySelector("#mb").value || null,
        variant_group: m.querySelector("#mvg").value || null, variant: m.querySelector("#mvv").value || null,
        available_days: m.querySelector("#mdays").value || null, description: m.querySelector("#mdesc").value || null,
        recipe: lines.map((l) => ({ ingredient_id: l.ingredient_id, qty: Number(l.qty), note: l.note || null })) };
      try {
        await api(item ? `/api/menu-items/${item.id}` : "/api/menu-items", { method: item ? "PUT" : "POST", json: body });
        closeModal(); toast("Saved"); await loadMenu(); setupMenu(sv);
      } catch (e) { m.querySelector("#merr").textContent = e.message; }
    };
  };
  document.getElementById("add").onclick = () => edit(null);
  sv.querySelectorAll("[data-e]").forEach((b) => b.addEventListener("click", () => edit(items.find((i) => i.id === Number(b.dataset.e)))));
}

async function setupIngredients(sv) {
  const [ings, sups] = await Promise.all([api("/api/ingredients"), can("purchasing") ? api("/api/suppliers") : []]);
  sv.innerHTML = `<div class="panel">
    <div class="row" style="margin-bottom:10px"><h2 style="margin:0">Stock items (ingredients & resale goods)</h2><div class="shrink"><button class="btn primary" id="add">+ Add item</button></div></div>
    <div class="small muted" style="margin-bottom:8px"><span class="st amber">Low</span> at or below the reorder level · <span class="st red">Critical</span> at or below the critical level (default ${esc(S.state.settings.critical_pct_of_reorder)}% of reorder level) or out of stock.</div>
    <div class="tablewrap"><table><thead><tr><th>Name</th><th>SKU</th><th>Unit</th><th class="num">Purchase cost</th><th class="num">Reorder at</th><th class="num">Critical at</th><th>Count</th><th></th></tr></thead><tbody>
    ${ings.map((i) => `<tr class="${i.active ? "" : "void"}"><td><b>${esc(i.name)}</b>${i.category ? ` <span class="small muted">${esc(i.category)}</span>` : ""}</td><td class="small">${esc(i.sku || "")}</td><td>${i.unit}</td>
      <td class="num">${money(i.cost_per_unit * big[i.unit][1])} / ${bigUnit(i.unit)}</td><td class="num">${fmtQty(i.par_level, i.unit)}</td><td class="num">${i.critical_level ? fmtQty(i.critical_level, i.unit) : "auto"}</td>
      <td>${i.count_daily ? `<span class="tag ok">daily</span>` : `<span class="tag grey">weekly</span>`}</td>
      <td><button class="btn" data-e="${i.id}">Edit</button></td></tr>`).join("")}</tbody></table></div></div>`;
  const edit = (it) => {
    const i = it || { name: "", unit: "g", cost_per_unit: 0, par_level: 0, critical_level: 0, count_daily: 1, active: 1, sku: "", barcode: "", category: "", supplier_id: null };
    const m = modal(`<h2>${it ? "Edit" : "New"} stock item</h2>
      <div class="row"><div><label>Name</label><input id="n" value="${esc(i.name)}" maxlength="80"></div>
        <div><label>Measured in</label><select id="u">${["g", "ml", "pcs"].map((u) => `<option value="${u}" ${i.unit === u ? "selected" : ""}>${{ g: "weight (kg / g)", ml: "volume (L / ml)", pcs: "pieces" }[u]}</option>`).join("")}</select></div></div>
      <div class="row"><div><label>Purchase cost per <span class="bu">${bigUnit(i.unit)}</span> (${esc(cur())})</label><input id="c" type="number" min="0" step="any" value="${+(i.cost_per_unit * big[i.unit][1]).toFixed(4)}"></div>
        <div><label>Reorder at (<span class="bu">${bigUnit(i.unit)}</span>)</label><input id="p" type="number" min="0" step="any" value="${toBig(i.par_level, i.unit)}"></div>
        <div><label>Critical at (<span class="bu">${bigUnit(i.unit)}</span>, 0 = auto)</label><input id="cr" type="number" min="0" step="any" value="${toBig(i.critical_level || 0, i.unit)}"></div></div>
      <div class="row"><div><label>SKU</label><input id="sk" value="${esc(i.sku || "")}" maxlength="40"></div><div><label>Barcode</label><input id="bc" value="${esc(i.barcode || "")}" maxlength="40"></div>
        <div><label>Category</label><input id="ca" value="${esc(i.category || "")}" maxlength="40"></div></div>
      <div class="row"><div><label>Counted at closing</label><select id="d"><option value="1">Every day (meat, rice, oil, drinks)</option><option value="0" ${i.count_daily ? "" : "selected"}>Weekly (spices, onions…)</option></select></div>
        <div><label>Main supplier</label><select id="sp"><option value="">—</option>${sups.map((s) => `<option value="${s.id}" ${s.id === i.supplier_id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></div>
        <div><label>Status</label><select id="a"><option value="1">Active</option><option value="0" ${i.active ? "" : "selected"}>Inactive / discontinued</option></select></div></div>
      <div class="err" id="ierr"></div>
      <div class="actions"><button class="btn" id="x">Cancel</button><button class="btn primary" id="s">Save</button></div>`, "wide");
    m.querySelector("#bc").addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
    m.querySelector("#u").onchange = () => m.querySelectorAll(".bu").forEach((s) => (s.textContent = bigUnit(m.querySelector("#u").value)));
    m.querySelector("#x").onclick = closeModal;
    m.querySelector("#s").onclick = async () => {
      const unit = m.querySelector("#u").value;
      const body = { name: m.querySelector("#n").value, unit, cost_per_unit: Number(m.querySelector("#c").value || 0) / big[unit][1],
        par_level: fromBig(m.querySelector("#p").value || 0, unit), critical_level: fromBig(m.querySelector("#cr").value || 0, unit),
        count_daily: m.querySelector("#d").value === "1", active: m.querySelector("#a").value === "1",
        sku: m.querySelector("#sk").value || null, barcode: m.querySelector("#bc").value || null, category: m.querySelector("#ca").value || null,
        supplier_id: m.querySelector("#sp").value ? Number(m.querySelector("#sp").value) : null };
      try { await api(it ? `/api/ingredients/${it.id}` : "/api/ingredients", { method: it ? "PUT" : "POST", json: body }); closeModal(); toast("Saved"); setupIngredients(sv); }
      catch (e) { m.querySelector("#ierr").textContent = e.message; }
    };
  };
  document.getElementById("add").onclick = () => edit(null);
  sv.querySelectorAll("[data-e]").forEach((b) => b.addEventListener("click", () => edit(ings.find((i) => i.id === Number(b.dataset.e)))));
}

async function setupExcel(sv) {
  sv.innerHTML = `<div class="panel"><h2>Menu catalogue (CSV)</h2>
    <p class="small">The full menu as sold on the POS: category, major group, name, option, price (what the customer pays), description, sale days.
      The City Food Court menu is in <code>menus/cfc_menu.csv</code>. Re-importing the same file changes nothing; price changes are logged.</p>
    <div class="row" style="max-width:760px"><div><input type="file" id="mf" accept=".csv"></div>
      <div class="shrink"><label style="margin:0"><input type="checkbox" id="mh" style="width:auto;min-height:0"> hide items not in the file</label></div>
      <div class="shrink"><button class="btn" id="mpv">Check file</button></div><div class="shrink"><button class="btn primary" id="mup" disabled>Import menu</button></div>
      ${can("data.export") ? `<div class="shrink"><button class="btn" id="mdl">Download current menu</button></div>` : ""}</div>
    <div class="err" id="merr2"></div><div id="mok"></div></div>
    <div class="panel"><h2>Recipe workbook</h2>
    <p>Download the current menu-driven recipe workbook. It includes existing menu IDs, variants, current recipes, blank ingredient rows, and the inventory reference dropdown list, with an Instructions sheet. Fill in the Recipes sheet, save it, then upload it for validation and preview. The workbook does not create menu or inventory items.</p>
    <div class="row" style="max-width:640px"><div class="shrink"><button class="btn primary" id="dl">Download Recipe Template</button></div>
      ${can("data.export") ? `<div class="shrink"><button class="btn" id="dls">Stock CSV</button></div>` : ""}</div>
    <h3 style="margin-top:20px">Import</h3>
    <div class="note">First choose the completed workbook and preview it. Menu IDs and inventory IDs/names are validated without creating duplicates. Nothing is saved until you approve the preview; if any row has a problem, no recipes change. Importing replaces only the listed menu items’ recipes.</div>
    <div class="row"><div><input type="file" id="f" accept=".xlsx,.csv" aria-label="Completed recipe workbook"></div><div class="shrink"><button class="btn" id="pv">Preview Recipe Import</button></div><div class="shrink"><button class="btn primary" id="up" disabled>Approve & Import Recipes</button></div></div>
    <div class="err" id="xerr"></div><div id="xok"></div></div>
    <div class="panel"><h2>Import past stock records</h2>
      <div class="info">A workbook can contain only the items recorded that day; it does not replace or deactivate the full stock-item list. Items omitted from a partial history file carry forward their latest known closing count.</div>
      <div id="recimp"></div></div>`;
  document.getElementById("dl").onclick = () => download("/api/excel", "cfc-recipes.xlsx");
  document.getElementById("mdl")?.addEventListener("click", () => download("/api/export/menu.csv", "menu.csv"));
  const sendMenu = async (preview) => {
    const f = document.getElementById("mf").files[0];
    document.getElementById("merr2").textContent = ""; document.getElementById("mok").innerHTML = "";
    if (!f) return (document.getElementById("merr2").textContent = "Choose the menu CSV first.");
    const fd = new FormData(); fd.append("file", f);
    try {
      const r = await api(`/api/import/menu?preview=${preview}&hide_missing=${document.getElementById("mh").checked}`, { method: "POST", body: fd });
      document.getElementById("mok").innerHTML = `<div class="info" style="margin-top:10px">${preview ? "File is OK. It would load" : "Menu imported."}
        ${r.rows} items in ${r.categories} categories: ${r.created} new, ${r.updated} updated, ${r.unchanged} unchanged.
        ${r.price_changes.length ? `<br><b>Price changes:</b> ${r.price_changes.map((p) => esc(`${p.item} ${p.old} → ${p.new}`)).join("; ")}` : ""}
        ${r.hidden_missing.length ? `<br><b>Hidden (not in file):</b> ${r.hidden_missing.map(esc).join(", ")}` : ""}
        ${r.hidden_items.length ? `<br><b>Hidden until priced:</b> ${r.hidden_items.map(esc).join(", ")}` : ""}
        ${r.flags.length ? `<br><b>To review:</b><br>${r.flags.map(esc).join("<br>")}` : ""}</div>`;
      document.getElementById("mup").disabled = !preview;
      if (!preview) await loadMenu();
    } catch (e) { document.getElementById("merr2").textContent = e.message; document.getElementById("mup").disabled = true; }
  };
  document.getElementById("mf").onchange = () => { document.getElementById("mup").disabled = true; };
  document.getElementById("mpv").onclick = () => sendMenu(true);
  document.getElementById("mup").onclick = () => sendMenu(false);
  document.getElementById("dls")?.addEventListener("click", () => download("/api/export/stock.csv", "stock.csv"));
  const send = async (preview) => {
    const f = document.getElementById("f").files[0];
    document.getElementById("xerr").textContent = ""; document.getElementById("xok").textContent = "";
    if (!f) return (document.getElementById("xerr").textContent = "Choose a file first.");
    const fd = new FormData(); fd.append("file", f);
    try {
      const r = await api("/api/excel" + (preview ? "?preview=true" : ""), { method: "POST", body: fd });
      document.getElementById("xok").innerHTML = `<div class="info" style="margin-top:10px">${preview ? "<b>Recipe import preview</b>" : "<b>Recipes imported and approved</b>"}<br>
        ${r.menu_items} menu items checked, ${r.recipe_lines} ingredient lines ${preview ? "proposed" : "saved"}.
        ${r.unconfigured_menu_items != null ? `<br>${r.unconfigured_menu_items} active menu item(s) will remain unconfigured and will not deduct stock.` : ""}
        ${r.changes?.length ? `<br><b>Recipe changes:</b> ${r.changes.length} menu item recipe(s) will change.` : ""}
        ${r.ingredients ? `<br>${r.ingredients} inventory items (${r.new_ingredients} new, ${r.updated} updated).` : ""}
        ${r.changes?.length && r.ingredients ? `<br><b>Changes to existing prices/costs:</b> ${r.changes.map((c) => esc(`${c.menu_item || c.ingredient}: ${c.field} ${c.old} → ${c.new}`)).join("; ")}` : ""}</div>`;
      document.getElementById("up").disabled = !preview;
      if (!preview) { await loadMenu(); await refreshState(); }
    } catch (e) { document.getElementById("xerr").textContent = e.message; document.getElementById("up").disabled = true; }
  };
  document.getElementById("f").onchange = () => { document.getElementById("up").disabled = true; };
  document.getElementById("pv").onclick = () => send(true);
  document.getElementById("up").onclick = () => send(false);
  recordsImporter(document.getElementById("recimp"), { openDay: false });
}

/**
 * Past stock records (this month so far, or any earlier period) in whatever layout they were kept:
 * CFC's workbook with one sheet per day, or one table (CSV / Excel) with a date column.
 * Units come from the file, from matching stock items or from the numbers themselves; only items
 * that can't be told apart are asked about. Optionally opens today with the last closing carried over.
 */
function recordsImporter(box, { openDay }) {
  const units = ["", "kg", "g", "L", "ml", "pcs"];
  box.innerHTML = `<p class="small muted" style="margin-top:0">Excel or CSV. Either one sheet per day with opening, additions and closing columns,
      or one table with a date column (date, item, opening, received, closing, sales, waste, unit, unit cost, note; most column names are recognised).
      Include only the items with recorded movements or counts; omitted items are not deleted from stock and keep their latest known closing count. A blank opening is taken from the item's previous closing. The file itself is never changed.</p>
    <div class="dropzone"><div class="row"><div><input type="file" id="ri-f" accept=".xlsx,.csv" aria-label="Records file"></div>
      <div class="shrink"><label>Month (only if dates have no month)</label><input id="ri-m" type="month" style="width:170px"></div>
      <div class="shrink"><button class="btn" id="ri-a">Read file</button></div></div></div>
    <div class="err" id="ri-e"></div><div id="ri-o"></div>`;
  const $ = (id) => box.querySelector("#" + id);
  const qs = () => { const v = $("ri-m").value; return v ? `&year=${Number(v.slice(0, 4))}&month=${Number(v.slice(5, 7))}` : ""; };
  $("ri-a").onclick = async () => {
    const f = $("ri-f").files[0];
    $("ri-e").textContent = ""; $("ri-o").innerHTML = "";
    if (!f) return ($("ri-e").textContent = "Choose the file first.");
    const fd = new FormData(); fd.append("file", f);
    let r;
    try { r = await api("/api/import/stock-workbook?auto_units=true" + qs(), { method: "POST", body: fd }); } catch (e) { return ($("ri-e").textContent = e.message); }
    const errors = r.issues.filter((i) => i.level === "error");
    const warns = r.issues.filter((i) => i.level === "warning");
    const ask = r.items.filter((i) => !i.resolved_unit);
    const blocked = errors.length || r.already_imported || !r.first_date || r.conflict_date || r.open_day_exists;
    const why = r.already_imported ? `This exact file was already imported on ${esc(r.already_imported)}.`
      : r.conflict_date ? `The system already has records from ${esc(r.conflict_date)}, so earlier days can't be added in front of them.`
      : r.open_day_exists ? "A day is open. Close it first, then import." : !r.first_date ? "No dated rows were found." : "";
    $("ri-o").innerHTML = `
      <div class="info" style="margin-top:12px"><b>${r.sheets.length} day${r.sheets.length === 1 ? "" : "s"}</b>
        ${r.first_date ? `from ${esc(r.first_date)} to ${esc(r.last_date)}` : ""} · <b>${r.items.length}</b> items ·
        ${r.format === "table" ? "one table" : "one sheet per day"}
        ${errors.length ? ` · <span class="tag bad">${errors.length} to fix</span>` : ""}${warns.length ? ` · <span class="tag warn">${warns.length} to review</span>` : ""}</div>
      ${why ? `<div class="note">${why}</div>` : ""}
      ${errors.length ? `<h3>Fix these in the file, then read it again</h3><div class="tablewrap" style="max-height:260px;overflow:auto"><table><tbody>
        ${errors.map((i) => `<tr><td>${esc(i.sheet || "")}</td><td>${esc(i.item || "")}</td><td class="small">${esc(i.message)}</td></tr>`).join("")}</tbody></table></div>` : ""}
      ${ask.length ? `<h3>Which unit is each of these counted in?</h3><div class="small muted" style="margin-bottom:6px">Everything else was recognised automatically.</div>
        <div class="tablewrap"><table><tbody>${ask.map((i) => `<tr><td><b>${esc(i.item)}</b></td><td style="width:160px"><select data-ru="${esc(i.key)}" aria-label="Unit for ${esc(i.item)}">${units.map((u) => `<option value="${u}">${u || "choose"}</option>`).join("")}</select></td></tr>`).join("")}</tbody></table></div>` : ""}
      <details style="margin-top:10px"><summary class="small">Units used for each item</summary><div class="tablewrap"><table><thead><tr><th>Item</th><th>Unit</th><th>From</th><th>Stock item</th></tr></thead><tbody>
        ${r.items.map((i) => `<tr><td>${esc(i.item)}</td><td>${esc(i.resolved_unit || "—")}</td><td class="small muted">${{ file: "unit column", existing: "existing item", suggested: "the numbers and name", chosen: "your choice" }[i.unit_source] || "needs a choice"}</td>
          <td class="small">${i.existing ? esc(i.existing.name) : "new"}</td></tr>`).join("")}</tbody></table></div></details>
      ${warns.length ? `<details style="margin-top:8px"><summary class="small">${warns.length} findings to review (imported as recorded)</summary><div class="tablewrap" style="max-height:300px;overflow:auto"><table><tbody>
        ${warns.map((i) => `<tr><td>${esc(i.sheet || "")}</td><td>${esc(i.item || "")}</td><td class="small">${esc(i.message)}</td></tr>`).join("")}</tbody></table></div></details>` : ""}
      <div class="err" id="ri-ce"></div>
      <div style="margin-top:12px"><button class="btn primary" id="ri-c" ${blocked ? "disabled" : ""}>${openDay ? "Import and open today" : "Import records"}</button></div>`;
    $("ri-c")?.addEventListener("click", async (e) => {
      const mapping = {}; const missing = [];
      box.querySelectorAll("[data-ru]").forEach((sel) => { if (sel.value) mapping[sel.dataset.ru] = { unit: sel.value }; else missing.push(sel.dataset.ru); });
      if (missing.length) return ($("ri-ce").textContent = "Choose a unit for: " + missing.join(", "));
      const fd2 = new FormData(); fd2.append("file", f); fd2.append("mapping", JSON.stringify(mapping));
      e.target.disabled = true;
      try {
        const res = await api(`/api/import/stock-workbook?commit=true&auto_units=true${openDay ? "&open_day=true" : ""}` + qs(), { method: "POST", body: fd2 });
        await refreshState();
        toast(`Imported ${res.days} days of records` + (res.opened_day ? `; ${res.opened_day.business_date} is open` : ""));
        if (openDay) { S.view = "dash"; render(); return; }
        $("ri-o").innerHTML = `<div class="info" style="margin-top:12px">Imported ${res.days} days, ${res.lines} stock lines.
          ${res.new_ingredients.length ? `New stock items: ${res.new_ingredients.map(esc).join(", ")}.` : ""}
          ${res.costs_set.length ? ` Purchase costs taken from the file for ${res.costs_set.length} items.` : ""}</div>`;
      } catch (x) { $("ri-ce").textContent = x.message; e.target.disabled = false; }
    });
  };
}

async function setupStaff(sv) {
  const staff = await api("/api/staff");
  const ROLE = { cashier: "Cashier", stock_controller: "Stock controller", manager: "Manager", admin: "Admin" };
  sv.innerHTML = `<div class="panel">
    <div class="row" style="margin-bottom:10px"><h2 style="margin:0">Staff</h2><div class="shrink"><button class="btn primary" id="add">+ Add staff</button></div></div>
    <div class="info"><b>Cashier</b>: sell, cash shift, record waste, see stock. <b>Stock controller</b>: suppliers, purchase orders, receive goods, waste (no selling).
      <b>Manager</b>: everything above plus open/close day, voids, refunds, discounts, adjustments, menu & prices, reports, imports. <b>Admin</b>: also staff, settings, audit log, licence.
      New or reset PINs must be changed by the person at their next login.</div>
    <table><thead><tr><th>Name</th><th>Role</th><th>Status</th><th></th></tr></thead><tbody>
    ${staff.map((s) => `<tr class="${s.active ? "" : "void"}"><td>${esc(s.name)}${s.email ? `<div class="muted small">${esc(s.email)}</div>` : ""}</td><td>${esc(ROLE[s.role] || s.role)}</td><td>${s.active ? "active" : "disabled"}${s.must_change_pin ? ` <span class="tag warn">PIN change pending</span>` : ""}</td><td><button class="btn" data-e="${s.id}">Edit</button></td></tr>`).join("")}
    </tbody></table></div>`;
  const edit = (st) => {
    const s = st || { name: "", role: "cashier", active: 1 };
    const m = modal(`<h2>${st ? "Edit" : "New"} staff</h2>
      <label>Name</label><input id="n" value="${esc(s.name)}" maxlength="60">
      <label>${st ? "Reset PIN (leave blank to keep)" : "Temporary PIN (4–6 digits)"}</label><input id="p" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password">
      <div class="row"><div><label>Role</label><select id="r">${Object.entries(ROLE).map(([k, v]) => `<option value="${k}" ${s.role === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>
        <div><label>Status</label><select id="a"><option value="1">Active</option><option value="0" ${s.active ? "" : "selected"}>Disabled</option></select></div></div>
      <label>Website login e-mail (optional)</label><input id="em" type="email" maxlength="120" value="${esc(s.email || "")}" placeholder="for the website dashboard">
      <div class="err" id="serr"></div>
      <div class="actions"><button class="btn" id="x">Cancel</button><button class="btn primary" id="s">Save</button></div>`);
    m.querySelector("#x").onclick = closeModal;
    m.querySelector("#s").onclick = async () => {
      const body = { name: m.querySelector("#n").value, pin: m.querySelector("#p").value, role: m.querySelector("#r").value, active: m.querySelector("#a").value === "1",
        email: m.querySelector("#em").value.trim() };
      try { await api(st ? `/api/staff/${st.id}` : "/api/staff", { method: st ? "PUT" : "POST", json: body }); closeModal(); toast("Saved"); setupStaff(sv); }
      catch (e) { m.querySelector("#serr").textContent = e.message; }
    };
  };
  document.getElementById("add").onclick = () => edit(null);
  sv.querySelectorAll("[data-e]").forEach((b) => b.addEventListener("click", () => edit(staff.find((x) => x.id === Number(b.dataset.e)))));
}

async function setupSettings(sv) {
  const s = S.state.settings;
  const sel = (id, opts, v) => `<select id="${id}">${opts.map(([k, l]) => `<option value="${k}" ${String(v) === k ? "selected" : ""}>${l}</option>`).join("")}</select>`;
  sv.innerHTML = `<div class="panel" style="max-width:760px"><h2>Settings</h2>
    <h3>Business & receipts</h3>
    <div class="row"><div><label>Business name</label><input id="bn" value="${esc(s.business_name)}" maxlength="80"></div><div><label>Address / town</label><input id="ba" value="${esc(s.business_address)}" maxlength="120"></div></div>
    <div class="row"><div><label>Phone on receipts</label><input id="bph" value="${esc(s.business_phone || "")}" maxlength="30"></div>
      <div><label>WhatsApp reports &amp; purchases</label><input id="nph" value="${esc(s.notification_phone || "")}" maxlength="30" placeholder="0759795356"></div></div>
    <div class="small muted">WhatsApp opens a message draft addressed here; a staff member must review it and tap Send.</div>
    <div class="row"><div><label>KRA PIN on receipts (optional)</label><input id="bp" value="${esc(s.business_pin)}" maxlength="20"></div><div><label>Receipt footer</label><input id="rf" value="${esc(s.receipt_footer)}" maxlength="200"></div></div>
    <h3 style="margin-top:16px">Tax</h3>
    <div class="note">Set this only after confirming the business's VAT position with its accountant. These receipts are not KRA eTIMS fiscal receipts.</div>
    <div class="row"><div><label>Tax rate % (0 = off)</label><input id="tr" type="number" min="0" max="50" step="0.01" value="${esc(s.tax_rate_pct)}"></div>
      <div><label>Menu prices…</label>${sel("ti", [["1", "include tax"], ["0", "exclude tax (added at checkout)"]], s.tax_inclusive)}</div>
      <div><label>Tax label</label><input id="tl" value="${esc(s.tax_label)}" maxlength="12"></div></div>
    <h3 style="margin-top:16px">Selling & cash</h3>
    <div class="row"><div><label>Cashier may discount up to % without a manager</label><input id="md" type="number" min="0" max="100" step="1" value="${esc(s.cashier_max_discount_pct)}"></div>
      <div><label>Cash shift before selling</label>${sel("rs", [["1", "required"], ["0", "optional"]], s.require_shift)}</div>
      <div><label>Log out after idle (minutes)</label><input id="si" type="number" min="5" max="1440" value="${esc(s.session_idle_minutes)}"></div></div>
    <h3 style="margin-top:16px">Reporting</h3>
    <div class="row"><div><label>Order types (comma separated)</label><input id="ot" value="${esc(s.order_types)}" maxlength="200"></div>
      <div><label>Ask for guest count at payment</label>${sel("ag", [["0", "no"], ["1", "yes (optional field)"]], s.ask_guests)}</div></div>
    <label>Serving periods (Name=HH:MM-HH:MM; separated by ;)</label><input id="sp" value="${esc(s.serving_periods)}" maxlength="300" placeholder="Breakfast=05:00-11:00;Lunch=11:00-16:00;Dinner=16:00-05:00">
    <h3 style="margin-top:16px">Stock</h3>
    <div class="row"><div><label>Closing tolerance (%)</label><input id="tp" type="number" step="0.5" min="0" max="20" value="${esc(s.variance_tolerance_pct)}"></div>
      <div><label>Critical = % of reorder level (if no own level)</label><input id="cp" type="number" min="0" max="100" value="${esc(s.critical_pct_of_reorder)}"></div>
      <div><label>Reorder suggestion covers (days)</label><input id="rc" type="number" min="0" max="60" value="${esc(s.reorder_cover_days)}"></div></div>
    <div class="row"><div><label>Opening the day</label>${sel("ao", [["0", "A manager opens each day"], ["1", "Opens automatically with the first stock entry"]], s.auto_open_day || "0")}</div></div>
    <div class="row"><div><label>Purchase cost updates when goods are received</label>${sel("cm", [["manual", "Only an item's first purchase price; after that I set costs"], ["last_purchase", "Use the last purchase cost"], ["weighted_average", "Weighted average cost"]], s.cost_method)}</div></div>
    <div class="err" id="serr"></div>
    <div style="margin-top:14px"><button class="btn primary" id="s">Save settings</button></div></div>`;
  document.getElementById("s").onclick = async () => {
    const v = (id) => document.getElementById(id).value;
    try {
      await api("/api/settings", { method: "PUT", json: {
        business_name: v("bn"), business_address: v("ba"), business_pin: v("bp"), receipt_footer: v("rf"), business_phone: v("bph"),
        notification_phone: v("nph"),
        variance_tolerance_pct: Number(v("tp")), tax_rate_pct: Number(v("tr") || 0), tax_inclusive: v("ti") === "1", tax_label: v("tl") || "VAT",
        cashier_max_discount_pct: Number(v("md") || 0), critical_pct_of_reorder: Number(v("cp") || 0), reorder_cover_days: Number(v("rc") || 0),
        cost_method: v("cm"), require_shift: v("rs") === "1", session_idle_minutes: Number(v("si") || 720),
        order_types: v("ot"), ask_guests: v("ag") === "1", serving_periods: v("sp"), auto_open_day: v("ao") === "1" } });
      await refreshState(); toast("Saved"); render();
    } catch (e) { document.getElementById("serr").textContent = e.message; }
  };
}

async function setupAudit(sv) {
  sv.innerHTML = `<div class="panel"><div class="row" style="max-width:520px;margin-bottom:10px"><div><input id="af" placeholder="Filter by action, e.g. order.refund, staff, settings"></div><div class="shrink"><button class="btn" id="ag">Filter</button></div></div><div id="al" class="tablewrap"></div></div>`;
  const go = async () => {
    const rows = await api("/api/audit?limit=500" + (document.getElementById("af").value ? "&action=" + encodeURIComponent(document.getElementById("af").value) : "")).catch(fail);
    if (!rows) return;
    document.getElementById("al").innerHTML = `<table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th><th>IP</th></tr></thead><tbody>
      ${rows.map((a) => `<tr><td class="small">${esc(a.at)}</td><td>${esc(a.staff || "—")}</td><td><span class="tag grey">${esc(a.action)}</span></td>
        <td class="small" style="max-width:520px;word-break:break-word">${esc(a.details || "")}</td><td class="small muted">${esc(a.ip || "")}</td></tr>`).join("")}</tbody></table>`;
  };
  document.getElementById("ag").onclick = go;
  go();
}

async function setupLicence(sv) {
  const l = await api("/api/licence");
  const STC = { valid: "green", grace: "amber", expired: "red", revoked: "red", invalid: "red", unlicensed: "grey", wrong_server: "red" };
  sv.innerHTML = `<div class="panel" style="max-width:860px"><h2>Licence</h2>
    <div class="${l.enforced ? "info" : "note"}">Mode: <b>${l.enforced ? "ENFORCED (production)" : "Development — licence is checked and shown but never blocks anything"}</b>.
      ${l.enforced ? "" : "Production enforcement is switched on only by the vendor with the CFC_LICENCE_MODE=enforce server setting."}</div>
    <table><tbody>
      <tr><td>Status</td><td><span class="st ${STC[l.state] || "grey"}">${esc(l.state)}</span> ${esc(l.message || "")}</td></tr>
      ${l.customer ? `<tr><td>Licensed to</td><td>${esc(l.customer)} · plan ${esc(l.plan || "")} · id ${esc(l.lid)}</td></tr>
      <tr><td>Expires</td><td>${esc(l.expires)}${l.days_left != null ? ` (${l.days_left} days)` : ""} · grace ${esc(l.grace_days)} days</td></tr>
      <tr><td>Selling devices</td><td>${esc(l.terminals)} used of ${esc(l.max_devices || "unlimited")}</td></tr>` : ""}
      <tr><td>This server's id</td><td><code>${esc(l.server_id)}</code></td></tr>
      ${l.dev_key ? `<tr><td>Public key</td><td class="small">development test key (production key not installed)</td></tr>` : ""}
    </tbody></table>
    <label>Install or renew licence key</label><textarea id="lk" rows="3" spellcheck="false"></textarea>
    <div class="row" style="margin-top:8px"><div class="shrink"><button class="btn primary" id="li">Install licence</button></div><div class="shrink"><button class="btn" id="lr">Apply revocation list</button></div></div>
    <div class="err" id="lerr"></div>
    <h3 style="margin-top:18px">Devices</h3>
    <div class="small muted">Every till/tablet/PC that has used this server. Only devices that have made a sale count towards the licence.</div>
    <table><thead><tr><th>Device</th><th>Label</th><th>Last seen</th><th>Browser</th><th></th></tr></thead><tbody>
      ${l.devices.map((d) => `<tr class="${d.active ? "" : "void"}"><td class="small"><code>${esc(d.id)}</code>${d.id === terminalId() ? " (this device)" : ""}</td><td>${esc(d.label || "")}</td>
        <td class="small">${esc(d.last_seen)}</td><td class="small muted">${esc((d.user_agent || "").slice(0, 60))}</td>
        <td><button class="btn" data-dl="${esc(d.id)}" data-a="${d.active ? 0 : 1}" data-label="${esc(d.label || "")}">${d.active ? "Deactivate" : "Activate"}</button></td></tr>`).join("")}
    </tbody></table></div>`;
  const send = async (path) => {
    try { await api(path, { method: "POST", json: { token: document.getElementById("lk").value.trim() } }); toast("Done"); await refreshState(); setupLicence(sv); }
    catch (e) { document.getElementById("lerr").textContent = e.message; }
  };
  document.getElementById("li").onclick = () => send("/api/licence");
  document.getElementById("lr").onclick = () => send("/api/licence/revocations");
  sv.querySelectorAll("[data-dl]").forEach((b) => b.addEventListener("click", async () => {
    const label = prompt("Label for this device (e.g. Till 1)", b.dataset.label) ?? b.dataset.label;
    try { await api("/api/devices/" + encodeURIComponent(b.dataset.dl), { method: "PUT", json: { label, active: b.dataset.a === "1" } }); setupLicence(sv); } catch (e) { fail(e); }
  }));
}

boot();
