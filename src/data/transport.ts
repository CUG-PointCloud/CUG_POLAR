import { unzlibSync } from 'fflate'
import type { Grid2D } from '../Map2D'

export const G2WB_MAGIC = [0x47, 0x32, 0x57, 0x42] as const // "G2WB"
export const MSG_TELEMETRY_JSON = 0x01
export const MSG_CLOUD_XT = 0x02
export const MSG_CLOUD_NEAR = 0x03
export const MSG_CLOUD_REG = 0x04
export const MSG_MAP_SNAPSHOT = 0x05
export const MSG_MAP_DELTA = 0x06
export const MSG_MAP_RESET = 0x07
export const MSG_IMAGE_COLOR = 0x08
export const MSG_IMAGE_DEPTH = 0x09
export const MSG_MAP_2D = 0x0a

export const MAX_G2WB_PAYLOAD = 8 * 1024 * 1024

export const MAP3D_SOURCES: Record<number, string> = {
  0: 'raw',
  1: 'octomap',
  2: 'fastlio_voxel',
}

export const MAP2D_SOURCES: Record<number, string> = {
  0: 'projected_map',
  1: 'octomap_proj',
  2: 'fastlio_proj',
}

export type G2WBFrame = {
  type: number
  payload: Uint8Array
}

export function decodeG2WBFrame(buf: ArrayBuffer | Uint8Array): G2WBFrame | undefined {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (bytes.byteLength < 9) return undefined
  if (
    bytes[0] !== G2WB_MAGIC[0] ||
    bytes[1] !== G2WB_MAGIC[1] ||
    bytes[2] !== G2WB_MAGIC[2] ||
    bytes[3] !== G2WB_MAGIC[3]
  ) {
    return undefined
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const type = bytes[4]
  const len = view.getUint32(5, true)
  if (len > MAX_G2WB_PAYLOAD || 9 + len > bytes.byteLength) return undefined
  return {
    type,
    payload: bytes.subarray(9, 9 + len),
  }
}

export function decodeQuantizedCloud(payload: Uint8Array): {
  points: Float32Array<ArrayBuffer>
  sourceCode: number
} {
  if (payload.byteLength < 21) {
    return { points: new Float32Array(0), sourceCode: 0 }
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const flags = payload[0]
  const isZlib = (flags & 0x01) !== 0
  const sourceCode = (flags >> 1) & 0x07
  const ox = view.getFloat32(1, true)
  const oy = view.getFloat32(5, true)
  const oz = view.getFloat32(9, true)
  const scale = view.getFloat32(13, true)
  const count = view.getUint32(17, true)
  if (count === 0 || count > 250000 || !Number.isFinite(scale) || scale <= 0) {
    return { points: new Float32Array(0), sourceCode }
  }
  const body = payload.subarray(21)
  const raw = isZlib ? unzlibSync(body) : body
  const expectedBytes = count * 6
  if (raw.byteLength < expectedBytes) {
    return { points: new Float32Array(0), sourceCode }
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, expectedBytes)
  const out = new Float32Array(new ArrayBuffer(count * 3 * 4))
  for (let i = 0; i < count; i++) {
    const b = i * 6
    out[i * 3] = ox + dv.getInt16(b, true) * scale
    out[i * 3 + 1] = oy + dv.getInt16(b + 2, true) * scale
    out[i * 3 + 2] = oz + dv.getInt16(b + 4, true) * scale
  }
  return { points: out, sourceCode }
}

export function mergeMapDelta(
  current: Float32Array<ArrayBuffer>,
  delta: Float32Array<ArrayBuffer>,
  maxPoints = 120000,
): Float32Array<ArrayBuffer> {
  if (!delta.length) return current
  if (!current.length) {
    if (delta.length / 3 <= maxPoints) return delta
    return downsampleXYZ(delta, maxPoints)
  }
  const totalFloats = current.length + delta.length
  const combined = new Float32Array(new ArrayBuffer(totalFloats * 4))
  combined.set(current, 0)
  combined.set(delta, current.length)
  if (totalFloats / 3 <= maxPoints) return combined
  return downsampleXYZ(combined, maxPoints)
}

function downsampleXYZ(pts: Float32Array, maxPoints: number): Float32Array<ArrayBuffer> {
  const n = Math.floor(pts.length / 3)
  const step = Math.ceil(n / maxPoints)
  const outLen = Math.ceil(n / step)
  const out = new Float32Array(new ArrayBuffer(outLen * 3 * 4))
  let j = 0
  for (let i = 0; i < n; i += step) {
    out[j++] = pts[i * 3]
    out[j++] = pts[i * 3 + 1]
    out[j++] = pts[i * 3 + 2]
  }
  return out
}

export function decodeBinaryMap2D(payload: Uint8Array): Grid2D | undefined {
  if (payload.byteLength < 18) return undefined
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const w = view.getUint16(0, true)
  const h = view.getUint16(2, true)
  const res = view.getFloat32(4, true)
  const ox = view.getFloat32(8, true)
  const oy = view.getFloat32(12, true)
  const sourceCode = payload[16]
  if (w === 0 || h === 0 || !Number.isFinite(res) || res <= 0) return undefined
  const inflated = unzlibSync(payload.subarray(17))
  if (inflated.byteLength !== w * h) return undefined
  return {
    w,
    h,
    res,
    ox,
    oy,
    data: new Int8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength),
    source: MAP2D_SOURCES[sourceCode] ?? 'projected_map',
  }
}
