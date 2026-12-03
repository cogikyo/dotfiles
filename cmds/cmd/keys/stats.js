import { keys as keycodes } from "./keycodes.js";
import { names } from "./names.js";

const POLL_MS = 1000;
const MODES = ["presses", "backspaced", "off"];
const BANDS = 4;
const SEEDS = ["typing", "voice"];
const TOP = 8;
const MIN_PRESSES = 5;
const HEAT_FLOOR = BANDS ** 2;
const RATE_FLOOR = 0.1;

const ui = { heat: "presses", shown: "", draft: null, armed: false };
let stats = null;
let version = "";
let missing = false;
let fault = "";
let scales = null;
let changed = () => {};

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const count = (n) => n.toLocaleString("en-US");
const percent = (part, whole, digits = 0) => (whole ? `${(100 * part / whole).toFixed(digits)}%` : "–");
const rate = (c) => (c.presses >= MIN_PRESSES ? c.backspaced / c.presses : 0);
const live = () => stats.status === "recording" || stats.status === "locked";
const shown = () => stats?.history.find((s) => s.startedAt === ui.shown) ?? stats?.current;
const sum = (list, pick) => list.reduce((n, x) => n + pick(x), 0);

function clock(sec) {
  const s = Math.floor(sec);
  const tail = `${String(Math.floor(s / 60) % 60).padStart(s >= 3600 ? 2 : 1, "0")}:${String(s % 60).padStart(2, "0")}`;
  return s >= 3600 ? `${Math.floor(s / 3600)}:${tail}` : tail;
}

function when(iso) {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

function scale(session) {
  const layers = Object.entries(session.layers).map(([n, l]) => [n, Object.values(l.keys)]);
  return {
    presses: Object.fromEntries(layers.map(([n, cells]) => [n, Math.max(HEAT_FLOOR, ...cells.map((c) => c.presses))])),
    rate: Math.max(RATE_FLOOR, ...layers.flatMap(([, cells]) => cells.map(rate))),
  };
}

function update() {
  if (stats && !stats.history.some((s) => s.startedAt === ui.shown)) ui.shown = "";
  scales = stats && scale(shown());
  changed();
}

function accept(next) {
  stats = next;
  version = next.version;
  missing = false;
  update();
}

async function post(verb, body) {
  let next;
  try {
    const res = await fetch(`/api/stats/${verb}`, {
      method: "POST",
      headers: body && { "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    next = await res.json();
  } catch (err) {
    fault = `${verb} failed: ${err.message}`;
    changed();
    return false;
  }
  fault = "";
  accept(next);
  return true;
}

async function poll() {
  try {
    const res = await fetch(`/api/stats?v=${version}`, { cache: "no-store" }).catch(() => null);
    if (res?.status === 200) accept(await res.json());
    else if (res?.status === 404 && !missing) {
      missing = true;
      stats = null;
      update();
    }
  } finally {
    setTimeout(poll, POLL_MS);
  }
}

export function watch(render) {
  changed = render;
  wire();
  poll();
}

export function mode() {
  return ui.heat !== "off" && shown()?.totals.presses ? ui.heat : "";
}

export function presses(layer) {
  return mode() ? shown().layers[layer]?.presses ?? 0 : 0;
}

export function heat(layer, id) {
  const cell = mode() && shown().layers[layer]?.keys[id];
  if (!cell) return null;
  const level = ui.heat === "presses" ? Math.sqrt(cell.presses / scales.presses[layer]) : rate(cell) / scales.rate;
  return { band: Math.min(BANDS, Math.ceil(level * BANDS)), presses: cell.presses, backspaced: cell.backspaced };
}

async function start() {
  const label = ui.draft?.trim();
  if (await post("start", label ? { label } : undefined)) ui.draft = null;
}

function wire() {
  const label = $("label");
  $("record").onclick = () => (live() ? post("stop") : start());
  $("reset").onclick = () => post("reset");
  label.oninput = () => { ui.draft = label.value; };
  label.onblur = () => (live() && ui.draft?.trim() ? start() : changed());
  label.onkeydown = (ev) => {
    if (ev.key === "Escape") ui.draft = null;
    if (ev.key === "Enter" || ev.key === "Escape") label.blur();
  };
  const clear = $("clear");
  clear.onclick = () => {
    if (ui.armed) post("reset", { all: true });
    ui.armed = !ui.armed;
    changed();
  };
  clear.onmouseleave = () => {
    if (!ui.armed) return;
    ui.armed = false;
    changed();
  };
  $("heat").replaceChildren(...MODES.map((m) => {
    const b = el("button", "", m);
    b.dataset.heat = m;
    b.onclick = () => { ui.heat = m; changed(); };
    return b;
  }));
}

function problems() {
  const { error, connected, drift } = stats.capture;
  return [
    fault && ["error", fault],
    error && ["error", error],
    stats.status === "recording" && !connected && ["error", "Svalboard not connected"],
    stats.status === "locked" && ["note", "not counting while the screen is locked"],
    drift.length && ["note", `svalboard.vil differs from the board on ${drift.length} ${drift.length > 1 ? "keys" : "key"}; re-export it`, drift.join("  ")],
  ].filter(Boolean);
}

function renderSession() {
  const s = stats.current;
  const record = $("record");
  record.textContent = live() ? "Pause" : s.startedAt ? "Resume" : "Record";
  record.classList.toggle("on", live());
  const label = $("label");
  if (ui.draft === null && document.activeElement !== label) label.value = s.label;
  const labels = $("labels");
  const options = [...new Set([...SEEDS, ...stats.history.map((h) => h.label).filter(Boolean)])];
  if (labels.dataset.options !== options.join("\n")) {
    labels.dataset.options = options.join("\n");
    labels.replaceChildren(...options.map((v) => {
      const o = el("option");
      o.value = v;
      return o;
    }));
  }
  $("reset").hidden = !s.totals.presses;
  const clear = $("clear");
  clear.hidden = !s.totals.presses && !stats.history.length;
  clear.textContent = ui.armed ? "Erase all sessions?" : "Clear all";
  clear.classList.toggle("armed", ui.armed);
  $("capture").replaceChildren(...problems().map(([cls, text, title]) => {
    const e = el("span", cls, text);
    if (title) e.title = title;
    return e;
  }));
  const seg = $("heat");
  seg.hidden = !shown().totals.presses;
  for (const b of seg.children) b.classList.toggle("on", b.dataset.heat === ui.heat);
}

function cells(session, model) {
  const byId = new Map(model.keys.map((k) => [k.id, k]));
  return Object.entries(session.layers).flatMap(([n, l]) => {
    const layer = Number(n);
    if (!model.layers.includes(layer)) return [];
    return Object.entries(l.keys).flatMap(([id, c]) => {
      const k = byId.get(id);
      return k ? [{ ...c, layer, eff: model.cell(layer, k).eff }] : [];
    });
  });
}

function symbol(eff) {
  const main = eff.legend.main;
  return keycodes[eff.base]?.printable && !eff.legend.mods && /^[^a-z0-9]$/i.test(main) ? main : null;
}

function row(cls, share, lead, end) {
  const r = el("div", `row rail ${cls}`);
  const start = el("span", "lead");
  start.append(...lead.filter(Boolean));
  r.style.setProperty("--share", `${100 * share}%`);
  r.append(start, ...end.filter(Boolean));
  return r;
}

function list(id, rows, empty = "none") {
  $(id).querySelector(".rows").replaceChildren(...(rows.length ? rows : [el("p", "none", empty)]));
}

const sessions = () => [...(stats.current.startedAt || live() ? [stats.current] : []), ...stats.history];
const sessionKey = (s) => (s === stats.current ? "" : s.startedAt);

function sessionRow(key) {
  const b = el("button", "row");
  const lead = el("span", "lead");
  lead.append(el("span", "name"), el("span", "state"));
  b.append(lead, ...Array.from({ length: 5 }, () => el("span", "num")), el("span", "mix"));
  b.dataset.key = key;
  b.onclick = () => { ui.shown = key; update(); };
  return b;
}

function renderSessions(model, layerName) {
  const box = $("sessions").querySelector(".rows");
  const all = sessions();
  const keys = all.map(sessionKey);
  if (keys.length !== box.children.length || keys.some((key, i) => box.children[i].dataset.key !== key)) box.replaceChildren(...keys.map(sessionRow));
  all.forEach((s, i) => {
    const current = s === stats.current;
    const b = box.children[i];
    const [name, state] = b.querySelector(".lead").children;
    const mix = b.querySelector(".mix");
    b.classList.toggle("on", s === shown());
    name.textContent = s.label || (current ? "current" : "unlabeled");
    state.textContent = current ? stats.status : when(s.startedAt);
    state.className = current ? `state ${stats.status}` : "state";
    [
      clock(s.elapsedSec),
      count(s.totals.presses),
      percent(s.totals.corrections, s.totals.typed, 1),
      count(sum(s.binds, (x) => x.presses)),
      percent(s.mouse.activeSec, s.elapsedSec),
    ].forEach((text, n) => { b.querySelectorAll(".num")[n].textContent = text; });
    const total = sum(Object.values(s.layers), (l) => l.presses);
    const shares = model.layers.filter((n) => s.layers[n]?.presses).map((n) => [n, s.layers[n].presses / total]);
    mix.title = shares.map(([n, share]) => `${layerName(n)} ${Math.round(100 * share)}%`).join("  ");
    mix.replaceChildren(...shares.map(([n, share]) => {
      const part = el("i");
      part.dataset.layer = n;
      part.style.width = `${100 * share}%`;
      return part;
    }));
  });
}

function renderLists(model, layerName, comboText) {
  const session = shown();
  const all = cells(session, model);

  const worst = all.filter((c) => rate(c) > 0).sort((a, b) => rate(b) - rate(a) || b.backspaced - a.backspaced).slice(0, TOP);
  const groups = [...Map.groupBy(worst, (c) => c.layer)].flatMap(([layer, group]) => [
    el("h3", "", layerName(layer)),
    ...group.map((c) => {
      const cap = el("kbd", "", c.eff.legend.main.replace(/\n/g, " "));
      cap.dataset.layer = layer;
      const r = row("bad", rate(c) / rate(worst[0]), [cap],
        [el("span", "of", `${c.backspaced}/${c.presses}`), el("span", "num", percent(c.backspaced, c.presses))]);
      r.title = `${c.backspaced} of ${c.presses} presses backspaced`;
      return r;
    }),
  ]);
  list("backspaced", groups, all.some((c) => c.backspaced) ? `No backspaced keys with at least ${MIN_PRESSES} presses` : "No backspaced keys");

  const symbols = new Map();
  for (const c of all) {
    const s = symbol(c.eff);
    if (s) symbols.set(s, (symbols.get(s) ?? 0) + c.presses);
  }
  const top = [...symbols].sort((a, b) => b[1] - a[1]).slice(0, TOP);
  list("symbols", top.map(([s, n]) => row("", n / top[0][1], [el("kbd", "", s)], [el("span", "num", count(n))])));

  const binds = session.binds.toSorted((a, b) => b.presses - a.presses).slice(0, TOP);
  list("binds", binds.map((b) => {
    const r = row("", b.presses / binds[0].presses,
      [el("span", "name", names.hyprland?.[b.label]?.name ?? b.label), el("span", "aside", comboText(b.chord))],
      [b.misfires ? el("span", "of miss", `${b.misfires} misfired`) : null, el("span", "num", count(b.presses))]);
    if (b.misfires) r.title = `${b.misfires} of ${b.presses} followed within 2 s by a different bind of the same family`;
    return r;
  }));
}

function draw({ model, layerName, comboText }) {
  $("session").hidden = missing;
  $("stats").hidden = missing || !sessions().length;
  $("nostats").hidden = !missing;
  if (missing) return;
  renderSession();
  if ($("stats").hidden) return;
  renderSessions(model, layerName);
  renderLists(model, layerName, comboText);
}

export function render(view) {
  const below = $("below");
  below.hidden = !view.show || (!stats && !missing);
  if (below.hidden) return;
  try {
    draw(view);
  } catch (err) {
    console.error(err);
    $("session").hidden = false;
    $("stats").hidden = true;
    $("capture").replaceChildren(el("span", "error", `stats display failed: ${err.message}`));
  }
}
