import { importedId, isImuSource, poseTime, stats, type Archive, type Sample } from './model'

const imuKeys = ['t', 'source', 'wx', 'wy', 'wz', 'ax', 'ay', 'az'] as const

export function toCSV(a: Archive) {
  const lines = [imuKeys.join(',')]
  for (const row of a.samples) {
    if (!isImuSource(row.source)) throw new Error('无法导出未知的 IMU 数据源。')
    lines.push(imuKeys.map((key) => row[key]).join(','))
  }
  return lines.join('\n') + '\n'
}

export function parseCSV(text: string): Archive {
  const lines = text.trim().split(/\r?\n/)
  const header = lines[0]!.split(',').map((s) => s.trim().toLowerCase())
  const index = imuKeys.map((k) => header.indexOf(k))
  if (index.some((column, i) => column === -1 && imuKeys[i] !== 'source')) {
    throw new Error('请选择六轴 IMU CSV，表头应为 ' + imuKeys.join(','))
  }
  const samples: Sample[] = []
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]!.trim()) continue
    const cells = lines[i]!.split(',').map((s) => s.trim())
    const [t, , wx, wy, wz, ax, ay, az] = index.map((j) => (cells[j] ? Number(cells[j]) : NaN))
    const source = index[1] === -1 ? 'gemini' : (cells[index[1]!] ?? '')
    if (![t, wx, wy, wz, ax, ay, az].every(Number.isFinite) || t < 0 || !isImuSource(source)) {
      throw new Error(`CSV 第 ${i + 1} 行时间、数据源或六轴读数无效。`)
    }
    samples.push({ t, source, wx, wy, wz, ax, ay, az })
  }
  if (!samples.length) throw new Error('CSV 没有有效采样。')
  samples.sort((a, b) => a.t - b.t)
  const first = samples[0]!.t
  const epoch = first >= 1e9
  if (epoch) for (const row of samples) row.t -= first
  const duration = samples[samples.length - 1]!.t
  if (!Number.isFinite(duration) || duration > 7 * 86400) {
    throw new Error('时间跨度超过 7 天，请检查 CSV 第一列是否使用秒。')
  }
  return {
    id: importedId(),
    created: epoch ? Math.round(first * 1000) : Date.now(),
    duration,
    sources: Array.from(new Set(samples.map((row) => row.source))),
    config: null,
    samples,
  }
}

export function toJSON(a: Archive) {
  const { id, created, duration, sources, samples, config, plan, cloud, images, trajectory, events } = a
  const imu = Object.fromEntries(
    Array.from(new Set(samples.map((row) => row.source)), (source) => {
      const rows = samples.filter((row) => row.source === source)
      const { hz, dt, sigma, meanAz } = stats(rows, 0)
      return [source, { count: rows.length, hz, dtMs: dt, sigmaAz: sigma, meanAz }]
    }),
  )
  return JSON.stringify(
    {
      id,
      created,
      duration,
      sources,
      config,
      plan,
      events,
      imu,
      units: { created: 'epoch_ms', duration: 's', angularVelocity: 'rad/s', acceleration: 'm/s^2' },
      counts: {
        samples: samples.length,
        points: (cloud?.length ?? 0) / 3,
        images: images?.length ?? 0,
        poses: trajectory?.length ?? 0,
      },
    },
    null,
    2,
  )
}

export function trajectoryCSV(a: Archive) {
  const poses = a.trajectory ?? []
  const lines = poses.map((p, i) =>
    [poseTime(p, i, poses.length, a.duration), p.x, p.y, p.z ?? 0].join(','),
  )
  return ['t,x,y,z', ...lines].join('\n') + '\n'
}

export function checkCloud(cloud: Float32Array) {
  if (cloud.length === 0 || cloud.length % 3 || !cloud.every(Number.isFinite)) {
    throw new Error('请使用非空、有限的 XYZ 点云。')
  }
}

export function toPCD(cloud: Float32Array) {
  checkCloud(cloud)
  const n = cloud.length / 3
  const lines = [
    '# .PCD v0.7 - Point Cloud Data file format',
    'VERSION 0.7',
    'FIELDS x y z',
    'SIZE 4 4 4',
    'TYPE F F F',
    'COUNT 1 1 1',
    'WIDTH ' + n,
    'HEIGHT 1',
    'VIEWPOINT 0 0 0 1 0 0 0',
    'POINTS ' + n,
    'DATA ascii',
  ]
  for (let i = 0; i < cloud.length; i += 3) {
    // Nine significant digits are sufficient to round-trip a binary32 value.
    lines.push([cloud[i]!, cloud[i + 1]!, cloud[i + 2]!].map((v) => v.toPrecision(9)).join(' '))
  }
  return lines.join('\n') + '\n'
}

export function toPGM(grid: { width: number; height: number; pixels: Uint8Array; resolution: number }) {
  const { width, height, pixels, resolution } = grid
  if (
    ![width, height].every(Number.isSafeInteger) ||
    width <= 0 ||
    height <= 0 ||
    pixels.length !== width * height ||
    !Number.isFinite(resolution) ||
    resolution <= 0
  ) {
    throw new Error('栅格尺寸或分辨率无效。')
  }
  const header = new TextEncoder().encode(
    `P5\n# resolution ${resolution} m/px\n${width} ${height}\n255\n`,
  )
  const output = new Uint8Array(header.length + pixels.length)
  output.set(header)
  output.set(pixels, header.length)
  return output
}
