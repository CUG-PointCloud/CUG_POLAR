import assert from 'node:assert/strict'
import test from 'node:test'
import { zlibSync } from 'fflate'
import {
  decodeBinaryMap2D,
  decodeG2WBFrame,
  decodeQuantizedCloud,
  G2WB_MAGIC,
  mergeMapDelta,
  MSG_CLOUD_XT,
} from '../src/data/transport'

function packQuantized(
  pts: number[][],
  sourceCode: number,
  useZlib: boolean,
): Uint8Array {
  let minX = pts[0][0],
    maxX = pts[0][0],
    minY = pts[0][1],
    maxY = pts[0][1],
    minZ = pts[0][2],
    maxZ = pts[0][2]
  for (const [x, y, z] of pts) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
  }
  const ox = 0.5 * (minX + maxX)
  const oy = 0.5 * (minY + maxY)
  const oz = 0.5 * (minZ + maxZ)
  const half = Math.max(maxX - ox, maxY - oy, maxZ - oz)
  const scale = half > 60 ? half / 32000 : 0.002
  const raw = new Uint8Array(pts.length * 6)
  const rdv = new DataView(raw.buffer)
  for (let i = 0; i < pts.length; i++) {
    rdv.setInt16(i * 6, Math.round((pts[i][0] - ox) / scale), true)
    rdv.setInt16(i * 6 + 2, Math.round((pts[i][1] - oy) / scale), true)
    rdv.setInt16(i * 6 + 4, Math.round((pts[i][2] - oz) / scale), true)
  }
  const body = useZlib ? zlibSync(raw) : raw
  const out = new Uint8Array(21 + body.length)
  const dv = new DataView(out.buffer)
  out[0] = (useZlib ? 1 : 0) | ((sourceCode & 7) << 1)
  dv.setFloat32(1, ox, true)
  dv.setFloat32(5, oy, true)
  dv.setFloat32(9, oz, true)
  dv.setFloat32(13, scale, true)
  dv.setUint32(17, pts.length, true)
  out.set(body, 21)
  return out
}

test('G2WB frame decode validates magic and length', () => {
  const payload = new Uint8Array([1, 2, 3, 4])
  const buf = new Uint8Array(9 + payload.length)
  buf.set(G2WB_MAGIC, 0)
  buf[4] = MSG_CLOUD_XT
  new DataView(buf.buffer).setUint32(5, payload.length, true)
  buf.set(payload, 9)
  const f = decodeG2WBFrame(buf)
  assert.ok(f)
  assert.equal(f.type, MSG_CLOUD_XT)
  assert.deepEqual(Array.from(f.payload), [1, 2, 3, 4])
  assert.equal(decodeG2WBFrame(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8])), undefined)
})

test('quantized cloud keeps <=2mm precision and adapts scale for large spans', () => {
  const pts = [
    [1.234, -2.567, 0.345],
    [10.5, 4.125, 1.88],
    [-3.0, 2.0, -0.4],
  ]
  for (const useZlib of [false, true]) {
    const payload = packQuantized(pts, 2, useZlib)
    const { points, sourceCode } = decodeQuantizedCloud(payload)
    assert.equal(sourceCode, 2)
    assert.equal(points.length, pts.length * 3)
    for (let i = 0; i < pts.length; i++) {
      assert.ok(Math.abs(points[i * 3] - pts[i][0]) <= 0.0021)
      assert.ok(Math.abs(points[i * 3 + 1] - pts[i][1]) <= 0.0021)
      assert.ok(Math.abs(points[i * 3 + 2] - pts[i][2]) <= 0.0021)
    }
  }
  const far = [
    [-120, 0, 0],
    [120, 80, 10],
  ]
  const { points: farOut } = decodeQuantizedCloud(packQuantized(far, 1, true))
  assert.ok(Math.abs(farOut[0] - -120) < 0.02)
  assert.ok(Math.abs(farOut[3] - 120) < 0.02)
})

test('mergeMapDelta appends incrementally and downsamples past cap', () => {
  const a = new Float32Array([1, 2, 3, 4, 5, 6])
  const b = new Float32Array([7, 8, 9])
  const merged = mergeMapDelta(a, b, 10)
  assert.deepEqual(Array.from(merged), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  const big = new Float32Array(300)
  for (let i = 0; i < 300; i++) big[i] = i
  const capped = mergeMapDelta(merged, big, 40)
  assert.ok(capped.length / 3 <= 40)
})

test('decodeBinaryMap2D inflates occupancy grid cleanly', () => {
  const grid = new Int8Array([-1, 0, 100, 0, 100, -1])
  const z = zlibSync(new Uint8Array(grid.buffer))
  const buf = new Uint8Array(17 + z.length)
  const dv = new DataView(buf.buffer)
  dv.setUint16(0, 3, true)
  dv.setUint16(2, 2, true)
  dv.setFloat32(4, 0.2, true)
  dv.setFloat32(8, -1.0, true)
  dv.setFloat32(12, -2.0, true)
  buf[16] = 1
  buf.set(z, 17)
  const out = decodeBinaryMap2D(buf)
  assert.ok(out)
  assert.equal(out.w, 3)
  assert.equal(out.h, 2)
  assert.equal(out.source, 'octomap_proj')
  assert.deepEqual(Array.from(out.data), Array.from(grid))
})
