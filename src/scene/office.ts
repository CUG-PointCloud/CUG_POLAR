/** Synthetic indoor survey. Coordinates are REP-103 metres, +Z up.
 * One set of architectural footprints drives both the scan and the occupancy grid.
 * These examples are never used for a live map. */
export type XY = { x: number; y: number }
export const halfX = 12,
  halfY = 7
export const obstacles = [
  { x: 3.2, y: 0.6, w: 0.62, d: 0.65, h: 1.76 },
  { x: -4.2, y: -1.3, w: 1.2, d: 0.9, h: 0.94 },
]

const fixtures: { x: number; y: number; w: number; d: number; z: number; h: number; density: number }[] =
  []
export const footprints: { x: number; y: number; w: number; d: number }[] = [...obstacles]
function solid(
  x: number,
  y: number,
  w: number,
  d: number,
  z: number,
  h: number,
  density = 1,
  block = true,
) {
  fixtures.push({ x, y, w, d, z, h, density })
  if (block && z < 1.1) footprints.push({ x, y, w, d })
}
const floor = (x: number, y: number, w: number, d: number, h: number) => solid(x, y, w, d, 0, h)
function wall(x1: number, y1: number, x2: number, y2: number, height = 2.86, density = 1) {
  solid(
    (x1 + x2) / 2,
    (y1 + y2) / 2,
    Math.abs(x1 - x2) + 0.08,
    Math.abs(y1 - y2) + 0.08,
    0,
    height,
    density,
  )
}

// Rear offices with recessed windows, glass mullions and door lintels.
wall(-12, -7, -12, 7, 2.8, 0.73)
wall(12, -7, 12, 7)
wall(-12, 7, 12, 7)
for (let x = -11; x < 12; x += 2) {
  solid(x, 6.88, 1.78, 0.15, 0.89, 0.1)
  solid(x, 6.88, 1.78, 0.13, 2.51, 0.07)
  solid(x - 0.91, 6.91, 0.08, 0.13, 0.94, 1.55)
}
for (const x of [-5, 3, 8]) wall(x, 2, x, 7)
for (const [a, b] of [
  [-12, -9.25],
  [-7.55, -1.8],
  [0.05, 4.3],
  [6.1, 9.25],
  [10.95, 12],
]) {
  wall(a, 2, b, 2, 2.68, 0.86)
  for (const x of [a, b]) floor(x, 2, 0.16, 0.24, 2.72)
}
for (const x of [-8.4, -0.875, 5.2, 10.1]) solid(x, 2, 1.72, 0.1, 2.26, 0.44, 0.85)
for (const x of [-10.8, -5.1, 1.6, 7.62, 11.4]) {
  floor(x, 1.86, 0.47, 0.48, 2.85)
  solid(x, 1.61, 0.3, 0.07, 1.17, 0.3)
}
// Partitions and lower returns in the foreground leave the corridor visible.
wall(-12, -7, 12, -7, 1.24, 0.41)
for (const x of [-6, 2.5, 8]) wall(x, -7, x, -2, 2.08, 0.65)
for (const [a, b, h] of [
  [-12, -10, 2.25],
  [-8.3, -6, 2.25],
  [-6, -3, 1.22],
  [-1.28, 2.5, 0.72],
  [2.5, 5.2, 1.28],
  [6.95, 8, 2.05],
  [8, 9.3, 2],
  [11, 12, 2.1],
]) {
  wall(a, -2, b, -2, h, 0.76)
}
for (const x of [-9.17, -2.14, 6.08, 10.14]) {
  const central = x === -2.14
  for (const side of [-0.88, 0.88]) floor(x + side, -2, 0.12, 0.15, central ? 1.24 : 2.32)
  if (!central) solid(x, -2, 1.8, 0.11, 2.24, 0.11)
}
for (const x of [-11.55, -6, 2.5, 8]) floor(x, -2.05, 0.43, 0.42, 2.4)
function chair(x: number, y: number, sign = 1) {
  solid(x, y, 0.48, 0.46, 0.4, 0.08, 1.4)
  solid(x, y + 0.21 * sign, 0.48, 0.09, 0.45, 0.52, 1.6)
  floor(x, y, 0.095, 0.095, 0.4)
  floor(x, y, 0.42, 0.38, 0.065)
}
function table(x: number, y: number, w: number, d: number) {
  solid(x, y, w, d, 0.72, 0.085, 1.2)
  for (const a of [-1, 1])
    for (const b of [-1, 1]) floor(x + a * (w / 2 - 0.1), y + b * (d / 2 - 0.1), 0.08, 0.08, 0.72)
}
function desk(x: number, y: number, sign: number) {
  table(x, y, 1.62, 0.82)
  solid(x, y + 0.15 * sign, 0.07, 0.12, 0.8, 0.26)
  solid(x, y + 0.15 * sign, 0.67, 0.085, 0.97, 0.41, 1.6)
  floor(x - 0.57, y, 0.42, 0.65, 0.68)
  chair(x + 0.08, y - 0.82 * sign, -sign)
}
for (const x of [-10.7, -9, -7.3]) desk(x, 6.34, 1)
for (const y of [3, 4.4, 5.8]) floor(-5.47, y, 0.68, 1.32, 1.85)
table(-0.95, 4.48, 4.24, 1.38)
for (let i = 0; i < 4; i++) for (const side of [-1, 1]) chair(-2.55 + i * 1.08, 4.48 + 1.1 * side, side)
floor(-0.9, 6.69, 3.6, 0.45, 0.79)
solid(-0.9, 6.88, 1.95, 0.12, 1.08, 1.02)
for (const x of [4.25, 5.96]) desk(x, 6.33, 1)
for (const y of [3.1, 4.32, 5.54]) floor(7.54, y, 0.62, 1.18, 1.87)
for (let i = 0; i < 3; i++) {
  floor(8.67, 3.3 + i * 1.3, 0.91, 1.02, 1.76)
  floor(11.4, 3.18 + i * 1.36, 0.8, 0.92, i === 1 ? 0.9 : 1.4)
}
for (const x of [-10.8, -9, -7.17]) desk(x, -6.36, -1)
floor(-6.64, -3.39, 0.77, 1.81, 1.46)
for (const x of [-4.74, -2.98, -1.22, 0.54]) desk(x, -6.34, -1)
floor(1.9, -3.41, 0.75, 1.76, 1.12)
floor(-5.16, -2.62, 1.34, 0.67, 0.92)
table(5.22, -4.72, 2.8, 1.26)
for (const x of [4.22, 5.22, 6.22]) for (const s of [-1, 1]) chair(x, -4.72 + s, s)
for (const y of [-6.3, -4.86, -3.42]) for (const x of [8.71, 11.4]) floor(x, y, 0.78, 1.22, 1.4)
const crates = obstacles[1]!
solid(crates.x, crates.y, 1.1, 0.82, 0, 0.56, 1.5)
solid(crates.x + 0.14, crates.y + 0.04, 0.7, 0.65, 0.56, 0.34, 1.5)

// Catmull–Rom interpolation of a walk from the office through the hallway and back.
const stops = [
  [-8.5, 3.85],
  [-8.4, 2.14],
  [-8, 0.65],
  [-6, 0.21],
  [-4.1, 0.26],
  [-2.1, 0.12],
  [0, 0],
  [3.2, -0.55],
  [6.5, -0.48],
  [7.17, 0.47],
  [5, 0.86],
  [3.35, -0.63],
  [-1, -0.68],
  [-4, -0.06],
  [-6.99, 0.02],
  [-8.35, 1.13],
  [-8.5, 3.85],
]
export function demoPose(progress: number, comparison = false): XY {
  const p = Math.max(0, Math.min(1, progress))
  const t = p <= 0.5 ? p * 12 : 6 + (p - 0.5) * 20
  const i = Math.floor(t),
    u = t - i
  const axis = (k: number) => {
    const at = (n: number) => stops[Math.max(0, Math.min(stops.length - 1, n))]![k]!
    const a = at(i - 1),
      b = at(i),
      c = at(i + 1),
      d = at(i + 2)
    return b + u * 0.5 * (c - a + u * (2 * a - 5 * b + 4 * c - d + u * (3 * b - a - 3 * c + d)))
  }
  return {
    x: axis(0) + (comparison ? p * (0.42 + 0.17 * Math.sin(13 * p)) : 0),
    y: axis(1) + (comparison ? p * (0.26 + 0.32 * Math.sin(p * 28)) : 0),
  }
}

let cached: Float32Array | undefined
// Synthetic return strength is kept separate from XYZ so it is never exported
// as measured intensity.
export let returnStrength = new Uint8Array()
export function demoCloud(): Float32Array {
  if (cached) return cached
  let seed = 417
  function rnd() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const xyz: number[] = [],
    intensity: number[] = []
  let strength = 1
  const noise = (r: number) => (rnd() + rnd() - 1) * r
  const hit = (x: number, y: number, z: number) => {
    const r = rnd() < 0.016 ? 0.13 : 0.017
    xyz.push(x + noise(r), y + noise(r), z + noise(r))
    const shadow = 0.9 + 0.06 * Math.cos(1.8 * x + 2.5 * y) + 0.04 * Math.sin(x * 2.9 - y * 1.36)
    intensity.push(Math.round(255 * Math.min(1, strength * shadow)))
  }
  // Accumulated scans. Decimate grazing returns and keep faint scanline bands.
  for (const { x, y, w, d, z, h, density } of fixtures) {
    const radius = 0.048 / Math.sqrt(density)
    function face(
      width: number,
      height: number,
      emit: (a: number, b: number) => void,
      visibility: number,
    ) {
      for (let j = 0; j <= Math.ceil(height / radius); j++) {
        const row = (j / Math.ceil(height / radius) - 0.5) * height
        const strength = (0.63 + rnd() * 0.42) * visibility
        const phase = rnd() * 0.45
        for (let i = 0; i <= Math.ceil(width / radius); i++) {
          if (rnd() > strength) continue
          const col = ((i + phase) / Math.ceil(width / radius) - 0.5) * width
          emit(col + noise(radius * 0.7), row + noise(radius * 0.32))
        }
      }
    }
    for (const side of [-1, 1]) {
      const facing = (axis: number) => (axis * side < 0 ? 0.95 : 0.29)
      strength = side === 1 ? 0.72 : 0.94
      if (y === 7) strength = 0.82
      face(w, h, (u, v) => hit(x + u, y + (side * d) / 2, z + h / 2 + v), d < 0.25 ? facing(y) : 0.87)
      strength = side === 1 ? 0.59 : 0.7
      face(d, h, (u, v) => hit(x + (side * w) / 2, y + u, z + h / 2 + v), w < 0.25 ? facing(x) : 0.85)
    }
    strength = 1.17
    face(w, d, (u, v) => hit(x + u, y + v, z + h), 1)
  }
  strength = 1.1
  for (let i = 0; i < 50000; i++) {
    const x = rnd() * 24 - 12,
      y = rnd() * 14 - 7
    if (rnd() < 0.9 - Math.abs(y) * 0.062) hit(x, y, noise(0.011))
  }
  // Near-floor rings from overlapping sensor poses.
  for (const cx of [-8.2, -5.25, -2.6, 0, 2.75, 5.6, 8.3]) {
    for (const r of [1.14, 1.4, 1.74, 2.2, 2.85, 3.8, 5.25]) {
      for (let a = 0; a < 2 * Math.PI; a += 0.035 / r) {
        const x = cx + r * Math.cos(a),
          y = 0.14 * Math.sin(cx) + r * Math.sin(a)
        if (Math.abs(x) < 11.95 && Math.abs(y) < 1.95 && rnd() < 0.86) hit(x, y, 0.012)
      }
    }
  }
  // A standing pedestrian for the simulated detection layer.
  const human = obstacles[0]!
  function body(dx: number, dy: number, z: number, rx: number, ry: number, rz: number) {
    for (let i = 0; i < 2200 * rz; i++) {
      const a = rnd() * 2 * Math.PI,
        u = rnd() * 2 - 1,
        c = Math.sqrt(1 - u * u)
      hit(human.x + dx + c * rx * Math.cos(a), human.y + dy + c * ry * Math.sin(a), z + u * rz)
    }
  }
  for (let side = -1; side <= 1; side += 2) {
    body(side * 0.052, side * 0.115, 0.46, 0.1, 0.084, 0.46)
    body(0, side * 0.246, 1.1, 0.08, 0.078, 0.34)
  }
  body(0, 0, 1.13, 0.15, 0.24, 0.42)
  body(0, 0, 1.615, 0.113, 0.113, 0.144)
  cached = new Float32Array(xyz)
  returnStrength = new Uint8Array(intensity)
  return cached
}
