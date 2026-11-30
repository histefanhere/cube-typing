import {
  connectSmartPuzzle,
  debugKeyboardConnect,
} from "https://cdn.cubing.net/v0/js/cubing/bluetooth";

const debug = new URL(location.href).searchParams.get("debug-keyboard") === "true";
const $ = (id) => document.getElementById(id);

const connectButton = $("connect");
const statusText = $("status");
const statusDot = $("statusDot");
const player = $("player");
const testInput = $("testInput");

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
  logMoves: new Log($("logMoves"), $("countMoves"), "Twist the cube to see moves here."),
  logOutput: new Log($("logOutput"), $("countOutput"), "Keys pressed and layer switches appear here."),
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
  $("layerPill").textContent = layer ?? "—";
  renderMapping();
}

function renderMapping() {
  $("mappingLayer").textContent = currentLayer ?? "";
  if (!config) return;
  renderNet(config.layers[currentLayer] ?? {});
}

/* --- graphical view: unfolded cube net ---------------------------- */

const SVG_NS = "http://www.w3.org/2000/svg";
const NET_SIZE = 100, NET_GAP = 6;
// cross layout: [column, row]
const NET_POS = { U: [1, 0], L: [0, 1], F: [1, 1], R: [2, 1], B: [3, 1], D: [1, 2] };
// cubing.js default sticker colors
const FACE_COLORS = { U: "#f4f4f4", D: "#ffd23f", F: "#3ccf6e", B: "#3f8cff", R: "#ff4d4d", L: "#ff9a2e" };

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

function renderNet(layer) {
  const box = $("mappingNet");
  const W = 4 * NET_SIZE + 3 * NET_GAP, H = 3 * NET_SIZE + 2 * NET_GAP;
  const svg = svgEl("svg", { viewBox: `-2 -2 ${W + 4} ${H + 4}`, role: "img",
    "aria-label": `Cube net showing what each move does on layer ${currentLayer}` });

  for (const [face, [c, r]] of Object.entries(NET_POS)) {
    const x = c * (NET_SIZE + NET_GAP), y = r * (NET_SIZE + NET_GAP);
    const g = svgEl("g");
    const half = NET_SIZE / 2;
    const clipId = "net-clip-" + face;
    const clip = svgEl("clipPath", { id: clipId });
    clip.appendChild(svgEl("rect", { x, y, width: NET_SIZE, height: NET_SIZE, rx: 8 }));
    g.appendChild(clip);
    const halves = svgEl("g", { "clip-path": `url(#${clipId})` });
    g.appendChild(halves);

    [[face, 0], [face + "'", half]].forEach(([mv, dy]) => {
      const val = layer[mv];
      const isLayer = val != null && val in config.layers;
      const hg = svgEl("g", { "data-move": mv });
      hg.appendChild(svgEl("title", {}, `${mv}: ${val == null ? "unmapped" : isLayer ? `switch to layer "${val}"` : `types ${val}`}`));
      hg.appendChild(svgEl("rect", { class: "net-half", "data-move": mv, x, y: y + dy, width: NET_SIZE, height: half }));
      const cy = y + dy + half / 2;
      hg.appendChild(rotationArrow(x + 21, cy, 12, !mv.endsWith("'"), FACE_COLORS[face]));
      hg.appendChild(svgEl("text", { class: "net-mv", x: x + 21, y: cy + 3.5, "text-anchor": "middle" }, mv));
      hg.appendChild(svgEl("text", {
        class: "net-out" + (isLayer ? " is-layer" : "") + (val == null ? " unmapped" : ""),
        x: x + (isLayer ? 66 : 68), y: y + dy + half / 2 + (isLayer ? 4 : 8), "text-anchor": "middle",
      }, val == null ? "·" : isLayer ? "→" + shortLayer(val) : prettyKey(val)));
      halves.appendChild(hg);
    });
    g.appendChild(svgEl("line", { class: "net-div", x1: x + 6, x2: x + NET_SIZE - 6, y1: y + half, y2: y + half }));
    g.appendChild(svgEl("rect", { class: "net-face", x, y, width: NET_SIZE, height: NET_SIZE, rx: 8,
      stroke: FACE_COLORS[face], "stroke-opacity": 0.85 }));
    g.appendChild(svgEl("rect", { x: x + NET_SIZE - 20, y: y + 6, width: 14, height: 14, rx: 3, fill: FACE_COLORS[face] }));
    g.appendChild(svgEl("text", { class: "net-face-label", x: x + NET_SIZE - 13, y: y + 17, "text-anchor": "middle", fill: "#0d1016" }, face));
    svg.appendChild(g);
  }
  box.replaceChildren(svg);
}

function flashMove(move, layer) {
  // Flash the move on the layer it was interpreted in.
  clearTimeout(layerTimer);
  setLayer(layer);
  const hits = $("mappingNet").querySelectorAll(`.net-half[data-move="${CSS.escape(move)}"]`);
  hits.forEach((el) => el.classList.add("hit"));
  setTimeout(() => hits.forEach((el) => el.classList.remove("hit")), 180);
}

async function loadConfig() {
  try {
    const r = await fetch("/api/config");
    config = await r.json();
    setLayer(config.current_layer);
    sys(["Loaded mapping: ", [Object.keys(config.layers).length + " layers", "muted"], ", start layer ", [config.initial_layer, "layer-name"]]);
  } catch (e) {
    sys("Could not load config: " + (e?.message ?? e), "err");
  }
}

/* ------------------------------------------------------------------ */
/* Moves                                                               */
/* ------------------------------------------------------------------ */

let totalMoves = 0;
let lastMoveTimer = null;

function showLastMove(s) {
  const el = $("lastMove");
  el.replaceChildren();
  const small = document.createElement("small");
  small.textContent = "LAST MOVE";
  el.append(small, s);
  el.style.opacity = ".9";
  clearTimeout(lastMoveTimer);
  lastMoveTimer = setTimeout(() => (el.style.opacity = ".25"), 1500);
}

async function postMove(moveStr) {
  const row = logs.logMoves.add([[moveStr, "mv-name"], " ", ["…", "muted"]]);
  try {
    const r = await fetch("/api/move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ move: moveStr }),
    });
    const res = await r.json();
    const result = row.lastChild;
    result.className = "";
    result.replaceChildren();
    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.textContent = "→ ";
    const tag = document.createElement("span");
    tag.className = "tag " + (res.action ?? "error");

    if (!res.ok) {
      tag.textContent = "error";
      sys("Server error: " + res.error, "err");
    } else if (res.action === "key") {
      tag.textContent = prettyKey(res.value);
      logs.logOutput.add([["key ", "muted"], [prettyKey(res.value), "tag key"], ["  via " + moveStr + " on ", "muted"], [res.layer_before, "layer-name"]]);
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

    if (res.ok) {
      flashMove(moveStr, res.layer_before);
      // let the flash register before swapping to the new layer's mapping
      if (res.layer !== currentLayer) layerTimer = setTimeout(() => setLayer(res.layer), 160);
    }
  } catch (e) {
    row.lastChild.textContent = "failed";
    row.lastChild.className = "err";
    sys("POST failed: " + (e?.message ?? e), "err");
  }
}

function onMove(leaf) {
  const s = leaf && typeof leaf.toString === "function" ? leaf.toString() : String(leaf);
  totalMoves++;
  updateMovesPerChar();
  showLastMove(s);
  postMove(s);
  player.experimentalAddAlgLeaf(leaf, { animate: true, cancel: true });
}

/* ------------------------------------------------------------------ */
/* Connection                                                          */
/* ------------------------------------------------------------------ */

function setStatus(text, state) {
  statusText.textContent = text;
  statusDot.className = "dot " + (state ?? "");
}

async function connect() {
  connectButton.disabled = true;
  setStatus("Connecting…", "busy");
  sys(debug ? "Connecting (debug keyboard)…" : "Connecting to smart cube…", "muted");
  try {
    const puzzle = debug ? await debugKeyboardConnect() : await connectSmartPuzzle();
    setStatus("Connected", "ok");
    connectButton.textContent = "Connected";
    sys("Connected to puzzle.", "ok");
    testInput.focus();
    puzzle.addAlgLeafListener((e) => onMove(e.latestAlgLeaf));
  } catch (err) {
    setStatus("Connection failed", "err");
    connectButton.disabled = false;
    sys("Connect error: " + (err?.message ?? err), "err");
  }
}

connectButton.addEventListener("click", connect);

/* ------------------------------------------------------------------ */
/* Typing speed                                                        */
/* ------------------------------------------------------------------ */

const WINDOW_MS = 10_000;     // rolling WPM window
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

$("clearText").addEventListener("click", () => {
  testInput.value = "";
  testInput.focus();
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
}
setInterval(tick, SAMPLE_MS);

/* ------------------------------------------------------------------ */
/* WPM chart (canvas)                                                  */
/* ------------------------------------------------------------------ */

const canvas = $("wpmChart");
const ctx = canvas.getContext("2d");
const tooltip = $("tooltip");
const css = getComputedStyle(document.documentElement);
const COLORS = {
  line: css.getPropertyValue("--accent").trim(),
  grid: css.getPropertyValue("--border").trim(),
  text: css.getPropertyValue("--faint").trim(),
  surface: css.getPropertyValue("--panel").trim(),
};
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
  ctx.font = "11px system-ui, sans-serif";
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
  grad.addColorStop(0, "rgba(90,169,255,.28)");
  grad.addColorStop(1, "rgba(90,169,255,0)");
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
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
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
  ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = COLORS.line;
  ctx.strokeStyle = COLORS.surface;
  ctx.lineWidth = 2;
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

loadConfig();
sys(["Ready. Click ", ["Connect cube", "muted"], " to pair a Bluetooth smart cube."]);
drawChart();
