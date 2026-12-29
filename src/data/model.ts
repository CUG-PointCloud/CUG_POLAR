/** Times in an Archive are seconds relative to its start. SI units, REP-103 axes. */
export type Sample = {
  t: number
  source: string
  wx: number
  wy: number
  wz: number
  ax: number
  ay: number
  az: number
}

export type Pose = { x: number; y: number; z?: number; t?: number }
export type Archive = {
  id: string
  created: number // epoch milliseconds
  duration: number
  sources: string[]
  samples: Sample[]
  config: unknown
  plan?: unknown
  cloud?: Float32Array
  clouds?: { t: number; points: Float32Array; frame?: string }[]
  images?: { t: number; data: Uint8Array }[]
  depthPreviews?: { t: number; data: Uint8Array }[]
  telemetry?: { t: number; data: string }[]
  trajectory?: Pose[]
  events?: { t: number; label: string }[]
}

export const imuTopics: Record<string, string> = {
  gemini: '/camera/gyro_accel/sample',
  body: '/go2w/body/imu',
  radar: '/utlidar/imu',
  dogImu: '/dog_imu_raw',
}

export function isImuSource(source: string) {
  return Object.prototype.hasOwnProperty.call(imuTopics, source)
}

// Deterministic sensor noise. Random access to a time yields the same six readings
// in live demo, export and replay, independent of frame rate and canvas visibility.
function noise(key: number) {
  let value = Math.imul(key ^ (key >>> 16), 0x7feb352d)
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b)
  return (value ^ (value >>> 16)) / 0x80000000
}

export function demoSample(t: number, source: string): Sample {
  const body = source === 'body'
  const radar = source === 'radar'
  const seed = Math.round(t * 1000) * 19 + (body ? 7 : radar ? 13 : 0)
  const gain = body ? 3.6 : radar ? 1.8 : 1
  const s = (hz: number, phase = 0) => Math.sin(t * 2 * Math.PI * hz + phase)
  const jolt = Math.exp(-(((t % 30) - 14.5) ** 2) / 0.025)
  const vibration = gain * (0.5 * s(31.6) + 0.24 * s(43, 0.5))
  const roll = 0.009 * s(0.54) + 0.0024 * s(1.81)
  const pitch = 0.007 * s(0.7, 1.2) + 0.0015 * s(2.3, 0.6)
  return {
    t,
    source,
    wx:
      0.0305 * s(0.54, Math.PI / 2) +
      0.0273 * s(1.81, Math.PI / 2) +
      0.005 * gain * noise(seed) +
      0.18 * jolt * s(9),
    wy:
      0.0308 * s(0.7, 1.2 + Math.PI / 2) +
      0.0217 * s(2.3, 0.6 + Math.PI / 2) +
      0.009 * vibration +
      0.005 * gain * noise(seed + 1),
    wz: 0.042 * s(0.23) + 0.017 * s(1.27, 0.4) + 0.006 * gain * noise(seed + 2),
    ax: -9.80665 * pitch + 0.087 * s(1.4) + 0.03 * gain * noise(seed + 3),
    ay: 9.80665 * roll + 0.043 * s(1.76, 0.3) + 0.032 * gain * noise(seed + 4),
    az:
      9.80665 +
      0.09 * s(2.1) +
      0.06 * vibration +
      0.022 * gain * noise(seed + 5) +
      1.95 * jolt * s(12, 0.65),
  }
}

/** Use one source per window. σ is population stddev of raw az in m/s².
 * Lost samples are estimated from individual gaps against the configured rate.
 */
export function stats(samples: readonly Sample[], expectedHz: number) {
  let n = 0,
    intervals = 0,
    elapsed = 0,
    lost = 0,
    meanAz = 0,
    m2 = 0
  let previous: number | undefined
  for (const { t, az } of samples) {
    if (!Number.isFinite(t) || !Number.isFinite(az)) continue
    const delta = az - meanAz
    meanAz += delta / ++n
    m2 += delta * (az - meanAz)
    if (previous !== undefined && t > previous) {
      const dt = t - previous
      elapsed += dt
      intervals++
      if (expectedHz > 0 && Number.isFinite(expectedHz)) {
        lost += Math.max(0, Math.round(dt * expectedHz) - 1)
      }
    }
    previous = t
  }
  return {
    hz: elapsed ? intervals / elapsed : 0,
    dt: intervals ? (1000 * elapsed) / intervals : 0,
    lost,
    sigma: n > 1 ? Math.sqrt(Math.max(0, m2 / n)) : 0,
    meanAz,
  }
}

export function poseTime(pose: Pose, index: number, count: number, duration: number) {
  return pose.t ?? (count > 1 ? (duration * index) / (count - 1) : 0)
}

export function importedId() {
  return (
    'IMP-' +
    Date.now().toString(36).toUpperCase() +
    '-' +
    Math.random().toString(36).slice(2, 6).toUpperCase()
  )
}
