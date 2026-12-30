import type { CloudData } from './mapCloud'

export const palette = ['#9254ff', '#236aff', '#00dfff', '#24ff99', '#edff38', '#ff9124', '#ff304d']
export const contrasts = { enhanced: '高反差', strong: '强反差', full: '全范围' }
export type Contrast = keyof typeof contrasts
export type Limits = { low: number; high: number }

// Sort at most 100k samples for contrast. The reported extrema always use the entire cloud.
export function elevationLimits({
  pts,
  minZ,
  maxZ,
}: Pick<CloudData, 'pts' | 'minZ' | 'maxZ'>): Record<Contrast, Limits> {
  const step = 3 * Math.max(1, Math.ceil(pts.length / 300000))
  const sample = new Float32Array(Math.ceil(pts.length / step))
  for (let k = 2, i = 0; k < pts.length; k += step) sample[i++] = pts[k]
  sample.sort()
  const full = { low: minZ, high: maxZ }
  function trim(fraction: number, fallback: Limits) {
    const n = Math.floor(sample.length * fraction)
    const low = sample[n],
      high = sample[sample.length - 1 - n]
    return high > low ? { low, high } : fallback
  }
  const enhanced = trim(0.1, full)
  return { full, enhanced, strong: trim(0.2, enhanced) }
}

export function elevationIndex(z: number, { low, high }: Limits) {
  if (high === low) return 128
  return Math.max(0, Math.min(255, Math.round(((z - low) * 255) / (high - low))))
}

// Project camera-centered coordinates into the active orthographic viewport.
// For overlapping dots prefer the closest visible surface within the same pixel.
export function pickElevation(
  positions: ArrayLike<number>,
  matrix: ArrayLike<number>,
  width: number,
  height: number,
  x: number,
  y: number,
) {
  let best = 49,
    depth = Infinity,
    hit
  for (let i = 0; i < positions.length; i += 3) {
    const a = positions[i],
      b = positions[i + 1],
      c = positions[i + 2]
    const px = ((matrix[0] * a + matrix[4] * b + matrix[8] * c + matrix[12] + 1) * width) / 2
    if (Math.abs(px - x) > 7) continue
    const py = ((1 - matrix[1] * a - matrix[5] * b - matrix[9] * c - matrix[13]) * height) / 2
    const dist = (px - x) ** 2 + (py - y) ** 2
    if (dist > best) continue
    const z = matrix[2] * a + matrix[6] * b + matrix[10] * c + matrix[14]
    if (z < -1 || z > 1 || (dist === best && z >= depth)) continue
    best = dist
    depth = z
    hit = { i, px, py }
  }
  return hit
}
