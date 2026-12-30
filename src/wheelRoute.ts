import { distance, getPrior, type Route, type XY, type Prior } from './patrolGrid'

// R2 is a ring. Keep inspection targets on the continuous path, including its seam.
export const ring: Route = {
  margin: 0.3,
  projected: false,
  closed: true,
  sites: [
    [-42.025, -36.975, 92],
    [-26.025, 7.025, 30],
    [13.975, -11.025, -55],
    [-5.025, -55.975, -156],
    [-32.475, -45.375, 155],
  ].map(([x, y, yaw], i) => ({
    x,
    y,
    yaw,
    name: ['起点', '北侧转角', '东侧转角', '南侧转角', '西南走廊'][i],
  })),
}

// Collinear points on the western corridor; no terminal U-turn.
export const corridor: Route = {
  margin: 0.45,
  closed: false,
  projected: true,
  sites: Array.from({ length: 5 }, (_, i) => ({
    x: +(-36.575 + 2.5 * i).toFixed(3),
    y: +(-14.475 + 5.25 * i).toFixed(3),
    yaw: 64.54,
    name: i === 0 ? '西廊起点' : i === 4 ? '北端终点' : '西廊巡检 ' + i,
  })),
}
type Leg = ReturnType<Prior['legs']>[number]
const STEP = 0.1
const mix = (a: XY, b: XY, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
const wrap = (i: number, n: number) => ((i % n) + n) % n
const yaw = (a: XY, b: XY) => Math.atan2(b.y - a.y, b.x - a.x)
const angle = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const length = (path: XY[]) => path.slice(1).reduce((d, v, i) => d + distance(path[i], v), 0)

function resample(leg: Leg) {
  const src = leg.path
  if (src.length < 2) return src.slice()
  const count = Math.ceil(leg.length / STEP)
  const out = [src[0]]
  let j = 1,
    s = 0
  for (let i = 1; i < count; i++) {
    const want = (leg.length * i) / count
    while (j < src.length - 1 && s + distance(src[j - 1], src[j]) < want) {
      s += distance(src[j - 1], src[j])
      j++
    }
    out.push(mix(src[j - 1], src[j], (want - s) / distance(src[j - 1], src[j])))
  }
  out.push(src.at(-1)!)
  return out
}

// Lower bound on every point of a chord, including cells traversed between samples.
// Use EDT away from walls and exact point-to-segment distances near the margin.
export function clearance(p: Prior, a: XY, b: XY, limit: number) {
  const s = p.resolution,
    w = p.width,
    h = p.height,
    halfDiag = s * Math.SQRT1_2
  const la = p.toLocal(a),
    lb = p.toLocal(b)
  const dx = lb.x - la.x,
    dy = lb.y - la.y,
    len2 = dx * dx + dy * dy
  const cx = (la.x + lb.x) / 2,
    cy = (la.y + lb.y) / 2
  const ix = Math.floor(cx / s),
    iy = Math.floor(cy / s)
  if (ix < 0 || iy < 0 || ix >= w || iy >= h) return 0
  const bound = p.clearance[(h - 1 - iy) * w + ix] - 2 * halfDiag - Math.sqrt(len2) * 0.5
  if (bound >= limit) return bound
  const pad = limit + halfDiag
  const x0 = Math.floor((Math.min(la.x, lb.x) - pad) / s),
    x1 = Math.floor((Math.max(la.x, lb.x) + pad) / s)
  const y0 = Math.floor((Math.min(la.y, lb.y) - pad) / s),
    y1 = Math.floor((Math.max(la.y, lb.y) + pad) / s)
  if (x0 < 0 || x1 >= w || y0 < 0 || y1 >= h) return 0
  let min2 = pad * pad
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      if (p.grid[(h - 1 - y) * w + x] === 254) continue
      const u = (x + 0.5) * s - la.x,
        v = (y + 0.5) * s - la.y
      const t = len2 ? Math.max(0, Math.min(1, (dx * u + dy * v) / len2)) : 0
      min2 = Math.min(min2, (u - t * dx) ** 2 + (v - t * dy) ** 2)
    }
  return Math.max(0, Math.sqrt(min2) - halfDiag)
}

function smooth(p: Prior, legs: Leg[], route: Route, width: number) {
  const closed = route.closed,
    margin = route.margin
  const src: XY[] = [],
    pins = [0]
  for (const leg of legs) {
    const samples = resample(leg)
    if (!src.length) src.push(samples[0])
    src.push(...samples.slice(1))
    pins.push(src.length - 1)
  }
  if (closed) src.pop()
  const n = src.length
  if (n < 3) return
  const idx = (i: number) => (closed ? wrap(i, n) : Math.max(0, Math.min(n - 1, i)))
  const kernel = (at: number, sigma: number, apply: (i: number, w: number) => void) => {
    const k = Math.min(Math.ceil(sigma * 3.5), Math.floor((n - 1) / 2))
    for (let j = -k; j <= k; j++) {
      if (!closed && (at + j < 0 || at + j >= n)) continue
      apply(idx(at + j), Math.exp(-0.5 * (j / sigma) ** 2))
    }
  }
  const path = src.map((_, i) => {
    let x = 0,
      y = 0,
      sum = 0
    kernel(i, width / STEP, (j, w) => {
      x += src[j].x * w
      y += src[j].y * w
      sum += w
    })
    return { x: x / sum, y: y / sum }
  })
  const anchors = closed ? pins.slice(0, -1) : pins
  const fixed = new Set(anchors)
  // Shift entire neighborhoods instead of creating a kink at a mandatory waypoint.
  const pull = (i: number, q: XY, sigma: number) => {
    const dx = q.x - path[i].x,
      dy = q.y - path[i].y
    kernel(i, sigma, (j, w) => {
      path[j].x += w * dx
      path[j].y += w * dy
    })
  }
  for (let pass = 0; pass < 6; pass++)
    for (const i of anchors) pull(i, src[i], Math.min(16, width / STEP))
  for (const i of anchors) path[i] = { ...src[i] }

  // Project the band back into each bottleneck. Work from broad to local corrections.
  for (let pass = 0; pass < 16; pass++) {
    let count = 0
    const target = margin + Math.max(0.002, 0.1 - pass * 0.014)
    for (let i = 0; i < n - (closed ? 0 : 1); i++) {
      const j = idx(i + 1)
      if (clearance(p, path[i], path[j], target + 1e-5) >= target) continue
      const k = fixed.has(i) ? j : i
      if (fixed.has(k)) continue
      const q = src[k]
      const dx = q.x - path[k].x,
        dy = q.y - path[k].y
      if (Math.hypot(dx, dy) < 0.002) continue
      const sigma = Math.max(1, 12 - pass * 0.8)
      kernel(k, sigma, (v, w) => {
        if (fixed.has(v)) return
        const f = w * Math.min(1, 0.08 / Math.hypot(dx, dy))
        path[v].x += f * dx
        path[v].y += f * dy
      })
      count++
    }
    if (!count && pass >= 7) break
  }
  if (closed) path.push({ ...path[0] })
  for (let i = 1; i < path.length; i++) {
    if (clearance(p, path[i - 1], path[i], margin + 0.001) < margin) return
  }
  return legs.map((leg, i) => {
    const part = path.slice(pins[i], pins[i + 1] + 1)
    return { ...leg, path: part, length: length(part) }
  })
}

export function inspect(legs: Leg[], closed: boolean) {
  const path = legs.flatMap((l, i) => l.path.slice(i ? 1 : 0))
  if (closed) path.pop()
  const n = path.length
  let peak = 0,
    turns = 0,
    reversals = 0,
    sum = 0,
    worst = 0
  for (let i = closed ? 0 : 1; i < n - (closed ? 0 : 1); i++) {
    const a = path[wrap(i - 1, n)],
      b = path[i],
      c = path[(i + 1) % n]
    const d = Math.abs(angle(yaw(b, c) - yaw(a, b)))
    sum += d
    if (d > Math.PI / 6) turns++
    if (d > Math.PI * 0.65) reversals++
    const k = d / Math.max(1e-6, (distance(a, b) + distance(b, c)) * 0.5)
    if (k > peak) {
      peak = k
      worst = i
    }
  }
  return {
    turns,
    reversals,
    sum: (sum * 180) / Math.PI,
    peak,
    worst: path[worst],
    length: legs.reduce((s, l) => s + l.length, 0),
  }
}

export function wheelPlan(p: Prior, route: Route) {
  const raw = p.legs(route)
  const before = inspect(raw, route.closed)
  const straight = raw.map((l, i) => {
    const a = route.sites[i],
      b = route.sites[l.to]
    const len = distance(a, b),
      steps = Math.ceil(len / STEP)
    const path = Array.from({ length: steps + 1 }, (_, k) => mix(a, b, k / (steps || 1)))
    return { ...l, length: len, path }
  })
  let legs = raw,
    quality = before
  if (raw.length && raw.every((l) => !l.error && l.path.length > 1)) {
    const direct = inspect(straight, route.closed)
    if (
      direct.peak < 0.02 &&
      straight.every((l) =>
        l.path
          .slice(1)
          .every((q, i) => clearance(p, l.path[i], q, route.margin + 0.005) >= route.margin),
      )
    ) {
      return { raw, legs: straight, before, quality: direct, smoothed: true }
    }
    for (const width of [1.55, 1.1, 0.7, 0.4, 0.22]) {
      const trial = smooth(p, raw, route, width)
      if (!trial) continue
      const q = inspect(trial, route.closed)
      if (q.peak < quality.peak || (q.peak <= 1.2 && q.sum < quality.sum)) {
        legs = trial
        quality = q
      }
      if (q.peak < 0.95) break
    }
  }
  return { raw, legs, before, quality, smoothed: legs !== raw }
}

// One Dijkstra search per site. A closed loop includes the last-to-first cost.
// Open missions retain the specified finish, and all missions retain the start.
export function optimizeOrder(p: Prior, route: Route) {
  const { sites, closed, margin } = route
  const n = sites.length
  if (n < 4 || sites.some((q) => p.issue(q, margin))) return route
  const costs = sites.map(() => new Float64Array(n))
  for (let i = 0; i < n - 1; i++) {
    const targets = new Map(sites.slice(i + 1).map((s) => [p.cell(s), Infinity]))
    p.plan(sites[i], sites[i], margin, targets)
    for (let j = i + 1; j < n; j++) {
      const cost = targets.get(p.cell(sites[j]))!
      if (!Number.isFinite(cost)) return route
      costs[i][j] = costs[j][i] = cost
    }
  }
  const order = sites.map((_, i) => i)
  for (let pass = 0; pass < n * n; pass++) {
    let best = 0.05,
      a = -1,
      b = -1
    for (let i = 1; i < n - 1; i++)
      for (let j = i + 1; j < n - (closed ? 0 : 1); j++) {
        const u = order[i - 1],
          v = order[i],
          x = order[j],
          y = order[(j + 1) % n]
        const saving = costs[u][v] + costs[x][y] - costs[u][x] - costs[v][y]
        if (saving > best) {
          best = saving
          a = i
          b = j
        }
      }
    if (a < 0) break
    order.splice(a, b - a + 1, ...order.slice(a, b + 1).reverse())
  }
  if (order.every((v, i) => v === i)) return route
  const candidate = { ...route, sites: order.map((i) => sites[i]) }
  const next = wheelPlan(p, candidate),
    prev = wheelPlan(p, route)
  if (
    next.legs.some((l) => l.error) ||
    next.quality.reversals > prev.quality.reversals ||
    next.quality.length + 0.05 >= prev.quality.length ||
    next.quality.sum > prev.quality.sum + 5
  )
    return route
  return candidate
}

export type Reference = {
  p: XY
  at: number
  to: number
  heading: number
  speed: number
  time: number
  warning: boolean
  clear: number
}
export function reference(legs: Leg[], route: Route, checkPrior?: Prior) {
  const pts: Reference[] = []
  const checker = checkPrior ?? getPrior(true)
  let at = 0
  for (const l of legs) {
    for (let j = pts.length ? 1 : 0; j < l.path.length; j++) {
      const p = l.path[j],
        a = j ? l.path[j - 1] : p
      at += distance(p, a)
      const clear = clearance(checker, a, p, Math.max(0.55, route.margin + 0.005))
      pts.push({ p, at, to: l.to, heading: 0, speed: 0, time: 0, warning: clear < route.margin, clear })
    }
  }
  // Tangent headings for rolling inspection. Stored site yaw is a separate observation heading.
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[i - 1] ?? (route.closed ? pts.at(-2) : undefined)
    const next = pts[i + 1] ?? (route.closed ? pts[1] : undefined)
    const q = pts[i]
    q.heading = yaw(prev?.p ?? q.p, next?.p ?? q.p)
    if (!prev || !next) continue
    const d = Math.abs(angle(yaw(q.p, next.p) - yaw(prev.p, q.p)))
    const k = (2 * d) / Math.max(0.0001, distance(prev.p, q.p) + distance(q.p, next.p))
    const baseCap = k > 1.25 ? 0.1 : q.clear < 0.45 ? 0.12 : 0.2
    q.speed = Math.min(
      baseCap,
      0.2 / (1 + 0.55 * k),
      0.2 / (k || 1e-9),
      Math.sqrt(0.06 / (k || 1e-9)),
    )
  }
  // Limit tangential acceleration in both directions, and stop at the route endpoints.
  if (pts.length) {
    pts[0].speed = pts[pts.length - 1].speed = 0
    const cap = (a: Reference, b: Reference) =>
      Math.sqrt(a.speed ** 2 + 2 * 0.12 * Math.abs(b.at - a.at))
    for (let i = 1; i < pts.length; i++) pts[i].speed = Math.min(pts[i].speed, cap(pts[i - 1], pts[i]))
    for (let i = pts.length - 2; i >= 0; i--)
      pts[i].speed = Math.min(pts[i].speed, cap(pts[i + 1], pts[i]))
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1],
        b = pts[i]
      b.time = a.time + (2 * (b.at - a.at)) / Math.max(0.01, a.speed + b.speed)
    }
  }
  return pts
}
export function referenceCsv(ref: Reference[]) {
  return [
    's_m,x_m,y_m,tangent_yaw_deg,preview_speed_mps,time_s,to_index',
    ...ref.map(
      (q) =>
        [q.at, q.p.x, q.p.y, (q.heading * 180) / Math.PI, q.speed, q.time]
          .map((t) => t.toFixed(5))
          .join(',') +
        ',' +
        q.to,
    ),
  ].join('\n')
}

export const bend: Route = {
  ...corridor,
  sites: [...corridor.sites.slice(0, 4), { x: -19.225, y: 6.075, yaw: -17, name: '北廊终点' }],
}

export function routeReview(route: Route, prior?: Prior, checkPrior?: Prior) {
  const active = prior ?? getPrior(route.projected)
  const checker = checkPrior ?? (prior ? prior : getPrior(true))
  const plan = wheelPlan(active, route)
  const ref = reference(plan.legs, route, checker)
  const interrupted = plan.legs.find((l) => l.error)
  const conflict = ref.find((q) => q.warning)
  const sharp = plan.quality.peak > 1.25
  const tightTurn = sharp && plan.quality.peak <= 3.8
  const tooSharp = plan.quality.peak > 3.8
  const execReason = interrupted
    ? '路线未连通'
    : !ref.length
      ? '请设置点位'
      : active.hasProjection && route.projected && conflict
        ? '三维投影净空不足'
        : !route.projected && ref.some((q) => clearance(active, q.p, q.p, route.margin + 0.005) < route.margin)
          ? '二维净空不足'
          : plan.quality.reversals
            ? '存在折返'
            : tooSharp
              ? '转弯过急'
              : ''
  const canExecute = !execReason
  const reason = interrupted
    ? '路线未连通'
    : !ref.length
      ? '请设置点位'
      : conflict
        ? active.hasProjection
          ? '三维投影净空不足'
          : '净空不足'
        : plan.quality.reversals
          ? '存在折返'
          : sharp
            ? '转弯过急'
            : !plan.smoothed
              ? '存在重复点或未通过平滑检查'
              : active.hasProjection && !route.projected
                ? '仅二维对照'
                : ''
  return { ...plan, ref, interrupted, conflict, reason, tightTurn, canExecute, execReason }
}

// Constant segment acceleration, shortest-angle interpolation across +/- pi.
export function atTime(ref: Reference[], t: number): Reference | undefined {
  if (!ref.length || t <= 0) return ref[0]
  if (t >= ref[ref.length - 1].time) return ref[ref.length - 1]
  let lo = 0,
    hi = ref.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (ref[mid].time < t) lo = mid
    else hi = mid
  }
  const a = ref[lo],
    b = ref[hi],
    frac = (t - a.time) / (b.time - a.time)
  const speed = a.speed + (b.speed - a.speed) * frac
  const k = a.speed + b.speed > 0 ? (frac * (a.speed + speed)) / (a.speed + b.speed) : frac
  return {
    ...b,
    time: t,
    at: a.at + (b.at - a.at) * k,
    speed,
    p: mix(a.p, b.p, k),
    heading: a.heading + angle(b.heading - a.heading) * k,
  }
}
