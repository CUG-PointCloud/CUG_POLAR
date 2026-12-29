import { load, JSON_SCHEMA } from 'js-yaml'
import { search } from './planner'
import type { XY } from './office'

type Grid = {
  width: number
  height: number
  resolution: number
  pixels: Uint8Array
  origin: [number, number, number]
}
export type Prior = {
  name: string
  grid: Grid
  cloud: Float32Array
  center: XY
  free: (p: XY) => boolean
  plan: (a: XY, b: XY, method: 'astar' | 'dijkstra') => XY[]
}
function check(condition: unknown, msg: string): asserts condition {
  if (!condition) throw Error(msg)
}
function dimensions(width: number, height: number, resolution: number) {
  check(
    [width, height].every((n) => Number.isInteger(n) && n > 0) && width * height <= 2000000,
    '地图过大或尺寸无效，最多 200 万格',
  )
  check(
    Number.isFinite(resolution) && resolution >= 0.01 && resolution <= 1,
    '地图分辨率应在 0.01–1 米/格',
  )
}
// Eight-neighbour distance transform. All unknown cells and boundaries block planning.
function distances(pixels: Uint8Array, w: number, test: (n: number) => boolean) {
  const n = pixels.length,
    d = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const left = i % w > 0,
      right = i % w !== w - 1
    d[i] = test(pixels[i])
      ? 0
      : Math.min(
          left ? d[i - 1] + 1 : Infinity,
          i >= w ? d[i - w] + 1 : Infinity,
          i >= w && left ? d[i - w - 1] + Math.SQRT2 : Infinity,
          i >= w && right ? d[i - w + 1] + Math.SQRT2 : Infinity,
        )
  }
  for (let i = n - 1; i >= 0; i--) {
    const left = i % w > 0,
      right = i % w !== w - 1
    d[i] = Math.min(
      d[i],
      right ? d[i + 1] + 1 : Infinity,
      i + w < n ? d[i + w] + 1 : Infinity,
      i + w < n && left ? d[i + w - 1] + Math.SQRT2 : Infinity,
      i + w < n && right ? d[i + w + 1] + Math.SQRT2 : Infinity,
    )
  }
  return d
}
function compile(name: string, grid: Grid, cloud?: Float32Array): Prior {
  const {
    width,
    height,
    pixels,
    resolution,
    origin: [ox, oy, yaw],
  } = grid
  const cs = Math.cos(yaw),
    sn = Math.sin(yaw)
  function world(x: number, y: number) {
    return { x: ox + cs * x - sn * y, y: oy + sn * x + cs * y }
  }
  function cellCentre(i: number) {
    return world(((i % width) + 0.5) * resolution, (height - 0.5 - Math.floor(i / width)) * resolution)
  }
  function cell(p: XY) {
    const x = p.x - ox,
      y = p.y - oy
    const u = Math.floor((cs * x + sn * y) / resolution),
      v = height - 1 - Math.floor((-sn * x + cs * y) / resolution)
    return u >= 0 && v >= 0 && u < width && v < height ? u + v * width : -1
  }
  const d = distances(pixels, width, (n) => n !== 254)
  const costMap = new Uint8Array(pixels.length),
    xyz: number[] = []
  const stride = Math.max(1, Math.ceil(pixels.length / 220000))
  for (let i = 0; i < pixels.length; i++) {
    const u = i % width,
      v = Math.floor(i / width)
    const m = Math.min(d[i], u + 1, width - u, v + 1, height - v) * resolution
    costMap[i] = m <= 0.32 + resolution * 0.71 ? 255 : Math.round(Math.max(0, 0.75 - m) * 340)
    if (!cloud && pixels[i] !== 205 && i % stride === 0) {
      const { x, y } = cellCentre(i)
      xyz.push(x, y, pixels[i] === 0 ? 1.5 : 0)
      if (!pixels[i]) xyz.push(x, y, 0.9, x, y, 0.4)
    }
  }
  const g = { width, height, cell, cellCentre, costMap }
  const center = world((width * resolution) / 2, (height * resolution) / 2)
  return {
    name,
    grid,
    center,
    cloud: cloud ?? new Float32Array(xyz),
    free: (p) => costMap[cell(p)] < 255,
    plan: (a, b, method) => search(g, a, b, method),
  }
}
async function pgm(file: File, meta?: File) {
  const data = new Uint8Array(await file.arrayBuffer())
  let i = 0,
    scale = 0.05
  const dec = new TextDecoder()
  function word() {
    while (i < data.length) {
      if (data[i] === 35) {
        const end = data.indexOf(10, i)
        check(end >= 0, 'PGM 注释行不完整')
        const header = dec.decode(data.subarray(i, end))
        const matched = header.match(/resolution\s+([\d.]+)/i)
        if (matched) scale = Number(matched[1])
        i = end + 1
      } else if (data[i] <= 32) i++
      else break
    }
    const begin = i
    while (i < data.length && data[i] > 32 && data[i] !== 35) i++
    check(i > begin, 'PGM 文件截断')
    return dec.decode(data.subarray(begin, i))
  }
  const type = word(),
    width = Number(word()),
    height = Number(word()),
    max = Number(word())
  check((type === 'P5' || type === 'P2') && max === 255, '仅支持 8 位 P5/P2 PGM')
  if (meta) check(meta.size <= 65536, '地图 YAML 过大')
  const cfg = meta ? (load(await meta.text(), { schema: JSON_SCHEMA }) as Record<string, unknown>) : {}
  const resolution = Number(cfg?.resolution ?? scale)
  dimensions(width, height, resolution)
  const origin = cfg?.origin ?? [(-width * resolution) / 2, (-height * resolution) / 2, 0]
  check(
    Array.isArray(origin) && origin.length === 3 && origin.every(Number.isFinite),
    'YAML origin 应包含 x、y、yaw',
  )
  const free = Number(cfg?.free_thresh ?? 0.196),
    occupied = Number(cfg?.occupied_thresh ?? 0.65)
  check(free >= 0 && occupied <= 1 && occupied > free, '地图占用阈值不正确')
  const pixels = new Uint8Array(width * height)
  if (type === 'P5') {
    check(data[i] <= 32, 'PGM 头缺少分隔符')
    i += data[i] === 13 && data[i + 1] === 10 ? 2 : 1
    check(data.length - i >= pixels.length, 'PGM 数据截断')
  }
  for (let k = 0; k < pixels.length; k++) {
    const gray = type === 'P5' ? data[i++] : Number(word())
    check(Number.isInteger(gray) && gray >= 0 && gray <= 255, 'PGM 灰度越界')
    const probability = Number(cfg?.negate) === 1 ? gray / 255 : 1 - gray / 255
    pixels[k] = probability > occupied ? 0 : probability < free ? 254 : 205
  }
  return compile(file.name, {
    width,
    height,
    resolution,
    pixels,
    origin: origin as [number, number, number],
  })
}
async function pcd(file: File) {
  const buffer = await file.arrayBuffer()
  const head = new TextDecoder('latin1').decode(buffer.slice(0, 16384))
  const data = /^DATA[ \t]+(binary|ascii)[ \t]*\r?\n/im.exec(head)
  check(data, '支持 ASCII 或未压缩 binary 的 PCD 文件')
  const offset = data.index + data[0].length
  const header = Object.fromEntries(
    head
      .slice(0, data.index)
      .split(/\r?\n/)
      .map((line) => {
        const [key, ...values] = line.trim().split(/\s+/)
        return [key.toUpperCase(), values]
      }),
  )
  const fields: string[] = header.FIELDS ?? [],
    sizes = header.SIZE?.map(Number),
    counts = header.COUNT?.map(Number) ?? fields.map(() => 1)
  const axes = ['x', 'y', 'z'].map((k) => fields.indexOf(k))
  const count = Number(header.POINTS?.[0] ?? Number(header.WIDTH?.[0]) * Number(header.HEIGHT?.[0]))
  check(count >= 1 && count <= 8e6 && Number.isInteger(count), 'PCD 点数无效或超过 800 万')
  check(
    fields.length &&
      fields.length === sizes?.length &&
      counts.length === fields.length &&
      counts.every((n: number) => Number.isInteger(n) && n >= 1 && n < 1024) &&
      sizes.every((n: number) => [1, 2, 4, 8].includes(n)),
    'PCD 字段布局无效',
  )
  check(
    axes.every(
      (i) => i >= 0 && header.TYPE?.[i] === 'F' && [4, 8].includes(sizes[i]) && counts[i] === 1,
    ),
    '需要浮点型 x、y、z 字段',
  )
  const pts = new Float32Array(count * 3)
  const view = new DataView(buffer, offset)
  let j = 0,
    l = Infinity,
    r = -Infinity,
    b = Infinity,
    t = -Infinity
  function add(x: number, y: number, z: number) {
    if (![x, y, z].every(Number.isFinite)) return
    check(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) < 1e5, '请将地图转换到局部米制坐标系')
    l = Math.min(l, x)
    r = Math.max(r, x)
    b = Math.min(b, y)
    t = Math.max(t, y)
    pts[j++] = x
    pts[j++] = y
    pts[j++] = z
  }
  if (data[1].toLowerCase() === 'binary') {
    let stride = 0
    const bytes = fields.map((_, idx) => {
      const p = stride
      stride += sizes[idx] * counts[idx]
      return p
    })
    check(count * stride <= view.byteLength, 'PCD 数据长度不足')
    const read = (i: number, k: number) =>
      sizes[k] === 4 ? view.getFloat32(i + bytes[k], true) : view.getFloat64(i + bytes[k], true)
    for (let i = 0; i < count * stride; i += stride)
      add(read(i, axes[0]), read(i, axes[1]), read(i, axes[2]))
  } else {
    const text = new TextDecoder().decode(new Uint8Array(buffer, offset))
    const cols = axes.map((idx) => counts.slice(0, idx).reduce((a: number, v: number) => a + v, 0))
    let n = 0
    for (const [line] of text.matchAll(/[^\r\n]+/g)) {
      if (!line.trim() || line.startsWith('#')) continue
      const values = line.trim().split(/\s+/)
      check(++n <= count && cols.every((k) => k < values.length), 'PCD 行数或列数异常')
      add(+values[cols[0]], +values[cols[1]], +values[cols[2]])
    }
    check(n === count, 'PCD 点数和头部声明不符')
  }
  check(j > 0, 'PCD 没有有效点')
  const resolution = 0.1,
    width = Math.ceil((r - l) / resolution) + 1,
    height = Math.ceil((t - b) / resolution) + 1
  dimensions(width, height, resolution)
  const pixels = new Uint8Array(width * height).fill(205)
  const sample: number[] = []
  for (let k = 2; k < j; k += 3 * Math.ceil(j / 30000)) sample.push(pts[k])
  const floor = sample.sort((a, b) => a - b)[Math.floor(sample.length * 0.02)]
  for (let k = 0; k < j; k += 3) {
    const u = Math.round((pts[k] - l) / resolution),
      v = height - 1 - Math.round((pts[k + 1] - b) / resolution)
    const index = v * width + u,
      z = pts[k + 2] - floor
    if (z > 0.14 && z < 1.4) pixels[index] = 0
    else if (Math.abs(z) <= 0.14 && pixels[index] !== 0) pixels[index] = 254
  }
  const ground = distances(pixels, width, (n) => n === 254)
  for (let i = 0; i < pixels.length; i++) if (pixels[i] === 205 && ground[i] <= 3.5) pixels[i] = 254
  return compile(
    file.name,
    { width, height, pixels, resolution, origin: [l - resolution / 2, b - resolution / 2, 0] },
    pts.slice(0, j),
  )
}
export async function loadPrior(file: File, yaml?: File): Promise<Prior> {
  check(file.size > 0 && file.size <= 128 * 1024 * 1024, '请导入 128 MiB 以内的非空地图')
  if (/\.pgm$/i.test(file.name)) return pgm(file, yaml)
  if (/\.pcd$/i.test(file.name)) return pcd(file)
  throw Error('请选择 PGM 或 PCD')
}
