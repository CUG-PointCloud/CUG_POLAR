import { unzlibSync } from 'fflate'
import { raster, columns } from './r2Data'

export const W = 1407,
  H = 1542,
  S = 0.05,
  OX = -48.3,
  OY = -64.45
export const MAP_ID = 'Go2W-r2-20261229-9ba2297893e9'

export type XY = { x: number; y: number }
export type Pose = XY & { yaw: number }
export type Site = Pose & { name: string }
export type Route = { sites: Site[]; closed: boolean; margin: number; projected?: boolean }

export type GridSpec = {
  id: string
  name: string
  width: number
  height: number
  resolution: number
  ox: number
  oy: number
  yaw?: number
  grid: Uint8Array
  heightMap?: Uint8Array
  hasProjection?: boolean
  priorPoints?: Float32Array
}

export type MapBounds = {
  minX: number
  maxX: number
  minY: number
  maxY: number
  cx: number
  cy: number
  spanX: number
  spanY: number
}

const N = W * H
const inflate = (s: string) => unzlibSync(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)))

export function cell({ x, y }: XY) {
  const a = Math.floor((x - OX) / S),
    b = H - 1 - Math.floor((y - OY) / S)
  return a >= 0 && b >= 0 && a < W && b < H ? b * W + a : -1
}

export function world(i: number): XY {
  return {
    x: +(OX + ((i % W) + 0.5) * S).toFixed(3),
    y: +(OY + (H - 0.5 - Math.floor(i / W)) * S).toFixed(3),
  }
}

export const distance = (a: XY, b: XY) => Math.hypot(a.x - b.x, a.y - b.y)

// 精确平方欧氏距离变换，按行和列各扫描一次
export function transform(values: Float32Array, w: number, h: number, s: number) {
  const len = Math.max(w, h),
    v = new Int32Array(len),
    z = new Float64Array(len + 1),
    f = new Float32Array(len)
  function pass(start: number, step: number, n: number) {
    for (let i = 0; i < n; i++) f[i] = values[start + i * step]
    let k = 0
    v[0] = 0
    z[0] = -Infinity
    z[1] = Infinity
    for (let i = 1; i < n; i++) {
      let a = v[k],
        sep = (f[i] - f[a] + i * i - a * a) / (2 * (i - a))
      while (sep <= z[k]) {
        a = v[--k]
        sep = (f[i] - f[a] + i * i - a * a) / (2 * (i - a))
      }
      v[++k] = i
      z[k] = sep
      z[k + 1] = Infinity
    }
    k = 0
    for (let i = 0; i < n; i++) {
      while (z[k + 1] < i) k++
      values[start + step * i] = (i - v[k]) ** 2 + f[v[k]]
    }
  }
  for (let j = 0; j < h; j++) pass(j * w, 1, w)
  for (let j = 0; j < w; j++) pass(j, w, h)
  const total = w * h
  for (let j = 0; j < total; j++) values[j] = Math.sqrt(values[j]) * s
  return values
}

export class Prior {
  readonly id: string
  readonly name: string
  readonly width: number
  readonly height: number
  readonly resolution: number
  readonly ox: number
  readonly oy: number
  readonly yaw: number
  readonly cs: number
  readonly sn: number
  readonly hasProjection: boolean
  readonly projected: boolean
  readonly priorPoints?: Float32Array
  readonly size: number
  readonly grid: Uint8Array
  readonly heightMap: Uint8Array
  readonly clearance: Float32Array
  readonly walls: Float32Array
  private cost: Float32Array
  private prev: Int32Array
  private visited: Uint8Array

  constructor(projectedOrSpec: boolean | GridSpec = false) {
    if (typeof projectedOrSpec === 'boolean') {
      this.id = MAP_ID
      this.name = 'R2 地图'
      this.width = W
      this.height = H
      this.resolution = S
      this.ox = OX
      this.oy = OY
      this.yaw = 0
      this.cs = 1
      this.sn = 0
      this.hasProjection = true
      this.projected = projectedOrSpec
      this.size = N
      this.grid = inflate(raster)
      this.heightMap = inflate(columns)
      if (this.grid.length !== N || this.heightMap.length !== N) throw Error('地图尺寸异常')
    } else {
      const spec = projectedOrSpec
      this.id = spec.id
      this.name = spec.name
      this.width = spec.width
      this.height = spec.height
      this.resolution = spec.resolution
      this.ox = spec.ox
      this.oy = spec.oy
      this.yaw = spec.yaw ?? 0
      this.cs = Math.cos(this.yaw)
      this.sn = Math.sin(this.yaw)
      this.size = this.width * this.height
      if (spec.grid.length !== this.size) throw Error('地图尺寸异常')
      this.grid = spec.grid.slice()
      if (spec.heightMap) {
        if (spec.heightMap.length !== this.size) throw Error('三维投影图层尺寸异常')
        this.heightMap = spec.heightMap.slice()
        this.hasProjection = Boolean(spec.hasProjection)
      } else {
        this.heightMap = new Uint8Array(this.size)
        this.hasProjection = false
      }
      this.priorPoints = spec.priorPoints
      this.projected = false
    }

    this.walls = transform(
      Float32Array.from(this.grid, (c) => (c === 0 ? 0 : 1e8)),
      this.width,
      this.height,
      this.resolution,
    )

    if (this.projected && this.hasProjection) {
      for (let i = 0; i < this.size; i++) {
        if (this.heightMap[i] && this.grid[i] === 254) this.grid[i] = 0
      }
    }

    this.clearance = transform(
      Float32Array.from(this.grid, (c) => (c === 254 ? 1e8 : 0)),
      this.width,
      this.height,
      this.resolution,
    )

    // 对靠近地图四条边界的自由栅格限制边界净空，避免路径贴出自定义地图外
    const w = this.width,
      h = this.height,
      s = this.resolution
    for (let v = 0; v < h; v++) {
      const dy = Math.min(v + 0.5, h - v - 0.5) * s
      const row = v * w
      for (let u = 0; u < w; u++) {
        const dx = Math.min(u + 0.5, w - u - 0.5) * s
        const edge = Math.min(dx, dy)
        const idx = row + u
        if (edge < this.clearance[idx]) this.clearance[idx] = edge
      }
    }

    this.cost = new Float32Array(this.size)
    this.prev = new Int32Array(this.size)
    this.visited = new Uint8Array(this.size)
  }

  toLocal({ x, y }: XY): XY {
    const dx = x - this.ox,
      dy = y - this.oy
    return { x: this.cs * dx + this.sn * dy, y: -this.sn * dx + this.cs * dy }
  }

  toWorld({ x, y }: XY): XY {
    return { x: this.ox + this.cs * x - this.sn * y, y: this.oy + this.sn * x + this.cs * y }
  }

  cell(p: XY): number {
    const l = this.toLocal(p)
    const a = Math.floor(l.x / this.resolution),
      b = this.height - 1 - Math.floor(l.y / this.resolution)
    return a >= 0 && b >= 0 && a < this.width && b < this.height ? b * this.width + a : -1
  }

  world(i: number): XY {
    const lx = ((i % this.width) + 0.5) * this.resolution
    const ly = (this.height - 0.5 - Math.floor(i / this.width)) * this.resolution
    const p = this.toWorld({ x: lx, y: ly })
    return { x: +p.x.toFixed(3), y: +p.y.toFixed(3) }
  }

  bounds(): MapBounds {
    const wM = this.width * this.resolution,
      hM = this.height * this.resolution
    const corners = [
      this.toWorld({ x: 0, y: 0 }),
      this.toWorld({ x: wM, y: 0 }),
      this.toWorld({ x: 0, y: hM }),
      this.toWorld({ x: wM, y: hM }),
    ]
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity
    for (const c of corners) {
      minX = Math.min(minX, c.x)
      maxX = Math.max(maxX, c.x)
      minY = Math.min(minY, c.y)
      maxY = Math.max(maxY, c.y)
    }
    return {
      minX,
      maxX,
      minY,
      maxY,
      cx: (minX + maxX) / 2,
      cy: (minY + maxY) / 2,
      spanX: maxX - minX,
      spanY: maxY - minY,
    }
  }

  can(i: number, margin: number) {
    return (
      i >= 0 &&
      i < this.size &&
      this.grid[i] === 254 &&
      this.clearance[i] >= margin + this.resolution * Math.SQRT1_2
    )
  }

  issue(p: XY, margin: number) {
    const i = this.cell(p)
    if (i < 0) return '超出地图范围'
    if (this.grid[i] !== 254) return this.grid[i] === 0 ? '位于障碍物内' : '位于未知区域'
    if (!this.can(i, margin)) return '离障碍或未知区域太近'
    return ''
  }

  // A* 禁止斜角切角并偏好远离墙体和未知区的中心线
  plan(a: XY, b: XY, margin: number, targets?: Map<number, number>) {
    const start = this.cell(a),
      end = this.cell(b)
    if (!this.can(start, margin) || !this.can(end, margin)) return []
    const w = this.width,
      s = this.resolution,
      size = this.size
    const { cost, prev, visited } = this
    cost.fill(Infinity)
    visited.fill(0)
    type Item = { i: number; f: number }
    const heap: Item[] = []
    const endX = end % w,
      endY = Math.floor(end / w)
    const push = (i: number, g: number, parent: number) => {
      const dx = Math.abs((i % w) - endX),
        dy = Math.abs(Math.floor(i / w) - endY)
      const f = targets ? g : g + Math.max(dx, dy) + 0.41421356 * Math.min(dx, dy)
      cost[i] = g
      prev[i] = parent
      let j = heap.length
      while (j > 0) {
        const p = (j - 1) >> 1
        if (heap[p].f <= f) break
        heap[j] = heap[p]
        j = p
      }
      heap[j] = { i, f }
    }
    push(start, 0, -1)
    while (heap.length) {
      const i = heap[0].i,
        last = heap.pop()!
      if (heap.length) {
        let k = 0
        while (k * 2 + 1 < heap.length) {
          let c = k * 2 + 1
          if (c + 1 < heap.length && heap[c + 1].f < heap[c].f) c++
          if (last.f <= heap[c].f) break
          heap[k] = heap[c]
          k = c
        }
        heap[k] = last
      }
      if (visited[i]) continue
      visited[i] = 1
      if (targets) {
        if (targets.has(i)) {
          targets.set(i, cost[i] * s)
          if ([...targets.values()].every(Number.isFinite)) return []
        }
      } else if (i === end) {
        const result: XY[] = []
        for (let n = end; n !== -1; n = prev[n]) result.push(this.world(n))
        return result.reverse()
      }
      const ix = i % w
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++) {
          if (!dx && !dy) continue
          const j = i + dx + dy * w
          if (j < 0 || j >= size || visited[j] || !this.can(j, margin) || Math.abs((j % w) - ix) > 1)
            continue
          if (dx && dy && (!this.can(i + dx, margin) || !this.can(i + dy * w, margin))) continue
          const g =
            cost[i] +
            (dx && dy ? Math.SQRT2 : 1) * (1 + Math.max(0, margin + 0.45 - this.clearance[j]) * 2.5)
          if (g < cost[j]) push(j, g, i)
        }
    }
    return []
  }

  legs(route: Route) {
    const result: { path: XY[]; length: number; to: number; error: string }[] = []
    const { sites, margin, closed } = route
    for (let i = 1; i < sites.length + (closed && sites.length > 1 ? 1 : 0); i++) {
      const to = i % sites.length,
        a = sites[i - 1],
        b = sites[to]
      const path = this.plan(a, b, margin)
      const error =
        this.issue(a, margin) || this.issue(b, margin) || (!path.length ? '没有满足净空的连通路径' : '')
      const length = path.slice(1).reduce((d, p, j) => d + distance(p, path[j]), 0)
      result.push({ path, length, to, error })
      if (error) break
    }
    return result
  }

  // 有界局部扫描匹配：仅用于真实 XT-16 观测或显式标注的离线自检
  match(seed: Pose, scan: XY[]) {
    const points = scan.filter(
      (p) => Number.isFinite(p.x + p.y) && Math.hypot(p.x, p.y) < 12 && Math.hypot(p.x, p.y) > 0.65,
    )
    if (points.length < 35) return
    const reduced = points.filter((_, i) => i % Math.ceil(points.length / 240) === 0)
    let best = seed,
      score = -1
    for (const [step, angle] of [
      [0.15, 3],
      [0.05, 1],
    ]) {
      const center = best
      for (let t = -4; t <= 4; t++) {
        const yaw = center.yaw + t * angle,
          rad = (yaw * Math.PI) / 180,
          c = Math.cos(rad),
          s = Math.sin(rad)
        const rot = reduced.map((p) => ({ x: p.x * c - p.y * s, y: p.y * c + p.x * s }))
        for (let u = -4; u <= 4; u++)
          for (let v = -4; v <= 4; v++) {
            const p = { x: center.x + step * u, y: center.y + step * v, yaw }
            const ci = this.cell(p)
            if (ci < 0 || this.grid[ci] !== 254) continue
            let sum = 0
            for (const q of rot) {
              const qi = this.cell({ x: p.x + q.x, y: p.y + q.y })
              if (qi < 0) continue
              const d = this.walls[qi]
              if (d < 0.3) sum += Math.exp((-d * d) / 0.0225)
            }
            const value = sum / reduced.length
            if (value > score) {
              score = value
              best = p
            }
          }
      }
    }
    const bi = this.cell(best)
    if (bi < 0) return
    return { pose: { ...this.world(bi), yaw: ((best.yaw + 540) % 360) - 180 }, score }
  }

  simulateScan(p: Pose) {
    const result: XY[] = []
    for (let k = 0; k < 360; k++) {
      const theta = ((p.yaw + k) * Math.PI) / 180
      for (let d = 0.35; d < 12; d += 0.025) {
        const ci = this.cell({ x: p.x + d * Math.cos(theta), y: p.y + d * Math.sin(theta) })
        if (ci < 0) break
        const val = this.grid[ci]
        if (val === 254) continue
        if (val === 0)
          result.push({ x: d * Math.cos((k * Math.PI) / 180), y: d * Math.sin((k * Math.PI) / 180) })
        break
      }
    }
    return result
  }
}

let prior: Prior | undefined, combined: Prior | undefined
export function getPrior(projected = false) {
  return projected ? (combined ??= new Prior(true)) : (prior ??= new Prior())
}

export function parseRoute(data: any, map?: Prior): Route {
  const target = map ?? getPrior()
  if (
    data?.map !== target.id ||
    !Array.isArray(data.sites) ||
    data.sites.length > 32 ||
    typeof data.closed !== 'boolean' ||
    !Number.isFinite(data.margin) ||
    data.margin < 0.18 ||
    data.margin > 0.8
  )
    throw Error('地图版本或路线参数不匹配')
  const sites = data.sites.map((p: Site) => {
    if (
      !p ||
      ![p.x, p.y, p.yaw].every(Number.isFinite) ||
      Math.abs(p.yaw) > 180 ||
      target.cell(p) < 0 ||
      typeof p.name !== 'string' ||
      p.name.length > 32
    )
      throw Error('巡检点格式或范围错误')
    return { ...target.world(target.cell(p)), name: p.name, yaw: p.yaw }
  })
  if (data.projected !== undefined && typeof data.projected !== 'boolean')
    throw Error('地图图层参数无效')
  return { sites, closed: data.closed, margin: data.margin, projected: data.projected ?? false }
}
