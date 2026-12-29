import { footprints, halfX, halfY, type XY } from './office'

const resolution = 0.1,
  width = Math.round((2 * halfX) / resolution),
  height = Math.round((2 * halfY) / resolution)
const cells = width * height
const clearance = new Float32Array(cells).fill(Infinity)
export function cellCentre(i: number): XY {
  return {
    x: ((i % width) + 0.5) * resolution - halfX,
    y: halfY - (Math.floor(i / width) + 0.5) * resolution,
  }
}
function cell({ x, y }: XY) {
  const u = Math.floor((x + halfX) / resolution),
    v = Math.floor((halfY - y) / resolution)
  return u >= 0 && v >= 0 && u < width && v < height ? u + v * width : -1
}
const pixels = new Uint8Array(cells).fill(254)
export const costMap = new Uint8Array(cells)
for (const box of footprints) {
  const x0 = Math.max(0, Math.floor((box.x - box.w / 2 + halfX - 0.8) / resolution))
  const x1 = Math.min(width, Math.ceil((box.x + box.w / 2 + halfX + 0.8) / resolution))
  const y0 = Math.max(0, Math.floor((halfY - box.y - box.d / 2 - 0.8) / resolution))
  const y1 = Math.min(height, Math.ceil((halfY - box.y + box.d / 2 + 0.8) / resolution))
  for (let v = y0; v < y1; v++)
    for (let u = x0; u < x1; u++) {
      const i = u + v * width,
        { x, y } = cellCentre(i)
      const dx = Math.max(0, Math.abs(x - box.x) - box.w / 2)
      const dy = Math.max(0, Math.abs(y - box.y) - box.d / 2)
      const d = Math.hypot(dx, dy)
      if (d >= clearance[i]) continue
      clearance[i] = d
      if (d < 0.071) pixels[i] = 0
      // Approximate circular footprint plus half the cell diagonal.
      costMap[i] = d < 0.39 ? 255 : Math.round(Math.max(0, 0.75 - d) * 340)
    }
}
export function grid() {
  return { width, height, resolution, pixels: pixels.slice() }
}
export function frontier(): XY {
  return { x: 9.8, y: -0.2 }
}
export function free(xy: XY) {
  return costMap[cell(xy)] < 255
}

class MinQueue {
  list: { i: number; key: number }[] = []
  add(i: number, key: number) {
    const node = { i, key }
    let j = this.list.length
    while (j > 0) {
      const parent = (j - 1) >> 1
      if (this.list[parent].key <= key) break
      this.list[j] = this.list[parent]
      j = parent
    }
    this.list[j] = node
  }
  pop() {
    const first = this.list[0]
    const last = this.list.pop()!
    if (!this.list.length) return first.i
    let pos = 0
    while (pos * 2 + 1 < this.list.length) {
      let next = pos * 2 + 1
      if (next + 1 < this.list.length && this.list[next + 1].key < this.list[next].key) next++
      if (this.list[next].key >= last.key) break
      this.list[pos] = this.list[next]
      pos = next
    }
    this.list[pos] = last
    return first.i
  }
}

/** Read-only preview on the synthetic grid. No middleware, controller or command channel. */
export function plan(start: XY, end: XY, method: 'astar' | 'dijkstra' = 'astar'): XY[] {
  return search({ width, height, costMap, cell, cellCentre }, start, end, method)
}
export function search(
  g: {
    width: number
    height: number
    costMap: Uint8Array
    cell: (v: XY) => number
    cellCentre: (i: number) => XY
  },
  start: XY,
  end: XY,
  method: 'astar' | 'dijkstra',
): XY[] {
  const { width, height, costMap, cell, cellCentre } = g,
    cells = width * height
  const from = cell(start),
    goal = cell(end),
    open = new MinQueue()
  if (!(costMap[from] < 255 && costMap[goal] < 255)) return []
  const costs = new Float64Array(cells).fill(Infinity)
  const parent = new Int32Array(cells).fill(-1)
  const seen = new Uint8Array(cells)
  costs[from] = 0
  open.add(from, 0)
  while (open.list.length) {
    const i = open.pop()
    if (seen[i]) continue
    if (i === goal) {
      const result: XY[] = [end]
      for (let n = parent[i]; n !== from && n !== -1; n = parent[n]) result.push(cellCentre(n))
      result.push(start)
      return result.reverse()
    }
    seen[i] = 1
    const x = i % width,
      y = Math.floor(i / width)
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++) {
        const nx = x + dx,
          ny = y + dy,
          n = nx + ny * width
        if (nx < 0 || ny < 0 || nx >= width || ny >= height || seen[n] || costMap[n] === 255) continue
        if (dx && dy && (costMap[i + dx] === 255 || costMap[i + dy * width] === 255)) continue
        const cost = costs[i] + (dx && dy ? Math.SQRT2 : 1) * (1 + costMap[n] / 130)
        if (cost >= costs[n]) continue
        costs[n] = cost
        parent[n] = i
        const h = method === 'astar' ? Math.hypot(nx - (goal % width), ny - Math.floor(goal / width)) : 0
        open.add(n, cost + h)
      }
  }
  return []
}
