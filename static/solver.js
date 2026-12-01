/**
 * Tracks the cube's state from the moves it reports and asks solver-worker.js
 * for the shortest way back to solved.
 *
 * Like the live cube view, it assumes the cube was solved when the page loaded
 * (or when "Reset to solved" was pressed) and follows it move by move from there.
 */
import { cube3x3x3 } from "cubing/puzzles";

const QUARTER_TURNS = ["U", "U'", "R", "R'", "F", "F'", "D", "D'", "L", "L'", "B", "B'"];

export class CubeSolver {
  constructor() {
    this.pattern = null;
    this.history = [];       // moves since the cube was last solved (null: unknown)
    this.pending = [];       // moves made before the puzzle definition loaded
    this.worker = null;
    this.nextId = 0;
    this.calls = new Map();  // request id -> { resolve, reject }
    this.ready = cube3x3x3.kpuzzle().then((kpuzzle) => {
      this.kpuzzle = kpuzzle;
      this.pattern = kpuzzle.defaultPattern();
      for (const mv of this.pending) this.applyMove(mv);
      this.pending = null;
    });
  }

  applyMove(move) {
    if (!this.pattern) { this.pending.push(move); return; }
    try {
      this.pattern = this.pattern.applyMove(move);
    } catch {
      return; // not a move a 3x3 understands; the live cube ignores it too
    }
    // Every move since solved: undoing them is one way back. Only plain face
    // turns are kept; after anything else (a slice, say) the solver does without.
    if (this.isSolved()) this.history = [];
    else if (this.history && /^[URFDLB]2?'?$/.test(move)) this.history.push(move);
    else this.history = null;
  }

  reset() {
    this.history = [];
    if (this.pattern) this.pattern = this.kpuzzle.defaultPattern();
    else this.pending = [];
  }

  /** Solved, ignoring which way the centers are turned (no one can see that). */
  isSolved() {
    if (!this.pattern) return !this.pending.length;
    const { CORNERS, EDGES } = this.pattern.patternData;
    return [CORNERS, EDGES].every((o) => o.pieces.every((p, i) => p === i && o.orientation[i] === 0));
  }

  /** Shortest solution from the current state: { moves: ["R", "U'", "F2", …], optimal, ms }. */
  async solve() {
    await this.ready;
    this.startWorker();
    const { CORNERS, EDGES } = this.pattern.patternData;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.worker.postMessage({
        type: "solve", id,
        corners: { pieces: [...CORNERS.pieces], orientation: [...CORNERS.orientation] },
        edges: { pieces: [...EDGES.pieces], orientation: [...EDGES.orientation] },
        history: this.history && [...this.history],
      });
    });
  }

  startWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL("./solver-worker.js", import.meta.url), { type: "module" });
    this.worker.onmessage = ({ data }) => {
      const call = this.calls.get(data.id);
      if (!call) return;
      this.calls.delete(data.id);
      if (data.error) call.reject(new Error(data.error));
      else call.resolve(data);
    };
    this.worker.onerror = (e) => {
      e.preventDefault();
      const err = new Error("the solver stopped: " + (e.message || "worker error"));
      for (const call of this.calls.values()) call.reject(err);
      this.calls.clear();
      this.worker.terminate();
      this.worker = null; // start a fresh one next time
    };
    // the worker builds its move tables from the same puzzle definition we track with
    this.worker.postMessage({
      type: "init",
      moves: QUARTER_TURNS.map((name) => {
        const t = this.kpuzzle.moveToTransformation(name).transformationData;
        const orbit = (o) => ({ permutation: [...o.permutation], orientationDelta: [...o.orientationDelta] });
        return { name, corners: orbit(t.CORNERS), edges: orbit(t.EDGES) };
      }),
    });
  }
}
