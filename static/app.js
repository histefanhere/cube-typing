import {
  connectSmartPuzzle,
  debugKeyboardConnect,
} from "cubing/bluetooth";
import { TOP_100, SNIPPETS } from "./words.js";
import { CubeView, parseMove } from "./cube3d.js";
import { Gyro } from "./gyro.js";
import { CubeSolver } from "./solver.js";
import { KeyMap } from "./keymap.js";
import { typeKey } from "./typer.js";

const debug = new URL(location.href).searchParams.get("debug-keyboard") === "true";
const $ = (id) => document.getElementById(id);

const connectButton = $("connect");
const statusText = $("status");
const statusDot = $("statusDot");
const testInput = $("testInput");

/**
 * A settings popover: its button toggles it; a click outside or Escape closes it.
 * Opening one closes any other. It is pinned to the window just below its button
 * (position: fixed), so it floats above every panel and is never clipped by one.
 */
const popovers = [];
function popover(btn, pop, { onEscape } = {}) {
  const GAP = 8, MARGIN = 8;
  const place = () => {
    const r = btn.getBoundingClientRect();
    const top = r.bottom + GAP;
    pop.style.top = top + "px";
    pop.style.maxHeight = Math.max(120, innerHeight - top - MARGIN) + "px";
    // right-align with the button, but keep the whole popover on screen
    const w = pop.offsetWidth;
    pop.style.left = Math.min(Math.max(MARGIN, r.right - w), innerWidth - w - MARGIN) + "px";
  };
  const set = (open) => {
    if (open) popovers.forEach((p) => p !== api && p.close());
    pop.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
    if (open) place();
  };
  // follow the button if the page scrolls or resizes while it's open
  addEventListener("resize", () => { if (!pop.hidden) place(); });
  addEventListener("scroll", () => { if (!pop.hidden) place(); }, true);
  const api = { close: () => set(false) };
  popovers.push(api);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    set(pop.hidden);
  });
  document.addEventListener("click", (e) => {
    if (!pop.hidden && !pop.contains(e.target)) set(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !pop.hidden) { set(false); onEscape?.(); }
  });
  return api;
}

/* ------------------------------------------------------------------ */
/* Logs                                                                */
/* ------------------------------------------------------------------ */

const MAX_LOG_ROWS = 500;

function timeStamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3).slice(0, 2)}`;
}

class Log {
  constructor(el, countEl, emptyText) {
    this.el = el;
    this.countEl = countEl;
    this.emptyText = emptyText;
    this.count = 0;
    this.clear();
  }
  clear() {
    this.count = 0;
    if (this.countEl) this.countEl.textContent = "0";
    this.el.replaceChildren();
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = this.emptyText;
    this.el.appendChild(e);
  }
  /** parts: array of strings or [text, className] pairs */
  add(parts, cls = "") {
    if (this.count === 0) this.el.replaceChildren();
    const stick = this.el.scrollTop + this.el.clientHeight >= this.el.scrollHeight - 8;

    const row = document.createElement("div");
    row.className = "row";
    const t = document.createElement("span");
    t.className = "t";
    t.textContent = timeStamp();
    const msg = document.createElement("span");
    msg.className = "msg " + cls;
    for (const part of [].concat(parts)) {
      const [text, c] = Array.isArray(part) ? part : [part, ""];
      const s = document.createElement("span");
      if (c) s.className = c;
      s.textContent = text;
      msg.appendChild(s);
    }
    row.append(t, msg);
    this.el.appendChild(row);
    while (this.el.childElementCount > MAX_LOG_ROWS) this.el.firstElementChild.remove();

    this.count++;
    if (this.countEl) this.countEl.textContent = String(this.count);
    if (stick) this.el.scrollTop = this.el.scrollHeight;
    return msg;
  }
}

const logs = {
  logMoves: new Log($("logMoves"), $("countMoves"), "Give the cube a twist 🌀 and moves land here."),
  logOutput: new Log($("logOutput"), $("countOutput"), "Keys and layer hops show up here ⌨️"),
  logSystem: new Log($("logSystem"), null, ""),
};
const sys = (text, cls = "") => logs.logSystem.add(text, cls);

document.querySelectorAll("[data-clear]").forEach((b) =>
  b.addEventListener("click", () => logs[b.dataset.clear].clear())
);

/* ------------------------------------------------------------------ */
/* Layer / mapping panel                                               */
/* ------------------------------------------------------------------ */

const FACES = ["R", "L", "U", "D", "F", "B"];
const MOVES = FACES.flatMap((f) => [f, f + "'"]);
let config = null;
let currentLayer = null;
let layerTimer = null;

function prettyKey(v) {
  if (typeof v !== "string") return String(v);
  if (v.startsWith("Key.")) {
    return { backspace: "⌫", space: "␣", enter: "⏎" }[v.slice(4)] ?? v.slice(4);
  }
  return v;
}

function setLayer(layer) {
  if (layer === currentLayer) return;
  currentLayer = layer;
  renderMapping();
}

function renderMapping() {
  $("mappingLayer").textContent = currentLayer ?? "";
  if (!config) return;
  placeMapRows();
  cubeView.setMapping(solving ? solveLabels() : cubeLabels(config.layers[currentLayer] ?? {}));
  renderHint();
}

/* --- graphical view: one row per layer, one column per move ------- */

const SVG_NS = "http://www.w3.org/2000/svg";
// column order: mirrored pairs fanning out from U'/U in the middle
const MAP_MOVES = ["D", "L'", "L", "F'", "B", "U'", "U", "B'", "F", "R'", "R", "D'"];
// cubing.js default sticker colors
const FACE_COLORS = { U: "#f4f4f4", D: "#ffd23f", F: "#3ccf6e", B: "#3f8cff", R: "#ff4d4d", L: "#ff9a2e" };

/* --- live 3D cube with what each move types drawn on it ------------ */
const cubeView = new CubeView($("cubeView"), { colors: FACE_COLORS });
if (debug) window.cubeView = cubeView; // poke at it from the console

/** Label per move for the cube overlay, from a layer's mapping. */
function cubeLabels(layer) {
  return Object.fromEntries(MOVES.map((mv) => {
    const val = layer[mv];
    if (val == null) return [mv, { text: "", kind: "none" }];
    // layer names like "bottom_row" read fine as just "bottom" on a small pill
    if (val in config.layers) return [mv, { text: shortLayer(layerWord(val)), kind: "layer" }];
    return [mv, { text: prettyKey(val), kind: "key" }];
  }));
}

/* --- live cube settings popover --- */
const cubeSettings = popover($("cubeSettingsBtn"), $("cubeSettingsPop"));

const labelsToggle = $("cubeLabelsToggle");
function setCubeLabels(show) {
  cubeView.setLabelsVisible(show);
  labelsToggle.checked = show;
  localStorage.setItem("cubeLabels", show ? "on" : "off");
}
setCubeLabels(localStorage.getItem("cubeLabels") !== "off");
labelsToggle.addEventListener("change", () => setCubeLabels(labelsToggle.checked));

const seeThroughToggle = $("cubeSeeThroughToggle");
function setSeeThrough(on) {
  cubeView.setSeeThrough(on);
  seeThroughToggle.checked = on;
  localStorage.setItem("cubeSeeThrough", on ? "on" : "off");
}
setSeeThrough(localStorage.getItem("cubeSeeThrough") === "on");
seeThroughToggle.addEventListener("change", () => setSeeThrough(seeThroughToggle.checked));
const simpleToggle = $("cubeSimpleToggle");
function setSimpleCube(on) {
  cubeView.setSimple(on);
  simpleToggle.checked = on;
  localStorage.setItem("cubeSimple", on ? "on" : "off");
}
setSimpleCube(localStorage.getItem("cubeSimple") === "on");
simpleToggle.addEventListener("change", () => setSimpleCube(simpleToggle.checked));
$("resetViewBtn").addEventListener("click", () => cubeView.resetView());

/* --- gyroscope: turn the on-screen cube with the physical one ------ */
const gyroFollowToggle = $("gyroFollowToggle");
const gyroCal = $("gyroCal");
let gyroFollow = localStorage.getItem("gyroFollow") !== "off";
let gyroCalTimer = null;

const gyro = new Gyro({
  onRotation: (q) => { if (gyroFollow) cubeView.setOrientation(q); },
  onFirstData: () => {
    $("gyroCalBtn").disabled = false;
    $("gyroDesc").textContent = "Turn the live cube with the one in your hand";
    sys(["Cube reports its orientation: the live cube follows it. ", ["Calibrate", "muted"], " to set the home pose."]);
  },
  onTeach: (state) => renderGyroCal(state),
});
if (debug) window.gyro = gyro;

function setGyroFollow(on) {
  gyroFollow = on;
  localStorage.setItem("gyroFollow", on ? "on" : "off");
  gyroFollowToggle.checked = on;
  if (on && gyro.hasData) cubeView.setOrientation(gyro.screenRotation());
  else cubeView.clearOrientation();
}
setGyroFollow(gyroFollow);
gyroFollowToggle.addEventListener("change", () => setGyroFollow(gyroFollowToggle.checked));

/** Fill the calibration card. `state` comes from the Gyro, or { status: "home" } to start. */
function renderGyroCal(state) {
  if (state.status === "progress") {
    // only the meter changes while a turn is in progress
    const bar = gyroCal.querySelector(".meter i");
    if (bar) bar.style.width = Math.round(state.progress * 100) + "%";
    return;
  }
  clearTimeout(gyroCalTimer);
  const btn = (text, onClick, cls = "") => {
    const b = document.createElement("button");
    b.textContent = text;
    if (cls) b.className = cls;
    b.addEventListener("click", onClick);
    return b;
  };
  const card = (title, html, buttons = [], progress = null) => {
    const h = document.createElement("h3");
    h.textContent = title;
    const p = document.createElement("p");
    p.innerHTML = html;
    const parts = [h, p];
    if (progress != null) {
      const meter = document.createElement("div");
      meter.className = "meter";
      meter.innerHTML = `<i style="width:${Math.round(progress * 100)}%"></i>`;
      parts.push(meter);
    }
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(...buttons);
    parts.push(actions);
    gyroCal.replaceChildren(...parts);
    gyroCal.hidden = false;
  };
  const close = () => { gyro.cancelTeach(); gyroCal.hidden = true; };
  const closeSoon = () => { gyroCalTimer = setTimeout(close, 2500); };

  if (state.status === "home") {
    card("Calibrate the gyroscope",
      "Hold the cube with <b>white on top</b> and <b>green facing you</b>, then set it as home." +
      (gyro.axesTaught ? "" : " First time? Teach the axes too, so turns go the right way on screen."), [
        btn("Set home", () => {
          gyro.setHome();
          card("Home set ✓", "The live cube now matches how you're holding it.", [btn("Close", close, "ghost")]);
          closeSoon();
          sys("Gyro home pose set.", "ok");
        }),
        btn(gyro.axesTaught ? "Set home + re-teach axes" : "Set home + teach axes", () => {
          gyro.setHome();
          gyro.startTeach();
        }, gyro.axesTaught ? "ghost" : ""),
        ...(gyro.axesTaught ? [btn("Forget axes", () => {
          gyro.forgetAxes();
          renderGyroCal({ status: "home" });
          sys("Gyro axes reset to the default.", "muted");
        }, "ghost")] : []),
        btn("Cancel", close, "ghost"),
      ]);
  } else if (state.status === "step") {
    const text = {
      tip: "<b>Tip the top of the cube towards you</b>, about a quarter turn, and hold it there.",
      turn: "Now <b>turn it so the red face points at you</b>, about a quarter turn, and hold it.",
      roll: "Last one: <b>roll it clockwise like a steering wheel</b>, top going right, about a quarter turn, and hold it.",
    }[state.step];
    card(`Teach axes · ${state.index + 1}/${state.count}`, text, [btn("Cancel", close, "ghost")], 0);
  } else if (state.status === "done") {
    card("Axes learned ✓", "The live cube should now turn just like the one in your hand. If it drifts, hold it at home and use <b>Calibrate → Set home</b>.", [btn("Close", close, "ghost")]);
    closeSoon();
    sys("Gyro axes learned and saved.", "ok");
  } else if (state.status === "error") {
    card("That didn't work", "The turns were too alike to tell the axes apart. Follow each step's direction, about a quarter turn each, and try again.", [
      btn("Try again", () => renderGyroCal({ status: "home" })),
      btn("Close", close, "ghost"),
    ]);
  }
}
$("gyroCalBtn").addEventListener("click", () => {
  cubeSettings.close(); // get out of the way: the card sits on the cube
  gyro.cancelTeach();
  renderGyroCal({ status: "home" });
});

function svgEl(tag, attrs = {}, text) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}

/**
 * Circular arrow (300° arc + arrowhead) around (cx, cy), like a refresh icon.
 * Clockwise: head at the top pointing right. Counter-clockwise: its mirror image.
 */
function rotationArrow(cx, cy, r, clockwise, color) {
  const rad = (d) => (d * Math.PI) / 180;
  // 300° arc ending at the top, so the head points sideways along the turn
  const a0 = clockwise ? -30 : 210;
  const a1 = clockwise ? 270 : -90;
  const pt = (a) => [cx + r * Math.cos(rad(a)), cy + r * Math.sin(rad(a))];
  const [sx, sy] = pt(a0), [ex, ey] = pt(a1);
  const g = svgEl("g", { class: "net-arrow", stroke: color });
  g.appendChild(svgEl("path", { d: `M${sx} ${sy} A${r} ${r} 0 1 ${clockwise ? 1 : 0} ${ex} ${ey}` }));
  // arrowhead: tangent t points in the direction of travel, n points outward
  const s = clockwise ? 1 : -1;
  const t = [-Math.sin(rad(a1)) * s, Math.cos(rad(a1)) * s];
  const n = [Math.cos(rad(a1)), Math.sin(rad(a1))];
  const fwd = 5, back = 2.5, W = 4; // head length = fwd + back, half-width = W
  const tip = [ex + t[0] * fwd, ey + t[1] * fwd];
  const b1 = [ex - t[0] * back + n[0] * W, ey - t[1] * back + n[1] * W];
  const b2 = [ex - t[0] * back - n[0] * W, ey - t[1] * back - n[1] * W];
  g.appendChild(svgEl("path", { d: `M${b1} L${tip} L${b2} Z`, fill: color, "stroke-linejoin": "round", "stroke-width": 1 }));
  return g;
}

function shortLayer(name) {
  return name.length > 7 ? name.slice(0, 6) + "…" : name;
}

/** Layer names like "bottom_row" read fine as just "bottom" in a tight spot. */
const layerWord = (name) => name.split(/[_\s-]/)[0];

/** Small rotation-arrow icon with the move's name inside, for the column headers. */
function moveIcon(mv) {
  const svg = svgEl("svg", { viewBox: "-17 -17 34 34", "aria-hidden": "true" });
  svg.appendChild(rotationArrow(0, 0, 12, !mv.endsWith("'"), FACE_COLORS[mv[0]]));
  svg.appendChild(svgEl("text", { class: "map-mv", x: 0, y: 3.5, "text-anchor": "middle" }, mv));
  return svg;
}

const mapRows = new Map(); // layer name -> row element
let mapActive = null;      // layer the rows were last placed for

/** Build the move header and one row per layer. Positioning happens in placeMapRows. */
function buildMapping() {
  const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls, ...(text != null && { textContent: text }) });
  const head = el("div", "map-head");
  head.appendChild(el("span", "map-label"));
  for (const mv of MAP_MOVES) {
    const h = el("span", "map-move");
    h.dataset.face = mv[0];
    h.title = mv;
    h.appendChild(moveIcon(mv));
    head.appendChild(h);
  }

  const drum = el("div", "map-drum");
  const names = Object.keys(config.layers);
  drum.style.setProperty("--rows", names.length);
  drum.style.setProperty("--mid", Math.floor(names.length / 2));
  mapRows.clear();
  mapActive = null;
  for (const name of names) {
    const layer = config.layers[name];
    const row = el("div", "map-row inactive");
    row.dataset.layer = name;
    row.appendChild(el("span", "map-label", layerWord(name))).title = name;
    for (const mv of MAP_MOVES) {
      const val = layer[mv];
      const isLayer = val != null && val in config.layers;
      const c = el("span", "map-cell" + (isLayer ? " is-layer" : "") + (val == null ? " unmapped" : ""));
      c.dataset.move = mv;
      c.title = `${mv}: ${val == null ? "unmapped" : isLayer ? `switch to layer "${val}"` : `types ${prettyKey(val)}`}`;
      if (isLayer) {
        c.append(el("small", "", layerWord(val))); // the layer colour marks it as a switch
      } else {
        c.textContent = val == null ? "·" : prettyKey(val);
      }
      row.appendChild(c);
    }
    mapRows.set(name, row);
    drum.appendChild(row);
  }
  $("mappingNet").replaceChildren(head, drum);
  $("mappingNet").setAttribute("aria-label", "What each move does on every layer; the active layer is the middle row");
}

/**
 * Spin the rows like a drum so the active layer sits in the middle slot, keeping
 * their cyclic order. A row that wraps around slides out one edge and in the other.
 */
function placeMapRows() {
  const names = [...mapRows.keys()];
  const n = names.length, mid = Math.floor(n / 2);
  const ai = names.indexOf(currentLayer);
  if (!n || ai < 0) return;
  const slotOf = (i, a) => (((i - a + mid) % n) + n) % n;
  const prev = names.indexOf(mapActive);
  // rotate the shortest way round
  let d = prev < 0 ? 0 : ai - prev;
  if (d > n / 2) d -= n;
  if (d < -n / 2) d += n;
  const shift = -d, step = Math.sign(shift);
  const animate = prev >= 0 && d !== 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const T = (slot) => `translateY(${slot * 100}%)`;

  names.forEach((name, i) => {
    const row = mapRows.get(name);
    const to = slotOf(i, ai);
    row.style.transform = T(to);
    row.classList.toggle("inactive", i !== ai);
    row.classList.toggle("active", i === ai);
    if (!animate) return;
    row.getAnimations().forEach((a) => a.cancel());
    const from = slotOf(i, prev);
    if (from + shift === to) {
      row.animate([{ transform: T(from) }, { transform: T(to) }],
        { duration: 320, easing: "cubic-bezier(.34, 1.35, .64, 1)" });
    } else {
      // wrap: leave past one edge (quickly, so the row taking its place doesn't
      // run into it), then come back in from the other
      row.animate([
        { transform: T(from), opacity: 1, easing: "ease-out" },
        { transform: T(from + step), opacity: 0, offset: 0.45 },
        { transform: T(to - step), opacity: 0, offset: 0.45, easing: "cubic-bezier(.34, 1.35, .64, 1)" },
        { transform: T(to), opacity: 1 },
      ], { duration: 320 });
    }
  });
  mapActive = currentLayer;
}

const mapCells = (layer, move) =>
  mapRows.get(layer)?.querySelectorAll(`.map-cell[data-move="${CSS.escape(move)}"]`) ?? [];

function flashMove(move, layer) {
  // Flash the move on the layer it was interpreted in.
  clearTimeout(layerTimer);
  setLayer(layer);
  const hits = mapCells(layer, move);
  hits.forEach((el) => el.classList.add("hit"));
  cubeView.flash(move);
  setTimeout(() => hits.forEach((el) => el.classList.remove("hit")), 180);
}

async function loadConfig() {
  try {
    const r = await fetch("config.json");
    if (!r.ok) throw new Error(`config.json: HTTP ${r.status}`);
    config = await r.json();
    keyMap = new KeyMap(config);
    buildMapping();
    setLayer(keyMap.layer);
    onConfigLoaded();
    sys(["Loaded mapping: ", [Object.keys(config.layers).length + " layers", "muted"], ", start layer ", [config.initial_layer, "layer-name"]]);
    sys(config.output === "system"
      ? ["Keys are pressed ", ["system-wide", "layer-name"], " by the local server"]
      : ["Keys are typed into ", ["this page", "layer-name"]]);
  } catch (e) {
    sys("Could not load config: " + (e?.message ?? e), "err");
  }
}

/* ------------------------------------------------------------------ */
/* Moves                                                               */
/* ------------------------------------------------------------------ */

let totalMoves = 0;
let lastMoveTimer = null;
let keyMap = null;                  // layer state; set once the config loads
let pressQueue = Promise.resolve(); // keeps system-wide presses in order

/** Press a layout key: in this page, or system-wide through the local server. */
function outputKey(key) {
  if (config.output !== "system") {
    typeKey(key, testInput);
    return;
  }
  const press = pressQueue.then(async () => {
    const r = await fetch("api/press", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
    });
    const res = await r.json().catch(() => ({}));
    if (!r.ok || !res.ok) throw new Error(res.error ?? `HTTP ${r.status}`);
  });
  pressQueue = press.catch(() => {});
  return press;
}

function showLastMove(s) {
  const el = $("lastMove");
  el.replaceChildren();
  const small = document.createElement("small");
  small.textContent = "LAST MOVE";
  el.append(small, s);
  el.style.opacity = ".9";
  el.classList.remove("pop");
  void el.offsetWidth; // restart the pop animation
  el.classList.add("pop");
  clearTimeout(lastMoveTimer);
  lastMoveTimer = setTimeout(() => (el.style.opacity = ".25"), 1500);
}

function postMove(moveStr) {
  const row = logs.logMoves.add([[moveStr, "mv-name"], " ", ["…", "muted"]]);
  if (!keyMap) {
    row.lastChild.textContent = "ignored";
    row.lastChild.className = "err";
    sys("Move ignored: the mapping hasn't loaded", "err");
    return;
  }
  const res = keyMap.handleMove(moveStr);

  const result = row.lastChild;
  result.className = "";
  result.replaceChildren();
  const arrow = document.createElement("span");
  arrow.className = "arrow";
  arrow.textContent = "→ ";
  const tag = document.createElement("span");
  tag.className = "tag " + res.action;

  if (res.action === "key") {
    tag.textContent = prettyKey(res.value);
    logs.logOutput.add([["key ", "muted"], [prettyKey(res.value), "tag key"], ["  via " + moveStr + " on ", "muted"], [res.layer_before, "layer-name"]]);
    try {
      outputKey(res.value)?.catch((e) => sys(`Pressing ${prettyKey(res.value)} failed: ` + (e?.message ?? e), "err"));
    } catch (e) {
      sys(`Typing ${prettyKey(res.value)} failed: ` + (e?.message ?? e), "err");
    }
  } else if (res.action === "layer") {
    tag.textContent = res.value;
    logs.logOutput.add([["layer ", "muted"], [res.layer_before, "layer-name"], [" → ", "arrow"], [res.value, "layer-name"]]);
  } else if (res.action === "none") {
    tag.textContent = "unmapped";
  } else {
    tag.textContent = "error";
    sys("Move handling error: " + res.value, "err");
  }
  result.append(arrow, tag);

  if (res.action !== "error") {
    flashMove(moveStr, res.layer_before);
    // let the flash register before swapping to the new layer's mapping
    if (res.layer !== currentLayer) layerTimer = setTimeout(() => setLayer(res.layer), 160);
  }
}

/* --- header logo: a tiny cube that turns along with the real one --- */
const logo = document.querySelector(".logo");
const LOGO_TILT = -8; // matches the resting rotate() in the CSS
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
let logoAnim = null, logoPending = 0;

/** Rotate the logo's 3x3 sticker colors by quarter turns (positive = clockwise). */
function turnLogoStickers(turns) {
  const cells = [...logo.children];
  for (let n = ((turns % 4) + 4) % 4; n > 0; n--) {
    const old = cells.map((c) => c.style.background);
    // clockwise: the sticker at (row, col) moves to (col, 2 - row)
    cells.forEach((c, i) => (c.style.background = old[(2 - (i % 3)) * 3 + Math.floor(i / 3)]));
  }
}

/** Spin the logo a quarter (or half) turn in the move's direction, glowing in the face's color. */
function twistLogo(move) {
  const turns = (move.includes("2") ? 2 : 1) * (move.includes("'") ? -1 : 1);
  // finish any running twist at once so rapid moves never fall behind
  if (logoAnim) { logoAnim.cancel(); turnLogoStickers(logoPending); logoAnim = null; }
  if (reduceMotion.matches) { turnLogoStickers(turns); return; }

  const rest = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  const glow = FACE_COLORS[move[0]?.toUpperCase()] ?? rest;
  logoPending = turns;
  logoAnim = logo.animate([
    { transform: `rotate(${LOGO_TILT}deg) scale(1)`, boxShadow: `0 0 0 3px ${glow}` },
    { transform: `rotate(${LOGO_TILT + 45 * turns}deg) scale(1.18)`, offset: 0.5 },
    { transform: `rotate(${LOGO_TILT + 90 * turns}deg) scale(1)`, boxShadow: `3px 3px 0 ${rest}` },
  ], { duration: 280 + 80 * Math.abs(turns), easing: "cubic-bezier(.34, 1.4, .64, 1)" });
  // once the spin lands, swap the colors and snap back: the result looks identical
  logoAnim.onfinish = () => { turnLogoStickers(turns); logoAnim = null; };
}

function onMove(leaf) {
  const s = leaf && typeof leaf.toString === "function" ? leaf.toString() : String(leaf);
  solver.applyMove(s);
  showLastMove(s);
  twistLogo(s);
  cubeView.applyMove(s);
  if (solving) { solveMove(s); return; } // solving types nothing
  solveCard.hidden = true; // twisting on after a solve: back to typing
  totalMoves++;
  updateMovesPerChar();
  postMove(s);
}

/** Reset the on-screen cube to solved, to resync it with a solved physical cube. */
function resetCubeView() {
  if (solving) stopSolve();
  solver.reset();
  cubeView.reset();
  const el = $("lastMove");
  el.replaceChildren();
  const small = document.createElement("small");
  small.textContent = "LAST MOVE";
  el.append(small, "—");
  el.style.opacity = ".9";
  sys("Cube view reset to solved.", "muted");
}

$("resetCube").addEventListener("click", resetCubeView);

/* ------------------------------------------------------------------ */
/* Solve mode: guide the cube back to solved in the fewest turns        */
/* ------------------------------------------------------------------ */

const solver = new CubeSolver();
if (debug) Object.assign(window, { solver, cubeMove: onMove }); // try solving from the console
const solveBtn = $("solveBtn");
const solveCard = $("solveCard");
const OPPOSITE = { U: "D", D: "U", R: "L", L: "R", F: "B", B: "F" };

/**
 * The solve in progress, or null while typing.
 *  plan:    turns still to make, as { face, amt } with amt the clockwise quarter
 *           turns (1, 2 or 3); null until the solver's first answer arrives
 *  optimal: the plan is proven to be the fewest turns
 *  patched: the cube left the plan and the plan was fixed up by hand; a better
 *           one is on its way from the solver
 */
let solving = null;

const stepName = ({ face, amt }) => face + ["", "", "2", "'"][amt];
const planTurns = (plan) => plan.reduce((n, t) => n + (t.amt === 2 ? 2 : 1), 0);
/** The quarter turn that starts a step. A half turn works either way; show it clockwise. */
const stepMove = ({ face, amt }) => face + (amt === 3 ? "'" : "");
const quarterTurns = (turns) => ((turns % 4) + 4) % 4;

function toPlan(moves) {
  return moves.map((mv) => {
    const m = parseMove(mv);
    return { face: m.face, amt: quarterTurns(m.turns) };
  });
}

/**
 * Put a turn in front of the plan, merging it with the first turn of the same
 * face (which may sit behind a turn of the opposite face: those commute).
 */
function prependStep(plan, step) {
  const j = plan[0]?.face === OPPOSITE[step.face] && plan[1]?.face === step.face ? 1 : 0;
  if (plan[j]?.face !== step.face) { plan.unshift(step); return; }
  const amt = (plan[j].amt + step.amt) % 4;
  if (amt) plan[j] = { face: step.face, amt };
  else plan.splice(j, 1);
}

async function startSolve() {
  if (solving) { stopSolve(); return; }
  await solver.ready;
  if (solver.isSolved()) { showSolveDone(null); return; }
  solving = { plan: null, optimal: false, patched: false, offPlan: false, busy: false, error: null,
              turns: 0, startTime: performance.now(), firstPlan: null, firstOptimal: false };
  cubeView.setLabelsVisible(true); // the guide lives on the cube
  sys(["Solve mode on: ", ["moves won't type anything until the cube is solved.", "muted"]]);
  renderSolve();
  runSolve();
}

function stopSolve() {
  solving = null;
  solveCard.hidden = true;
  cubeView.setLabelsVisible(labelsToggle.checked);
  renderSolve();
  sys("Solve mode off: back to typing.", "muted");
}

/** Ask the solver for the way back from the cube's current state. */
async function runSolve() {
  const s = solving;
  if (!s || s.busy) return;
  s.busy = true;
  s.error = null;
  const at = s.turns;
  let res;
  try {
    res = await solver.solve();
  } catch (err) {
    if (solving !== s) return;
    s.busy = false;
    s.error = err?.message ?? String(err);
    sys("Solver error: " + s.error, "err");
    renderSolve();
    return;
  }
  if (solving !== s) return;
  s.busy = false;
  if (s.turns !== at) {
    // the cube moved while the solver was thinking, so this answer is for an old state
    if (!s.plan || s.patched) runSolve();
    return;
  }
  const plan = toPlan(res.moves);
  if (!s.plan || planTurns(plan) <= planTurns(s.plan)) {
    s.plan = plan;
    s.optimal = res.optimal;
  }
  s.patched = false;
  if (s.firstPlan == null) {
    s.firstPlan = planTurns(s.plan);
    s.firstOptimal = s.optimal;
    sys(["Solution: ", [s.plan.map(stepName).join(" "), "mv-name"],
      ["  " + s.firstPlan + " turns, " + (s.optimal ? "the fewest possible" : "the shortest found in time"), "muted"]]);
  }
  renderSolve();
}

/** A move made while solving: follow the plan, or adjust it if the cube went elsewhere. */
function solveMove(mv) {
  const s = solving;
  s.turns++;
  cubeView.flash(mv);
  logs.logMoves.add([[mv, "mv-name"], " ", ["→ ", "arrow"], ["solve", "tag solve"]]);
  if (solver.isSolved()) { finishSolve(); return; }

  const m = parseMove(mv);
  if (!m) {
    s.plan = null; // not a face turn: start over from the new state
  } else if (s.plan) {
    const before = planTurns(s.plan);
    // the plan from here is: undo this move, then the old plan
    prependStep(s.plan, { face: m.face, amt: quarterTurns(-m.turns) });
    s.offPlan = planTurns(s.plan) >= before;
    if (s.offPlan) {
      s.optimal = false;
      s.patched = true;
    }
  }
  if (!s.plan || s.patched) runSolve();
  renderSolve();
}

function finishSolve() {
  const s = solving;
  solving = null;
  cubeView.setLabelsVisible(labelsToggle.checked);
  renderSolve();
  showSolveDone(s);
  burstConfetti();
  sys([["Solved! ", "ok"], `${s.turns} turns in ${((performance.now() - s.startTime) / 1000).toFixed(1)}s`]);
}

/** The card shown once the cube is solved; null when it already was. */
function showSolveDone(s) {
  const stat = (name, value) => `<div><div class="label">${name}</div><div class="value">${value}</div></div>`;
  if (!s) {
    solveCard.innerHTML = `
      <div class="pb">✨ Already solved</div>
      <div class="solve-text">The live cube is solved, so there's nothing to do.<br>
        If yours isn't, solve it by hand and use <b>Settings → Reset to solved</b> to resync.</div>
      <div class="actions"><button id="solveDoneBtn">Back to typing</button></div>`;
  } else {
    const secs = (performance.now() - s.startTime) / 1000;
    solveCard.innerHTML = `
      <div class="pb is-pb">🎉 Solved!</div>
      <div class="big">${s.turns}<small>turns</small></div>
      <div class="grid">
        ${stat("Time", secs.toFixed(1) + "s")}
        ${s.firstPlan != null ? stat(s.firstOptimal ? "Fewest possible" : "Plan", s.firstPlan) : ""}
        ${s.firstPlan != null ? stat("Extra turns", Math.max(0, s.turns - s.firstPlan)) : ""}
      </div>
      <div class="actions"><button id="solveDoneBtn">Back to typing</button>
        <span class="muted">or just keep twisting</span></div>`;
  }
  solveCard.hidden = false;
  $("solveDoneBtn").addEventListener("click", () => { solveCard.hidden = true; testInput.focus(); });
}

function renderSolve() {
  solveBtn.classList.toggle("active", !!solving);
  solveBtn.textContent = solving ? "✕ Stop solving" : "🧩 Solve";
  solveBtn.setAttribute("aria-pressed", String(!!solving));
  if (solving) renderSolveCard();
  // cube labels, the hint bar and the layout diagram all follow the mode
  if (config) renderMapping();
  else { cubeView.setMapping(solving ? solveLabels() : {}); renderHint(); }
}

function renderSolveCard() {
  const s = solving;
  const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls, ...(text != null && { textContent: text }) });
  const button = (text, onClick, cls = "") => {
    const b = el("button", cls, text);
    b.addEventListener("click", onClick);
    return b;
  };
  const parts = [el("div", "pb", "🧩 Solve mode · typing paused")];

  if (s.error && !s.plan) {
    parts.push(el("div", "solve-text", "The solver ran into a problem: " + s.error),
      el("div", "actions"));
    parts.at(-1).append(button("Try again", runSolve), button("Stop solving", stopSolve, "ghost"));
  } else if (!s.plan) {
    parts.push(el("div", "big thinking", "…"), el("div", "solve-text", "Finding the fewest turns back to solved…"),
      el("div", "actions"));
    parts.at(-1).append(button("Stop solving", stopSolve, "ghost"));
  } else {
    const plan = s.plan, left = planTurns(plan);
    parts.push(el("div", "next-label", "Next turn"));
    parts.push(el("div", "big", stepName(plan[0])));
    if (plan[0].amt === 2) parts.push(el("div", "solve-text", "twice, either way round"));

    const seq = el("div", "solve-seq");
    plan.forEach((step, i) => seq.appendChild(kbd(stepName(step), i ? "" : "target")));
    parts.push(seq);

    const meter = el("div", "solve-meter");
    const total = Math.max(left, s.firstPlan ?? left);
    meter.appendChild(el("i")).style.width = Math.round((1 - left / total) * 100) + "%";
    parts.push(meter);

    const meta = el("div", "solve-text");
    meta.append(`${left} turn${left === 1 ? "" : "s"} to go · `);
    meta.append(s.optimal ? el("span", "ok", "✓ fewest possible")
      : s.busy ? el("span", "", "looking for a shorter way…")
      : el("span", "", "shortest found in time"));
    parts.push(meta);
    if (s.offPlan) parts.push(el("div", "solve-text warn", "That turn wasn't in the plan, so the plan has changed."));

    parts.push(el("div", "actions"));
    parts.at(-1).append(button("Stop solving", stopSolve, "ghost"));
  }
  solveCard.replaceChildren(...parts);
  solveCard.hidden = false;
}

/** Cube labels while solving: just the next turn. */
function solveLabels() {
  const next = solving?.plan?.[0];
  return Object.fromEntries(MOVES.map((mv) => [mv,
    next && mv === stepMove(next) ? { text: stepName(next), kind: "key" } : { text: "", kind: "none" }]));
}

/** The hint bar while solving, like the typing hint. Returns the move to highlight. */
function renderSolveHint() {
  const muted = (text) => Object.assign(document.createElement("span"), { textContent: text });
  hintBar.hidden = false;
  const plan = solving.plan;
  if (!plan) {
    hintBar.replaceChildren(muted("Solve"), muted(solving.error ? "the solver hit a problem" : "finding the fewest turns…"));
    return null;
  }
  const SHOW = 8;
  hintBar.replaceChildren(muted("Turn"), kbd(stepName(plan[0]), "target"));
  if (plan.length > 1) {
    hintBar.appendChild(muted("then"));
    plan.slice(1, SHOW).forEach((step, i) => {
      if (i) hintBar.appendChild(muted("→"));
      hintBar.appendChild(kbd(stepName(step)));
    });
    if (plan.length > SHOW) hintBar.appendChild(muted(`+${plan.length - SHOW} more`));
  } else {
    hintBar.appendChild(muted("and it's solved!"));
  }
  return stepMove(plan[0]);
}

solveBtn.addEventListener("click", startSolve);

/* ------------------------------------------------------------------ */
/* Connection                                                          */
/* ------------------------------------------------------------------ */

/** Show the connection state on the connect button: its label, status light and tooltip. */
function setStatus(text, state, title = text) {
  statusText.textContent = text;
  statusDot.className = "dot " + (state ?? "");
  connectButton.title = title;
}

async function connect() {
  connectButton.disabled = true;
  setStatus("Connecting…", "busy");
  sys(debug ? "Connecting (debug keyboard)…" : "Connecting to smart cube…", "muted");
  try {
    const puzzle = debug ? await debugKeyboardConnect() : await connectSmartPuzzle();
    setStatus("Connected", "ok");
    sys("Connected to puzzle.", "ok");
    testInput.focus();
    puzzle.addAlgLeafListener((e) => onMove(e.latestAlgLeaf));

    // Cubes with a gyroscope (e.g. GoCube, some GAN cubes) report orientation
    // here; the live cube and its move labels turn along with them.
    puzzle.addOrientationListener((e) => gyro.feed(e.quaternion));

    watchBattery(puzzle).catch((err) =>
      sys("Couldn't read the cube battery: " + (err?.message ?? err), "muted"));
  } catch (err) {
    setStatus("Retry connecting", "err", "Connection failed: click to try again");
    connectButton.disabled = false;
    sys("Connect error: " + (err?.message ?? err), "err");
  }
}

connectButton.addEventListener("click", connect);

/* ------------------------------------------------------------------ */
/* Battery                                                             */
/* ------------------------------------------------------------------ */

// cubing.js has no battery API for GoCube or GiiKER (cubing/cubing.js#17), so we
// ask the cube ourselves. Both work the same way: write a one-byte command to one
// characteristic and read the reply from a notifying one. The pieces we need come
// from cubing.js internals (`server` and the characteristic it reads moves from).
const BATTERY_POLL_MS = 60_000;

/**
 * GoCube: Nordic UART service, the same one cubing.js reads moves from.
 * Frames are 0x2A, length, type, payload…, checksum, 0x0D, 0x0A. A battery frame
 * is 7 bytes, which cubing.js's own handler reads as zero moves, so asking for
 * it doesn't produce phantom moves.
 */
async function goCubeBattery(puzzle) {
  const notify = puzzle.goCubeStateCharacteristic;
  if (!notify) return null;
  return {
    notify,
    write: await notify.service.getCharacteristic("6e400002-b5a3-f393-e0a9-e50e24dcca9e"),
    command: 0x32,
    parse: (v) => (v.byteLength >= 4 && v.getUint8(0) === 0x2a && v.getUint8(2) === 0x05
      ? v.getUint8(3) : null),
  };
}

/**
 * GiiKER (i3, i3S…): moves come from service aadb, but commands live on a second
 * service, aaaa: write 0xB5 to aaac and the reply on aaab is 0xB5, then the level
 * (see cubing/cubing.js#18). cubing.js never listens to aaab, so its move handling
 * is untouched. The cube also sends the reply by itself when the level changes.
 */
async function giikerBattery(puzzle) {
  if (puzzle.cubeCharacteristic?.uuid !== "0000aadc-0000-1000-8000-00805f9b34fb") return null;
  let service;
  try {
    service = await puzzle.server.getPrimaryService("0000aaaa-0000-1000-8000-00805f9b34fb");
  } catch (err) {
    // SecurityError: the browser wasn't allowed this service when the cube was picked
    // (cubing.js falls back to "show all devices" after two failed pairings, and that
    // list leaves it out). NotFoundError: this model doesn't have the service.
    throw new Error(err?.name === "SecurityError"
      ? "the browser blocked the GiiKER command service; reload the page and connect again"
      : err?.name === "NotFoundError"
        ? "this GiiKER model has no command service (aaaa)"
        : (err?.message ?? String(err)));
  }
  const notify = await service.getCharacteristic("0000aaab-0000-1000-8000-00805f9b34fb");
  await notify.startNotifications();
  return {
    notify,
    write: await service.getCharacteristic("0000aaac-0000-1000-8000-00805f9b34fb"),
    command: 0xb5,
    // csTimer, which reads GiiKER batteries fine, writes with a response
    preferResponse: true,
    // aaab only carries replies to commands, so anything else there is worth seeing
    logOther: true,
    parse: (v) => (v.byteLength >= 2 && v.getUint8(0) === 0xb5 ? v.getUint8(1) : null),
  };
}

const hex = (v) => [...new Uint8Array(v.buffer, v.byteOffset, v.byteLength)]
  .map((b) => b.toString(16).padStart(2, "0")).join(" ");

const batteryPill = $("batteryPill");

/** Show a 0–100 charge level in the header pill, or hide the pill for null. */
function showBattery(level) {
  batteryPill.hidden = level == null;
  if (level == null) return;
  level = Math.max(0, Math.min(100, Math.round(level)));
  $("batteryText").textContent = level + "%";
  $("batteryFill").style.width = level + "%";
  batteryPill.classList.toggle("low", level <= 30 && level > 15);
  batteryPill.classList.toggle("critical", level <= 15);
  batteryPill.title = `Cube battery: ${level}%`;
}

/** Start showing the battery level of a connected puzzle, if we know how to read it. */
async function watchBattery(puzzle) {
  const server = puzzle.server;
  if (!server) return;
  const channel = (await goCubeBattery(puzzle)) ?? (await giikerBattery(puzzle));
  if (!channel) return;
  const { notify, write, parse } = channel;

  // Problems are logged once each, so a cube that never answers is visible
  // without filling the log every poll.
  let gotLevel = false, loggedOther = false, loggedWriteError = false;

  const onFrame = (e) => {
    const level = parse(e.target.value);
    if (level != null) {
      gotLevel = true;
      showBattery(level);
    } else if (channel.logOther && !loggedOther) {
      loggedOther = true;
      sys("Battery: unrecognised reply from the cube: " + hex(e.target.value), "muted");
    }
  };
  notify.addEventListener("characteristicvaluechanged", onFrame);

  const command = new Uint8Array([channel.command]);
  const withResponse = channel.preferResponse
    ? write.properties.write || !write.properties.writeWithoutResponse
    : !write.properties.writeWithoutResponse;
  const request = () => (withResponse
    ? write.writeValueWithResponse(command)
    : write.writeValueWithoutResponse(command)
  ).catch((err) => {
    // a missed poll is fine; the next one will try again
    if (loggedWriteError) return;
    loggedWriteError = true;
    sys("Battery: couldn't ask the cube: " + (err?.message ?? err), "muted");
  });
  const timer = setInterval(request, BATTERY_POLL_MS);
  const replyCheck = setTimeout(() => {
    if (!gotLevel) sys("Battery: the cube hasn't answered the battery request yet.", "muted");
  }, 5000);

  server.device.addEventListener("gattserverdisconnected", () => {
    clearInterval(timer);
    clearTimeout(replyCheck);
    notify.removeEventListener("characteristicvaluechanged", onFrame);
    showBattery(null);
  }, { once: true });

  await request();
}

/* ------------------------------------------------------------------ */
/* Typing speed                                                        */
/* ------------------------------------------------------------------ */

let WINDOW_MS = 10_000;       // rolling WPM window (set from settings)
const SAMPLE_MS = 250;        // chart sample interval
const HISTORY_MS = 120_000;   // chart span
const CHARS_PER_WORD = 5;

let keyTimes = [];            // timestamps of typed characters (within window)
let samples = [];             // { t, wpm }
let totalChars = 0;
let peak = 0;

testInput.addEventListener("input", (e) => {
  let n = 0;
  if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") n = 1;
  else if (e.inputType?.startsWith("insert") && e.data) n = [...e.data].length;
  if (!n) return;
  const now = performance.now();
  for (let i = 0; i < n; i++) keyTimes.push(now);
  totalChars += n;
  $("statChars").textContent = totalChars;
  updateMovesPerChar();
});

$("resetStats").addEventListener("click", () => {
  keyTimes = [];
  samples = [];
  totalChars = 0;
  totalMoves = 0;
  peak = 0;
  $("statChars").textContent = "0";
  $("statPeak").textContent = "0";
  updateMovesPerChar();
  drawChart();
});

function updateMovesPerChar() {
  $("statMpc").textContent = totalChars ? (totalMoves / totalChars).toFixed(2) : "—";
}

function currentWpm(now) {
  while (keyTimes.length && keyTimes[0] < now - WINDOW_MS) keyTimes.shift();
  return (keyTimes.length / CHARS_PER_WORD) * (60_000 / WINDOW_MS);
}

function tick() {
  const now = performance.now();
  const wpm = currentWpm(now);
  samples.push({ t: now, wpm });
  while (samples.length && samples[0].t < now - HISTORY_MS) samples.shift();
  peak = Math.max(peak, wpm);
  $("statWpm").textContent = Math.round(wpm);
  $("statPeak").textContent = Math.round(peak);
  drawChart();
  if (test?.startTime && !test.done) renderLive();
}
setInterval(tick, SAMPLE_MS);

/* ------------------------------------------------------------------ */
/* WPM chart (canvas)                                                  */
/* ------------------------------------------------------------------ */

const canvas = $("wpmChart");
const ctx = canvas.getContext("2d");
const tooltip = $("tooltip");
const COLORS = {};
function readChartColors() {
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  Object.assign(COLORS, {
    line: v("--accent"),
    grid: v("--border"),
    text: v("--faint"),
    surface: v("--panel"),
    areaTop: `rgba(${v("--accent-rgb")}, .28)`,
    areaBottom: `rgba(${v("--accent-rgb")}, 0)`,
  });
}
readChartColors();

/* --- light / dark theme toggle --- */
const themeBtn = $("themeBtn");
function setThemeButton(theme) {
  themeBtn.textContent = theme === "light" ? "☾" : "☀";
  themeBtn.title = theme === "light" ? "Switch to dark mode" : "Switch to light mode";
}
setThemeButton(document.documentElement.dataset.theme);
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  setThemeButton(theme);
  readChartColors();
  drawChart();
  cubeView.refreshLabels();
}
themeBtn.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  localStorage.setItem("theme", next);
  applyTheme(next);
});
// follow the OS setting until the user picks a theme explicitly
matchMedia("(prefers-color-scheme: light)").addEventListener("change", (e) => {
  if (!localStorage.getItem("theme")) applyTheme(e.matches ? "light" : "dark");
});
/* --- simple / advanced view toggle --- */
const viewButtons = document.querySelectorAll("#viewSeg button");
function applyView(view) {
  document.documentElement.dataset.view = view;
  viewButtons.forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
    b.setAttribute("aria-pressed", String(b.dataset.view === view));
  });
}
applyView(document.documentElement.dataset.view);
viewButtons.forEach((b) => b.addEventListener("click", () => {
  localStorage.setItem("view", b.dataset.view);
  applyView(b.dataset.view);
}));

const PAD = { l: 40, r: 14, t: 14, b: 24 };
let hoverX = null;

function niceMax(v) {
  const m = Math.max(20, v * 1.15);
  const step = m <= 40 ? 10 : m <= 100 ? 20 : 50;
  return Math.ceil(m / step) * step;
}

function chartGeom() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const now = samples.length ? samples[samples.length - 1].t : performance.now();
  const yMax = niceMax(samples.reduce((m, s) => Math.max(m, s.wpm), 0));
  const x = (t) => PAD.l + ((t - (now - HISTORY_MS)) / HISTORY_MS) * (w - PAD.l - PAD.r);
  const y = (v) => PAD.t + (1 - v / yMax) * (h - PAD.t - PAD.b);
  return { w, h, now, yMax, x, y };
}

function drawChart() {
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.round(canvas.clientWidth * dpr), ch = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const { w, h, now, yMax, x, y } = chartGeom();
  ctx.clearRect(0, 0, w, h);

  // grid + y labels
  ctx.font = "700 11px Nunito, system-ui, sans-serif";
  ctx.fillStyle = COLORS.text;
  ctx.strokeStyle = COLORS.grid;
  ctx.lineWidth = 1;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const yStep = yMax / 4;
  for (let v = 0; v <= yMax + 0.001; v += yStep) {
    const yy = Math.round(y(v)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(PAD.l, yy);
    ctx.lineTo(w - PAD.r, yy);
    ctx.stroke();
    ctx.fillText(Math.round(v), PAD.l - 8, yy);
  }
  // x labels
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (let s = 0; s <= HISTORY_MS / 1000; s += 30) {
    ctx.fillText(s === 0 ? "now" : `−${s}s`, x(now - s * 1000), h - PAD.b + 7);
  }

  if (samples.length < 2) return;

  // area
  const grad = ctx.createLinearGradient(0, PAD.t, 0, h - PAD.b);
  grad.addColorStop(0, COLORS.areaTop);
  grad.addColorStop(1, COLORS.areaBottom);
  ctx.beginPath();
  ctx.moveTo(x(samples[0].t), y(0));
  for (const s of samples) ctx.lineTo(x(s.t), y(s.wpm));
  ctx.lineTo(x(samples[samples.length - 1].t), y(0));
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // line
  ctx.beginPath();
  samples.forEach((s, i) => (i ? ctx.lineTo(x(s.t), y(s.wpm)) : ctx.moveTo(x(s.t), y(s.wpm))));
  ctx.strokeStyle = COLORS.line;
  ctx.lineWidth = 3;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();

  // current-value dot
  const last = samples[samples.length - 1];
  dot(x(last.t), y(last.wpm));

  // hover crosshair
  if (hoverX != null) {
    const t = now - HISTORY_MS + ((hoverX - PAD.l) / (w - PAD.l - PAD.r)) * HISTORY_MS;
    let best = samples[0];
    for (const s of samples) if (Math.abs(s.t - t) < Math.abs(best.t - t)) best = s;
    const bx = x(best.t), by = y(best.wpm);
    ctx.strokeStyle = COLORS.text;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(bx) + 0.5, PAD.t);
    ctx.lineTo(Math.round(bx) + 0.5, h - PAD.b);
    ctx.stroke();
    ctx.setLineDash([]);
    dot(bx, by);

    const ago = (now - best.t) / 1000;
    tooltip.innerHTML = `<b>${best.wpm.toFixed(1)}</b> wpm · <span class="muted">${ago < 0.5 ? "now" : ago.toFixed(1) + "s ago"}</span>`;
    tooltip.style.display = "block";
    const tw = tooltip.offsetWidth;
    tooltip.style.left = Math.min(Math.max(bx - tw / 2, 4), w - tw - 4) + "px";
    tooltip.style.top = Math.max(by - 36, 2) + "px";
  } else {
    tooltip.style.display = "none";
  }
}

function dot(cx, cy) {
  ctx.beginPath();
  ctx.arc(cx, cy, 6, 0, Math.PI * 2);
  ctx.fillStyle = COLORS.line;
  ctx.strokeStyle = COLORS.surface;
  ctx.lineWidth = 3;
  ctx.fill();
  ctx.stroke();
}

canvas.addEventListener("pointermove", (e) => {
  const r = canvas.getBoundingClientRect();
  const px = e.clientX - r.left;
  hoverX = px >= PAD.l && px <= r.width - PAD.r ? px : null;
  drawChart();
});
canvas.addEventListener("pointerleave", () => { hoverX = null; drawChart(); });
new ResizeObserver(drawChart).observe(canvas);

/* ------------------------------------------------------------------ */
/* Typing test: zen / snippet / words modes                            */
/* ------------------------------------------------------------------ */

const typingPanel = $("typingPanel");
const testDisplay = $("testDisplay");
const resultCard = $("resultCard");
const hintBar = $("hintBar");
const liveStats = $("liveStats");
const snippetSelect = $("snippetSelect");
const customSnippet = $("customSnippet");

function loadJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

const DEFAULT_SETTINGS = {
  mode: "zen", snippet: "fox", custom: "", wordCount: 25,
  fontSize: "m", windowSec: 10, hint: true, adapt: true, strict: false,
};
const settings = { ...DEFAULT_SETTINGS, ...loadJSON("typingSettings", {}) };
const saveSettings = () => localStorage.setItem("typingSettings", JSON.stringify(settings));
let pbs = loadJSON("typingPBs", {});

let zenText = "";
let prevValue = "";
/** Active test: { target, key, startTime, endTime, ok, bad, startMoves, done, flashUntil } */
let test = null;

/* --- target text ---------------------------------------------------- */

function typableChars() {
  if (!config) return null;
  const set = new Set();
  for (const layer of Object.values(config.layers)) {
    for (const v of Object.values(layer)) {
      if (v === "Key.space") set.add(" ");
      else if (typeof v === "string" && [...v].length === 1) set.add(v);
    }
  }
  return set;
}

/** Collapse to one line; optionally lowercase/drop chars the mapping can't produce. */
function adaptText(text) {
  text = text.replace(/\s+/g, " ").trim();
  const ok = settings.adapt && typableChars();
  if (!ok) return text;
  let out = "";
  for (const c of text) {
    if (ok.has(c)) out += c;
    else if (ok.has(c.toLowerCase())) out += c.toLowerCase();
  }
  return out.replace(/ +/g, " ").trim();
}

function randomWords(n) {
  const out = [];
  while (out.length < n) {
    const w = TOP_100[Math.floor(Math.random() * TOP_100.length)];
    if (w !== out[out.length - 1]) out.push(w);
  }
  return out.join(" ");
}

function snippetText() {
  if (settings.snippet === "custom") return settings.custom;
  return (SNIPPETS.find((s) => s.id === settings.snippet) ?? SNIPPETS[0]).text;
}

function testKey(target) {
  if (settings.mode === "words") return `words:${settings.wordCount}`;
  return settings.snippet === "custom" ? `custom:${target}` : `snippet:${settings.snippet}`;
}

/* --- test lifecycle -------------------------------------------------- */

function startTest(target) {
  resultCard.hidden = true;
  testInput.value = prevValue = "";
  testInput.readOnly = false;
  if (!target) {
    test = null;
    testInput.removeAttribute("maxlength");
  } else {
    test = { target, key: testKey(target), startTime: null, endTime: null,
             ok: 0, bad: 0, startMoves: totalMoves, done: false, flashUntil: 0 };
    testInput.maxLength = target.length;
  }
  renderTest();
}

/** New text: fresh random words, or the selected snippet. */
function freshTest() {
  if (settings.mode === "zen") return;
  startTest(adaptText(settings.mode === "words" ? randomWords(settings.wordCount) : snippetText()));
}

/** Tab / Restart / Enter-after-finish. Words mode reshuffles; snippet repeats. */
function restartTest() {
  if (settings.mode === "zen") {
    testInput.value = zenText = "";
    renderTest();
  } else if (settings.mode === "words" || !test) {
    freshTest();
  } else {
    startTest(test.target);
  }
  testInput.focus();
}

function setMode(mode) {
  if (settings.mode === "zen") zenText = testInput.value;
  settings.mode = mode;
  saveSettings();
  updateSettingsUI();
  if (mode === "zen") {
    test = null;
    resultCard.hidden = true;
    testInput.readOnly = false;
    testInput.removeAttribute("maxlength");
    testInput.value = zenText;
    renderTest();
  } else {
    freshTest();
  }
  testInput.focus();
}

function onConfigLoaded() {
  // Re-fit the text now that we know which characters the cube can type.
  if (settings.mode !== "zen" && !test?.startTime) freshTest();
}

testInput.addEventListener("input", () => {
  if (settings.mode === "zen") { renderLive(); return; }
  if (!test || test.done) return;
  const t = test.target;
  let v = testInput.value;

  if (v.length > prevValue.length && v.startsWith(prevValue)) {
    test.startTime ??= performance.now();
    let accepted = prevValue;
    for (let i = prevValue.length; i < v.length && i < t.length; i++) {
      if (v[i] === t[i]) test.ok++;
      else {
        test.bad++;
        if (settings.strict) {
          test.flashUntil = performance.now() + 250;
          setTimeout(renderTest, 260);
          break;
        }
      }
      accepted += v[i];
    }
    if (accepted !== v) testInput.value = v = accepted;
  }
  prevValue = v;
  if (v.length >= t.length) finishTest();
  renderTest();
});

testInput.addEventListener("keydown", (e) => {
  if (settings.mode === "zen") return;
  if (e.key === "Tab") {
    e.preventDefault();
    restartTest();
  } else if (e.key === "Enter") {
    e.preventDefault();             // tests are single-line
    if (test?.done) restartTest();
  } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
    e.preventDefault();             // keep the caret at the end
  }
});

function correctChars() {
  const v = testInput.value, t = test.target;
  let n = 0;
  for (let i = 0; i < v.length; i++) if (v[i] === t[i]) n++;
  return n;
}

function finishTest() {
  test.done = true;
  test.endTime = performance.now();
  testInput.readOnly = true;

  const mins = (test.endTime - test.startTime) / 60_000;
  const typedLen = testInput.value.length;
  const wpm = correctChars() / CHARS_PER_WORD / mins;
  const raw = (test.ok + test.bad) / CHARS_PER_WORD / mins;
  const acc = test.ok / Math.max(1, test.ok + test.bad);
  const moves = totalMoves - test.startMoves;
  const mpc = typedLen ? moves / typedLen : 0;

  const prev = pbs[test.key];
  const isPb = prev == null || wpm > prev;
  if (isPb) {
    pbs[test.key] = wpm;
    localStorage.setItem("typingPBs", JSON.stringify(pbs));
  }

  const label = settings.mode === "words" ? `${settings.wordCount} words`
    : settings.snippet === "custom" ? "custom snippet"
    : (SNIPPETS.find((s) => s.id === settings.snippet)?.name ?? "snippet");
  sys([["Test done ", "ok"], [label, "muted"], `  ${wpm.toFixed(0)} wpm · ${(acc * 100).toFixed(0)}% acc · ${mpc.toFixed(2)} moves/char`, isPb && prev != null ? ["  new best!", "ok"] : ""]);

  const stat = (name, value) => `<div><div class="label">${name}</div><div class="value">${value}</div></div>`;
  resultCard.innerHTML = `
    <div class="pb${isPb ? " is-pb" : ""}">${prev == null ? "✨ First result for this test" : isPb ? "🏆 New personal best!" : `Best: ${prev.toFixed(0)} wpm · keep twisting!`}</div>
    <div class="big">${wpm.toFixed(0)}<small>wpm</small></div>
    <div class="grid">
      ${stat("Raw", raw.toFixed(0))}
      ${stat("Accuracy", (acc * 100).toFixed(0) + "%")}
      ${stat("Time", (mins * 60).toFixed(1) + "s")}
      ${stat("Moves", moves)}
      ${stat("Moves / char", mpc.toFixed(2))}
    </div>
    <div class="actions">
      <button id="nextBtn">${settings.mode === "words" ? "Next test" : "Again"}</button>
      ${settings.mode === "words" ? `<button class="ghost" id="repeatBtn">Repeat these words</button>` : ""}
      <span class="muted">Enter or Tab to continue</span>
    </div>`;
  if (isPb) resultCard.prepend(confetti());
  resultCard.hidden = false;
  $("nextBtn").addEventListener("click", restartTest);
  $("repeatBtn")?.addEventListener("click", () => { startTest(test.target); testInput.focus(); });
}

/** A burst of cube-colored confetti pieces for the result card. */
function confetti(count = 70) {
  const box = document.createElement("div");
  box.className = "confetti";
  const colors = ["--c-red", "--c-orange", "--c-yellow", "--c-green", "--c-blue", "--layer", "--accent"];
  for (let i = 0; i < count; i++) {
    const p = document.createElement("i");
    p.style.left = Math.random() * 100 + "%";
    p.style.background = `var(${colors[i % colors.length]})`;
    p.style.setProperty("--dx", (Math.random() - 0.5) * 160 + "px");
    p.style.setProperty("--rot", (Math.random() - 0.5) * 1440 + "deg");
    p.style.setProperty("--dur", 1.6 + Math.random() * 1.6 + "s");
    p.style.setProperty("--delay", Math.random() * 0.4 + "s");
    if (i % 3 === 0) p.style.borderRadius = "50%";
    box.appendChild(p);
  }
  return box;
}

/** Confetti over the whole page, e.g. for a solved cube. */
function burstConfetti() {
  const box = confetti(180);
  box.classList.add("burst");
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 4200);
}

/* --- rendering ------------------------------------------------------- */

function renderTest() {
  renderLive();
  renderHint();
  if (settings.mode === "zen") return;

  if (!test) {
    testDisplay.innerHTML = `<span class="muted">${settings.snippet === "custom"
      ? "Type your own text in the box above to start."
      : "Nothing to type with the current settings."}</span>`;
    return;
  }

  const t = test.target, v = testInput.value;
  const flash = performance.now() < test.flashUntil;
  const frag = document.createDocumentFragment();
  let word = null;
  for (let i = 0; i < t.length; i++) {
    if (!word) {
      word = document.createElement("span");
      word.className = "word";
      frag.appendChild(word);
    }
    let cls = "ch";
    if (i < v.length) cls += v[i] === t[i] ? " ok" : " err";
    if (t[i] === " ") cls += " sp";
    if (i === v.length && !test.done) cls += " cur" + (flash ? " err" : "");
    const span = document.createElement("span");
    span.className = cls;
    span.textContent = t[i];
    word.appendChild(span);
    if (t[i] === " ") word = null;
  }
  testDisplay.replaceChildren(frag);
  testDisplay.querySelector(".cur")?.scrollIntoView({ block: "nearest" });
}

function renderLive() {
  const item = (value, name) => `<span><b>${value}</b> ${name}</span>`;
  if (settings.mode === "zen") {
    const v = testInput.value;
    const words = v.trim() ? v.trim().split(/\s+/).length : 0;
    liveStats.innerHTML = item(v.length, "chars") + item(words, "words");
    return;
  }
  if (!test) { liveStats.innerHTML = ""; return; }

  const v = testInput.value, t = test.target;
  const end = test.endTime ?? performance.now();
  const secs = test.startTime ? (end - test.startTime) / 1000 : 0;
  const progress = settings.mode === "words"
    ? item(`${v.split(" ").length - 1 + (v.length >= t.length ? 1 : 0)}/${t.split(" ").length}`, "words")
    : item(`${v.length}/${t.length}`, "chars");
  const acc = test.ok + test.bad ? Math.round((test.ok / (test.ok + test.bad)) * 100) + "%" : "—";
  const wpm = secs > 1 || (test.done && secs > 0) ? Math.round(correctChars() / CHARS_PER_WORD / (secs / 60)) : "—";
  liveStats.innerHTML = item(secs.toFixed(1) + "s", "") + progress + item(acc, "acc") + item(wpm, "wpm");
}

/* --- next-move hint -------------------------------------------------- */

/** Shortest move sequence from `fromLayer` that produces `key`, via layer switches. */
function findPath(fromLayer, key) {
  if (!config || !fromLayer) return null;
  const seen = new Set([fromLayer]);
  const queue = [[fromLayer, []]];
  while (queue.length) {
    const [layer, path] = queue.shift();
    const map = config.layers[layer] ?? {};
    for (const mv of MOVES) if (map[mv] === key) return [...path, { mv }];
    for (const mv of MOVES) {
      const to = map[mv];
      if (to != null && to in config.layers && !seen.has(to)) {
        seen.add(to);
        queue.push([to, [...path, { mv, to }]]);
      }
    }
  }
  return null;
}

function nextKey() {
  const v = testInput.value, t = test.target;
  for (let i = 0; i < v.length; i++) {
    if (v[i] !== t[i]) return { key: "Key.backspace", label: "⌫", fix: true };
  }
  const c = t[v.length];
  return c === " " ? { key: "Key.space", label: "␣" } : { key: c, label: c };
}

function kbd(text, cls = "", title = "") {
  const k = document.createElement("span");
  k.className = "kbd " + cls;
  k.textContent = text;
  if (title) k.title = title;
  return k;
}

function renderHint() {
  if (solving) {
    $("mappingNet").querySelectorAll(".map-cell.next").forEach((el) => el.classList.remove("next"));
    cubeView.setNextMove(renderSolveHint());
    return;
  }
  const show = settings.hint && settings.mode !== "zen" && test && !test.done;
  hintBar.hidden = !show;
  let first = null;
  if (show) {
    const nk = nextKey();
    const muted = (text) => Object.assign(document.createElement("span"), { textContent: text });
    hintBar.replaceChildren(muted("Next"), kbd(nk.label, "target"), muted(nk.fix ? "to fix the mistake:" : ""));
    const path = findPath(currentLayer, nk.key);
    if (!path) {
      hintBar.appendChild(muted(config ? `can't be typed from layer ${currentLayer}` : "loading mapping…"));
    } else {
      path.forEach((step, i) => {
        if (i) hintBar.appendChild(muted("→"));
        hintBar.appendChild(kbd(step.mv, step.to ? "layer" : "", step.to ? `switch to layer ${step.to}` : ""));
      });
      first = path[0].mv;
    }
  }
  $("mappingNet").querySelectorAll(".map-cell.next").forEach((el) => el.classList.remove("next"));
  if (first) mapCells(currentLayer, first).forEach((el) => el.classList.add("next"));
  cubeView.setNextMove(first);
}

/* --- settings UI ----------------------------------------------------- */

function updateSettingsUI() {
  const mode = settings.mode;
  typingPanel.classList.toggle("test-mode", mode !== "zen");
  typingPanel.classList.toggle("size-s", settings.fontSize === "s");
  typingPanel.classList.toggle("size-l", settings.fontSize === "l");
  $("barZen").hidden = mode !== "zen";
  $("barSnippet").hidden = mode !== "snippet";
  $("barWords").hidden = mode !== "words";
  $("restartBtn").textContent = mode === "zen" ? "Clear" : "Restart";

  document.querySelectorAll("#modeSeg button").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  document.querySelectorAll(".seg[data-setting]").forEach((seg) =>
    seg.querySelectorAll("button").forEach((b) =>
      b.classList.toggle("active", String(settings[seg.dataset.setting]) === b.dataset.value)));
  document.querySelectorAll('input[type="checkbox"][data-setting]').forEach((cb) => (cb.checked = !!settings[cb.dataset.setting]));

  snippetSelect.value = settings.snippet;
  customSnippet.hidden = settings.snippet !== "custom";
  if (customSnippet.value !== settings.custom) customSnippet.value = settings.custom;

  WINDOW_MS = settings.windowSec * 1000;
  $("wpmLabel").textContent = `WPM (${settings.windowSec} s)`;
  $("speedSub").textContent = `rolling ${settings.windowSec} s window · 5 chars = 1 word`;
}

for (const s of SNIPPETS) snippetSelect.add(new Option(s.name, s.id));
snippetSelect.add(new Option("Custom…", "custom"));

snippetSelect.addEventListener("change", () => {
  settings.snippet = snippetSelect.value;
  saveSettings();
  updateSettingsUI();
  freshTest();
  (settings.snippet === "custom" ? customSnippet : testInput).focus();
});
customSnippet.addEventListener("input", () => {
  settings.custom = customSnippet.value;
  saveSettings();
  freshTest();
});
customSnippet.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); testInput.focus(); }
});

document.querySelectorAll("#modeSeg button").forEach((b) =>
  b.addEventListener("click", () => setMode(b.dataset.mode)));

document.querySelectorAll(".seg[data-setting]").forEach((seg) =>
  seg.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const key = seg.dataset.setting;
    settings[key] = typeof DEFAULT_SETTINGS[key] === "number" ? Number(b.dataset.value) : b.dataset.value;
    saveSettings();
    updateSettingsUI();
    if (key === "wordCount") { freshTest(); testInput.focus(); }
  }));

document.querySelectorAll('input[type="checkbox"][data-setting]').forEach((cb) =>
  cb.addEventListener("change", () => {
    settings[cb.dataset.setting] = cb.checked;
    saveSettings();
    if (cb.dataset.setting === "adapt") freshTest();
    else renderTest();
  }));

popover($("settingsBtn"), $("settingsPop"), { onEscape: () => testInput.focus() });

$("resetPbs").addEventListener("click", () => {
  pbs = {};
  localStorage.removeItem("typingPBs");
  sys("Personal bests cleared.", "muted");
});
$("restartBtn").addEventListener("click", restartTest);
testDisplay.addEventListener("click", () => testInput.focus());

updateSettingsUI();
setMode(settings.mode);

/* ------------------------------------------------------------------ */

loadConfig();
sys(["Ready. Click ", ["Connect cube", "muted"], " to pair a Bluetooth smart cube."]);
drawChart();
