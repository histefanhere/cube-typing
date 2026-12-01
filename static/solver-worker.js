/**
 * Finds the shortest way back to solved for the cube's tracked state, off the
 * main thread so the page never stutters while it thinks.
 *
 * Turns are counted the way a smart cube reports them: quarter turns, so R2 is
 * two turns. Candidates, shortest wins:
 *
 *  - Undoing the moves made since the cube was last solved, with the ones that
 *    cancel out removed. Short and exact after a little typing.
 *  - min2phase, the two-phase (Kociemba) solver that ships with cubing.js: any
 *    state in a few milliseconds, about 20 moves, not always the fewest.
 *  - An optimal search (IDA*), which looks for anything shorter than the best of
 *    those. A table of every state within TABLE_DEPTH turns of solved is both its
 *    heuristic (a state that isn't in it is at least TABLE_DEPTH + 1 away) and its
 *    finish (once a branch lands in the table, the rest is read straight out of
 *    it). Within the time budget it settles states up to about 13 turns away.
 *
 * When the optimal search finishes, the answer is proven shortest (`optimal`).
 * A fully scrambled cube is ~20 moves from solved, far past what a browser can
 * search exhaustively, so there the answer is the best candidate.
 *
 * Messages in:
 *   { type: "init", moves: [{ name, corners: {permutation, orientationDelta}, edges: {…} }] }
 *     the 12 quarter turns as cubing.js KPuzzle transformations, in QUARTER_TURNS order
 *   { type: "solve", id, corners: {pieces, orientation}, edges: {…}, history: ["R", "U'", …] | null }
 * Messages out:
 *   { id, moves: ["R", "U'", "F2", …], optimal, ms }  or  { id, error }
 */

// cubing.js's min2phase, as the self-contained chunk its own search worker loads.
// It has no imports, so it runs here without the page's import map. Pinned to
// the same cubing.js version as the import map in index.html.
const MIN2PHASE_URL =
  "https://cdn.jsdelivr.net/npm/cubing@0.66.1/dist/lib/cubing/chunks/search-dynamic-solve-3x3x3-6UMZH4WB.js";

const QUARTER_TURNS = ["U", "U'", "R", "R'", "F", "F'", "D", "D'", "L", "L'", "B", "B'"];
const FACES = "URFDLB"; // face of move m is FACES[m >> 1]; opposite faces are 3 apart
const TABLE_DEPTH = 6;  // ~984k states
const TIME_BUDGET_MS = 2500;
const SLOTS = 20;       // 8 corners (piece * 3 + twist), then 12 edges (piece * 2 + flip)

let src = null;   // src[m * SLOTS + i]: slot whose piece lands in slot i after move m
let trans = null; // trans[(m * SLOTS + i) * 24 + v]: value v after move m's twist/flip in slot i
let min2phase = null;

function solvedState() {
  const s = new Uint8Array(SLOTS);
  for (let i = 0; i < 8; i++) s[i] = i * 3;
  for (let i = 0; i < 12; i++) s[8 + i] = i * 2;
  return s;
}

function encode(corners, edges) {
  const s = new Uint8Array(SLOTS);
  for (let i = 0; i < 8; i++) s[i] = corners.pieces[i] * 3 + corners.orientation[i];
  for (let i = 0; i < 12; i++) s[8 + i] = edges.pieces[i] * 2 + edges.orientation[i];
  return s;
}

function apply(m, from, to) {
  const base = m * SLOTS;
  for (let i = 0; i < SLOTS; i++) to[i] = trans[(base + i) * 24 + from[src[base + i]]];
}

/** Move tables from cubing.js transformations: slot i takes the piece from permutation[i]. */
function init(moves) {
  src = new Uint8Array(12 * SLOTS);
  trans = new Uint8Array(12 * SLOTS * 24);
  moves.forEach(({ corners, edges }, m) => {
    for (let i = 0; i < SLOTS; i++) {
      const corner = i < 8;
      const j = corner ? i : i - 8;
      const orbit = corner ? corners : edges;
      const n = corner ? 3 : 2;
      src[m * SLOTS + i] = (corner ? 0 : 8) + orbit.permutation[j];
      for (let v = 0; v < 24; v++) {
        const piece = Math.floor(v / n), ori = v % n;
        trans[(m * SLOTS + i) * 24 + v] = piece * n + ((ori + orbit.orientationDelta[j]) % n);
      }
    }
  });
}

/* --- distance table: an open-addressing hash of every state near solved --- */

// A state is exactly identified by 7 corners and 11 edges (the last of each is
// implied), which fit in two doubles: 24^7 and 24^11 are both below 2^53.
const BITS = 21, SIZE = 1 << BITS, MASK = SIZE - 1, EMPTY = 255;
let keyC = null, keyE = null, depth = null;
let kc = 0, ke = 0; // keys of the state last hashed

function slotOf(s) {
  let c = 0, e = 0, h = 0x811c9dc5;
  for (let i = 0; i < 7; i++) c = c * 24 + s[i];
  for (let i = 8; i < 19; i++) e = e * 24 + s[i];
  for (let i = 0; i < 19; i++) h = Math.imul(h ^ s[i], 16777619);
  kc = c; ke = e;
  let idx = (h ^ (h >>> 15)) & MASK;
  while (depth[idx] !== EMPTY && (keyC[idx] !== c || keyE[idx] !== e)) idx = (idx + 1) & MASK;
  return idx;
}

/** Quarter turns from solved, or -1 if more than TABLE_DEPTH. */
function distance(s) {
  const d = depth[slotOf(s)];
  return d === EMPTY ? -1 : d;
}

/** Every state within TABLE_DEPTH quarter turns of solved, breadth first. */
function buildTable() {
  keyC = new Float64Array(SIZE);
  keyE = new Float64Array(SIZE);
  depth = new Uint8Array(SIZE).fill(EMPTY);
  const add = (s, d) => {
    const idx = slotOf(s);
    if (depth[idx] !== EMPTY) return false;
    keyC[idx] = kc; keyE[idx] = ke; depth[idx] = d;
    return true;
  };
  let frontier = [solvedState()];
  add(frontier[0], 0);
  for (let d = 1; d <= TABLE_DEPTH; d++) {
    const next = [];
    for (const s of frontier) {
      for (let m = 0; m < 12; m++) {
        const t = new Uint8Array(SLOTS);
        apply(m, s, t);
        if (add(t, d) && d < TABLE_DEPTH) next.push(t);
      }
    }
    frontier = next;
  }
}

/** From a state in the table, walk downhill to solved. */
function descend(state) {
  const out = [];
  let s = state.slice(), d = distance(s);
  const t = new Uint8Array(SLOTS);
  while (d > 0) {
    for (let m = 0; m < 12; m++) {
      apply(m, s, t);
      if (distance(t) === d - 1) { out.push(m); s.set(t); d--; break; }
    }
  }
  return out;
}

/**
 * IDA* in quarter turns. Returns the moves of a shortest solution of at most
 * `maxLen` turns, [] if there's none that short (proven), or null on timeout.
 */
function optimalSearch(start, maxLen, deadline) {
  const MISS = TABLE_DEPTH + 1;
  const d0 = distance(start);
  if (d0 >= 0) return d0 <= maxLen ? descend(start) : [];

  const states = Array.from({ length: maxLen + 2 }, () => new Uint8Array(SLOTS));
  states[0].set(start);
  const path = [];
  let nodes = 0, timedOut = false;

  // last: previous move (-1 at the root); run: how many times in a row it was made
  function dfs(g, bound, last, run) {
    const s = states[g];
    const d = distance(s);
    if (g + (d < 0 ? MISS : d) > bound) return false;
    if (d >= 0) { path.push(...descend(s)); return true; }
    if ((++nodes & 4095) === 0 && performance.now() > deadline) { timedOut = true; return false; }
    const lf = last >> 1;
    for (let m = 0; m < 12; m++) {
      const f = m >> 1;
      if (last >= 0) {
        if (m === (last ^ 1)) continue;                              // undoes the last turn
        if (f === lf && (m !== last || run >= 2 || m & 1)) continue; // U U is U2; U' U' and U U U aren't needed
        if (f === (lf + 3) % 6 && f < lf) continue;                  // opposite faces commute: one order only
      }
      apply(m, s, states[g + 1]);
      path.push(m);
      if (dfs(g + 1, bound, m, m === last ? run + 1 : 1)) return true;
      path.pop();
      if (timedOut) return false;
    }
    return false;
  }

  for (let bound = MISS; bound <= maxLen; bound++) {
    if (dfs(0, bound, -1, 0)) return path;
    if (timedOut) return null;
  }
  return [];
}

/* --- move lists ------------------------------------------------------ */

/** Notation → { face, amt } with amt the clockwise quarter turns (1, 2 or 3). */
function parse(mv) {
  const m = /^([URFDLB])(2?)('?)$/.exec(mv);
  if (!m) return null;
  return { face: m[1], amt: ((m[2] ? 2 : 1) * (m[3] ? -1 : 1) + 4) % 4 };
}
const OPPOSITE = { U: "D", D: "U", R: "L", L: "R", F: "B", B: "F" };

/** Append a turn, merging it into an earlier turn of the same face where they meet. */
function push(seq, { face, amt }) {
  let j = seq.length - 1;
  // turns of opposite faces commute, so look past one of those
  if (seq[j] && seq[j].face === OPPOSITE[face] && seq[j - 1]?.face === face) j--;
  if (seq[j]?.face === face) {
    const a = (seq[j].amt + amt) % 4;
    if (a) seq[j] = { face, amt: a };
    else seq.splice(j, 1);
  } else {
    seq.push({ face, amt });
  }
}

const notation = ({ face, amt }) => face + ["", "", "2", "'"][amt];
const turns = (seq) => seq.reduce((n, t) => n + (t.amt === 2 ? 2 : 1), 0);

/** The moves made since solved, undone: reversed and inverted, with cancellations. */
function undoHistory(history) {
  const seq = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const t = parse(history[i]);
    if (!t) return null;
    push(seq, { face: t.face, amt: (4 - t.amt) % 4 });
  }
  return seq;
}

/** Quarter-turn indices → turns, merging two turns of one face into a half turn. */
function fromPath(path) {
  const seq = [];
  for (const m of path) push(seq, { face: FACES[m >> 1], amt: m & 1 ? 3 : 1 });
  return seq;
}

/* --- min2phase ------------------------------------------------------- */

// Which facelet (in min2phase's URFDLB facelet string) each sticker of a slot
// sits on, in the order of the slot's name. Slots are in cubing.js's order.
const CORNER_SLOTS = "UFR URB UBL ULF DRF DFL DLB DBR".split(" ");
const EDGE_SLOTS = "UF UR UB UL DF DR DB DL FR FL BR BL".split(" ");
const CORNER_FACELETS = [[8, 20, 9], [2, 11, 45], [0, 47, 36], [6, 38, 18], [29, 15, 26], [27, 24, 44], [33, 42, 53], [35, 51, 17]];
const EDGE_FACELETS = [[7, 19], [5, 10], [1, 46], [3, 37], [28, 25], [32, 16], [34, 52], [30, 43], [23, 12], [21, 41], [48, 14], [50, 39]];

/** The sticker colors as min2phase's 54-letter facelet string. */
function facelets(corners, edges) {
  const f = [];
  FACES.split("").forEach((c, i) => (f[i * 9 + 4] = c));
  const place = (names, where, orbit) => names.forEach((_, slot) => {
    const name = names[orbit.pieces[slot]];
    const ori = orbit.orientation[slot];
    // a piece twisted by `ori` shows its own name rotated left by that much
    const shown = name.slice(ori) + name.slice(0, ori);
    where[slot].forEach((idx, j) => (f[idx] = shown[j]));
  });
  place(CORNER_SLOTS, CORNER_FACELETS, corners);
  place(EDGE_SLOTS, EDGE_FACELETS, edges);
  return f.join("");
}

async function twoPhase(corners, edges) {
  try {
    if (!min2phase) {
      const mod = await import(MIN2PHASE_URL);
      mod.initialize();
      min2phase = mod.solvePattern;
    }
    const out = min2phase(facelets(corners, edges));
    if (/^Error/.test(out)) return null;
    const seq = [];
    for (const mv of out.trim().split(/\s+/).filter(Boolean)) push(seq, parse(mv));
    return seq;
  } catch (err) {
    console.warn("min2phase unavailable; using the other solvers only", err);
    return null;
  }
}

/* --- requests -------------------------------------------------------- */

/** The state you'd get by applying this one's moves in reverse, each inverted. */
function inverse(corners, edges) {
  const inv = (o, n) => {
    const pieces = [], orientation = [];
    o.pieces.forEach((p, i) => { pieces[p] = i; orientation[p] = (n - o.orientation[i]) % n; });
    return { pieces, orientation };
  };
  return { corners: inv(corners, 3), edges: inv(edges, 2) };
}

/** Apply turns to a state, to double-check a candidate really solves it. */
function solves(start, seq) {
  const s = start.slice(), t = new Uint8Array(SLOTS);
  for (const { face, amt } of seq) {
    const m = FACES.indexOf(face) * 2;
    for (const q of amt === 3 ? [m + 1] : amt === 2 ? [m, m] : [m]) { apply(q, s, t); s.set(t); }
  }
  const solved = solvedState();
  return s.every((v, i) => v === solved[i]);
}

async function solve({ corners, edges, history }) {
  if (!depth) buildTable();
  const start = encode(corners, edges);
  if (distance(start) === 0) return { moves: [], optimal: true };

  // min2phase's answer depends on how the question is put: also solve the
  // inverse state, whose solution undone solves this one
  const inv = inverse(corners, edges);
  const invSolution = await twoPhase(inv.corners, inv.edges);

  const candidates = [
    { via: "undo", seq: history && undoHistory(history) },
    { via: "two-phase", seq: await twoPhase(corners, edges) },
    { via: "two-phase", seq: invSolution && undoHistory(invSolution.map(notation)) },
  ]
    .filter((c) => c.seq && solves(start, c.seq))
    .sort((a, b) => turns(a.seq) - turns(b.seq));
  const best = candidates[0];

  const found = optimalSearch(start, best ? turns(best.seq) - 1 : 40, performance.now() + TIME_BUDGET_MS);
  if (found?.length) return { moves: fromPath(found).map(notation), optimal: true, via: "search" };
  // [] means the search finished and nothing shorter than the best candidate exists
  if (best) return { moves: best.seq.map(notation), optimal: found != null, via: best.via };
  throw new Error("couldn't load the solver, and the cube is too scrambled to solve without it");
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.type === "init") { init(data.moves); return; }
  if (data.type !== "solve") return;
  // one at a time, in order
  queue = queue.then(async () => {
    const t0 = performance.now();
    try {
      const res = await solve(data);
      self.postMessage({ id: data.id, ...res, ms: Math.round(performance.now() - t0) });
    } catch (err) {
      self.postMessage({ id: data.id, error: err?.message ?? String(err) });
    }
  });
};
