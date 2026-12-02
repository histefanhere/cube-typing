/**
 * A small custom 3x3 cube renderer (three.js) that can draw what each move
 * does right on the cube: a curved arrow per move with a label for the key it
 * types (or the layer it switches to).
 *
 *  - Face turns are animated and tracked per cubie, so the view stays in sync
 *    with the physical cube.
 *  - Overlays belong to the faces (by center color), not to the cubies, so they
 *    stay put while the stickers turn underneath them.
 *  - The whole puzzle sits in one orientation group, posed as
 *      drag offset · home view · device rotation
 *    The home view acts like a camera fixed above the cube in your hand: in
 *    front of green while a gyroscope cube (setOrientation) drives it, above
 *    and to the right otherwise. Turning the cube on its vertical axis keeps
 *    white on top. The gyroscope and the mouse can both turn it without
 *    fighting each other.
 *  - Labels are camera-facing sprites (always upright and readable) that fade
 *    out as their face turns away from the viewer (or, in see-through mode,
 *    show dimmed through the cube). Arrows always run downwards on screen, so a
 *    clockwise turn sits on the right of a face towards you and on the left
 *    of one seen through the cube.
 *  - Simple mode quiets the cube down so the labels stand out: dark, muted
 *    stickers and no arrows except for the hinted next move and the flash
 *    right after a turn.
 */
import * as THREE from "three";

// Face normal and the direction that counts as "up" when looking straight at that face.
// For every face, x = up × normal is "right", so clockwise = from +up towards +right.
const FACES = {
  U: { n: [0, 1, 0], up: [0, 0, -1] },
  D: { n: [0, -1, 0], up: [0, 0, 1] },
  F: { n: [0, 0, 1], up: [0, 1, 0] },
  B: { n: [0, 0, -1], up: [0, 1, 0] },
  R: { n: [1, 0, 0], up: [0, 1, 0] },
  L: { n: [-1, 0, 0], up: [0, 1, 0] },
};
const FACE_NAMES = Object.keys(FACES);

const DEFAULT_COLORS = { U: "#f4f4f4", D: "#ffd23f", F: "#3ccf6e", B: "#3f8cff", R: "#ff4d4d", L: "#ff9a2e" };

const BODY = "#0d0b16";      // cubie plastic
const SIMPLE_BODY = "#1d1a2b";
const SIMPLE_TINT = 0.32;    // how much of each face color the muted stickers keep
const CUBIE = 0.98;          // cubie body size (1 = no gap)
const HALF = 1.5;            // half the puzzle's edge length
const TURN_MS = 140;         // face turn animation
const ARROW_R = 1.02;        // arrow arc radius on a face
const LABEL_X = 0.5;         // label offset from the face center
const LABEL_H = 0.5;         // label height in world units
const DEG = Math.PI / 180;

const v3 = (a) => new THREE.Vector3(...a);
const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const easeOut = (t) => 1 - Math.pow(1 - t, 3);

/** Parse a face turn like R, U', F2, B2' → { face, turns } (turns: +1 = clockwise). */
export function parseMove(move) {
  const m = /^([URFDLB])(2?)('?)$/.exec(String(move).trim());
  if (!m) return null;
  return { face: m[1], turns: (m[2] ? 2 : 1) * (m[3] ? -1 : 1) };
}

function roundedSquare(size, radius) {
  const h = size / 2, r = radius, s = new THREE.Shape();
  s.moveTo(-h + r, -h);
  s.lineTo(h - r, -h); s.quadraticCurveTo(h, -h, h, -h + r);
  s.lineTo(h, h - r); s.quadraticCurveTo(h, h, h - r, h);
  s.lineTo(-h + r, h); s.quadraticCurveTo(-h, h, -h, h - r);
  s.lineTo(-h, -h + r); s.quadraticCurveTo(-h, -h, -h + r, -h);
  return s;
}

/** A flat arc-shaped arrow from angle a0 to a1 (radians), head at a1. */
function arcArrowShape(r, a0, a1, width, headLen, headW) {
  const dir = Math.sign(a1 - a0);
  const aHead = a1 - dir * (headLen / r);
  const p = (rad, a) => new THREE.Vector2(rad * Math.cos(a), rad * Math.sin(a));
  const N = 32, pts = [];
  for (let i = 0; i <= N; i++) pts.push(p(r + width / 2, a0 + ((aHead - a0) * i) / N));
  pts.push(p(r + headW / 2, aHead), p(r, a1), p(r - headW / 2, aHead));
  for (let i = N; i >= 0; i--) pts.push(p(r - width / 2, a0 + ((aHead - a0) * i) / N));
  return new THREE.Shape(pts);
}

/** Arrow geometry for one move on a face; clockwise arrows run down the right side. */
function arrowGeometries(clockwise) {
  const [a0, a1] = clockwise ? [62 * DEG, -62 * DEG] : [118 * DEG, 242 * DEG];
  const dir = Math.sign(a1 - a0), o = 0.045;
  const fill = arcArrowShape(ARROW_R, a0, a1, 0.13, 0.26, 0.34);
  const outline = arcArrowShape(ARROW_R, a0 - (dir * o) / ARROW_R, a1 + (dir * o * 1.6) / ARROW_R, 0.13 + 2 * o, 0.26 + o, 0.34 + 2.8 * o);
  return { fill: new THREE.ShapeGeometry(fill), outline: new THREE.ShapeGeometry(outline) };
}
const ARROW_GEOMS = { cw: null, ccw: null };

/** Pill-shaped text label drawn to a canvas texture. */
function makeLabelTexture(text, { bg, fg, border, small }) {
  const S = 4; // supersample for crisp text
  const H = 30 * S, padX = (small ? 9 : 8) * S, lw = 2.5 * S;
  const font = `700 ${(small ? 15 : 22) * S}px Fredoka, Nunito, "Segoe UI Symbol", system-ui, sans-serif`;
  const c = document.createElement("canvas");
  let ctx = c.getContext("2d");
  ctx.font = font;
  const w = Math.max(H, Math.ceil(ctx.measureText(text).width) + padX * 2);
  c.width = w + lw * 2;
  c.height = H + lw * 2;
  ctx = c.getContext("2d");
  ctx.font = font;
  ctx.beginPath();
  ctx.roundRect(lw, lw, w, H, H / 2);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = lw;
  ctx.strokeStyle = border;
  ctx.stroke();
  ctx.fillStyle = fg;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, c.width / 2, c.height / 2 + S);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return { tex, aspect: c.width / c.height };
}

export class CubeView {
  /**
   * @param {HTMLElement} container element to fill with the canvas
   * @param {{ colors?: Record<string,string> }} opts sticker colors per face
   */
  constructor(container, { colors = DEFAULT_COLORS } = {}) {
    this.container = container;
    this.colors = colors;
    this.labels = {};            // move -> { text, kind: "key" | "layer" | "none" }
    this.nextMove = null;
    this.showLabels = true;
    this.seeThrough = false;      // also draw hidden faces' labels through the cube
    this.simple = false;          // muted stickers, arrows only where they help
    this.flashes = new Map();    // move -> flash end time
    this.queue = [];
    this.anim = null;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);

    // root: orientation (drag / gyroscope). puzzle: the cubies.
    this.root = new THREE.Group();
    this.scene.add(this.root);
    this.puzzle = new THREE.Group();
    this.root.add(this.puzzle);
    // Home views. Without a gyroscope: a ¾ view onto the white-green-red corner,
    // so three faces show. With one: green straight on (white-green edge nearest),
    // matching how the calibration asks you to hold the cube.
    const tilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 32 * DEG);
    this.cornerHomeQ = tilt.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -40 * DEG));
    this.frontHomeQ = tilt;
    this.homeQ = this.cornerHomeQ;
    this.deviceQ = new THREE.Quaternion(); // physical cube's rotation, in screen axes
    this.dragQ = new THREE.Quaternion();   // mouse offset on top, in screen axes
    this.targetQ = this.homeQ.clone();
    this.root.quaternion.copy(this.homeQ);

    this.buildCubies();
    this.buildOverlays();
    this.bindPointer();

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    // labels use the page's web font; redraw them once it's available
    document.fonts?.ready.then(() => this.refreshLabels());

    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  /* ---------------------------------------------------------------- */
  /* Puzzle                                                            */
  /* ---------------------------------------------------------------- */

  buildCubies() {
    const bodyGeom = new THREE.BoxGeometry(CUBIE, CUBIE, CUBIE);
    const bodyMat = (this.bodyMat = new THREE.MeshBasicMaterial());
    const stickerGeom = new THREE.ShapeGeometry(roundedSquare(0.84, 0.13));
    const stickerMats = (this.stickerMats = Object.fromEntries(FACE_NAMES.map((f) => [f, new THREE.MeshBasicMaterial()])));
    this.applyCubeColors();
    const z = new THREE.Vector3(0, 0, 1);

    this.cubies = [];
    for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let zz = -1; zz <= 1; zz++) {
      if (!x && !y && !zz) continue;
      const cubie = new THREE.Group();
      cubie.position.set(x, y, zz);
      cubie.userData.home = cubie.position.clone();
      cubie.add(new THREE.Mesh(bodyGeom, bodyMat));
      for (const f of FACE_NAMES) {
        const n = v3(FACES[f].n);
        if (n.dot(cubie.position) < 0.5) continue;
        const s = new THREE.Mesh(stickerGeom, stickerMats[f]);
        s.quaternion.setFromUnitVectors(z, n);
        s.position.copy(n).multiplyScalar(CUBIE / 2 + 0.003);
        cubie.add(s);
      }
      this.puzzle.add(cubie);
      this.cubies.push(cubie);
    }
  }

  /** Body and sticker colors for the current mode. */
  applyCubeColors() {
    const body = new THREE.Color(this.simple ? SIMPLE_BODY : BODY);
    this.bodyMat.color.copy(body);
    for (const f of FACE_NAMES) {
      const c = new THREE.Color(this.colors[f]);
      this.stickerMats[f].color.copy(this.simple ? body.clone().lerp(c, SIMPLE_TINT) : c);
    }
  }

  /** Queue an animated face turn. Unknown moves (slices, rotations) are ignored. */
  applyMove(move) {
    const m = parseMove(move);
    if (!m) return false;
    // never fall behind a fast turner: finish whatever is in flight first
    if (this.anim) this.finishTurn();
    this.startTurn(m);
    return true;
  }

  startTurn({ face, turns }) {
    const axis = v3(FACES[face].n);
    const pivot = new THREE.Group();
    this.puzzle.add(pivot);
    this.root.updateMatrixWorld(true); // attach() relies on current world matrices
    const layer = this.cubies.filter((c) => c.position.dot(axis) > 0.5);
    for (const c of layer) pivot.attach(c);
    this.anim = { pivot, layer, axis, angle: (-turns * Math.PI) / 2, start: performance.now(), dur: TURN_MS * Math.sqrt(Math.abs(turns)) };
  }

  finishTurn() {
    const { pivot, layer, axis, angle } = this.anim;
    pivot.quaternion.setFromAxisAngle(axis, angle);
    this.root.updateMatrixWorld(true);
    const m = new THREE.Matrix4();
    for (const c of layer) {
      this.puzzle.attach(c);
      // snap away floating point drift so turns never accumulate error
      c.position.round();
      m.makeRotationFromQuaternion(c.quaternion);
      m.elements.forEach((e, i) => (m.elements[i] = Math.round(e)));
      c.quaternion.setFromRotationMatrix(m);
    }
    this.puzzle.remove(pivot);
    this.anim = null;
  }

  /** Back to solved (cubies only; the view orientation is kept). */
  reset() {
    if (this.anim) this.finishTurn();
    for (const c of this.cubies) {
      c.position.copy(c.userData.home);
      c.quaternion.identity();
    }
  }

  /* ---------------------------------------------------------------- */
  /* Orientation: gyroscope + drag                                     */
  /* ---------------------------------------------------------------- */

  /**
   * How far the physical cube has turned from its home pose (white up, green
   * facing the screen), as a rotation {x, y, z, w} in the holder's axes: x to
   * their right, y up, z towards them. Identity shows the normal home view. The view
   * eases towards it every frame, which also smooths sensor jitter.
   */
  setOrientation(q) {
    this.deviceQ.set(q.x, q.y, q.z, q.w).normalize();
    this.homeQ = this.frontHomeQ;
    this.updateTarget();
  }

  /** Drop any device rotation (gyroscope off). */
  clearOrientation() {
    this.deviceQ.identity();
    this.homeQ = this.cornerHomeQ;
    this.updateTarget();
  }

  /** Undo the mouse offset. */
  resetView() {
    this.dragQ.identity();
    this.updateTarget();
  }

  updateTarget() {
    this.targetQ.copy(this.dragQ).multiply(this.homeQ).multiply(this.deviceQ).normalize();
  }

  bindPointer() {
    const el = this.renderer.domElement;
    el.style.touchAction = "none";
    el.style.cursor = "grab";
    let last = null;
    const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), q = new THREE.Quaternion();
    el.addEventListener("pointerdown", (e) => {
      last = [e.clientX, e.clientY];
      el.setPointerCapture(e.pointerId);
      el.style.cursor = "grabbing";
    });
    el.addEventListener("pointermove", (e) => {
      if (!last) return;
      const dx = e.clientX - last[0], dy = e.clientY - last[1];
      last = [e.clientX, e.clientY];
      this.dragQ.premultiply(q.setFromAxisAngle(Y, dx * 0.009)).premultiply(q.setFromAxisAngle(X, dy * 0.009)).normalize();
      this.updateTarget();
      this.root.quaternion.copy(this.targetQ); // follow the finger exactly
    });
    const end = () => { last = null; el.style.cursor = "grab"; };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("dblclick", () => this.resetView());
  }

  /* ---------------------------------------------------------------- */
  /* Move overlays: arrows + labels                                    */
  /* ---------------------------------------------------------------- */

  buildOverlays() {
    ARROW_GEOMS.cw ??= arrowGeometries(true);
    ARROW_GEOMS.ccw ??= arrowGeometries(false);
    this.faces = {};
    this.moves = {};
    for (const f of FACE_NAMES) {
      const n = v3(FACES[f].n), up = v3(FACES[f].up), right = up.clone().cross(n);
      const g = new THREE.Group();
      g.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, n));
      g.position.copy(n).multiplyScalar(HALF);
      this.root.add(g);
      this.faces[f] = { group: g, normal: n, front: 1, back: 0 };

      for (const [move, cw] of [[f, true], [f + "'", false]]) {
        const geoms = cw ? ARROW_GEOMS.cw : ARROW_GEOMS.ccw;
        const mat = (color) => new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false, side: THREE.DoubleSide });
        const arrow = new THREE.Group();
        const outline = new THREE.Mesh(geoms.outline, mat(0x14102a));
        const fill = new THREE.Mesh(geoms.fill, mat(0xffffff));
        outline.position.z = 0.012;
        fill.position.z = 0.018;
        outline.renderOrder = 1;
        fill.renderOrder = 2;
        arrow.add(outline, fill);
        g.add(arrow);

        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false }));
        sprite.position.set(cw ? LABEL_X : -LABEL_X, 0, 0.14);
        sprite.renderOrder = 3;
        g.add(sprite);

        this.moves[move] = { face: f, arrow, outline, fill, sprite, aspect: 1 };
      }
    }
  }

  /**
   * What each move does on the current layer.
   * @param {Record<string, {text: string, kind: "key"|"layer"|"none"}>} labels keyed by move (R, R', …)
   */
  setMapping(labels) {
    this.labels = labels ?? {};
    this.refreshLabels();
  }

  /** Highlight the move the typing hint suggests next (or null). */
  setNextMove(move) {
    if (move === this.nextMove) return;
    this.nextMove = move;
    this.refreshLabels();
  }

  /** Briefly light up a move's arrow, e.g. right after it was made. */
  flash(move) {
    this.flashes.set(move, performance.now() + 260);
  }

  setLabelsVisible(show) {
    this.showLabels = show;
  }

  /** Also show the hidden faces' labels, dimmed, through the cube. */
  setSeeThrough(on) {
    this.seeThrough = on;
  }

  /** A calmer cube: muted stickers, and arrows only for the next move and flashes. */
  setSimple(on) {
    this.simple = on;
    this.applyCubeColors();
  }

  /** Re-read theme colors (accent / layer) and redraw every label. */
  refreshLabels() {
    const css = getComputedStyle(document.documentElement);
    const accent = css.getPropertyValue("--accent").trim() || "#9d7bff";
    const layer = css.getPropertyValue("--layer").trim() || "#ff6fd8";
    const ink = "#14102a";
    for (const [move, m] of Object.entries(this.moves)) {
      const info = this.labels[move] ?? { text: "", kind: "none" };
      const isNext = move === this.nextMove;
      m.kind = info.kind;
      m.sprite.material.map?.dispose();
      m.sprite.material.map = null;
      if (info.kind !== "none") {
        const style = isNext ? { bg: accent, fg: "#ffffff", border: ink }
          : info.kind === "layer" ? { bg: layer, fg: "#ffffff", border: ink, small: true }
          : { bg: "#ffffff", fg: ink, border: ink };
        const { tex, aspect } = makeLabelTexture(info.text, { ...style, small: style.small || info.kind === "layer" });
        m.sprite.material.map = tex;
        m.aspect = aspect;
      }
      m.sprite.material.needsUpdate = true;
      m.baseColor = new THREE.Color(isNext ? accent : info.kind === "layer" ? layer : "#ffffff");
      m.fill.material.color.copy(m.baseColor);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Frame loop                                                        */
  /* ---------------------------------------------------------------- */

  resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // keep the cube plus its labels in frame whatever the panel's shape
    const radius = 2.75, t = Math.tan((this.camera.fov / 2) * DEG);
    this.camera.position.set(0, 0, radius / (t * Math.min(1, this.camera.aspect)));
    this.camera.lookAt(0, 0, 0);
    this.camera.updateProjectionMatrix();
  }

  loop(now) {
    requestAnimationFrame(this.loop);

    // ease towards the target orientation (smooths gyroscope jitter)
    if (this.root.quaternion.angleTo(this.targetQ) > 1e-4) this.root.quaternion.slerp(this.targetQ, 0.3);

    if (this.anim) {
      const t = Math.min(1, (now - this.anim.start) / this.anim.dur);
      this.anim.pivot.quaternion.setFromAxisAngle(this.anim.axis, this.anim.angle * easeOut(t));
      if (t >= 1) this.finishTurn();
    }

    // The camera never rolls, so screen-right is world +x; express it in cube coordinates.
    const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(this.root.quaternion.clone().invert());
    const x = new THREE.Vector3(), y = new THREE.Vector3(), basis = new THREE.Matrix4();

    // fade each face's overlays by how directly it faces the camera
    const nW = new THREE.Vector3(), toCam = new THREE.Vector3();
    for (const f of FACE_NAMES) {
      const face = this.faces[f];
      nW.copy(face.normal).applyQuaternion(this.root.quaternion);
      toCam.copy(this.camera.position).sub(nW.clone().multiplyScalar(HALF)).normalize();
      const facing = nW.dot(toCam);
      // Spin the overlay within the face so its arrows always run downwards on
      // screen: the clockwise one on the right half of a face towards you, on the
      // left half of one seen through the cube (a clockwise turn seen from behind
      // runs the other way round). The turn direction shown is always the real one,
      // and the two labels stay side by side instead of stacking at an angle.
      x.copy(camRight).addScaledVector(face.normal, -face.normal.dot(camRight));
      if (x.lengthSq() > 1e-4) {
        x.normalize();
        if (facing < 0) x.negate();
        y.crossVectors(face.normal, x);
        face.group.quaternion.setFromRotationMatrix(basis.makeBasis(x, y, face.normal));
      }
      // front: seen directly. back: hidden behind the cube, only drawn in see-through mode.
      face.front = this.showLabels ? smoothstep(0.12, 0.4, facing) : 0;
      face.back = this.showLabels && this.seeThrough ? smoothstep(0.12, 0.4, -facing) : 0;
    }

    const pulse = 1 + 0.07 * Math.sin(now / 160);
    for (const [move, m] of Object.entries(this.moves)) {
      const { front, back } = this.faces[m.face];
      const hidden = front <= 0.01;
      const isNext = move === this.nextMove;
      // Hidden labels read as "behind", except the hinted next move: dimmed, or on the
      // simple cube solid grey, so the stickers don't show through and muddy them.
      const greyed = hidden && this.simple && !isNext;
      const a = hidden ? back * (isNext || this.simple ? 0.95 : 0.5) : front;
      const on = a > 0.01 && m.kind !== "none";
      const flashEnd = this.flashes.get(move) ?? 0;
      const flash = flashEnd > now ? (flashEnd - now) / 260 : 0;
      if (!flash) this.flashes.delete(move);
      m.sprite.visible = on;
      // the label's side of the face already tells the turn direction
      m.arrow.visible = on && (!this.simple || isNext || flash > 0);
      if (!on) continue;

      // Hidden faces draw through the cube, and before the visible faces' labels
      // so those stay on top. Neither writes depth, so they never cut into each other.
      for (const mat of [m.outline.material, m.fill.material, m.sprite.material]) mat.depthTest = !hidden;
      const order = hidden ? 0 : 10;
      m.outline.renderOrder = order + 1;
      m.fill.renderOrder = order + 2;
      m.sprite.renderOrder = order + 3;

      m.outline.material.opacity = a;
      m.fill.material.opacity = a;
      m.fill.material.color.copy(m.baseColor).lerp(new THREE.Color(0xfff27a), flash);
      m.sprite.material.opacity = a;
      m.sprite.material.color.setScalar(greyed ? 0.62 : 1);

      const s = (isNext ? pulse : 1) * (1 + 0.15 * flash) * (hidden ? 0.85 : 1);
      m.arrow.scale.setScalar(s);
      m.sprite.scale.set(LABEL_H * m.aspect * s * (m.kind === "layer" ? 0.85 : 1), LABEL_H * s * (m.kind === "layer" ? 0.85 : 1), 1);
    }

    this.renderer.render(this.scene, this.camera);
  }
}
