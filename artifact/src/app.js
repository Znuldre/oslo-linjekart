/* Oslo linjekart, artefaktutgaven. Ren JavaScript uten avhengigheter.
   Statiske data hentes fra artefaktens egne filer. Sanntid hentes gjennom Entur-koblingen når visningen har den. */
(() => {
"use strict";

const B = window.OL_BUILD && typeof window.OL_BUILD === "object"
  ? window.OL_BUILD
  : { i18n: { nb: {}, en: {} }, meta: { schematic: [2300, 1560], geo: [2300, 1700], built: "" } };
const SITE = "https://znuldre.github.io/oslo-linjekart";
const ENTUR = "Entur MCP";
const HUB_ID = "NSR:StopPlace:58366"; // Jernbanetorget: alle elleve linjene går her
const WALK_MIN = 200, WALK_MAX = 1200, WALK_STEP = 100;
const SVG_NS = "http://www.w3.org/2000/svg";

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* uten lagring */ } },
};
const clampWalk = (v) => (Number.isFinite(v) ? Math.min(WALK_MAX, Math.max(WALK_MIN, Math.round(v / WALK_STEP) * WALK_STEP)) : WALK_MAX);

const state = {
  lang: ["nb", "en"].includes(store.get("ol-lang", "")) ? store.get("ol-lang", "nb") : ((navigator.language || "nb").toLowerCase().startsWith("en") ? "en" : "nb"),
  view: store.get("ol-view", "schematic") === "geo" ? "geo" : "schematic",
  active: null,      // Set med linjekoder som vises
  selected: null,    // stasjonsindeks valgt i kartet
  maxWalk: clampWalk(Number(store.get("ol-walk", WALK_MAX))),
  mcp: undefined,    // undefined = avventer, null = ikke tilgjengelig, ellers navnerommet
  hub: null, hubAt: null, hubError: null,
};
let D = null;        // { lines, stations, pois, line: Map, bySlug: Map, order: [] }
let current = null;  // aktiv visning: { el, destroy }
let stopHub = null;

/* ---------- små hjelpere ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
function setProps(el, props) {
  if (!props) return;
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "text") el.textContent = String(v);
    else if (k === "style" && typeof v === "object") { for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, sv); }
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
}
function addKids(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k.nodeType ? k : document.createTextNode(String(k)));
  }
}
function h(tag, props, ...kids) { const el = document.createElement(tag); setProps(el, props); addKids(el, kids); return el; }
function s(tag, props, ...kids) { const el = document.createElementNS(SVG_NS, tag); setProps(el, props); addKids(el, kids); return el; }

function t(key, vars) {
  let str = (B.i18n[state.lang] && B.i18n[state.lang][key]) ?? B.i18n.nb[key] ?? key;
  if (vars) for (const k of Object.keys(vars)) str = str.split(`{${k}}`).join(String(vars[k]));
  return str;
}
const pick = (o) => (!o ? "" : state.lang === "en" ? (o.en || o.nb || "") : (o.nb || o.en || ""));
const locale = () => (state.lang === "nb" ? "nb-NO" : "en-GB");
function fmtTime(v) { const d = new Date(v); return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" }); }
const mins = (sec) => Math.max(1, Math.round(sec / 60));
const sortCodes = (codes) => [...codes].sort((a, b) => D.order.indexOf(a) - D.order.indexOf(b));
const modeOf = (code) => (D.line.get(code) ? D.line.get(code).mode : null);

const bus = { live: new Set(), hub: new Set() };
const on = (e, f) => { bus[e].add(f); return () => bus[e].delete(f); };
const emit = (e) => { for (const f of [...bus[e]]) { try { f(); } catch (err) { console.error(err); } } };

function badge(code, size) {
  const l = D.line.get(code);
  const el = h("span", { class: `badge${size ? " " + size : ""}`, text: code });
  if (l) { el.style.background = l.colour; el.style.color = l.text; }
  else { el.style.background = "var(--other)"; el.style.color = "#fff"; }
  return el;
}
const badges = (codes, size) => h("span", { class: "badges" }, sortCodes(codes).map((c) => badge(c, size)));

const ICONS = {
  metro: ["circle", "M6 6h8v2.2h-2.9V15H8.9V8.2H6Z"],
  tram: ["rect", "M9 4.4h2v1.3h1.6a1.3 1.3 0 0 1 1.3 1.3v5.2a1.3 1.3 0 0 1-1.3 1.3H7.4a1.3 1.3 0 0 1-1.3-1.3V7a1.3 1.3 0 0 1 1.3-1.3H9Zm-1.5 2.8v2.5h5V7.2ZM8 14.3h4l.8 1.3H7.2Z"],
  bus: ["rect", "M6 6.8a1.3 1.3 0 0 1 1.3-1.3h5.4A1.3 1.3 0 0 1 14 6.8v6a1.3 1.3 0 0 1-.7 1.1v.9h-1.5v-.7H8.2v.7H6.7v-.9a1.3 1.3 0 0 1-.7-1.1Zm1.4.4v2.9h5.2V7.2Zm.7 5.5a.8.8 0 1 0 0-1.6.8.8 0 0 0 0 1.6Zm3.8 0a.8.8 0 1 0 0-1.6.8.8 0 0 0 0 1.6Z"],
  rail: ["rect", "M7.4 5h5.2A1.4 1.4 0 0 1 14 6.4v5.4a1.4 1.4 0 0 1-1.4 1.4l1.2 1.8h-1.6l-.8-1.2H8.6l-.8 1.2H6.2l1.2-1.8A1.4 1.4 0 0 1 6 11.8V6.4A1.4 1.4 0 0 1 7.4 5Zm0 1.7v3h5.2v-3Zm.9 5.3a.8.8 0 1 0 0-1.6.8.8 0 0 0 0 1.6Zm3.4 0a.8.8 0 1 0 0-1.6.8.8 0 0 0 0 1.6Z"],
  water: ["rect", "M7 10.4V8.1h2.4V6.4h1.2v1.7H13v2.3l1.2.6-1.1 2.6H6.9L5.8 11Zm-1.5 5c1 0 1.4-.7 2.3-.7s1.3.7 2.2.7 1.3-.7 2.2-.7 1.3.7 2.3.7v-1.3c-1 0-1.4-.7-2.3-.7s-1.3.7-2.2.7-1.3-.7-2.2-.7-1.3.7-2.3.7Z"],
  coach: ["rect", "M6 6.8a1.3 1.3 0 0 1 1.3-1.3h5.4A1.3 1.3 0 0 1 14 6.8v6a1.3 1.3 0 0 1-.7 1.1v.9h-1.5v-.7H8.2v.7H6.7v-.9a1.3 1.3 0 0 1-.7-1.1Zm1.4.4v2.9h5.2V7.2Z"],
  other: ["rect", "M10 6.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7Z"],
};
function modeIcon(mode, size = 20) {
  const [shape, d] = ICONS[mode] || ICONS.other;
  const colour = `var(--${ICONS[mode] ? mode : "other"})`;
  const base = shape === "circle" ? s("circle", { cx: 10, cy: 10, r: 9.5, fill: colour }) : s("rect", { x: 0.5, y: 0.5, width: 19, height: 19, rx: 4.5, fill: colour });
  const svg = s("svg", { width: size, height: size, viewBox: "0 0 20 20", role: "img", "aria-label": t(`mode.${mode}`) }, base, s("path", { d, fill: "#fff" }));
  return h("span", { class: "mi", title: t(`mode.${mode}`) }, svg);
}

/* ---------- sanntid gjennom Entur-koblingen ---------- */
const DENIALS = new Set(["needs_reauth", "server_not_connected", "selection_required", "server_not_found", "blocked_by_policy", "approval_required", "not_in_manifest", "held_export", "not_granted", "consent_required", "capability_disabled", "capability_removed", "user_changed"]);

/** Hva som gikk galt, og hva den som ser på kan gjøre med det. */
function problem(err) {
  const c = err && err.code;
  if (c === "needs_reauth") return { text: t("live.reauth"), tone: "warn" };
  if (c === "server_not_connected" || c === "selection_required" || c === "server_not_found") return { text: t("live.notConnected"), tone: "warn", site: true };
  if (c === "approval_required" || c === "consent_required") return { text: t("live.approval"), retry: true };
  if (c === "held_export" && err.message) return { text: String(err.message), site: true };
  if (["not_in_manifest", "blocked_by_policy", "held_export", "not_granted", "capability_disabled", "capability_removed", "self_only", "user_changed"].includes(c)) return { text: t("live.notAllowed"), site: true };
  if (c === "tool_error") return { text: t("live.toolError"), detail: err.message ? String(err.message).slice(0, 200) : "", retry: true, tone: "bad" };
  if (c === "server_unavailable" || c === "rate_limited" || (err && err.retryable)) return { text: t("live.down"), retry: true, transient: true };
  return { text: t("live.unknown"), retry: true };
}

function situationText(sit) {
  const list = Array.isArray(sit && sit.summary) ? sit.summary.filter((v) => v && typeof v.value === "string" && v.value.trim()) : [];
  if (!list.length) return null;
  const byLang = (codes) => list.find((v) => typeof v.language === "string" && codes.includes(v.language.toLowerCase()));
  let nb = byLang(["no", "nb", "nob", "nor"]);
  let en = byLang(["en", "eng"]);
  if (!nb && !en && list.every((v) => !v.language)) { // uten språkmerking kommer tekstene som nynorsk, bokmål, engelsk
    if (list.length >= 3) { nb = list[1]; en = list[2]; } else if (list.length === 2) { nb = list[0]; en = list[1]; }
  }
  nb = nb || list[0];
  return { nb: nb.value.trim(), en: (en || nb).value.trim() };
}

function parseDepartures(result) {
  const p = result && result.payload;
  const sp = p && typeof p === "object" ? p.stopPlace : null;
  const raw = sp && Array.isArray(sp.departures) ? sp.departures : [];
  const out = [];
  for (const d of raw) {
    const sj = d && d.serviceJourney;
    const line = sj && sj.line;
    const when = d && (d.expectedDepartureTime || d.aimedDepartureTime);
    if (!line || line.publicCode == null || !when || Number.isNaN(new Date(when).getTime())) continue;
    out.push({
      code: String(line.publicCode),
      mode: String(line.transportMode || sj.transportMode || ""),
      front: String((d.destinationDisplay && d.destinationDisplay.frontText) || ""),
      when,
      realtime: d.realtime === true,
      cancelled: d.cancellation === true,
      platform: d.quay && d.quay.publicCode != null ? String(d.quay.publicCode) : "",
      notices: (Array.isArray(d.situations) ? d.situations : []).map(situationText).filter(Boolean),
    });
  }
  out.sort((a, b) => new Date(a.when) - new Date(b.when));
  return out;
}

/** Samler meldinger fra avganger: én post per tekst, med linjene den gjelder. */
function collectNotices(deps, onlyCodes) {
  const map = new Map();
  for (const d of deps || []) {
    if (onlyCodes && !onlyCodes.includes(d.code)) continue;
    for (const n of d.notices) {
      const cur = map.get(n.nb) || { nb: n.nb, en: n.en, codes: new Set() };
      cur.codes.add(d.code);
      map.set(n.nb, cur);
    }
  }
  return [...map.values()].map((n) => ({ nb: n.nb, en: n.en, codes: sortCodes(n.codes) }));
}
function mergeNotices(...lists) {
  const map = new Map();
  for (const list of lists) for (const n of list) {
    const cur = map.get(n.nb) || { nb: n.nb, en: n.en, codes: new Set() };
    n.codes.forEach((c) => cur.codes.add(c));
    map.set(n.nb, cur);
  }
  return [...map.values()].map((n) => ({ nb: n.nb, en: n.en, codes: sortCodes(n.codes) }));
}
const hubNotices = (codes) => (state.hub ? collectNotices(state.hub, codes) : []);
function noticeList(items) {
  return h("ul", { class: "notices" }, items.map((n) => h("li", null, n.codes.length ? badges(n.codes, "sm") : null, h("span", { text: pick(n) }))));
}

function startHubWatch() {
  if (!state.mcp || stopHub) return;
  const input = { stop: HUB_ID, language: "nb", numberOfDepartures: 50, timeRangeMinutes: 60, transportModes: ["metro", "tram"] };
  stopHub = state.mcp.watchTool(ENTUR, "departures", input, (ev) => {
    if (ev.type === "data") {
      state.hub = parseDepartures(ev.result);
      state.hubAt = (ev.result.cache && ev.result.cache.storedAt) || Date.now();
      state.hubError = null;
    } else {
      state.hubError = ev.error;
      if (DENIALS.has(ev.error && ev.error.code)) { state.hub = null; state.hubAt = null; }
    }
    emit("hub");
  }, { refetchInterval: 60000 });
}

async function initLive() {
  let mcp = null;
  try { mcp = window.claude && typeof window.claude.use === "function" ? await window.claude.use("mcp") : null; } catch { mcp = null; }
  state.mcp = mcp || null;
  emit("live");
  startHubWatch();
}

const siteLink = (st) => h("a", { href: st ? `${SITE}/${state.lang}/stopp/${st.slug}/` : `${SITE}/${state.lang}/`, target: "_blank", rel: "noopener", text: `${t(st ? "live.openSite" : "live.openSiteMap")} ↗` });

/* ---------- kartet ---------- */
const tierOf = (st) => (st.kind === "terminus" || st.lines.length >= 8 ? 0 : st.lines.length > 1 ? 1 : 2);

function createMap(host, opt = {}) {
  const compact = !!opt.compact;
  let view = compact ? "schematic" : state.view;
  const extent = (v) => { const [w, hgt] = v === "geo" ? B.meta.geo : B.meta.schematic; return { x: 0, y: 0, w, h: hgt }; };
  let full = extent(view);
  let vb = { ...full };
  let selected = null;

  const svg = s("svg", { class: "map-svg", role: "group", "aria-label": t("nav.map") });
  const hit = s("rect", { fill: "transparent" });
  const gCasing = s("g", { class: "map-casing", fill: "none" });
  const gLines = s("g", { class: "map-lines", fill: "none" });
  const halo = s("circle", { class: "map-halo", r: 0 });
  const gNodes = s("g", { class: "map-nodes" });
  svg.append(hit, gCasing, gLines, halo, gNodes);

  const paths = new Map();
  for (const l of D.lines) {
    const c = s("path");
    const p = s("path", { stroke: l.colour });
    gCasing.append(c);
    gLines.append(p);
    paths.set(l.code, { c, p });
  }

  let suppress = false;
  let lastScale = 0;
  const nodes = D.stations.map((st) => {
    const single = st.lines.length === 1;
    const a = s("a", { class: `node t${tierOf(st)}`, href: `#stopp-${st.slug}`, "aria-label": `${st.name}: ${t("station.lines").toLowerCase()} ${st.lines.join(", ")}`, tabindex: compact ? -1 : 0 });
    const dot = s("circle", { class: "dot", r: st.r, fill: "var(--map-node)", stroke: single ? D.line.get(st.lines[0]).colour : "var(--map-ink)", "stroke-width": single ? 2.4 : 3 });
    const core = single ? null : s("circle", { r: Math.max(1.5, st.r - 3.6), fill: "var(--map-ink)" });
    const lbl = s("text", { class: "lbl", text: st.name });
    // Usynlig treffflate som holder seg fingervennlig også når kartet er zoomet helt ut
    const hitc = s("circle", { fill: "transparent", r: st.r + 2 });
    a.append(hitc, dot);
    if (core) a.append(core);
    a.append(lbl);
    if (!compact) {
      a.addEventListener("click", (e) => { e.preventDefault(); if (!suppress && opt.onSelect) opt.onSelect(st.i); });
    }
    gNodes.append(a);
    return { st, a, hitc, dot, core, lbl };
  });

  function place() {
    const geo = view === "geo";
    svg.setAttribute("data-view", view);
    for (const n of nodes) {
      const x = geo ? n.st.gx : n.st.x;
      const y = geo ? n.st.gy : n.st.y;
      n.dot.setAttribute("cx", x); n.dot.setAttribute("cy", y);
      n.hitc.setAttribute("cx", x); n.hitc.setAttribute("cy", y);
      if (n.core) { n.core.setAttribute("cx", x); n.core.setAttribute("cy", y); }
      const lab = geo ? { a: "start", dx: 0.95, dy: 0.35 } : n.st.label;
      n.lbl.setAttribute("x", x); n.lbl.setAttribute("y", y);
      n.lbl.setAttribute("dx", `${lab.dx}em`); n.lbl.setAttribute("dy", `${lab.dy}em`);
      n.lbl.setAttribute("text-anchor", lab.a);
    }
    for (const l of D.lines) {
      const d = geo ? l.geo : l.path;
      paths.get(l.code).c.setAttribute("d", d);
      paths.get(l.code).p.setAttribute("d", d);
    }
    hit.setAttribute("x", full.x - full.w); hit.setAttribute("y", full.y - full.h);
    hit.setAttribute("width", full.w * 3); hit.setAttribute("height", full.h * 3);
    drawHalo();
  }

  function scale() { const r = svg.getBoundingClientRect(); return r.width && r.height ? Math.min(r.width / vb.w, r.height / vb.h) : 0; }
  function apply() {
    svg.setAttribute("viewBox", `${vb.x.toFixed(1)} ${vb.y.toFixed(1)} ${vb.w.toFixed(1)} ${vb.h.toFixed(1)}`);
    const sc = scale();
    if (!sc) return;
    gNodes.style.fontSize = `${(11.5 / sc).toFixed(2)}px`;
    if (sc !== lastScale) {
      lastScale = sc;
      const reach = 11 / sc; // 11 px på skjermen
      for (const n of nodes) n.hitc.setAttribute("r", Math.max(n.st.r + 2, reach).toFixed(1));
    }
    svg.setAttribute("data-tier", compact ? "2" : sc >= 1.4 ? "2" : sc >= 0.9 ? "1" : "0");
  }
  function drawHalo() {
    if (selected == null) { halo.setAttribute("r", 0); return; }
    const st = D.stations[selected];
    halo.setAttribute("cx", view === "geo" ? st.gx : st.x);
    halo.setAttribute("cy", view === "geo" ? st.gy : st.y);
    halo.setAttribute("r", st.r + 9);
  }

  function clamp(n) {
    const w = Math.min(full.w / 0.6, Math.max(full.w / 12, n.w));
    const hgt = (w * full.h) / full.w;
    const pad = full.w * 0.5;
    return { x: Math.min(full.x + full.w + pad - w, Math.max(full.x - pad, n.x)), y: Math.min(full.y + full.h + pad - hgt, Math.max(full.y - pad, n.y)), w, h: hgt };
  }
  function toSvg(cx, cy, box) {
    const r = svg.getBoundingClientRect();
    const k = Math.max(box.w / r.width, box.h / r.height);
    const ox = (r.width - box.w / k) / 2;
    const oy = (r.height - box.h / k) / 2;
    return { x: box.x + (cx - r.left - ox) * k, y: box.y + (cy - r.top - oy) * k };
  }
  function zoomAt(f, cx, cy) {
    const r = svg.getBoundingClientRect();
    const p = toSvg(cx ?? r.left + r.width / 2, cy ?? r.top + r.height / 2, vb);
    vb = clamp({ x: p.x - (p.x - vb.x) / f, y: p.y - (p.y - vb.y) / f, w: vb.w / f, h: vb.h / f });
    apply();
  }

  const pointers = new Map();
  let drag = null;
  const midOf = () => { const p = [...pointers.values()]; return p.length > 1 ? { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2, d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) } : { x: p[0].x, y: p[0].y, d: 0 }; };
  function onDown(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const m = midOf();
    drag = { moved: drag ? drag.moved : false, vb: { ...vb }, mid: m, dist: m.d };
  }
  function onMove(e) {
    if (!drag || !pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const m = midOf();
    const dx = m.x - drag.mid.x;
    const dy = m.y - drag.mid.y;
    if (!drag.moved) {
      if (pointers.size < 2 && Math.hypot(dx, dy) < 5) return;
      drag.moved = true;
      svg.classList.add("dragging");
      // Fang pekeren først når det faktisk dras, så et vanlig klikk når stoppet det treffer
      try { svg.setPointerCapture(e.pointerId); } catch { /* ikke støttet */ }
    }
    const r = svg.getBoundingClientRect();
    const k = Math.max(drag.vb.w / r.width, drag.vb.h / r.height);
    let next = { ...drag.vb, x: drag.vb.x - dx * k, y: drag.vb.y - dy * k };
    if (pointers.size > 1 && drag.dist > 0 && m.d > 0) {
      const f = m.d / drag.dist;
      const p = toSvg(m.x, m.y, next);
      next = { x: p.x - (p.x - next.x) / f, y: p.y - (p.y - next.y) / f, w: next.w / f, h: next.h / f };
    }
    vb = clamp(next);
    apply();
  }
  function onUp(e) {
    pointers.delete(e.pointerId);
    if (drag && drag.moved) { suppress = true; setTimeout(() => { suppress = false; }, 0); }
    if (pointers.size === 0) { drag = null; svg.classList.remove("dragging"); }
    else { const m = midOf(); drag = { moved: true, vb: { ...vb }, mid: m, dist: m.d }; }
  }
  if (!compact) {
    svg.addEventListener("pointerdown", onDown);
    svg.addEventListener("pointermove", onMove);
    svg.addEventListener("pointerup", onUp);
    svg.addEventListener("pointercancel", onUp);
    svg.addEventListener("wheel", (e) => { e.preventDefault(); zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY); }, { passive: false });
    svg.addEventListener("dblclick", (e) => zoomAt(1.6, e.clientX, e.clientY));
    hit.addEventListener("click", () => { if (!suppress && opt.onSelect) opt.onSelect(null); });
  }

  const ro = new ResizeObserver(() => {
    if (compact) focusCompact();
    apply();
  });
  function focusCompact() {
    const st = D.stations[opt.focus];
    const r = host.getBoundingClientRect();
    const w = 560;
    const hgt = r.width ? (w * r.height) / r.width : 350;
    vb = { x: st.x - w / 2, y: st.y - hgt / 2, w, h: hgt };
  }

  const api = {
    setView(v) { view = v; full = extent(v); vb = { ...full }; place(); apply(); },
    setActive(set) {
      for (const l of D.lines) { const off = !set.has(l.code); paths.get(l.code).p.classList.toggle("off", off); paths.get(l.code).c.classList.toggle("off", off); }
      for (const n of nodes) n.a.classList.toggle("off", !n.st.lines.some((c) => set.has(c)));
    },
    setSelected(i) {
      if (selected != null) nodes[selected].a.classList.remove("sel");
      selected = i;
      if (i != null) { nodes[i].a.classList.add("sel"); gNodes.append(nodes[i].a); }
      drawHalo();
    },
    centerOn(i, zoom = 3.2) {
      const st = D.stations[i];
      const w = full.w / zoom;
      const hgt = full.h / zoom;
      vb = clamp({ x: (view === "geo" ? st.gx : st.x) - w / 2, y: (view === "geo" ? st.gy : st.y) - hgt / 2, w, h: hgt });
      apply();
    },
    zoom(f) { zoomAt(f); },
    reset() { vb = { ...full }; apply(); },
    destroy() { ro.disconnect(); },
  };

  host.append(svg);
  place();
  if (compact) { api.setActive(new Set(D.stations[opt.focus].lines)); api.setSelected(opt.focus); }
  apply();
  ro.observe(host);
  return api;
}

/* ---------- visning: kartet ---------- */
function viewMap() {
  const offs = [];
  const root = h("div", { class: "wrap mapview" });
  root.append(h("div", { class: "intro" }, h("h1", { text: t("site.title") }), h("p", { text: t("site.tagline") })));

  /* linjevalg */
  const toggles = h("div", { class: "toggles", role: "group", "aria-label": t("map.layers") });
  const lineBtns = new Map();
  const modeBtns = new Map();
  for (const mode of ["metro", "tram"]) {
    const codes = D.lines.filter((l) => l.mode === mode).map((l) => l.code);
    const mb = h("button", { type: "button", class: "mode-toggle", onclick: () => {
      const allOn = codes.every((c) => state.active.has(c));
      codes.forEach((c) => (allOn ? state.active.delete(c) : state.active.add(c)));
      syncActive();
    } }, modeIcon(mode, 18), h("span", { text: t(`mode.${mode}`) }));
    modeBtns.set(mode, { el: mb, codes });
    const group = h("div", { class: "tgroup" }, mb);
    for (const code of codes) {
      const l = D.line.get(code);
      const b = h("button", { type: "button", class: "line-toggle", title: `${t("line.title", { code })}: ${l.termini.join(" – ")}`, onclick: () => {
        state.active.has(code) ? state.active.delete(code) : state.active.add(code);
        syncActive();
      } }, badge(code));
      lineBtns.set(code, b);
      group.append(b);
    }
    toggles.append(group);
  }

  /* søk og visningsvalg */
  const searchId = "map-search";
  const list = h("ul", { class: "listbox", id: `${searchId}-list`, role: "listbox", hidden: true });
  let matches = [];
  let activeIdx = 0;
  const input = h("input", { id: searchId, type: "search", role: "combobox", autocomplete: "off", "aria-autocomplete": "list", "aria-controls": `${searchId}-list`, "aria-expanded": "false", placeholder: t("map.search.placeholder") });
  function drawMatches() {
    list.replaceChildren(...matches.map((st, i) => h("li", { role: "option", "aria-selected": String(i === activeIdx), onmousedown: (e) => { e.preventDefault(); choose(st); } }, h("span", { text: st.name }), badges(st.lines, "sm"))));
    list.hidden = matches.length === 0;
    input.setAttribute("aria-expanded", String(matches.length > 0));
  }
  function choose(st) { input.value = ""; matches = []; drawMatches(); select(st.i); map.centerOn(st.i); }
  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    matches = q ? D.stations.filter((st) => st.name.toLowerCase().includes(q)).sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q) || a.name.localeCompare(b.name, "nb")).slice(0, 8) : [];
    activeIdx = 0;
    drawMatches();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); activeIdx = Math.min(matches.length - 1, activeIdx + 1); drawMatches(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); activeIdx = Math.max(0, activeIdx - 1); drawMatches(); }
    else if (e.key === "Enter" && matches[activeIdx]) { e.preventDefault(); choose(matches[activeIdx]); }
    else if (e.key === "Escape") { matches = []; drawMatches(); }
  });
  input.addEventListener("blur", () => { matches = []; drawMatches(); });
  const search = h("div", { class: "search" }, h("label", { class: "vh", for: searchId, text: t("map.search") }), input, list);

  const viewBtns = {};
  const seg = h("div", { class: "seg", role: "group", "aria-label": `${t("map.view.schematic")} / ${t("map.view.geo")}` });
  for (const v of ["schematic", "geo"]) {
    viewBtns[v] = h("button", { type: "button", text: t(`map.view.${v}`), onclick: () => { state.view = v; store.set("ol-view", v); map.setView(v); map.setActive(state.active); map.setSelected(state.selected); syncView(); } });
    seg.append(viewBtns[v]);
  }
  root.append(h("div", { class: "toolbar" }, toggles, h("div", { class: "tools" }, search, seg)));

  const statusline = h("div", { class: "statusline", "aria-live": "polite" });
  root.append(statusline);

  /* kartflaten */
  const stage = h("div", { class: "stage" });
  const card = h("div", { class: "card", role: "dialog", hidden: true });
  const map = createMap(stage, { onSelect: select });
  stage.append(
    h("div", { class: "zoom", role: "group", "aria-label": "Zoom" },
      h("button", { type: "button", "aria-label": t("map.zoomIn"), text: "+", onclick: () => map.zoom(1.5) }),
      h("button", { type: "button", "aria-label": t("map.zoomOut"), text: "−", onclick: () => map.zoom(1 / 1.5) }),
      h("button", { type: "button", "aria-label": t("map.reset"), text: "⟲", onclick: () => map.reset() })),
    card);
  const hint = h("p", { class: "hint" });
  root.append(stage, hint);

  function select(i) { state.selected = i; map.setSelected(i); drawCard(); }
  function drawCard() {
    if (state.selected == null) { card.hidden = true; card.replaceChildren(); return; }
    const st = D.stations[state.selected];
    const notices = hubNotices(st.lines).slice(0, 3);
    const status = h("div", { class: "status" });
    if (state.hub) status.append(notices.length ? h("ul", null, notices.map((n) => h("li", null, badges(n.codes, "sm"), h("span", { text: pick(n) })))) : h("span", { text: `● ${t("card.notices.none")}` }));
    else if (state.mcp === undefined) status.append(h("span", { text: t("live.connecting") }));
    card.setAttribute("aria-label", st.name);
    const parts = [
      h("div", { class: "card-head" },
        h("div", null, h("h2", { text: st.name }), h("div", { class: "row" }, st.modes.map((m) => modeIcon(m)), badges(st.lines, "sm"))),
        h("button", { type: "button", class: "close", "aria-label": t("card.close"), text: "×", onclick: () => select(null) })),
      status.childNodes.length ? status : null,
      h("a", { class: "btn primary", href: `#stopp-${st.slug}`, text: `${t("card.goto")} →` }),
    ];
    card.replaceChildren(...parts.filter(Boolean));
    card.hidden = false;
  }

  function syncActive() {
    store.set("ol-lines", [...state.active]);
    for (const [code, b] of lineBtns) b.setAttribute("aria-pressed", String(state.active.has(code)));
    for (const { el, codes } of modeBtns.values()) {
      const n = codes.filter((c) => state.active.has(c)).length;
      el.setAttribute("aria-pressed", String(n === codes.length));
      el.classList.toggle("partial", n > 0 && n < codes.length);
    }
    map.setActive(state.active);
  }
  function syncView() {
    for (const v of ["schematic", "geo"]) viewBtns[v].setAttribute("aria-pressed", String(state.view === v));
    hint.textContent = state.view === "geo" ? `${t("map.hint")} ${t("map.geo.note")}` : t("map.hint");
  }
  function drawStatus() {
    statusline.replaceChildren();
    for (const [code, b] of lineBtns) {
      const has = state.hub ? hubNotices([code]).length > 0 : false;
      const dot = b.querySelector(".dot");
      if (has && !dot) b.append(h("span", { class: "dot", title: t("station.notices") }));
      if (!has && dot) dot.remove();
    }
    if (state.mcp === undefined) { statusline.append(h("span", { class: "pill", text: t("live.connecting") })); return; }
    if (state.mcp === null) { statusline.append(h("span", { class: "pill", text: t("map.status.off") }), h("span", { class: "meta" }, `${t("live.off.title")}. `, siteLink(null))); return; }
    if (state.hub) {
      const n = D.order.filter((c) => hubNotices([c]).length).length;
      statusline.append(h("span", { class: `pill ${n ? "warn" : "good"}`, text: n === 0 ? t("map.status.none") : n === 1 ? t("map.status.one") : t("map.status.some", { n }) }));
      statusline.append(h("span", { class: "meta", text: `${t("map.status.title")} · ${t("live.updated", { time: fmtTime(state.hubAt) })}${state.hubError ? ` · ${t("live.down")}` : ""}` }));
      return;
    }
    if (state.hubError) {
      const pr = problem(state.hubError);
      statusline.append(h("span", { class: "pill", text: t("map.status.off") }), h("span", { class: "meta" }, pr.text, pr.site ? " " : null, pr.site ? siteLink(null) : null));
      return;
    }
    statusline.append(h("span", { class: "pill", text: t("map.status.loading") }));
  }

  /* linjeliste */
  root.append(h("section", { class: "section", "aria-labelledby": "lines-h" },
    h("h2", { id: "lines-h", text: t("map.lines.heading") }),
    h("ul", { class: "linegrid" }, D.lines.map((l) => h("li", null, h("a", { class: "linecard", href: `#linje-${l.code}` }, badge(l.code, "lg"),
      h("span", { class: "txt" }, h("strong", { text: l.termini.join(" – ") }), h("span", { class: "meta", text: `${t(`mode.${l.mode}`)} · ${t("common.stops", { n: l.stopCount })}` }))))))));

  const onKey = (e) => { if (e.key === "Escape" && state.selected != null) select(null); };
  window.addEventListener("keydown", onKey);
  offs.push(on("hub", () => { drawStatus(); drawCard(); }), on("live", () => { drawStatus(); drawCard(); }));

  syncActive(); syncView(); drawStatus();
  map.setSelected(state.selected);
  drawCard();
  if (state.selected != null) requestAnimationFrame(() => map.centerOn(state.selected, 2.4));
  return { el: root, destroy() { map.destroy(); window.removeEventListener("keydown", onKey); offs.forEach((f) => f()); } };
}

/* ---------- visning: stopp ---------- */
function liveSection(st) {
  const box = h("section", { class: "panel", "aria-labelledby": "dep-h" });
  const input = { stop: st.id, language: "nb", numberOfDepartures: 24, timeRangeMinutes: 120, transportModes: ["metro", "tram"] };
  let deps = null, at = null, err = null, busy = false, unsub = null;

  function start() {
    if (!state.mcp || unsub) return;
    unsub = state.mcp.watchTool(ENTUR, "departures", input, (ev) => {
      if (ev.type === "data") { deps = parseDepartures(ev.result); at = (ev.result.cache && ev.result.cache.storedAt) || Date.now(); err = null; }
      else { err = ev.error; if (DENIALS.has(err && err.code)) { deps = null; at = null; } }
      draw();
    }, { refetchInterval: 30000 });
  }
  function fetchOnce() {
    if (!state.mcp || busy) return;
    busy = true; draw();
    state.mcp.callTool(ENTUR, "departures", input, { cache: { refresh: true } })
      .then((res) => { deps = parseDepartures(res); at = Date.now(); err = null; })
      .catch((e) => { err = e; if (DENIALS.has(e && e.code)) { deps = null; at = null; } })
      .finally(() => { busy = false; draw(); });
  }
  const retryBtn = () => h("button", { type: "button", class: "btn small", disabled: busy, text: busy ? t("live.fetching") : t("live.retry"), onclick: fetchOnce });

  function groups() {
    const map = new Map();
    for (const d of deps) {
      const key = `${d.code}|${d.front}`;
      const g = map.get(key) || { code: d.code, front: d.front, platform: d.platform, calls: [] };
      if (g.platform !== d.platform) g.platform = "";
      g.calls.push(d);
      map.set(key, g);
    }
    return [...map.values()];
  }
  function timeLabel(d) {
    const m = Math.round((new Date(d.when).getTime() - Date.now()) / 60000);
    return m <= 0 ? t("station.departures.now") : m < 30 ? t("station.departures.min", { min: m }) : fmtTime(d.when);
  }

  function draw() {
    const head = h("div", { class: "panel-head" }, h("h2", { id: "dep-h", text: t("station.departures") }), at ? h("span", { class: "meta", text: t("live.updated", { time: fmtTime(at) }) }) : null);
    const kids = [head];
    if (state.mcp === undefined) kids.push(h("p", { class: "meta", text: t("live.connecting") }));
    else if (state.mcp === null) kids.push(h("div", { class: "note" }, h("strong", { text: t("live.off.title") }), h("span", { text: t("live.off.body") }), siteLink(st)));
    else {
      if (err) {
        const pr = problem(err);
        if (deps && pr.transient) kids.push(h("p", { class: "meta", text: t("live.stale") }));
        else kids.push(h("div", { class: `note ${pr.tone || ""}` }, h("span", { text: pr.text }), pr.detail ? h("span", { class: "meta", text: pr.detail }) : null, pr.retry ? retryBtn() : null, pr.site ? siteLink(st) : null));
      }
      if (deps) {
        const notices = mergeNotices(collectNotices(deps), hubNotices(st.lines));
        if (notices.length) kids.push(noticeList(notices));
        if (deps.length === 0) kids.push(h("p", { class: "meta", text: t("station.departures.empty") }));
        else {
          kids.push(h("ul", { class: "deps" }, groups().map((g) => h("li", null,
            badge(g.code),
            h("span", { class: "dep-dest" }, h("span", { text: g.front }), g.platform ? h("span", { class: "platform", title: t("station.departures.platform", { code: g.platform }), text: g.platform }) : null),
            h("span", { class: "dep-times" }, g.calls.slice(0, 3).map((d) => h("span", { class: `${d.realtime ? "rt" : ""}${d.cancelled ? " cancelled" : ""}`, title: t(d.realtime ? "station.departures.realtime" : "station.departures.scheduled"), text: timeLabel(d) })))))));
          kids.push(h("p", { class: "meta legend" }, h("span", { class: "rt", text: t("station.departures.realtime") }), h("span", { text: t("station.departures.scheduled") }), !notices.length ? h("span", { class: "ok", text: `● ${t("station.notices.none")}` }) : null));
        }
      } else if (!err) kids.push(h("p", { class: "meta", text: t("common.loading") }));
    }
    box.replaceChildren(...kids);
  }

  const offs = [on("live", () => { start(); draw(); }), on("hub", draw)];
  const tick = setInterval(() => { if (deps) draw(); }, 15000);
  start(); draw();
  return { el: box, destroy() { if (unsub) unsub(); clearInterval(tick); offs.forEach((f) => f()); } };
}

function plannerSection(st) {
  const box = h("section", { class: "panel", "aria-labelledby": "plan-h" });
  const inputId = "plan-to";
  let suggestions = [], activeIdx = 0, dest = null, trips = null, err = null, busy = false, timer = null, seq = 0;

  const list = h("ul", { class: "listbox", id: `${inputId}-list`, role: "listbox", hidden: true });
  const field = h("input", { id: inputId, class: "field", type: "text", role: "combobox", autocomplete: "off", "aria-autocomplete": "list", "aria-controls": `${inputId}-list`, "aria-expanded": "false", placeholder: t("station.planner.to.placeholder") });
  const results = h("div", { class: "planner" });
  const submit = h("button", { type: "submit", class: "btn primary", text: t("station.planner.search") });

  function drawList() {
    list.replaceChildren(...suggestions.map((sg, i) => h("li", { role: "option", "aria-selected": String(i === activeIdx), onmousedown: (e) => { e.preventDefault(); choose(sg); } }, h("span", { text: sg.label }), h("span", { class: "sub", text: sg.sub }))));
    list.hidden = suggestions.length === 0;
    field.setAttribute("aria-expanded", String(suggestions.length > 0));
  }
  function localMatches(q) {
    return D.stations.filter((x) => x.i !== st.i && x.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q) || a.name.localeCompare(b.name, "nb")).slice(0, 5)
      .map((x) => ({ label: x.name, sub: x.modes.map((m) => t(`mode.${m}`)).join(" / "), to: x.id, key: x.id }));
  }
  function lookup() {
    const q = field.value.trim();
    const ql = q.toLowerCase();
    const mine = ++seq;
    suggestions = ql ? localMatches(ql) : [];
    activeIdx = 0;
    drawList();
    clearTimeout(timer);
    if (!state.mcp || q.length < 3) return;
    timer = setTimeout(() => {
      state.mcp.callTool(ENTUR, "geocode", { text: q, maxResults: 6 }, { cache: { staleTime: 600000, gcTime: 900000 } }).then((res) => {
        if (mine !== seq) return;
        const feats = res && res.payload && Array.isArray(res.payload.features) ? res.payload.features : [];
        const seen = new Set(suggestions.map((x) => x.key));
        for (const f of feats) {
          const pr = f && f.properties;
          const c = f && f.geometry && f.geometry.coordinates;
          if (!pr || typeof pr.name !== "string" || !Array.isArray(c) || typeof c[0] !== "number" || typeof c[1] !== "number") continue;
          const id = typeof pr.id === "string" ? pr.id : "";
          const isStop = /^NSR:StopPlace:\d+$/.test(id);
          const key = isStop ? id : `${pr.name}|${c[0]}|${c[1]}`;
          if (seen.has(key) || id === st.id) continue;
          seen.add(key);
          suggestions.push({ label: typeof pr.label === "string" ? pr.label : pr.name, sub: isStop ? t("planner.stop") : t("planner.place"), to: isStop ? id : `${c[1]},${c[0]}`, key });
        }
        suggestions = suggestions.slice(0, 9);
        drawList();
      }).catch(() => { /* forslagene fra stopplisten står igjen */ });
    }, 450);
  }
  function choose(sg) { dest = sg; field.value = sg.label; suggestions = []; drawList(); search(); }
  function search() {
    if (!state.mcp || !dest || busy) return;
    busy = true; err = null; drawResults();
    state.mcp.callTool(ENTUR, "trip", { from: st.id, to: dest.to, language: state.lang, maxResults: 5 }, { cache: { staleTime: 30000 } })
      .then((res) => { const tp = res && res.payload && res.payload.trip && res.payload.trip.tripPatterns; trips = Array.isArray(tp) ? tp : []; })
      .catch((e) => { err = e; trips = null; })
      .finally(() => { busy = false; drawResults(); });
  }
  function legEl(leg) {
    if (!leg || typeof leg !== "object") return null;
    if (leg.mode === "foot") return h("span", { class: "leg walk", text: t("station.planner.walk", { min: mins(Number(leg.duration) || 0) }) });
    const code = leg.line && leg.line.publicCode != null ? String(leg.line.publicCode) : "";
    const known = code && D.line.get(code) && D.line.get(code).mode === leg.mode;
    const front = leg.fromEstimatedCall && leg.fromEstimatedCall.destinationDisplay && leg.fromEstimatedCall.destinationDisplay.frontText;
    const chip = known ? badge(code, "sm") : h("span", { class: "chip", style: { background: `var(--${ICONS[leg.mode] ? leg.mode : "other"})` }, text: code || t(`mode.${ICONS[leg.mode] ? leg.mode : "other"}`) });
    return h("span", { class: "leg", title: `${(leg.fromPlace && leg.fromPlace.name) || ""} → ${(leg.toPlace && leg.toPlace.name) || ""}` }, chip, h("span", { text: front ? t("planner.towards", { name: String(front) }) : String((leg.toPlace && leg.toPlace.name) || "") }));
  }
  function drawResults() {
    submit.disabled = busy;
    submit.textContent = busy ? t("station.planner.searching") : t("station.planner.search");
    const kids = [];
    if (err) {
      const pr = problem(err);
      kids.push(h("div", { class: `note ${pr.tone || ""}` }, h("span", { text: err.code === "tool_error" ? t("station.planner.error") : pr.text }), pr.detail ? h("span", { class: "meta", text: pr.detail }) : null));
    } else if (trips && trips.length === 0) kids.push(h("p", { class: "meta", text: t("station.planner.empty") }));
    else if (trips) {
      kids.push(h("ol", { class: "trips" }, trips.map((p) => {
        const legs = Array.isArray(p.legs) ? p.legs : [];
        const rides = legs.filter((l) => l && l.mode !== "foot").length;
        const changes = Math.max(0, rides - 1);
        const legEls = [];
        legs.forEach((l, i) => { const el = legEl(l); if (!el) return; if (legEls.length) legEls.push(h("span", { class: "sep", text: "›" })); legEls.push(el); void i; });
        return h("li", { class: "trip" },
          h("div", { class: "trip-head" }, h("span", { text: `${fmtTime(p.expectedStartTime)} – ${fmtTime(p.expectedEndTime)}` }), h("span", { text: t("station.planner.duration", { min: mins(Number(p.duration) || 0) }) })),
          h("div", { class: "legs" }, legEls),
          h("span", { class: "meta", text: changes === 0 ? t("station.planner.transfers.none") : changes === 1 ? t("station.planner.transfers.one") : t("station.planner.transfers", { n: changes }) }));
      })));
    }
    results.replaceChildren(...kids);
  }

  field.addEventListener("input", () => { dest = null; lookup(); });
  field.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); activeIdx = Math.min(suggestions.length - 1, activeIdx + 1); drawList(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); activeIdx = Math.max(0, activeIdx - 1); drawList(); }
    else if (e.key === "Escape") { suggestions = []; drawList(); }
  });
  field.addEventListener("blur", () => { suggestions = []; drawList(); });

  function draw() {
    const kids = [h("div", { class: "panel-head" }, h("h2", { id: "plan-h", text: t("station.planner") }))];
    const ruter = h("a", { class: "btn", href: "https://reise.ruter.no/", target: "_blank", rel: "noopener", text: `${t("planner.ruter")} ↗` });
    if (state.mcp) {
      const form = h("form", { class: "planner", onsubmit: (e) => {
        e.preventDefault();
        if (!dest && suggestions[activeIdx]) choose(suggestions[activeIdx]); else if (dest) search(); else field.focus();
      } },
        h("div", { class: "prow" }, h("span", { class: "lab", text: t("station.planner.from") }), h("div", { class: "from", text: st.name })),
        h("div", { class: "prow" }, h("label", { for: inputId, text: t("station.planner.to") }), h("div", { class: "combo" }, field, list)),
        h("div", { class: "actions" }, submit, ruter));
      kids.push(form, results);
    } else if (state.mcp === undefined) kids.push(h("p", { class: "meta", text: t("live.connecting") }));
    else kids.push(h("p", { class: "meta", text: t("planner.off") }), h("div", { class: "actions" }, ruter, siteLink(st)));
    box.replaceChildren(...kids);
  }
  const off = on("live", draw);
  draw(); drawResults();
  return { el: box, destroy() { off(); clearTimeout(timer); seq++; } };
}

function poiSection(st) {
  const box = h("section", { class: "panel", "aria-labelledby": "poi-h" });
  const rangeId = "poi-range";
  const items = st.pois.map(([pi, dist, dur]) => ({ p: D.pois[pi], dist, dur }));
  const grid = h("ul", { class: "poigrid" });
  const out = h("output", { for: rangeId });
  const count = h("p", { class: "meta" });
  const range = h("input", { id: rangeId, type: "range", min: WALK_MIN, max: WALK_MAX, step: WALK_STEP, value: state.maxWalk });

  function cardFor({ p, dist, dur }) {
    const name = pick(p.name);
    const wikiNb = p.wiki && p.wiki.nb, wikiEn = p.wiki && p.wiki.en;
    const wiki = state.lang === "en" ? (wikiEn ? ["en", wikiEn] : wikiNb ? ["no", wikiNb] : null) : (wikiNb ? ["no", wikiNb] : wikiEn ? ["en", wikiEn] : null);
    const media = p.img
      ? h("img", { class: "poi-img", src: p.img, alt: "", loading: "lazy" })
      : h("div", { class: "poi-ph", "aria-hidden": "true", text: t(`poi.category.${p.cat}`) });
    return h("li", { class: "poi" }, media,
      h("div", { class: "poi-body" },
        h("div", { class: "poi-meta" }, h("span", { text: t(`poi.category.${p.cat}`) }), h("strong", { text: dist < 60 ? t("station.pois.atStop") : t("station.pois.walk", { min: mins(dur) }) })),
        h("h3", { text: name }),
        p.sum ? h("p", { class: "poi-sum", text: pick(p.sum) }) : null,
        h("div", { class: "poi-links" },
          wiki ? h("a", { href: `https://${wiki[0]}.wikipedia.org/wiki/${encodeURIComponent(wiki[1].replace(/ /g, "_"))}`, target: "_blank", rel: "noopener", text: t("station.pois.readMore") }) : null,
          p.web ? h("a", { href: p.web, target: "_blank", rel: "noopener", text: t("station.pois.website") }) : null),
        p.credit ? h("p", { class: "credit" }, h("a", { href: p.credit.url, target: "_blank", rel: "noopener", text: `${t("station.pois.credit", { by: p.credit.by })} · ${p.credit.lic}` })) : null));
  }
  function draw() {
    const visible = items.filter((x) => x.dist <= state.maxWalk);
    out.textContent = `${state.maxWalk} m`;
    range.setAttribute("aria-valuetext", `${state.maxWalk} m`);
    count.textContent = items.length ? t("station.pois.count", { n: visible.length, total: items.length, distance: state.maxWalk }) : "";
    if (!visible.length) grid.replaceChildren(h("li", { class: "meta", text: t("station.pois.empty", { distance: state.maxWalk }) }));
    else grid.replaceChildren(...visible.map(cardFor));
  }
  range.addEventListener("input", () => { state.maxWalk = clampWalk(Number(range.value)); store.set("ol-walk", state.maxWalk); draw(); });
  box.append(
    h("div", { class: "panel-head" }, h("h2", { id: "poi-h", text: t("station.pois") }), h("span", { class: "meta", text: t("station.pois.intro") })),
    h("div", { class: "poi-controls" }, h("label", { for: rangeId, text: t("station.pois.maxWalk") }), range, out),
    count, grid,
    h("p", { class: "meta", text: t("station.pois.source") }));
  draw();
  return { el: box, destroy() {} };
}

function factsSection(st) {
  const stLines = D.lines.filter((l) => st.lines.includes(l.code));
  const rows = [
    h("div", null, h("dt", { text: t("station.facts.modes") }), h("dd", null, st.modes.map((m) => t(`mode.${m}`)).join(", "))),
    h("div", null, h("dt", { text: t("station.facts.lines") }), h("dd", null, stLines.map((l) => h("span", { class: "linerow" }, h("a", { class: "badge sm", href: `#linje-${l.code}`, style: { background: l.colour, color: l.text }, text: l.code, "aria-label": t("line.title", { code: l.code }) }), h("span", { text: l.termini.join(" – ") }))))),
  ];
  for (const [slug, name] of [["jernbanetorget", "Jernbanetorget"], ["majorstuen", "Majorstuen"]]) {
    const v = st.hub ? st.hub[slug] : null;
    rows.push(h("div", null, h("dt", { text: t("station.facts.hub", { hub: name }) }), h("dd", { text: st.slug === slug ? t("station.facts.hub.here") : v == null ? t("station.facts.hub.transfer") : t("station.facts.hub.min", { min: v }) })));
  }
  const acc = st.acc
    ? h("div", { class: "accgrid" }, [["wheelchair", st.acc.wheelchair], ["stepFree", st.acc.stepFree], ["lift", st.acc.lift], ["escalator", st.acc.escalator]].flatMap(([k, v]) => [h("span", { text: t(`station.accessibility.${k}`) }), h("strong", { text: t(`station.accessibility.${v}`) })]))
    : h("span", { class: "meta", text: t("station.accessibility.none") });
  rows.push(h("div", null, h("dt", { text: t("station.facts.accessibility") }), h("dd", null, acc)));
  return h("section", { class: "panel", "aria-labelledby": "facts-h" }, h("h2", { id: "facts-h", text: t("station.facts") }), h("dl", { class: "facts" }, rows));
}

function nextSection(st) {
  const codes = sortCodes(Object.keys(st.next || {}));
  if (!codes.length) return null;
  const link = (i) => (i == null ? h("span", { class: "meta", text: t("station.neighbours.end") }) : h("a", { href: `#stopp-${D.stations[i].slug}`, text: D.stations[i].name }));
  return h("section", { class: "panel", "aria-labelledby": "next-h" }, h("h2", { id: "next-h", text: t("station.neighbours") }),
    h("div", { class: "nextlist" }, codes.map((c) => h("div", { class: "nextline" }, badge(c),
      h("div", { class: "nextdirs" }, st.next[c].map((n) => h("div", { class: "nextdir" }, h("span", { class: "meta", text: t("station.neighbours.towards", { name: n.to }) }), h("span", null, link(n.p), " ← ", h("span", { class: "here", text: st.name }), " → ", link(n.n)))))))));
}

function transferSection(st) {
  const order = ["metro", "tram", "bus", "rail", "water", "coach", "other"];
  const groups = new Map();
  for (const tr of st.transfers) groups.set(tr.mode, [...(groups.get(tr.mode) || []), tr]);
  const body = groups.size === 0
    ? h("p", { class: "meta", text: t("station.transfers.empty") })
    : h("div", { class: "transfers" }, order.filter((m) => groups.has(m)).map((m) => {
      const items = groups.get(m);
      const codes = [...new Set(items.flatMap((x) => x.lines))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const nearest = Math.min(...items.map((x) => x.dist));
      const names = [...new Set(items.map((x) => x.name))].join(", ");
      return h("div", { class: "transfer" }, modeIcon(m),
        h("div", null, h("span", { class: "badges" }, codes.map((c) => ((m === "metro" || m === "tram") && D.line.get(c) ? badge(c, "sm") : h("span", { class: `chip ${m}`, text: c })))),
          h("p", { class: "meta", text: `${names} · ${nearest === 0 ? t("station.transfers.here") : t("station.transfers.distance", { distance: nearest })}` })));
    }));
  return h("section", { class: "panel", "aria-labelledby": "tr-h" }, h("h2", { id: "tr-h", text: t("station.transfers") }), body);
}

function mobilitySection(st) {
  const box = h("section", { class: "panel", "aria-labelledby": "mob-h", hidden: true });
  let asked = false;
  const name = (o) => { const tr = o && o.name && Array.isArray(o.name.translation) ? o.name.translation : []; return tr.length && typeof tr[0].value === "string" ? tr[0].value : ""; };
  function show(...kids) { box.replaceChildren(h("h2", { id: "mob-h", text: t("station.mobility") }), ...kids); box.hidden = false; }
  function load() {
    if (!state.mcp || asked) return;
    asked = true;
    show(h("p", { class: "meta", text: t("common.loading") }));
    state.mcp.callTool(ENTUR, "nearby-mobility", { location: `${st.lat},${st.lon}`, language: "nb", radius: 300, maxResults: 50 }, { cache: { staleTime: 60000 } }).then((res) => {
      const p = (res && res.payload) || {};
      const systems = p.systems && typeof p.systems === "object" ? p.systems : {};
      const bySys = new Map();
      for (const v of Array.isArray(p.vehicles) ? p.vehicles : []) {
        if (!v || typeof v.systemId !== "string" || !v.vehicleType || !/^SCOOTER/.test(String(v.vehicleType.formFactor))) continue;
        const cur = bySys.get(v.systemId) || { n: 0, near: Infinity };
        cur.n++;
        if (typeof v.distanceMeters === "number") cur.near = Math.min(cur.near, v.distanceMeters);
        bySys.set(v.systemId, cur);
      }
      const capped = Array.isArray(p.vehicles) && p.vehicles.length >= 50;
      const tiles = [];
      for (const stn of Array.isArray(p.stations) ? p.stations : []) {
        if (!stn || !/bysykkel/i.test(String(stn.systemId)) || typeof stn.numVehiclesAvailable !== "number") continue;
        tiles.push(h("div", { class: "mob-item bysykkel" }, h("b", { text: String(stn.numVehiclesAvailable) }), h("span", { text: t("station.mobility.bike", { name: name(stn) }) }), typeof stn.distanceMeters === "number" ? h("span", { class: "meta", text: t("station.mobility.near", { m: Math.round(stn.distanceMeters) }) }) : null));
        if (tiles.length >= 2) break;
      }
      for (const [sys, v] of [...bySys.entries()].sort((a, b) => b[1].n - a[1].n)) {
        const label = name(systems[sys]) || sys;
        const cls = /bolt/i.test(sys) ? "bolt" : /ryde/i.test(sys) ? "ryde" : /voi/i.test(sys) ? "voi" : "";
        tiles.push(h("div", { class: `mob-item ${cls}` }, h("b", { text: `${v.n}${capped ? "+" : ""}` }), h("span", { text: `${label} · ${t("station.mobility.scooter")}` }), Number.isFinite(v.near) ? h("span", { class: "meta", text: t("station.mobility.near", { m: Math.round(v.near) }) }) : null));
      }
      show(tiles.length ? h("div", { class: "mob" }, tiles) : h("p", { class: "meta", text: t("station.mobility.none") }), h("p", { class: "meta", text: `${t("station.mobility.source")} ${t("station.mobility.within", { m: 300 })}.` }));
    }).catch((e) => {
      const pr = problem(e);
      if (pr.transient || pr.retry) show(h("div", { class: "note" }, h("span", { text: pr.text }), h("button", { type: "button", class: "btn small", text: t("live.retry"), onclick: () => { asked = false; load(); } })));
      else box.hidden = true; // uten tilgang vises ikke seksjonen; avgangspanelet forklarer hvorfor
    });
  }
  const off = on("live", load);
  load();
  return { el: box, destroy() { off(); } };
}

function viewStop(slug) {
  const st = D.bySlug.get(slug);
  if (!st) return viewMissing();
  const parts = [];
  const use = (x) => { if (x && x.destroy) parts.push(x); return x ? (x.el || x) : null; };

  const head = h("header", { class: "pagehead" }, h("div", { class: "wrap" },
    h("nav", { class: "crumb", "aria-label": t("station.back") }, h("a", { href: "#kart", text: `← ${t("station.back")}` })),
    h("h1", { text: st.name }),
    h("div", { class: "headrow" }, st.modes.map((m) => modeIcon(m, 24)),
      h("span", { class: "badges" }, sortCodes(st.lines).map((c) => { const l = D.line.get(c); return h("a", { class: "badge", href: `#linje-${c}`, style: { background: l.colour, color: l.text }, text: c, "aria-label": t("line.title", { code: c }) }); }))),
    st.linked.length ? h("p", { class: "meta" }, `${t("station.linked")}: `, st.linked.map(([i, d], n) => [n ? ", " : null, h("a", { href: `#stopp-${D.stations[i].slug}`, text: `${D.stations[i].name} (${D.stations[i].modes.map((m) => t(`mode.${m}`)).join("/")}, ${d} m)` })])) : null));

  const mini = h("div", { class: "mini" });
  const miniMap = createMap(mini, { compact: true, focus: st.i });
  parts.push({ destroy: () => miniMap.destroy() });
  const miniPanel = h("section", { class: "panel", "aria-labelledby": "mini-h" },
    h("div", { class: "panel-head" }, h("h2", { id: "mini-h", text: t("station.map") }), h("a", { href: "#kart", text: `${t("station.map.open")} →`, onclick: () => { state.selected = st.i; } })), mini);

  const grid = h("div", { class: "wrap grid2" },
    h("div", { class: "col" }, use(liveSection(st)), use(plannerSection(st)), use(poiSection(st))),
    h("div", { class: "col" }, factsSection(st), nextSection(st), transferSection(st), use(mobilitySection(st)), miniPanel));
  return { el: h("div", null, head, grid), title: st.name, destroy() { parts.forEach((p) => p.destroy()); } };
}

/* ---------- visning: linje ---------- */
function viewLine(code) {
  const l = D.line.get(code);
  if (!l) return viewMissing();
  const head = h("header", { class: "pagehead" }, h("div", { class: "wrap" },
    h("nav", { class: "crumb", "aria-label": t("line.back") }, h("a", { href: "#kart", text: `← ${t("line.back")}` })),
    h("div", { class: "headrow" }, badge(l.code, "lg"), h("h1", { text: l.termini.join(" – ") })),
    h("div", { class: "headrow" }, modeIcon(l.mode, 24), h("span", { text: `${t(`mode.${l.mode}`)} · ${t("common.stops", { n: l.stopCount })}` }),
      h("a", { class: "btn small", href: "#kart", text: `${t("line.show")} →`, onclick: () => { state.active = new Set([l.code]); state.selected = null; store.set("ol-lines", [l.code]); } }))));

  const notices = h("section", { class: "panel", "aria-labelledby": "ln-h" });
  function drawNotices() {
    const kids = [h("h2", { id: "ln-h", text: t("station.notices") })];
    if (state.mcp === undefined) kids.push(h("p", { class: "meta", text: t("live.connecting") }));
    else if (state.mcp === null) kids.push(h("p", { class: "meta" }, `${t("live.off.title")}. `, siteLink(null)));
    else if (state.hub) { const list = hubNotices([l.code]); kids.push(list.length ? noticeList(list.map((n) => ({ ...n, codes: [] }))) : h("p", { class: "ok", text: `● ${t("line.notices.none")}` })); kids.push(h("p", { class: "meta", text: t("live.updated", { time: fmtTime(state.hubAt) }) })); }
    else if (state.hubError) kids.push(h("p", { class: "meta", text: problem(state.hubError).text }));
    else kids.push(h("p", { class: "meta", text: t("common.loading") }));
    notices.replaceChildren(...kids);
  }
  const offs = [on("hub", drawNotices), on("live", drawNotices)];
  drawNotices();

  const stops = h("section", { class: "panel", "aria-labelledby": "st-h" }, h("h2", { id: "st-h", text: t("line.stops") }),
    h("div", { class: "dirs" }, l.dirs.map((d) => h("div", null, h("h3", { text: t("line.direction", { name: d.towards }) }),
      h("ol", { class: "stops", style: { "--line": l.colour } }, d.stops.map((i) => { const st = D.stations[i]; const others = st.lines.filter((c) => c !== l.code); return h("li", null, h("a", { href: `#stopp-${st.slug}`, text: st.name }), others.length ? badges(others, "sm") : null); }))))));

  return { el: h("div", null, head, h("div", { class: "wrap grid2" }, h("div", { class: "col" }, stops), h("div", { class: "col" }, notices))), title: `${t("line.title", { code: l.code })}: ${l.termini.join(" – ")}`, destroy() { offs.forEach((f) => f()); } };
}

/* ---------- visning: alle stopp ---------- */
function viewAll() {
  const sorted = [...D.stations].sort((a, b) => a.name.localeCompare(b.name, "nb"));
  const list = h("ul", { class: "stoplist" });
  const filterId = "stop-filter";
  const input = h("input", { id: filterId, class: "field", type: "search", placeholder: t("map.search.placeholder"), style: { "max-width": "22rem" } });
  function draw() {
    const q = input.value.trim().toLowerCase();
    const rows = sorted.filter((st) => !q || st.name.toLowerCase().includes(q));
    list.replaceChildren(...(rows.length ? rows.map((st) => h("li", null, h("a", { href: `#stopp-${st.slug}` }, h("span", { text: st.name }), badges(st.lines, "sm")))) : [h("li", { class: "meta", text: t("stations.none") })]));
  }
  input.addEventListener("input", draw);
  draw();
  const el = h("div", { class: "wrap section" }, h("h1", { text: t("stations.title") }), h("p", { class: "meta", text: t("stations.intro", { n: D.stations.length }) }),
    h("div", null, h("label", { class: "vh", for: filterId, text: t("stations.filter") }), input), list);
  return { el, title: t("stations.title"), destroy() {} };
}

function viewMissing() {
  return { el: h("div", { class: "wrap section" }, h("h1", { text: t("notFound.title") }), h("p", { text: t("notFound.body") }), h("p", null, h("a", { class: "btn primary", href: "#kart", text: t("notFound.back") }))), destroy() {} };
}

/* ---------- ruting og skall ---------- */
function parseRoute() {
  let raw = (location.hash || "").replace(/^#/, "");
  try { raw = decodeURIComponent(raw); } catch { /* behold rå verdi */ }
  if (raw.startsWith("stopp-")) return { name: "stopp", arg: raw.slice(6) };
  if (raw.startsWith("linje-")) return { name: "linje", arg: raw.slice(6) };
  if (raw === "alle-stopp") return { name: "alle-stopp" };
  return { name: "kart" };
}
function render(keepScroll) {
  if (!D) return;
  const r = parseRoute();
  if (current && current.destroy) current.destroy();
  current = r.name === "stopp" ? viewStop(r.arg) : r.name === "linje" ? viewLine(r.arg) : r.name === "alle-stopp" ? viewAll() : viewMap();
  $("#app").replaceChildren(current.el);
  document.querySelectorAll("[data-nav]").forEach((a) => {
    if (a.dataset.nav === r.name) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  if (!keepScroll) window.scrollTo(0, 0);
}
function paintShell() {
  document.documentElement.lang = state.lang === "nb" ? "nb" : "en";
  $('[data-nav="kart"]').textContent = t("nav.map");
  $('[data-nav="alle-stopp"]').textContent = t("nav.stations");
  $("#topnav").setAttribute("aria-label", t("nav.map"));
  $("#lang").setAttribute("aria-label", t("nav.language"));
  document.querySelectorAll("[data-lang]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.lang === state.lang)));
  $("#foot-disclaimer").textContent = t("footer.disclaimer");
  $("#foot-data").replaceChildren(`${t("footer.data")} ${B.meta.built ? t("foot.built", { date: B.meta.built }) : ""} `, h("a", { href: `${SITE}/${state.lang}/`, target: "_blank", rel: "noopener", text: `${t("foot.site")} ↗` }));
}

async function boot() {
  paintShell();
  document.querySelectorAll("[data-lang]").forEach((b) => b.addEventListener("click", () => {
    if (state.lang === b.dataset.lang) return;
    state.lang = b.dataset.lang;
    store.set("ol-lang", state.lang);
    paintShell();
    render(true);
  }));
  try {
    const [lines, stations, pois] = await Promise.all(["lines", "stations", "pois"].map((n) => fetch(`data/${n}.json`).then((r) => { if (!r.ok) throw new Error(`${n}: ${r.status}`); return r.json(); })));
    D = { lines, stations, pois, line: new Map(lines.map((l) => [l.code, l])), bySlug: new Map(stations.map((st) => [st.slug, st])), order: lines.map((l) => l.code) };
  } catch (e) {
    console.error(e);
    $("#app").replaceChildren(h("p", { class: "wrap loading", text: t("common.loadError") }));
    return;
  }
  const saved = store.get("ol-lines", null);
  state.active = new Set(Array.isArray(saved) ? saved.filter((c) => D.line.has(c)) : D.order);
  if (!Array.isArray(saved)) state.active = new Set(D.order);
  window.addEventListener("hashchange", () => render(false));
  render(true);
  initLive();
}

boot();
})();
