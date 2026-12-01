/**
 * Turns a smart cube's orientation stream into a rotation in screen axes
 * (x right, y up, z towards the viewer) for CubeView.setOrientation().
 *
 * cubing.js reports a quaternion relative to the first reading after
 * connecting, in the sensor's own axes. Two things are unknown, and both are
 * fixed here:
 *
 *  1. Home pose. "Set home" records the reading while the cube is held with
 *     white on top and green facing the screen; later readings are taken
 *     relative to it.
 *  2. Sensor frame. The sensor's axes need not line up with the screen's, and
 *     its data may be mirrored (left- vs right-handed) or inverted. A mirrored
 *     stream composes rotations in the opposite order, so it is first undone
 *     by flipping one quaternion component; after that the rest is a fixed
 *     rotation of the axes. Teaching asks for three known quarter turns and
 *     tries both "as is" and "flipped", keeping whichever explains all three.
 *     Until taught, the data is assumed to already match the screen
 *     (cubing.js converts GoCube data to three.js conventions).
 *
 * Moves are reported by center color, so the labels on the faces stay right
 * whichever way the cube is held. Only the view needs turning.
 */
import { Matrix4, Quaternion, Vector3 } from "three";

const STORE_KEY = "gyroFrame";  // { flip: boolean, axes: [x, y, z, w] }
const TEACH_MIN_DEG = 60;       // a teach turn must be at least this far
const SETTLE_MS = 450;          // ...and then held still this long
const SETTLE_DEG = 2;           // "still" = moves less than this between checks

/** Unit axis (for a positive angle) and angle in degrees of a rotation. */
export function axisAngle(q) {
  const s = q.w < 0 ? -1 : 1; // q and -q are the same rotation
  const w = Math.min(1, q.w * s);
  const sin = Math.sqrt(1 - w * w);
  const axis = sin < 1e-6 ? new Vector3(1, 0, 0) : new Vector3((q.x * s) / sin, (q.y * s) / sin, (q.z * s) / sin);
  return { axis, deg: (2 * Math.acos(w) * 180) / Math.PI };
}

/** Undo a mirrored stream: flipping one component turns it back into a proper one. */
const flipped = (q) => new Quaternion(q.x, -q.y, q.z, q.w);

// The teach turns, as rotation axes in screen space:
//  tip the top towards you             → +90° about +x
//  turn the right face to point at you → +90° about −y
//  roll it clockwise, top to the right → +90° about −z  (= x × −y)
const TEACH_STEPS = [
  { id: "tip", screenAxis: new Vector3(1, 0, 0) },
  { id: "turn", screenAxis: new Vector3(0, -1, 0) },
  { id: "roll", screenAxis: new Vector3(0, 0, -1) },
];

export class Gyro {
  /**
   * @param {{ onRotation?: (q: Quaternion) => void, onTeach?: (state: object) => void, onFirstData?: () => void }} handlers
   */
  constructor({ onRotation, onTeach, onFirstData } = {}) {
    this.onRotation = onRotation ?? (() => {});
    this.onTeach = onTeach ?? (() => {});
    this.onFirstData = onFirstData ?? (() => {});
    this.raw = new Quaternion();
    this.ref = new Quaternion();       // raw reading at the home pose
    this.flip = false;                 // stream is mirrored: un-flip each reading
    this.axes = new Quaternion();      // sensor axes → screen axes
    this.axesTaught = false;
    this.hasData = false;
    this.teach = null;
    this.load();
  }

  /** Feed one reading from puzzle.addOrientationListener: {x, y, z, w}. */
  feed(q) {
    this.raw.set(q.x, q.y, q.z, q.w).normalize();
    if (!this.hasData) {
      this.hasData = true;
      this.onFirstData();
    }
    if (this.teach) this.checkTeach();
    this.onRotation(this.screenRotation());
  }

  /** Rotation from the home pose to now, in screen axes. */
  screenRotation() {
    const fix = this.flip ? flipped : (q) => q.clone();
    const delta = fix(this.raw).multiply(fix(this.ref).invert());
    return this.axes.clone().multiply(delta).multiply(this.axes.clone().invert());
  }

  /** The cube is being held in the home pose right now. */
  setHome() {
    this.ref.copy(this.raw);
    this.onRotation(this.screenRotation());
  }

  /* --- teaching the sensor frame ---------------------------------- */

  startTeach() {
    clearInterval(this.teachTimer);
    // `poses` keeps the raw reading at home and after each completed turn
    this.teach = { step: 0, poses: [this.raw.clone()], lastDeg: 0, stillSince: performance.now() };
    // readings may stop arriving while the cube is held still, so check on a timer too
    this.teachTimer = setInterval(() => this.checkTeach(), 100);
    this.emitTeach("step");
  }

  cancelTeach() {
    clearInterval(this.teachTimer);
    this.teach = null;
  }

  emitTeach(status, extra = {}) {
    const t = this.teach;
    this.onTeach({ status, step: t ? TEACH_STEPS[t.step]?.id : null, index: t?.step ?? 0, count: TEACH_STEPS.length, ...extra });
  }

  checkTeach() {
    const t = this.teach;
    if (!t) return;
    // the angle turned is the same whether or not the stream is mirrored
    const { deg } = axisAngle(this.raw.clone().multiply(t.poses.at(-1).clone().invert()));
    const now = performance.now();
    if (deg < TEACH_MIN_DEG || Math.abs(deg - t.lastDeg) > SETTLE_DEG) t.stillSince = now;
    t.lastDeg = deg;
    this.emitTeach("progress", { progress: Math.min(1, deg / 90) });
    if (deg < TEACH_MIN_DEG || now - t.stillSince < SETTLE_MS) return;

    // this turn is done; measure the next one from here
    t.poses.push(this.raw.clone());
    t.step++;
    t.lastDeg = 0;
    t.stillSince = now;
    if (t.step < TEACH_STEPS.length) {
      this.emitTeach("step");
      return;
    }
    clearInterval(this.teachTimer);
    const ok = this.solve(t.poses);
    this.teach = null;
    this.onTeach({ status: ok ? "done" : "error" });
    if (ok) this.onRotation(this.screenRotation());
  }

  /** Try the stream as-is and un-mirrored; keep the reading that explains all three turns. */
  solve(poses) {
    let best = null;
    for (const flip of [false, true]) {
      const fix = flip ? flipped : (q) => q.clone();
      const axes = poses.slice(1).map((p, i) => axisAngle(fix(p).multiply(fix(poses[i]).invert())).axis);
      const fit = fitAxes(axes);
      if (fit && (!best || fit.score > best.score)) best = { ...fit, flip };
    }
    if (!best) return false;
    this.flip = best.flip;
    this.axes.copy(best.rotation);
    this.axesTaught = true;
    localStorage.setItem(STORE_KEY, JSON.stringify({ flip: this.flip, axes: this.axes.toArray() }));
    return true;
  }

  load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY));
      if (saved && Array.isArray(saved.axes) && saved.axes.length === 4 && saved.axes.every(Number.isFinite)) {
        this.axes.fromArray(saved.axes).normalize();
        this.flip = !!saved.flip;
        this.axesTaught = true;
      }
    } catch { /* keep the defaults */ }
  }

  forgetAxes() {
    localStorage.removeItem(STORE_KEY);
    this.axes.identity();
    this.flip = false;
    this.axesTaught = false;
    this.onRotation(this.screenRotation());
  }
}

/**
 * Rotation taking measured sensor axes [a1, a2, a3] onto the teach steps'
 * screen axes, or null if they don't form a consistent right-handed set.
 */
function fitAxes([a1, a2, a3]) {
  const ortho = Math.abs(a1.dot(a2));
  if (ortho > 0.5) return null; // turns about (nearly) the same axis
  const s1 = a1.clone().normalize();
  const s2 = a2.clone().addScaledVector(s1, -s1.dot(a2)).normalize();
  const s3 = s1.clone().cross(s2);
  const third = a3.dot(s3); // +1 when the third turn agrees with the first two
  if (third < 0.5) return null;
  const [t1, t2, t3] = TEACH_STEPS.map((s) => s.screenAxis);
  const S = new Matrix4().makeBasis(s1, s2, s3);
  const T = new Matrix4().makeBasis(t1, t2, t3);
  return { rotation: new Quaternion().setFromRotationMatrix(T.multiply(S.transpose())), score: third - ortho };
}
