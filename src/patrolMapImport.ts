import { load, JSON_SCHEMA } from 'js-yaml'
import { Prior, transform } from './patrolGrid'

const MAX_CELLS = 4_000_000
const MAX_FILE_BYTES = 128 * 1024 * 1024
const MAX_YAML_BYTES = 65536

export type MapYaml = {
  resolution: number
  origin: [number, number, number]
  negate: number
  occupiedThresh: number
  freeThresh: number
  mode: string
}

export type ImportedPatrolMap = {
  prior: Prior
  notice: string
}

function check(condition: unknown, msg: string): asserts condition {
  if (!condition) throw Error(msg)
}

function checkDimensions(width: number, height: number, resolution: number) {
  check(
    [width, height].every((n) => Number.isInteger(n) && n > 0) && width * height <= MAX_CELLS,
    '地图过大或尺寸无效，最多支持 400 万格',
  )
  check(
    Number.isFinite(resolution) && resolution >= 0.01 && resolution <= 1,
    '地图分辨率应在 0.01–1 米/格',
  )
}

// 对尺寸、坐标参数和栅格字节做双 32 位 FNV-1a 哈希，生成稳定地图 ID
function computeMapId(
  width: number,
  height: number,
  resolution: number,
  origin: [number, number, number],
  grid: Uint8Array,
): string {
  const enc = new TextEncoder()
  const meta = enc.encode(
    `${width}x${height}|${resolution.toFixed(6)}|${origin.map((n) => n.toFixed(6)).join(',')}|`,
  )
  let h1 = 0x811c9dc5 >>> 0
  let h2 = 0x9e3779b9 >>> 0
  for (let i = 0; i < meta.length; i++) {
    h1 ^= meta[i]
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= meta[i]
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  for (let i = 0; i < grid.length; i++) {
    h1 ^= grid[i]
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= grid[i] ^ (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return 'custom-' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

export function parseMapYaml(text: string): Partial<MapYaml> {
  check(text.length <= MAX_YAML_BYTES, '地图 YAML 过大')
  const raw = load(text, { schema: JSON_SCHEMA })
  if (raw == null) return {}
  check(typeof raw === 'object' && !Array.isArray(raw), 'YAML 内容应为键值对象')
  const cfg = raw as Record<string, unknown>
  const out: Partial<MapYaml> = {}

  if (cfg.resolution !== undefined) {
    const resolution = Number(cfg.resolution)
    check(
      Number.isFinite(resolution) && resolution >= 0.01 && resolution <= 1,
      'YAML resolution 应在 0.01–1 米/格',
    )
    out.resolution = resolution
  }
  if (cfg.origin !== undefined) {
    check(
      Array.isArray(cfg.origin) &&
        (cfg.origin.length === 2 || cfg.origin.length === 3) &&
        cfg.origin.every((v) => typeof v === 'number' && Number.isFinite(v)),
      'YAML origin 应为 [x, y, yaw] 或 [x, y]',
    )
    out.origin = [cfg.origin[0], cfg.origin[1], cfg.origin[2] ?? 0]
  }
  if (cfg.negate !== undefined) {
    const negate = Number(cfg.negate)
    check(negate === 0 || negate === 1, 'YAML negate 应为 0 或 1')
    out.negate = negate
  }
  if (cfg.occupied_thresh !== undefined) out.occupiedThresh = Number(cfg.occupied_thresh)
  if (cfg.free_thresh !== undefined) out.freeThresh = Number(cfg.free_thresh)
  if (cfg.mode !== undefined) out.mode = String(cfg.mode)
  return out
}

function buildFromGrayscale(
  gray: Uint8Array,
  width: number,
  height: number,
  name: string,
  yamlText?: string,
  hintResolution?: number,
): ImportedPatrolMap {
  const cfg = yamlText ? parseMapYaml(yamlText) : {}
  const resolution = cfg.resolution ?? hintResolution ?? 0.05
  checkDimensions(width, height, resolution)
  const origin: [number, number, number] = cfg.origin ?? [
    (-width * resolution) / 2,
    (-height * resolution) / 2,
    0,
  ]
  const freeThresh = cfg.freeThresh ?? 0.196
  const occupiedThresh = cfg.occupiedThresh ?? 0.65
  check(
    Number.isFinite(freeThresh) &&
      Number.isFinite(occupiedThresh) &&
      freeThresh >= 0 &&
      occupiedThresh <= 1 &&
      occupiedThresh > freeThresh,
    '地图占用阈值不正确',
  )
  const negate = cfg.negate ?? 0
  const mode = (cfg.mode ?? 'trinary').toLowerCase()
  const total = width * height
  check(gray.length === total, '图像像素数与声明尺寸不符')

  const grid = new Uint8Array(total)
  for (let i = 0; i < total; i++) {
    const g = gray[i]
    const p = negate === 1 ? g / 255 : 1 - g / 255
    if (mode === 'raw') {
      grid[i] = g === 0 ? 0 : g === 254 ? 254 : 205
    } else if (p > occupiedThresh) {
      grid[i] = 0
    } else if (p < freeThresh) {
      grid[i] = 254
    } else {
      grid[i] = 205
    }
  }

  const id = computeMapId(width, height, resolution, origin, grid)
  const prior = new Prior({
    id,
    name,
    width,
    height,
    resolution,
    ox: origin[0],
    oy: origin[1],
    yaw: origin[2],
    grid,
    hasProjection: false,
  })
  const yawNote = origin[2] ? `，航向 ${((origin[2] * 180) / Math.PI).toFixed(1)}°` : ''
  const yamlNote = yamlText
    ? `分辨率 ${resolution} m/格${yawNote}`
    : hintResolution
      ? `未附带 YAML，按注释分辨率 ${resolution} m/格居中`
      : `未附带 YAML，暂按默认 ${resolution} m/格居中`
  return {
    prior,
    notice: `已导入 ${name}（${width}×${height}，${yamlNote}）。请点击浅色空闲区设置起点。`,
  }
}

export function parseGrayscaleGrid(
  gray: Uint8Array,
  width: number,
  height: number,
  name: string,
  yamlText?: string,
): ImportedPatrolMap {
  return buildFromGrayscale(gray, width, height, name, yamlText)
}

export function parsePgmBytes(data: Uint8Array, name: string, yamlText?: string): ImportedPatrolMap {
  let i = 0
  let hintResolution: number | undefined
  const dec = new TextDecoder()

  function word() {
    while (i < data.length) {
      if (data[i] === 35) {
        const end = data.indexOf(10, i)
        check(end >= 0, 'PGM 注释行不完整')
        const header = dec.decode(data.subarray(i, end))
        const matched = header.match(/resolution\s+([\d.]+)/i)
        if (matched) {
          const val = Number(matched[1])
          if (Number.isFinite(val) && val >= 0.01 && val <= 1) hintResolution = val
        }
        i = end + 1
      } else if (data[i] <= 32) {
        i++
      } else {
        break
      }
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
  check(
    [width, height].every((n) => Number.isInteger(n) && n > 0) && width * height <= MAX_CELLS,
    '地图过大或尺寸无效，最多支持 400 万格',
  )

  const gray = new Uint8Array(width * height)
  if (type === 'P5') {
    check(i < data.length && data[i] <= 32, 'PGM 头缺少分隔符')
    i += data[i] === 13 && data[i + 1] === 10 ? 2 : 1
    check(data.length - i >= gray.length, 'PGM 数据截断')
    gray.set(data.subarray(i, i + gray.length))
  } else {
    for (let k = 0; k < gray.length; k++) {
      const value = Number(word())
      check(Number.isInteger(value) && value >= 0 && value <= 255, 'PGM 灰度越界')
      gray[k] = value
    }
  }
  return buildFromGrayscale(gray, width, height, name, yamlText, hintResolution)
}

export function decodePcd(buffer: ArrayBuffer) {
  check(buffer.byteLength <= MAX_FILE_BYTES, '文件超过 128 MB')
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
      (idx) =>
        idx >= 0 && header.TYPE?.[idx] === 'F' && [4, 8].includes(sizes[idx]) && counts[idx] === 1,
    ),
    '需要浮点型 x、y、z 字段',
  )

  const pts = new Float32Array(count * 3)
  const view = new DataView(buffer, offset)
  let j = 0,
    minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity

  function add(x: number, y: number, z: number) {
    if (![x, y, z].every(Number.isFinite)) return
    check(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) < 1e5, '请将地图转换到局部米制坐标系')
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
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
  return { pts: pts.subarray(0, j), minX, maxX, minY, maxY }
}

export function parsePcdBuffer(buffer: ArrayBuffer, name: string): ImportedPatrolMap {
  return projectCloud(decodePcd(buffer), name)
}

export function projectCloud(
  { pts, minX, maxX, minY, maxY }: ReturnType<typeof decodePcd>,
  name: string,
  floorOverride?: number,
): ImportedPatrolMap {
  const j = pts.length

  const resolution = 0.1
  const width = Math.ceil((maxX - minX) / resolution) + 1
  const height = Math.ceil((maxY - minY) / resolution) + 1
  checkDimensions(width, height, resolution)

  const grid = new Uint8Array(width * height).fill(205)
  const sample: number[] = []
  const step = Math.max(1, Math.ceil(j / 30000))
  for (let k = 2; k < j; k += 3 * step) sample.push(pts[k])
  const floor = floorOverride ?? sample.sort((a, b) => a - b)[Math.floor(sample.length * 0.02)]
  // 同步以 0.15 m 体素下采样保留 3D 点云（Z 轴相对地面归零），供机载 Open3D ICP 精配准
  const voxSize = 0.15
  const voxMap = new Map<string, [number, number, number, number]>()
  for (let k = 0; k < j; k += 3) {
    const u = Math.round((pts[k] - minX) / resolution)
    const v = height - 1 - Math.round((pts[k + 1] - minY) / resolution)
    const index = v * width + u
    const z = pts[k + 2] - floor
    if (z > 0.14 && z < 1.4) grid[index] = 0
    else if (Math.abs(z) <= 0.14 && grid[index] !== 0) grid[index] = 254
    if (z >= -0.15 && z <= 2.0 && voxMap.size < 45000) {
      const ix = Math.floor(pts[k] / voxSize)
      const iy = Math.floor(pts[k + 1] / voxSize)
      const iz = Math.floor(z / voxSize)
      const key = `${ix},${iy},${iz}`
      const acc = voxMap.get(key)
      if (!acc) voxMap.set(key, [pts[k], pts[k + 1], z, 1])
      else {
        acc[0] += pts[k]
        acc[1] += pts[k + 1]
        acc[2] += z
        acc[3] += 1
      }
    }
  }
  const pcdCount = Math.min(40000, voxMap.size)
  const priorPoints = new Float32Array(pcdCount * 3)
  let pi = 0
  for (const acc of voxMap.values()) {
    if (pi >= pcdCount * 3) break
    priorPoints[pi++] = acc[0] / acc[3]
    priorPoints[pi++] = acc[1] / acc[3]
    priorPoints[pi++] = acc[2] / acc[3]
  }

  // 对稀疏地面做 3.5 格近邻填充
  const groundDist = transform(
    Float32Array.from(grid, (c) => (c === 254 ? 0 : 1e8)),
    width,
    height,
    resolution,
  )
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === 205 && groundDist[i] <= 3.5 * resolution) grid[i] = 254
  }

  const origin: [number, number, number] = [minX - resolution / 2, minY - resolution / 2, 0]
  const id = computeMapId(width, height, resolution, origin, grid)
  const prior = new Prior({
    id,
    name,
    width,
    height,
    resolution,
    ox: origin[0],
    oy: origin[1],
    yaw: 0,
    grid,
    hasProjection: false,
    priorPoints: pcdCount >= 100 ? priorPoints : undefined,
  })
  return {
    prior,
    notice: `已由点云投影导入 ${name}（${width}×${height}，分辨率 0.1 m/格）。请点击浅色空闲区设置起点。`,
  }
}

async function decodeImageGrayscale(file: File): Promise<{
  gray: Uint8Array
  width: number
  height: number
}> {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  check(ctx, '浏览器无法初始化画布以解码图片')
  let width = 0,
    height = 0
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file)
    try {
      width = bitmap.width
      height = bitmap.height
      check(width * height <= MAX_CELLS, '图片像素过大，最多支持 400 万格')
      canvas.width = width
      canvas.height = height
      ctx.drawImage(bitmap, 0, 0)
    } finally {
      bitmap.close()
    }
  } else {
    const url = URL.createObjectURL(file)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(Error('无法解码图片文件'))
        el.src = url
      })
      width = img.naturalWidth
      height = img.naturalHeight
      check(width * height <= MAX_CELLS, '图片像素过大，最多支持 400 万格')
      canvas.width = width
      canvas.height = height
      ctx.drawImage(img, 0, 0)
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  const rgba = ctx.getImageData(0, 0, width, height).data
  const gray = new Uint8Array(width * height)
  for (let i = 0; i < gray.length; i++) {
    const k = i * 4
    gray[i] = Math.round(0.299 * rgba[k] + 0.587 * rgba[k + 1] + 0.114 * rgba[k + 2])
  }
  return { gray, width, height }
}

export async function loadPatrolMap(files: File[]): Promise<ImportedPatrolMap> {
  const mapFiles = files.filter((f) => /\.(pgm|png|jpe?g|webp|pcd)$/i.test(f.name))
  const yamlFiles = files.filter((f) => /\.ya?ml$/i.test(f.name))

  if (!mapFiles.length && yamlFiles.length) {
    throw Error('请同时选择地图文件（.pgm / .png / .pcd）和对应的 .yaml 参数文件')
  }
  if (mapFiles.length !== 1) {
    throw Error('请选择 1 份地图文件（.pgm / .png / .jpg / .webp / .pcd），可同时选择 1 份 .yaml')
  }

  const mapFile = mapFiles[0]
  check(mapFile.size > 0 && mapFile.size <= MAX_FILE_BYTES, '请导入 128 MiB 以内的非空地图文件')
  const yamlFile = yamlFiles[0]
  let yamlText: string | undefined
  if (yamlFile) {
    check(yamlFile.size <= MAX_YAML_BYTES, '地图 YAML 过大')
    yamlText = await yamlFile.text()
  }

  if (/\.pgm$/i.test(mapFile.name)) {
    const bytes = new Uint8Array(await mapFile.arrayBuffer())
    return parsePgmBytes(bytes, mapFile.name, yamlText)
  }
  if (/\.pcd$/i.test(mapFile.name)) {
    return parsePcdBuffer(await mapFile.arrayBuffer(), mapFile.name)
  }
  const { gray, width, height } = await decodeImageGrayscale(mapFile)
  return parseGrayscaleGrid(gray, width, height, mapFile.name, yamlText)
}
